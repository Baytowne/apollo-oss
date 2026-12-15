import { randomUUID } from "node:crypto";
import type { Item, Thread, ThreadId } from "@apollo/protocol";
import { fold, RpcError, type Store } from "./store.js";

const PENDING = "fork:pending:";

/**
 * Copies `threadId`'s history (through global seq `afterSeq`, default all) into a new idle thread.
 * The source is never written. Turn, item and approval ids are remapped so the copies are independent
 * rows; whole items are copied, so each tool call keeps its own result. Cuts must fall between turns.
 */
export function forkThread(store: Store, threadId: ThreadId, afterSeq?: number, throughTurnId?: string): Thread {
  const source = store.requireThread(threadId);
  const events = store.threadEvents(source.id);
  const whole = fold(events);
  if (source.status === "running" || source.status === "waiting_approval" || whole.turns.some((t) => t.status === "running"))
    throw new RpcError("session_busy", "thread is running a turn");
  if (whole.pendingApprovals.length > 0) throw new RpcError("session_busy", "thread has pending approvals");

  if (afterSeq !== undefined && throughTurnId !== undefined) throw new RpcError("invalid_params", "Choose either afterSeq or throughTurnId");
  let prefix = events;
  if (afterSeq !== undefined) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new RpcError("invalid_params", "afterSeq must be a non-negative integer");
    if (afterSeq > store.seq()) throw new RpcError("stale_cursor", `cursor ${afterSeq} is ahead of the log head ${store.seq()}`);
    if (afterSeq < (events[0]?.seq ?? 0)) throw new RpcError("invalid_params", `afterSeq ${afterSeq} is before the thread was created`);
    prefix = events.filter((e) => e.seq <= afterSeq);
  }
  let { turns, items } = fold(prefix);
  if (throughTurnId !== undefined) {
    const end = whole.turns.findIndex((turn) => turn.id === throughTurnId);
    if (end < 0) throw new RpcError("not_found", "turn not found in this chat");
    turns = whole.turns.slice(0, end + 1);
    const selected = new Set(turns.map((turn) => turn.id));
    items = whole.items.filter((item) => selected.has(item.turnId));
  }
  if (turns.some((t) => t.status === "running")) throw new RpcError("invalid_params", `afterSeq ${afterSeq} falls inside a turn`);
  if (afterSeq !== undefined || throughTurnId !== undefined) {
    const owningTurns = new Set(items.map((item) => item.turnId));
    turns = turns.filter((turn) => owningTurns.has(turn.id));
  }

  // Imported turns and later item updates need not be ordered by their conversational position.
  const firstSeq = new Map<string, number>();
  for (const { seq, event: e } of events)
    if ((e.type === "item/started" || e.type === "item/completed") && !firstSeq.has(e.item.id)) firstSeq.set(e.item.id, seq);
  const selectedItems = new Set(items.map((item) => item.id));
  const keepsSummary = throughTurnId !== undefined
    ? !whole.items.some((item) => (firstSeq.get(item.id) ?? Infinity) <= (source.compactedThroughSeq ?? -1) && !selectedItems.has(item.id))
    : afterSeq === undefined || afterSeq >= (source.compactedThroughSeq ?? Infinity);
  const through = source.summary && keepsSummary ? source.compactedThroughSeq : undefined;

  const ids = new Map<string, string>();
  const remap = (id: string) => ids.get(id) ?? (ids.set(id, randomUUID()), ids.get(id)!);
  const at = new Date().toISOString();
  const fork: Thread = {
    ...source,
    id: randomUUID(),
    title: `${source.title} (fork)`,
    status: "idle",
    pinned: false,
    createdAt: at,
    updatedAt: at,
    usage: null,
    parentThreadId: source.id,
    depth: source.depth ?? 0,
    lineageKind: "fork",
    summary: null,
  };
  delete fork.compactedThroughSeq;
  // Desk: the source keeps its worktree and its rewinds; a fork owns neither (it keeps working in the same folder).
  delete fork.worktree_v1;
  delete fork.lastRewind_v1;
  // A fork is never pinned, so it holds no pin order (the store drops it too; this keeps the returned copy the same).
  delete fork.pinOrder_v1;

  // A crash mid-replay leaves this marker; `recoverForks` deletes the partial copy on the next start.
  store.setKv(PENDING + fork.id, source.id);
  try {
    store.appendEvent({ type: "thread/created", thread: fork });
    // Turns replay as `turn/started` carrying their final state: clients fold it the same, and nothing "just ended".
    for (const turn of turns) store.appendEvent({ type: "turn/started", turn: { ...turn, id: remap(turn.id), threadId: fork.id } });
    // Items keep the source's fold order, so the compacted ones stay a prefix of the copy.
    let forkThrough: number | undefined;
    for (const it of items) {
      const copy: Item = { ...it, id: remap(it.id), threadId: fork.id, turnId: remap(it.turnId) };
      if (copy.kind === "approval_request") copy.requestId = remap(copy.requestId);
      const { seq } = store.appendEvent({ type: "item/completed", item: copy });
      if (through !== undefined && (firstSeq.get(it.id) ?? Infinity) <= through) forkThrough = seq;
    }
    const done = forkThrough === undefined ? fork : store.updateThread(fork.id, { summary: source.summary, compactedThroughSeq: forkThrough });
    store.db.prepare("DELETE FROM kv WHERE key = ?").run(PENDING + fork.id);
    return done;
  } catch (e) {
    if (store.getThread(fork.id)) store.appendEvent({ type: "thread/deleted", threadId: fork.id });
    store.db.prepare("DELETE FROM kv WHERE key = ?").run(PENDING + fork.id);
    throw e;
  }
}

/** Startup: deletes forks whose replay was interrupted, so no half-copied thread survives a crash. */
export function recoverForks(store: Store): void {
  const rows = store.db.prepare("SELECT key FROM kv WHERE key LIKE ?").all(`${PENDING}%`) as { key: string }[];
  for (const { key } of rows) {
    const id = key.slice(PENDING.length);
    if (store.getThread(id)) store.appendEvent({ type: "thread/deleted", threadId: id });
    store.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }
}
