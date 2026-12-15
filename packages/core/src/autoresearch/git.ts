// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/git.ts
// Git runs as commands on the chat's connection through its Runner, so local and ssh projects behave alike.
import type { Runner } from "@apollo/plugin-sdk";
import { normalizePathSpec } from "./helpers.js";

export const AUTORESEARCH_BRANCH_PREFIX = "autoresearch/";
const BRANCH_NAME_MAX_LENGTH = 48;
const GIT_TIMEOUT_MS = 30_000;
const STATUS_MAX_OUTPUT = 1024 * 1024;

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** One command in the project folder; an exec failure (no shell, no git) reads as a failed command. */
export async function git(runner: Runner, root: string, ...args: string[]): Promise<GitResult> {
  try {
    const r = await runner.exec("git", { args, cwd: root, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: STATUS_MAX_OUTPUT });
    return { ok: r.exitCode === 0 && !r.timedOut, stdout: r.stdout, stderr: r.stderr.trim() || (r.timedOut ? "timed out" : "") };
  } catch (e) {
    return { ok: false, stdout: "", stderr: (e as Error).message };
  }
}

const failure = (r: GitResult) => r.stderr || r.stdout.trim() || "git failed";

export async function isRepo(runner: Runner, root: string): Promise<boolean> {
  const r = await git(runner, root, "rev-parse", "--is-inside-work-tree");
  return r.ok && r.stdout.trim() === "true";
}

/** The checked-out branch; null when detached or not a repo. */
export async function currentBranch(runner: Runner, root: string): Promise<string | null> {
  const r = await git(runner, root, "symbolic-ref", "--short", "-q", "HEAD");
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

export async function headSha(runner: Runner, root: string): Promise<string | null> {
  const r = await git(runner, root, "rev-parse", "HEAD");
  return r.ok && /^[0-9a-f]{7,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : null;
}

/** Dirty paths relative to the project folder (untracked included); empty outside a repo. */
export async function dirtyPaths(runner: Runner, root: string): Promise<{ path: string; untracked: boolean }[]> {
  const [status, prefix] = await Promise.all([
    git(runner, root, "-c", "core.quotePath=false", "status", "--porcelain=v1", "--untracked-files=all"),
    git(runner, root, "rev-parse", "--show-prefix"),
  ]);
  if (!status.ok) return [];
  return parseWorkDirDirtyPathsWithStatus(status.stdout, prefix.ok ? prefix.stdout.trim() : "");
}

export function normalizeStatusPath(rawPath: string): string {
  let p = rawPath.trim();
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  return normalizePathSpec(p);
}

export function relativizeGitPathToWorkDir(repoRelativePath: string, workDirPrefix: string): string | null {
  const p = normalizeStatusPath(repoRelativePath);
  const prefix = normalizePathSpec(workDirPrefix);
  if (prefix === "" || prefix === ".") return p;
  if (p === prefix) return ".";
  if (!p.startsWith(`${prefix}/`)) return null;
  return normalizePathSpec(p.slice(prefix.length + 1));
}

/** `git status --porcelain=v1` lines → work-dir-relative paths; both sides of a rename count. */
export function parseWorkDirDirtyPathsWithStatus(statusOutput: string, workDirPrefix: string): { path: string; untracked: boolean }[] {
  const out: { path: string; untracked: boolean }[] = [];
  for (const line of statusOutput.split("\n")) {
    const trimmed = line.trimEnd();
    if (trimmed.length < 4) continue;
    const untracked = trimmed.startsWith("??");
    for (const part of trimmed.slice(3).trim().split(" -> ")) {
      const rel = relativizeGitPathToWorkDir(part, workDirPrefix);
      if (rel !== null && rel.length > 0 && !out.some((e) => e.path === rel)) out.push({ path: rel, untracked });
    }
  }
  return out;
}

export type EnsureBranchResult = { ok: false; error: string } | { ok: true; branchName: string | null; created: boolean; warning?: string };

/**
 * Puts the project on an `autoresearch/*` branch when possible: kept as is when already on one, a fresh
 * `autoresearch/<goal-slug>-<yyyymmdd>` from a clean worktree, an error on a dirty one, and a warning outside git.
 */
export async function ensureAutoresearchBranch(runner: Runner, root: string, goal: string | null, today = new Date()): Promise<EnsureBranchResult> {
  if (!(await isRepo(runner, root)))
    return { ok: true, branchName: null, created: false, warning: "Not in a git repository: autoresearch will run without branch isolation, baseline reset, or auto-commits." };
  const branch = await currentBranch(runner, root);
  if (branch?.startsWith(AUTORESEARCH_BRANCH_PREFIX)) return { ok: true, branchName: branch, created: false };
  const dirty = await dirtyPaths(runner, root);
  if (dirty.length > 0) {
    const preview = dirty.slice(0, 5).map((d) => d.path).join(", ") + (dirty.length > 5 ? ` (+${dirty.length - 5} more)` : "");
    return { ok: false, error: `Worktree is dirty (${preview}). Commit or stash these changes before starting autoresearch: a fresh autoresearch/* branch needs a clean baseline.` };
  }
  const base = `${AUTORESEARCH_BRANCH_PREFIX}${slugifyGoal(goal)}-${dateStamp(today)}`;
  let name = base;
  for (let n = 2; (await git(runner, root, "show-ref", "--verify", "--quiet", `refs/heads/${name}`)).ok; n++) name = `${base}-${n}`;
  const r = await git(runner, root, "checkout", "-q", "-b", name);
  if (!r.ok) return { ok: false, error: `Failed to create autoresearch branch ${name}: ${failure(r)}` };
  return { ok: true, branchName: name, created: true };
}

export function slugifyGoal(goal: string | null): string {
  const s = (goal ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, BRANCH_NAME_MAX_LENGTH).replace(/-+$/g, "") || "session";
}

function dateStamp(d: Date): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/** Stages and commits everything under the project folder (harness setup); false when nothing was dirty. */
export async function commitAll(runner: Runner, root: string, message: string): Promise<{ committed: boolean; error?: string }> {
  if ((await dirtyPaths(runner, root)).length === 0) return { committed: false };
  const add = await git(runner, root, "add", "-A", "--", ".");
  if (!add.ok) return { committed: false, error: `git add failed: ${failure(add)}` };
  const commit = await git(runner, root, "commit", "-q", "-m", message);
  return commit.ok ? { committed: true } : { committed: false, error: `git commit failed: ${failure(commit)}` };
}

/** `keep`: commits only the run's modified files. */
export async function commitFiles(runner: Runner, root: string, files: string[], message: string): Promise<{ note?: string; error?: string }> {
  if (files.length === 0) return { note: "nothing to commit" };
  const add = await git(runner, root, "add", "-A", "--", ...files);
  if (!add.ok) return { error: `git add failed: ${failure(add)}` };
  if ((await git(runner, root, "diff", "--cached", "--quiet", "--", ...files)).ok) return { note: "nothing to commit" };
  const commit = await git(runner, root, "commit", "-q", "-m", message, "--", ...files);
  if (!commit.ok) return { error: `git commit failed: ${failure(commit)}` };
  const sha = await headSha(runner, root);
  return { note: sha ? `committed ${sha.slice(0, 12)}` : "committed" };
}

/**
 * `discard`/`crash`/`checks_failed`: on an autoresearch branch the worktree resets to HEAD (kept commits survive);
 * elsewhere only the paths the run changed since `preRunDirtyPaths` are restored or removed.
 */
export async function revertExperiment(runner: Runner, root: string, preRunDirtyPaths: string[], onAutoresearchBranch: boolean): Promise<{ note?: string; error?: string }> {
  if (onAutoresearchBranch) {
    const reset = await git(runner, root, "reset", "-q", "--hard", "HEAD");
    const clean = reset.ok ? await git(runner, root, "clean", "-fdq", "--", ".") : reset;
    return clean.ok ? { note: "worktree reset to HEAD" } : { error: `git reset/clean failed: ${failure(clean)}` };
  }
  const pre = new Set(preRunDirtyPaths);
  const changed = (await dirtyPaths(runner, root)).filter((d) => !pre.has(d.path));
  if (changed.length === 0) return { note: "nothing to revert" };
  const tracked = changed.filter((d) => !d.untracked).map((d) => d.path);
  const untracked = changed.filter((d) => d.untracked).map((d) => d.path);
  if (tracked.length) {
    const r = await git(runner, root, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked);
    if (!r.ok) return { error: `git restore failed: ${failure(r)}` };
  }
  if (untracked.length) {
    const r = await git(runner, root, "clean", "-fd", "--", ...untracked);
    if (!r.ok) return { error: `git clean failed: ${failure(r)}` };
  }
  return { note: `reverted ${changed.length} file${changed.length === 1 ? "" : "s"}` };
}
