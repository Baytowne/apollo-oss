import { readFileSync, statSync } from "node:fs";
import { dirname, extname } from "node:path";
import type { PathGuard, ToolContext, ToolResult } from "@apollo/plugin-sdk";
import { LspSession, type LspServerConfig } from "./lsp.js";
import { checkMapped, mappedDifference, place, runnerPath, shown, under, type PathMapping, type Placement } from "./paths.js";
import type { Registry } from "./servers.js";
import { Cancelled, type Diagnostic, type Location, type Position, type Session } from "./session.js";
import { findTsserver, TS_EXTENSIONS, TsserverSession } from "./tsserver.js";
import { bool, int, str, type Input } from "./util.js";

export interface NavConfig {
  requestTimeoutMs: number;
  diagnosticsWaitMs: number;
  idleMs: number;
  /** Explicit tsserver.js; otherwise the project's own node_modules/typescript is used. */
  tsserverPath?: string;
  servers: Record<string, LspServerConfig>;
  pathMappings: PathMapping[];
}

export const DEFAULT_MAX_RESULTS = 100;
const MAX_RESULTS = 500;
const MAX_PATHS = 20;
const MAX_LINE = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** A file the call asked about, placed on the core host. */
interface Target {
  runner: string;
  local: string;
  placement: Placement;
  /** Workspace root on the core host for the language server. */
  root: string;
}

interface Backend {
  key: string;
  start(): Promise<Session>;
}

const OPS = ["definition", "references", "diagnostics", "status"] as const;
type Op = (typeof OPS)[number];

function backendFor(file: string, root: string, cfg: NavConfig): Backend {
  const ext = extname(file).toLowerCase();
  const configured = Object.entries(cfg.servers).find(([, s]) => s.extensions.some((e) => e.toLowerCase() === ext));
  if (configured) {
    const [name, server] = configured;
    // A fresh signal: one caller's cancel must not kill a start other callers share; the start has its own timeout.
    return { key: `lsp|${name}|${root}`, start: () => LspSession.start(name, server, root, cfg, new AbortController().signal) };
  }
  if (TS_EXTENSIONS.has(ext)) {
    const tsserver = cfg.tsserverPath ?? findTsserver(dirname(file));
    if (!tsserver)
      throw new Error(
        `No TypeScript installation found from ${dirname(file)} upward (node_modules/typescript). Install the project's dependencies with its own package manager, or set code-navigation tsserverPath. Apollo does not install language servers.`,
      );
    return { key: `tsserver|${tsserver}|${root}`, start: async () => new TsserverSession(tsserver, root, cfg) };
  }
  throw new Error(`lsp covers TypeScript and JavaScript files only (${[...TS_EXTENSIONS].join(" ")}); ${ext || "extensionless"} files have no language server here. Use grep or repo_map.`);
}

async function target(ctx: ToolContext, path: string, cfg: NavConfig, guard: PathGuard): Promise<Target> {
  const runner = runnerPath(path, ctx.projectRoot);
  const placement = await place(ctx, runner, cfg.pathMappings);
  const local = placement.toLocal(runner);
  if ((await guard.protectedAmong([local])).size) throw new Error(`${path} is an Apollo credential location; code navigation cannot read it`);
  let size: number;
  try {
    const s = statSync(local);
    if (!s.isFile()) throw new Error("not a file");
    size = s.size;
  } catch {
    throw new Error(`${path} is not a file${placement.how === "mapped" ? ` at its mapped core-host path ${local}` : ""}`);
  }
  if (size > MAX_FILE_BYTES) throw new Error(`${path} is larger than 4 MiB`);
  if (placement.how === "mapped") await checkMapped(ctx, runner, local, MAX_FILE_BYTES);
  const root = ctx.projectRoot !== null && under(runner, ctx.projectRoot) ? placement.toLocal(ctx.projectRoot) : dirname(local);
  return { runner, local, placement, root };
}

/** Column of `symbol` on `line` (1-based), as a whole identifier where possible. */
export function columnOf(text: string, line: number, symbol: string): number {
  const lines = text.split(/\r?\n/);
  if (line > lines.length) throw new Error(`line ${line} is past the end of the file (${lines.length} lines)`);
  const l = lines[line - 1];
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const whole = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).exec(l);
  const at = whole ? whole.index : l.indexOf(symbol);
  if (at < 0) throw new Error(`${JSON.stringify(symbol)} is not on line ${line}: ${l.trim().slice(0, MAX_LINE)}`);
  return at + 1;
}

/** Reads result lines from core-host files, once per file per call. */
class Lines {
  private cache = new Map<string, string[] | null>();
  get(file: string, line: number): string {
    if (!this.cache.has(file)) {
      try {
        this.cache.set(file, statSync(file).size > MAX_FILE_BYTES ? null : readFileSync(file, "utf8").split(/\r?\n/));
      } catch {
        this.cache.set(file, null);
      }
    }
    const text = this.cache.get(file)?.[line - 1]?.trim() ?? "";
    return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text;
  }
}

export async function navigate(input: Input, ctx: ToolContext, cfg: NavConfig, registry: Registry, guard: PathGuard): Promise<ToolResult> {
  const op = str(input, "op") as Op;
  if (!OPS.includes(op)) throw new Error(`op must be one of ${OPS.join(", ")}`);
  if (op === "status") {
    const lines = registry.status();
    return { output: lines.length ? lines.join("\n") : "No language servers running. One starts on the first definition, references or diagnostics call." };
  }
  try {
    return op === "diagnostics" ? await diagnostics(input, ctx, cfg, registry, guard) : await locate(op, input, ctx, cfg, registry, guard);
  } catch (e) {
    if (e instanceof Cancelled) return { output: "Cancelled; the language server was told to stop that request.", isError: true };
    throw e;
  }
}

const startedNote = (s: Session, ms: number | null, cfg: NavConfig) =>
  ms === null ? [] : [`[started ${s.label} for ${s.root} in ${ms} ms; it stops after ${Math.round(cfg.idleMs / 60_000)} min without calls]`];

async function locate(op: "definition" | "references", input: Input, ctx: ToolContext, cfg: NavConfig, registry: Registry, guard: PathGuard): Promise<ToolResult> {
  const path = str(input, "path");
  const line = int(input, "line");
  if (line === undefined) throw new Error("line is required");
  const symbol = str(input, "symbol", true);
  const column = int(input, "column");
  if (column === undefined && symbol === undefined) throw new Error("column or symbol is required");
  const limit = Math.min(int(input, "maxResults") ?? DEFAULT_MAX_RESULTS, MAX_RESULTS);
  const includeDeclaration = bool(input, "includeDeclaration") ?? false;
  const t = await target(ctx, path, cfg, guard);
  const at: Position = { line, column: column ?? columnOf(readFileSync(t.local, "utf8"), line, symbol!) };
  const backend = backendFor(t.local, t.root, cfg);
  const { value, session, startedMs } = await registry.use(
    backend.key,
    backend.start,
    (s) => (op === "definition" ? s.definition(t.local, at, ctx.signal) : s.references(t.local, at, includeDeclaration, ctx.signal)),
    ctx.signal,
  );
  const hidden = await guard.protectedAmong(value.map((l) => l.file));
  const visible = value.filter((l) => !hidden.has(l.file));
  const where = `${shown(t.runner, ctx.projectRoot)}:${at.line}:${at.column}${symbol ? ` (${symbol})` : ""}`;
  if (!visible.length) return { output: [`No ${op === "definition" ? "definition" : "references"} found at ${where}.`, ...startedNote(session, startedMs, cfg)].join("\n") };
  const lines = new Lines();
  const unverified = await mappedResults(visible.slice(0, limit), t.placement, ctx);
  const out = visible
    .slice(0, limit)
    .map((l) => `${display(l, t.placement, ctx)}:${l.line}:${l.column}: ${lines.get(l.file, l.line)}${unverified.has(l.file) ? `  [not verified: ${unverified.get(l.file)}]` : ""}`);
  const head = op === "definition" ? `Definition of ${where}:` : `${visible.length} reference${visible.length === 1 ? "" : "s"} to ${where}${includeDeclaration ? " (declaration included)" : ""}:`;
  if (visible.length > limit) out.push(`[showing first ${limit} of ${visible.length}]`);
  return { output: [head, ...out, ...startedNote(session, startedMs, cfg)].join("\n"), locations: visible.slice(0, limit).map((l) => t.placement.toRunner(l.file) ?? l.file) };
}

/**
 * For a mapped project, each result file is compared by digest with the connection's copy: a result read from a core-host
 * file that is not the connection's current file is labelled, never shown as if it were.
 */
async function mappedResults(results: Location[], placement: Placement, ctx: ToolContext): Promise<Map<string, string>> {
  const why = new Map<string, string>();
  if (placement.how !== "mapped") return why;
  await Promise.all(
    [...new Set(results.map((l) => l.file))].map(async (file) => {
      const runner = placement.toRunner(file);
      const diff = runner === null ? "outside the mapped folder, core host only" : await mappedDifference(ctx, runner, file, MAX_FILE_BYTES);
      if (diff) why.set(file, diff);
    }),
  );
  return why;
}

/** A result path as the chat's connection names it, or the core-host path when no mapping covers it. */
function display(l: Location, placement: Placement, ctx: ToolContext): string {
  const runner = placement.toRunner(l.file);
  return runner === null ? `${l.file} (core host)` : shown(runner, ctx.projectRoot);
}

async function diagnostics(input: Input, ctx: ToolContext, cfg: NavConfig, registry: Registry, guard: PathGuard): Promise<ToolResult> {
  const single = str(input, "path", true);
  const many = input.paths;
  if (many !== undefined && (!Array.isArray(many) || !many.length || many.some((p) => typeof p !== "string"))) throw new Error("paths must be a non-empty array of strings");
  const paths = [...(single !== undefined ? [single] : []), ...((many as string[] | undefined) ?? [])];
  if (!paths.length) throw new Error("path or paths is required");
  if (paths.length > MAX_PATHS) throw new Error(`at most ${MAX_PATHS} paths per call`);
  const limit = Math.min(int(input, "maxResults") ?? DEFAULT_MAX_RESULTS, MAX_RESULTS);
  const out: string[] = [];
  const notes: string[] = [];
  let shownCount = 0;
  let total = 0;
  let mapped = false;
  for (const path of paths) {
    const t = await target(ctx, path, cfg, guard);
    mapped ||= t.placement.how === "mapped";
    const backend = backendFor(t.local, t.root, cfg);
    const { value, session, startedMs } = await registry.use(backend.key, backend.start, (s) => s.diagnostics(t.local, ctx.signal), ctx.signal);
    notes.push(...startedNote(session, startedMs, cfg));
    const name = shown(t.runner, ctx.projectRoot);
    const errors = value.filter((d) => d.severity === "error").length;
    out.push(value.length ? `${name}: ${errors} error${errors === 1 ? "" : "s"}, ${value.length - errors} other` : `${name}: no problems reported by ${session.label}`);
    total += value.length;
    for (const d of value) {
      if (shownCount >= limit) break;
      shownCount++;
      out.push(`  ${name}:${d.line}:${d.column}: ${formatDiag(d)}`);
    }
  }
  if (total > shownCount) out.push(`[showing first ${shownCount} of ${total} diagnostics]`);
  if (mapped)
    notes.push("[mapped project: each file above was verified byte-identical to the connection's copy (SHA-256); files they import were read on the core host and were not verified]");
  return { output: [...out, ...notes].join("\n") };
}

function formatDiag(d: Diagnostic): string {
  const msg = d.message.replace(/\s*\r?\n\s*/g, " ");
  return `${d.severity}${d.code !== undefined ? ` ${d.code}` : ""}: ${msg.length > 500 ? `${msg.slice(0, 500)}…` : msg}`;
}
