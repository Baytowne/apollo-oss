import { DatabaseSync } from "node:sqlite";
import { ANALYTICS_CHATS, analyticsSince } from "@apollo/protocol";
import { parseLimitResetAt, parseQuotaLimit, runUsage, sanitiseProviderError } from "./usage-meter.js";
import { RATE_CARDS, priceTotals, type FlatRates, type HostPriceCard } from "./api-prices.js";
import { assertNotRetentionLocked } from "./contained.js";
import type {
  AnalyticsRange,
  ModelRequestItem,
  UsageAnalytics,
  UsageSource,
  UsageStatusLimit_v1,
  UsageStatusSpend_v1,
  UsageTotals,
  UsageDetail,
  EstimateGap,
  ApprovalRequestItem,
  Connection,
  EventEnvelope,
  Item,
  QuestionRequestItem,
  RpcErrorCode,
  ApolloEvent,
  Thread,
  ThreadActivity,
  ThreadId,
  SnapshotHistory_v1,
  ThreadSnapshot,
  ToolContent,
  Turn,
} from "@apollo/protocol";

export const MAX_TOOL_OUTPUT = 64 * 1024;
export const MAX_CONTENT_TEXT = 256 * 1024;

export class RpcError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
    /** JSON-RPC `error.code` override (e.g. -32601 for unknown methods). */
    readonly jsonRpcCode?: number,
  ) {
    super(message);
  }
}

/** Truncates `text` to `max` UTF-16 units with a visible marker. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

const COMPACT_DIFF_THRESHOLD = 16 * 1024;
const DIFF_CONTEXT_LINES = 6;
const MAX_DIFF_SIDE_CHARS = 32 * 1024;

/**
 * Bounds stored diff payloads for large files: small diffs stay untouched; large diffs keep only the changed line
 * range plus surrounding context lines so a 1-line edit to a huge file stores ~2 KiB instead of full file copies.
 */
export function compactDiff(oldText: string, newText: string): { oldText: string; newText: string } {
  if (oldText.length + newText.length <= COMPACT_DIFF_THRESHOLD) return { oldText, newText };
  if (oldText === "") {
    return {
      oldText: "",
      newText: newText.length > MAX_DIFF_SIDE_CHARS ? `${newText.slice(0, MAX_DIFF_SIDE_CHARS)}\n…[${newText.length - MAX_DIFF_SIDE_CHARS} chars omitted]` : newText,
    };
  }
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let tail = 0;
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lo = Math.max(0, start - DIFF_CONTEXT_LINES);
  const hiA = Math.min(a.length, a.length - tail + DIFF_CONTEXT_LINES);
  const hiB = Math.min(b.length, b.length - tail + DIFF_CONTEXT_LINES);
  const clip = (s: string) => (s.length > MAX_DIFF_SIDE_CHARS ? `${s.slice(0, MAX_DIFF_SIDE_CHARS)}\n…[${s.length - MAX_DIFF_SIDE_CHARS} chars omitted]` : s);
  return { oldText: clip(a.slice(lo, hiA).join("\n")), newText: clip(b.slice(lo, hiB).join("\n")) };
}

function boundContent(c: ToolContent): ToolContent {
  if (c.type === "text") return { ...c, text: truncate(c.text, MAX_CONTENT_TEXT) };
  if (c.type === "terminal") return { ...c, output: truncate(c.output, MAX_CONTENT_TEXT) };
  return { ...c, ...compactDiff(c.oldText, c.newText) };
}

function boundItem(item: Item): Item {
  if (item.kind === "tool_call")
    return { ...item, content: item.content.map(boundContent), output: item.output === null ? null : truncate(item.output, MAX_TOOL_OUTPUT) };
  if (item.kind === "approval_request") return { ...item, content: item.content.map(boundContent) };
  return item;
}

/** Bounds tool outputs/content before an event is persisted. */
function boundEvent(e: ApolloEvent): ApolloEvent {
  switch (e.type) {
    case "item/started":
    case "item/completed":
      return { ...e, item: boundItem(e.item) };
    case "approval/requested":
      return { ...e, request: boundItem(e.request) as ApprovalRequestItem };
    case "item/delta":
      return e.delta.type === "tool_content" ? { ...e, delta: { type: "tool_content", content: boundContent(e.delta.content) } } : e;
    default:
      return e;
  }
}

function threadIdOf(e: ApolloEvent): ThreadId | null {
  switch (e.type) {
    case "thread/created":
    case "thread/updated":
      return e.thread.id;
    case "thread/read":
    case "thread/deleted":
    case "item/delta":
    case "approval/resolved":
    case "question/answered":
    case "turn/checkpoint":
      return e.threadId;
    case "run/settled":
    case "turn/started":
    case "turn/ended":
      return e.turn.threadId;
    case "item/started":
    case "item/completed":
      return e.item.threadId;
    case "approval/requested":
    case "question/requested":
      return e.request.threadId;
    case "artifact/published":
      return e.threadId;
    case "background/updated":
      return e.job.homeThreadId;
    case "command_job/updated":
      return e.job.threadId;
    case "connections/changed":
    case "update/changed":
      return null;
  }
}

/** Item touched by an event: the first one of each id is where history and compaction place the item. */
export function itemIdOf(e: ApolloEvent): string | null {
  switch (e.type) {
    case "item/started":
    case "item/completed":
      return e.item.id;
    case "item/delta":
      return e.itemId;
    case "approval/requested":
      return e.request.id;
    default:
      return null;
  }
}

type Folded = { turns: Turn[]; items: Item[]; pendingApprovals: ApprovalRequestItem[]; pendingQuestions: QuestionRequestItem[] };

/**
 * A thread's events folded one at a time, so a fold kept between reads only takes what was appended since. Items are
 * replaced, never changed in place, so a result handed out earlier stays as it was.
 */
export class ThreadFold {
  private turns = new Map<string, Turn>();
  private items = new Map<string, Item>();
  // Pending and expired questions both have answer null; only question/answered closes one.
  private open = new Set<string>();
  /** Seq of the first event of each item id (`itemIdOf`), in seq order. */
  readonly firstSeq = new Map<string, number>();

  apply({ seq, event: e }: EventEnvelope): void {
    const { turns, items, open } = this;
    const itemId = itemIdOf(e);
    if (itemId !== null && !this.firstSeq.has(itemId)) this.firstSeq.set(itemId, seq);
    switch (e.type) {
      case "turn/started":
      case "turn/ended": {
        const prev = turns.get(e.turn.id);
        const turn = e.turn.checkpoint !== undefined || !prev?.checkpoint ? e.turn : { ...e.turn, checkpoint: prev.checkpoint };
        turns.set(turn.id, turn);
        break;
      }
      case "turn/checkpoint": {
        const prev = turns.get(e.turnId);
        if (prev) turns.set(prev.id, { ...prev, checkpoint: e.checkpoint });
        break;
      }
      case "item/started":
      case "item/completed":
        items.set(e.item.id, e.item);
        break;
      case "approval/requested":
        if (!items.has(e.request.id)) items.set(e.request.id, e.request);
        break;
      case "approval/resolved": {
        for (const [id, it] of items)
          if (it.kind === "approval_request" && it.requestId === e.requestId) items.set(id, { ...it, decision: e.decision });
        break;
      }
      case "question/requested":
        if (!items.has(e.request.id)) items.set(e.request.id, e.request);
        open.add(e.request.requestId);
        break;
      case "question/answered":
        for (const [id, it] of items)
          if (it.kind === "question_request" && it.requestId === e.requestId)
            items.set(id, { ...it, answer: e.answer, ...(it.multiple ? { answers: e.answer === null ? null : (e.answers ?? []) } : {}) });
        open.delete(e.requestId);
        break;
      case "item/delta": {
        const it = items.get(e.itemId);
        if (!it) break;
        const d = e.delta;
        if (d.type === "text" && (it.kind === "assistant_message" || it.kind === "reasoning")) items.set(it.id, { ...it, text: it.text + d.text });
        else if (d.type === "tool_status" && it.kind === "tool_call") items.set(it.id, { ...it, status: d.status, title: d.title ?? it.title });
        else if (d.type === "tool_content" && it.kind === "tool_call") {
          // Terminal progress is a rolling tail: replace the previous frame for the same command.
          const c = d.content;
          const rest = c.type === "terminal" ? it.content.filter((x) => !(x.type === "terminal" && x.command === c.command)) : it.content;
          items.set(it.id, { ...it, content: [...rest, c] });
        }
        break;
      }
    }
  }

  result(): Folded {
    const all = [...this.items.values()];
    return {
      turns: [...this.turns.values()].sort((a, b) => a.index - b.index),
      items: all,
      pendingApprovals: all.filter((i): i is ApprovalRequestItem => i.kind === "approval_request" && i.decision === null && this.turns.get(i.turnId)?.status === "running"),
      pendingQuestions: all.filter((i): i is QuestionRequestItem => i.kind === "question_request" && this.open.has(i.requestId) && this.turns.get(i.turnId)?.status === "running"),
    };
  }
}

/** Folds a thread's events into turns, items and pending approvals and questions (the `thread/get` view). */
export function fold(events: Iterable<EventEnvelope>): Folded {
  const f = new ThreadFold();
  for (const e of events) f.apply(e);
  return f.result();
}

/** `thread/get`'s window: the newest `turnLimit` turns, or the `turnLimit` turns before `beforeTurnIndex`. */
export interface SnapshotWindow {
  turnLimit: number;
  beforeTurnIndex?: number;
  /** Latest page only: reach back at least to this turn index. */
  fromTurnIndex?: number;
}

/**
 * About the most one page of history carries. Turn counts alone do not bound it: an agent chat's 20 newest turns
 * (hundreds of tool calls each) came to 44 MB, and the core dropped the desktop that opened it, over and over
 * (2026-12-08). A page stops before the older turn that would take it past this, and always holds one turn.
 */
export const PAGE_BYTES = 2 * 1024 * 1024;

/**
 * One page of a folded chat, for clients that open long chats at their latest turns. Item order is kept. An item
 * belongs to its turn's page; one whose turn is unknown stays with the item before it (or the oldest page). A page is
 * at most `turnLimit` turns and about PAGE_BYTES. The latest page always reaches back to every running turn, every open
 * approval or question and the newest undecided plan, so nothing still waiting on the owner and nothing still
 * streaming is left out of it.
 */
export function windowFold(folded: Folded, window: SnapshotWindow): Folded & { history_v1: SnapshotHistory_v1 } {
  const turns = folded.turns;
  const index = new Map(turns.map((t) => [t.id, t.index]));
  const first = turns[0]?.index ?? 0;
  let previous = first;
  const at = folded.items.map((item) => (previous = index.get(item.turnId) ?? previous));
  const latestPlan = folded.items.findLast((i) => i.kind === "plan_proposal") ?? null;
  const limit = Math.max(1, window.turnLimit);
  const before = window.beforeTurnIndex;
  const hi = before ?? Infinity;
  const eligible = before === undefined ? turns : turns.filter((t) => t.index < before);
  let lo = eligible.at(-limit)?.index ?? first;
  // Newest first, measured as sent, until the next older turn would pass PAGE_BYTES.
  const positions = new Map<number, number[]>();
  at.forEach((t, n) => { if (t >= lo && t < hi) { const list = positions.get(t); if (list) list.push(n); else positions.set(t, [n]); } });
  const newest = eligible.filter((t) => t.index >= lo).reverse();
  let bytes = 0;
  for (const [k, t] of newest.entries()) {
    const size = (positions.get(t.index) ?? []).reduce((sum, n) => sum + JSON.stringify(folded.items[n]).length, 0);
    if (k > 0 && bytes + size > PAGE_BYTES) { lo = newest[k - 1]!.index; break; }
    bytes += size;
  }
  if (before === undefined) {
    const pinned = [
      ...turns.filter((t) => t.status === "running").map((t) => t.index),
      ...[...folded.pendingApprovals, ...folded.pendingQuestions].map((r) => index.get(r.turnId)),
      latestPlan?.kind === "plan_proposal" && latestPlan.decision === null ? index.get(latestPlan.turnId) : undefined,
      window.fromTurnIndex,
    ].filter((i): i is number => i !== undefined);
    lo = Math.min(lo, ...pinned);
  }
  const items = folded.items.filter((_, n) => at[n]! >= lo && at[n]! < hi);
  const olderTurns = turns.filter((t) => t.index < lo).length;
  const complete = olderTurns === 0 && !at.some((i) => i < lo);
  return {
    turns: turns.filter((t) => t.index >= lo && t.index < hi),
    items,
    pendingApprovals: folded.pendingApprovals,
    pendingQuestions: folded.pendingQuestions,
    history_v1: { complete, beforeTurnIndex: complete ? null : lo, olderTurns, latestPlanId: latestPlan?.id ?? null },
  };
}

/** What `thread/get` leaves to `item/*` events: transcript content, which a reconnecting client reloads by snapshot. */
const ITEM_EVENTS = "'item/started', 'item/completed', 'item/delta'";

type Listener = (env: EventEnvelope) => void;

/**
 * Folds kept between reads, so the agent's many reads of a running chat take only what was appended since instead of
 * parsing the whole log each time (a long chat's log is over 100 MB). Bounded by chats and by the JSON they were
 * built from; the oldest read goes first.
 */
const FOLD_CACHE_THREADS = 6;
const FOLD_CACHE_BYTES = 256 * 1024 * 1024;

/** kv: where the one-time backlog pruner of streaming snippets is (`{ next, from }`), or "done". */
export const DELTA_PRUNE_KEY = "delta_prune_v1";
/** kv: where the one-time bloat pruner (historical completed items mirror + oversized diffs) is, or "done". */
export const BLOAT_PRUNE_KEY = "db_bloat_prune_v1";

/** One row of the built-in memory (`memories_v1`). */
export interface MemoryRow {
  id: string;
  documentId: string;
  scope: "global" | "project";
  projectTag: string | null;
  text: string;
  context: string | null;
  kind: string | null;
  /** `metadata.channel` of the retain: "app" for automatic exchanges, "remember"/"correction" for explicit notes. */
  channel: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

export class Store {
  readonly db: DatabaseSync;
  private listeners = new Set<Listener>();
  private folds = new Map<ThreadId, { through: number; bytes: number; fold: ThreadFold }>();
  /** First streaming snippet of each item still streaming in this process, so its completion can drop them. */
  private streaming = new Map<string, number>();
  /** Cached prepared statements for hot read/write paths (avoids re-compiling SQL per token/event). */
  private readonly stmts: {
    maxSeq: ReturnType<DatabaseSync["prepare"]>;
    insertEvent: ReturnType<DatabaseSync["prepare"]>;
    getThread: ReturnType<DatabaseSync["prepare"]>;
    upsertThread: ReturnType<DatabaseSync["prepare"]>;
    upsertItem: ReturnType<DatabaseSync["prepare"]>;
    deleteItem: ReturnType<DatabaseSync["prepare"]>;
    itemExists: ReturnType<DatabaseSync["prepare"]>;
    upsertTurn: ReturnType<DatabaseSync["prepare"]>;
    getTurn: ReturnType<DatabaseSync["prepare"]>;
    lastThreadSeq: ReturnType<DatabaseSync["prepare"]>;
    dropSnippets: ReturnType<DatabaseSync["prepare"]>;
  };

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // Another connection (a maintenance script, the reader worker's checkpoint) may hold the write lock for a moment:
    // wait for it rather than fail. Without this a start or write during such a moment threw "database is locked".
    this.db.exec("PRAGMA busy_timeout = 10000");
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, idx INTEGER NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS items_thread ON items(thread_id);
      CREATE INDEX IF NOT EXISTS items_kind_ended ON items(json_extract(json, '$.kind'), json_extract(json, '$.endedAt'));
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, thread_id TEXT, at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_thread ON events(thread_id, seq);
      CREATE INDEX IF NOT EXISTS turns_thread ON turns(thread_id, idx);
      CREATE TABLE IF NOT EXISTS approvals (request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, decision TEXT, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_allow (thread_id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (thread_id, key));
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts_v1 (id TEXT NOT NULL, version INTEGER NOT NULL, thread_id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (id, version));
      CREATE INDEX IF NOT EXISTS artifacts_v1_thread ON artifacts_v1(thread_id);
      CREATE TABLE IF NOT EXISTS usage_ledger_v1 (
        id TEXT PRIMARY KEY, thread_id TEXT, source TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
        started_at TEXT NOT NULL, ended_at TEXT, input_tokens REAL, output_tokens REAL, cache_read_tokens REAL,
        cost_usd REAL, tool_calls INTEGER NOT NULL DEFAULT 0, error TEXT
      );
      CREATE INDEX IF NOT EXISTS usage_ledger_v1_started ON usage_ledger_v1(started_at);
      CREATE TABLE IF NOT EXISTS thread_activity (
        thread_id TEXT PRIMARY KEY, read_seq INTEGER NOT NULL DEFAULT 0,
        reply_seq INTEGER NOT NULL DEFAULT 0, status TEXT
      );
      CREATE TABLE IF NOT EXISTS memories_v1 (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, project_tag TEXT, text TEXT NOT NULL,
        context TEXT, kind TEXT, channel TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS memories_v1_scope ON memories_v1(scope, project_tag);
    `);
    this.stmts = {
      maxSeq: this.db.prepare("SELECT MAX(seq) AS s FROM events"),
      insertEvent: this.db.prepare("INSERT INTO events (thread_id, at, json) VALUES (?, ?, ?)"),
      getThread: this.db.prepare("SELECT json FROM threads WHERE id = ?"),
      upsertThread: this.db.prepare("INSERT OR REPLACE INTO threads (id, json) VALUES (?, ?)"),
      upsertItem: this.db.prepare("INSERT OR REPLACE INTO items (id, thread_id, json) VALUES (?, ?, ?)"),
      deleteItem: this.db.prepare("DELETE FROM items WHERE id = ?"),
      itemExists: this.db.prepare("SELECT 1 FROM items WHERE id = ?"),
      upsertTurn: this.db.prepare("INSERT OR REPLACE INTO turns (id, thread_id, idx, status, json) VALUES (?, ?, ?, ?, ?)"),
      getTurn: this.db.prepare("SELECT json FROM turns WHERE id = ?"),
      lastThreadSeq: this.db.prepare("SELECT MAX(seq) AS s FROM events WHERE thread_id = ?"),
      dropSnippets: this.db.prepare(`DELETE FROM events WHERE thread_id = ? AND seq >= ? AND seq < ? AND json LIKE '{"type":"item/delta"%' AND json_extract(json, '$.itemId') = ?`),
    };
    // Existing conversations get their latest completion once, without replaying the whole log on each list.
    if (!this.db.prepare("SELECT 1 FROM kv WHERE key = 'thread_activity_v1'").get()) this.tx(() => {
      this.db.exec(`
        INSERT OR IGNORE INTO thread_activity (thread_id, reply_seq, status)
        SELECT thread_id, MAX(seq), json_extract(json, '$.turn.status') FROM events
        WHERE json_extract(json, '$.type') = 'turn/ended'
          AND json_extract(json, '$.turn.status') IN ('completed', 'error')
          AND thread_id IN (SELECT id FROM threads)
        GROUP BY thread_id;
        INSERT INTO kv (key, value) VALUES ('thread_activity_v1', '1');
      `);
    });
    // "max" (Unrestricted) lived for an evening on 2026-11-17; Full access covers it now, and clients no longer know it.
    this.db.exec(`UPDATE threads SET json = json_set(json, '$.autonomy', 'high') WHERE json_extract(json, '$.autonomy') = 'max'`);
    // Added later, nullable, so earlier rows keep exactly what they recorded: how many model calls a provider's own loop
    // made (null: one, or not counted), and the per-call detail (null: not reported or recorded before it existed).
    const columns = new Set((this.db.prepare("PRAGMA table_info(usage_ledger_v1)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of LEDGER_ADDED_COLUMNS) if (!columns.has(name)) this.db.exec(`ALTER TABLE usage_ledger_v1 ADD COLUMN ${name} ${type}`);
    // The ledger starts from the request records that still exist; a chat deleted or cleared before now is already gone.
    if (!this.db.prepare("SELECT 1 FROM kv WHERE key = 'usage_ledger_v1'").get()) this.tx(() => {
      const rows = this.db.prepare("SELECT json FROM items WHERE json_extract(json, '$.kind') = 'model_request'").all() as { json: string }[];
      for (const row of rows) this.ledgerItem(JSON.parse(row.json) as ModelRequestItem, undefined);
      this.db.prepare("INSERT INTO kv (key, value) VALUES ('usage_ledger_v1', '1')").run();
    });
  }

  close(): void {
    this.db.close();
  }

  onEvent(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  seq(): number {
    const row = this.stmts.maxSeq.get() as { s: number | null };
    return row.s ?? 0;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Persists one event (and its projection) in a transaction, then fans it out. */
  appendEvent(event: ApolloEvent, mutate?: () => void): EventEnvelope {
    // A question never outlives its turn: whatever ends the turn (abort, error, restart recovery) expires it unanswered.
    if (event.type === "turn/ended")
      for (const q of this.threadFold(event.turn.threadId).result().pendingQuestions)
        if (q.turnId === event.turn.id) this.appendEvent({ type: "question/answered", threadId: q.threadId, requestId: q.requestId, answer: null });
    if (event.type === "thread/created" || event.type === "thread/updated") event = { ...event, thread: this.pinOrdered(event.thread) };
    const e = boundEvent(event);
    const threadId = threadIdOf(e);
    const at = new Date().toISOString();
    const seq = this.tx(() => {
      mutate?.();
      const r = this.stmts.insertEvent.run(threadId, at, JSON.stringify(e));
      const seq = Number(r.lastInsertRowid);
      this.project(e, seq);
      if (e.type === "item/delta" && !this.streaming.has(e.itemId)) this.streaming.set(e.itemId, seq);
      // A completed item carries its final state, so its streaming snippets are redundant for every reader (fold,
      // clients, replay). Deleted after the completion is written, so the log head never moves back to a deleted seq.
      if (e.type === "item/completed") this.dropSnippets(threadId, e.item.id, seq);
      return seq;
    });
    const env: EventEnvelope = { seq, threadId, at, event: e };
    this.fanOut(env);
    return env;
  }

  /**
   * `Thread.pinOrder_v1` for every write of a thread, whoever writes it (RPC, plugins, forks, agents): an unpinned chat
   * holds no order, and one pinned now without a number of its own goes after every pin. Older pins without an order
   * are numbered first, in the order clients show them (newest activity first), so the new pin cannot jump ahead of
   * them; their activity time stays as it was. With no exact number left above the highest order (an owner's order at
   * or past 2^53), the ordered pins are renumbered from 1 first. A chat already pinned keeps what it is given, null or
   * omitted included.
   */
  private pinOrdered(thread: Thread): Thread {
    const order = thread.pinOrder_v1;
    const finite = typeof order === "number" && Number.isFinite(order);
    if (!thread.pinned) {
      if (order === undefined) return thread;
      const { pinOrder_v1: _, ...unpinned } = thread;
      return unpinned;
    }
    const wasPinned = this.getThread(thread.id)?.pinned === true;
    if (finite || (wasPinned && (order === undefined || order === null))) return thread;
    const isOrder = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
    const pins = this.listThreads().filter((t) => t.pinned && t.id !== thread.id);
    // Sorted stably, so pins sharing a number keep the order clients show them in.
    const ordered = pins.filter((t) => isOrder(t.pinOrder_v1)).sort((a, b) => a.pinOrder_v1! - b.pinOrder_v1!);
    const unordered = pins.filter((t) => !isOrder(t.pinOrder_v1));
    let last = Math.max(0, ...ordered.map((t) => t.pinOrder_v1!));
    // Below 2^53 every +1 is exact and strictly greater. An owner's order up there (up to Number.MAX_VALUE) leaves no
    // room to count on, so the ordered pins are renumbered 1, 2, … in their current order first.
    if (last + unordered.length + 1 > Number.MAX_SAFE_INTEGER) {
      last = 0;
      for (const t of ordered) if (t.pinOrder_v1 !== ++last) this.appendEvent({ type: "thread/updated", thread: { ...t, pinOrder_v1: last } });
    }
    for (const legacy of unordered) this.appendEvent({ type: "thread/updated", thread: { ...legacy, pinOrder_v1: ++last } });
    return { ...thread, pinOrder_v1: last + 1 };
  }

  private dropSnippets(threadId: ThreadId | null, itemId: string, completedSeq: number): void {
    const first = this.streaming.get(itemId);
    if (first === undefined) return;
    this.streaming.delete(itemId);
    this.stmts.dropSnippets.run(threadId, first, completedSeq, itemId);
  }

  /**
   * One step of the one-time backlog pruner when the reader worker is not running (delta-prune.ts): looks at up to
   * `span` seqs below where it stopped, newest first, and deletes the streaming snippets of items completed later.
   * Going down the log it meets each completion before its snippets; completions seen are kept in a side table, so it
   * resumes after a restart (taking over from the worker it knows no completions above the cursor and keeps those
   * snippets). Snippets of an item that never completed (cut off by a crash or restart) stay. One transaction per step,
   * so the caller decides how long each holds the thread.
   */
  pruneSnippetBacklog(span: number): { done: boolean; next: number; from: number; deleted: number } {
    const state = this.snippetBacklog();
    if (!state) return { done: true, next: 0, from: 0, deleted: 0 };
    const hi = state.next;
    const lo = Math.max(0, hi - Math.max(1, Math.floor(span)));
    return this.tx(() => {
      this.db.exec("CREATE TABLE IF NOT EXISTS delta_prune_v1_completed (item_id TEXT PRIMARY KEY, thread_id TEXT, seq INTEGER NOT NULL)");
      // Scanning downwards, an item's completion already recorded is its latest one.
      this.db.prepare(`INSERT OR IGNORE INTO delta_prune_v1_completed (item_id, thread_id, seq)
        SELECT json_extract(json, '$.item.id'), thread_id, MAX(seq) FROM events
        WHERE seq > ? AND seq <= ? AND json LIKE '{"type":"item/completed"%' GROUP BY 1, 2`).run(lo, hi);
      const r = this.db.prepare(`DELETE FROM events WHERE seq > ? AND seq <= ? AND json LIKE '{"type":"item/delta"%'
        AND EXISTS (SELECT 1 FROM delta_prune_v1_completed c WHERE c.item_id = json_extract(events.json, '$.itemId') AND c.thread_id IS events.thread_id AND c.seq > events.seq)`).run(lo, hi);
      const done = lo === 0;
      if (done) this.db.exec("DROP TABLE delta_prune_v1_completed");
      this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(DELTA_PRUNE_KEY, done ? "done" : JSON.stringify({ next: lo, from: state.from }));
      return { done, next: lo, from: state.from, deleted: Number(r.changes) };
    });
  }

  /** Where the backlog pruner is: it has looked at every seq above `next`, from `from` (the head when it began); null once done. */
  snippetBacklog(): { next: number; from: number } | null {
    const raw = this.getKv(DELTA_PRUNE_KEY);
    if (raw === "done") return null;
    try {
      const state = raw === null ? null : (JSON.parse(raw) as { next: number; from: number });
      if (state && Number.isSafeInteger(state.next) && Number.isSafeInteger(state.from)) return state;
    } catch {
      // Unreadable: start again from the head; deleting is idempotent.
    }
    return { next: this.seq(), from: this.seq() };
  }

  /**
   * The backlog pruner's step when the reader worker found the snippets (store-reader.ts): deletes those seqs by key, so
   * this thread reads no other rows, and moves the cursor to `next`. Only rows that are still snippets are deleted.
   */
  deleteSnippets(seqs: number[], next: number, from: number): number {
    return this.tx(() => {
      const r = seqs.length
        ? this.db.prepare(`DELETE FROM events WHERE seq IN (SELECT value FROM json_each(?)) AND json LIKE '{"type":"item/delta"%'`).run(JSON.stringify(seqs))
        : { changes: 0 };
      const done = next <= 0;
      if (done) this.db.exec("DROP TABLE IF EXISTS delta_prune_v1_completed");
      this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(DELTA_PRUNE_KEY, done ? "done" : JSON.stringify({ next, from }));
      return Number(r.changes);
    });
  }

  /**
   * Where the one-time bloat pruner (historical completed `items` mirror + oversized `events` diffs) is; null once done.
   */
  bloatBacklog(): { phase: "items" | "diffs"; next: number; from: number; itemsDeleted: number; diffsCompacted: number } | null {
    const raw = this.getKv(BLOAT_PRUNE_KEY);
    if (raw === "done") return null;
    try {
      const s = raw === null ? null : (JSON.parse(raw) as { phase?: unknown; next?: unknown; from?: unknown; itemsDeleted?: unknown; diffsCompacted?: unknown });
      if (
        s &&
        (s.phase === "items" || s.phase === "diffs") &&
        Number.isSafeInteger(s.next) &&
        Number.isSafeInteger(s.from) &&
        Number.isSafeInteger(s.itemsDeleted) &&
        Number.isSafeInteger(s.diffsCompacted)
      ) {
        return {
          phase: s.phase,
          next: s.next as number,
          from: s.from as number,
          itemsDeleted: s.itemsDeleted as number,
          diffsCompacted: s.diffsCompacted as number,
        };
      }
    } catch {
      // Unreadable: restart idempotently from phase "items".
    }
    return { phase: "items", next: 0, from: 0, itemsDeleted: 0, diffsCompacted: 0 };
  }

  /**
   * One small, non-blocking step of the historical bloat pruner: first removes completed non-`model_request` duplicate
   * rows from `items`, then compacts oversized full-file `type: "diff"` blocks in `events` using `compactDiff`.
   * Resumes cleanly across restarts; file size shrinks once `apollo-db-compact.mjs` runs offline.
   */
  pruneBloatStep(opts: { itemBatch?: number; diffSpan?: number; maxDiffs?: number } = {}): {
    done: boolean;
    phase: "items" | "diffs" | "done";
    itemsDeleted: number;
    diffsCompacted: number;
    totalItemsDeleted: number;
    totalDiffsCompacted: number;
    next: number;
    from: number;
  } {
    const state = this.bloatBacklog();
    if (!state) return { done: true, phase: "done", itemsDeleted: 0, diffsCompacted: 0, totalItemsDeleted: 0, totalDiffsCompacted: 0, next: 0, from: 0 };
    const itemBatch = Math.max(1, Math.floor(opts.itemBatch ?? 500));
    const diffSpan = Math.max(1, Math.floor(opts.diffSpan ?? 2_000));
    const maxDiffs = Math.max(1, Math.floor(opts.maxDiffs ?? 25));

    if (state.phase === "items") {
      return this.tx(() => {
        const r = this.db
          .prepare(
            `DELETE FROM items WHERE rowid IN (
              SELECT rowid FROM items
              WHERE json_extract(json, '$.kind') != 'model_request'
                AND NOT (json_extract(json, '$.kind') = 'tool_call' AND json_extract(json, '$.endedAt') IS NULL)
              LIMIT ?
            )`,
          )
          .run(itemBatch);
        const deleted = Number(r.changes);
        const totalItemsDeleted = state.itemsDeleted + deleted;
        if (deleted === 0) {
          const head = this.seq();
          const nextState = { phase: "diffs" as const, next: head, from: head, itemsDeleted: totalItemsDeleted, diffsCompacted: state.diffsCompacted };
          if (head <= 0) {
            this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(BLOAT_PRUNE_KEY, "done");
            return { done: true, phase: "done" as const, itemsDeleted: 0, diffsCompacted: 0, totalItemsDeleted, totalDiffsCompacted: state.diffsCompacted, next: 0, from: 0 };
          }
          this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(BLOAT_PRUNE_KEY, JSON.stringify(nextState));
          return { done: false, phase: "diffs" as const, itemsDeleted: 0, diffsCompacted: 0, totalItemsDeleted, totalDiffsCompacted: state.diffsCompacted, next: head, from: head };
        }
        const nextState = { ...state, itemsDeleted: totalItemsDeleted };
        this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(BLOAT_PRUNE_KEY, JSON.stringify(nextState));
        return { done: false, phase: "items" as const, itemsDeleted: deleted, diffsCompacted: 0, totalItemsDeleted, totalDiffsCompacted: state.diffsCompacted, next: 0, from: 0 };
      });
    }

    const hi = state.next;
    const lo = Math.max(0, hi - diffSpan);
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT seq, thread_id, json FROM events
           WHERE seq > ? AND seq <= ? AND length(json) > ? AND json LIKE '%"type":"diff"%'
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(lo, hi, COMPACT_DIFF_THRESHOLD, maxDiffs) as { seq: number; thread_id: string | null; json: string }[];
      const update = this.db.prepare("UPDATE events SET json = ? WHERE seq = ?");
      let compacted = 0;
      for (const row of rows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(row.json) as Record<string, unknown>;
        } catch {
          continue;
        }
        const holder = (parsed.item ?? parsed.request) as { content?: unknown } | undefined;
        if (!holder || !Array.isArray(holder.content)) continue;
        let changed = false;
        for (const c of holder.content) {
          if (c && typeof c === "object" && (c as { type?: unknown }).type === "diff") {
            const diff = c as { oldText?: unknown; newText?: unknown };
            if (typeof diff.oldText === "string" && typeof diff.newText === "string") {
              const next = compactDiff(diff.oldText, diff.newText);
              if (next.oldText !== diff.oldText || next.newText !== diff.newText) {
                diff.oldText = next.oldText;
                diff.newText = next.newText;
                changed = true;
              }
            }
          }
        }
        if (changed) {
          update.run(JSON.stringify(parsed), row.seq);
          if (row.thread_id) this.folds.delete(row.thread_id);
          compacted++;
        }
      }
      const next = rows.length === maxDiffs ? Math.max(0, Number(rows[rows.length - 1]!.seq) - 1) : lo;
      const done = next <= 0;
      const totalDiffsCompacted = state.diffsCompacted + compacted;
      this.db
        .prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)")
        .run(BLOAT_PRUNE_KEY, done ? "done" : JSON.stringify({ phase: "diffs", next, from: state.from, itemsDeleted: state.itemsDeleted, diffsCompacted: totalDiffsCompacted }));
      return {
        done,
        phase: done ? ("done" as const) : ("diffs" as const),
        itemsDeleted: 0,
        diffsCompacted: compacted,
        totalItemsDeleted: state.itemsDeleted,
        totalDiffsCompacted,
        next,
        from: state.from,
      };
    });
  }

  /**
   * Live-only: fans an event out to current listeners (and so to subscribed clients) without storing it. It never
   * appears in `subscribe`/`events/replay` history; a client that reconnects reads current state instead (for
   * `update/changed`, `update/status`). The envelope's `seq` is the log head, not a new position, so client cursors
   * (which skip seq <= lastSeq) neither fold it nor move past a stored event because of it.
   */
  broadcast(event: ApolloEvent): EventEnvelope {
    const env: EventEnvelope = { seq: this.seq(), threadId: threadIdOf(event), at: new Date().toISOString(), event };
    this.fanOut(env);
    return env;
  }

  private fanOut(env: EventEnvelope): void {
    for (const l of this.listeners) {
      try {
        l(env);
      } catch (err) {
        console.error(`[apollo:core] event listener failed: ${(err as Error).message}`);
      }
    }
  }

  private project(e: ApolloEvent, seq: number): void {
    const db = this.db;
    switch (e.type) {
      case "thread/created":
      case "thread/updated":
        this.stmts.upsertThread.run(e.thread.id, JSON.stringify(e.thread));
        break;
      case "thread/read":
        db.prepare("INSERT INTO thread_activity (thread_id, read_seq) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)").run(e.threadId, e.throughSeq);
        break;
      case "thread/deleted":
        for (const t of ["thread_activity WHERE thread_id", "threads WHERE id", "turns WHERE thread_id", "items WHERE thread_id", "approvals WHERE thread_id", "session_allow WHERE thread_id", "artifacts_v1 WHERE thread_id"])
          db.prepare(`DELETE FROM ${t} = ?`).run(e.threadId);
        break;
      case "turn/started":
      case "turn/ended": {
        if (e.type === "turn/ended" && (e.turn.status === "completed" || e.turn.status === "error"))
          db.prepare("INSERT INTO thread_activity (thread_id, reply_seq, status) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET reply_seq = excluded.reply_seq, status = excluded.status").run(e.turn.threadId, seq, e.turn.status);
        let turnToSave = e.turn;
        if (turnToSave.checkpoint === undefined) {
          const prevRow = this.stmts.getTurn.get(e.turn.id) as { json: string } | undefined;
          if (prevRow) {
            const prevTurn = JSON.parse(prevRow.json) as Turn;
            if (prevTurn.checkpoint) turnToSave = { ...turnToSave, checkpoint: prevTurn.checkpoint };
          }
        }
        this.stmts.upsertTurn.run(
          turnToSave.id,
          turnToSave.threadId,
          turnToSave.index,
          turnToSave.status,
          JSON.stringify(turnToSave),
        );
        break;
      }
      case "turn/checkpoint": {
        const prevRow = this.stmts.getTurn.get(e.turnId) as { json: string } | undefined;
        if (prevRow) {
          const updated: Turn = { ...(JSON.parse(prevRow.json) as Turn), checkpoint: e.checkpoint };
          this.stmts.upsertTurn.run(
            updated.id,
            updated.threadId,
            updated.index,
            updated.status,
            JSON.stringify(updated),
          );
        }
        break;
      }
      case "item/started":
        if (e.item.kind === "tool_call" || e.item.kind === "model_request")
          this.stmts.upsertItem.run(e.item.id, e.item.threadId, JSON.stringify(e.item));
        break;
      case "item/completed": {
        if (e.item.kind === "model_request") {
          // A live request was started first; a fork's copy arrives completed under a new id.
          const seen = this.stmts.itemExists.get(e.item.id) !== undefined;
          this.stmts.upsertItem.run(e.item.id, e.item.threadId, JSON.stringify(e.item));
          this.ledgerItem(e.item, seen);
        } else {
          // Completed non-model items live in the event log; keeping a second full copy in `items` doubled DB size
          // while only in-flight (`endedAt IS NULL`) tool calls and model requests are ever read from `items`.
          this.stmts.deleteItem.run(e.item.id);
        }
        break;
      }
      case "approval/requested":
        db.prepare("INSERT OR REPLACE INTO approvals (request_id, thread_id, decision, json) VALUES (?, ?, NULL, ?)").run(
          e.request.requestId,
          e.request.threadId,
          JSON.stringify(e.request),
        );
        break;
      case "approval/resolved":
        db.prepare("UPDATE approvals SET decision = ? WHERE request_id = ?").run(e.decision, e.requestId);
        break;
      // The HTML lives in the artifact blob store (artifacts.ts); this row is the event's metadata for listing.
      case "artifact/published": {
        const { type: _type, ...artifact } = e;
        db.prepare("INSERT OR REPLACE INTO artifacts_v1 (id, version, thread_id, json) VALUES (?, ?, ?, ?)").run(e.id, e.version, e.threadId, JSON.stringify(artifact));
        break;
      }
      default:
        break;
    }
  }

  listActivity(): ThreadActivity[] {
    return this.db.prepare("SELECT thread_id AS threadId, read_seq AS readSeq, reply_seq AS replySeq, status FROM thread_activity WHERE thread_id IN (SELECT id FROM threads)").all() as unknown as ThreadActivity[];
  }

  markRead(threadId: ThreadId, throughSeq: number): ThreadActivity {
    this.requireThread(threadId);
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq > this.seq())
      throw new RpcError("invalid_params", "throughSeq must be an observed event sequence");
    const current = this.db.prepare("SELECT read_seq AS readSeq, reply_seq AS replySeq, status FROM thread_activity WHERE thread_id = ?").get(threadId) as Omit<ThreadActivity, "threadId"> | undefined;
    const activity: ThreadActivity = { threadId, readSeq: 0, replySeq: 0, status: null, ...current };
    if (throughSeq > activity.readSeq) {
      this.appendEvent({ type: "thread/read", threadId, throughSeq });
      activity.readSeq = throughSeq;
    }
    this.markAgentsRead(threadId, throughSeq);
    return activity;
  }

  /**
   * An agent's result reaches the owner through the session that started it, so reading a session also reads its
   * agent sessions at any depth: each whose last turn completed with a reply at or before `throughSeq`. A failed agent
   * stays unread (its own dot says so), as does one that replied after what the owner read.
   */
  private markAgentsRead(parentId: ThreadId, throughSeq: number): void {
    const kids = this.db.prepare("SELECT id FROM threads WHERE json_extract(json, '$.parentThreadId') = ?");
    const read = this.db.prepare("SELECT read_seq AS readSeq, reply_seq AS replySeq, status FROM thread_activity WHERE thread_id = ?");
    const seen = new Set<ThreadId>([parentId]);
    const stack = [parentId];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      for (const { id: kid } of kids.all(id) as { id: ThreadId }[]) {
        if (seen.has(kid)) continue;
        seen.add(kid);
        stack.push(kid);
        const a = read.get(kid) as Omit<ThreadActivity, "threadId"> | undefined;
        if (a && a.status === "completed" && a.replySeq > a.readSeq && a.replySeq <= throughSeq)
          this.appendEvent({ type: "thread/read", threadId: kid, throughSeq: a.replySeq });
      }
    }
  }

  // ---------- Threads ----------
  getThread(id: ThreadId): Thread | null {
    const row = this.stmts.getThread.get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Thread) : null;
  }

  requireThread(id: unknown): Thread {
    const t = typeof id === "string" ? this.getThread(id) : null;
    if (!t) throw new RpcError("not_found", `thread not found: ${String(id)}`);
    return t;
  }

  listThreads(): Thread[] {
    const rows = this.db.prepare("SELECT json FROM threads").all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Thread).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  updateThread(id: ThreadId, patch: Partial<Thread>): Thread {
    // A rename is explicit unless the internal generator marks its result. Even a same-text rename wins its race.
    const titleStatus = patch.title !== undefined ? { titleStatus: patch.titleStatus ?? "manual" as const } : {};
    const thread: Thread = { ...this.requireThread(id), ...patch, ...titleStatus, id, updatedAt: new Date().toISOString() };
    // What was written, after the store's own rules (pin order).
    return (this.appendEvent({ type: "thread/updated", thread }).event as { thread: Thread }).thread;
  }

  /** Irreversibly redacts one thread’s event history while preserving global sequence monotonicity for replay clients. */
  purgeThread(id: ThreadId): void {
    // A contained chat's history is kept through its retention lock, whichever caller asks (contained.ts).
    assertNotRetentionLocked(this.requireThread(id), (t) => this.getThread(t), "cleared");
    const tombstone = JSON.stringify({ type: "thread/deleted", threadId: id });
    this.appendEvent({ type: "thread/deleted", threadId: id }, () => this.db.prepare("UPDATE events SET json = ? WHERE thread_id = ?").run(tombstone, id));
    // Its events were rewritten in place, which a kept fold cannot see.
    this.folds.delete(id);
  }

  countTurns(threadId: ThreadId, status?: Turn["status"]): number {
    const row = (
      status
        ? this.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE thread_id = ? AND status = ?").get(threadId, status)
        : this.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE thread_id = ?").get(threadId)
    ) as { n: number };
    return Number(row.n);
  }

  /** Turns left `running` by a previous process (crash recovery). */
  runningTurns(): Turn[] {
    const rows = this.db.prepare("SELECT json FROM turns WHERE status = 'running'").all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Turn);
  }

  threadEvents(threadId: ThreadId): EventEnvelope[] {
    const rows = this.db.prepare("SELECT seq, thread_id, at, json FROM events WHERE thread_id = ? ORDER BY seq").all(threadId) as Row[];
    return rows.map(toEnvelope);
  }

  /** A thread's newest turn, without reading its events. */
  latestTurn(threadId: ThreadId): Turn | null {
    const row = this.db.prepare("SELECT json FROM turns WHERE thread_id = ? ORDER BY idx DESC LIMIT 1").get(threadId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Turn) : null;
  }

  lastThreadSeq(threadId: ThreadId): number {
    return (this.stmts.lastThreadSeq.get(threadId) as { s: number | null }).s ?? 0;
  }

  /** A thread's newest events, oldest first, leaving out streaming snippets; each item's final state is in its completion. */
  recentThreadEvents(threadId: ThreadId, limit: number): EventEnvelope[] {
    const rows = this.db.prepare(`SELECT seq, thread_id, at, json FROM events WHERE thread_id = ? AND json NOT LIKE '{"type":"item/delta"%' ORDER BY seq DESC LIMIT ?`).all(threadId, limit) as Row[];
    return rows.reverse().map(toEnvelope);
  }

  /**
   * The thread's fold as of the log head, the same as `fold(threadEvents(threadId))`. A kept fold takes only the events
   * after the last one it saw; otherwise the log is read once. `keep: false` reads a chat without keeping it (a sweep
   * over many idle chats must not push out the running ones). The fold changes as events arrive: copy what must stay put.
   */
  threadFold(threadId: ThreadId, keep = true): ThreadFold {
    const last = this.lastThreadSeq(threadId);
    let kept = this.folds.get(threadId);
    // Rows gone from the end (none today) mean the fold saw something the log no longer has.
    if (kept && kept.through > last) kept = undefined;
    const entry = kept ?? { through: 0, bytes: 0, fold: new ThreadFold() };
    if (entry.through < last) {
      for (const row of this.db.prepare("SELECT seq, thread_id, at, json FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq").iterate(threadId, entry.through) as Iterable<Row>) {
        entry.fold.apply(toEnvelope(row));
        entry.bytes += row.json.length;
      }
      entry.through = last;
    }
    if (kept || keep) {
      this.folds.delete(threadId);
      this.folds.set(threadId, entry);
      let bytes = 0;
      for (const f of this.folds.values()) bytes += f.bytes;
      for (const [id, f] of this.folds) {
        if (this.folds.size <= 1 || (this.folds.size <= FOLD_CACHE_THREADS && bytes <= FOLD_CACHE_BYTES)) break;
        this.folds.delete(id);
        bytes -= f.bytes;
      }
    }
    return entry.fold;
  }

  /** Whether `threadFold` would read this chat without parsing its whole log. */
  hasFold(threadId: ThreadId): boolean {
    return this.folds.has(threadId);
  }

  /** Current items for a thread, folded from its events. */
  items(threadId: ThreadId): Item[] {
    return this.threadFold(threadId).result().items;
  }

  /** The whole chat, or with `window` one page of it plus `history_v1`. */
  snapshot(threadId: ThreadId, window?: SnapshotWindow): ThreadSnapshot {
    const seq = this.seq();
    const thread = this.requireThread(threadId);
    const folded = this.threadFold(threadId).result();
    return { thread, ...(window ? windowFold(folded, window) : folded), seq };
  }

  /** Pages events strictly after `after`; `done` once the page reaches the head. `omitItems` leaves out `item/*` events. */
  replay(after: number, threadId?: ThreadId, limit = 500, omitItems = false): { events: EventEnvelope[]; nextAfter: number; done: boolean } {
    return readReplay(this.db, after, threadId, limit, omitItems);
  }

  // ---------- Approvals / session allow ----------
  hasSessionAllow(threadId: ThreadId, key: string): boolean {
    return this.db.prepare("SELECT 1 FROM session_allow WHERE thread_id = ? AND key = ?").get(threadId, key) !== undefined;
  }

  sessionAllowKeys(threadId: ThreadId): Set<string> {
    const rows = this.db.prepare("SELECT key FROM session_allow WHERE thread_id = ?").all(threadId) as { key: string }[];
    return new Set(rows.map((r) => r.key));
  }

  addSessionAllow(threadId: ThreadId, key: string): void {
    this.db.prepare("INSERT OR IGNORE INTO session_allow (thread_id, key) VALUES (?, ?)").run(threadId, key);
  }

  /** "Allow for this session" grants belong to one workspace; a thread moved to another forgets them. */
  clearSessionAllows(threadId: ThreadId): void {
    this.db.prepare("DELETE FROM session_allow WHERE thread_id = ?").run(threadId);
  }

  // ---------- Connections ----------
  listConnections(): Connection[] {
    const rows = this.db.prepare("SELECT json FROM connections ORDER BY rowid").all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Connection);
  }

  getConnection(id: string): Connection | null {
    const row = this.db.prepare("SELECT json FROM connections WHERE id = ?").get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Connection) : null;
  }

  /** Inserts or replaces a connection and appends `connections/changed` atomically. */
  putConnection(c: Connection): Connection {
    this.appendEvent({ type: "connections/changed" }, () => {
      this.db.prepare("INSERT INTO connections (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json").run(c.id, JSON.stringify(c));
    });
    return c;
  }

  deleteConnection(id: string): void {
    this.appendEvent({ type: "connections/changed" }, () => {
      this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
    });
  }

  // ---------- built-in memory (memory-local.ts) ----------
  /** One row per document: a document retained again keeps its id and creation time, with everything else replaced and un-archived. */
  putMemory(m: Omit<MemoryRow, "id" | "createdAt" | "updatedAt" | "archived"> & { id: string; at: string }): MemoryRow {
    this.db.prepare(`INSERT INTO memories_v1 (id, document_id, scope, project_tag, text, context, kind, channel, created_at, updated_at, archived)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(document_id) DO UPDATE SET scope = excluded.scope, project_tag = excluded.project_tag, text = excluded.text,
        context = excluded.context, kind = excluded.kind, channel = excluded.channel, updated_at = excluded.updated_at, archived = 0`)
      .run(m.id, m.documentId, m.scope, m.projectTag, m.text, m.context, m.kind, m.channel, m.at, m.at);
    return this.memoryRows("document_id = ?", [m.documentId], 1)[0];
  }

  /** Unarchived memories a read may see, newest first: global rows, plus project rows of exactly `projectTag`. */
  listMemories(scope: { projectTag: string | null; only?: "global" | "project" }, limit: number): MemoryRow[] {
    const parts: string[] = [];
    const args: (string | number)[] = [];
    if (scope.only !== "project") parts.push("scope = 'global'");
    if (scope.only !== "global" && scope.projectTag !== null) {
      parts.push("(scope = 'project' AND project_tag = ?)");
      args.push(scope.projectTag);
    }
    if (!parts.length) return [];
    return this.memoryRows(`archived = 0 AND (${parts.join(" OR ")})`, args, limit);
  }

  /** `listMemories` narrowed to rows whose text or context contains any of `terms` (case-insensitive substring). */
  searchMemories(scope: { projectTag: string | null; only?: "global" | "project" }, terms: string[], limit: number): MemoryRow[] {
    if (!terms.length) return this.listMemories(scope, limit);
    const parts: string[] = [];
    const args: (string | number)[] = [];
    if (scope.only !== "project") parts.push("scope = 'global'");
    if (scope.only !== "global" && scope.projectTag !== null) {
      parts.push("(scope = 'project' AND project_tag = ?)");
      args.push(scope.projectTag);
    }
    if (!parts.length) return [];
    const like = terms.map(() => "(instr(lower(text), ?) > 0 OR instr(lower(coalesce(context, '')), ?) > 0)");
    for (const t of terms) args.push(t, t);
    return this.memoryRows(`archived = 0 AND (${parts.join(" OR ")}) AND (${like.join(" OR ")})`, args, limit);
  }

  /** Archives each id that exists (archived or not); returns the ids that existed. Rows are kept. */
  archiveMemories(ids: string[], at: string): Set<string> {
    const found = new Set<string>();
    this.tx(() => {
      const stmt = this.db.prepare("UPDATE memories_v1 SET archived = 1, updated_at = ? WHERE id = ?");
      for (const id of ids) if (Number(stmt.run(at, id).changes) > 0) found.add(id);
    });
    return found;
  }

  memoryCount(opts: { archived?: boolean } = {}): number {
    const where = opts.archived === undefined ? "" : `WHERE archived = ${opts.archived ? 1 : 0}`;
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM memories_v1 ${where}`).get() as { n: number }).n);
  }

  private memoryRows(where: string, args: (string | number)[], limit: number): MemoryRow[] {
    const rows = this.db.prepare(`SELECT id, document_id, scope, project_tag, text, context, kind, channel, created_at, updated_at, archived FROM memories_v1
      WHERE ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(...args, Math.max(0, Math.floor(limit))) as {
        id: string; document_id: string; scope: string; project_tag: string | null; text: string; context: string | null; kind: string | null; channel: string | null;
        created_at: string; updated_at: string; archived: number;
      }[];
    return rows.map((r) => ({
      id: r.id, documentId: r.document_id, scope: r.scope === "project" ? "project" : "global", projectTag: r.project_tag, text: r.text,
      context: r.context, kind: r.kind, channel: r.channel, createdAt: r.created_at, updatedAt: r.updated_at, archived: r.archived !== 0,
    }));
  }

  // ---------- kv ----------
  getKv(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)").run(key, value);
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  /**
   * Usage ledger: one row per provider request, kept when its chat is cleared or deleted. A chat turn's request is
   * written when its `model_request` item completes; a fork's copies of earlier requests (they started before the fork
   * existed) are skipped so forking never counts usage twice.
   */
  private ledgerItem(item: ModelRequestItem, started?: boolean): void {
    if (item.endedAt === null || typeof item.model !== "string") return;
    const thread = this.getThread(item.threadId);
    // In a fork, only a request that ran there counts: live it was started there first; in the one-time backfill it
    // started after the fork was made.
    if (thread?.lineageKind === "fork" && (started === undefined ? Date.parse(item.startedAt) < Date.parse(thread.createdAt) : !started)) return;
    this.recordUsage({
      id: item.id, threadId: item.threadId, source: "chat", model: item.model, startedAt: item.startedAt, endedAt: item.endedAt,
      // A provider that ran its own loop totals every call; the item's own fields are only the last call's.
      ...ledgerTokens(item), costUsd: item.costUsd ?? null,
      toolCalls: item.toolCalls, error: item.error, errorCode: item.errorCode ?? null, detail: item.usageDetail ?? null,
    });
  }

  /** Writes (or replaces) one ledger row. Negative, non-finite or missing numbers are stored as unreported, never as 0. */
  recordUsage(r: {
    id: string; threadId: string | null; source: UsageSource; model: string; startedAt: string; endedAt: string | null;
    inputTokens?: number | null; outputTokens?: number | null; cacheReadTokens?: number | null; costUsd?: number | null; toolCalls?: number; error?: string | null;
    errorCode?: string | null;
    limitKind?: "quota" | null;
    limitResetAt?: string | null;
    modelCalls?: number | null;
    /** Per-call detail and estimate; null when the request had none (older items, providers without detail). */
    detail?: UsageDetail | null;
  }): void {
    const started = Date.parse(r.startedAt);
    if (!Number.isFinite(started) || !r.model) return;
    const ended = r.endedAt === null ? NaN : Date.parse(r.endedAt);
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    const slash = r.model.indexOf("/");
    const calls = typeof r.modelCalls === "number" && Number.isSafeInteger(r.modelCalls) && r.modelCalls >= 2 ? r.modelCalls : null;
    const d = r.detail ?? null;
    let usd = d ? num(d.apiEstimateUsd) : null;
    let cards = usd !== null && d?.rateCards.length ? d.rateCards.join(",") : null;
    let billed: number | null = usd !== null ? 0 : null;
    // No estimate always has a reason: the provider's, or for a request with no detail, whether it reported tokens.
    let gap: EstimateGap | null = usd !== null ? null : d?.estimateGap ?? (num(r.inputTokens) === null && num(r.outputTokens) === null ? "no_usage" : "not_recorded");
    // A provider without per-call detail is priced from the request's totals where its model's price is linear.
    if (usd === null && (num(r.inputTokens) !== null || num(r.outputTokens) !== null)) {
      const p = priceTotals(r.model, started, { inputTokens: num(r.inputTokens), outputTokens: num(r.outputTokens), cacheReadTokens: num(r.cacheReadTokens), modelCalls: calls }, this.hostPriceCards());
      if ("usd" in p) { usd = p.usd; cards = p.card; billed = p.billed ? 1 : 0; gap = null; }
    }
    const quota = r.limitKind !== undefined || r.limitResetAt !== undefined
      ? { limitKind: r.limitKind ?? null, limitResetAt: r.limitResetAt ?? null }
      : r.error ? parseQuotaLimit(r.error, { code: r.errorCode, now: started }) : { limitKind: null, limitResetAt: null };
    const storedError = r.error ? sanitiseProviderError(r.error) : null;
    this.db.prepare(`INSERT OR REPLACE INTO usage_ledger_v1 (id, thread_id, source, model, provider, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cost_usd, tool_calls, error, model_calls,
      cache_write_tokens, reasoning_tokens, upstream_models, api_estimate_usd, api_estimate_cards, api_estimate_gap, limit_reset_at, limit_kind, api_estimate_billed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      r.id, r.threadId, r.source, r.model, slash > 0 ? r.model.slice(0, slash) : "unknown",
      new Date(started).toISOString(), Number.isFinite(ended) ? new Date(ended).toISOString() : null,
      num(r.inputTokens), num(r.outputTokens), num(r.cacheReadTokens), num(r.costUsd), Number.isSafeInteger(r.toolCalls) ? r.toolCalls! : 0, storedError, calls,
      d ? num(d.cacheWriteTokens) : null, d ? num(d.reasoningTokens) : null, d?.upstreamModels.length ? d.upstreamModels.join(",") : null,
      usd, cards, gap, quota.limitResetAt, quota.limitKind, billed,
    );
  }

  /** Price lists custom APIs published, oldest first (each read is kept so earlier estimates still name their card). */
  hostPriceCards(): HostPriceCard[] {
    const raw = this.getKv(HOST_PRICES_KEY);
    if (raw === this.hostCardsCache?.raw) return this.hostCardsCache!.cards;
    let cards: HostPriceCard[] = [];
    try { cards = raw ? (JSON.parse(raw) as HostPriceCard[]).filter((c) => c && typeof c.id === "string" && typeof c.provider === "string" && c.models && typeof c.models === "object") : []; } catch { cards = []; }
    this.hostCardsCache = { raw, cards };
    return cards;
  }
  private hostCardsCache: { raw: string | null; cards: HostPriceCard[] } | null = null;

  /**
   * Records what a pay-per-use custom API publishes as its prices (`models`: by its own model id). A new card is kept only
   * when the prices differ from the provider's latest; returns whether anything changed.
   */
  updateHostPrices(provider: string, name: string, models: Record<string, FlatRates>, source: string, now = Date.now()): boolean {
    if (!Object.keys(models).length) return false;
    const cards = this.hostPriceCards();
    const latest = [...cards].reverse().find((c) => c.provider === provider);
    const same = (a: Record<string, FlatRates>, b: Record<string, FlatRates>) => {
      const keys = Object.keys(a);
      return keys.length === Object.keys(b).length && keys.every((k) => b[k] && a[k]!.input === b[k]!.input && a[k]!.output === b[k]!.output && a[k]!.cached === b[k]!.cached);
    };
    if (latest && same(latest.models, models)) return false;
    const day = new Date(now).toISOString().slice(0, 10);
    const card: HostPriceCard = {
      id: `${provider}-published-${day}`, provider, models, label: `${name} published prices`, sources: [source], retrieved: day,
      scope: `The per-token prices ${name} lists for each model in its own model list (input, cache-hit input, output), read with the saved key. Pay-per-use on your key, so this is the likely charge. Applied to earlier requests at these rates.`,
    };
    this.setKv(HOST_PRICES_KEY, JSON.stringify([...cards.filter((c) => c.id !== card.id), card]));
    return true;
  }

  /**
   * Prices every ledger row that has tokens but no estimate and whose model is priced from totals (see `priceTotals`):
   * requests recorded before a rate card existed, or before a host published its prices. Returns how many it priced.
   */
  repriceLedger(): number {
    const host = this.hostPriceCards();
    const rows = this.db.prepare(`SELECT id, model, started_at, input_tokens, output_tokens, cache_read_tokens, model_calls FROM usage_ledger_v1
      WHERE api_estimate_usd IS NULL AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)`).all() as {
      id: string; model: string; started_at: string; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; model_calls: number | null;
    }[];
    const update = this.db.prepare("UPDATE usage_ledger_v1 SET api_estimate_usd = ?, api_estimate_cards = ?, api_estimate_gap = NULL, api_estimate_billed = ? WHERE id = ?");
    let priced = 0;
    this.tx(() => {
      for (const r of rows) {
        const p = priceTotals(r.model, Date.parse(r.started_at), { inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, modelCalls: r.model_calls }, host);
        if (!("usd" in p)) continue;
        update.run(p.usd, p.card, p.billed ? 1 : 0, r.id);
        priced++;
      }
    });
    return priced;
  }

  /**
   * Ledger slice for `usage/status` and `usage_status`: last 24 h deduped error/limit rows (newest first, capped at `limitCap`),
   * plus null-safe 24 h / 7 d per-provider spend sums (unreported counts stay 0 and are never estimated).
   */
  usageStatus(now = Date.now(), limitCap = 20): { limits: UsageStatusLimit_v1[]; spend: UsageStatusSpend_v1[] } {
    const since24h = new Date(now - 24 * 3_600_000).toISOString();
    const since7d = new Date(now - 7 * 86_400_000).toISOString();
    type LimitRow = {
      provider: string;
      error: string;
      limit_kind: string | null;
      limit_reset_at: string | null;
      started_at: string;
      ended_at: string | null;
    };
    const errorRows = this.db.prepare(`
      SELECT provider, error, limit_kind, limit_reset_at, started_at, ended_at
      FROM usage_ledger_v1
      WHERE started_at >= ? AND error IS NOT NULL AND error != '' AND error NOT IN ('aborted', 'steered', 'paused')
      ORDER BY COALESCE(ended_at, started_at) DESC, started_at DESC
    `).all(since24h) as LimitRow[];

    const limits: UsageStatusLimit_v1[] = [];
    const seen = new Set<string>();
    for (const row of errorRows) {
      const message = sanitiseProviderError(row.error);
      const startedMs = Date.parse(row.started_at);
      const parsed = row.limit_kind === "quota"
        ? { limitKind: "quota" as const, limitResetAt: row.limit_reset_at }
        : parseQuotaLimit(row.error, { now: Number.isFinite(startedMs) ? startedMs : now });
      const kind: UsageStatusLimit_v1["kind"] =
        parsed.limitKind === "quota" ? "quota" : AUTH_ERROR_RE.test(message) ? "auth" : "error";
      const resetIso = row.limit_reset_at ?? (kind === "quota" ? parsed.limitResetAt ?? parseLimitResetAt(row.error, Number.isFinite(startedMs) ? startedMs : now) : null);
      const resetMs = resetIso ? Date.parse(resetIso) : NaN;
      const resetsAt = Number.isFinite(resetMs) ? resetMs : null;
      const key = `${row.provider}\0${kind}\0${message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      limits.push({ provider: row.provider, kind, message, resetsAt, at: row.ended_at || row.started_at });
      if (limits.length >= limitCap) break;
    }

    type SpendRow = {
      provider: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      costUsd: number;
      modelCalls: number;
    };
    const spendStmt = this.db.prepare(`
      SELECT provider,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
        COALESCE(SUM(cost_usd), 0) AS costUsd,
        COALESCE(SUM(model_calls), 0) AS modelCalls
      FROM usage_ledger_v1
      WHERE started_at >= ?
      GROUP BY provider
      ORDER BY provider
    `);
    const spend: UsageStatusSpend_v1[] = [];
    for (const [window, since] of [["24h", since24h], ["7d", since7d]] as const) {
      for (const r of spendStmt.all(since) as SpendRow[]) {
        spend.push({
          provider: r.provider,
          window,
          inputTokens: Number(r.inputTokens),
          outputTokens: Number(r.outputTokens),
          cacheReadTokens: Number(r.cacheReadTokens),
          costUsd: Number(r.costUsd),
          modelCalls: Number(r.modelCalls),
        });
      }
    }
    return { limits, spend };
  }

  /** `usage/analytics`: indexed range filter and SQL grouping over the ledger; nothing scans chat history. */
  usageAnalytics(range: AnalyticsRange, now = Date.now()): UsageAnalytics {
    const since = analyticsSince(range, now);
    const where = since === null ? "" : "WHERE started_at >= ?";
    const args = since === null ? [] : [new Date(since).toISOString()];
    const sums = `COUNT(*) AS requests,
      SUM(input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AS withUsage,
      SUM(input_tokens IS NULL AND output_tokens IS NULL AND error IN ('aborted', 'steered', 'paused')) AS cutOff,
      SUM(input_tokens IS NULL AND output_tokens IS NULL AND error IS NOT NULL AND error NOT IN ('aborted', 'steered', 'paused')) AS failed,
      COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output, COALESCE(SUM(cache_read_tokens), 0) AS cache,
      SUM(cost_usd) AS cost, COUNT(cost_usd) AS withCost,
      COALESCE(SUM(model_calls), 0) AS calls, COUNT(model_calls) AS withCalls,
      COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite, COUNT(cache_write_tokens) AS withCacheWrite,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoning, COUNT(reasoning_tokens) AS withReasoning,
      SUM(api_estimate_usd) AS estimate, COUNT(api_estimate_usd) AS estimated,
      SUM(CASE WHEN api_estimate_billed = 1 THEN api_estimate_usd END) AS billed, COUNT(CASE WHEN api_estimate_billed = 1 AND api_estimate_usd IS NOT NULL THEN 1 END) AS billedN,
      COUNT(recovered_from) AS recovered,
      SUM(CASE WHEN api_estimate_billed = 1 AND api_estimate_usd IS NOT NULL THEN api_estimate_usd ELSE cost_usd END) AS payPerUse,
      COUNT(CASE WHEN api_estimate_billed = 1 AND api_estimate_usd IS NOT NULL THEN 1 ELSE cost_usd END) AS payPerUseN`;
    type Sums = {
      requests: number; withUsage: number; cutOff: number | null; failed: number | null; input: number; output: number; cache: number; cost: number | null; withCost: number; calls: number; withCalls: number;
      cacheWrite: number; withCacheWrite: number; reasoning: number; withReasoning: number; estimate: number | null; estimated: number;
      billed: number | null; billedN: number; recovered: number; payPerUse: number | null; payPerUseN: number;
    };
    const totals = (s: Sums): UsageTotals => ({
      requests: Number(s.requests), requestsWithUsage: Number(s.withUsage ?? 0), requestsWithoutUsage: Number(s.requests) - Number(s.withUsage ?? 0),
      requestsWithoutUsageCutOff: Number(s.cutOff ?? 0), requestsWithoutUsageFailed: Number(s.failed ?? 0),
      inputTokens: Number(s.input), outputTokens: Number(s.output), cacheReadTokens: Number(s.cache),
      costUsd: s.cost === null ? null : Number(s.cost), requestsWithCost: Number(s.withCost), requestsWithoutCost: Number(s.requests) - Number(s.withCost),
      modelCalls: Number(s.calls), requestsWithModelCalls: Number(s.withCalls),
      cacheWriteTokens: Number(s.cacheWrite), requestsWithCacheWrite: Number(s.withCacheWrite),
      reasoningTokens: Number(s.reasoning), requestsWithReasoning: Number(s.withReasoning),
      apiEstimateUsd: s.estimate === null ? null : Number(s.estimate), requestsEstimated: Number(s.estimated),
      billedEstimateUsd: s.billed === null ? null : Number(s.billed), requestsBilledEstimated: Number(s.billedN ?? 0),
      requestsRecovered: Number(s.recovered ?? 0),
      payPerUseUsd: s.payPerUse === null ? null : Number(s.payPerUse), requestsPayPerUse: Number(s.payPerUseN ?? 0),
    });
    const all = this.db.prepare(`SELECT ${sums} FROM usage_ledger_v1 ${where}`).get(...args) as Sums;
    const models = (this.db.prepare(`SELECT model, MIN(provider) AS provider, ${sums} FROM usage_ledger_v1 ${where} GROUP BY model`).all(...args) as (Sums & { model: string; provider: string })[])
      .map((r) => ({ model: r.model, provider: r.provider, ...totals(r) }))
      .sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || b.requests - a.requests || a.model.localeCompare(b.model));
    const days = (this.db.prepare(`SELECT substr(started_at, 1, 10) AS day, ${sums} FROM usage_ledger_v1 ${where} GROUP BY day ORDER BY day`).all(...args) as (Sums & { day: string })[])
      .map((r) => ({ day: r.day, ...totals(r) }));
    const sources = (this.db.prepare(`SELECT source, ${sums} FROM usage_ledger_v1 ${where} GROUP BY source`).all(...args) as (Sums & { source: UsageSource })[])
      .map((r) => ({ source: r.source, ...totals(r) }))
      .sort((a, b) => b.requests - a.requests);
    const and = where ? `${where} AND` : "WHERE";
    const chats = (this.db.prepare(`SELECT thread_id AS threadId, ${sums} FROM usage_ledger_v1 ${and} thread_id IS NOT NULL GROUP BY thread_id
      ORDER BY COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0) DESC, COUNT(*) DESC, thread_id LIMIT ?`).all(...args, ANALYTICS_CHATS) as (Sums & { threadId: string })[])
      .map((r) => {
        const t = this.getThread(r.threadId);
        return { threadId: r.threadId, title: t?.title ?? null, parentThreadId: t?.parentThreadId ?? null, ...totals(r) };
      });
    // Rows written before the gap column have none; they are counted as recorded before estimates existed.
    const estimateGaps = (this.db.prepare(`SELECT COALESCE(api_estimate_gap, 'not_recorded') AS gap, COUNT(*) AS requests FROM usage_ledger_v1 ${and} api_estimate_usd IS NULL
      GROUP BY 1 ORDER BY 2 DESC, 1`).all(...args) as { gap: EstimateGap; requests: number }[]).map((r) => ({ gap: r.gap, requests: Number(r.requests) }));
    // Whatever the range: a provider's own "spent on this key" figure covers every request, so this does too.
    const billedByProvider = (this.db.prepare(`SELECT provider, SUM(CASE WHEN api_estimate_billed = 1 THEN api_estimate_usd END) AS usd, COUNT(*) AS requests,
      SUM(input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AS withUsage FROM usage_ledger_v1 GROUP BY provider HAVING COUNT(CASE WHEN api_estimate_billed = 1 THEN 1 END) > 0
      ORDER BY 2 DESC`).all() as { provider: string; usd: number; requests: number; withUsage: number }[])
      .map((r) => ({ provider: r.provider, usd: Number(r.usd), requests: Number(r.requests), requestsWithUsage: Number(r.withUsage) }));
    const rateCards = [...RATE_CARDS, ...this.hostPriceCards().map(({ models: _m, provider: _p, ...card }) => card)];
    // A provider's own daily records: every UTC day the range touches.
    const fromDay = since === null ? "" : new Date(since).toISOString().slice(0, 10);
    const externalSpend = Object.entries(this.externalSpend()).flatMap(([provider, s]) => {
      const days = Object.entries(s.days).filter(([day]) => day >= fromDay);
      return days.length ? [{ provider, usd: days.reduce((n, [, usd]) => n + usd, 0), through: s.fetchedAt }] : [];
    });
    return { range, since, generatedAt: now, ...totals(all), models, days, sources, chats, estimateGaps, rateCards, billedByProvider, externalSpend };
  }

  /** What providers report their keys spent, by UTC day, as last read (`setExternalSpend`). */
  externalSpend(): Record<string, { fetchedAt: number; days: Record<string, number> }> {
    try {
      const parsed = JSON.parse(this.getKv(EXTERNAL_SPEND_KEY) ?? "{}") as Record<string, { fetchedAt: number; days: Record<string, number> }>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  /** Replaces one provider's daily spend with what it reported now (days with nothing spent are left out). */
  setExternalSpend(provider: string, days: Record<string, number>, now = Date.now()): void {
    const clean = Object.fromEntries(Object.entries(days).filter(([day, usd]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(usd) && usd > 0));
    this.setKv(EXTERNAL_SPEND_KEY, JSON.stringify({ ...this.externalSpend(), [provider]: { fetchedAt: now, days: clean } }));
  }

  /**
   * Adds requests recovered from another harness's records (see omp-usage.ts). A row already present (same id) is left
   * as it is, so importing the same records again adds nothing. Short transactions, so the core never waits long.
   */
  importUsageRows(rows: readonly ImportedUsageRow[]): number {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO usage_ledger_v1 (id, thread_id, source, model, provider, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens,
      cost_usd, tool_calls, error, model_calls, cache_write_tokens, reasoning_tokens, upstream_models, api_estimate_usd, api_estimate_cards, api_estimate_gap, api_estimate_billed, recovered_from)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let added = 0;
    for (let i = 0; i < rows.length; i += 500) {
      this.tx(() => {
        for (const r of rows.slice(i, i + 500)) {
          added += Number(insert.run(r.id, r.source, r.model, r.provider, r.startedAt, r.endedAt, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.modelCalls,
            r.cacheWriteTokens, r.reasoningTokens, r.upstreamModels, r.apiEstimateUsd, r.apiEstimateCards, r.apiEstimateGap, r.apiEstimateBilled, r.recoveredFrom).changes);
        }
      });
    }
    return added;
  }
}

const AUTH_ERROR_RE = /\b(?:401|403|unauthorized|unauthenticated|invalid[_ ]api[_ ]key|invalid[_ ]key|authentication|not signed in|sign[- ]?in expired|expired token|rejected the (?:saved )?key|oauth)\b/i;

/** Ledger columns added after `usage_ledger_v1` was created, all nullable: earlier rows read as not recorded. */
const LEDGER_ADDED_COLUMNS = [
  ["model_calls", "INTEGER"], ["cache_write_tokens", "REAL"], ["reasoning_tokens", "REAL"], ["upstream_models", "TEXT"],
  ["api_estimate_usd", "REAL"], ["api_estimate_cards", "TEXT"], ["api_estimate_gap", "TEXT"],
  ["limit_reset_at", "TEXT"], ["limit_kind", "TEXT"],
  // 1 when the estimate is the provider's own pay-per-use rate on the owner's key (the likely charge), 0 for an API equivalent.
  ["api_estimate_billed", "INTEGER"],
  // Where usage recovered afterwards came from (e.g. "claude-code-transcripts"); null for what Apollo recorded live.
  ["recovered_from", "TEXT"],
] as const;

/** kv key of the price lists pay-per-use custom APIs published, oldest first. */
const HOST_PRICES_KEY = "hostPrices_v1";
/** kv key of what providers report their keys spent by day (fal's usage API). */
const EXTERNAL_SPEND_KEY = "externalSpend_v1";

/** One ledger row recovered from elsewhere, ready to insert (`Store.importUsageRows`). */
export interface ImportedUsageRow {
  id: string; source: UsageSource; model: string; provider: string; startedAt: string; endedAt: string | null;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; modelCalls: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  upstreamModels: string | null; apiEstimateUsd: number | null; apiEstimateCards: string | null; apiEstimateGap: EstimateGap | null; apiEstimateBilled: number | null; recoveredFrom: string;
}

/** A request item's ledger tokens: the provider's total over its own loop when it reported one, else the item's fields. */
function ledgerTokens(item: ModelRequestItem) {
  const loop = runUsage(item.run);
  return loop
    ? { inputTokens: loop.inputTokens, outputTokens: loop.outputTokens, cacheReadTokens: loop.cacheReadTokens, modelCalls: loop.modelCalls }
    : { inputTokens: item.inputTokens, outputTokens: item.outputTokens, cacheReadTokens: item.cacheReadTokens, modelCalls: null };
}

// A type alias (not an interface) so it is comparable with node:sqlite's row records.
type Row = {
  seq: number;
  thread_id: string | null;
  at: string;
  json: string;
};

/** `Store.replay` on any connection, so the reader worker answers exactly as the store does. */
export function readReplay(db: DatabaseSync, after: number, threadId?: ThreadId, limit = 500, omitItems = false): { events: EventEnvelope[]; nextAfter: number; done: boolean } {
  const n = Math.max(1, Math.min(limit, 5000));
  const skip = omitItems ? ` AND json_extract(json, '$.type') NOT IN (${ITEM_EVENTS})` : "";
  const rows = (
    threadId
      ? db.prepare(`SELECT seq, thread_id, at, json FROM events WHERE seq > ? AND thread_id = ?${skip} ORDER BY seq LIMIT ?`).all(after, threadId, n + 1)
      : db.prepare(`SELECT seq, thread_id, at, json FROM events WHERE seq > ?${skip} ORDER BY seq LIMIT ?`).all(after, n + 1)
  ) as Row[];
  const events = rows.slice(0, n).map(toEnvelope);
  return { events, nextAfter: events.at(-1)?.seq ?? after, done: rows.length <= n };
}

/** `Store.snapshot` on a connection of its own (the reader worker). Call it inside one read transaction. */
export function readSnapshot(db: DatabaseSync, threadId: ThreadId, window?: SnapshotWindow): ThreadSnapshot {
  const seq = (db.prepare("SELECT MAX(seq) AS s FROM events").get() as { s: number | null }).s ?? 0;
  const row = db.prepare("SELECT json FROM threads WHERE id = ?").get(threadId) as { json: string } | undefined;
  if (!row) throw new RpcError("not_found", `thread not found: ${String(threadId)}`);
  const thread = JSON.parse(row.json) as Thread;
  const f = new ThreadFold();
  for (const r of db.prepare("SELECT seq, thread_id, at, json FROM events WHERE thread_id = ? ORDER BY seq").iterate(threadId) as Iterable<Row>) f.apply(toEnvelope(r));
  const folded = f.result();
  return { thread, ...(window ? windowFold(folded, window) : folded), seq };
}

const toEnvelope = (r: Row): EventEnvelope => ({ seq: Number(r.seq), threadId: r.thread_id, at: r.at, event: JSON.parse(r.json) as ApolloEvent });
