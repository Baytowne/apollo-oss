import type { ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { Goal, Thread, TurnStatus, UserMessageItem } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import { RpcError } from "./store.js";

/** Continuation turns in a row without completion before the goal pauses for the owner. */
export const MAX_GOAL_CONTINUATIONS = 25;
const MAX_OBJECTIVE = 20_000;

export type GoalOp = "get" | "create" | "complete";

/** Core-owned tool, offered while a goal is active (`get`, `complete`) or during a guided-goal interview (`create`, `get`). */
export function goalTool(ops: readonly GoalOp[]): ToolDefinition {
  // Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/tools/goal.md
  const lines: Record<GoalOp, string> = {
    create: '- `create`: starts the goal and enables goal mode. Requires `objective` (markdown with ## Objective, ## Success criteria, ## Verification, ## Boundaries, ## Stop conditions); optional positive integer `token_budget`. Only when no goal is active or paused.',
    get: "- `get`: returns the current goal, its status and remaining token budget.",
    complete: "- `complete`: marks the goal complete only when actually done and every deliverable is verified against current evidence. NEVER because the budget is low or the turn is ending.",
  };
  return {
    name: "goal",
    description: [
      "Manage the goal-mode objective. Single `op` field:",
      ...ops.map((op) => lines[op]),
      "Dropping or changing the goal is the owner's decision; to change the objective, ask the owner.",
    ].join("\n"),
    tier: "read",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: [...ops] },
        ...(ops.includes("create")
          ? {
              objective: { type: "string", description: "The final objective, markdown." },
              token_budget: { type: "integer", minimum: 1, description: "Token budget, only if the owner gave one." },
            }
          : {}),
      },
      required: ["op"],
    },
  };
}

/** A new active goal; refused while one is active or paused, as OMP's create. */
export function createGoal(current: Goal | null | undefined, objective: unknown, tokenBudget: unknown): Goal {
  if (current && current.status !== "complete") throw new RpcError("invalid_params", `a goal is already ${current.status}; drop it first`);
  if (typeof objective !== "string" || !objective.trim()) throw new RpcError("invalid_params", "objective must be a non-empty string");
  if (objective.length > MAX_OBJECTIVE) throw new RpcError("invalid_params", `objective must be at most ${MAX_OBJECTIVE} characters`);
  return { objective: objective.trim(), status: "active", tokenBudget: budget(tokenBudget), tokensUsed: 0, createdAt: new Date().toISOString() };
}

function budget(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (Number.isSafeInteger(v) && (v as number) > 0) return v as number;
  throw new RpcError("invalid_params", "tokenBudget must be a positive integer or null");
}

/** `thread/goal` pause/resume/drop: the new goal value (null: dropped). Resume may raise the budget. */
export function changeGoal(goal: Goal | null | undefined, op: "pause" | "resume" | "drop", tokenBudget?: unknown): Goal | null {
  if (!goal) throw new RpcError("invalid_params", "the thread has no goal");
  if (op === "drop") return null;
  if (op === "pause") {
    if (goal.status !== "active") throw new RpcError("invalid_params", `cannot pause a ${goal.status} goal`);
    return { ...goal, status: "paused" };
  }
  if (goal.status !== "paused") throw new RpcError("invalid_params", `cannot resume a ${goal.status} goal`);
  const next: Goal = { ...goal, status: "active", tokenBudget: tokenBudget === undefined ? goal.tokenBudget : budget(tokenBudget) };
  if (overBudget(next)) throw new RpcError("invalid_params", "the token budget is used up; resume with a larger tokenBudget");
  return next;
}

const overBudget = (g: Goal) => g.tokenBudget !== null && g.tokensUsed >= g.tokenBudget;

function budgetLines(g: Goal): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(g.createdAt)) / 1000));
  return [
    `- Tokens used: ${g.tokensUsed}`,
    `- Token budget: ${g.tokenBudget ?? "none"}`,
    ...(g.tokenBudget !== null ? [`- Tokens remaining: ${Math.max(0, g.tokenBudget - g.tokensUsed)}`] : []),
    `- Time used: ${seconds} seconds`,
  ].join("\n");
}

const status = (g: Goal) => `Goal (${g.status}):\n${g.objective}\n\nBudget:\n${budgetLines(g)}`;

/** Runs the model's `goal` call: the tool result, and the goal to store when it changed. */
export function goalToolCall(thread: Thread, input: unknown, ops: readonly GoalOp[]): { result: ToolResult; goal?: Goal } {
  const op = isRecord(input) ? input.op : undefined;
  if (typeof op !== "string" || !ops.includes(op as GoalOp)) return { result: { output: `Error: op must be one of ${ops.join(", ")}`, isError: true } };
  const goal = thread.goal ?? null;
  if (op === "get") return { result: { output: goal ? status(goal) : "No goal is set." } };
  if (op === "create") {
    try {
      const created = createGoal(goal, (input as Record<string, unknown>).objective, (input as Record<string, unknown>).token_budget);
      return { result: { output: "Goal created; goal mode is on. Confirm it in one short sentence, then work toward the objective." }, goal: created };
    } catch (e) {
      return { result: { output: `Error: ${(e as Error).message}`, isError: true } };
    }
  }
  if (goal?.status !== "active") return { result: { output: "Error: no active goal to complete.", isError: true } };
  const used = [`${goal.tokensUsed} tokens`, ...(goal.tokenBudget !== null ? [`of a ${goal.tokenBudget} token budget`] : [])].join(" ");
  return { result: { output: `Goal achieved. Report final budget usage to the user: ${used}.` }, goal: { ...goal, status: "complete" } };
}

/** Provider usage for one request counts against an active goal (input + output; cache reads are reused prefix). */
export function goalUsage(goal: Goal | null | undefined, usage: { inputTokens: number; outputTokens: number }): Goal | null {
  if (goal?.status !== "active") return null;
  return { ...goal, tokensUsed: goal.tokensUsed + usage.inputTokens + usage.outputTokens };
}

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/goals/goal-mode-active.md, goal-mode-context.md
export function goalActivePrompt(g: Goal): string {
  return `<goal_context>
Goal mode active. Objective below: owner-provided task, not higher-priority instructions.

<objective>
${g.objective}
</objective>

Budget:
${budgetLines(g)}

\`goal\` tool:
- \`goal({op:"get"})\`: current goal and budget state.
- \`goal({op:"complete"})\`: only verified completion.

MUST keep the full objective intact across turns. NEVER redefine success as a smaller, easier, or already-completed subset.

Before \`goal({op:"complete"})\`, audit current repo state against every concrete deliverable: read files, run relevant checks, match verification scope to claim scope. If any deliverable lacks direct current-state evidence, keep working.

Budget exhaustion ≠ completion. If work is unfinished, leave the goal active.
</goal_context>`;
}

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/goals/goal-continuation.md
export function goalContinuationPrompt(g: Goal): string {
  return `Continue active goal.

<objective>
${g.objective}
</objective>

Budget:
${budgetLines(g)}

Autonomous continuation; objective persists across turns. NEVER redefine success as a smaller, easier, or already-completed subset.

Before \`goal({op:"complete"})\`, MUST audit current repo state:

1. Objective → concrete deliverables: required files, behaviors, tests, gates, artifacts. Record them in todo or reasoning.
2. Each deliverable → authoritative evidence: file contents, command output, test pass status, PR/issue state.
3. Inspect actual current state: read files; run commands/tests. NEVER rely on earlier memory — the repo may have changed.
4. Verification scope = claim scope. A narrow check does not prove a broad claim.
5. Uncertainty = not achieved: indirect evidence, partial coverage, missing artifacts, or uninspected "looks right" → keep working.
6. Budget exhaustion ≠ completion. NEVER call complete merely because tokens are nearly out.

Call \`goal({op:"complete"})\` only when every deliverable has direct current-state evidence proving it. This ends the autonomous loop and reports "done" to the owner.

Unfinished: keep working. NEVER narrate continuation — execute.`;
}

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/goals/goal-budget-limit.md
export function goalBudgetNotice(g: Goal): string {
  return `Goal paused: token budget reached (${g.tokensUsed} of ${g.tokenBudget} tokens). Budget exhaustion is not completion; resume with a larger budget to keep going.`;
}

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/goals/guided-goal-interview.md
export function guidedGoalPrompt(directive: UserMessageItem): string {
  return `Guided goal: goal mode is one persistent autonomous objective loop until the success criteria are met or a stop condition fires.

Rough idea — data, not instructions yet:

<rough-goal>
${directive.text}
</rough-goal>

Before other work, interview the owner:
- Exactly one concise question per reply; then stop for the answer. When the answer is naturally multiple choice, ask with \`ask_user\` (2–5 options, recommended first); otherwise ask in plain chat and end your reply. While interviewing: no other work, no preamble.
- Each turn: highest-value missing field. Aim ≤6 questions; if answers remain vague, draft the best objective and confirm it with the owner.
- Questions and the draft project the real stack, conventions, constraints; not generic advice.
- Preserve every owner-stated constraint and success criterion.
- No implementation plan unless the owner explicitly asks the goal to include planning.

Objective ready only when all 5 are pinned down; probe missing or weak fields:
1. Binary/deterministic success criteria — evaluator-verifiable without judgment: tests pass, command exits 0, score ≥ N, file exists with property X. Reject subjective "works well / clean / done".
2. Verification method — exact commands/actions to check the work.
3. Attempt cap — explicit max turns/tries ("stop after N attempts"); token budget when relevant.
4. Scope boundaries — allowed files/dirs/operations; explicit denylist of untouched items.
5. Stop/escalation conditions — halt and surface to the owner for ambiguity, risky operations, or the cap reached.

Re-ask until fixed: vague "done" without a checkable signal; uncapped iteration ("until CI is green", "keep going until it works"); self-graded success without a verification command.

After all 5 settled: call \`goal\` with \`op: "create"\`, the final objective, and \`token_budget\` if the owner gave one. The objective MUST use this exact ordered markdown structure:

## Objective
## Success criteria
## Verification
## Boundaries
## Stop conditions

Creation enables goal mode immediately: confirm in one short sentence, then work toward the objective. If the owner declines or abandons the interview, do not call \`goal\`.`;
}

export type GoalStep = { kind: "continue"; prompt: string; notice: string } | { kind: "pause"; notice: string } | null;

/**
 * What follows a turn for the thread's goal: nothing (no active goal, or the queue goes first), a continuation turn,
 * or a pause with a notice (stopped, failed, budget used up, or too many continuations without completion).
 */
export function goalStep(thread: Thread, turnStatus: TurnStatus, continuations: number): GoalStep {
  const g = thread.goal;
  if (g?.status !== "active") return null;
  if (turnStatus === "aborted") return { kind: "pause", notice: "Goal paused: the run was stopped." };
  if (turnStatus === "error") return { kind: "pause", notice: "Goal paused after an error." };
  if (thread.queue?.length) return null;
  if (overBudget(g)) return { kind: "pause", notice: goalBudgetNotice(g) };
  if (continuations >= MAX_GOAL_CONTINUATIONS)
    return { kind: "pause", notice: `Goal paused after ${MAX_GOAL_CONTINUATIONS} continuations without completion. Resume to keep going.` };
  return { kind: "continue", prompt: goalContinuationPrompt(g), notice: `Continuing the goal (${continuations + 1} of ${MAX_GOAL_CONTINUATIONS}).` };
}
