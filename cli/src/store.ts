// Event reduction for the terminal client. The fold follows apps/web/src/client/store.ts:
// snapshots replace a thread's view, live events newer than the snapshot are re-folded on top.
import type {
  ApolloEvent,
  ApprovalRequestItem,
  EventEnvelope,
  Item,
  ItemDelta,
  QuestionRequestItem,
  Thread,
  ThreadId,
  ThreadSnapshot,
  ToolContent,
  Turn,
} from "./protocol.ts";

export interface ThreadView {
  thread: Thread;
  turns: Turn[];
  items: Item[];
  pendingApprovals: ApprovalRequestItem[];
  pendingQuestions: QuestionRequestItem[];
  loaded: boolean;
}

function upsert<T>(list: T[], value: T, same: (a: T) => boolean): T[] {
  const i = list.findIndex(same);
  if (i < 0) return [...list, value];
  const next = list.slice();
  next[i] = value;
  return next;
}

function appendContent(content: ToolContent[], c: ToolContent): ToolContent[] {
  const last = content.at(-1);
  // Streamed terminal progress: a cumulative frame replaces the previous one, a chunk extends it.
  if (c.type === "terminal" && last?.type === "terminal" && last.command === c.command) {
    const output = c.output.startsWith(last.output) ? c.output : last.output + c.output;
    return [...content.slice(0, -1), { ...c, output }];
  }
  return [...content, c];
}

export function applyDelta(item: Item, d: ItemDelta): Item {
  switch (d.type) {
    case "text":
      return item.kind === "assistant_message" || item.kind === "reasoning" || item.kind === "user_message"
        ? { ...item, text: item.text + d.text }
        : item;
    case "tool_status":
      return item.kind === "tool_call" ? { ...item, status: d.status, title: d.title ?? item.title } : item;
    case "tool_content":
      return item.kind === "tool_call" ? { ...item, content: appendContent(item.content, d.content) } : item;
  }
}

export function emptyView(thread: Thread): ThreadView {
  return { thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], loaded: false };
}

export function foldThread(v: ThreadView, e: ApolloEvent): ThreadView {
  switch (e.type) {
    case "thread/created":
    case "thread/updated":
      return { ...v, thread: e.thread };
    case "turn/started":
      return { ...v, turns: upsert(v.turns, e.turn, (t) => t.id === e.turn.id) };
    case "turn/ended":
      return {
        ...v,
        turns: upsert(v.turns, e.turn, (t) => t.id === e.turn.id),
        pendingApprovals: v.pendingApprovals.filter((a) => a.turnId !== e.turn.id),
        pendingQuestions: v.pendingQuestions.filter((q) => q.turnId !== e.turn.id),
      };
    case "item/started":
    case "item/completed":
      return { ...v, items: upsert(v.items, e.item, (i) => i.id === e.item.id) };
    case "item/delta":
      return { ...v, items: v.items.map((i) => (i.id === e.itemId ? applyDelta(i, e.delta) : i)) };
    case "approval/requested":
      return {
        ...v,
        items: upsert(v.items, e.request, (i) => i.id === e.request.id),
        pendingApprovals: upsert(v.pendingApprovals, e.request, (a) => a.requestId === e.request.requestId),
      };
    case "approval/resolved":
      return {
        ...v,
        items: v.items.map((i) => (i.kind === "approval_request" && i.requestId === e.requestId ? { ...i, decision: e.decision } : i)),
        pendingApprovals: v.pendingApprovals.filter((a) => a.requestId !== e.requestId),
      };
    case "question/requested":
      return {
        ...v,
        items: upsert(v.items, e.request, (i) => i.id === e.request.id),
        pendingQuestions: upsert(v.pendingQuestions, e.request, (q) => q.requestId === e.request.requestId),
      };
    case "question/answered":
      return {
        ...v,
        items: v.items.map((i) =>
          i.kind === "question_request" && i.requestId === e.requestId ? { ...i, answer: e.answer, ...(e.answers ? { answers: e.answers } : {}) } : i,
        ),
        pendingQuestions: v.pendingQuestions.filter((q) => q.requestId !== e.requestId),
      };
    default:
      return v;
  }
}

export function eventThreadId(e: ApolloEvent): ThreadId | null {
  switch (e.type) {
    case "thread/created":
    case "thread/updated":
      return e.thread.id;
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
    case "item/delta":
    case "approval/resolved":
    case "question/answered":
    case "thread/deleted":
    case "thread/read":
      return e.threadId;
    default:
      return null;
  }
}

/** Every thread the core lists, plus a full view for the threads this client opened. */
export class Store {
  threads: Record<ThreadId, Thread> = {};
  views: Record<ThreadId, ThreadView> = {};
  lastSeq = 0;
  private listeners = new Set<(e: ApolloEvent | null) => void>();
  private loading = new Map<ThreadId, EventEnvelope[]>();

  subscribe(l: (e: ApolloEvent | null) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(e: ApolloEvent | null): void {
    for (const l of this.listeners) l(e);
  }

  /** Folds one envelope; false for duplicates already folded. */
  apply(env: EventEnvelope): boolean {
    // Live-only events carry the log head and never move the cursor.
    if (env.event.type === "command_job/updated" || env.event.type === "update/changed") return false;
    if (env.seq <= this.lastSeq) return false;
    this.lastSeq = env.seq;
    const e = env.event;
    const id = env.threadId ?? eventThreadId(e);
    if (id) this.loading.get(id)?.push(env);
    if (e.type === "thread/created" || e.type === "thread/updated") this.threads[e.thread.id] = e.thread;
    if (e.type === "thread/deleted") {
      delete this.threads[e.threadId];
      delete this.views[e.threadId];
    } else if (id && this.views[id]) {
      this.views[id] = foldThread(this.views[id]!, e);
    }
    this.emit(e);
    return true;
  }

  setThreads(list: Thread[]): void {
    this.threads = Object.fromEntries(list.map((t) => [t.id, t]));
    for (const [id, v] of Object.entries(this.views)) if (this.threads[id]) this.views[id] = { ...v, thread: this.threads[id]! };
    this.emit(null);
  }

  /** Start buffering live events for a `thread/get` in flight. */
  beginLoad(id: ThreadId): void {
    this.loading.set(id, []);
  }

  applySnapshot(snap: ThreadSnapshot): ThreadView {
    const id = snap.thread.id;
    const buffered = this.loading.get(id) ?? [];
    this.loading.delete(id);
    let view: ThreadView = {
      thread: snap.thread,
      turns: snap.turns,
      items: snap.items,
      pendingApprovals: snap.pendingApprovals,
      pendingQuestions: snap.pendingQuestions ?? [],
      loaded: true,
    };
    for (const env of buffered) if (env.seq > snap.seq) view = foldThread(view, env.event);
    this.threads[id] = view.thread;
    this.views[id] = view;
    this.emit(null);
    return view;
  }

  /** A thread created by this client: its view starts empty and folds live events from here on. */
  openEmpty(thread: Thread): ThreadView {
    this.threads[thread.id] = thread;
    const view = this.views[thread.id] ?? { ...emptyView(thread), loaded: true };
    this.views[thread.id] = view;
    this.emit(null);
    return view;
  }

  resync(seq: number): void {
    this.lastSeq = seq;
    this.loading.clear();
  }

  childrenOf(id: ThreadId): Thread[] {
    return Object.values(this.threads)
      .filter((t) => t.parentThreadId === id && t.lineageKind === "subagent")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
