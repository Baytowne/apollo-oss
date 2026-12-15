import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ExecResult, Runner, ToolContext, ToolHandler, ToolResult } from "@apollo/plugin-sdk";

export const TOOL_MAX = 64 * 1024;
export const DIFF_MAX = 256 * 1024;
const LIST_MAX = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const CHECKOUT_TIMEOUT_MS = 120_000;
// Repo-local config must not be able to run programs from a read-only tool.
const SAFE_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false"];
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

export interface StatusEntry {
  path: string;
  xy: string;
  status: string;
  origPath?: string;
}

export interface NumstatEntry {
  path: string;
  additions: number;
  deletions: number;
}

export interface ChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface Changes {
  files: ChangedFile[];
  diff: string;
}

/** Truncate to `max` UTF-8 bytes, appending a marker when cut (or when `truncated` says the source already was). */
export function bound(text: string, max: number, truncated = false): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max && !truncated) return text;
  const head = buf.length > max ? buf.subarray(0, max).toString("utf8") : text;
  return `${head}\n[truncated: output exceeded ${max} bytes]`;
}

/** Decode a Git C-style quoted path ("caf\303\251.txt"); unquoted input is returned as is. */
export function unquote(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  const parts: Buffer[] = [];
  for (const m of p.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/gsu)) {
    const esc = m[1];
    if (esc === undefined) parts.push(Buffer.from(m[0], "utf8"));
    else if (/^[0-7]{3}$/.test(esc)) parts.push(Buffer.from([parseInt(esc, 8)]));
    else parts.push(escapes[esc] !== undefined ? Buffer.from([escapes[esc]]) : Buffer.from(esc, "utf8"));
  }
  return Buffer.concat(parts).toString("utf8");
}

export function statusName(xy: string): string {
  if (xy === "??") return "untracked";
  if (xy === "!!") return "ignored";
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflicted";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("C")) return "copied";
  if (xy.includes("A")) return "added";
  if (xy.includes("D")) return "deleted";
  return "modified";
}

/** Parse `git status --porcelain=v1` (with or without `-b`). */
export function parsePorcelain(text: string): StatusEntry[] {
  const out: StatusEntry[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length < 4 || line.startsWith("## ")) continue;
    const xy = line.slice(0, 2);
    const rest = line.slice(3);
    const rename = /[RC]/.test(xy) ? /^("(?:[^"\\]|\\.)*"|.*?) -> ("(?:[^"\\]|\\.)*"|.*)$/.exec(rest) : null;
    if (rename) out.push({ path: unquote(rename[2]), origPath: unquote(rename[1]), xy, status: statusName(xy) });
    else out.push({ path: unquote(rest), xy, status: statusName(xy) });
  }
  return out;
}

function renameTarget(p: string): string {
  const s = unquote(p);
  const brace = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(s);
  if (brace) return (brace[1] + brace[3] + brace[4]).replace(/\/\//g, "/");
  const i = s.indexOf(" => ");
  return i >= 0 ? unquote(s.slice(i + 4)) : s;
}

/** Parse `git diff --numstat`; binary files count as 0/0, renames resolve to the new path. */
export function parseNumstat(text: string): NumstatEntry[] {
  const out: NumstatEntry[] = [];
  for (const raw of text.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(raw.replace(/\r$/, ""));
    if (!m) continue;
    out.push({ path: renameTarget(m[3]), additions: m[1] === "-" ? 0 : Number(m[1]), deletions: m[2] === "-" ? 0 : Number(m[2]) });
  }
  return out;
}

function headerPath(rest: string): string | null {
  if (rest.endsWith('"')) {
    const q = /"(?:[^"\\]|\\.)*"$/.exec(rest);
    if (q) return unquote(q[0]).replace(/^b\//, "");
  }
  const len = (rest.length - 5) / 2;
  if (Number.isInteger(len) && len > 0 && rest.startsWith("a/") && rest.slice(2 + len, 5 + len) === " b/" && rest.slice(5 + len) === rest.slice(2, 2 + len)) {
    return rest.slice(2, 2 + len);
  }
  const i = rest.lastIndexOf(" b/");
  return i >= 0 ? rest.slice(i + 3) : null;
}

function markerPath(field: string, prefix: string): string | null {
  const p = field.replace(/\t$/, "");
  if (p === "/dev/null") return null;
  const s = unquote(p);
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

/** Changed paths of a unified `git diff` (new path for renames/copies, old path for deletions). */
export function diffPaths(diff: string): string[] {
  const paths = new Set<string>();
  let active = false;
  let inHeader = false;
  let header: string | null = null;
  let minus: string | null = null;
  let plus: string | null = null;
  let target: string | null = null;
  const flush = () => {
    const p = target ?? plus ?? minus ?? header;
    if (active && p) paths.add(p);
  };
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      flush();
      active = inHeader = true;
      header = headerPath(line.slice(11));
      minus = plus = target = null;
    } else if (!inHeader) {
      continue;
    } else if (line.startsWith("@@")) {
      inHeader = false;
    } else if (line.startsWith("+++ ")) {
      plus = markerPath(line.slice(4), "b/");
    } else if (line.startsWith("--- ")) {
      minus = markerPath(line.slice(4), "a/");
    } else if (line.startsWith("rename to ")) {
      target = unquote(line.slice(10));
    } else if (line.startsWith("copy to ")) {
      target = unquote(line.slice(8));
    }
  }
  flush();
  return [...paths];
}

/**
 * Quote a user pathspec for cmd.exe or PowerShell on Windows and POSIX sh over SSH.
 * Only characters inert inside double quotes in all three shells are accepted.
 */
export function quotePathspec(p: string): string {
  const s = p.replace(/\\/g, "/");
  if (!s || s.length > 1024 || !/^[A-Za-z0-9._/ @+,=:~-]+$/.test(s)) {
    throw new Error(`Unsupported characters in path: ${JSON.stringify(p.slice(0, 200))}`);
  }
  return `"${s}"`;
}

function fields(input: unknown): Record<string, unknown> {
  const o = input ?? {};
  if (typeof o !== "object" || Array.isArray(o)) throw new Error("Input must be an object.");
  return o as Record<string, unknown>;
}

interface ToolInput {
  pathspec: string | null;
  staged: boolean;
}

function readInput(input: unknown): ToolInput {
  const { path, staged } = fields(input);
  if (path !== undefined && typeof path !== "string") throw new Error("`path` must be a string.");
  if (staged !== undefined && typeof staged !== "boolean") throw new Error("`staged` must be a boolean.");
  return { pathspec: path ? quotePathspec(path) : null, staged: staged === true };
}

/**
 * Validate a worktree target: relative to the project root, no traversal, nothing inside `.git`,
 * no Windows aliasing (trailing dots/spaces, alternate streams). Returns the normalized `a/b` form.
 */
export function worktreeTarget(p: unknown): string {
  if (typeof p !== "string" || !p.trim()) throw new Error("`targetPath` must be a non-empty path relative to the project root.");
  const s = p.replace(/\\/g, "/");
  if (s.startsWith("/") || /^[A-Za-z]:/.test(s)) throw new Error("`targetPath` must be relative to the project root.");
  const segs = s.split("/").filter((x) => x !== "" && x !== ".");
  if (!segs.length) throw new Error("`targetPath` must name a directory below the project root.");
  for (const seg of segs) {
    if (seg === "..") throw new Error("`targetPath` must not contain `..` segments.");
    // GIT~1 is the NTFS short name of `.git`.
    if (/^(\.git|git~\d+)$/i.test(seg)) throw new Error("`targetPath` must not point into `.git`.");
    if (/[. ]$/.test(seg) || seg.includes(":")) throw new Error(`Unsupported path segment: ${JSON.stringify(seg)}`);
  }
  const rel = segs.join("/");
  quotePathspec(rel);
  return rel;
}

/** Validate a branch name against a shell-inert subset of `git check-ref-format --branch`. */
export function branchName(b: unknown): string {
  if (
    typeof b !== "string" ||
    b.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b) ||
    /\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$/.test(b)
  ) {
    throw new Error(`Invalid branch name: ${JSON.stringify(typeof b === "string" ? b.slice(0, 200) : b)}`);
  }
  return b;
}

function readAddInput(input: unknown): { branch: string; target: string } {
  const { branch, targetPath } = fields(input);
  return { branch: branchName(branch), target: worktreeTarget(targetPath) };
}

function readRemoveInput(input: unknown): { target: string } {
  const { targetPath, confirm } = fields(input);
  const target = worktreeTarget(targetPath);
  if (confirm !== true) throw new Error("Removing a worktree requires `confirm: true`.");
  return { target };
}

interface GitOpts {
  cwd?: string;
  timeoutMs?: number;
}

async function execGit(ctx: ToolContext, args: string, opts: GitOpts = {}): Promise<ExecResult> {
  if (!ctx.projectRoot) throw new Error("No project root is set for this thread.");
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const res = await ctx.runner.exec(`git ${SAFE_CONFIG.join(" ")} ${args}`, {
    cwd: opts.cwd ?? ctx.projectRoot,
    timeoutMs,
    maxOutputBytes: TOOL_MAX * 2,
  });
  if (res.timedOut) throw new Error(`git timed out after ${timeoutMs} ms.`);
  return res;
}

async function runGit(ctx: ToolContext, args: string, opts?: GitOpts): Promise<{ stdout: string; truncated: boolean }> {
  const res = await execGit(ctx, args, opts);
  if (res.exitCode !== 0) {
    throw new Error(`git exited with code ${res.exitCode}: ${bound((res.stderr || res.stdout).trim(), 4096)}`);
  }
  return { stdout: res.stdout, truncated: res.truncated };
}

function tool<T>(read: (input: unknown) => T, run: (input: T, ctx: ToolContext) => Promise<ToolResult>): ToolHandler {
  return async (input, ctx) => {
    try {
      return await run(read(input), ctx);
    } catch (err) {
      return { output: err instanceof Error ? err.message : String(err), isError: true };
    }
  };
}

export const gitStatus = tool(readInput, async (input, ctx) => {
  const { stdout, truncated } = await runGit(ctx, `status --porcelain=v1 -b${input.pathspec ? ` -- ${input.pathspec}` : ""}`);
  return { output: bound(stdout, TOOL_MAX, truncated), locations: parsePorcelain(stdout).map((e) => e.path) };
});

export const gitDiff = tool(readInput, async (input, ctx) => {
  const staged = input.staged ? " --staged" : "";
  const pathspec = input.pathspec ? ` -- ${input.pathspec}` : "";
  const { stdout, truncated } = await runGit(ctx, `diff${staged} ${DIFF_FLAGS.join(" ")}${pathspec}`);
  const text = stdout ? bound(stdout, TOOL_MAX, truncated) : "No changes.";
  return { output: text, content: [{ type: "text", text }], locations: diffPaths(stdout) };
});

/**
 * Walk `rel` below the project root on the runner and return its absolute path. Every existing component
 * must be a real directory (symlinks/junctions could escape the repo). `exists` says whether the final
 * component must already exist (remove) or must not (add).
 */
async function resolveTarget(ctx: ToolContext, rel: string, exists: boolean): Promise<string> {
  if (!ctx.projectRoot) throw new Error("No project root is set for this thread.");
  const base = /[\\/]$/.test(ctx.projectRoot) ? ctx.projectRoot : `${ctx.projectRoot}/`;
  const segs = rel.split("/");
  for (const [i, seg] of segs.entries()) {
    const shown = segs.slice(0, i + 1).join("/");
    const entries = await ctx.runner.listDir(base + segs.slice(0, i).join("/")).catch(() => []);
    // Case-insensitive so a differently cased name cannot slip past a symlink on Windows/macOS.
    const matches = entries.filter((e) => e.name.toLowerCase() === seg.toLowerCase());
    if (!matches.length) {
      if (exists) throw new Error(`${shown} does not exist.`);
      break;
    }
    if (!exists && i === segs.length - 1) throw new Error(`${shown} already exists; choose a new target path.`);
    if (matches.some((e) => e.kind !== "dir")) throw new Error(`${shown} is not a plain directory (file, symlink or junction).`);
  }
  return base + rel;
}

export const gitWorktreeAdd = tool(readAddInput, async ({ branch, target }, ctx) => {
  const path = await resolveTarget(ctx, target, false);
  const existing = (await execGit(ctx, `rev-parse --verify --quiet "refs/heads/${branch}"`)).exitCode === 0;
  const args = existing
    ? `worktree add -- ${quotePathspec(target)} "${branch}"`
    : `worktree add -b "${branch}" -- ${quotePathspec(target)}`;
  await runGit(ctx, args, { timeoutMs: CHECKOUT_TIMEOUT_MS });
  return {
    output: JSON.stringify({ status: "created", path, targetPath: target, branch, newBranch: !existing }, null, 2),
    locations: [target],
  };
});

export const gitWorktreeRemove = tool(readRemoveInput, async ({ target }, ctx) => {
  const path = await resolveTarget(ctx, target, true);
  const [own, repo] = await Promise.all([
    runGit(ctx, "rev-parse --path-format=absolute --git-common-dir --git-dir --show-prefix", { cwd: path }),
    runGit(ctx, "rev-parse --path-format=absolute --git-common-dir"),
  ]);
  const [common, gitDir, prefix] = own.stdout.split("\n").map((l) => l.replace(/\r$/, ""));
  // A linked worktree has its own git dir under the shared common dir; the main worktree does not.
  if (!common || common !== repo.stdout.split("\n")[0]?.replace(/\r$/, "") || gitDir === common || prefix) {
    throw new Error(`${target} is not the top of a linked worktree of this repository.`);
  }
  const status = await runGit(ctx, "status --porcelain=v1 --untracked-files=all --ignore-submodules=none", { cwd: path });
  const dirty = parsePorcelain(completeLines(status));
  if (dirty.length || status.truncated) {
    const changes = dirty.map((e) => `${e.xy} ${e.path}`);
    const output = JSON.stringify({ status: "dirty", path, targetPath: target, changes }, null, 2);
    return {
      output: `Refusing to remove a worktree with uncommitted or untracked changes.\n${bound(output, TOOL_MAX, status.truncated)}`,
      locations: dirty.map((e) => `${target}/${e.path}`),
      isError: true,
    };
  }
  // Never --force: git re-checks cleanliness itself and refuses locked worktrees.
  await runGit(ctx, `worktree remove -- ${quotePathspec(target)}`);
  return { output: JSON.stringify({ status: "removed", path, targetPath: target }, null, 2), locations: [target] };
});

/** Run Git on the selected connection's runner, never on the plugin host's filesystem. `okExit` adds exit codes that are answers, not failures (diff --exit-code). */
export async function git(runner: Runner, cwd: string, args: string[], maxBuffer: number, okExit: number[] = []): Promise<{ stdout: string; truncated: boolean; exitCode: number | null }> {
  const result = await runner.exec(`git ${SAFE_CONFIG.join(" ")} ${args.join(" ")}`, {
    cwd, timeoutMs: TIMEOUT_MS, maxOutputBytes: maxBuffer, env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.timedOut) throw new Error(`git ${args[0]} timed out`);
  if (result.exitCode !== 0 && !(result.exitCode === null && result.truncated) && !(result.exitCode !== null && okExit.includes(result.exitCode)))
    throw new Error(`git ${args[0]} failed: ${bound((result.stderr || result.stdout).trim(), 1024)}`);
  // Runners append a marker to truncated stdout; never parse it as a Git status line.
  const stdout = result.truncated ? result.stdout.replace(/\n\[output truncated at \d+ bytes\]$/, "") : result.stdout;
  return { stdout, truncated: result.truncated, exitCode: result.exitCode };
}

/** Drop a partial trailing line from output cut off by maxBuffer. */
export const completeLines = (r: { stdout: string; truncated: boolean }) =>
  r.truncated ? r.stdout.slice(0, r.stdout.lastIndexOf("\n") + 1) : r.stdout;

/** Checks and returns an absolute project root that is a directory on the runner. */
export async function projectRootOf(params: unknown, runner: Runner): Promise<string> {
  const root = params && typeof params === "object" && "projectRoot" in params ? params.projectRoot : undefined;
  if (typeof root !== "string" || !root) throw new Error("invalid params: projectRoot (string) is required");
  if (!isAbsolute(root) && !/^[A-Za-z]:[\\/]/.test(root) && !/^\\\\[^\\]+\\[^\\]+/.test(root))
    throw new Error("invalid params: projectRoot must be an absolute path");
  const st = await runner.stat(root);
  if (st?.kind !== "dir") throw new Error("projectRoot is not a directory on this connection");
  return root;
}

/** RPC `changes`: staged, unstaged and untracked work against HEAD on the selected runner. */
export async function changes(params: unknown, runner: Runner): Promise<Changes> {
  const root = await projectRootOf(params, runner);

  const inside = await git(runner, root, ["rev-parse", "--is-inside-work-tree"], 4096).catch(() => null);
  if (inside?.stdout.trim() !== "true") return { files: [], diff: "" };
  const head = await git(runner, root, ["rev-parse", "--verify", "-q", "HEAD"], 4096).catch(() => null);
  const algorithm = (await git(runner, root, ["rev-parse", "--show-object-format"], 4096)).stdout.trim();
  if (algorithm !== "sha1" && algorithm !== "sha256") throw new Error(`unsupported Git object format: ${algorithm}`);
  // The empty tree is a Git object, not a shell redirection; works on sh, cmd and PowerShell.
  const base = head ? "HEAD" : createHash(algorithm).update("tree 0\0").digest("hex");

  const [status, numstat, diff] = await Promise.all([
    git(runner, root, ["status", "--porcelain=v1", "--untracked-files=all"], LIST_MAX),
    git(runner, root, ["diff", ...DIFF_FLAGS, "--numstat", base, "--"], LIST_MAX),
    git(runner, root, ["diff", ...DIFF_FLAGS, base, "--"], DIFF_MAX + 1),
  ]);

  const files = new Map<string, ChangedFile>();
  for (const e of parsePorcelain(completeLines(status))) {
    files.set(e.path, { path: e.path, status: e.status, additions: 0, deletions: 0 });
  }
  for (const n of parseNumstat(completeLines(numstat))) {
    const f = files.get(n.path) ?? { path: n.path, status: "modified", additions: 0, deletions: 0 };
    f.additions = n.additions;
    f.deletions = n.deletions;
    files.set(n.path, f);
  }
  return { files: [...files.values()], diff: bound(diff.stdout, DIFF_MAX, diff.truncated) };
}
