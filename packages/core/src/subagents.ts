import { randomUUID } from "node:crypto";
import type { FallbackChain, TaskChildInfo, Thread, ThinkingLevel, ThreadId, Turn, TurnId, TurnStatus } from "@apollo/protocol";
import { RpcError, type Store, truncate } from "./store.js";

export const MAX_SUBAGENT_DEPTH = 2;
export const MAX_SUBAGENT_RESULT = 16 * 1024;

/** The slice of `Agent` the coordinator drives; an `Agent` satisfies it directly. */
export interface SubagentRunner {
  /** Starts a turn on `threadId` and returns its id; the turn must end with a `turn/ended` event. */
  prompt(threadId: ThreadId, text: string): TurnId;
  abort(threadId: ThreadId): void;
  /** Includes queued follow-up turns dispatched as the current turn settles. */
  whenIdle?(threadId: ThreadId): Promise<void>;
}

export interface SpawnRequest {
  parentThreadId: ThreadId;
  /** The parent's running turn that owns this child. */
  parentTurnId: TurnId;
  task: string;
  title?: string;
  /** Defaults to the parent's model. */
  model?: string;
  /** Chosen for this task; omitted, the parent's level holds for the parent's model and another model keeps its default. */
  thinking?: ThinkingLevel;
  /** The role's own chain; when set it replaces the parent's, even when empty. */
  fallbackChain_v1?: FallbackChain;
  /** The owner's model role this task runs on, recorded on the child for cards and runtime_status. */
  role?: string;
  /** Task-tool children: role source, tool profile and request budget, recorded on the child. */
  task_v1?: TaskChildInfo;
  /** Usually the parent turn's signal; aborting it aborts the child turn. */
  signal?: AbortSignal;
  /**
   * Overrides the parent's project root for the child's tools only (task worktree isolation). The child keeps the
   * parent's connectionId and projectLabel unchanged: memory scope is `project:<projectLabel>`, so a recomputed or
   * suffixed label would start an empty memory stream and save the child's notes outside the project.
   */
  projectRoot?: string;
}

export interface SubagentResult {
  threadId: ThreadId;
  turnId: TurnId;
  status: TurnStatus;
  /** The child's last assistant message, bounded to `MAX_SUBAGENT_RESULT`. */
  text: string;
  error: string | null;
  /**
   * "budget": the child parked at its request budget with a checkpoint (`TaskChildInfo.budgetPaused`); its turn is
   * still open (status "running") and resumes with resume_subagent or a message. The result comes back at once
   * instead of waiting for a turn that only a resume can end.
   */
  paused?: "budget";
}

/** Direct children of `threadId` (the `subagents/list` view). */
export function listSubagents(store: Store, threadId: ThreadId): Thread[] {
  store.requireThread(threadId);
  return store.listThreads().filter((t) => t.parentThreadId === threadId && t.lineageKind === "subagent");
}

/**
 * Runs a task through settlement on an isolated child thread and returns its final answer.
 * The child is an ordinary thread (`thread/created` with `parentThreadId`/`depth`), so clients
 * list and inspect it, and follow its status, through the normal event stream.
 */
export class SubagentCoordinator {
  /** Running children per parent thread. */
  private active = new Map<ThreadId, Set<ThreadId>>();

  constructor(
    private store: Store,
    private runner: SubagentRunner,
  ) {}

  /** Only subagent lineage grants authority; forks and unrelated conversations are excluded. */
  descendants(parentId: ThreadId): Thread[] {
    this.store.requireThread(parentId);
    const threads = this.store.listThreads();
    const owned = new Set<ThreadId>([parentId]);
    const result: Thread[] = [];
    for (const parent of owned) {
      for (const child of threads) {
        if (child.lineageKind !== "subagent" || child.parentThreadId !== parent || owned.has(child.id)) continue;
        owned.add(child.id);
        result.push(child);
      }
    }
    return result;
  }

  /** Cancel one owned subtree, or every descendant. Abort all before waiting for settlement. */
  async cancel(parentId: ThreadId, childId?: ThreadId): Promise<ThreadId[]> {
    const owned = this.descendants(parentId);
    if (childId && !owned.some(child => child.id === childId))
      throw new RpcError("not_found", "subagent is not a descendant of this conversation");
    const targets = childId
      ? [this.store.requireThread(childId), ...this.descendants(childId)]
      : owned;
    for (const child of targets) this.runner.abort(child.id);
    await Promise.all(targets.map(child => this.runner.whenIdle?.(child.id)));
    return targets.map(child => child.id);
  }

  /** Every child with a turn in progress, across all parents. */
  activeChildren(): ThreadId[] {
    return [...this.active.values()].flatMap((s) => [...s]);
  }

  /**
   * The launch preconditions (task, depth, running parent turn, fan-out, signal), checked without creating anything.
   * Callers that prepare side effects before launching (a task worktree) check here first, so a refused launch leaves
   * nothing behind; `launch` checks again because state can change in between.
   */
  admit(req: Pick<SpawnRequest, "parentThreadId" | "parentTurnId" | "task" | "signal">): { parent: Thread; task: string; depth: number } {
    const { store } = this;
    const parent = store.requireThread(req.parentThreadId);
    const task = req.task.trim();
    if (!task) throw new RpcError("invalid_params", "subagent task is empty");
    const depth = (parent.depth ?? 0) + 1;
    if (depth > MAX_SUBAGENT_DEPTH) throw new RpcError("invalid_params", `subagent depth limit (${MAX_SUBAGENT_DEPTH}) reached`);
    const parentTurn = store.db.prepare("SELECT status FROM turns WHERE id = ? AND thread_id = ?").get(req.parentTurnId, parent.id) as
      | { status: string }
      | undefined;
    if (parentTurn?.status !== "running") throw new RpcError("invalid_params", `parent turn is not running: ${req.parentTurnId}`);
    req.signal?.throwIfAborted();
    return { parent, task, depth };
  }

  launch(req: SpawnRequest): { threadId: ThreadId; result: Promise<SubagentResult> } {
    const { store } = this;
    const { parent, task, depth } = this.admit(req);
    const siblings = this.active.get(parent.id) ?? new Set<ThreadId>();

    const at = new Date().toISOString();
    const child: Thread = {
      id: randomUUID(),
      title: req.title ?? `Subagent: ${task.split("\n", 1)[0].slice(0, 60)}`,
      // An isolated task child works in its own worktree; connection and project label (memory scope) stay the parent's.
      projectRoot: req.projectRoot ?? parent.projectRoot,
      projectLabel: parent.projectLabel,
      connectionId: parent.connectionId,
      model: req.model ?? parent.model,
      // The parent's level holds for the parent's model; another model keeps its own default.
      thinking: req.thinking ?? ((req.model ?? parent.model) === parent.model ? (parent.thinking ?? "auto") : "auto"),
      // Only the owner's explicit chain follows the inherited primary; an override does not select alternatives.
      ...(req.fallbackChain_v1 !== undefined ? { fallbackChain_v1: req.fallbackChain_v1.map(entry => ({ ...entry })) }
        : (req.model ?? parent.model) === parent.model && parent.fallbackChain_v1 !== undefined
        ? { fallbackChain_v1: parent.fallbackChain_v1.map(entry => ({ ...entry })) } : {}),
      mode: "normal",
      autonomy: parent.autonomy,
      status: "idle",
      pinned: false,
      createdAt: at,
      updatedAt: at,
      usage: null,
      parentThreadId: parent.id,
      depth,
      lineageKind: "subagent",
      ...(req.role ? { role: req.role } : {}),
      ...(req.task_v1 ? { task_v1: { ...req.task_v1 } } : {}),
      // A contained chat's agents are contained the same way (same since, approvals and scope) on its connection.
      ...(parent.contained_v1?.on ? { contained_v1: { ...parent.contained_v1 } } : {}),
      // A Chat thread's agents are Chat too, so they work in its scratch folder (chat-surface.ts).
      ...(parent.surface_v1 ? { surface_v1: parent.surface_v1 } : {}),
    };
    siblings.add(child.id);
    this.active.set(parent.id, siblings);
    try {
      store.appendEvent({ type: "thread/created", thread: child });
      const result = this.run(child.id, task, req.signal).finally(() => {
        siblings.delete(child.id);
        if (siblings.size === 0) this.active.delete(parent.id);
      });
      return { threadId: child.id, result };
    } catch (e) {
      siblings.delete(child.id);
      if (siblings.size === 0) this.active.delete(parent.id);
      throw e;
    }
  }

  async spawn(req: SpawnRequest): Promise<SubagentResult> {
    return this.launch(req).result;
  }

  /** A new turn on one of the parent's own subagents with `text`; resolves with that turn's answer (OMP's agent:// message). */
  async message(parentId: ThreadId, childId: ThreadId, text: string, signal?: AbortSignal): Promise<SubagentResult> {
    if (!this.descendants(parentId).some(child => child.id === childId)) throw new RpcError("not_found", "subagent is not a descendant of this conversation");
    if (!text.trim()) throw new RpcError("invalid_params", "message is empty");
    return this.run(childId, text.trim(), signal);
  }

  private async run(childId: ThreadId, task: string, signal: AbortSignal | undefined): Promise<SubagentResult> {
    const { store, runner } = this;
    // Resolves with the child's ended turn, or null if the child thread is deleted first.
    const end = Promise.withResolvers<Turn | null>();
    let latest: Turn | null = null;
    const deleted = Promise.withResolvers<void>();
    let wasDeleted = false;
    // A child parked at its request budget reports now: its turn stays open until a resume.
    const parked = Promise.withResolvers<void>();
    let wasParked = false;
    const off = store.onEvent(({ event: e }) => {
      // Observe follow-ups too, including synchronous ends inside `prompt`.
      if (e.type === "turn/ended" && e.turn.threadId === childId) {
        if (!latest || e.turn.index >= latest.index) latest = e.turn;
        end.resolve(e.turn);
      } else if (e.type === "thread/updated" && e.thread.id === childId && e.thread.agentPaused && e.thread.task_v1?.budgetPaused) {
        wasParked = true;
        parked.resolve();
      } else if (e.type === "thread/deleted" && e.threadId === childId) {
        wasDeleted = true;
        deleted.resolve();
        end.resolve(null);
      }
    });
    const onAbort = () => runner.abort(childId);
    try {
      let turnId: TurnId;
      try {
        turnId = runner.prompt(childId, task);
      } catch (err) {
        if (err instanceof Error && !("childThreadId" in err)) Object.assign(err, { childThreadId: childId });
        if (store.getThread(childId)) store.updateThread(childId, { status: "error" });
        throw err;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      await Promise.race([end.promise, parked.promise]);
      if (!wasDeleted && !wasParked) await Promise.race([runner.whenIdle?.(childId), deleted.promise, parked.promise]);
      if (wasParked && !wasDeleted) {
        if (!signal?.aborted) {
          const open = store.snapshot(childId).turns.at(-1);
          const id = open?.id ?? turnId;
          return { threadId: childId, turnId: id, status: open?.status ?? "running", text: this.answer(childId, id), error: null, paused: "budget" };
        }
        // Stopped while parked: the abort ends the parked turn; report that end.
        await Promise.race([end.promise, deleted.promise]);
      }
      const turn = latest as Turn | null;
      if (wasDeleted || !turn) return { threadId: childId, turnId, status: "aborted", text: "", error: "subagent thread deleted" };
      return { threadId: childId, turnId: turn.id, status: signal?.aborted ? "aborted" : turn.status, text: this.answer(childId, turn.id), error: turn.error };
    } finally {
      off();
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private answer(threadId: ThreadId, turnId: TurnId): string {
    const items = this.store.items(threadId);
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "assistant_message" && it.turnId === turnId && it.text.trim()) return truncate(it.text, MAX_SUBAGENT_RESULT);
    }
    return "";
  }
}

/** `subagents` list filters: `active` (default) is what is running, paused or waiting now; the rest is history. */
export const SUBAGENT_FILTERS = ["active", "finished", "error", "all"] as const;
export type SubagentFilter = (typeof SUBAGENT_FILTERS)[number];
export const SUBAGENT_LIST_LIMIT = 20;
export const SUBAGENT_LIST_MAX = 50;
/** Serialized page budget, well under the core's 64 KiB tool-output cut, so a page is never truncated mid-list. */
export const SUBAGENT_PAGE_BUDGET = 40 * 1024;

export interface SubagentQuery { filter: SubagentFilter; limit: number; cursor: { createdAt: string; id: string } | null }

/** Validates list input (`status`, `limit`, `cursor`); a string is the reason it is invalid. */
export function parseSubagentQuery(input: Record<string, unknown>): SubagentQuery | string {
  const filter = input.status ?? "active";
  if (!SUBAGENT_FILTERS.includes(filter as SubagentFilter)) return `status must be one of ${SUBAGENT_FILTERS.join(", ")}`;
  const limit = input.limit ?? SUBAGENT_LIST_LIMIT;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > SUBAGENT_LIST_MAX) return `limit must be an integer from 1 to ${SUBAGENT_LIST_MAX}`;
  let cursor: SubagentQuery["cursor"] = null;
  if (input.cursor !== undefined) {
    const raw = typeof input.cursor === "string" ? input.cursor : "";
    const at = raw.lastIndexOf("~");
    const createdAt = raw.slice(0, at);
    if (at <= 0 || at === raw.length - 1 || !Number.isFinite(Date.parse(createdAt))) return "cursor must be a nextCursor value returned by subagents";
    cursor = { createdAt, id: raw.slice(at + 1) };
  }
  return { filter: filter as SubagentFilter, limit: limit as number, cursor };
}

export interface SubagentRow { id: ThreadId; createdAt: string; active: boolean; lastTurnStatus: TurnStatus | null }

const newestFirst = (a: SubagentRow, b: SubagentRow) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const matches = (row: SubagentRow, filter: SubagentFilter) =>
  filter === "all" || (filter === "active" ? row.active : filter === "finished" ? !row.active : !row.active && row.lastTurnStatus === "error");

export function subagentCounts(rows: readonly SubagentRow[]) {
  return {
    total: rows.length,
    active: rows.filter((r) => r.active).length,
    finished: rows.filter((r) => !r.active).length,
    error: rows.filter((r) => !r.active && r.lastTurnStatus === "error").length,
  };
}

/**
 * One newest-first page. Keyset cursor (createdAt, id), so children created meanwhile never shift or repeat later
 * pages. `render` sizes each entry; the page stops before the byte budget (always at least one entry) and hands back
 * a cursor for the rest instead of truncating output.
 */
export interface SubagentPage<T> { entries: T[]; matched: number; nextCursor: string | null }

export function pageSubagents<T>(rows: readonly SubagentRow[], query: SubagentQuery, render: (row: SubagentRow) => T, budget = SUBAGENT_PAGE_BUDGET): SubagentPage<T> {
  const { cursor } = query;
  const matched = rows.filter((r) => matches(r, query.filter)).sort(newestFirst);
  const after = cursor ? matched.filter((r) => r.createdAt < cursor.createdAt || (r.createdAt === cursor.createdAt && r.id < cursor.id)) : matched;
  const entries: T[] = [];
  let used = 0;
  let last: SubagentRow | null = null;
  for (const row of after) {
    if (entries.length >= query.limit) break;
    const entry = render(row);
    const size = JSON.stringify(entry).length + 1;
    if (entries.length > 0 && used + size > budget) break;
    entries.push(entry);
    used += size;
    last = row;
  }
  const more = last !== null && after.indexOf(last) < after.length - 1;
  return { entries, matched: matched.length, nextCursor: more && last ? `${last.createdAt}~${last.id}` : null };
}
