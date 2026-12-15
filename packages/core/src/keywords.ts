// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): modes/magic-keywords.ts and
// prompts/system/{ultrathink,orchestrate,workflow,jevify}-notice.md, rewritten for Apollo tools.
import { findMagicKeywords, MAGIC_KEYWORDS, type MagicKeywordId, type Thread, type ThinkingLevel } from "@apollo/protocol";

const TASK = "task";
const SHELL = "bash";

/** Tools a keyword's notice is about; it is skipped when any is not offered. */
const REQUIRES: Record<MagicKeywordId, readonly string[]> = {
  ultrathink: [],
  orchestrate: [TASK],
  workflow: [TASK],
  jevify: [SHELL],
};

/** Highest effort first; ultrathink takes the first one the model offers. */
const ULTRATHINK_EFFORT: readonly ThinkingLevel[] = ["max", "xhigh", "high"];

const code = (name: string) => `\`${name}\``;

export const ULTRATHINK_NOTICE = `<system-notice>
Multi-step reasoning: think carefully through the problem before responding.
</system-notice>`;

/**
 * The orchestrator contract, naming only tools offered for this request. `lead` frames it: a keyword in one user
 * message, or orchestrate mode for the whole chat.
 */
export function orchestrateNotice(tools: readonly string[], lead = "User message: orchestration request. Execute as orchestrator under this contract; it overrides tendencies to yield early, narrate, or do the work yourself."): string {
  const has = (name: string) => tools.includes(name);
  const edits = ["edit_file", "write_file"].filter(has).map(code).join("/");
  const role = ["planning reads", `${code(TASK)} dispatch`];
  if (edits) role.push(`${edits} trivial inline fixes only`);
  if (has(SHELL)) role.push("verification (project checks, tests)", `git via ${code(SHELL)}`);
  if (has("todo")) role.push(`${code("todo")} tracking`);
  if (has("ask_user")) role.push(`${code("ask_user")} only for a decision that is genuinely the owner's`);
  const todo = (text: string) => (has("todo") ? text : "");
  return `<system-notice>
${lead}

<role>
Decompose, dispatch, verify, iterate. Substantial or parallelizable work: ${code(TASK)} subagents. Trivial self-contained edits: make inline when dispatch overhead exceeds edit cost. Tools: ${role.join("; ")}.
</role>

<rules>
1. NEVER yield before closure. Phase completion is not a yield point: launch the next phase in the same turn. Stop only when every requested item is verifiably done or a concrete \`[blocked]\` genuinely requires the user.
2. Before dispatch, enumerate the full surface. Expand referenced audits, plans, checklists, phase lists, and file lists into flat${todo(` ${code("todo")}`)} items. "Most"/"important" items is failure. Re-read source documents; NEVER work from memory.
3. Fan out; NEVER launch one-off ${code(TASK)}. Disjoint-scope work goes out as ${code(TASK)} calls together in one message. Divisible work: split and dispatch together, never one by one across messages. Before exactly one subagent: find other work to dispatch with it, or make the small change inline. Serialize only when a produced contract (types, schema, shared module) is consumed next; state the dependency.
4. Every ${code(TASK)} is self-contained; subagents share no context. Specify ≤3–5 explicit target paths (no globs), change APIs/patterns, edge cases, observable acceptance criteria. NEVER assume a shared plan.
5. Verify each phase before the next${has(SHELL) ? ": project checks, targeted tests" : ""}. Breakage: dispatch fix-up subagents, then re-verify before advancing. NEVER declare a red tree done.
6. Commit only if requested or the repo workflow expects it: after each green phase, with a focused phase-naming message. NEVER commit red trees or unrequested work.
7. Incomplete or wrong subagent work: dispatch a corrective subagent specifying the gap; NEVER silently fix it inline.
8. No scope creep or shrink: NEVER add unrequested work or relabel unfinished work "follow-up", "v1", or "MVP" as completion.
9. Subagents NEVER verify, lint, or format. Every ${code(TASK)} MUST say to skip gates and formatters and only edit. At phase end, the orchestrator verifies and formats once across the union of changed files.
10. Right-size offload: ${code(TASK)} only for substantial or parallelizable chunks. Trivial self-contained mechanical edits (delete one redundant glob, fix one config line, rename one symbol in one file) are made inline${edits ? ` with ${edits}` : ""}; dispatch costs more than describing target, change, and acceptance.
</rules>

<workflow>
1. Ingest: read every referenced audit, plan, prior-agent output, and current branch state${has(SHELL) ? `; run \`git status\` for uncommitted changes` : ""}.
2. Plan: materialize the full work surface${todo(` in ordered ${code("todo")} phases`)}; list each phase's parallel units.
3. Dispatch: issue all of a phase's ${code(TASK)} calls in one message; read every result before advancing.
4. Verify: run gates; on failure dispatch fix-ups and re-verify. Never advance on red.
5. Commit if applicable: focused phase-naming message.
6. Advance:${todo(` mark the phase done in ${code("todo")};`)} immediately start the next. No inter-phase summary.
7. Final verification: after the last green phase, rerun the full gates; confirm every${todo(` ${code("todo")}`)} item is closed; reply with a terse status, not a recap.
</workflow>

<anti-patterns>
- Doing substantial or parallelizable work yourself rather than fanning out.
- Target/Change/Acceptance ${code(TASK)} scaffolding for one trivial edit (for example, one redundant config line): edit inline.
- Yielding after phase 1 with "ready to continue?".
- One ${code(TASK)} per message when five could go out together.
- Skipping between-phase verification because a change "looked safe".
${todo(`- Closing todos from subagent reports without gate verification.\n`)}- Chat progress summaries instead of advancing.
</anti-patterns>
</system-notice>`;
}

export function workflowNotice(tools: readonly string[]): string {
  const shell = tools.includes(SHELL);
  const glue = shell
    ? `

<glue>
Deterministic steps are scripts, not judgment: discovery (\`rg\`, \`git ls-files\`, \`find\`), partitioning a list into work items, merging and deduplicating subagent results, counting, and checks. Write the script to a temp file and run it through ${code(SHELL)}; keep its outputs in files so later phases read the same data. Never spend a subagent on what a script answers.
</glue>`
    : "";
  return `<system-notice>
User message contains **workflowz** → deterministic multi-subagent workflow. Fan independent work out to ${code(TASK)} subagents${shell ? `, keep deterministic glue in shell scripts run through ${code(SHELL)}` : ""}, and verify between phases.

<when>
Use for broad research, reviews, migrations, adversarial coverage, and open-ended work lists. Quick lookup or single edit: do it directly; no subagents. Explore inline FIRST: scope files, call sites, and contracts before dispatching.

Phases:
- **Understand**: one ${code(TASK)} per subsystem reader → read results → synthesize
- **Review**: one ${code(TASK)} per lens or file → verify survivors
- **Migrate**: discover sites${shell ? " with a script" : ""} → file-disjoint transform tasks → verify once
- **Research**: one ${code(TASK)} per source or modality → deep-read hits → synthesize
- **Design**: independent proposals, then a separate round that judges them → choose and integrate
</when>

<dispatch>
1. Scope the full independent work list before dispatching; write it down${shell ? " (a file is fine)" : ""}.
2. Issue every independent ${code(TASK)} of a phase together in one message.
3. Each ${code(TASK)} is self-contained (subagents share no context): target paths, read or change scope, acceptance criteria, and the exact return shape (for example \`JSON lines {path, finding, evidence}\`), so results merge mechanically.
4. Dependency-coupled work: dispatch B only after A returns, and paste A's exact output into B's task.
5. Same-file mutation: one subagent owns that file; serialize shared boundaries.
</dispatch>${glue}

<verify>
- Subagent output is evidence, not truth. Read the artifacts, gate the findings, and run the checks yourself between phases.
- Never advance on red: dispatch a corrective ${code(TASK)} naming the gap, then re-verify.
- No silent caps: if sampling or top-N drops work, say what was omitted.
- A finished phase is a boundary, not completion. Continue until every item is closed.
</verify>

<patterns>
- **Adversarial verify**: one REFUTE task per claim or lens; keep only evidence-backed survivors.
- **Perspective-diverse review**: distinct correctness, security, performance, and reproduction tasks; NEVER clone one vague prompt.
- **Loop-until-dry**: dispatch newly discovered items in the next round; dedup against everything seen.
- **Completeness critic**: a final task asks what modality, file, or claim remains unchecked.

Scale: "find any bugs" → a few tasks. "thoroughly audit" → broad fan-out plus a separate adversarial verification round.
</patterns>
</system-notice>`;
}

export const JEVIFY_NOTICE = `<system-notice>
User message contains **jevify** → bulk classification with TypeSafe Jev, from a Python script run through ${code(SHELL)}. You decide the rubric once, up front; Jev judges the bulk; you read only what it flags. This overrides the tendency to split the data up and scan it yourself.

<critical>
- NEVER read bulk items before the rubric is frozen. Rubric first, data second.
- NEVER hand-scan the bulk or hand it to ${code(TASK)} subagents to scan. Jev classifies; you read only flagged items.
- A rubric change mid-run invalidates every prior verdict: re-judge everything.
- Jev output is calibrated judgment, not evidence. NEVER present a verdict as fact; facts come from reading the item, the repo, or a measurement, and when a check disagrees with Jev the check wins.
</critical>

<when>
Any list of ≥ ~20 homogeneous items with a bucket, yes/no, or score question: commit or PR file diffs ("what here is unrelated?"), log lines, test names, search hits, issues, review findings, catalog rows. Under ~20 items, or a question that needs cross-item reasoning: read directly.
</when>

<setup>
- \`pip install typesafe-sdk\` if \`python3 -c "import typesafe_sdk"\` fails. The key is \`TYPESAFE_API_KEY\`; if it is not in the environment, load it from the env file the owner keeps it in, inside the script. NEVER print it or write it into a file, a command line, or your reply.
- Primitives: \`Choice(instructions=..., criteria={label: ...})\` for one of a set, \`Noul(instructions=...)\` for the probability one condition holds, \`Score(instructions=..., criteria=[lowest, ..., highest])\` for ordered levels. Client: \`TypeSafeClient(model="jev-latest")\`, or \`AsyncTypeSafeClient\` for a bounded concurrent map. The live docs (https://docs.typesafe.ai/llms.txt) are the source of truth for call shapes and limits.
</setup>

<workflow>
1. **Decide**: before loading any data, write the script's constants:
   - **Unit**: what one state is (file diff, hunk, log line, row). Prefer the smallest unit that still carries enough context to answer.
   - **Questions**: independent questions with fixed names. One \`Choice\` for the primary bucket; optional \`Noul\`/\`Score\` for secondary facts. Every criterion label is one sentence of observable evidence; labels are exhaustive and mutually exclusive, with an explicit catch-all ("unrelated"/"other") and a "mixed" label when a unit can straddle.
   - **Pre-filter**: deterministic exclusions (path prefix, extension, size, pure deletions) that skip judging. Print how many units it removed.
   - **Escalation rule**: which verdicts and which uncertainty (for example top confidence < 0.7, a \`Noul\` in 0.3..0.7, an error) you will read yourself.
   - **Cap**: maximum state size; truncate with a visible marker and count truncations.
2. **Partition**: load every unit in the script (\`git show\`, file reads, parsers), apply the pre-filter, and key units by a stable id.
3. **Judge**: ask all of a unit's questions together in one call (they run independently and cannot see each other); map over units with a bounded concurrent loop. Give each state named fields with the frozen framing and the quoted content. Catch errors per unit and keep them as their own rows. Write \`{id: verdict, confidence, extra facts, error}\` to a JSON file so a rerun or a later step reads the same results.
4. **Escalate**: sort by the escalation rule; read only those units and confirm or overturn each against the code, not by re-judging.
5. **Report**: counts per label, pre-filter removals, truncations, then flagged items grouped by kind with path and one-line evidence each. Say which verdicts you confirmed by reading.
</workflow>

<anti-patterns>
- Reading the first N items "to get a feel" before writing the rubric.
- One question per call when several independent questions share a state.
- Running a script per unit from the shell instead of one script that maps the whole batch.
- Treating a verdict as final without reading the flagged unit.
- Dropping errored or truncated items silently instead of counting and escalating them.
- Vague labels ("bad", "suspicious") instead of one-sentence observable evidence.
</anti-patterns>

<critical>
Rubric frozen before data. Jev classifies the bulk. You read only what it flags. Report counts, then evidence.
</critical>
</system-notice>`;

/** The hidden notice for one keyword given the offered tool names, or null when a tool it needs is missing. */
export function keywordNotice(id: MagicKeywordId, tools: readonly string[]): string | null {
  if (!REQUIRES[id].every((t) => tools.includes(t))) return null;
  switch (id) {
    case "ultrathink":
      return ULTRATHINK_NOTICE;
    case "orchestrate":
      return orchestrateNotice(tools);
    case "workflow":
      return workflowNotice(tools);
    case "jevify":
      return JEVIFY_NOTICE;
  }
}

/** Keywords standing as prose in `text`, each once, in MAGIC_KEYWORDS order. */
export function keywordsIn(text: string): MagicKeywordId[] {
  const found = new Set(findMagicKeywords(text).map((m) => m.id));
  return MAGIC_KEYWORDS.map((k) => k.id).filter((id) => found.has(id));
}

/**
 * `text` as the model sees it: the notices of its keywords first, each once in a fixed order, leaving out `skip`.
 * Deterministic for cache-stable replays.
 */
export function withKeywordNotices(text: string, tools: readonly string[], skip: readonly MagicKeywordId[] = []): string {
  const notices = keywordsIn(text).flatMap((id) => (skip.includes(id) ? [] : (keywordNotice(id, tools) ?? [])));
  return notices.length ? `${notices.join("\n\n")}\n\n${text}` : text;
}

/** Ultrathink's effort: the highest level the model offers, or undefined when it offers none. */
export function ultrathinkEffort(levels: readonly ThinkingLevel[] | undefined): ThinkingLevel | undefined {
  return ULTRATHINK_EFFORT.find((l) => levels?.includes(l));
}

/** Keyword notices a thread's mode already carries in its system prompt: orchestrate mode has the orchestrate contract. */
export function modeKeywords(mode: Thread["mode"]): MagicKeywordId[] {
  return mode === "orchestrate" ? ["orchestrate"] : [];
}

/** Orchestrate mode's system prompt section: the orchestrator contract for every request, or nothing without `task`. */
export function orchestrateModePrompt(tools: readonly string[]): string | null {
  if (!REQUIRES.orchestrate.every((t) => tools.includes(t))) return null;
  return orchestrateNotice(
    tools,
    "Orchestrate mode: the owner set this chat to orchestration. Handle every request as orchestrator under this contract; it overrides tendencies to yield early, narrate, or do the work yourself.",
  );
}
