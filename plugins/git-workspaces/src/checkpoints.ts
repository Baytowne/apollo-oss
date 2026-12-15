import type { Runner } from "@apollo/plugin-sdk";
import { serialWorktree } from "./worktree-lock.js";
import { dependencyDir, excludeReason, parseRawZ, parseStatusZ, type RawChange } from "./task-isolation.js";

/**
 * Per-turn non-destructive Git checkpoints (`refs/apollo/checkpoints/<threadId>/<turnId>`).
 * Every snapshot is built in a private index (`<gitDir>/apollo-checkpoint.index`), never touching the
 * owner's `.git/index`, `HEAD`, or branches. Restoring a checkpoint automatically saves a pre-revert
 * backup tree first so any revert can itself be undone in one click.
 */

const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--literal-pathspecs"];
const TIMEOUT_MS = 30_000;
const LIST_MAX = 16 * 1024 * 1024;
const ARG_CHUNK = 6000;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

interface GitOpts { index?: string; allowFail?: boolean }

async function git(runner: Runner, cwd: string, args: string[], o: GitOpts = {}) {
  const env: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  if (o.index) env.GIT_INDEX_FILE = o.index;
  const r = await runner.exec("git", { args: [...SAFE, ...args], cwd, timeoutMs: TIMEOUT_MS, maxOutputBytes: LIST_MAX, env });
  if (r.timedOut) throw new Error(`git ${args[0]} timed out`);
  if (r.truncated) throw new Error(`git ${args[0]} output exceeded limit`);
  if (r.exitCode !== 0 && !o.allowFail) {
    throw new Error(`git ${args.slice(0, 2).join(" ")} failed (${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(0, 1200)}`);
  }
  return r;
}

const firstLine = (s: string) => s.split("\n")[0]!.replace(/\r$/, "");

function safeId(v: unknown, label: string): string {
  if (typeof v !== "string" || !ID_RE.test(v)) throw new Error(`Invalid ${label}`);
  return v;
}

function safeTree(v: unknown): string {
  if (typeof v !== "string" || !SHA_RE.test(v)) throw new Error("Invalid checkpoint tree");
  return v;
}

async function chunked(runner: Runner, cwd: string, args: string[], paths: string[], o: GitOpts = {}): Promise<void> {
  for (let i = 0; i < paths.length;) {
    const part: string[] = [];
    let len = 0;
    while (i < paths.length && (part.length === 0 || len + paths[i]!.length < ARG_CHUNK)) {
      len += paths[i]!.length + 3;
      part.push(paths[i++]!);
    }
    await git(runner, cwd, [...args, "--", ...part], o);
  }
}

async function repoDirs(runner: Runner, root: string): Promise<{ top: string; gitDir: string } | null> {
  const r = await git(runner, root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir"], { allowFail: true });
  if (r.exitCode !== 0) return null;
  const lines = r.stdout.split("\n").map((l) => l.replace(/\r$/, ""));
  if (!lines[0] || !lines[1]) return null;
  return { top: lines[0], gitDir: lines[1] };
}

/** Snapshot tracked + staged + allowed untracked working-tree files into a Git tree object using a private index. */
async function snapshotWorkingTree(runner: Runner, top: string, gitDir: string, indexName = "apollo-checkpoint.index"): Promise<{ tree: string; head: string | null; branch: string | null }> {
  const index = `${gitDir}/${indexName}`;
  const [headRes, branchRes] = await Promise.all([
    git(runner, top, ["rev-parse", "--verify", "HEAD"], { allowFail: true }),
    git(runner, top, ["symbolic-ref", "--short", "HEAD"], { allowFail: true }),
  ]);
  const head = headRes.exitCode === 0 ? firstLine(headRes.stdout) : null;
  const branch = branchRes.exitCode === 0 ? firstLine(branchRes.stdout) : null;

  if (head) {
    // Seed private index from HEAD + owner's staged changes without mutating owner's index.
    const [stagedRes] = await Promise.all([
      git(runner, top, ["diff-index", "--cached", "-z", "--no-renames", "HEAD"]),
      git(runner, top, ["read-tree", "HEAD"], { index }),
    ]);
    const staged = parseRawZ(stagedRes.stdout);
    const removed = staged.filter((c) => !c.newBlob).map((c) => c.path);
    const updated = staged.filter((c) => c.newBlob && c.status !== "U");
    if (removed.length) await chunked(runner, top, ["update-index", "--force-remove"], removed, { index });
    for (let i = 0; i < updated.length; i += 50) {
      const args = ["update-index", "--add"];
      for (const c of updated.slice(i, i + 50)) args.push("--cacheinfo", c.newMode, c.newBlob!, c.path);
      await git(runner, top, args, { index });
    }
  } else {
    await git(runner, top, ["read-tree", "--empty"], { index });
  }

  // Stage tracked working-tree edits/deletions into private index.
  await git(runner, top, ["add", "-u"], { index });
  // Stage allowed non-ignored untracked files (skip secrets and dependency directories).
  const status = parseStatusZ((await git(runner, top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { index })).stdout);
  const add: string[] = [];
  const skippedDeps = new Set<string>();
  for (const e of status) {
    if (e.xy !== "??") continue;
    const reason = excludeReason(e.path);
    if (reason === "dependency") skippedDeps.add(dependencyDir(e.path));
    else if (!reason) add.push(e.path);
  }
  if (add.length) await chunked(runner, top, ["add", "-f"], add, { index });
  const tree = firstLine((await git(runner, top, ["write-tree"], { index })).stdout);
  return { tree, head, branch };
}

async function diffTrees(runner: Runner, top: string, a: string, b: string): Promise<RawChange[]> {
  return parseRawZ((await git(runner, top, ["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", a, b])).stdout);
}

export interface CaptureResult {
  ok: true;
  tree: string;
  head: string | null;
  branch: string | null;
  capturedAt: string;
  ref: string;
}

export async function checkpointCapture(params: unknown, runner: Runner): Promise<CaptureResult | { ok: false; reason: string }> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const root = typeof p.projectRoot === "string" && p.projectRoot ? p.projectRoot : null;
  if (!root) return { ok: false, reason: "no_project_root" };
  const threadId = safeId(p.threadId, "threadId");
  const turnId = safeId(p.turnId, "turnId");
  // slot "end": the snapshot after a turn (Desk rewind's "changed since" check), in its own private index so it never
  // contends with the next turn's start capture.
  if (p.slot !== undefined && p.slot !== "end") throw new Error("Invalid slot");
  const end = p.slot === "end";
  const dirs = await repoDirs(runner, root);
  if (!dirs) return { ok: false, reason: "not_a_git_repo" };
  // Shares the worktree's lock with session/task preview, apply, undo and cleanup (worktree-lock.ts).
  return serialWorktree(dirs.gitDir, async () => {
    const { tree, head, branch } = await snapshotWorkingTree(runner, dirs.top, dirs.gitDir, end ? "apollo-checkpoint-end.index" : undefined);
    const ref = `refs/apollo/checkpoints/${threadId}/${turnId}${end ? "-end" : ""}`;
    await git(runner, dirs.top, ["update-ref", ref, tree]);
    return { ok: true as const, tree, head, branch, capturedAt: new Date().toISOString(), ref };
  });
}

export interface CheckpointDiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
}

export async function checkpointDiff(params: unknown, runner: Runner): Promise<{ tree: string; files: CheckpointDiffFile[] }> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const root = typeof p.projectRoot === "string" && p.projectRoot ? p.projectRoot : null;
  if (!root) throw new Error("projectRoot is required");
  const tree = safeTree(p.tree);
  const dirs = await repoDirs(runner, root);
  if (!dirs) throw new Error(`${root} is not inside a Git working tree`);
  // Verify the saved tree object still exists in this repository.
  await git(runner, dirs.top, ["cat-file", "-t", tree]);
  const current = await serialWorktree(dirs.gitDir, () => snapshotWorkingTree(runner, dirs.top, dirs.gitDir));
  // Compare checkpoint tree (before) -> current tree (now) so status reflects what changed since the checkpoint.
  const raw = await diffTrees(runner, dirs.top, tree, current.tree);
  const files: CheckpointDiffFile[] = raw.map((c) => ({
    path: c.path,
    status: !c.oldBlob ? "added" : !c.newBlob ? "deleted" : "modified",
  }));
  return { tree, files };
}

export async function checkpointRestore(params: unknown, runner: Runner): Promise<{ ok: true; tree: string; backupTree: string; restored: string[]; removed: string[] }> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const root = typeof p.projectRoot === "string" && p.projectRoot ? p.projectRoot : null;
  if (!root) throw new Error("projectRoot is required");
  const threadId = safeId(p.threadId, "threadId");
  const targetTree = safeTree(p.tree);
  const dirs = await repoDirs(runner, root);
  if (!dirs) throw new Error(`${root} is not inside a Git working tree`);
  await git(runner, dirs.top, ["cat-file", "-t", targetTree]);
  return serialWorktree(dirs.gitDir, () => restoreLocked(runner, dirs, threadId, targetTree));
}

async function restoreLocked(runner: Runner, dirs: { top: string; gitDir: string }, threadId: string, targetTree: string): Promise<{ ok: true; tree: string; backupTree: string; restored: string[]; removed: string[] }> {
  // Always snapshot the current working tree into a safety backup ref before modifying anything.
  const current = await snapshotWorkingTree(runner, dirs.top, dirs.gitDir);
  const stamp = Date.now().toString(36);
  const backupRef = `refs/apollo/checkpoints/${threadId}/backup-${stamp}`;
  await git(runner, dirs.top, ["update-ref", backupRef, current.tree]);

  // Diff current -> targetTree: files absent in targetTree are removed; files present in targetTree are checked out.
  const changes = await diffTrees(runner, dirs.top, current.tree, targetTree);
  const removed = changes.filter((c) => !c.newBlob).map((c) => c.path);
  const restored = changes.filter((c) => !!c.newBlob).map((c) => c.path);

  const index = `${dirs.gitDir}/apollo-checkpoint.index`;
  if (removed.length) {
    await git(runner, dirs.top, ["read-tree", current.tree], { index });
    await chunked(runner, dirs.top, ["rm", "-f", "-q", "--ignore-unmatch"], removed, { index });
  }
  if (restored.length) {
    await git(runner, dirs.top, ["read-tree", targetTree], { index });
    await chunked(runner, dirs.top, ["checkout-index", "-f"], restored, { index });
  }
  return { ok: true, tree: targetTree, backupTree: current.tree, restored, removed };
}
