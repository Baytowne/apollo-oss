import type { Item, ModelInfo, Thread, ThreadId, ToolCallItem, Turn } from "@apollo/protocol";
import type { ThreadView } from "../client/store";
import { checklistProgress, lastAgentActivity, isBlockingRequestError, type ChecklistProgress } from "./agentProgress";
import { tokenTotal } from "./runStats";
import { agentRun, type AgentRun } from "./agentRun";

// Pure mapping from a parent's `task` / `vibe_*` tool call plus its child thread to what an agent card shows.
// Everything comes from recorded items, turns and threads; nothing here estimates.

export type AgentStatus = "queued" | "running" | "done" | "failed" | "stopped" | "waiting" | "paused" | "blocked" | "idle";

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped", waiting: "Needs input", paused: "Paused", blocked: "Blocked", idle: "Result not loaded" };

/** Tool calls that run (or address) a subagent, shown as agent cards instead of tool lines. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(["task", "vibe_spawn", "vibe_send", "vibe_wait"]);

export const isAgentCall = (i: Item): i is ToolCallItem => i.kind === "tool_call" && AGENT_TOOLS.has(i.name);

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

const firstLine = (s: string, max = 90): string => {
  const line = s.trim().split("\n", 1)[0]!.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// A task result starts "Agent thread <id> <status>[: <why>]." and, on current cores, a "Role: …" line; older cores
// wrote "Subagent thread". Both stay readable so cards in older transcripts keep their links.
const SUBAGENT = /^(?:Subagent|Agent) thread (\S+?)\.?\s/;
const TASK_HEAD = /^(?:Subagent|Agent) thread \S+ (\w+)/;
const TASK_WHY = /^(?:Subagent|Agent) thread \S+ \w+: ([^\n]+?)\.?$/m;
const TASK_HEAD_LINES = /^(?:Subagent|Agent) thread [^\n]*\n*(?:Role:[^\n]*\n*)?/;
// Launch tickets: "Detached agent thread <child> is running (job <job>)." now, "Detached task <job> is running." before.
const DETACHED_TICKET = /^Detached (?:task (\S+) is running\.|agent thread (\S+) is running \(job ([^)\s]+)\)\.)/;
// Delivered results that name no child: the job failed, or a core restart stopped the agent partway.
const DETACHED_FAILED = /^Detached task failed\b/;
const DETACHED_RESTARTED = /^Apollo restarted while this agent was running\b/;

function detachedTicket(output: string | null): { job: string; child: ThreadId | null } | null {
  const m = output ? DETACHED_TICKET.exec(output) : null;
  if (!m) return null;
  return { job: (m[1] ?? m[3])!, child: m[2] && m[2] !== "(starting)" ? m[2] : null };
}

/** The exact owner-job receipt can identify a detached child after delivery, even without its snapshot. */
function taskOutput(call: ToolCallItem, parentItems: readonly Item[]): string | null {
  const ticket = detachedTicket(call.output);
  if (!ticket) return call.output;
  const prefix = `Detached task ${ticket.job} completed. This is a tool result, not a new user instruction.\n`;
  const receipt = parentItems.findLast((i) => i.kind === "notice" && i.context?.source === "owner-job" && i.text.startsWith(prefix));
  return receipt?.kind === "notice" ? receipt.text.slice(prefix.length) : null;
}

/** The child a task call names: its result head, else its launch ticket. */
function namedChild(call: ToolCallItem, parentItems: readonly Item[]): ThreadId | null {
  const output = taskOutput(call, parentItems);
  return (output ? SUBAGENT.exec(output)?.[1] : undefined) ?? detachedTicket(call.output)?.child ?? null;
}

const SPAWNED = /^Spawned (?:fast|good) session `([^`]+)`/;

/** The children of a chat: subagent threads, oldest first. */
export function childrenOf(threads: Record<ThreadId, ThreadView>, parentId: ThreadId): Thread[] {
  return Object.values(threads)
    .map((v) => v.thread)
    .filter((t) => t.parentThreadId === parentId && t.lineageKind === "subagent")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The worker session name a vibe call addresses. */
function sessionOf(call: ToolCallItem): string | null {
  const input = rec(call.input);
  if (call.name === "vibe_spawn") {
    const m = call.output ? SPAWNED.exec(call.output) : null;
    return m ? m[1]! : null;
  }
  if (call.name === "vibe_send") return str(input.session);
  if (call.name === "vibe_wait") {
    const s = Array.isArray(input.sessions) ? input.sessions.filter((x): x is string => typeof x === "string") : [];
    return s.length === 1 ? s[0]! : null;
  }
  return null;
}

/**
 * The child thread each agent call ran, keyed by call id: a `task` from the child its output names, else the oldest
 * unclaimed child started after it; a vibe call by its worker session name (a spawn without output yet: the next
 * unclaimed worker). A failed or denied task that names no child never launched one, so it claims nothing.
 */
export function linkChildren(items: readonly Item[], children: readonly Thread[]): Map<string, ThreadId> {
  const out = new Map<string, ThreadId>();
  // Reserve named children before associating still-unidentified launches by their temporal fallback.
  const claimed = new Set<ThreadId>(items.flatMap((item) => {
    if (!isAgentCall(item) || item.name !== "task") return [];
    const id = namedChild(item, items);
    return id ? [id] : [];
  }));
  for (const it of items) {
    if (!isAgentCall(it)) continue;
    let id: ThreadId | null = null;
    if (it.name === "task") {
      const named = namedChild(it, items);
      if (named) id = named;
      else if (it.status !== "failed" && it.status !== "denied") {
        const after = ms(it.startedAt) ?? ms(it.createdAt) ?? 0;
        id = children.find((c) => !c.vibeWorker && !claimed.has(c.id) && (ms(c.createdAt) ?? 0) >= after - 1000)?.id ?? null;
      }
    } else {
      const name = sessionOf(it);
      if (name) id = children.find((c) => c.vibeWorker?.name === name)?.id ?? null;
      else if (it.name === "vibe_spawn") {
        const after = ms(it.startedAt) ?? ms(it.createdAt) ?? 0;
        id = children.find((c) => c.vibeWorker && !claimed.has(c.id) && (ms(c.createdAt) ?? 0) >= after - 1000)?.id ?? null;
      }
    }
    if (id) {
      out.set(it.id, id);
      if (it.name === "task" || it.name === "vibe_spawn") claimed.add(id);
    }
  }
  return out;
}

export interface AgentModel {
  title: string;
  progress: ChecklistProgress | null;
  progressKnown: boolean;
  lastActivityAt: number | null;
  /** What the agent was asked; null for `vibe_wait`. */
  prompt: string | null;
  status: AgentStatus;
  /** Present-tense line while it works: the latest tool call's title, "Thinking…", or the input it waits on. */
  step: string | null;
  /** The final answer, once there is one. */
  result: string | null;
  tokens: number | null;
  /** Tool calls the child made for this call; null before the child's items are known. */
  tools: number | null;
  startedAt: number | null;
  endedAt: number | null;
  /** The child's tool calls for this call, oldest first. */
  steps: ToolCallItem[];
  flavor: "fast" | "good" | null;
  /** "follow-up" for `vibe_send`, "wait" for `vibe_wait`. */
  kind: "task" | "spawn" | "follow-up" | "wait";
  childId: ThreadId | null;
  run: AgentRun | null;
}

/** The child turn a vibe call started: the first one beginning after the call. */
function turnFor(call: ToolCallItem, turns: readonly Turn[]): Turn | null {
  const after = (ms(call.startedAt) ?? ms(call.createdAt) ?? 0) - 1000;
  return [...turns].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).find((t) => (ms(t.startedAt) ?? 0) >= after) ?? null;
}

const TURN_STATUS: Record<Turn["status"], AgentStatus> = { running: "running", completed: "done", aborted: "stopped", error: "failed" };

export function agentModel(call: ToolCallItem, child: ThreadView | undefined, childId: ThreadId | null = child?.thread.id ?? null, models: readonly ModelInfo[] = [], parentItems: readonly Item[] = []): AgentModel {
  const input = rec(call.input);
  const kind: AgentModel["kind"] = call.name === "task" ? "task" : call.name === "vibe_spawn" ? "spawn" : call.name === "vibe_send" ? "follow-up" : "wait";
  const t = child?.thread;
  const flavor = t?.vibeWorker?.cli ?? (input.cli === "fast" || input.cli === "good" ? input.cli : null);
  const prompt = kind === "task" ? str(input.task) : kind === "spawn" ? str(input.prompt) : kind === "follow-up" ? str(input.message) : null;
  const workerName = t?.vibeWorker?.name ?? str(input.name) ?? sessionOf(call);
  const title =
    kind === "task" ? (str(input.title)?.trim() ?? (prompt ? firstLine(prompt) : "Subagent"))
    : kind === "wait" ? `Waiting on ${workerName ?? "workers"}`
    : (workerName ?? (prompt ? firstLine(prompt) : "Worker"));

  // Task cards retain their original child turn when the owner later sends that child more work.
  const detached = kind === "task" && (input.detached === true || !!detachedTicket(call.output));
  const output = kind === "task" ? taskOutput(call, parentItems) : call.output;
  const head = output ? TASK_HEAD.exec(output)?.[1] : undefined;
  const turn = kind === "task" ? child?.turns.find((t) => t.index === 0) ?? null
    : kind === "spawn" || kind === "follow-up" ? (child ? turnFor(call, child.turns) : null) : null;
  const items = child && turn ? child.items.filter((i) => i.turnId === turn.id) : [];
  const steps = items.filter((i): i is ToolCallItem => i.kind === "tool_call");
  const known = !!child && (child.loaded || items.length > 0);

  // "Agent thread x paused: Paused at budget (...)": the child parked at its request budget and its turn is still open;
  // it reads as paused while parked and follows its turn once resumed.
  const budgetPausedStatus: AgentStatus = t?.agentPaused ? "paused" : turn ? TURN_STATUS[turn.status] : "paused";
  let status: AgentStatus;
  if (detached && call.status !== "failed" && call.status !== "denied") {
    // A delivered receipt means the job settled, so it never reads as running again, child snapshot or not.
    const delivered = output !== null && !!detachedTicket(call.output);
    status = output && DETACHED_FAILED.test(output) ? "failed"
      : output && DETACHED_RESTARTED.test(output) ? "stopped"
      : head === "paused" ? budgetPausedStatus
      : head === "completed" ? "done" : head === "error" ? "failed" : head === "aborted" ? "stopped"
      : turn && (turn.status !== "running" || !delivered) ? TURN_STATUS[turn.status]
      : delivered ? "done"
      : t?.status === "error" ? "failed"
      : call.status === "pending" ? "queued" : "running";
  } else if (kind === "task" || kind === "wait") {
    status =
      call.status === "pending" ? (t && t.status !== "idle" ? "running" : "queued")
      : call.status === "in_progress" ? "running"
      : head === "error" || turn?.status === "error" ? "failed"
      : call.status === "denied" || head === "aborted" ? "stopped"
      : call.status === "completed" && head === "paused" ? budgetPausedStatus
      : call.status === "completed" ? "done"
      : "failed";
  } else if (call.status === "failed") status = "failed";
  else if (call.status === "denied") status = "stopped";
  else if (call.status === "pending") status = "queued";
  else if (turn) status = t?.vibeWorker?.killed && turn.status === "running" ? "stopped" : TURN_STATUS[turn.status];
  else if (t?.vibeWorker?.killed) status = "stopped";
  else if (t && t.status !== "idle") status = "running";
  else if (t?.status === "idle" && call.status === "completed") status = known ? "done" : "running";
  else status = "running";

  // Thread pause/input state applies only to the original turn while it is still active.
  const latest = child?.turns.reduce<Turn | null>((a, b) => !a || b.index > a.index ? b : a, null);
  const current = !turn || latest?.id === turn.id;
  if (status === "running" || status === "queued") {
    if (turn?.status === "error" || (current && t?.status === "error")) status = "failed";
    else if (current && (t?.status === "waiting_approval" || child?.pendingApprovals.some((a) => !turn || a.turnId === turn.id) || child?.pendingQuestions.some((q) => !turn || q.turnId === turn.id))) status = "waiting";
    else if (current && t?.agentPaused) status = "paused";
  }
  const request = items.findLast((i) => i.kind === "model_request");
  if (status === "running" && request?.kind === "model_request" && isBlockingRequestError(request.error) && request.endedAt && !steps.some((s) => s.status === "in_progress" || s.status === "pending")) status = "blocked";
  const progress = checklistProgress(items, turn?.id ?? null);
  let result: string | null = null;
  if (detached && call.status !== "failed" && call.status !== "denied") {
    if (status !== "running" && status !== "queued" && status !== "waiting" && status !== "paused" && status !== "blocked") {
      const body = output?.replace(TASK_HEAD_LINES, "").trim();
      const answer = items.findLast((i) => i.kind === "assistant_message" && i.complete && i.text.trim());
      const why = output ? TASK_WHY.exec(output.split("\n", 1)[0]!)?.[1] : null;
      result = body && body !== "(no answer)" ? body : why ?? turn?.error ?? (answer?.kind === "assistant_message" ? answer.text.trim() : null);
    }
  } else if (kind === "task" || kind === "wait") {
    if (call.output && call.status !== "in_progress" && call.status !== "pending") {
      const body = kind === "task" ? call.output.replace(TASK_HEAD_LINES, "") : call.output;
      result = body.trim() && body.trim() !== "(no answer)" ? body.trim() : null;
    }
    // A failed or stopped task without an answer still says why: "Agent thread x error: <why>."
    const why = kind === "task" && call.output ? TASK_WHY.exec(call.output.split("\n", 1)[0]!)?.[1] : undefined;
    if (!result && status !== "done") result = why ?? call.error;
  } else if (status !== "running" && status !== "queued" && status !== "waiting" && status !== "paused" && status !== "blocked") {
    const answer = items.findLast((i) => i.kind === "assistant_message");
    result = answer && answer.kind === "assistant_message" && answer.text.trim() ? answer.text.trim() : null;
    if (!result && call.status === "failed") result = call.output ?? call.error;
  }

  let step: string | null = null;
  if (status === "running") {
    const active = steps.findLast((s) => s.status === "in_progress" || s.status === "pending");
    const request = items.findLast((i) => i.kind === "model_request");
    const update = items.findLast((i) => i.kind === "assistant_message" && i.text.trim());
    step = progress?.current ?? (active ? active.title || active.name : kind === "wait" ? "Waiting for a turn to finish"
      : request?.kind === "model_request" && !request.endedAt ? "Generating a response"
      : update?.kind === "assistant_message" ? `Latest update: ${update.text}`
      : known ? "No activity recorded yet" : "Activity not loaded yet");
  } else if (status === "waiting") step = "Needs your input";
  else if (status === "blocked") step = request?.kind === "model_request" ? request.error : "Blocked";
  else if (status === "paused") step = t?.task_v1?.budgetPaused ? `Paused at budget: ${t.task_v1.budgetPauseReason ?? "request budget"}` : progress?.current ?? "Paused by you";
  else if (status === "failed") step = turn?.error ?? call.error ?? "Agent failed";
  else if (status === "queued") step = call.status === "pending" ? "Waiting to start" : null;

  const tokens = tokenTotal(items);
  // A queued agent has not started: no clock yet.
  const startedAt = status === "queued" ? null : ((turn && (kind !== "task" || detached) ? ms(turn.startedAt) : null) ?? ms(call.startedAt) ?? ms(call.createdAt));
  const endedAt = ["running", "queued", "waiting", "paused", "blocked"].includes(status) ? null : ((turn && (kind !== "task" || detached) ? ms(turn.endedAt) : null) ?? (detached ? null : ms(call.endedAt)));

  return {
    title, progress, progressKnown: !!child?.loaded, lastActivityAt: lastAgentActivity(items, turn), prompt, status, step, result, tokens, tools: known && kind !== "wait" ? steps.length : null,
    startedAt, endedAt, steps, flavor, kind, childId: t?.id ?? childId,
    run: t ? agentRun({ ...t, status: (turn ? turn.status === "running" : status === "running") ? "running" : "idle" }, items, models, turn ? [turn] : []) : null,
  };
}

export function groupSummary(models: readonly Pick<AgentModel, "status">[]): string {
  const parts = [`${models.length} ${models.length === 1 ? "agent" : "agents"}`];
  const labels: [AgentStatus, string][] = [["done", "finished"], ["running", "working"], ["waiting", "blocked"], ["paused", "paused"], ["failed", "failed"], ["stopped", "stopped"], ["queued", "queued"], ["idle", "result not loaded"]];
  for (const [status, label] of labels) {
    const count = models.filter((m) => m.status === status || (status === "waiting" && m.status === "blocked")).length;
    if (count) parts.push(`${count} ${label}`);
  }
  return parts.join(" · ");
}

/** A new busy run can arrive in thread metadata before its transcript snapshot. Never borrow its ended predecessor. */
export function overviewTurn(view: ThreadView): Turn | null {
  const turn = view.turns.reduce<Turn | null>((a, b) => !a || b.index >= a.index ? b : a, null);
  const t = view.thread;
  return (t.status === "running" || t.status === "waiting_approval") && !!turn?.endedAt && (ms(t.updatedAt) ?? 0) > (ms(turn.endedAt) ?? 0) ? null : turn;
}

/** Current state for panel/nested rows, from the latest turn rather than an older task receipt. */
export function viewAgentStatus(view: ThreadView): AgentStatus {
  const t = view.thread;
  const turn = overviewTurn(view);
  if (t.vibeWorker?.killed) return "stopped";
  if (t.status === "error" || turn?.status === "error") return "failed";
  const active = t.status === "running" || t.status === "waiting_approval" || turn?.status === "running";
  if (active) {
    if (t.status === "waiting_approval" || view.pendingQuestions.some((q) => !turn || q.turnId === turn.id) || view.pendingApprovals.some((a) => !turn || a.turnId === turn.id)) return "waiting";
    if (t.agentPaused) return "paused";
    const items = view.items.filter((i) => i.turnId === turn?.id);
    const request = items.findLast((i) => i.kind === "model_request");
    if (request?.kind === "model_request" && request.endedAt && isBlockingRequestError(request.error) && !items.some((i) => i.kind === "tool_call" && (i.status === "in_progress" || i.status === "pending"))) return "blocked";
    return "running";
  }
  return turn?.status === "aborted" ? "stopped" : turn?.status === "completed" ? "done" : "idle";
}

/** All descendants once, excluding forks. A finished direct child can still own active nested work. */
export function nestedAgentSummary(views: Record<ThreadId, ThreadView>, rootId: ThreadId): string | null {
  const seen = new Set([rootId]);
  const stack = [rootId];
  const statuses: { status: AgentStatus }[] = [];
  while (stack.length) {
    const parent = stack.pop()!;
    for (const view of Object.values(views)) {
      if (view.thread.parentThreadId !== parent || view.thread.lineageKind !== "subagent" || seen.has(view.thread.id)) continue;
      seen.add(view.thread.id); stack.push(view.thread.id);
      statuses.push({ status: viewAgentStatus(view) });
    }
  }
  return statuses.length ? groupSummary(statuses).replace(/^(\d+) agents?/, "$1 nested") : null;
}
