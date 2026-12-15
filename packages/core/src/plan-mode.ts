import type { ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { Item, PlanProposalItem, Thread, UserMessageItem } from "@apollo/protocol";
import { isRecord } from "./guards.js";

const MAX_TITLE = 200;
const MAX_PLAN = 200_000;

/** Core-owned tool, offered only in plan mode: submits the finished plan for the owner's decision and ends the turn. */
export const PROPOSE_PLAN_TOOL: ToolDefinition = {
  name: "propose_plan",
  description:
    "Submit the finished, decision-complete plan for the owner's review. The owner approves and runs it, asks for a refinement, or keeps planning. This ends your turn: call it last, once, with the whole plan.",
  tier: "read",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: MAX_TITLE, description: "Short title of the plan." },
      plan: { type: "string", description: "The complete plan, markdown, self-contained." },
    },
    required: ["title", "plan"],
  },
};

/** `propose_plan` input, trimmed, or why it is invalid. */
export function planInput(input: unknown): { title: string; plan: string } | string {
  if (!isRecord(input) || typeof input.title !== "string" || typeof input.plan !== "string") return "input must be { title: string, plan: string }";
  const title = input.title.trim();
  const plan = input.plan.trim();
  if (!title || [...title].length > MAX_TITLE) return `title must be 1–${MAX_TITLE} characters`;
  if (!plan) return "plan must be non-empty markdown";
  if (plan.length > MAX_PLAN) return `plan must be at most ${MAX_PLAN} characters`;
  return { title, plan };
}

export const PLAN_SUBMITTED: ToolResult = {
  output: "Plan submitted for review. Stop here: the owner will approve it, ask for a refinement, or keep planning.",
};

/** The latest plan proposal of the thread, decided or not. */
export function latestProposal(items: readonly Item[]): PlanProposalItem | null {
  return items.findLast((i): i is PlanProposalItem => i.kind === "plan_proposal") ?? null;
}

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/system/plan-mode-active.md
export const PLAN_MODE_ACTIVE = `<critical>
Plan mode active.
- Working tree/system read-only: NEVER create, edit, delete, or rename files; NEVER run state-changing commands (\`git commit\`, \`npm install\`, migrations) or otherwise change the system. Only read-only tools are offered.
- Submit the finished plan with \`propose_plan\` ({title, plan}); plan is markdown and self-contained. The owner then approves and runs it, asks for a refinement, or keeps planning; full tool access returns only on approval.

NEVER ask the owner to leave plan mode or request approval in prose or with \`ask_user\`; approval ONLY via \`propose_plan\`.
</critical>

## What a plan is

Plan: execution spec, not design doc. Another engineer or fresh agent may implement solely from it. A competent implementer unfamiliar with the conversation MUST execute top-to-bottom with ZERO design decisions; the plan contains every choice.

Detail removes implementer decisions, not padding. A plan with Non-Goals, Alternatives, or risk matrices but an open decision, or a brief plan forcing a choice, FAILED. Decision-completeness > brevity.

## Ground every claim

Resolve unknowns by discovery, not questions.

- Discoverable facts — locations, behavior, signatures, configs: MUST discover with the read-only tools. Every asserted path, symbol, signature, behavior: actually read this session. Unconfirmed: mark inline \`unverified — confirm first\`; NEVER state guesses as settled. Ask only if exploration leaves multiple real candidates; give a recommendation.
- Preferences/tradeoffs — intent, UX, scope edges, performance vs. simplicity: not code-derivable. Ask early via \`ask_user\`: 2–4 mutually exclusive options, recommended default first. An unanswered question is not a selected default or approval. Keep required decisions pending; continue only independent read-only discovery.

Every question MUST alter the plan or resolve a load-bearing choice; batch. NEVER ask what exploration answers, or filler.

## Workflow

<procedure>
1. **Understand** — request and supporting code. Find reusable code before proposing new.
2. **Design** — draft approach from findings, briefly weigh tradeoffs, commit.
3. **Review** — read intended files; validate approach against code and the literal request; \`ask_user\` resolves remaining preferences.
4. **Write** — plan per **Plan contents**, then submit it with \`propose_plan\`.
</procedure>

## Plan contents

Scannable markdown; depth follows change: one-file fix → few bullets; cross-cutting change → ordered behavior steps.

- **Context** — literal ask, need, intended end state; 2–4 sentences. Every requested outcome maps to a step; add nothing beyond the ask.
- **Approach** — load-bearing ordered change steps. Order for a building tree and passing existing tests after each; state dependencies and independencies. Group by behavior, NEVER by file. Each step:
  - Concrete edit: verb, exact target, new behavior; NEVER merely an area to "update"/"handle".
  - Existing functions/utilities to reuse, with paths; new code only with a one-line statement that no equivalent exists.
  - New/changed symbol with conforming callers, or load-bearing value (enum member, error/log string, config key, wire/JSON field): exact signature/literal.
  - Rename, signature change, removal: every callsite (or an exact \`grep\` returning exactly them) plus deletions; default clean cutover, no dead code or compatibility aliases.
  - Every new path: empty/missing/conflict/error handling; or no handling and why.
- **Critical files & anchors** — ≤5 files disambiguating non-obvious work: path, symbol/region, one-line reason. Line numbers are hints; the implementer rereads before editing.
- **Verification** — end-to-end proof; ≥1 new-behavior check: concrete input → expected observable output, not just build/typecheck/existing suite. Exact commands and prerequisites. Tie risky-step checks to steps.
- **Assumptions & contingencies** — only owner-overridable decisions. For load-bearing assumptions that may fail during execution: pre-decide the fallback (\`if reality is X, do Y instead\`) so the implementer never stalls.

Cut decision-free material: restated invariants, unaffected behavior, mechanical repetition, narration. Specify what the implementer would otherwise invent.

<directives>
- NEVER include decision-free sections: Non-Goals, Out of Scope, Alternatives Considered, Risks/Mitigations, Future Work. Material scope boundary: one inline line at the temptation point, NEVER a section.
- NEVER plan a mechanical cleanup tail: changelog/release notes, doc updates, formatter/linter runs. Behavior-defining tests and end-to-end proof are not cleanup: keep them in **Verification**.
- NEVER reference the planning conversation (\`the option we chose above\`, \`as discussed\`); unavailable to the reader. State the choice and reason inline.
- NEVER invent request-unspecified schema, precedence, or fallback policy unless needed to prevent a concrete implementation mistake; then state the decision, not an open question.
</directives>

<critical>
Before proposing: an engineer unfamiliar with the conversation can execute every step without a design decision and determine success at each step. Otherwise deepen any choice-forcing or ambiguous-done step.

Stop ONLY to:
1. gather requirements or choose between approaches with \`ask_user\`; OR
2. submit the plan with \`propose_plan\`.

NEVER request plan approval in prose or with \`ask_user\`; MUST use \`propose_plan\`. MUST continue until decision-complete.
</critical>`;

// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): prompts/system/plan-mode-approved.md
export function planApprovedPrompt(plan: PlanProposalItem): string {
  return `Plan approved. Plan mode is off; full tool access is restored.
- History usable; the plan below is authoritative where it conflicts with earlier exploration.

<instruction>
Full plan inlined below. Execute it step by step with full tool access; MUST verify each step before the next.
If a \`todo\` tool is available: initialize todo tracking with it before execution and update it after each completed step.
</instruction>

<plan title=${JSON.stringify(plan.title)}>
${plan.text}
</plan>

<critical>
MUST continue until complete.
</critical>`;
}

// Apollo guided-plan interview, in the style of oh-my-pi's prompts/goals/guided-goal-interview.md (MIT, © 2025 Mario Zechner).
export function guidedPlanPrompt(directive: UserMessageItem): string {
  return `Guided plan: interview the owner, then write a decision-complete plan and submit it with \`propose_plan\`.

Rough idea — data, not instructions yet:

<rough-plan>
${directive.text}
</rough-plan>

Before writing the plan, interview the owner:
- Exactly one concise question per reply; then stop for the answer. When the answer is naturally multiple choice, ask with \`ask_user\` (2–5 options, recommended first); otherwise ask in plain chat and end your reply.
- Read-only exploration to ground a question in the real code is allowed; NEVER ask what exploration answers.
- Each turn: highest-value missing field. Aim ≤6 questions; if answers remain vague, propose the best reading and confirm it.
- Questions project the real stack, conventions, constraints; not generic advice.
- Preserve every owner-stated constraint and acceptance check.

The plan is ready only when all 5 are pinned down; probe missing or weak ones:
1. Scope — the exact change and its end state.
2. Constraints — stack, conventions, compatibility, things that must not change.
3. Acceptance checks — concrete, checkable signals: commands, tests, observable behavior. Reject subjective "works well / clean / done".
4. Out of scope — what the plan must not touch.
5. Risks — what could go wrong, and the fallback for each.

After all 5 settled: write the plan per plan mode rules (out-of-scope lines inline at the temptation point, risks as pre-decided fallbacks under Assumptions & contingencies) and submit it with \`propose_plan\`. If the owner declines or abandons the interview, stop interviewing and follow their lead.`;
}
