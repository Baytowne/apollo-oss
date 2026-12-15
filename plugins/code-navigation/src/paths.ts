import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner, ToolContext } from "@apollo/plugin-sdk";

/**
 * Stable identity of the connection a tool call runs on, from `ToolContext.connection` once the core passes it (see
 * NAVIGATION-INTEGRATION.md). Identity facts only; the call's runner is a per-call proxy.
 */
export interface ConnectionIdentity {
  id: string;
  kind: string;
  revision?: string;
}

export const connectionOf = (ctx: ToolContext): ConnectionIdentity | undefined => {
  const c = (ctx as ToolContext & { connection?: unknown }).connection;
  return c && typeof c === "object" && typeof (c as ConnectionIdentity).id === "string" && typeof (c as ConnectionIdentity).kind === "string" ? (c as ConnectionIdentity) : undefined;
};

/**
 * Advanced, owner-declared: the selected connection's `runnerRoot` is the same files as `localRoot` on the Apollo core
 * host (a share or mount, not a copy). Optional `connectionId` limits it to one connection. Every call still verifies
 * the files it reports on by content digest; see `checkMapped`.
 */
export interface PathMapping {
  runnerRoot: string;
  localRoot: string;
  connectionId?: string;
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/])/;
const windowsy = (p: string) => /^[A-Za-z]:/.test(p) || (p.includes("\\") && !p.includes("/"));
/** Comparable form: forward slashes, no trailing slash, and case-folded for Windows paths. */
const norm = (p: string) => {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return windowsy(p) ? s.toLowerCase() : s;
};
export const under = (path: string, root: string) => {
  const p = norm(path);
  const r = norm(root);
  return p === r || p.startsWith(r === "/" ? "/" : `${r}/`);
};
/** `path` below `root`, with forward slashes ("" for the root itself). */
const rest = (path: string, root: string) => path.replace(/\\/g, "/").slice(root.replace(/\\/g, "/").replace(/\/+$/, "").length).replace(/^\/+/, "");

/** Absolute runner path for a tool argument: relative paths resolve against the project root. */
export function runnerPath(path: string, projectRoot: string | null): string {
  if (ABSOLUTE.test(path)) return path;
  if (/^~(?:[\\/]|$)/.test(path)) throw new Error(`${path}: use an absolute path, not ~`);
  if (projectRoot === null) throw new Error(`${path} is relative but this chat has no project; pass an absolute path`);
  const rel = path.replace(/^(?:\.[\\/])+/, "");
  if (rel === "" || rel === ".") return projectRoot;
  const sep = windowsy(projectRoot) && !projectRoot.includes("/") ? "\\" : "/";
  return projectRoot.replace(/[\\/]+$/, "") + sep + rel.replace(/[\\/]/g, sep);
}

/** How a call's runner paths reach files on the core host, where language servers run. */
export interface Placement {
  how: "local" | "mapped";
  toLocal(path: string): string;
  /** Runner path for a local result path; null when it lies outside every mapping. */
  toRunner(local: string): string | null;
}

let nonce: string | null = null;
/** A file only this machine has: if the call's runner sees it, the runner's filesystem is this machine's. */
function nonceFile(): string {
  if (!nonce) {
    const dir = mkdtempSync(join(tmpdir(), "apollo-codenav-"));
    nonce = join(dir, "here");
    writeFileSync(nonce, "");
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return nonce;
}

/** `dir` with symbolic links resolved, or null when that is `dir` itself (or it cannot be resolved). */
const real = (dir: string): string | null => {
  try {
    const r = realpathSync.native(dir);
    return norm(r) === norm(dir) ? null : r;
  } catch {
    return null;
  }
};

/**
 * Language servers report files by their resolved path (TypeScript resolves imports through symbolic links, such as
 * macOS /var -> /private/var), so a result under the real form of `local` is renamed back under `local`.
 */
const unalias = (file: string, local: string, realLocal: string | null) =>
  realLocal && !under(file, local) && under(file, realLocal) ? join(local, rest(file, realLocal)) : file;

/**
 * Where `path` (a runner path) is on the core host. Same machine: the connection is `local`, or (when the core passes
 * no identity) the runner can see a file this process just created. Other machines: only through an explicit mapping.
 * Never guessed from matching names.
 */
export async function place(ctx: ToolContext, path: string, mappings: readonly PathMapping[]): Promise<Placement> {
  const conn = connectionOf(ctx);
  const m = mappings.find((m) => (!m.connectionId || m.connectionId === conn?.id) && under(path, m.runnerRoot));
  if (m) {
    const sep = windowsy(m.runnerRoot) && !m.runnerRoot.includes("/") ? "\\" : "/";
    const realLocal = real(m.localRoot);
    return {
      how: "mapped",
      toLocal: (p) => join(m.localRoot, rest(p, m.runnerRoot)),
      toRunner: (file) => {
        const local = unalias(file, m.localRoot, realLocal);
        return under(local, m.localRoot) ? [m.runnerRoot.replace(/[\\/]+$/, ""), ...rest(local, m.localRoot).split("/").filter(Boolean)].join(sep) : null;
      },
    };
  }
  if (conn ? conn.kind === "local" : await sameMachine(ctx.runner)) {
    const root = ctx.projectRoot;
    const realRoot = root ? real(root) : null;
    return { how: "local", toLocal: (p) => p, toRunner: (file) => (root ? unalias(file, root, realRoot) : file) };
  }
  throw new Error(
    `lsp is unavailable on this chat's connection: language servers run on the Apollo core host, and this connection${conn ? ` (${conn.kind})` : ""} is another machine. ` +
      "Use grep or repo_map, which run on the connection.",
  );
}

async function sameMachine(runner: Runner): Promise<boolean> {
  try {
    return (await runner.stat(nonceFile()))?.kind === "file";
  } catch {
    return false;
  }
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * Whether the connection's `runnerFile` has exactly the bytes of the core-host `localFile` (SHA-256 of both). Size
 * alone cannot tell a current mount from a stale copy of equal length. Null: equal; otherwise why not.
 */
export async function mappedDifference(ctx: ToolContext, runnerFile: string, localFile: string, maxBytes: number): Promise<string | null> {
  let remote: { text: string; truncated: boolean };
  try {
    remote = await ctx.runner.readFile(runnerFile, { maxBytes, encoding: "base64" });
  } catch (e) {
    return `cannot be read on the connection to verify it (${e instanceof Error ? e.message : String(e)})`;
  }
  if (remote.truncated) return `is larger than ${maxBytes} bytes, too large to verify`;
  let local: Buffer;
  try {
    local = readFileSync(localFile);
  } catch {
    return "is missing at its mapped core-host path";
  }
  return sha256(Buffer.from(remote.text, "base64")) === sha256(local) ? null : "differs from its mapped core-host copy (SHA-256)";
}

/** The requested file must be byte-identical on both sides, or the call is refused: never diagnose a stale copy. */
export async function checkMapped(ctx: ToolContext, runnerFile: string, localFile: string, maxBytes: number): Promise<void> {
  const why = await mappedDifference(ctx, runnerFile, localFile, maxBytes);
  if (why) throw new Error(`${runnerFile} ${why}; lsp refuses mapped files it cannot verify as current`);
}

/** Display form: relative to the project root when inside it. */
export function shown(path: string, projectRoot: string | null): string {
  if (projectRoot && under(path, projectRoot)) return rest(path, projectRoot) || ".";
  return path;
}
