// Source control for the owner's Source tab: what the project's repository holds right now (branch, working tree,
// worktrees, branches), one file's or one branch's diff, and staging. Every command runs on the connection's runner
// in the project root; nothing is committed, pushed, or rewritten here. Paths and branch names go through the same
// shell-inert filters the tools use, so a repository cannot inject into the command line.
import type { Runner } from "@apollo/plugin-sdk";
import { DIFF_MAX, bound, branchName, completeLines, git, parseNumstat, parsePorcelain, projectRootOf, quotePathspec } from "./git.js";

const LIST_MAX = 4 * 1024 * 1024;
const BRANCH_MAX = 60;
const PATHS_MAX = 200;
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
const US = "\x1f";

export interface SourceFile {
  path: string;
  /** untracked, modified, added, deleted, renamed, copied, conflicted. */
  status: string;
  /** Part of the change is in the index. */
  staged: boolean;
  /** Part of the change is only in the working tree (an untracked file counts). */
  unstaged: boolean;
  additions: number;
  deletions: number;
  origPath?: string;
}
export interface SourceWorktree { path: string; branch: string | null; head: string; main: boolean; locked: boolean }
export interface SourceBranch {
  name: string;
  head: string;
  subject: string;
  /** Committer date, ISO 8601. */
  when: string;
  /** Commits on this branch that `base` lacks, and the reverse; null when it could not be counted. */
  ahead: number | null;
  behind: number | null;
  /** Worktree that has it checked out, if any. */
  worktree: string | null;
  current: boolean;
}
export interface SourceOverview {
  repo: boolean;
  root: string;
  /** null when HEAD is detached or unborn. */
  branch: string | null;
  head: { sha: string; subject: string; when: string } | null;
  upstream: { name: string; ahead: number; behind: number } | null;
  files: SourceFile[];
  worktrees: SourceWorktree[];
  /** The branch others are compared against: main or master when it exists, else the current branch. */
  base: string | null;
  branches: SourceBranch[];
  /** Some list was cut at its output cap. */
  truncated: boolean;
}

const line = (s: string) => s.split("\n")[0]?.replace(/\r$/, "") ?? "";
const lines = (s: string) => s.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);

function parseWorktrees(text: string): SourceWorktree[] {
  const out: SourceWorktree[] = [];
  let cur: SourceWorktree | null = null;
  for (const l of text.split("\n").map((x) => x.replace(/\r$/, ""))) {
    if (l.startsWith("worktree ")) { cur = { path: l.slice(9), branch: null, head: "", main: out.length === 0, locked: false }; out.push(cur); }
    else if (!cur) continue;
    else if (l.startsWith("HEAD ")) cur.head = l.slice(5, 12);
    else if (l.startsWith("branch ")) cur.branch = l.slice(7).replace(/^refs\/heads\//, "");
    else if (l === "locked" || l.startsWith("locked ")) cur.locked = true;
  }
  return out;
}

/** The working tree as the Source tab shows it: one row per path, with what is staged and what is not. */
export function parseFiles(porcelain: string, numstat: string): SourceFile[] {
  const files = new Map<string, SourceFile>();
  for (const e of parsePorcelain(porcelain)) {
    const [x, y] = [e.xy[0] ?? " ", e.xy[1] ?? " "];
    const untracked = e.xy === "??";
    files.set(e.path, {
      path: e.path, status: e.status,
      staged: !untracked && x !== " " && x !== "!",
      unstaged: untracked || y !== " ",
      additions: 0, deletions: 0,
      ...(e.origPath ? { origPath: e.origPath } : {}),
    });
  }
  for (const n of parseNumstat(numstat)) {
    const f = files.get(n.path);
    if (f) { f.additions = n.additions; f.deletions = n.deletions; }
  }
  return [...files.values()];
}

/** `source/overview`: the repository state of a project root on the selected runner. */
export async function sourceOverview(params: unknown, runner: Runner): Promise<SourceOverview> {
  const root = await projectRootOf(params, runner);
  const empty: SourceOverview = { repo: false, root, branch: null, head: null, upstream: null, files: [], worktrees: [], base: null, branches: [], truncated: false };
  const inside = await git(runner, root, ["rev-parse", "--is-inside-work-tree"], 4096).catch(() => null);
  if (inside?.stdout.trim() !== "true") return empty;
  const top = line((await git(runner, root, ["rev-parse", "--show-toplevel"], 4096)).stdout) || root;
  // symbolic-ref names the branch even before its first commit; it exits 1 when HEAD is detached.
  const branch = line((await git(runner, root, ["symbolic-ref", "--short", "-q", "HEAD"], 4096).catch(() => ({ stdout: "" }))).stdout) || null;
  // Formats are double-quoted: `(` and `%` are inert there on sh, cmd and PowerShell, and git makes the separators itself.
  const headLine = line((await git(runner, root, ["log", "-1", '"--format=%H%x1f%s%x1f%cI"'], 8192).catch(() => ({ stdout: "" }))).stdout);
  const [sha, subject, when] = headLine.split(US);
  const head = sha ? { sha, subject: subject ?? "", when: when ?? "" } : null;
  // Unborn HEAD: nothing to diff against but the empty tree, which `changes` handles; the tab shows the index only.
  const diffBase = head ? ["HEAD"] : [];
  const [status, numstat, worktreesRaw, upstreamRaw, branchesRaw] = await Promise.all([
    git(runner, root, ["status", "--porcelain=v1", "--untracked-files=all"], LIST_MAX),
    head ? git(runner, root, ["diff", ...DIFF_FLAGS, "--numstat", ...diffBase, "--"], LIST_MAX) : Promise.resolve({ stdout: "", truncated: false }),
    git(runner, root, ["worktree", "list", "--porcelain"], LIST_MAX).catch(() => ({ stdout: "", truncated: false })),
    branch ? git(runner, root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], 4096).catch(() => null) : Promise.resolve(null),
    git(runner, root, ["for-each-ref", "--sort=-committerdate", `--count=${BRANCH_MAX}`, '"--format=%(refname:short)%1f%(objectname:short)%1f%(subject)%1f%(committerdate:iso-strict)%1f%(worktreepath)"', "refs/heads/"], LIST_MAX).catch(() => ({ stdout: "", truncated: false })),
  ]);
  let upstream: SourceOverview["upstream"] = null;
  const upName = upstreamRaw ? line(upstreamRaw.stdout) : "";
  if (upName) {
    const counts = line((await git(runner, root, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], 4096).catch(() => ({ stdout: "" }))).stdout).split(/\s+/);
    upstream = { name: upName, behind: Number(counts[0]) || 0, ahead: Number(counts[1]) || 0 };
  }
  const branches: SourceBranch[] = lines(completeLines(branchesRaw)).map((l) => {
    const [name = "", short = "", subj = "", date = "", wt = ""] = l.split(US);
    return { name, head: short, subject: subj, when: date, ahead: null, behind: null, worktree: wt || null, current: name === branch };
  }).filter((b) => b.name);
  const base = branches.some((b) => b.name === "main") ? "main" : branches.some((b) => b.name === "master") ? "master" : branch;
  if (base) {
    // One rev-list per branch, which is what git itself does for ahead/behind; bounded by BRANCH_MAX.
    await Promise.all(branches.filter((b) => b.name !== base).map(async (b) => {
      const counts = line((await git(runner, root, ["rev-list", "--left-right", "--count", `"${base}...${b.name}"`], 4096).catch(() => ({ stdout: "" }))).stdout).split(/\s+/);
      if (counts.length >= 2 && counts[0] !== "") { b.behind = Number(counts[0]) || 0; b.ahead = Number(counts[1]) || 0; }
    }));
    const baseBranch = branches.find((b) => b.name === base);
    if (baseBranch) { baseBranch.ahead = 0; baseBranch.behind = 0; }
  }
  return {
    repo: true, root: top, branch, head, upstream,
    files: parseFiles(completeLines(status), completeLines(numstat)),
    worktrees: parseWorktrees(worktreesRaw.stdout),
    base, branches,
    truncated: status.truncated || numstat.truncated || branchesRaw.truncated,
  };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** A new file shown as a diff against nothing, read from the runner rather than quoted into a command. */
async function untrackedDiff(runner: Runner, root: string, rel: string): Promise<string> {
  const sep = /[\\/]$/.test(root) ? "" : (root.includes("\\") && !root.includes("/") ? "\\" : "/");
  const file = await runner.readFile(root + sep + rel, { maxBytes: DIFF_MAX });
  if (file.text.includes("\0")) return `diff --git a/${rel} b/${rel}\nnew file\nBinary file ${rel} added\n`;
  const body = file.text.replace(/\r\n/g, "\n");
  const rows = body.split("\n");
  if (rows.at(-1) === "") rows.pop();
  const added = rows.map((l) => `+${l}`).join("\n");
  const tail = body.endsWith("\n") || !rows.length ? "" : "\n\\ No newline at end of file";
  return `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${rows.length} @@\n${added}${tail}${file.truncated ? "\n[truncated]" : ""}\n`;
}

export interface SourceDiff { diff: string; files: { path: string; additions: number; deletions: number }[] }

/**
 * `source/diff`: `{ path, staged? }` for one working-tree file (staged true: the index against HEAD; false: the
 * working tree against the index; absent: everything since HEAD), or `{ branch, base? }` for what a branch adds
 * over its base (three-dot, so the base's later commits are not shown as removals).
 */
export async function sourceDiff(params: unknown, runner: Runner): Promise<SourceDiff> {
  const root = await projectRootOf(params, runner);
  const p = obj(params);
  if (typeof p.branch === "string") {
    const branch = branchName(p.branch);
    const base = branchName(p.base ?? "main");
    const range = `"${base}...${branch}"`;
    // `statOnly`: the file list alone (the Redzone lanes), no diff text.
    const [diff, numstat] = await Promise.all([
      p.statOnly === true ? Promise.resolve({ stdout: "", truncated: false }) : git(runner, root, ["diff", ...DIFF_FLAGS, range, "--"], DIFF_MAX + 1),
      git(runner, root, ["diff", ...DIFF_FLAGS, "--numstat", range, "--"], LIST_MAX),
    ]);
    return { diff: bound(diff.stdout, DIFF_MAX, diff.truncated), files: parseNumstat(completeLines(numstat)) };
  }
  if (typeof p.path !== "string" || !p.path) throw new Error("invalid params: path or branch is required");
  const spec = quotePathspec(p.path);
  const status = line((await git(runner, root, ["status", "--porcelain=v1", "--untracked-files=all", "--", spec], 65536)).stdout);
  if (status.startsWith("??")) {
    const diff = await untrackedDiff(runner, root, p.path.replace(/\\/g, "/"));
    return { diff, files: [{ path: p.path, additions: Math.max(0, diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length), deletions: 0 }] };
  }
  const head = await git(runner, root, ["rev-parse", "--verify", "-q", "HEAD"], 4096).catch(() => null);
  const mode = p.staged === true ? ["--cached"] : p.staged === false ? [] : head ? ["HEAD"] : ["--cached"];
  const [diff, numstat] = await Promise.all([
    git(runner, root, ["diff", ...DIFF_FLAGS, ...mode, "--", spec], DIFF_MAX + 1),
    git(runner, root, ["diff", ...DIFF_FLAGS, "--numstat", ...mode, "--", spec], 65536),
  ]);
  return { diff: bound(diff.stdout, DIFF_MAX, diff.truncated), files: parseNumstat(completeLines(numstat)) };
}

export interface SourceStageResult { action: string; paths: string[] }

/**
 * `source/stage`: `{ action: "stage" | "unstage" | "discard", paths }`. Stage adds the paths (deletions included);
 * unstage takes them out of the index and leaves the working tree alone; discard restores tracked paths to the index
 * and deletes untracked ones. Discard is the only destructive one, and the client confirms it first.
 */
export async function sourceStage(params: unknown, runner: Runner): Promise<SourceStageResult> {
  const root = await projectRootOf(params, runner);
  const p = obj(params);
  const action = p.action;
  if (action !== "stage" && action !== "unstage" && action !== "discard") throw new Error("invalid params: action must be stage, unstage or discard");
  if (!Array.isArray(p.paths) || !p.paths.length || p.paths.length > PATHS_MAX || !p.paths.every((x) => typeof x === "string" && x)) throw new Error(`invalid params: paths must list 1 to ${PATHS_MAX} paths`);
  const paths = p.paths as string[];
  const specs = paths.map(quotePathspec);
  if (action === "stage") {
    await git(runner, root, ["add", "-A", "--", ...specs], 65536);
  } else if (action === "unstage") {
    const head = await git(runner, root, ["rev-parse", "--verify", "-q", "HEAD"], 4096).catch(() => null);
    await git(runner, root, head ? ["restore", "--staged", "--", ...specs] : ["rm", "-r", "--cached", "-q", "--", ...specs], 65536);
  } else {
    const status = parsePorcelain(completeLines(await git(runner, root, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...specs], LIST_MAX)));
    const untracked = new Set(status.filter((e) => e.xy === "??").map((e) => e.path));
    const norm = (s: string) => s.replace(/\\/g, "/");
    const clean = specs.filter((_, i) => untracked.has(norm(paths[i]!)));
    const restore = specs.filter((_, i) => !untracked.has(norm(paths[i]!)));
    if (restore.length) await git(runner, root, ["restore", "--worktree", "--", ...restore], 65536);
    if (clean.length) await git(runner, root, ["clean", "-f", "--", ...clean], 65536);
  }
  return { action, paths };
}
