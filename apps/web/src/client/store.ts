import { useSyncExternalStore } from "react";
import type {
  ApprovalRequestItem,
  CommandJobSummary_v1,
  Connection,
  EventEnvelope,
  Item,
  ItemDelta,
  ModelInfo,
  QuestionRequestItem,
  ApolloEvent,
  SnapshotHistory_v1,
  Thread,
  ThreadActivity,
  ThreadId,
  ThreadSnapshot,
  ToolContent,
  Turn,
} from "@apollo/protocol";
import type { ConnState } from "./rpc";
import type { NewChatDraft } from "../views/NewChat";

export interface ThreadView {
  thread: Thread;
  turns: Turn[];
  items: Item[];
  pendingApprovals: ApprovalRequestItem[];
  /** Questions the core still waits on. A question with `answer: null` outside this list expired or was aborted. */
  pendingQuestions: QuestionRequestItem[];
  /** Items/turns came from a `thread/get` snapshot; otherwise only live events were folded. */
  loaded: boolean;
  /** Set when snapshot load failed and the transcript is still empty. Cleared on the next attempt. */
  loadError?: string;
  /**
   * Which part of the chat `turns`/`items` hold, from a windowed `thread/get` (`turnLimit_v1`). Absent: all of it (a
   * whole snapshot, or a core without pages). Held turns are always a contiguous run up to the newest one.
   */
  history?: SnapshotHistory_v1;
  /** An older page (`thread/get { beforeTurnIndex_v1 }`) is on its way. */
  loadingOlder?: boolean;
  /** Why the last older page did not load; cleared by the next attempt. */
  olderError?: string;
  /**
   * This client asked the core to re-send the thread (a rewind, its undo, /clear): its `thread/deleted` arrived and its
   * `thread/created` is on the way, so the view stays where it is instead of closing.
   */
  resetting?: boolean;
  /** How many held resets reloaded this view, so a load already on its way when one landed is started again. */
  resetCount?: number;
}

/** Older turns exist on the core that this view does not hold yet. */
export function hasOlder(v: Pick<ThreadView, "history"> | null | undefined): boolean {
  return !!v?.history && !v.history.complete;
}

/**
 * The event is about a turn, item or request in an older page this view does not hold. Folding it would add it at the
 * end, out of order; the page brings it in its place when it loads. Turns are a contiguous run up to the newest, so a
 * turn below the oldest held one, or an item of no held turn, is older history.
 */
function touchesUnloaded(v: ThreadView, e: ApolloEvent): boolean {
  if (!hasOlder(v) || !v.turns.length) return false;
  const heldTurn = (id: string) => v.turns.some((t) => t.id === id);
  const heldItem = (id: string) => v.items.some((i) => i.id === id);
  switch (e.type) {
    case "turn/started":
    case "turn/ended":
      return !heldTurn(e.turn.id) && e.turn.index < Math.min(...v.turns.map((t) => t.index));
    case "item/started":
    case "item/completed":
      return !heldItem(e.item.id) && !heldTurn(e.item.turnId);
    case "approval/requested":
    case "question/requested":
      return !heldItem(e.request.id) && !heldTurn(e.request.turnId);
    case "item/delta":
      return !heldItem(e.itemId);
    case "approval/resolved":
      return !v.items.some((i) => i.kind === "approval_request" && i.requestId === e.requestId);
    case "question/answered":
      return !v.items.some((i) => i.kind === "question_request" && i.requestId === e.requestId);
    default:
      return false;
  }
}

/** Events that would add a turn, item or request; the rest only change what is already held. */
const ADDS = new Set<ApolloEvent["type"]>(["turn/started", "turn/ended", "item/started", "item/completed", "approval/requested", "question/requested"]);

export interface ThreadListRead { epoch: number; threads: Record<ThreadId, ThreadView> }

export interface State {
  activity: Record<ThreadId, ThreadActivity>;
  threads: Record<ThreadId, ThreadView>;
  /** Highest folded event seq; the cursor for `subscribe { after }`. */
  lastSeq: number;
  connState: ConnState;
  models: ModelInfo[];
  /** models/list has answered since the last `clear`, so an empty `models` means no provider offers one. */
  modelsLoaded: boolean;
  defaultModel: string | null;
  connections: Connection[];
  /** The unsent new chat: window memory only, kept across remounts until it is sent; `clear` drops it. */
  newChat: NewChatDraft | null;
  /** Bumped whenever that draft is discarded (sent, or `clear`), so callbacks still running for it can tell. */
  newChatGen: number;
  /** Seq of each chat's latest `artifact/published`, so its Artifacts list knows to read `artifact/list` again. */
  artifacts: Record<ThreadId, number>;
  /** Unfinished background command jobs by id, from `command_jobs/list` and the live `command_job/updated` event. */
  commandJobs: Record<string, CommandJobSummary_v1>;
}

const INITIAL: State = { activity: {}, threads: {}, lastSeq: 0, connState: "connecting", models: [], modelsLoaded: false, defaultModel: null, connections: [], newChat: null, newChatGen: 0, artifacts: {}, commandJobs: {} };

const COMMAND_JOB_ACTIVE: ReadonlySet<string> = new Set(["starting", "running", "cancelling"]);
export const activeCommandJob = (job: Pick<CommandJobSummary_v1, "status">): boolean => COMMAND_JOB_ACTIVE.has(job.status);

/** A command-job list read in flight: what the store held when it began, so newer live updates win over it. */
export interface CommandJobsRead { epoch: number; jobs: Record<string, CommandJobSummary_v1> }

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

function applyDelta(item: Item, d: ItemDelta): Item {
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

function emptyView(thread: Thread): ThreadView {
  return { thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], loaded: false };
}

function foldThread(v: ThreadView, e: ApolloEvent): ThreadView {
  if (ADDS.has(e.type) && touchesUnloaded(v, e)) return v;
  switch (e.type) {
    case "thread/created":
    case "thread/updated":
      return { ...v, thread: e.thread };
    case "turn/started":
      return { ...v, turns: upsert(v.turns, e.turn, (t) => t.id === e.turn.id) };
    case "turn/checkpoint":
      return {
        ...v,
        turns: v.turns.map((t) => (t.id === e.turnId ? { ...t, checkpoint: e.checkpoint } : t)),
      };
    case "turn/ended": {
      const prev = v.turns.find((t) => t.id === e.turn.id);
      const merged = e.turn.checkpoint !== undefined || !prev?.checkpoint ? e.turn : { ...e.turn, checkpoint: prev.checkpoint };
      return {
        ...v,
        turns: upsert(v.turns, merged, (t) => t.id === merged.id),
        pendingApprovals: v.pendingApprovals.filter((a) => a.turnId !== e.turn.id),
        pendingQuestions: v.pendingQuestions.filter((q) => q.turnId !== e.turn.id),
      };
    }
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
        items: v.items.map((i) =>
          i.kind === "approval_request" && i.requestId === e.requestId ? { ...i, decision: e.decision } : i,
        ),
        pendingApprovals: v.pendingApprovals.filter((a) => a.requestId !== e.requestId),
      };
    case "question/requested":
      return {
        ...v,
        items: upsert(v.items, e.request, (i) => i.id === e.request.id),
        pendingQuestions: upsert(v.pendingQuestions, e.request, (q) => q.requestId === e.request.requestId),
      };
    case "question/answered":
      // Exact requestId: an answer (or null for expiry/abort) never lands on another question.
      return {
        ...v,
        items: v.items.map((i) =>
          i.kind === "question_request" && i.requestId === e.requestId
            ? { ...i, answer: e.answer, ...(e.answers ? { answers: e.answers } : {}) }
            : i,
        ),
        pendingQuestions: v.pendingQuestions.filter((q) => q.requestId !== e.requestId),
      };
    default:
      return v;
  }
}

function eventThreadId(e: ApolloEvent): ThreadId | null {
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
    case "turn/checkpoint":
    case "thread/deleted":
    case "thread/read":
    case "artifact/published":
      return e.threadId;
    case "background/updated":
    case "connections/changed":
    case "update/changed":
      return null;
    default:
      // An event a newer core adds, not tied to a thread here.
      return null;
  }
}

/** Pure fold of one event into the thread map. */
export function fold(threads: Record<ThreadId, ThreadView>, e: ApolloEvent): Record<ThreadId, ThreadView> {
  if (e.type === "thread/deleted") {
    const { [e.threadId]: _gone, ...rest } = threads;
    return rest;
  }
  const id = eventThreadId(e);
  if (!id) return threads;
  const v = threads[id] ?? (e.type === "thread/created" || e.type === "thread/updated" ? emptyView(e.thread) : null);
  if (!v) return threads;
  return { ...threads, [id]: foldThread(v, e) };
}

export class Store {
  private state: State = INITIAL;
  private listeners = new Set<() => void>();
  /** Threads with a `thread/get` in flight, and the live events seen meanwhile. */
  private loading = new Map<ThreadId, { generation: number; events: EventEnvelope[] }>();
  private loadGeneration = 0;
  /** Threads with an older page in flight: its cursor, and the live events meanwhile that touched turns it may bring. */
  private older = new Map<ThreadId, { token: number; before: number; events: EventEnvelope[] }>();
  /** Oldest turn each paged view held when a resync dropped it, so its reload reaches back as far (`fromTurnIndex_v1`). */
  private reach = new Map<ThreadId, number>();
  private threadEpoch = 0;
  /** Bumped when the job list is dropped (resync, clear), so a list read from before cannot land. */
  private commandEpoch = 0;
  /** Jobs seen ending, so a late list reply or stale cancel answer cannot bring their row back. */
  private endedJobs = new Set<string>();
  /** Threads this client asked the core to re-send, until when (ms) a `thread/deleted` for them is held as a reset. */
  private resets = new Map<ThreadId, number>();

  /**
   * Before a call that re-sends a thread (`thread/rewind`, `thread/rewind/undo`, `thread/reset`): its `thread/deleted`
   * then keeps the view open (marked `resetting`) and its `thread/created` reloads it in place, as one redraw. Returns
   * `done`, called when the call settles; the hold lasts a few seconds more for events still on their way.
   */
  expectReset(id: ThreadId): () => void {
    this.resets.set(id, Date.now() + 60_000);
    return () => {
      const until = Date.now() + 5_000;
      if ((this.resets.get(id) ?? 0) > until) this.resets.set(id, until);
    };
  }

  /** A held reset: the deleted view kept, or the re-created thread loaded afresh in its place. Null when not one. */
  private heldReset(e: ApolloEvent): Record<ThreadId, ThreadView> | null {
    const threads = this.state.threads;
    if (e.type === "thread/deleted") {
      const v = threads[e.threadId];
      const until = this.resets.get(e.threadId);
      if (!v || until === undefined) return null;
      if (until < Date.now()) { this.resets.delete(e.threadId); return null; }
      return { ...threads, [e.threadId]: { ...v, resetting: true } };
    }
    if (e.type === "thread/created" && threads[e.thread.id]?.resetting) {
      this.resets.delete(e.thread.id);
      this.loading.delete(e.thread.id);
      this.older.delete(e.thread.id);
      return { ...threads, [e.thread.id]: { ...emptyView(e.thread), resetCount: (threads[e.thread.id]!.resetCount ?? 0) + 1 } };
    }
    return null;
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getState = (): State => this.state;

  get snapshotEpoch(): number { return this.threadEpoch; }

  private set(next: State): void {
    this.state = next;
    for (const l of this.listeners) l();
  }

  /** Folds one envelope; returns false for duplicates already folded. */
  apply(env: EventEnvelope): boolean {
    // Live-only (never stored, seq is the log head): it updates the job list and never moves the cursor.
    if (env.event.type === "command_job/updated") {
      this.applyCommandJob(env.event.job);
      return false;
    }
    if (env.seq <= this.state.lastSeq) return false;
    const id = env.threadId ?? eventThreadId(env.event);
    if (id) {
      this.loading.get(id)?.events.push(env);
      const older = this.older.get(id);
      const view = this.state.threads[id];
      if (older && view && touchesUnloaded(view, env.event)) older.events.push(env);
    }
    const e = env.event;
    const held = this.heldReset(e);
    if (held) {
      this.set({ ...this.state, threads: held, lastSeq: env.seq });
      return true;
    }
    let newChat = this.state.newChat;
    // The thread an earlier send of the new-chat draft created is gone: the draft stays, and its next send creates another.
    if (e.type === "thread/deleted" && newChat?.created?.id === e.threadId) newChat = { ...newChat, created: null };
    let activity = this.state.activity;
    if (id && (e.type === "thread/read" || (e.type === "turn/ended" && (e.turn.status === "completed" || e.turn.status === "error")))) {
      const current = activity[id] ?? { threadId: id, readSeq: 0, replySeq: 0, status: null };
      const next = e.type === "thread/read"
        ? (e.throughSeq > current.readSeq ? { ...current, readSeq: e.throughSeq } : current)
        : env.seq > current.replySeq ? { ...current, replySeq: env.seq, status: e.turn.status as "completed" | "error" } : current;
      if (next !== current) activity = { ...activity, [id]: next };
    }
    if (e.type === "thread/deleted" && e.threadId in activity) {
      const { [e.threadId]: _gone, ...rest } = activity;
      activity = rest;
    }
    const artifacts = e.type === "artifact/published" ? { ...this.state.artifacts, [e.threadId]: env.seq } : this.state.artifacts;
    this.set({ ...this.state, activity, artifacts, threads: fold(this.state.threads, e), lastSeq: env.seq, newChat });
    return true;
  }

  patch(p: Partial<Omit<State, "threads" | "lastSeq">>): void {
    this.set({ ...this.state, ...p });
  }

  /** A job's newest summary: ended jobs leave the list for good; an older summary never replaces a newer one. */
  applyCommandJob(job: CommandJobSummary_v1): void {
    const current = this.state.commandJobs[job.id];
    if (current && current.updatedAt > job.updatedAt) return;
    if (!activeCommandJob(job)) {
      this.endedJobs.add(job.id);
      if (this.endedJobs.size > 500) this.endedJobs.delete(this.endedJobs.values().next().value!);
      if (!current) return;
      const { [job.id]: _gone, ...rest } = this.state.commandJobs;
      this.set({ ...this.state, commandJobs: rest });
      return;
    }
    if (this.endedJobs.has(job.id)) return;
    this.set({ ...this.state, commandJobs: { ...this.state.commandJobs, [job.id]: job } });
  }

  commandJobsRead(): CommandJobsRead { return { epoch: this.commandEpoch, jobs: this.state.commandJobs }; }

  /**
   * `command_jobs/list` has no cursor. Its jobs replace the held ones, except that anything a live event changed since
   * the read began wins, and a job that ended meanwhile stays gone. Held jobs the list omits ended while we were away.
   */
  setCommandJobs(read: CommandJobsRead, jobs: CommandJobSummary_v1[]): void {
    if (read.epoch !== this.commandEpoch) return;
    const held = this.state.commandJobs;
    const next: Record<string, CommandJobSummary_v1> = {};
    for (const job of jobs) {
      if (!activeCommandJob(job) || this.endedJobs.has(job.id)) continue;
      const current = held[job.id];
      next[job.id] = current && current !== read.jobs[job.id] ? current : job;
    }
    for (const [id, job] of Object.entries(held)) if (!next[id] && job !== read.jobs[id]) next[id] = job;
    this.set({ ...this.state, commandJobs: next });
  }

  /** A hydration reply can cross live receipts/completions. Neither cursor may move backward. */
  setActivity(list: ThreadActivity[]): void {
    const activity = { ...this.state.activity };
    for (const next of list) {
      const current = activity[next.threadId];
      activity[next.threadId] = current ? {
        ...(current.replySeq > next.replySeq ? current : next),
        readSeq: Math.max(current.readSeq, next.readSeq),
      } : next;
    }
    this.set({ ...this.state, activity });
  }

  threadListRead(): ThreadListRead { return { epoch: this.threadEpoch, threads: this.state.threads }; }

  /** A list has no cursor. Keep thread updates/creations/deletions received since its request began. */
  setThreads(list: Thread[], read?: ThreadListRead): void {
    if (read && read.epoch !== this.threadEpoch) return;
    const threads: Record<ThreadId, ThreadView> = {};
    for (const t of list) {
      const v = this.state.threads[t.id];
      const before = read?.threads[t.id];
      if (read && before && !v) continue; // deleted while the list was in flight
      threads[t.id] = v ? { ...v, thread: read && v.thread !== before?.thread ? v.thread : t } : emptyView(t);
    }
    if (read) for (const [id, view] of Object.entries(this.state.threads)) {
      if (!threads[id] && view !== read.threads[id]) threads[id] = view;
    }
    this.set({ ...this.state, threads });
  }

  /** Drop all folded thread state and continue from `seq` (first connect, or the core lost our cursor). */
  resync(seq: number): void {
    this.threadEpoch++;
    this.loading.clear();
    this.older.clear();
    for (const [id, v] of Object.entries(this.state.threads)) {
      if (v.history && v.turns.length) this.reach.set(id, Math.min(...v.turns.map((t) => t.index)));
    }
    this.commandEpoch++;
    this.set({ ...this.state, activity: {}, threads: {}, lastSeq: seq, commandJobs: {} });
  }

  /** Forget everything (switching to another core or owner), the unsent new chat included. */
  clear(): void {
    this.threadEpoch++;
    this.loading.clear();
    this.older.clear();
    this.reach.clear();
    this.commandEpoch++;
    this.endedJobs.clear();
    this.set({ ...INITIAL, newChatGen: this.state.newChatGen + 1 });
  }

  isLoading(id: ThreadId): boolean {
    return this.loading.has(id);
  }

  beginLoad(id: ThreadId): number {
    const generation = ++this.loadGeneration;
    this.loading.set(id, { generation, events: [] });
    return generation;
  }

  failLoad(id: ThreadId, reason = "Could not load this conversation.", generation?: number): void {
    if (generation !== undefined && this.loading.get(id)?.generation !== generation) return;
    this.loading.delete(id);
    const view = this.state.threads[id];
    if (!view || view.loaded) return;
    this.set({ ...this.state, threads: { ...this.state.threads, [id]: { ...view, loadError: reason } } });
  }

  /** Drop a failed snapshot error so the next thread/get can show the spinner again. */
  clearLoadError(id: ThreadId): void {
    const view = this.state.threads[id];
    if (!view?.loadError) return;
    this.set({ ...this.state, threads: { ...this.state.threads, [id]: { ...view, loadError: undefined } } });
  }

  /** Replace a thread with its snapshot, then re-fold the live events newer than the snapshot. */
  applySnapshot(snap: ThreadSnapshot, generation?: number): void {
    const id = snap.thread.id;
    if (generation !== undefined && this.loading.get(id)?.generation !== generation) return;
    const buffered = this.loading.get(id)?.events ?? [];
    this.loading.delete(id);
    let threads: Record<ThreadId, ThreadView> = {
      ...this.state.threads,
      [id]: {
        thread: snap.thread,
        turns: snap.turns,
        items: snap.items,
        pendingApprovals: snap.pendingApprovals,
        // Absent from cores older than questions.
        pendingQuestions: snap.pendingQuestions ?? [],
        loaded: true,
        ...(snap.history_v1 ? { history: snap.history_v1 } : {}),
      },
    };
    // Whatever older page was on its way was for the view this snapshot replaces.
    this.older.delete(id);
    this.reach.delete(id);
    for (const env of buffered) if (env.seq > snap.seq) threads = fold(threads, env.event);
    this.set({ ...this.state, threads });
  }

  /** The oldest turn a reload of this paged chat should reach back to, after a resync dropped what it held. */
  reachBack(id: ThreadId): number | undefined {
    return this.reach.get(id);
  }

  /** Starts the page before the oldest held turn, unless one is on its way or nothing older exists. */
  beginOlder(id: ThreadId): { token: number; before: number } | null {
    const view = this.state.threads[id];
    const before = view?.history?.beforeTurnIndex;
    if (!view?.loaded || !hasOlder(view) || view.loadingOlder || this.older.has(id) || before == null) return null;
    const token = ++this.loadGeneration;
    this.older.set(id, { token, before, events: [] });
    this.set({ ...this.state, threads: { ...this.state.threads, [id]: { ...view, loadingOlder: true, olderError: undefined } } });
    return { token, before };
  }

  failOlder(id: ThreadId, reason: string, token: number): void {
    if (this.older.get(id)?.token !== token) return;
    this.older.delete(id);
    const view = this.state.threads[id];
    if (!view) return;
    this.set({ ...this.state, threads: { ...this.state.threads, [id]: { ...view, loadingOlder: false, olderError: reason } } });
  }

  /**
   * Puts an older page in front of what the view holds. An item already held keeps its held copy (every live event is
   * folded into it) at the page's position; live events that arrived for the page's turns while it was on its way are
   * folded once it is in place. A reply for a replaced view or another cursor changes nothing; one that is not the
   * page asked for, or does not move the cursor back, is reported as a failure rather than shown as the whole chat.
   */
  applyOlder(page: ThreadSnapshot, token: number): boolean {
    const id = page.thread?.id;
    const flight = id ? this.older.get(id) : undefined;
    if (!id || !flight || flight.token !== token) return false;
    const view = this.state.threads[id];
    const paged = page.history_v1;
    const progressed = !!paged && (paged.complete || (paged.beforeTurnIndex !== null && paged.beforeTurnIndex < flight.before));
    if (!view || !paged || !progressed || page.turns.some((t) => t.index >= flight.before)) {
      this.failOlder(id, "Apollo sent an unexpected page of this chat.", token);
      return false;
    }
    this.older.delete(id);
    const held = new Map(view.items.map((i) => [i.id, i]));
    const moved = new Set<string>();
    const older = page.items.map((i) => {
      const live = held.get(i.id);
      if (!live) return i;
      moved.add(i.id);
      return live;
    });
    const heldTurns = new Set(view.turns.map((t) => t.id));
    let threads: Record<ThreadId, ThreadView> = {
      ...this.state.threads,
      [id]: {
        ...view,
        turns: [...page.turns.filter((t) => !heldTurns.has(t.id)), ...view.turns].sort((a, b) => a.index - b.index),
        items: [...older, ...(moved.size ? view.items.filter((i) => !moved.has(i.id)) : view.items)],
        history: paged.complete
          ? { complete: true, beforeTurnIndex: null, olderTurns: 0, latestPlanId: view.history?.latestPlanId ?? paged.latestPlanId }
          : { ...paged, latestPlanId: view.history?.latestPlanId ?? paged.latestPlanId },
        loadingOlder: false,
        olderError: undefined,
      },
    };
    for (const env of flight.events) if (env.seq > page.seq) threads = fold(threads, env.event);
    this.set({ ...this.state, threads });
    return true;
  }
}

export function useStore<T>(store: Store, select: (s: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}
