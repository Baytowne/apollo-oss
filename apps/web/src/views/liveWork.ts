import type { Thread, ToolCallItem, Turn } from "@apollo/protocol";
import type { ThreadView } from "../client/store";
import { agentModel, isAgentCall, linkChildren, overviewTurn, viewAgentStatus, type AgentStatus } from "./agentModel";
import { checklistProgress, lastAgentActivity, type ChecklistProgress } from "./agentProgress";

export const LIVE_WORK_STATES: ReadonlySet<AgentStatus> = new Set(["running", "waiting", "paused", "blocked", "queued"]);
export const ATTENTION_STATES: ReadonlySet<AgentStatus> = new Set(["waiting", "paused", "blocked", "failed", "stopped"]);
/**
 * How long a failed subagent stays in the strip and in a chat's nested rows. Long enough to notice and read the error,
 * short enough that a failure from an hour ago does not keep a chat looking like it has something to show.
 */
export const FAILED_VISIBLE_MS = 15 * 60_000;
export interface LiveWorkRow {
  thread: Thread;
  title: string;
  status: AgentStatus;
  step: string;
  progress: ChecklistProgress | null;
  turn: Turn | null;
  tool: ToolCallItem | null;
  activityAt: number | null;
  /** The agent that launched this one when it is not the chat itself, so a nested task reads in context. */
  parentTitle: string | null;
}
const instant = (value: string | null | undefined) => value ? Date.parse(value) : NaN;
const workTitle = (t: Thread) => t.vibeWorker?.name ?? t.title.replace(/^Subagent:\s*/, "");

/** Concise group counts. Owner input and provider errors remain separately named. */
export function workSummary(rows: readonly { status: AgentStatus }[]): string {
  const labels: [AgentStatus, string][] = [["running", "working"], ["waiting", "needs input"], ["blocked", "blocked"], ["paused", "paused"], ["failed", "failed"], ["queued", "queued"], ["done", "finished"], ["stopped", "stopped"], ["idle", "result not loaded"]];
  return labels.flatMap(([status, label]) => {
    const n = rows.filter(row => row.status === status).length;
    return n ? [`${n} ${status === "waiting" && n > 1 ? "need input" : label}`] : [];
  }).join(" · ");
}

/** The strip above the composer lists only subagents (the main agent has its own run line): "2 subagents working". */
export function subagentSummary(rows: readonly { status: AgentStatus }[]): string {
  const noun = `${rows.length} ${rows.length === 1 ? "subagent" : "subagents"}`;
  const states = workSummary(rows);
  return new Set(rows.map(row => row.status)).size === 1 ? `${noun} ${states.replace(/^\d+ /, "")}` : `${noun} · ${states}`;
}

/** All descendants once, excluding forks, independent of transcript visibility or the parent's run. */
export function workDescendants(views: Record<string, ThreadView>, rootId: string): ThreadView[] {
  const children = new Map<string, ThreadView[]>();
  for (const view of Object.values(views)) {
    const t = view.thread;
    if (t.lineageKind === "subagent" && t.parentThreadId) children.set(t.parentThreadId, [...children.get(t.parentThreadId) ?? [], view]);
  }
  const result: ThreadView[] = [], seen = new Set([rootId]), stack = [...children.get(rootId) ?? []];
  while (stack.length) {
    const view = stack.pop()!;
    if (seen.has(view.thread.id)) continue;
    seen.add(view.thread.id); result.push(view); stack.push(...children.get(view.thread.id) ?? []);
  }
  return result;
}

/** Hydrate the latest dispatch roots even when their original cards are offscreen. */
export function currentWorkRoots(views: Record<string, ThreadView>, rootId: string): Set<string> {
  const parent = views[rootId];
  const calls = parent?.items.filter(isAgentCall) ?? [];
  const turn = calls.at(-1)?.turnId;
  const direct = Object.values(views).map(v => v.thread).filter(t => t.parentThreadId === rootId && t.lineageKind === "subagent");
  const links = linkChildren(parent?.items ?? [], direct);
  return new Set(calls.filter(c => c.turnId === turn).flatMap(c => links.get(c.id) ? [links.get(c.id)!] : []));
}

/**
 * The rows that nest under a chat in the rail: work still in flight only. A subagent that failed or was stopped has
 * ended, and its result is already a message in the chat, so a nested row for it would sit under the chat for as long
 * as the chat goes on working. The strip above the composer keeps its own, shorter-lived failure notice.
 */
export function nestedWorkRows(views: Record<string, ThreadView>, rootId: string): LiveWorkRow[] {
  return liveWorkRows(views, rootId).filter((row) => LIVE_WORK_STATES.has(row.status));
}

export function liveWorkRows(views: Record<string, ThreadView>, rootId: string): LiveWorkRow[] {
  const parent = views[rootId];
  const owner = parent?.items.findLast(i => i.kind === "user_message" && i.source !== "chat_send");
  const ownerAt = instant(owner?.createdAt);
  const all = workDescendants(views, rootId);
  const directCalls = parent?.items.filter(isAgentCall) ?? [];
  const links = linkChildren(parent?.items ?? [], all.map(v => v.thread).filter(t => t.parentThreadId === rootId));
  const lastDispatch = directCalls.at(-1);
  const dispatchedAt = instant(lastDispatch?.startedAt ?? lastDispatch?.createdAt);
  const threshold = Math.max(Number.isFinite(ownerAt) ? ownerAt : -Infinity, Number.isFinite(dispatchedAt) ? dispatchedAt : -Infinity);
  const rows: LiveWorkRow[] = [];
  for (const view of all) {
    const t = view.thread, turn = overviewTurn(view);
    const items = turn ? view.items.filter(i => i.turnId === turn.id) : [];
    let status = viewAgentStatus(view);
    // A launch/delivery receipt establishes a failure before its child snapshot is loaded.
    const original = directCalls.findLast(c => links.get(c.id) === t.id);
    if (status === "idle" && original && !view.loaded) {
      const receipt = agentModel(original, view, t.id, [], parent?.items);
      if (receipt.status === "failed") status = "failed";
    }
    const ended = instant(turn?.endedAt ?? original?.endedAt ?? t.updatedAt);
    // A failure is worth surfacing for the dispatch it belongs to, but it is not work in flight: it stops counting
    // once the owner moves on (a newer message or dispatch moves `threshold` past it) or after FAILED_VISIBLE_MS.
    const recent = Number.isFinite(ended) && ended >= Date.now() - FAILED_VISIBLE_MS;
    const currentFailure = status === "failed" && Number.isFinite(threshold) && ended >= threshold && recent;
    if (!LIVE_WORK_STATES.has(status) && !currentFailure) continue;
    const progress = checklistProgress(items, turn?.id ?? null);
    const active = items.findLast((i): i is ToolCallItem => i.kind === "tool_call" && (i.status === "in_progress" || i.status === "pending"));
    const last = items.findLast((i): i is ToolCallItem => i.kind === "tool_call" && i.name !== "todo");
    const question = view.pendingQuestions.findLast(q => !turn || q.turnId === turn.id);
    const request = items.findLast(i => i.kind === "model_request");
    const update = items.findLast(i => i.kind === "assistant_message" && i.text.trim());
    const step = status === "waiting" ? question ? "Waiting for your answer" : "Waiting for approval"
      : status === "paused" ? progress?.current ?? "Paused by you"
      : status === "blocked" ? request?.kind === "model_request" ? request.error ?? "Request blocked" : "Request blocked"
      : status === "failed" ? turn?.error ?? original?.error ?? "Task failed"
      : progress?.current ?? (active ? active.title || active.name : last ? `Last tool: ${last.title || last.name}`
        : request?.kind === "model_request" && !request.endedAt ? "Generating a response"
        : update?.kind === "assistant_message" ? `Latest update: ${update.text}` : view.loaded ? "Waiting for recorded activity" : "Loading activity…");
    const launcher = t.parentThreadId && t.parentThreadId !== rootId ? views[t.parentThreadId]?.thread : undefined;
    rows.push({ thread: t, title: workTitle(t), status, step,
      progress, turn, tool: active ?? last ?? null, activityAt: lastAgentActivity(items, turn), parentTitle: launcher ? workTitle(launcher) : null });
  }
  const order: Partial<Record<AgentStatus, number>> = { waiting: 0, blocked: 1, failed: 2, paused: 3, running: 4, queued: 5 };
  return rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.activityAt ?? 0) - (a.activityAt ?? 0) || a.thread.id.localeCompare(b.thread.id));
}
