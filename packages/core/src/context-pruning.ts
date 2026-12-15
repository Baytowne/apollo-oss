import type { Item, ToolCallItem } from "@apollo/protocol";

/**
 * Age-based tool-output pruning for the model-facing history, after OMP's `pruneToolOutputs`
 * (`packages/agent/src/compaction/pruning.ts`). Stored events and the displayed transcript are never changed: only the
 * copy sent to the model and the compaction summarizer carries the placeholder.
 *
 * Stable by construction, so a pruned result stays pruned and the provider prompt cache breaks only when a new batch
 * is pruned: a result qualifies once the tool output after it reaches PRUNE_PROTECT_TOKENS, which only grows as the
 * conversation does, and the decision runs over the whole thread (summarized items included), so a compaction that
 * hides older items never un-prunes a newer one. Candidates only ever join at the newest end, so the pruned set is the
 * oldest run of candidates whose savings reach the largest whole multiple of PRUNE_MINIMUM_SAVINGS: it advances in
 * batches of at least that size and stays put in between. (Applying the floor to the running total instead pruned one
 * more output on most turns once the floor was first met: measured on a long Claude chat, 25 of 39 turns changed the
 * history and each re-wrote ~170k tokens of cache.)
 */

/** Newest tool output kept whole, in estimated tokens (OMP `protectTokens`). */
export const PRUNE_PROTECT_TOKENS = 40_000;
/** Pruning applies only when it saves at least this many estimated tokens (OMP `minimumSavings`). */
export const PRUNE_MINIMUM_SAVINGS = 20_000;
/** Outputs smaller than this are never pruned; the placeholder would save nothing (OMP `MIN_PRUNE_TOKENS`). */
export const MIN_PRUNE_TOKENS = 50;
/** Tool results whose text is the instructions the model works from; never pruned (OMP protects `skill`). */
const PROTECTED_TOOLS = new Set(["read_skill"]);
/** Same conservative ratio as compaction.ts. */
const CHARS_PER_TOKEN = 3;

export function prunedPlaceholder(tokens: number): string {
  return `[Old tool output removed to save context: ~${tokens} tokens. Run the tool again if you need it.]`;
}

function outputTokens(it: ToolCallItem): number {
  return it.output ? Math.ceil(it.output.length / CHARS_PER_TOKEN) : 0;
}

/** Ids of the tool results to prune in this thread's items (oldest first in thread order); empty below the savings floor. */
export function prunableToolOutputs(items: readonly Item[]): Set<string> {
  const candidates: { id: string; saved: number }[] = [];
  let newer = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== "tool_call" || typeof it.output !== "string") continue;
    const tokens = outputTokens(it);
    const finished = it.status !== "pending" && it.status !== "in_progress";
    if (finished && newer >= PRUNE_PROTECT_TOKENS && tokens >= MIN_PRUNE_TOKENS && !PROTECTED_TOOLS.has(it.name)) {
      const saved = tokens - Math.ceil(prunedPlaceholder(tokens).length / CHARS_PER_TOKEN);
      if (saved > 0) candidates.push({ id: it.id, saved });
    }
    newer += tokens;
  }
  candidates.reverse(); // oldest first: new candidates arrive at the end
  const total = candidates.reduce((sum, c) => sum + c.saved, 0);
  const target = Math.floor(total / PRUNE_MINIMUM_SAVINGS) * PRUNE_MINIMUM_SAVINGS;
  const out = new Set<string>();
  let saved = 0;
  for (const c of candidates) {
    if (saved >= target) break;
    out.add(c.id);
    saved += c.saved;
  }
  return out;
}

/**
 * `items` with old large tool outputs replaced by a placeholder. `all` is the thread's whole item list (defaults to
 * `items`), used for the pruning decision so it does not depend on where the latest compaction cut. Never mutates.
 */
export function pruneToolOutputs(items: readonly Item[], all: readonly Item[] = items): Item[] {
  const prune = prunableToolOutputs(all);
  if (prune.size === 0) return [...items];
  return items.map((it) =>
    it.kind === "tool_call" && prune.has(it.id) && typeof it.output === "string" ? { ...it, output: prunedPlaceholder(outputTokens(it)) } : it,
  );
}
