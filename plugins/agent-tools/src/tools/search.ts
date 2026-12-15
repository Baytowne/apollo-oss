import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { credentialPaths, PathGuard, type ExecResult, type Runner, type ToolContext, type ToolResult } from "@apollo/plugin-sdk";
import { int, str, tool } from "./util.js";

export const MAX_RESULTS = 200;
const MAX_LINE = 500;

/** The Apollo home's credentials, which searches never show; the core passes the home at activation. */
let guard = new PathGuard(credentialPaths(process.env.APOLLO_HOME || join(homedir(), ".apollo")));

/** Sets the Apollo home whose credentials `glob` and `grep` leave out. */
export function protectHome(home: string): void {
  guard = new PathGuard(credentialPaths(home));
}

/** What a search needs to know about the connection's shell. */
interface Shell {
  rg: boolean;
  /** cmd.exe or PowerShell: rg runs with literal arguments (no shell quoting), and there is no POSIX find/grep. */
  windows: boolean;
}

const posixQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A command line: fixed flags as plain strings, user-supplied text as `{ v }`, quoted only for a POSIX shell. */
type Argv = (string | { v: string })[];
const posixLine = (argv: Argv) => argv.map((t) => (typeof t === "string" ? t : posixQuote(t.v))).join(" ");
const literal = (argv: Argv) => argv.map((t) => (typeof t === "string" ? t : t.v));

/**
 * Stable identity of the connection a tool call runs on. The core is to pass it on `ToolContext.connection` (see the
 * code-navigation integration contract); `revision` changes whenever the connection's settings change. Identity facts
 * only: the call's `runner` is a per-call proxy and is never cached.
 */
export interface ConnectionIdentity {
  id: string;
  kind: string;
  revision?: string;
  /** The shell `Runner.exec` interprets commands with, as the command-jobs unit's `commandTargetFor` reports it. */
  shell?: "sh" | "cmd" | "powershell";
}

export const connectionOf = (ctx: ToolContext): ConnectionIdentity | undefined => {
  const c = (ctx as ToolContext & { connection?: unknown }).connection;
  return c && typeof c === "object" && typeof (c as ConnectionIdentity).id === "string" && typeof (c as ConnectionIdentity).kind === "string" ? (c as ConnectionIdentity) : undefined;
};

/** Probed shell facts expire so a tool installed later (rg) is noticed without a plugin restart. */
export const SHELL_TTL_MS = 10 * 60_000;

/** Per-call fallback when the core passes no connection identity: the SDK makes a fresh runner proxy per call. */
const shells = new WeakMap<Runner, Promise<Shell>>();
/** Shell facts by stable connection identity, kept across calls (and so across fresh runner proxies). */
const byConnection = new Map<string, { key: string; at: number; shell: Promise<Shell> }>();

const identityKey = (c: ConnectionIdentity) => `${c.kind}\0${c.revision ?? ""}\0${c.shell ?? ""}`;

/** Forgets cached shell facts: for one connection, or all of them. A search that fails as "rg not found" calls it. */
export function invalidateShell(ctx?: ToolContext): void {
  const c = ctx && connectionOf(ctx);
  if (!ctx) byConnection.clear();
  else if (c) byConnection.delete(c.id);
  if (ctx) shells.delete(ctx.runner);
}

/** Probe the runner's shell once: cmd.exe expands `%OS%`, POSIX shells echo it verbatim; then look for `rg`. */
export function probeShell(runner: Runner, ctx?: ToolContext, now = Date.now()): Promise<Shell> {
  const c = ctx && connectionOf(ctx);
  if (c) {
    const hit = byConnection.get(c.id);
    if (hit && hit.key === identityKey(c) && now - hit.at < SHELL_TTL_MS) return hit.shell;
    const entry = { key: identityKey(c), at: now, shell: probe(runner, c.shell) };
    entry.shell.catch(() => {
      if (byConnection.get(c.id) === entry) byConnection.delete(c.id);
    });
    byConnection.set(c.id, entry);
    return entry.shell;
  }
  let shell = shells.get(runner);
  if (!shell) {
    shell = probe(runner);
    shell.catch(() => shells.delete(runner));
    shells.set(runner, shell);
  }
  return shell;
}

/**
 * The shell comes from the connection identity when the core passes it. Otherwise `echo %OS%` tells cmd.exe (which
 * expands it) from POSIX sh; PowerShell prints it verbatim too and is then taken for POSIX, so a PowerShell connection
 * gets correct searches only once the identity carries `shell`.
 */
async function probe(runner: Runner, shell?: ConnectionIdentity["shell"]): Promise<Shell> {
  let windows = shell !== undefined && shell !== "sh";
  if (shell === undefined) {
    const os = await runner.exec("echo %OS%", { timeoutMs: 10_000 });
    // A failed probe (connection down) must not be cached as "no rg".
    if (os.exitCode !== 0) throw new Error(`shell probe failed: ${os.stderr.trim() || `exit code ${os.exitCode}`}`);
    windows = os.stdout.includes("Windows_NT");
  }
  const rg = await runner.exec("rg --version", { timeoutMs: 10_000 });
  // Only "rg is not installed" is a fact worth caching; any other failure (connection down, timeout) is not.
  if (rg.exitCode !== 0 && !missingProgram(rg)) throw new Error(`shell probe failed: ${rg.stderr.trim() || `exit code ${rg.exitCode}`}`);
  return { rg: rg.exitCode === 0, windows };
}

/** "Command not found" from sh (127) or cmd.exe (9009 / "is not recognized"): the cached facts are stale. */
const missingProgram = (res: { exitCode: number | null; stderr: string }) =>
  res.exitCode === 127 || res.exitCode === 9009 || /not recognized as an internal or external command|is not recognized as the name of a cmdlet|command not found/i.test(res.stderr);

/** One search result: the file it comes from (null for a `--` context-group separator), and the line shown for it. */
interface Entry {
  file: string | null;
  text: string;
}

/** `path NUL` entries, as `rg --files --null`, `rg -l --null` and `find -print0` write them. */
const files = (stdout: string): Entry[] => stdout.split("\0").filter(Boolean).map((file) => ({ file, text: file }));

/**
 * `path NUL line:text` lines from `rg -H --null` (context lines `line-text`, counts `n`), or `path NUL :line:text` from
 * BSD grep; a `--` line separates context groups; any other line without a file is dropped.
 */
const matches = (stdout: string): Entry[] =>
  stdout.split(/\r?\n/).flatMap((line): Entry[] => {
    if (line === "--") return [{ file: null, text: "--" }];
    const at = line.indexOf("\0");
    if (at <= 0) return [];
    const file = line.slice(0, at);
    return [{ file, text: `${file}:${line.slice(at + 1).replace(/^[:-]/, "")}` }];
  });

/** `path NUL count` lines; files with no match (grep -c lists them as 0) are left out. */
const counts = (stdout: string): Entry[] => matches(stdout).filter((e) => e.file !== null && !e.text.endsWith(":0"));

const isAbsPath = (p: string) => isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");

/** Where the runner resolves `path`: from `base` (the project root, or the runner's own working directory). */
const located = (path: string, base: string) => resolve(base, path);

/** Ask a project-less runner for its actual working directory (e.g. a Chat thread's scratch folder), rather than assuming `homedir()`. */
async function probeCwd(ctx: ToolContext): Promise<string | null> {
  const c = connectionOf(ctx);
  let cmd: string;
  if (c?.shell === "powershell") {
    cmd = "(Get-Location).Path";
  } else if (c?.shell === "cmd") {
    cmd = "cd";
  } else if (c?.shell === "sh") {
    cmd = "pwd";
  } else {
    const shell = await probeShell(ctx.runner, ctx).catch(() => null);
    if (!shell) return null;
    cmd = shell.windows ? "cd" : "pwd";
  }
  const res = await ctx.runner.exec(cmd, { timeoutMs: 10_000 }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  const out = res.stdout.trim();
  if (!out || /[\r\n\0]/.test(out) || !isAbsPath(out)) return null;
  return out;
}

/** Lazy base directory for resolving relative paths in one tool call; Work chats with a project use `projectRoot` with no extra exec. */
function baseResolver(ctx: ToolContext): () => Promise<string> {
  if (ctx.projectRoot !== null) {
    const root = ctx.projectRoot;
    return () => Promise.resolve(root);
  }
  // Only the core's own (local) runner can start somewhere other than its home (a Chat thread's scratch folder);
  // other project-less runners keep the old base without an extra round-trip.
  if (connectionOf(ctx)?.kind !== "local") return () => Promise.resolve(homedir());
  let p: Promise<string> | undefined;
  return () => (p ??= probeCwd(ctx).then((cwd) => cwd ?? ctx.runner.home().catch(() => homedir())));
}

/** A path argument that starts with `-` would be read as an option; `./-x` names the same entry. */
const operand = (path: string) => (path.startsWith("-") ? `./${path}` : path);

/** A search rooted at a credential (or another name for one) could only show protected content, so it is refused outright. */
async function refusal(path: string, getBase: () => Promise<string>): Promise<ToolResult | null> {
  const target = isAbsPath(path) ? resolve(path) : located(path, await getBase());
  if ((await guard.protectedAmong([target])).size === 0) return null;
  return { output: `Error: ${path} is an Apollo credential location; searches cannot look inside it.`, isError: true };
}

/** A search: ripgrep's argument list, or (POSIX shells without rg) a find/grep command line. */
type Plan = { rg: Argv } | { posix: Argv };

/**
 * Runs a search that names each result's file and drops results from Apollo credential files: a search of a parent
 * directory still walks them, so every result file is checked where it leads and against hard links before it is shown.
 * When cached shell facts point at a program that is gone, they are re-probed once and the search rebuilt.
 */

async function search(
  ctx: ToolContext,
  getBase: () => Promise<string>,
  build: (rg: boolean) => Plan,
  parse: (stdout: string) => Entry[],
  limit: number,
  noun: string,
): Promise<ToolResult> {
  const runOnce = async (): Promise<ExecResult> => {
    const shell = await probeShell(ctx.runner, ctx);
    const plan = build(shell.rg);
    const opts = { cwd: ctx.projectRoot ?? undefined, timeoutMs: 60_000 };
    if ("posix" in plan) {
      if (shell.windows) throw new Error("this Windows connection has no ripgrep (rg); install it to search here, or search with bash");
      return ctx.runner.exec(posixLine(plan.posix), opts);
    }
    // cmd.exe and PowerShell quote differently from each other and from sh; literal arguments need no quoting at all.
    if (shell.windows) {
      try {
        return await ctx.runner.exec("rg", { ...opts, args: literal(plan.rg) });
      } catch (e) {
        if (/ENOENT/.test(String(e))) return { exitCode: 127, stdout: "", stderr: String(e), truncated: false, timedOut: false };
        throw e;
      }
    }
    return ctx.runner.exec(posixLine(["rg", ...plan.rg]), opts);
  };
  let res = await runOnce();
  if (missingProgram(res) && connectionOf(ctx)) {
    invalidateShell(ctx);
    res = await runOnce();
  }
  // rg and grep exit 1 for "no matches"; find exits 1 on unreadable entries but still prints results.
  if (res.exitCode !== 0 && !(res.exitCode === 1 && !res.stderr.trim()) && !res.stdout.trim()) {
    return { output: `Error: ${res.stderr.trim() || `exit code ${res.exitCode}`}${res.timedOut ? " (timed out)" : ""}`, isError: true };
  }
  const entries = parse(res.stdout);
  const needsBase = entries.some((e) => e.file !== null && !isAbsPath(e.file));
  const base = needsBase ? await getBase() : null;
  const resolveHit = (file: string) => (isAbsPath(file) ? resolve(file) : located(file, base!));
  const hidden = await guard.protectedAmong(entries.flatMap((e): string[] => (e.file === null ? [] : [resolveHit(e.file)])));
  const lines: string[] = [];
  for (const e of entries) {
    if (e.file !== null && hidden.has(resolveHit(e.file))) continue;
    // A `--` separator only between two shown groups.
    if (e.file === null && (!lines.length || lines.at(-1) === "--")) continue;
    lines.push(e.text.replace(/^\.[\\/]/, ""));
  }
  if (lines.at(-1) === "--") lines.pop();
  if (!lines.length) return { output: `No ${noun} found.` };
  const shown = lines.slice(0, limit).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l));
  if (lines.length > limit || res.truncated || res.timedOut) shown.push(`[results truncated; showing first ${shown.length}]`);
  return { output: shown.join("\n") };
}

export const glob = tool(async (input, ctx) => {
  const pattern = str(input, "pattern");
  const dir = (str(input, "path", true) ?? ".").replace(/[\\/]+$/, "") || "/";
  const getBase = baseResolver(ctx);
  const refused = await refusal(dir, getBase);
  if (refused) return refused;
  // --no-config: a user ripgrep config could add --follow and walk symbolic links.
  const build = (rg: boolean): Plan =>
    rg
      ? { rg: ["--files", "--no-config", "--null", "--sort", "path", "--glob", { v: pattern }, { v: operand(dir) }] }
      : pattern.includes("/")
        ? // find -path `*` spans `/`, so `**/` collapses to nothing.
          { posix: ["find", { v: operand(dir) }, "-type", "f", "-path", { v: `${operand(dir)}/${pattern.replace(/\*\*\//g, "").replace(/\*\*/g, "*")}` }, "-not", "-path", "'*/.git/*'", "-print0"] }
        : { posix: ["find", { v: operand(dir) }, "-type", "f", "-name", { v: pattern }, "-not", "-path", "'*/.git/*'", "-print0"] };
  return search(ctx, getBase, build, files, MAX_RESULTS, "files");
});

export const MAX_CONTEXT = 10;
const OUTPUTS = ["content", "files", "count"] as const;
const CASES = ["sensitive", "insensitive", "smart"] as const;

function oneOf<T extends string>(input: Record<string, unknown>, key: string, allowed: readonly T[], fallback: T): T {
  const v = str(input, key, true) ?? fallback;
  if (!(allowed as readonly string[]).includes(v)) throw new Error(`${key} must be one of ${allowed.join(", ")}`);
  return v as T;
}

export const grep = tool(async (input, ctx) => {
  const pattern = str(input, "pattern");
  const path = str(input, "path", true) ?? ".";
  const fileGlob = str(input, "glob", true);
  const limit = Math.min(int(input, "maxResults") ?? MAX_RESULTS, MAX_RESULTS);
  const output = oneOf(input, "output", OUTPUTS, "content");
  const caseMode = oneOf(input, "case", CASES, "sensitive");
  const context = int(input, "context");
  if (context !== undefined && context > MAX_CONTEXT) throw new Error(`context must be at most ${MAX_CONTEXT}`);
  if (context !== undefined && output !== "content") throw new Error("context applies only to output content");
  const getBase = baseResolver(ctx);
  const refused = await refusal(path, getBase);
  if (refused) return refused;
  // Every flag below is fixed text or a bounded integer; only pattern, glob and path are user text ({ v }).
  const insensitive = caseMode === "insensitive" || (caseMode === "smart" && !/[A-Z]/.test(pattern));
  const mode = output === "files" ? ["-l"] : output === "count" ? ["-c"] : context ? ["-C", String(context)] : [];
  const build = (rg: boolean): Plan =>
    rg
      ? {
          rg: [
            "-n", "-H", "--null", "--no-heading", "--no-config", "--color", "never",
            ...(caseMode === "smart" ? ["-S"] : caseMode === "insensitive" ? ["-i"] : []),
            ...mode,
            ...(fileGlob ? ["--glob", { v: fileGlob }] : []),
            "-e", { v: pattern }, { v: operand(path) },
          ],
        }
      : {
          posix: [
            "grep", "-rnHE", "--null", "--exclude-dir=.git",
            ...(insensitive ? ["-i"] : []),
            ...mode,
            ...(fileGlob ? [{ v: `--include=${fileGlob}` }] : []),
            "-e", { v: pattern }, { v: operand(path) },
          ],
        };
  const noun = output === "content" ? "matches" : "matching files";
  return search(ctx, getBase, build, output === "files" ? files : output === "count" ? counts : matches, limit, noun);
});
