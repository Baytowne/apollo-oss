import type { ToolDefinition } from "@apollo/plugin-sdk";
import type { Item, Thread, TurnId, UserMessageItem } from "@apollo/protocol";
import { goalActivePrompt, goalTool, guidedGoalPrompt, type GoalOp } from "./goal-mode.js";
import { guidedPlanPrompt, PLAN_MODE_ACTIVE, PROPOSE_PLAN_TOOL } from "./plan-mode.js";

export type Directive = NonNullable<UserMessageItem["directive"]>;

/**
 * The directive interview still running: the latest directive message, until its outcome lands (a goal created,
 * a plan proposed) or the owner switches away (guided-plan leaves plan mode, guided-goal enters it).
 */
export function activeInterview(thread: Thread, items: readonly Item[]): UserMessageItem | null {
  const i = items.findLastIndex((it) => it.kind === "user_message" && it.directive !== undefined);
  if (i < 0) return null;
  const directive = items[i] as UserMessageItem;
  const after = items.slice(i + 1);
  if (directive.directive === "guided-plan") return thread.mode === "plan" && !after.some((it) => it.kind === "plan_proposal") ? directive : null;
  const created =
    (thread.goal && thread.goal.createdAt >= directive.createdAt) ||
    after.some((it) => it.kind === "tool_call" && it.name === "goal" && it.status === "completed" && (it.input as { op?: unknown } | null)?.op === "create");
  return thread.mode !== "plan" && !created ? directive : null;
}

/** `goal` ops offered now: none, create during a guided-goal interview, or get/complete while a goal is active. */
export function goalOps(thread: Thread, items: readonly Item[]): GoalOp[] {
  if (thread.goal?.status === "active") return ["get", "complete"];
  if (activeInterview(thread, items)?.directive === "guided-goal" && thread.goal?.status !== "paused") return ["create", "get"];
  return [];
}

/** Mode tools offered on top of the plugin tools: `propose_plan` in plan mode, `goal` when it has ops. */
export function modeTools(thread: Thread, items: readonly Item[]): ToolDefinition[] {
  const ops = goalOps(thread, items);
  return [...(thread.mode === "plan" ? [PROPOSE_PLAN_TOOL] : []), ...(ops.length ? [goalTool(ops)] : [])];
}

/** System prompt sections for the thread's mode, goal and running interview. */
export function modePrompts(thread: Thread, items: readonly Item[]): string[] {
  const parts: string[] = [];
  if (thread.mode === "plan") parts.push(PLAN_MODE_ACTIVE);
  if (thread.goal?.status === "active") parts.push(goalActivePrompt(thread.goal));
  const interview = activeInterview(thread, items);
  if (interview) parts.push(interview.directive === "guided-plan" ? guidedPlanPrompt(interview) : guidedGoalPrompt(interview));
  return parts;
}

/**
 * A hidden turn (goal continuation, approved plan) opens with no user message; the model sees its instruction as a
 * user message at the start of that turn, never stored.
 */
export function withHiddenPrompt(items: Item[], turnId: TurnId, text: string): Item[] {
  const at = items.findIndex((it) => it.turnId === turnId);
  const first = at < 0 ? items.at(-1) : items[at];
  const hidden: UserMessageItem = { id: `hidden:${turnId}`, threadId: first?.threadId ?? "", turnId, createdAt: first?.createdAt ?? new Date().toISOString(), kind: "user_message", text };
  return at < 0 ? [...items, hidden] : [...items.slice(0, at), hidden, ...items.slice(at)];
}
