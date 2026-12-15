import { createHash } from "node:crypto";
import type { Runner, ToolContext, ToolHandler, ToolResult } from "@apollo/plugin-sdk";
import { serialWorktree } from "./worktree-lock.js";

/**
 * Optional worktree isolation for task children, with checkpointed apply back to the parent checkout.
 *
 * Model: every state is a Git tree object built through a private index file (GIT_INDEX_FILE), so nothing is committed
 * and the owner's own index, HEAD and branches are never written.
 * - base:   the parent working tree when the task starts (HEAD + staged + unstaged + allowed untracked files)
 * - result: the child worktree when previewed (base + the child's edits)
 * - apply:  writes result - base into the parent only for paths whose parent content still equals base (blob hash).
 * Every write is journalled in the manifest with before/after blob ids and modes first, then verified after. Undo
 * restores before only for paths that still hold the after blob and refuses when it detects any other content.
 * Detection is not a lock: an edit landing between the final check and Git's per-file write can still be overwritten;
 * the post-write verification then reports that path instead of hiding it.
 * Concurrent Apollo applies on one repository serialise on a ref created with Git's create-if-absent update
 * (cross-process, lockfile based). Owner editors take no lock, so they are guarded by the hash checks instead.
 *
 * Ownership: Apollo owns the worktree directory, its branch `apollo/task-<id>`, the refs under
 * `refs/apollo/tasks/<id>/` and the manifest in the worktree's private git dir. Nothing else is created or removed.
 */

export const MANIFEST_SCHEMA = "apollo.task-isolation_v1";
export const MANIFEST_FILE = "apollo-task_v1.json";
export const LOCK_REF = "refs/apollo/apply-lock";
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--literal-pathspecs"];
const TIMEOUT_MS = 120_000;
const LIST_MAX = 16 * 1024 * 1024;
const ARG_CHUNK = 6000; // characters of paths per command: under cmd.exe/CreateProcess limits with room to spare
const SHOW_MAX = 200;

export type ExcludeReason = "secret" | "dependency";
export interface PathNote { path: string; reason: ExcludeReason }
export interface DirtyPath { path: string; status: string }
export interface CheckpointEntry {
  path: string;
  /** Blob id in the parent before the write (= base); null: absent. */
  before: string | null;
  /** Blob id written (= result); null: deleted. */
  after: string | null;
  /** Git modes (100644 file, 100755 executable, 120000 symlink whose blob is the link target); null: absent. */
  beforeMode: string | null;
  afterMode: string | null;
}

/** Where a journalled path stands now: at its before content+mode, at its after content+mode, or neither. */
export interface JournalState { path: string; at: "before" | "after" | "other" }

/** task: a task child's worktree (apollo/task-<id>); session: a whole session's (apollo/session-<id>, Desk). Same rules. */
export type IsolationKind = "task" | "session";

export interface TaskIsolationManifest_v1 {
  schema: typeof MANIFEST_SCHEMA;
  /** Omitted on task worktrees (every manifest written before sessions). */
  kind?: "session";
  taskId: string;
  repoRoot: string;
  commonDir: string;
  worktree: string;
  gitDir: string;
  branch: string;
  baseHead: string;
  baseTree: string;
  /** Owner changes carried into the worktree (tracked edits, staged, deletions, allowed untracked). */
  carried: DirtyPath[];
  /** Untracked owner files deliberately not carried, by reason. */
  excluded: PathNote[];
  /** Ignored owner paths (collapsed per folder) that are not carried: dependencies, build output, ignored local config. */
  ignored: string[];
  createdAt: string;
  state: "ready" | "applying" | "applied" | "undoing" | "discarded";
  apply?: { resultTree: string; startedAt: string; finishedAt?: string; entries: CheckpointEntry[]; mismatched?: string[] };
}

export interface PreviewFile {
  path: string;
  change: "added" | "modified" | "deleted";
  /** unchanged: parent still has base; drifted: owner changed it since base; same: parent already has the result. */
  parent: "unchanged" | "drifted" | "same";
}

export interface Preview {
  taskId: string;
  branch: string;
  worktree: string;
  baseHead: string;
  baseTree: string;
  resultTree: string;
  state: TaskIsolationManifest_v1["state"];
  files: PreviewFile[];
  conflicts: string[];
  /** Untracked child files left out of the result (secret-looking or dependency folders). */
  excluded: PathNote[];
  /** Child commits on the task branch; apply uses the working tree, never the commits. */
  childCommits: boolean;
  blocked: string[];
  /** Facts that do not block: e.g. the parent's HEAD moved since base (apply still checks every path's content). */
  notes: string[];
  /** After an interrupted apply or undo: where each journalled path stands now. */
  journal?: JournalState[];
  stat: string;
}

// ---------- classification ----------

const DEP_DIRS = new Set(["node_modules", ".venv", "venv", "__pycache__", ".pnpm-store", "bower_components", ".tox", ".gradle"]);
const SECRET_NAME = /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore)|credentials(?:\..+)?|.*secrets?\.(?:json|ya?ml|toml))$/i;
const SECRET_OK = /^\.env\.(?:example|sample|template|dist)$/i;

/**
 * Why an UNTRACKED path is not carried into (or out of) a task worktree; null: carried. Only untracked files are
 * classified. Tracked or staged files are always carried, secret-looking names and vendored dependency files included,
 * because they are already part of the repository; dropping them would silently lose owner work.
 */
export function excludeReason(path: string): ExcludeReason | null {
  const segs = path.split("/");
  if (segs.slice(0, -1).some((s) => DEP_DIRS.has(s))) return "dependency";
  const name = segs.at(-1) ?? "";
  if (SECRET_NAME.test(name) && !SECRET_OK.test(name)) return "secret";
  return null;
}

/** `a/node_modules/x/y.js` → `a/node_modules/`: dependency folders are reported once, not file by file. */
export function dependencyDir(path: string): string {
  const segs = path.split("/");
  const i = segs.findIndex((s, n) => n < segs.length - 1 && DEP_DIRS.has(s));
  return i < 0 ? path : `${segs.slice(0, i + 1).join("/")}/`;
}

export function taskIdOf(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v)) throw new Error(`Invalid task id: ${JSON.stringify(v)}`);
  return v;
}

export const taskBranch = (id: string, kind: IsolationKind = "task") => `apollo/${kind}-${id}`;
export const taskRef = (id: string, which: "base" | "result" | "discarded", kind: IsolationKind = "task") => `refs/apollo/${kind}s/${id}/${which}`;
const kindOf = (m: TaskIsolationManifest_v1): IsolationKind => m.kind ?? "task";
/** What to run to put back an interrupted apply, in the words of the caller's surface. */
const undoHint = (m: TaskIsolationManifest_v1) => (kindOf(m) === "session" ? "undo the session's apply" : "run git_task_undo");

// ---------- git plumbing on the selected runner ----------

interface GitOpts { index?: string; max?: number; allowFail?: boolean }
interface GitOut { code: number | null; stdout: string; stderr: string }

async function git(runner: Runner, cwd: string, args: string[], o: GitOpts = {}): Promise<GitOut> {
  const env: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  if (o.index) env.GIT_INDEX_FILE = o.index;
  // Literal arguments, no shell: any file name is safe on cmd, PowerShell and sh runners.
  const r = await runner.exec("git", { args: [...SAFE, ...args], cwd, timeoutMs: TIMEOUT_MS, maxOutputBytes: o.max ?? LIST_MAX, env });
  if (r.timedOut) throw new Error(`git ${args[0]} timed out`);
  // A cut-off listing would silently drop paths; refuse instead of guessing.
  if (r.truncated) throw new Error(`git ${args[0]} output exceeded ${o.max ?? LIST_MAX} bytes; refusing to work from a partial listing`);
  if (r.exitCode !== 0 && !o.allowFail) throw new Error(`git ${args.slice(0, 2).join(" ")} failed (${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(0, 2000)}`);
  return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

const line = (s: string) => s.split("\n")[0]!.replace(/\r$/, "");

/** Runs `args` once per chunk of `paths`, keeping each command line short. */
async function chunked(runner: Runner, cwd: string, args: string[], paths: string[], o: GitOpts = {}): Promise<void> {
  for (let i = 0; i < paths.length;) {
    const part: string[] = [];
    let len = 0;
    while (i < paths.length && (part.length === 0 || len + paths[i]!.length < ARG_CHUNK)) { len += paths[i]!.length + 3; part.push(paths[i++]!); }
    await git(runner, cwd, [...args, "--", ...part], o);
  }
}

/** `git status --porcelain=v1 -z` → entries; renames carry the old path, which is skipped. */
export function parseStatusZ(text: string): { xy: string; path: string }[] {
  const out: { xy: string; path: string }[] = [];
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.length < 4) continue;
    const xy = p.slice(0, 2);
    out.push({ xy, path: p.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return out;
}

export interface RawChange { path: string; status: string; oldMode: string; newMode: string; oldBlob: string | null; newBlob: string | null }

/** `git diff-tree -r -z --no-renames` raw output. */
export function parseRawZ(text: string): RawChange[] {
  const out: RawChange[] = [];
  const parts = text.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(parts[i]!.replace(/^\n/, ""));
    if (!m) { i--; continue; }
    const zero = (o: string) => (/^0+$/.test(o) ? null : o);
    out.push({ path: parts[i + 1]!, status: m[5]!, oldMode: m[1]!, newMode: m[2]!, oldBlob: zero(m[3]!), newBlob: zero(m[4]!) });
  }
  return out;
}

async function diffTrees(runner: Runner, cwd: string, a: string, b: string): Promise<RawChange[]> {
  return parseRawZ((await git(runner, cwd, ["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", a, b])).stdout);
}

interface Snapshot { tree: string; excluded: PathNote[] }

/**
 * Tree of the working tree at `cwd`, built in the private index `index` starting from `start`:
 * tracked changes and deletions (`add -u`), then untracked files that are neither ignored nor excluded.
 */
async function snapshot(runner: Runner, cwd: string, index: string, start: { tree: string } | { staged: true }): Promise<Snapshot> {
  // One-way merge (-m) keeps the stat data of entries that match the tree, so a reused private index only rehashes
  // changed files. -i makes it index-only: plain -m refuses ("not uptodate") when a reused entry no longer matches its
  // working file, which is normal here. Without -u nothing in any working tree is touched.
  if ("tree" in start) await git(runner, cwd, ["read-tree", "-m", "-i", start.tree], { index });
  else await stageOwnerIndex(runner, cwd, index);
  await git(runner, cwd, ["add", "-u"], { index });
  const status = parseStatusZ((await git(runner, cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { index })).stdout);
  const excluded: PathNote[] = [];
  const add: string[] = [];
  const depDirs = new Set<string>();
  for (const e of status) {
    if (e.xy !== "??") continue;
    const reason = excludeReason(e.path);
    if (reason === "dependency") depDirs.add(dependencyDir(e.path));
    else if (reason) excluded.push({ path: e.path, reason });
    else add.push(e.path);
  }
  for (const d of depDirs) excluded.push({ path: d, reason: "dependency" });
  await chunked(runner, cwd, ["add", "-f"], add, { index });
  return { tree: line((await git(runner, cwd, ["write-tree"], { index })).stdout), excluded };
}

/** Copy the owner's staged state into a private index without touching the owner's index file. */
async function stageOwnerIndex(runner: Runner, cwd: string, index: string): Promise<void> {
  const staged = parseRawZ((await git(runner, cwd, ["diff-index", "--cached", "-z", "--no-renames", "HEAD"])).stdout);
  const conflicted = [...new Set(staged.filter((c) => c.status === "U").map((c) => c.path))];
  if (conflicted.length) throw new Error(`The checkout has unresolved merge conflicts (${show(conflicted)}); resolve them before isolating a task.`);
  await git(runner, cwd, ["read-tree", "HEAD"], { index });
  const removed = staged.filter((c) => !c.newBlob).map((c) => c.path);
  const updated = staged.filter((c) => c.newBlob);
  if (removed.length) await chunked(runner, cwd, ["update-index", "--force-remove"], removed, { index });
  for (let i = 0; i < updated.length; i += 50) {
    const args = ["update-index", "--add"];
    for (const c of updated.slice(i, i + 50)) args.push("--cacheinfo", c.newMode, c.newBlob!, c.path);
    await git(runner, cwd, args, { index });
  }
}

const show = (paths: string[]) => (paths.length > 20 ? `${paths.slice(0, 20).join(", ")} and ${paths.length - 20} more` : paths.join(", "));

async function repoInfo(runner: Runner, root: string): Promise<{ top: string; common: string }> {
  const out = (await git(runner, root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).stdout.split("\n").map((l) => l.replace(/\r$/, ""));
  if (!out[0] || !out[1]) throw new Error(`${root} is not inside a Git working tree`);
  return { top: out[0], common: out[1] };
}

const trimSep = (p: string) => p.replace(/[\\/]+$/, "");
const norm = (p: string) => trimSep(p.replace(/\\/g, "/")).toLowerCase();
const inside = (child: string, parent: string) => norm(child) === norm(parent) || norm(child).startsWith(`${norm(parent)}/`);

// ---------- manifest ----------

async function writeManifest(runner: Runner, m: TaskIsolationManifest_v1): Promise<void> {
  await runner.writeFile(`${m.gitDir}/${MANIFEST_FILE}`, `${JSON.stringify(m, null, 2)}\n`);
}

/** Find a task's worktree through Git's own worktree list, then read and check its manifest. */
export async function loadTask(runner: Runner, projectRoot: string, rawId: unknown, kind: IsolationKind = "task"): Promise<TaskIsolationManifest_v1> {
  const id = taskIdOf(rawId);
  const { top, common } = await repoInfo(runner, projectRoot);
  const list = (await git(runner, top, ["worktree", "list", "--porcelain"])).stdout.split("\n").map((l) => l.replace(/\r$/, ""));
  let path: string | null = null;
  let found: string | null = null;
  for (const field of list) {
    if (field.startsWith("worktree ")) path = field.slice(9);
    else if (field === `branch refs/heads/${taskBranch(id, kind)}` && path) { found = path; break; }
    else if (field === "") path = null;
  }
  if (!found) throw new Error(`No ${kind} worktree for ${id} in this repository (branch ${taskBranch(id, kind)} is not checked out in a worktree).`);
  const gitDir = line((await git(runner, found, ["rev-parse", "--path-format=absolute", "--git-dir"])).stdout);
  const { text } = await runner.readFile(`${gitDir}/${MANIFEST_FILE}`, { maxBytes: LIST_MAX });
  const m = JSON.parse(text) as TaskIsolationManifest_v1;
  // Compared through Git's own absolute paths: listed worktree paths may differ by symlinks or separators.
  if (m.schema !== MANIFEST_SCHEMA || m.taskId !== id || kindOf(m) !== kind || norm(m.commonDir) !== norm(common) || norm(m.gitDir) !== norm(gitDir))
    throw new Error(`The manifest of ${kind} ${id} does not match its worktree; refusing to act on it.`);
  return m;
}

/**
 * Loads a task and runs `fn` holding its worktree's lock (worktree-lock.ts), with the manifest read again inside the
 * lock so a queued call sees what the call before it wrote.
 */
export async function withTask<T>(runner: Runner, projectRoot: string, rawId: unknown, kind: IsolationKind, fn: (m: TaskIsolationManifest_v1) => Promise<T>): Promise<T> {
  const first = await loadTask(runner, projectRoot, rawId, kind);
  return serialWorktree(first.gitDir, async () => fn(await loadTask(runner, projectRoot, rawId, kind)));
}

// ---------- prepare ----------

export interface PrepareParams { projectRoot: string; taskId: string; worktreeRoot?: string; kind?: IsolationKind }

/**
 * Create `apollo/task-<id>` at HEAD in a new linked worktree outside the repo and fill it with the parent's current
 * state, dirty work included. The parent's files, index, HEAD and branches are left untouched.
 */
export async function prepareTask(runner: Runner, p: PrepareParams): Promise<TaskIsolationManifest_v1> {
  const taskId = taskIdOf(p.taskId);
  const kind = p.kind ?? "task";
  const { top, common } = await repoInfo(runner, p.projectRoot);
  const head = await git(runner, top, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { allowFail: true });
  if (head.code !== 0) throw new Error(`A ${kind} worktree needs a commit to branch from; this repository has none yet.`);
  const baseHead = line(head.stdout);
  const branch = taskBranch(taskId, kind);
  if ((await git(runner, top, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { allowFail: true })).code === 0)
    throw new Error(`Branch ${branch} already exists; ${kind} ${taskId} is already isolated or was left behind. Use its preview or cleanup instead.`);

  const unmerged = (await git(runner, top, ["ls-files", "-u", "-z"])).stdout;
  if (unmerged) throw new Error(`The checkout has unresolved merge conflicts (${show([...new Set(unmerged.split("\0").filter(Boolean).map((e) => e.slice(e.indexOf("\t") + 1)))])}); resolve them before isolating a ${kind}.`);

  const root = trimSep(p.worktreeRoot ?? `${trimSep(await runner.home())}/.apollo-worktrees`);
  // Compared with both Git's resolved path and the caller's own spelling of the project root.
  if (inside(root, top) || inside(root, p.projectRoot)) throw new Error("The worktree root must be outside the repository, or the task's files would show up as owner changes.");
  const repoKey = `${(top.split(/[\\/]/).pop() || "repo").replace(/[^A-Za-z0-9._-]/g, "_")}-${createHash("sha256").update(norm(common)).digest("hex").slice(0, 8)}`;
  const requested = `${root}/${repoKey}/apollo-${kind}-${taskId}`;
  if (await runner.stat(requested)) throw new Error(`${requested} already exists; refusing to reuse it.`);

  await git(runner, top, ["worktree", "add", "--no-checkout", "-b", branch, requested, baseHead]);
  let worktree = requested;
  try {
    const [wtTop, gitDir] = (await git(runner, requested, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir"])).stdout.split("\n").map((l) => l.replace(/\r$/, ""));
    worktree = wtTop!;
    // Checked again on Git's resolved paths, which see through symlinked roots.
    if (inside(worktree, top)) throw new Error("The worktree root resolves inside the repository; it must be outside the repository.");
    // Build the base in the worktree's own index, reading the parent's working tree, then check it out.
    const base = await snapshot(runner, top, `${gitDir!}/index`, { staged: true });
    await git(runner, worktree, ["checkout-index", "-a", "-f", "-u"]);
    await git(runner, top, ["update-ref", taskRef(taskId, "base", kind), base.tree]);
    const carried = (await diffTrees(runner, top, baseHead, base.tree)).map((c) => ({ path: c.path, status: c.status }));
    // Ignored owner files (dependencies, build output, local config) are not carried; name them, collapsed per folder.
    const ignored = parseStatusZ((await git(runner, top, ["status", "--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal"], { index: `${gitDir}/index` })).stdout)
      .filter((e) => e.xy === "!!").map((e) => e.path);
    const m: TaskIsolationManifest_v1 = {
      schema: MANIFEST_SCHEMA, ...(kind === "session" ? { kind } : {}), taskId, repoRoot: top, commonDir: common, worktree, gitDir: gitDir!, branch, baseHead,
      baseTree: base.tree, carried, excluded: base.excluded, ignored, createdAt: new Date().toISOString(), state: "ready",
    };
    await writeManifest(runner, m);
    return m;
  } catch (e) {
    // Undo only what this call created: the fresh worktree (copies of parent files) and its untouched branch.
    await git(runner, top, ["worktree", "remove", "--force", requested], { allowFail: true });
    await git(runner, top, ["update-ref", "-d", `refs/heads/${branch}`, baseHead], { allowFail: true });
    await git(runner, top, ["update-ref", "-d", taskRef(taskId, "base", kind)], { allowFail: true });
    throw e;
  }
}

// ---------- preview ----------

async function childCommits(runner: Runner, m: TaskIsolationManifest_v1): Promise<boolean> {
  return line((await git(runner, m.worktree, ["rev-parse", "HEAD"])).stdout) !== m.baseHead;
}

/** What applying the child's work would do to the parent now. Writes only Git objects and the result ref. */
export async function previewTask(runner: Runner, m: TaskIsolationManifest_v1): Promise<Preview> {
  const result = await snapshot(runner, m.worktree, `${m.gitDir}/apollo-child.index`, { tree: m.baseTree });
  await git(runner, m.repoRoot, ["update-ref", taskRef(m.taskId, "result", kindOf(m)), result.tree]);
  const parentNow = await snapshot(runner, m.repoRoot, `${m.gitDir}/apollo-parent.index`, { tree: m.baseTree });
  const child = await diffTrees(runner, m.repoRoot, m.baseTree, result.tree);
  const drift = new Map((await diffTrees(runner, m.repoRoot, m.baseTree, parentNow.tree)).map((c) => [c.path, c]));
  const files = child.map((c): PreviewFile => {
    const d = drift.get(c.path);
    const parent = !d ? "unchanged" : d.newBlob === c.newBlob && d.newMode === c.newMode ? "same" : "drifted";
    return { path: c.path, change: !c.oldBlob ? "added" : !c.newBlob ? "deleted" : "modified", parent };
  });
  const blocked: string[] = [];
  const gitlinks = child.filter((c) => c.oldMode === "160000" || c.newMode === "160000").map((c) => c.path);
  if (gitlinks.length) blocked.push(`submodule changes are not applied automatically: ${show(gitlinks)}`);
  if (m.state === "applying" || m.state === "undoing") blocked.push(`a previous ${m.state === "applying" ? "apply" : "undo"} was interrupted; ${undoHint(m)} to put ${show((m.apply?.entries ?? []).map((e) => e.path))} back to base, then preview again`);
  if (m.state === "applied") blocked.push("already applied; use undo first to re-apply a newer result");
  const conflicts = files.filter((f) => f.parent === "drifted").map((f) => f.path);
  if (conflicts.length) blocked.push(`the owner changed ${show(conflicts)} in the ${kindOf(m) === "session" ? "checkout since the session's worktree was made" : "parent since the task started"}`);
  const notes: string[] = [];
  const parentHead = line((await git(runner, m.repoRoot, ["rev-parse", "HEAD"])).stdout);
  if (parentHead !== m.baseHead) notes.push(`the ${kindOf(m) === "session" ? "checkout" : "parent"}'s HEAD moved from ${m.baseHead.slice(0, 12)} to ${parentHead.slice(0, 12)} since the ${kindOf(m) === "session" ? "worktree was made" : "task started"}; only paths whose content still equals base are written`);
  const fullStat = (await git(runner, m.repoRoot, ["diff", "--stat=120", "--no-color", "--no-ext-diff", m.baseTree, result.tree], { allowFail: true })).stdout;
  const stat = fullStat.length > 16 * 1024 ? `${fullStat.slice(0, 16 * 1024)}\n[stat truncated; ${child.length} files changed]` : fullStat;
  const journal = m.state === "applying" || m.state === "undoing" ? await journalState(runner, m) : undefined;
  return {
    taskId: m.taskId, branch: m.branch, worktree: m.worktree, baseHead: m.baseHead, baseTree: m.baseTree, resultTree: result.tree,
    state: m.state, files, conflicts, excluded: result.excluded, childCommits: await childCommits(runner, m), blocked, notes, stat,
    ...(journal ? { journal } : {}),
  };
}

// ---------- apply / undo ----------

async function withLock<T>(runner: Runner, cwd: string, value: string, fn: () => Promise<T>): Promise<T> {
  // An all-zero old value means "must not exist": Git creates the ref under its own lockfile, so only one process wins.
  // (Not the empty-string form: Windows PowerShell 5 drops empty native arguments, which would make it unconditional.)
  const got = await git(runner, cwd, ["update-ref", "--no-deref", LOCK_REF, value, "0".repeat(value.length)], { allowFail: true });
  if (got.code !== 0) {
    const holder = await git(runner, cwd, ["rev-parse", "-q", "--verify", LOCK_REF], { allowFail: true });
    throw new Error(`Another Apollo apply or undo holds ${LOCK_REF} (${line(holder.stdout) || "unknown"}). If none is running, release it with: git update-ref -d ${LOCK_REF}`);
  }
  try {
    return await fn();
  } finally {
    await git(runner, cwd, ["update-ref", "-d", LOCK_REF, value], { allowFail: true });
  }
}

/** Write `entries` into the parent: deletions first (a file may become a directory), then contents of `fromTree`. */
async function writePaths(runner: Runner, m: TaskIsolationManifest_v1, fromTree: string, entries: { path: string; blob: string | null }[], presentTree: string): Promise<void> {
  const gone = entries.filter((e) => !e.blob).map((e) => e.path);
  const put = entries.filter((e) => e.blob).map((e) => e.path);
  const index = `${m.gitDir}/apollo-apply.index`;
  if (gone.length) {
    await git(runner, m.repoRoot, ["read-tree", presentTree], { index });
    await chunked(runner, m.repoRoot, ["rm", "-f", "-q", "--ignore-unmatch"], gone, { index });
  }
  if (put.length) {
    await git(runner, m.repoRoot, ["read-tree", fromTree], { index });
    // checkout-index applies the repo's smudge/eol filters, so CRLF checkouts and LFS round-trip like a normal checkout.
    await chunked(runner, m.repoRoot, ["checkout-index", "-f"], put, { index });
  }
}

/** Per-path state of the last apply's journal, compared on blob and mode (diff-tree reports mode-only changes). */
async function journalState(runner: Runner, m: TaskIsolationManifest_v1): Promise<JournalState[]> {
  const a = m.apply;
  if (!a) return [];
  const paths = new Set(a.entries.map((e) => e.path));
  const notAfter = new Set(await mismatched(runner, m, a.resultTree, paths));
  const notBefore = new Set(await mismatched(runner, m, m.baseTree, paths));
  return a.entries.map((e): JournalState => ({ path: e.path, at: !notAfter.has(e.path) ? "after" : !notBefore.has(e.path) ? "before" : "other" }));
}

/** A failed write leaves the journal in its in-progress state on purpose: nothing is rolled back automatically. */
async function interrupted(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    throw new Error(`The ${what} stopped part way: ${(e as Error).message}. The manifest keeps every path's before/after blob ids; nothing was rolled back. git_task_undo puts back the paths that hold what was written and refuses if any was edited since.`);
  }
}

/** Paths among `paths` whose parent blob differs from `expected` now. */
async function mismatched(runner: Runner, m: TaskIsolationManifest_v1, expectedTree: string, paths: Set<string>): Promise<string[]> {
  const now = await snapshot(runner, m.repoRoot, `${m.gitDir}/apollo-parent.index`, { tree: m.baseTree });
  return (await diffTrees(runner, m.repoRoot, expectedTree, now.tree)).map((c) => c.path).filter((p) => paths.has(p));
}

export interface ApplyResult { status: "applied" | "nothing_to_apply"; resultTree: string; entries: CheckpointEntry[]; skippedSame: string[]; mismatched: string[] }

/**
 * Apply the reviewed result. Rejects, writing nothing, when the result is not the one reviewed (`resultTree`), any
 * child path was changed by the owner since base, or the task is blocked. Never rolls anything back on its own.
 * The check-then-write gap remains (no lock binds other editors); a path changed inside it is reported as mismatched.
 */
export async function applyTask(runner: Runner, m: TaskIsolationManifest_v1, resultTree: unknown): Promise<ApplyResult> {
  if (typeof resultTree !== "string" || !/^[0-9a-f]{40,64}$/.test(resultTree)) throw new Error("`resultTree` from the reviewed preview is required.");
  return withLock(runner, m.repoRoot, resultTree, async () => {
    const pv = await previewTask(runner, m);
    if (pv.resultTree !== resultTree) throw new Error(`The child's worktree changed since that preview (now ${pv.resultTree}); preview again and review before applying.`);
    if (pv.blocked.length) throw new Error(`Not applied: ${pv.blocked.join("; ")}.`);
    const raw = new Map((await diffTrees(runner, m.repoRoot, m.baseTree, resultTree)).map((c) => [c.path, c]));
    const todo = pv.files.filter((f) => f.parent === "unchanged").map((f) => raw.get(f.path)!);
    const mode = (m: string) => (/^0+$/.test(m) ? null : m);
    const entries: CheckpointEntry[] = todo.map((c) => ({ path: c.path, before: c.oldBlob, after: c.newBlob, beforeMode: mode(c.oldMode), afterMode: mode(c.newMode) }));
    const skippedSame = pv.files.filter((f) => f.parent === "same").map((f) => f.path);
    if (!entries.length) return { status: "nothing_to_apply", resultTree, entries, skippedSame, mismatched: [] };
    // Re-check right before writing; then journal before/after so an interruption is visible and recoverable.
    const paths = new Set(entries.map((e) => e.path));
    const moved = await mismatched(runner, m, m.baseTree, paths);
    if (moved.length) throw new Error(`Not applied: the owner changed ${show(moved)} while checking; preview again.`);
    m.state = "applying";
    m.apply = { resultTree, startedAt: new Date().toISOString(), entries };
    await writeManifest(runner, m);
    await interrupted("apply", () => writePaths(runner, m, resultTree, entries.map((e) => ({ path: e.path, blob: e.after })), m.baseTree));
    const bad = await mismatched(runner, m, resultTree, paths);
    m.state = "applied";
    m.apply.finishedAt = new Date().toISOString();
    if (bad.length) m.apply.mismatched = bad;
    await writeManifest(runner, m);
    return { status: "applied", resultTree, entries, skippedSame, mismatched: bad };
  });
}

export interface UndoResult { status: "undone"; restored: string[]; alreadyBefore: string[]; mismatched: string[] }

/**
 * Restore the before blobs of the last apply, also after an interrupted apply or undo. Each journalled path must hold
 * either exactly what apply wrote (restored) or still its before blob (left alone); any other content means someone
 * edited it after the apply, and then nothing is restored. Same residual gap as apply between the check and the write.
 */
export async function undoTask(runner: Runner, m: TaskIsolationManifest_v1): Promise<UndoResult> {
  if (!m.apply || m.state === "ready") throw new Error(`Task ${m.taskId} has no apply to undo (state ${m.state}).`);
  const a = m.apply;
  return withLock(runner, m.repoRoot, a.resultTree, async () => {
    const paths = new Set(a.entries.map((e) => e.path));
    const state = new Map((await journalState(runner, m)).map((j) => [j.path, j.at]));
    const edited = [...paths].filter((p) => state.get(p) === "other");
    if (edited.length) throw new Error(`Not undone: ${show(edited)} changed after the apply; undo does not restore over edits it detects. Restore by hand if needed.`);
    const restore = a.entries.filter((e) => state.get(e.path) === "after");
    m.state = "undoing";
    await writeManifest(runner, m);
    await interrupted("undo", () => writePaths(runner, m, m.baseTree, restore.map((e) => ({ path: e.path, blob: e.before })), a.resultTree));
    const bad = await mismatched(runner, m, m.baseTree, paths);
    m.state = "ready";
    delete m.apply;
    await writeManifest(runner, m);
    return { status: "undone", restored: restore.map((e) => e.path), alreadyBefore: [...paths].filter((p) => state.get(p) === "before"), mismatched: bad };
  });
}

// ---------- cleanup ----------

export interface CleanupResult { status: "removed"; worktree: string; branchDeleted: boolean; keptRefs: string[]; removedIgnored: string[] }

/**
 * Remove the worktree only when its content is recorded: unchanged from base, equal to the applied result, or
 * explicitly discarded (kept under `refs/apollo/tasks/<id>/discarded`). Refuses otherwise.
 */
export async function cleanupTask(runner: Runner, m: TaskIsolationManifest_v1, discard = false): Promise<CleanupResult> {
  if (m.state === "applying" || m.state === "undoing") throw new Error(`${kindOf(m) === "session" ? "Session" : "Task"} ${m.taskId} has an interrupted ${m.state === "applying" ? "apply" : "undo"}; ${undoHint(m)} first.`);
  const now = await snapshot(runner, m.worktree, `${m.gitDir}/apollo-child.index`, { tree: m.baseTree });
  const secrets = now.excluded.filter((e) => e.reason === "secret").map((e) => e.path);
  const recorded = now.tree === m.baseTree || (m.state === "applied" && now.tree === m.apply?.resultTree);
  if ((!recorded || secrets.length) && !discard) {
    const reasons: string[] = [];
    if (!recorded) {
      const changes = (await diffTrees(runner, m.repoRoot, m.state === "applied" ? m.apply!.resultTree : m.baseTree, now.tree)).map((c) => `${c.status} ${c.path}`);
      reasons.push(`unapplied changes (${show(changes)})`);
    }
    if (secrets.length) reasons.push(`untracked secret-looking files that removal would delete (${show(secrets)})`);
    throw new Error(`Refusing to remove ${kindOf(m)} ${m.taskId}'s worktree: it holds ${reasons.join(" and ")}. Apply the work, or pass discard: true to drop it (tracked changes stay recoverable under ${taskRef(m.taskId, "discarded", kindOf(m))}).`);
  }
  const keptRefs: string[] = [];
  if (!recorded) {
    await git(runner, m.repoRoot, ["update-ref", taskRef(m.taskId, "discarded", kindOf(m)), now.tree]);
    keptRefs.push(taskRef(m.taskId, "discarded", kindOf(m)));
  }
  // Ignored files in the worktree were made inside the task (none are carried in); listed collapsed per folder.
  const ignored = parseStatusZ((await git(runner, m.worktree, ["status", "--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal"], { index: `${m.gitDir}/apollo-child.index` })).stdout).filter((e) => e.xy === "!!").map((e) => e.path);
  const head = line((await git(runner, m.worktree, ["rev-parse", "HEAD"])).stdout);
  // --force is needed because the worktree index holds the carried owner state; its content is recorded above.
  await git(runner, m.repoRoot, ["worktree", "remove", "--force", m.worktree]);
  // Deletes the branch only if the child made no commits (conditional on the base head).
  const branchDeleted = head === m.baseHead && (await git(runner, m.repoRoot, ["update-ref", "-d", `refs/heads/${m.branch}`, m.baseHead], { allowFail: true })).code === 0;
  if (!branchDeleted) keptRefs.push(`refs/heads/${m.branch}`);
  for (const which of ["base", "result"] as const) await git(runner, m.repoRoot, ["update-ref", "-d", taskRef(m.taskId, which, kindOf(m))], { allowFail: true });
  return { status: "removed", worktree: m.worktree, branchDeleted, keptRefs, removedIgnored: capped(ignored) };
}

// ---------- tools ----------

function fields(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Input must be an object.");
  return input as Record<string, unknown>;
}

function handler(run: (input: Record<string, unknown>, ctx: ToolContext & { projectRoot: string }) => Promise<ToolResult>): ToolHandler {
  return async (input, ctx) => {
    try {
      const f = fields(input);
      if (!ctx.projectRoot) throw new Error("No project root is set for this thread.");
      return await run(f, ctx as ToolContext & { projectRoot: string });
    } catch (e) {
      return { output: e instanceof Error ? e.message : String(e), isError: true };
    }
  };
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
const capped = <T>(a: T[]) => (a.length > SHOW_MAX ? [...a.slice(0, SHOW_MAX), `… ${a.length - SHOW_MAX} more`] : a);

export const gitTaskPreview = handler(async (f, ctx) => {
  const pv = await withTask(ctx.runner, ctx.projectRoot, f.taskId, "task", (m) => previewTask(ctx.runner, m));
  return { output: json({ ...pv, files: capped(pv.files), excluded: capped(pv.excluded) }), locations: pv.files.map((x) => x.path) };
});

export const gitTaskApply = handler(async (f, ctx) => {
  const r = await withTask(ctx.runner, ctx.projectRoot, f.taskId, "task", (m) => applyTask(ctx.runner, m, f.resultTree));
  return { output: json({ ...r, entries: capped(r.entries) }), locations: r.entries.map((e) => e.path), isError: r.mismatched.length > 0 || undefined };
});

export const gitTaskUndo = handler(async (f, ctx) => {
  if (f.confirm !== true) throw new Error("Undoing an apply requires `confirm: true`.");
  const r = await withTask(ctx.runner, ctx.projectRoot, f.taskId, "task", (m) => undoTask(ctx.runner, m));
  return { output: json({ ...r, restored: capped(r.restored) }), locations: r.restored, isError: r.mismatched.length > 0 || undefined };
});

export const gitTaskCleanup = handler(async (f, ctx) => {
  if (f.confirm !== true) throw new Error("Removing a task worktree requires `confirm: true`.");
  if (f.discard !== undefined && typeof f.discard !== "boolean") throw new Error("`discard` must be a boolean.");
  const r = await withTask(ctx.runner, ctx.projectRoot, f.taskId, "task", (m) => cleanupTask(ctx.runner, m, f.discard === true));
  return { output: json(r), locations: [r.worktree] };
});

// ---------- RPC for the core (task launch) ----------

function rpcRoot(params: unknown): { p: Record<string, unknown>; root: string } {
  const p = fields(params);
  if (typeof p.projectRoot !== "string" || !p.projectRoot) throw new Error("invalid params: projectRoot (string) is required");
  return { p, root: p.projectRoot };
}

export const taskIsolationRpc = {
  "task_isolation/prepare": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    if (p.worktreeRoot !== undefined && (typeof p.worktreeRoot !== "string" || !p.worktreeRoot)) throw new Error("invalid params: worktreeRoot must be a non-empty string");
    return prepareTask(runner, { projectRoot: root, taskId: taskIdOf(p.taskId), worktreeRoot: p.worktreeRoot as string | undefined });
  },
  "task_isolation/preview": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    return withTask(runner, root, p.taskId, "task", (m) => previewTask(runner, m));
  },
} as const;

/**
 * Desk session worktrees: the same isolation for a whole session, driven by the core's `thread/worktree/*` RPCs. The
 * session's id names branch apollo/session-<id>; `projectRoot` is the checkout (or any folder of the repository).
 */
export const sessionIsolationRpc = {
  "session_isolation/prepare": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    if (p.worktreeRoot !== undefined && (typeof p.worktreeRoot !== "string" || !p.worktreeRoot)) throw new Error("invalid params: worktreeRoot must be a non-empty string");
    return prepareTask(runner, { projectRoot: root, taskId: taskIdOf(p.sessionId), worktreeRoot: p.worktreeRoot as string | undefined, kind: "session" });
  },
  "session_isolation/preview": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    return withTask(runner, root, p.sessionId, "session", (m) => previewTask(runner, m));
  },
  "session_isolation/apply": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    return withTask(runner, root, p.sessionId, "session", (m) => applyTask(runner, m, p.resultTree));
  },
  "session_isolation/undo": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    return withTask(runner, root, p.sessionId, "session", (m) => undoTask(runner, m));
  },
  "session_isolation/cleanup": async (params: unknown, runner: Runner) => {
    const { p, root } = rpcRoot(params);
    if (p.discard !== undefined && typeof p.discard !== "boolean") throw new Error("invalid params: discard must be a boolean");
    return withTask(runner, root, p.sessionId, "session", (m) => cleanupTask(runner, m, p.discard === true));
  },
} as const;
