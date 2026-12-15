import type { PluginHandle, Runner } from "@apollo/plugin-sdk";
import type { SessionWorktree_v1, Thread, WorktreeFile_v1, WorktreePreview_v1, WorktreeStatus_v1 } from "@apollo/protocol";
import { isChatThread } from "./chat-surface.js";
import type { Connections } from "./connections.js";
import { isContained } from "./contained.js";
import type { PluginRegistry } from "./plugins.js";
import { RpcError, type Store } from "./store.js";

/**
 * Desk session worktrees: a whole session working in its own Git worktree, the way an isolated task child does. The
 * git-workspaces plugin does the Git work on the thread's own connection (`session_isolation/*`, the task-isolation code
 * with branch apollo/session-<id>), so it works over SSH as on this machine. The core records the worktree on the thread
 * (`Thread.worktree_v1`) and points `projectRoot` into it; apply, undo and removal follow git_task_apply's rules.
 */

export interface WorktreeDeps {
  store: Store;
  plugins: PluginRegistry;
  connections: Connections;
  /** Throws `session_busy` while the session runs a turn, waits on the owner or compacts. */
  assertIdle(thread: Thread): void;
}

/** The plugin's manifest and preview, read loosely (git-workspaces task-isolation.ts). */
interface Manifest { taskId: string; branch: string; worktree: string; repoRoot: string; baseHead: string; baseTree: string; carried: unknown[]; excluded: { path: string; reason: string }[]; ignored: string[]; createdAt: string }
interface Preview { resultTree: string; state: WorktreePreview_v1["state"]; files: WorktreeFile_v1[]; conflicts: string[]; excluded: { path: string; reason: string }[]; childCommits: boolean; blocked: string[]; notes?: string[]; stat: string }
interface ApplyResult { status: "applied" | "nothing_to_apply"; resultTree: string; entries: { path: string }[]; skippedSame: string[]; mismatched: string[] }
interface UndoResult { restored: string[]; alreadyBefore: string[]; mismatched: string[] }
interface CleanupResult { worktree: string; branchDeleted: boolean; keptRefs: string[]; removedIgnored: string[] }

const FILES_MAX = 2000;

function gitPlugin(plugins: PluginRegistry): PluginHandle {
  const h = plugins.get("git-workspaces");
  if (!h || h.state !== "active") throw new RpcError("plugin_unavailable", "Session worktrees need the git-workspaces plugin, which is not running. Turn it on in Settings → Plugins.");
  return h;
}

function runnerAt(deps: WorktreeDeps, thread: Thread, root: string | null): Runner {
  return deps.connections.runner(deps.connections.require(thread.connectionId), root);
}

/** A plugin refusal or Git failure, as a plain-word error the owner sees. */
async function call<T>(deps: WorktreeDeps, thread: Thread, method: string, params: Record<string, unknown>, root: string): Promise<T> {
  const handle = gitPlugin(deps.plugins);
  try {
    return (await handle.callRpc(method, params, runnerAt(deps, thread, root))) as T;
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new RpcError("invalid_params", String((e as Error).message ?? e).replace(/^invalid params: /, ""));
  }
}

/** The session's worktree record, or a plain refusal. */
export function worktreeOf(thread: Thread): SessionWorktree_v1 {
  if (!thread.worktree_v1) throw new RpcError("invalid_params", "This session has no worktree of its own.");
  return thread.worktree_v1;
}

/** A fresh id for branch apollo/session-<id>: the thread's first 8 characters and the time, so a second worktree never reuses a left-behind branch. */
export const sessionWorktreeId = (thread: Thread): string => `${thread.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "s"}-${Date.now().toString(36)}`;

/** The project folder's path inside its repository (`git rev-parse --show-prefix`), "" at the top. */
async function prefixOf(runner: Runner, projectRoot: string): Promise<string> {
  const r = await runner.exec("git", { args: ["rev-parse", "--show-prefix"], cwd: projectRoot, timeoutMs: 30_000, env: { GIT_OPTIONAL_LOCKS: "0" } });
  if (r.exitCode !== 0) throw new RpcError("invalid_params", `The session's project folder is not in a Git repository, so it cannot have a worktree (${(r.stderr || r.stdout).trim().slice(0, 300) || `git exit ${r.exitCode}`}).`);
  return r.stdout.split("\n")[0]!.replace(/\r$/, "").replace(/\/$/, "");
}

function recordOf(m: Manifest, checkoutRoot: string): SessionWorktree_v1 {
  return {
    id: m.taskId, branch: m.branch, worktree: m.worktree, repoRoot: m.repoRoot, checkoutRoot, baseHead: m.baseHead, baseTree: m.baseTree,
    carried: m.carried.length, excluded: m.excluded.slice(0, 50), excludedCount: m.excluded.length, ignoredCount: m.ignored.length,
    createdAt: m.createdAt, applied: null,
  };
}

/** Why a session cannot get a worktree now, or null. */
function refusal(thread: Thread): string | null {
  if (isChatThread(thread)) return "A Chat chat has no project, so it cannot have a worktree. Move it to Work first.";
  if (!thread.projectRoot) return "This session has no project folder, so it cannot have a worktree.";
  if (thread.worktree_v1) return `This session already works in its own worktree (${thread.worktree_v1.worktree}).`;
  if (isContained(thread)) return "A contained chat keeps its project folder, so it cannot move into a worktree.";
  return null;
}

/**
 * `thread/worktree/create` (and `thread/create { worktree_v1: true }`): makes apollo/session-<id> from the checkout's
 * current state, uncommitted work included, then points the session's project into it. A turn that started meanwhile
 * keeps its folder: the fresh worktree is removed again and the call refused.
 */
export async function createSessionWorktree(deps: WorktreeDeps, threadId: string): Promise<{ thread: Thread; worktree: SessionWorktree_v1 }> {
  const thread = deps.store.requireThread(threadId);
  const why = refusal(thread);
  if (why) throw new RpcError("invalid_params", why);
  deps.assertIdle(thread);
  gitPlugin(deps.plugins);
  const checkoutRoot = thread.projectRoot!;
  const prefix = await prefixOf(runnerAt(deps, thread, checkoutRoot), checkoutRoot);
  const id = sessionWorktreeId(thread);
  const m = await call<Manifest>(deps, thread, "session_isolation/prepare", { projectRoot: checkoutRoot, sessionId: id }, checkoutRoot);
  const worktree = recordOf(m, checkoutRoot);
  const current = deps.store.requireThread(threadId);
  try {
    deps.assertIdle(current);
    const again = refusal(current);
    if (again || current.projectRoot !== checkoutRoot || current.connectionId !== thread.connectionId) throw new RpcError("invalid_params", again ?? "The session's folder changed while its worktree was being made; nothing was moved.");
  } catch (e) {
    await call(deps, thread, "session_isolation/cleanup", { projectRoot: checkoutRoot, sessionId: id, discard: true }, checkoutRoot).catch(() => undefined);
    throw e;
  }
  const projectRoot = prefix ? `${m.worktree}/${prefix}` : m.worktree;
  deps.store.clearSessionAllows(threadId);
  const updated = deps.store.updateThread(threadId, { projectRoot, worktree_v1: worktree });
  return { thread: updated, worktree };
}

async function previewRaw(deps: WorktreeDeps, thread: Thread): Promise<Preview> {
  const w = worktreeOf(thread);
  return call<Preview>(deps, thread, "session_isolation/preview", { projectRoot: w.repoRoot, sessionId: w.id }, w.repoRoot);
}

/** `thread/worktree/preview`. */
export async function previewSessionWorktree(deps: WorktreeDeps, threadId: string): Promise<WorktreePreview_v1> {
  const thread = deps.store.requireThread(threadId);
  const p = await previewRaw(deps, thread);
  const files = p.files.length > FILES_MAX ? p.files.slice(0, FILES_MAX) : p.files;
  const notes = [...(p.notes ?? []), ...(p.files.length > FILES_MAX ? [`${p.files.length - FILES_MAX} more files are not listed here`] : [])];
  return {
    worktree: worktreeOf(thread), resultTree: p.resultTree, state: p.state, files, conflicts: p.conflicts, excluded: p.excluded.slice(0, 200),
    sessionCommits: p.childCommits, blocked: p.blocked, notes, stat: p.stat,
  };
}

/** Removal would drop work: changes that are neither unchanged from base nor the applied result, or untracked secret-looking files. */
function unapplied(w: SessionWorktree_v1, p: Preview): boolean {
  const recorded = p.files.length === 0 || (p.state === "applied" && w.applied?.resultTree === p.resultTree);
  return !recorded || p.excluded.some((e) => e.reason === "secret");
}

/** `thread/worktree/status`. */
export async function sessionWorktreeStatus(deps: WorktreeDeps, threadId: string): Promise<WorktreeStatus_v1> {
  const thread = deps.store.requireThread(threadId);
  const w = worktreeOf(thread);
  const p = await previewRaw(deps, thread);
  const count = (c: WorktreeFile_v1["change"]) => p.files.filter((f) => f.change === c).length;
  return {
    worktree: w, state: p.state, files: p.files.length, added: count("added"), modified: count("modified"), deleted: count("deleted"),
    conflicts: p.conflicts.slice(0, 200), blocked: p.blocked, notes: p.notes ?? [], unapplied: unapplied(w, p),
  };
}

/** `thread/worktree/apply`: the reviewed result into the checkout's working files. */
export async function applySessionWorktree(deps: WorktreeDeps, threadId: string, resultTree: string) {
  const thread = deps.store.requireThread(threadId);
  const w = worktreeOf(thread);
  deps.assertIdle(thread);
  const r = await call<ApplyResult>(deps, thread, "session_isolation/apply", { projectRoot: w.repoRoot, sessionId: w.id, resultTree }, w.repoRoot);
  const latest = deps.store.requireThread(threadId);
  const updated = r.status === "applied" && latest.worktree_v1?.id === w.id
    ? deps.store.updateThread(threadId, { worktree_v1: { ...latest.worktree_v1, applied: { resultTree: r.resultTree, at: new Date().toISOString(), files: r.entries.length } } })
    : latest;
  return { status: r.status, resultTree: r.resultTree, written: r.entries.map((e) => e.path), skippedSame: r.skippedSame, mismatched: r.mismatched, thread: updated };
}

/** `thread/worktree/undo`: puts back what the last apply wrote. */
export async function undoSessionWorktree(deps: WorktreeDeps, threadId: string) {
  const thread = deps.store.requireThread(threadId);
  const w = worktreeOf(thread);
  deps.assertIdle(thread);
  const r = await call<UndoResult>(deps, thread, "session_isolation/undo", { projectRoot: w.repoRoot, sessionId: w.id }, w.repoRoot);
  const latest = deps.store.requireThread(threadId);
  const updated = latest.worktree_v1?.id === w.id ? deps.store.updateThread(threadId, { worktree_v1: { ...latest.worktree_v1, applied: null } }) : latest;
  return { restored: r.restored, alreadyBefore: r.alreadyBefore, mismatched: r.mismatched, thread: updated };
}

async function cleanup(deps: WorktreeDeps, thread: Thread, discard: boolean): Promise<CleanupResult> {
  const w = worktreeOf(thread);
  return call<CleanupResult>(deps, thread, "session_isolation/cleanup", { projectRoot: w.repoRoot, sessionId: w.id, discard }, w.repoRoot);
}

/** Back to the checkout folder the session came from, with the worktree record cleared. */
function detach(deps: WorktreeDeps, threadId: string): Thread {
  const latest = deps.store.requireThread(threadId);
  deps.store.clearSessionAllows(threadId);
  return deps.store.updateThread(threadId, { projectRoot: latest.worktree_v1?.checkoutRoot ?? latest.projectRoot, worktree_v1: null });
}

/** `thread/worktree/remove`: refuses unapplied work unless `discard` (kept as refs/apollo/sessions/<id>/discarded). */
export async function removeSessionWorktree(deps: WorktreeDeps, threadId: string, discard: boolean) {
  const thread = deps.store.requireThread(threadId);
  worktreeOf(thread);
  deps.assertIdle(thread);
  let r: CleanupResult;
  try {
    r = await cleanup(deps, thread, discard);
  } catch (e) {
    // Gone already (removed by hand, say): with discard the record is let go, since there is nothing left to keep.
    if (discard && /No session worktree for/.test((e as Error).message))
      return { worktree: thread.worktree_v1!.worktree, branchDeleted: false, keptRefs: [], removedIgnored: [], thread: detach(deps, threadId) };
    throw new RpcError((e as RpcError).code ?? "invalid_params", plainRemoval((e as Error).message));
  }
  return { worktree: r.worktree, branchDeleted: r.branchDeleted, keptRefs: r.keptRefs, removedIgnored: r.removedIgnored, thread: detach(deps, threadId) };
}

/** The plugin's refusal names its tool's parameter; the owner's surface says it in the session menu's words. */
const plainRemoval = (message: string) => message.replace("pass discard: true to drop it", "remove it with Discard to drop it");

/**
 * Before `thread/delete`: a session's worktree goes with it only when that loses nothing (removed here); unapplied work,
 * or a worktree Apollo cannot check, refuses the delete with what to do instead.
 */
export async function releaseWorktreeForDelete(deps: WorktreeDeps, threadId: string): Promise<void> {
  const thread = deps.store.requireThread(threadId);
  if (!thread.worktree_v1) return;
  try {
    await cleanup(deps, thread, false);
  } catch (e) {
    throw new RpcError("invalid_params", deleteRefusal((e as Error).message));
  }
  detach(deps, threadId);
}

/**
 * One message for a refused delete, in the app's words: what the worktree holds (the plugin's "it holds …" reason,
 * or why it could not be checked) and what to do in the session's Worktree block.
 */
export function deleteRefusal(message: string): string {
  const holds = /it holds (.+?)\. Apply the work/s.exec(message)?.[1];
  const what = holds
    ? `its worktree holds work that is not in your checkout yet: ${holds}`
    : `Apollo could not check that removing its worktree loses nothing (${message.replace(/\.$/, "")})`;
  return `Not deleted: ${what}. In the session's Worktree block, choose Apply to checkout to keep the work, or Remove worktree to drop it (it stays recoverable as a Git ref), then delete the session.`;
}
