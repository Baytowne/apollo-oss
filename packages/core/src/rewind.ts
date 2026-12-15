import { randomUUID } from "node:crypto";
import type { Runner } from "@apollo/plugin-sdk";
import type { ApolloEvent, AttachmentInfo, CheckpointDiffFile, Item, RewindMode_v1, RewindPreview_v1, RewindSummary_v1, Thread, ThreadId, Turn, UserMessageItem } from "@apollo/protocol";
import { assertNotRetentionLocked } from "./contained.js";
import type { PluginRegistry } from "./plugins.js";
import { RpcError, type Store } from "./store.js";

/**
 * Desk rewind: go back to just before one of the owner's messages, in code, conversation or both.
 *
 * Code uses the per-turn checkpoint taken before that message (`checkpoints/restore`, which saves a backup tree first).
 * It is refused, changing nothing, unless the working tree still equals the snapshot Apollo took when the session's last
 * turn ended (`TurnEnds`): any other difference is someone's edit that a restore would overwrite.
 *
 * Conversation never destroys history. The whole folded conversation (every turn and item, final states) is saved in
 * `rewinds_v1` first; the thread is then re-sent the way `thread/reset` re-sends it (its events tombstoned, then
 * thread/created and the kept turns and items under their own ids, so usage rows and checkpoints still match). The newest
 * rewind can be undone in place until another message is sent; any rewind can be recovered as a new session (a fork).
 */

const log = (msg: string) => console.error(`[apollo:core] ${msg}`);
const END_KEY = "rewind-end:";
const END_TIMEOUT_MS = 60_000;

export interface RewindDeps {
  store: Store;
  plugins: PluginRegistry;
  runnerFor(thread: Thread): Runner;
  assertIdle(thread: Thread): void;
  turnEnds: TurnEnds;
}

/** The working-tree snapshot taken when a session's last turn ended. */
export interface TurnEnd { turnId: string; tree: string; at: string }

/** Who gets per-turn checkpoints: a project session's own turns (not agents, forks or Chat chats), as captureTurnCheckpoint. */
export const checkpointed = (t: Thread): boolean => !!t.projectRoot && !t.parentThreadId && t.surface_v1 !== "chat";

/**
 * Snapshots of the working tree after each turn of a checkpointed session (`checkpoints/capture` slot "end"), kept per
 * thread in kv. Best-effort and in the background: a missing or failed one only makes a later code rewind say it cannot
 * tell whether files changed, never blocks a turn.
 */
export class TurnEnds {
  private pending = new Map<ThreadId, Promise<void>>();
  constructor(private store: Store, private plugins: PluginRegistry, private runnerFor: (t: Thread) => Runner) {}

  capture(threadId: ThreadId, turnId: string): void {
    const thread = this.store.getThread(threadId);
    const git = this.plugins.get("git-workspaces");
    if (!thread || !checkpointed(thread) || !git || git.state !== "active") return;
    const before = this.pending.get(threadId) ?? Promise.resolve();
    const p: Promise<void> = before.then(async () => {
      try {
        let timer: NodeJS.Timeout | undefined;
        const raw = (await Promise.race([
          git.callRpc("checkpoints/capture", { threadId, turnId, projectRoot: thread.projectRoot, slot: "end" }, this.runnerFor(thread)),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), END_TIMEOUT_MS))),
        ]).finally(() => clearTimeout(timer))) as { ok?: boolean; tree?: string } | null;
        if (raw?.ok && typeof raw.tree === "string") this.set(threadId, { turnId, tree: raw.tree, at: new Date().toISOString() });
      } catch (e) {
        log(`end-of-turn snapshot skipped for ${threadId}/${turnId}: ${(e as Error).message}`);
      }
    });
    this.pending.set(threadId, p);
    void p.finally(() => { if (this.pending.get(threadId) === p) this.pending.delete(threadId); });
  }

  /** Waits for a snapshot still being taken. */
  async settled(threadId: ThreadId): Promise<void> {
    await this.pending.get(threadId);
  }

  get(threadId: ThreadId): TurnEnd | null {
    try {
      const v = JSON.parse(this.store.getKv(END_KEY + threadId) ?? "null") as TurnEnd | null;
      return v && typeof v.tree === "string" && typeof v.turnId === "string" ? v : null;
    } catch {
      return null;
    }
  }

  set(threadId: ThreadId, end: TurnEnd): void {
    this.store.setKv(END_KEY + threadId, JSON.stringify(end));
  }
}

// ---------- the saved conversation ----------

interface Backup {
  summary: RewindSummary_v1;
  threadId: ThreadId;
  /** The message rewound to, for the composer. */
  text: string;
  attachments: AttachmentInfo[];
  /** Present for "both" and "conversation": the whole conversation before the rewind. */
  conversation?: { thread: Thread; turns: Turn[]; items: Item[]; compacted: string[]; artifacts: ApolloEvent[] };
  /** Present for "both" and "code": the tree restored and the tree saved before. */
  code?: { tree: string; backupTree: string };
}

function table(store: Store): void {
  store.db.exec("CREATE TABLE IF NOT EXISTS rewinds_v1 (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL)");
}

function saveBackup(store: Store, b: Backup): void {
  table(store);
  store.db.prepare("INSERT OR REPLACE INTO rewinds_v1 (id, thread_id, created_at, json) VALUES (?, ?, ?, ?)").run(b.summary.id, b.threadId, b.summary.at, JSON.stringify(b));
}

function backups(store: Store, threadId: ThreadId): Backup[] {
  table(store);
  const rows = store.db.prepare("SELECT json FROM rewinds_v1 WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC").all(threadId) as { json: string }[];
  return rows.map((r) => JSON.parse(r.json) as Backup);
}

/** A deleted session's saved rewinds go with it. */
export function forgetRewinds(store: Store, threadId: ThreadId): void {
  table(store);
  store.db.prepare("DELETE FROM rewinds_v1 WHERE thread_id = ?").run(threadId);
}

// ---------- target ----------

interface Target { thread: Thread; turns: Turn[]; items: Item[]; firstSeq: ReadonlyMap<string, number>; message: UserMessageItem; turn: Turn }

function target(store: Store, threadId: ThreadId, itemId: string): Target {
  const thread = store.requireThread(threadId);
  const fold = store.threadFold(thread.id);
  const { turns, items } = fold.result();
  const message = items.find((i) => i.id === itemId);
  if (!message) throw new RpcError("not_found", "That message is not in this session.");
  if (message.kind !== "user_message") throw new RpcError("invalid_params", "Rewind goes back to one of your messages; pick a message you sent.");
  const turn = turns.find((t) => t.id === message.turnId);
  if (!turn) throw new RpcError("invalid_params", "That message has no turn to rewind to.");
  const opener = items.find((i) => i.turnId === turn.id && i.kind === "user_message");
  if (opener?.id !== message.id || message.steered)
    throw new RpcError("invalid_params", "That message was sent into a running reply, so there is no point just before it to go back to. Pick the message that started that reply.");
  return { thread, turns, items, firstSeq: new Map(fold.firstSeq), message, turn };
}

/** Turns and items kept by a conversation rewind: everything before the target turn. */
function kept(t: Target): { turns: Turn[]; items: Item[] } {
  const turns = t.turns.filter((x) => x.index < t.turn.index);
  const ids = new Set(turns.map((x) => x.id));
  const known = new Set(t.turns.map((x) => x.id));
  const cut = t.firstSeq.get(t.message.id) ?? Infinity;
  const items = t.items.filter((i) => ids.has(i.turnId) || (!known.has(i.turnId) && (t.firstSeq.get(i.id) ?? Infinity) < cut));
  return { turns, items };
}

// ---------- code ----------

type CodeCheck = { available: true; tree: string; files: CheckpointDiffFile[] } | { available: false; reason: string };

const listed = (paths: string[]) => (paths.length > 8 ? `${paths.slice(0, 8).join(", ")} and ${paths.length - 8} more` : paths.join(", "));

async function diff(deps: RewindDeps, thread: Thread, tree: string): Promise<CheckpointDiffFile[]> {
  const git = deps.plugins.get("git-workspaces")!;
  const r = (await git.callRpc("checkpoints/diff", { projectRoot: thread.projectRoot, tree }, deps.runnerFor(thread))) as { files?: CheckpointDiffFile[] };
  return r.files ?? [];
}

/** Whether the files can go back to before `t.turn`, and what that would change; a plain reason when not. */
async function codeCheck(deps: RewindDeps, t: Target): Promise<CodeCheck> {
  const { thread, turn } = t;
  if (thread.surface_v1 === "chat" || !thread.projectRoot) return { available: false, reason: "This session has no project folder, so there is no code to rewind." };
  const git = deps.plugins.get("git-workspaces");
  if (!git || git.state !== "active") return { available: false, reason: "Code rewind needs the git-workspaces plugin, which is not running." };
  const tree = turn.checkpoint?.tree;
  if (!tree) {
    const why = thread.parentThreadId ? "agent sessions and forks do not take code checkpoints" : "the project was not a Git repository then, or the snapshot failed";
    return { available: false, reason: `Apollo has no code checkpoint from before this message (${why}), so the files cannot be put back.` };
  }
  await deps.turnEnds.settled(thread.id);
  const latest = t.turns.at(-1);
  const end = deps.turnEnds.get(thread.id);
  if (!end || end.turnId !== latest?.id)
    return { available: false, reason: "Apollo has no snapshot of the files from when this session's last reply ended, so it cannot tell whether they changed since. Nothing was restored; the checkpoint restore in Changes can still put them back by hand." };
  try {
    const changed = await diff(deps, thread, end.tree);
    if (changed.length)
      return { available: false, reason: `Files changed since this session's last reply ended (${listed(changed.map((f) => f.path))}); rewinding the code would overwrite those changes, so nothing was restored.` };
    return { available: true, tree, files: await diff(deps, thread, tree) };
  } catch (e) {
    return { available: false, reason: `The code checkpoint could not be read: ${(e as Error).message}` };
  }
}

async function restoreTree(deps: RewindDeps, thread: Thread, tree: string): Promise<{ tree: string; backupTree: string; restored: string[]; removed: string[] }> {
  const git = deps.plugins.get("git-workspaces")!;
  try {
    return (await git.callRpc("checkpoints/restore", { threadId: thread.id, projectRoot: thread.projectRoot, tree }, deps.runnerFor(thread))) as { tree: string; backupTree: string; restored: string[]; removed: string[] };
  } catch (e) {
    throw new RpcError("invalid_params", `The files could not be restored: ${(e as Error).message}`);
  }
}

// ---------- conversation ----------

/**
 * Replaces the thread's conversation with `turns` and `items` (same ids), keeping its settings. Like `thread/reset` the
 * old events are tombstoned and clients see thread/deleted then thread/created; artifacts, "allow for this session"
 * grants and the compaction summary (when it covers only kept items) carry over.
 */
function resend(store: Store, base: Thread, turns: Turn[], items: Item[], compacted: ReadonlySet<string>, summary: string | null | undefined, artifacts: ApolloEvent[], patch: Partial<Thread>): Thread {
  const id = base.id;
  const allows = store.sessionAllowKeys(id);
  const keptIds = new Set(items.map((i) => i.id));
  const keepsSummary = !!summary && compacted.size > 0 && [...compacted].every((c) => keptIds.has(c));
  store.purgeThread(id);
  const thread: Thread = { ...base, ...patch, status: "idle", updatedAt: new Date().toISOString(), summary: null };
  delete thread.compactedThroughSeq;
  store.appendEvent({ type: "thread/created", thread });
  for (const turn of turns) store.appendEvent({ type: "turn/started", turn });
  let through: number | undefined;
  for (const item of items) {
    const { seq } = store.appendEvent({ type: "item/completed", item });
    if (compacted.has(item.id)) through = seq;
  }
  for (const a of artifacts) store.appendEvent(a);
  for (const key of allows) store.addSessionAllow(id, key);
  const done = keepsSummary && through !== undefined ? store.updateThread(id, { summary, compactedThroughSeq: through }) : store.requireThread(id);
  store.markRead(id, store.seq());
  return done;
}

/** Item ids the current compaction summary covers. */
function compactedIds(thread: Thread, firstSeq: ReadonlyMap<string, number>): string[] {
  const through = thread.compactedThroughSeq;
  if (!thread.summary || through === undefined) return [];
  return [...firstSeq].filter(([, seq]) => seq <= through).map(([id]) => id);
}

/** After Apollo itself moved the files: they now equal `tree` as of the conversation's latest turn. */
function markEnd(deps: RewindDeps, threadId: ThreadId, tree: string): void {
  const latest = deps.store.threadFold(threadId).result().turns.at(-1);
  if (latest) deps.turnEnds.set(threadId, { turnId: latest.id, tree, at: new Date().toISOString() });
}

// ---------- RPCs ----------

/** `thread/rewind/preview`. */
export async function previewRewind(deps: RewindDeps, threadId: ThreadId, itemId: string): Promise<RewindPreview_v1> {
  const t = target(deps.store, threadId, itemId);
  const k = kept(t);
  return {
    itemId: t.message.id, turnId: t.turn.id, turnIndex: t.turn.index, text: t.message.text, attachments: t.message.attachments ?? [],
    turnsRemoved: t.turns.length - k.turns.length, itemsRemoved: t.items.length - k.items.length, code: await codeCheck(deps, t),
  };
}

const MODES: readonly RewindMode_v1[] = ["both", "conversation", "code"];

/** `thread/rewind`. */
export async function rewind(deps: RewindDeps, threadId: ThreadId, itemId: string, mode: RewindMode_v1) {
  if (!MODES.includes(mode)) throw new RpcError("invalid_params", `mode must be one of ${MODES.join(", ")}`);
  let t = target(deps.store, threadId, itemId);
  const idle = () => {
    try { deps.assertIdle(deps.store.requireThread(threadId)); } catch { throw new RpcError("session_busy", "This session is working; stop it or wait for it to finish before rewinding."); }
  };
  idle();
  const conversation = mode !== "code";
  if (conversation) assertNotRetentionLocked(t.thread, (id) => deps.store.getThread(id), "cleared");
  let code: { tree: string; backupTree: string; restored: string[]; removed: string[] } | null = null;
  if (mode !== "conversation") {
    const check = await codeCheck(deps, t);
    if (!check.available) throw new RpcError("invalid_params", check.reason);
    idle();
    code = await restoreTree(deps, t.thread, check.tree);
  }
  // Read again after the awaits; a turn that started meanwhile is refused above (idle), so nothing moved but the files.
  t = target(deps.store, threadId, itemId);
  const endBefore = deps.turnEnds.get(threadId);
  const latestBefore = t.turns.at(-1)?.id;
  const k = kept(t);
  const summary: RewindSummary_v1 = {
    id: randomUUID(), at: new Date().toISOString(), mode, itemId: t.message.id, preview: t.message.text.slice(0, 200),
    turnsRemoved: conversation ? t.turns.length - k.turns.length : 0, backupTree: code?.backupTree ?? null, undoneAt: null,
  };
  const compacted = compactedIds(t.thread, t.firstSeq);
  const artifacts = conversation ? deps.store.threadEvents(threadId).map((e) => e.event).filter((e) => e.type === "artifact/published") : [];
  saveBackup(deps.store, {
    summary, threadId, text: t.message.text, attachments: t.message.attachments ?? [],
    ...(conversation ? { conversation: { thread: t.thread, turns: t.turns, items: t.items, compacted, artifacts } } : {}),
    ...(code ? { code: { tree: code.tree, backupTree: code.backupTree } } : {}),
  });
  let thread: Thread;
  try {
    idle();
    thread = conversation
      ? resend(deps.store, t.thread, k.turns, k.items, new Set(compacted), t.thread.summary, artifacts, { lastRewind_v1: summary, usage: null })
      : deps.store.updateThread(threadId, { lastRewind_v1: summary });
  } catch (e) {
    // The conversation stayed as it was: put the files back too, so a refused rewind changes nothing.
    if (code) await restoreTree(deps, t.thread, code.backupTree).catch((err: Error) => log(`rewind: putting files back failed: ${err.message}`));
    throw e;
  }
  if (code) markEnd(deps, threadId, code.tree);
  // Files untouched: the last snapshot still describes them, now as of the conversation's new last turn.
  else if (endBefore && endBefore.turnId === latestBefore) markEnd(deps, threadId, endBefore.tree);
  return { rewind: summary, text: t.message.text, attachments: t.message.attachments ?? [], thread, code };
}

/** `thread/rewind/list`: newest first. */
export function listRewinds(store: Store, threadId: ThreadId): RewindSummary_v1[] {
  store.requireThread(threadId);
  return backups(store, threadId).map((b) => b.summary);
}

/** `thread/rewind/undo`. */
export async function undoRewind(deps: RewindDeps, threadId: ThreadId, rewindId: string | undefined, asFork: boolean) {
  const thread = deps.store.requireThread(threadId);
  const all = backups(deps.store, threadId);
  const b = rewindId === undefined ? all[0] : all.find((x) => x.summary.id === rewindId);
  if (!b) throw new RpcError("not_found", rewindId === undefined ? "This session has no rewind to undo." : "No such rewind in this session.");
  if (asFork) return recoverAsFork(deps.store, thread, b);
  if (thread.lastRewind_v1?.id !== b.summary.id || b.summary.undoneAt)
    throw new RpcError("invalid_params", "Only the newest rewind can be undone in place, and only until another message is sent. Open it as a new session instead (asFork).");
  try { deps.assertIdle(thread); } catch { throw new RpcError("session_busy", "This session is working; wait for it to finish before undoing the rewind."); }
  // Checked before any file moves, so a refusal changes nothing.
  if (b.conversation) assertNotRetentionLocked(thread, (id) => deps.store.getThread(id), "cleared");
  let code: { restored: string[]; removed: string[] } | null = null;
  if (b.code) {
    if (!thread.projectRoot) throw new RpcError("invalid_params", "This session no longer has a project folder, so the files cannot be put back.");
    const changed = await diff(deps, thread, b.code.tree).catch((e: Error) => { throw new RpcError("invalid_params", `The files could not be checked: ${e.message}`); });
    if (changed.length)
      throw new RpcError("invalid_params", `Files changed since the rewind (${listed(changed.map((f) => f.path))}); undoing it would overwrite them, so nothing was undone. The files from before the rewind are kept as Git tree ${b.code.backupTree}.`);
    try { deps.assertIdle(deps.store.requireThread(threadId)); } catch { throw new RpcError("session_busy", "This session started working; nothing was undone."); }
    const r = await restoreTree(deps, thread, b.code.backupTree);
    code = { restored: r.restored, removed: r.removed };
  }
  const summary: RewindSummary_v1 = { ...b.summary, undoneAt: new Date().toISOString() };
  saveBackup(deps.store, { ...b, summary });
  const current = deps.store.requireThread(threadId);
  const endBefore = deps.turnEnds.get(threadId);
  const latestBefore = deps.store.threadFold(threadId).result().turns.at(-1)?.id;
  const c = b.conversation;
  let updated: Thread;
  try {
    updated = c
      ? resend(deps.store, current, c.turns, c.items, new Set(c.compacted), c.thread.summary, c.artifacts, { lastRewind_v1: null, usage: c.thread.usage })
      : deps.store.updateThread(threadId, { lastRewind_v1: null });
  } catch (e) {
    // The conversation stayed rewound: the files go back to the rewound state too, and the rewind stays undoable.
    if (b.code) await restoreTree(deps, thread, b.code.tree).catch((err: Error) => log(`rewind undo: putting files back failed: ${err.message}`));
    saveBackup(deps.store, b);
    throw e;
  }
  if (b.code) markEnd(deps, threadId, b.code.backupTree);
  else if (endBefore && endBefore.turnId === latestBefore) markEnd(deps, threadId, endBefore.tree);
  return { rewind: summary, thread: updated, code };
}

/** The conversation from before a rewind as a new session beside this one (a fork): fresh ids, nothing else touched. */
function recoverAsFork(store: Store, thread: Thread, b: Backup) {
  const c = b.conversation;
  if (!c) throw new RpcError("invalid_params", "That rewind only moved files; there is no conversation to open. Its files are kept as Git tree " + (b.code?.backupTree ?? "(none)") + ".");
  const ids = new Map<string, string>();
  const remap = (id: string) => ids.get(id) ?? (ids.set(id, randomUUID()), ids.get(id)!);
  const at = new Date().toISOString();
  const fork: Thread = {
    ...c.thread, id: randomUUID(), title: `${c.thread.title} (before rewind)`, status: "idle", pinned: false, createdAt: at, updatedAt: at, usage: null,
    parentThreadId: thread.id, depth: thread.depth ?? 0, lineageKind: "fork", summary: null, queue: [], worktree_v1: null, lastRewind_v1: null,
  };
  delete fork.compactedThroughSeq;
  store.appendEvent({ type: "thread/created", thread: fork });
  for (const turn of c.turns) store.appendEvent({ type: "turn/started", turn: { ...turn, id: remap(turn.id), threadId: fork.id } });
  for (const it of c.items) {
    const copy: Item = { ...it, id: remap(it.id), threadId: fork.id, turnId: remap(it.turnId) };
    if (copy.kind === "approval_request") copy.requestId = remap(copy.requestId);
    store.appendEvent({ type: "item/completed", item: copy });
  }
  const summary: RewindSummary_v1 = { ...b.summary, recoveredAs: fork.id };
  saveBackup(store, { ...b, summary });
  return { rewind: summary, thread: store.requireThread(fork.id), code: null };
}
