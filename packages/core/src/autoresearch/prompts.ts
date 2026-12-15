// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/prompt.md,
// prompt-setup.md, resume-message.md and command-resume.md, plus the context assembled in index.ts.
import type { Autoresearch, ExperimentRun } from "@apollo/protocol";
import { formatNum } from "./helpers.js";
import { HARNESS_COMMAND, HARNESS_FILENAME } from "./tools.js";
import { AUTORESEARCH_BRANCH_PREFIX } from "./git.js";
import { pendingRun, summary } from "./state.js";

const goalBlock = (goal: string, setup: boolean) =>
  goal
    ? `Primary goal${setup ? " (for context: implement the harness so it can measure this)" : ""}:\n${goal}`
    : setup
      ? "There is no goal recorded yet. Infer what to optimise from the latest user message and design the harness to measure that. Capture the goal when you call `init_experiment`."
      : "There is no goal recorded for this session yet. Infer what to optimize from the latest user message and the conversation; capture the goal in your notes (`update_notes`) once it is clear.";

function asiSummary(r: ExperimentRun): string | null {
  const pick = (k: string) => (typeof r.asi?.[k] === "string" ? (r.asi[k] as string).trim() : "");
  const s = [pick("hypothesis"), pick("rollback_reason"), pick("next_action_hint")].filter(Boolean).join(" | ");
  return s ? s.slice(0, 220) : null;
}

/** Phase 1 (no session yet): build the benchmark harness. */
function setupPrompt(a: Autoresearch, root: string, branch: string | null): string {
  const warning =
    branch?.startsWith(AUTORESEARCH_BRANCH_PREFIX) ?? false
      ? ""
      : "\n\nHeads up: you are not on a dedicated `autoresearch/*` branch. `log_experiment discard` will only revert run-modified files, not reset to baseline, so harness files written before `init_experiment` may not survive a discard. Clean the worktree and run `/autoresearch` again if you want full revert safety.";
  return `## Autoresearch Mode — Phase 1: Harness Setup

Autoresearch mode is active and there is no session yet. Your job in this turn is to **build the benchmark harness**, not to optimise anything. Optimisation starts only after you call \`init_experiment\`.

${goalBlock(a.goal ?? "", true)}

Working directory: \`${root}\`${branch ? `\nActive branch: \`${branch}\`` : ""}${warning}

### What you MUST produce

Write \`./${HARNESS_FILENAME}\` at the working directory. It is the canonical benchmark entrypoint and MUST:

- exit 0 on success and non-zero on failure;
- print the primary metric as a single line \`METRIC <name>=<value>\`;
- print any secondary metrics as additional \`METRIC <name>=<value>\` lines;
- run the same workload deterministically every time (no live network, no time-of-day dependencies, fixed seeds where applicable).

You MAY edit anything else needed to make \`${HARNESS_FILENAME}\` work: benchmark binaries, package manifests, helper scripts, fixtures. All those edits are part of the harness baseline and will be committed for you when you call \`init_experiment\` on an autoresearch branch.

### Steps

1. Inspect the target. Read source, identify what to measure, decide on the workload.
2. Write \`${HARNESS_FILENAME}\` plus any supporting files.
3. Validate it: invoke \`${HARNESS_COMMAND}\` through your regular shell tool. Confirm it exits 0 and emits at least one \`METRIC\` line. Iterate on the harness until it does.
4. Call \`init_experiment\` with the goal, primary metric (matching the \`METRIC\` name), and scope. This snapshots the worktree as the baseline and starts Phase 2 (the iteration loop).

### Rules

- NEVER call \`run_experiment\`, \`log_experiment\`, or \`update_notes\` yet. They will error with "no active autoresearch session" until \`init_experiment\` runs.
- NEVER treat a compile-only check as a benchmark. The harness MUST actually execute the workload and emit \`METRIC\`.
- NEVER create \`autoresearch.md\`, \`autoresearch.checks.sh\`, \`autoresearch.program.md\`, \`autoresearch.ideas.md\`, \`autoresearch.jsonl\`, \`.autoresearch/\`, or \`autoresearch.config.json\`. Session state is tracked for you.`;
}

/** Phase 2: the iteration loop, with notes, the segment snapshot and any pending run. */
function loopPrompt(a: Autoresearch, root: string): string {
  const s = a.session!;
  const { results, baseline, best } = summary(a);
  const unit = s.metricUnit;
  const lines: string[] = [
    `## Autoresearch Mode

Autoresearch mode is active.

${goalBlock(a.goal ?? "", false)}

Session state is managed for you. The benchmark entrypoint is \`${HARNESS_COMMAND}\` (committed during Phase 1). NEVER edit \`${HARNESS_FILENAME}\` mid-segment unless you intentionally bump segment via \`init_experiment new_segment: true\`. NEVER create \`autoresearch.md\` or \`.autoresearch/\` in this repo.

Working directory: \`${root}\`${s.branch ? `\nActive branch: \`${s.branch}\`` : ""}${s.baselineCommit ? `\nBaseline commit: \`${s.baselineCommit.slice(0, 12)}\`` : ""}

You are running an autonomous experiment loop. You MUST keep iterating until the user interrupts you or the configured maximum iteration count is reached.

### Available tools
- \`init_experiment\`: open or reconfigure the session. Pass \`new_segment: true\` to start a fresh baseline within the current session.
- \`run_experiment\`: run the benchmark (\`${HARNESS_COMMAND}\`). Output is captured and \`METRIC name=value\` / \`ASI key=value\` lines printed by the harness are parsed back to you. The command is fixed.
- \`log_experiment\`: record the result. On \`keep\`, modified files are committed for you; on \`discard\`/\`crash\`/\`checks_failed\`, the worktree is reverted. Pass \`flag_runs\` to mark earlier runs as suspect; flagged runs are excluded from baseline and best-metric math.
- \`update_notes\`: replace the durable session playbook (\`body\`) or append to the ideas backlog (\`append_idea\`). The notes are injected into your system prompt every iteration.

### Operating protocol
1. Understand the target before touching code: read source, identify the bottleneck, verify prerequisites and benchmark inputs.
2. Update goal, scope, or constraints via another \`init_experiment\` call (no segment bump) or \`update_notes\`. Bump segment when you intentionally change \`${HARNESS_FILENAME}\`.
3. Establish a baseline first.
4. Iterate: change code, run \`run_experiment\`, log honestly with \`log_experiment\`. One coherent experiment per iteration.
5. Keep the primary metric as the decision maker:
   - \`keep\` when it improves;
   - \`discard\` when it regresses or stays flat;
   - \`crash\` when the run fails;
   - \`checks_failed\` when validation fails (you decide what validation means; run it through your regular shell tool).
6. Use ASI freely: it is opaque, just stash useful learnings (\`hypothesis\`, \`rollback_reason\`, \`next_action_hint\`, anything else).
7. When confidence is low, re-run promising changes before keeping them. \`log_experiment\` reports a confidence score (multiples of the observed noise floor) on each kept run.

### Scope, off-limits, and accountability
- Edits are not blocked. You can change anything.
- \`log_experiment\` records the modified paths. Files outside \`scope_paths\` or inside \`off_limits\` are recorded as \`scope_deviations\` on the run.
- If you keep a run with deviations, pass \`justification\` explaining why. Without it, the run logs but is flagged in the next iteration's prompt as unjustified.
- If a previous run looks reward-hacked or otherwise wrong, pass \`flag_runs: [{ run_id, reason }]\` on the next \`log_experiment\` to exclude it from baseline and best-metric calculations.`,
  ];
  if (s.notes.trim()) lines.push(`### Your notes (use \`update_notes\` to edit)\n\n${s.notes}`);
  if (results.length > 0) {
    const snap = [`### Current segment snapshot`, `- segment: \`${s.segment + 1}\``, `- runs in current segment: \`${results.length}\``];
    if (baseline) snap.push(`- baseline \`${s.primaryMetric}\`: \`${formatNum(baseline.metric, unit)}\``);
    if (best) snap.push(`- best kept \`${s.primaryMetric}\`: \`${formatNum(best.metric, unit)}\` from run \`#${best.id}\``);
    snap.push("", "Recent runs:");
    for (const r of results.slice(-3)) {
      snap.push(`- run \`#${r.id}\`: \`${r.status}\` \`${formatNum(r.metric, unit)}\` — ${r.description ?? ""}`);
      const asi = asiSummary(r);
      if (asi) snap.push(`  ASI: ${asi}`);
      if (r.scopeDeviations.length) snap.push(`  Modified outside scope: ${r.scopeDeviations.join(", ")}${r.justification ? "" : " (no justification)"}`);
      if (r.flagged) snap.push(`  FLAGGED: ${r.flaggedReason ?? ""}`);
    }
    lines.push(snap.join("\n"));
  }
  const unjustified = results.filter((r) => r.status === "keep" && !r.flagged && r.scopeDeviations.length > 0 && !r.justification).slice(-3);
  if (unjustified.length)
    lines.push(
      ["### Unjustified deviations", ...unjustified.map((r) => `- run \`#${r.id}\` modified \`${r.scopeDeviations.join(", ")}\` outside scope without justification. Either accept it, justify it on the next log, or \`flag_runs\` it.`)].join("\n"),
    );
  const pending = pendingRun(a);
  if (pending)
    lines.push(
      [
        "### Pending run",
        "An unlogged run is waiting:",
        `- run: \`#${pending.id}\``,
        `- command: \`${HARNESS_COMMAND}\``,
        ...(pending.parsedPrimary !== null ? [`- parsed \`${s.primaryMetric}\`: \`${formatNum(pending.parsedPrimary, unit)}\``] : []),
        `- result: ${pending.exitCode === 0 && !pending.timedOut ? "passed" : "failed"}`,
        "",
        "Finish the `log_experiment` step before starting another benchmark.",
      ].join("\n"),
    );
  lines.push(`### Guardrails
- NEVER game the benchmark.
- NEVER overfit to synthetic inputs if the real workload is broader.
- MUST preserve correctness.
- If the user sends another message while a run is in progress, finish the current run and logging cycle first, then address the new input in the next iteration.`);
  return lines.join("\n\n");
}

/** System prompt section while autoresearch is active; null when it is off or the chat has no project. */
export function autoresearchPrompt(a: Autoresearch | null | undefined, root: string | null): string | null {
  if (a?.status !== "active" || !root) return null;
  return a.session ? loopPrompt(a, root) : setupPrompt(a, root, a.branch);
}

/** Hidden opening of a continuation turn (OMP's resume-message.md). */
export function resumeMessage(a: Autoresearch): string {
  return [
    "Continue the autoresearch loop now.",
    "",
    "- Re-read your notes and the recent-runs context above before deciding the next direction.",
    "- Inspect recent git history for context.",
    ...(pendingRun(a) ? ["- A previous benchmark run completed but was never logged. Finish `log_experiment` before starting a new run."] : []),
    "- Continue from the most promising unfinished direction.",
    "- Keep iterating until interrupted or until the configured iteration cap is reached.",
    "- Preserve correctness and do not game the benchmark.",
  ].join("\n");
}

/** Hidden opening of `/autoresearch resume` (OMP's command-resume.md). */
export function commandResumeMessage(branchStatusLine: string, context: string): string {
  return [
    "Resume autoresearch on the active session.",
    "",
    branchStatusLine,
    ...(context ? ["", "Additional context from the user:", "", context] : []),
    "",
    "- Use the active session context above as the source of truth for goal, scope, constraints, and run history.",
    "- Inspect recent git history for context.",
    "- Continue the most promising unfinished direction.",
    "- Keep iterating until interrupted or until the configured iteration cap is reached.",
  ].join("\n");
}
