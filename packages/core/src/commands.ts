import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commandTargetFor, type Runner } from "@apollo/plugin-sdk";
import type { CommandInfo_v1, CommandSource_v1, Connection, SentCommand_v1 } from "@apollo/protocol";
import { RpcError } from "./store.js";

/**
 * Desk commands: reusable prompts kept as Markdown files, Apollo's own and Claude Code's.
 *
 * Where they live, highest precedence first (a name defined twice uses the first; the rest are `shadowed`):
 *   project          <project>/.apollo/commands/**.md   on the thread's connection
 *   personal         <APOLLO_HOME>/commands/**.md       on the core host
 *   claude-project   <project>/.claude/commands/**.md   on the thread's connection (read only)
 *   claude-personal  ~/.claude/commands/**.md           on the thread's connection (read only)
 * A file `a/b.md` is the command `a:b`. Optional frontmatter: `description` and `argument-hint`. Apollo cannot run one
 * message on another model or effort, so `model` and `effort` are not offered; any other key, and Claude Code's `!`shell``
 * lines and `@file` references, are listed as `unsupported` rather than ignored silently.
 *
 * Expansion happens in core (`thread/command/run`), the same for every client: `$ARGUMENTS` is the whole argument string,
 * `$1`…`$9` its words (quotes group words); without either, non-empty arguments are appended as "ARGUMENTS: …".
 */

const MAX_DEPTH = 4;
const MAX_FILES = 500;
const MAX_BYTES = 64 * 1024;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const KNOWN_KEYS = new Set(["description", "argument-hint", "argument_hint", "argumenthint"]);

export interface CommandFile { info: CommandInfo_v1; body: string; raw: string }

/** A command name to its relative file path (`a:b` → `a/b.md`); null when it is not a valid name. */
export function commandPath(name: string): string | null {
  const segs = name.split(":");
  if (segs.length > MAX_DEPTH || segs.some((s) => !SEGMENT.test(s) || s.endsWith(".md") || s.includes(".."))) return null;
  return `${segs.join("/")}.md`;
}

function requireName(name: unknown): string {
  if (typeof name !== "string" || commandPath(name) === null)
    throw new RpcError("invalid_params", "A command name is letters, digits, dots, dashes and underscores, with `:` between folder names (up to 4 parts), e.g. review or frontend:component.");
  return name;
}

/** Splits frontmatter (`---` lines at the very top) from the body. Simple `key: value` lines; quotes are stripped. */
export function parseCommand(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/^﻿/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) { try { v = JSON.parse(v) as string; } catch { v = v.slice(1, -1); } }
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    meta[kv[1]!.toLowerCase()] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

/** What a command file asks for that Apollo does not do. */
export function unsupportedIn(meta: Record<string, string>, body: string): string[] {
  const out = Object.keys(meta).filter((k) => !KNOWN_KEYS.has(k));
  if (/(^|\s)!`[^`]+`/.test(body)) out.push("shell lines (!`…`)");
  if (/(^|\s)@(?:\.{0,2}\/)?[\w-]+(?:\/[\w.-]+)+|(^|\s)@[\w-]+\.[A-Za-z0-9]{1,6}\b/.test(body)) out.push("file references (@path)");
  return out;
}

/** Splits an argument string into words; double or single quotes group words. */
export function splitArgs(args: string): string[] {
  const out: string[] = [];
  for (const m of args.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3]!));
  return out;
}

/** The prompt a command sends with these arguments. */
export function expandCommand(body: string, args: string): string {
  const all = args.trim();
  const words = splitArgs(all);
  let used = false;
  let out = body.replace(/\$ARGUMENTS\b/g, () => { used = true; return all; });
  out = out.replace(/\$([1-9])(?!\d)/g, (_, n: string) => { used = true; return words[Number(n) - 1] ?? ""; });
  out = out.trim();
  if (!used && all) out = `${out}\n\nARGUMENTS: ${all}`;
  return out;
}

/** A source's folder and how to reach it. */
interface Root { source: CommandSource_v1; dir: string; location: "thread" | "core"; runner: Runner }

const joinPath = (dir: string, rel: string) => `${dir.replace(/[\\/]+$/, "")}/${rel}`;

/** The folders commands are read from for a thread (or, without one, personal only), highest precedence first. */
export async function commandRoots(opts: { home: string; local: Runner; thread?: { runner: Runner; projectRoot: string | null } }): Promise<Root[]> {
  const roots: Root[] = [];
  const t = opts.thread;
  if (t?.projectRoot) roots.push({ source: "project", dir: joinPath(t.projectRoot, ".apollo/commands"), location: "thread", runner: t.runner });
  roots.push({ source: "personal", dir: join(opts.home, "commands"), location: "core", runner: opts.local });
  if (t?.projectRoot) roots.push({ source: "claude-project", dir: joinPath(t.projectRoot, ".claude/commands"), location: "thread", runner: t.runner });
  if (t) {
    const home = await t.runner.home().catch(() => null);
    if (home) roots.push({ source: "claude-personal", dir: joinPath(home, ".claude/commands"), location: "thread", runner: t.runner });
  }
  return roots;
}

/** Every `.md` under `dir` (up to MAX_DEPTH folders deep), as command name → path. A missing folder is empty. */
async function walk(root: Root, errors: { path: string; error: string }[]): Promise<{ name: string; path: string }[]> {
  const found: { name: string; path: string }[] = [];
  const visit = async (dir: string, ns: string[]): Promise<void> => {
    if (found.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await root.runner.listDir(dir);
    } catch (e) {
      // The top folder not existing is the usual case, not an error; a connection that cannot be reached is.
      if (ns.length > 0) { errors.push({ path: dir, error: (e as Error).message }); return; }
      try {
        if (await root.runner.stat(dir)) errors.push({ path: dir, error: (e as Error).message });
      } catch (reach) {
        errors.push({ path: dir, error: (reach as Error).message });
      }
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MAX_FILES) break;
      if (e.kind === "dir" && ns.length < MAX_DEPTH - 1 && SEGMENT.test(e.name)) await visit(joinPath(dir, e.name), [...ns, e.name]);
      else if (e.kind === "file" && e.name.toLowerCase().endsWith(".md")) {
        const stem = e.name.slice(0, -3);
        if (SEGMENT.test(stem)) found.push({ name: [...ns, stem].join(":"), path: joinPath(dir, e.name) });
      }
    }
  };
  await visit(root.dir, []);
  return found;
}

async function readCommand(root: Root, name: string, path: string): Promise<CommandFile> {
  const { text, truncated } = await root.runner.readFile(path, { maxBytes: MAX_BYTES });
  if (truncated) throw new Error(`larger than ${MAX_BYTES / 1024} KB`);
  const { meta, body } = parseCommand(text);
  const info: CommandInfo_v1 = {
    name, path, source: root.source, location: root.location, editable: root.source === "project" || root.source === "personal",
    description: meta.description?.trim() || firstLine(body), argumentHint: (meta["argument-hint"] ?? meta.argument_hint ?? meta.argumenthint)?.trim() || null,
    unsupported: unsupportedIn(meta, body),
  };
  return { info, body, raw: text };
}

const firstLine = (body: string): string | null => body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean)?.slice(0, 120) ?? null;

/** `commands/list`. */
export async function listCommands(roots: Root[]): Promise<{ commands: CommandInfo_v1[]; shadowed: CommandInfo_v1[]; errors: { path: string; error: string }[] }> {
  const errors: { path: string; error: string }[] = [];
  const perRoot = await Promise.all(roots.map(async (root) => {
    const files = await walk(root, errors);
    const read = await Promise.all(files.map((f) => readCommand(root, f.name, f.path).catch((e: Error) => { errors.push({ path: f.path, error: e.message }); return null; })));
    return read.filter((c): c is CommandFile => c !== null).map((c) => c.info);
  }));
  const commands: CommandInfo_v1[] = [];
  const shadowed: CommandInfo_v1[] = [];
  const seen = new Set<string>();
  for (const list of perRoot) for (const c of list) (seen.has(c.name) ? shadowed : (seen.add(c.name), commands)).push(c);
  commands.sort((a, b) => a.name.localeCompare(b.name));
  return { commands, shadowed, errors };
}

const SOURCE_LABEL: Record<CommandSource_v1, string> = { project: "project", personal: "personal", "claude-project": "Claude Code project", "claude-personal": "Claude Code personal" };

/**
 * `commands/get` and `thread/command/run`: the winning command of that name, or with `source` the one from that source
 * (a shadowed command, to open or copy it).
 */
export async function getCommand(roots: Root[], rawName: unknown, source?: CommandSource_v1): Promise<CommandFile> {
  const name = requireName(rawName);
  const rel = commandPath(name)!;
  for (const root of source ? roots.filter((r) => r.source === source) : roots) {
    const path = joinPath(root.dir, rel);
    const st = await root.runner.stat(path).catch(() => null);
    if (st?.kind !== "file") continue;
    try {
      return await readCommand(root, name, path);
    } catch (e) {
      throw new RpcError("invalid_params", `The command /${name} could not be read (${path}): ${(e as Error).message}`);
    }
  }
  throw new RpcError("not_found", source ? `No ${SOURCE_LABEL[source]} command named /${name} here.` : `No command named /${name} here.`);
}

/** The message a command sends, and its marker. */
export function runCommand(file: CommandFile, args: string): { text: string; command: SentCommand_v1 } {
  const text = expandCommand(file.body, args);
  if (!text.trim()) throw new RpcError("invalid_params", `The command /${file.info.name} is empty; add a prompt to it first.`);
  return { text, command: { name: file.info.name, arguments: args.trim(), source: file.info.source } };
}

/** A frontmatter value that reads back as written. */
const yamlValue = (v: string) => (/^[\w][\w .,;()/+-]*$/.test(v) && !/:\s/.test(v) ? v : JSON.stringify(v));

/** The file `commands/save` writes. */
export function commandText(body: string, description?: string, argumentHint?: string): string {
  const meta = [
    description?.trim() ? `description: ${yamlValue(description.trim().replace(/\s+/g, " "))}` : "",
    argumentHint?.trim() ? `argument-hint: ${yamlValue(argumentHint.trim().replace(/\s+/g, " "))}` : "",
  ].filter(Boolean);
  const text = body.replace(/\r\n/g, "\n").trim();
  return `${meta.length ? `---\n${meta.join("\n")}\n---\n\n` : ""}${text}\n`;
}

/** Where a saved command goes: the thread's project (`.apollo/commands`) or the core host's Apollo home. */
export interface SaveTarget { scope: "project" | "personal"; home: string; thread?: { runner: Runner; projectRoot: string | null; connection?: Connection } }

function targetRoot(t: SaveTarget, local: Runner): Root {
  if (t.scope === "personal") return { source: "personal", dir: join(t.home, "commands"), location: "core", runner: local };
  if (!t.thread?.projectRoot) throw new RpcError("invalid_params", "A project command needs a session with a project folder; save it as a personal command instead.");
  return { source: "project", dir: joinPath(t.thread.projectRoot, ".apollo/commands"), location: "thread", runner: t.thread.runner };
}

/** `commands/save`: creates or replaces one command file; `previousName` renames it (the old file is removed after). */
export async function saveCommand(t: SaveTarget, local: Runner, p: { name: unknown; body: unknown; description?: unknown; argumentHint?: unknown; previousName?: unknown }): Promise<CommandInfo_v1> {
  const name = requireName(p.name);
  if (typeof p.body !== "string" || !p.body.trim()) throw new RpcError("invalid_params", "body must be the command's prompt text");
  for (const k of ["description", "argumentHint"] as const) if (p[k] !== undefined && typeof p[k] !== "string") throw new RpcError("invalid_params", `${k} must be a string`);
  const previous = p.previousName === undefined || p.previousName === name ? undefined : requireName(p.previousName);
  const text = commandText(p.body, p.description as string | undefined, p.argumentHint as string | undefined);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new RpcError("invalid_params", `A command can be at most ${MAX_BYTES / 1024} KB.`);
  const root = targetRoot(t, local);
  const path = joinPath(root.dir, commandPath(name)!);
  if (previous && (await root.runner.stat(path).catch(() => null))) throw new RpcError("invalid_params", `A ${t.scope} command named /${name} already exists; pick another name or edit that one.`);
  await root.runner.writeFile(path, text);
  if (previous) await removeFile(root, joinPath(root.dir, commandPath(previous)!), t.thread?.connection);
  return (await readCommand(root, name, path)).info;
}

/** `commands/delete`. */
export async function deleteCommand(t: SaveTarget, local: Runner, rawName: unknown): Promise<string> {
  const name = requireName(rawName);
  const root = targetRoot(t, local);
  const path = joinPath(root.dir, commandPath(name)!);
  if ((await root.runner.stat(path).catch(() => null))?.kind !== "file") throw new RpcError("not_found", `No ${t.scope} command named /${name}.`);
  await removeFile(root, path, t.thread?.connection);
  return path;
}

/** Deletes one file: on the core host directly, on a connection with that connection's own shell. */
async function removeFile(root: Root, path: string, connection: Connection | undefined): Promise<void> {
  if (root.location === "core") {
    rmSync(path, { force: true });
    return;
  }
  const shell = connection ? commandTargetFor(connection).shell : "sh";
  const r = shell === "powershell"
    ? await root.runner.exec(`Remove-Item -LiteralPath '${path.replaceAll("'", "''")}' -Force`, { timeoutMs: 30_000 })
    : shell === "cmd"
      ? await root.runner.exec("cmd", { args: ["/d", "/c", "del", "/f", "/q", path.replace(/\//g, "\\")], timeoutMs: 30_000 })
      : await root.runner.exec("rm", { args: ["-f", "--", path], timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new RpcError("invalid_params", `Could not delete ${path}: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
}

/** A Runner over the core host's own filesystem, for personal commands (Apollo home). */
export function coreRunner(): Runner {
  return {
    exec: async () => { throw new Error("not used"); },
    async readFile(path, opts) {
      const buf = readFileSync(path);
      const max = opts?.maxBytes ?? buf.length;
      return { text: buf.subarray(0, max).toString("utf8"), truncated: buf.length > max };
    },
    async writeFile(path, text) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    async stat(path) {
      const st = statSync(path, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", size: st.size } : null;
    },
    async listDir(path) {
      return readdirSync(path, { withFileTypes: true }).map((d) => ({ name: d.name, kind: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other", size: null }));
    },
    home: async () => "",
  };
}
