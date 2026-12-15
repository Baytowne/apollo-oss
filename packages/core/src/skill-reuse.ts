import type { Item } from "@apollo/protocol";

/**
 * Repeated skill reads in the model-facing history. A `read_skill` result identical (same input, same output) to an
 * earlier one that is still in the same model-facing items is sent as a short reference to it; the earlier full copy
 * stays in place. Stored events, the transcript and the live tool result are never changed.
 *
 * Safe by construction: the decision runs over exactly the items sent to the model (after the compaction cut), so a
 * reference always points at a full copy the model can read. When compaction hides the earlier copy, the next
 * identical read is the first one left and goes out in full again. A changed skill (different output) is sent in
 * full and becomes the new reference copy. `read_skill` results are never pruned (context-pruning.ts), so the full
 * copy cannot be replaced by a placeholder either. Stable between compactions, so it costs no extra prompt-cache break.
 */
export const SKILL_REUSE_TOOLS = new Set(["read_skill"]);
/** Below this a reference would save too little to be worth the indirection. */
export const SKILL_REUSE_MIN_CHARS = 1_000;

export function skillReference(input: unknown, chars: number): string {
  const name = typeof input === "object" && input !== null && typeof (input as Record<string, unknown>).name === "string" ? (input as Record<string, string>).name : "this skill";
  const path = typeof input === "object" && input !== null && typeof (input as Record<string, unknown>).path === "string" ? ` (${(input as Record<string, string>).path})` : "";
  return `[Unchanged: same ${chars}-character result as the earlier read_skill call for ${JSON.stringify(name)}${path}, which is still above in this conversation. Follow that copy; it is identical.]`;
}

/** `items` with repeated identical skill results replaced by a reference to the earlier full copy. Never mutates. */
export function reuseRepeatedSkillReads(items: readonly Item[]): Item[] {
  const seen = new Map<string, string>();
  return items.map((it) => {
    if (it.kind !== "tool_call" || !SKILL_REUSE_TOOLS.has(it.name) || it.status !== "completed" || typeof it.output !== "string" || it.attachments?.length) return it;
    const key = `${it.name}\u0000${JSON.stringify(it.input)}`;
    const earlier = seen.get(key);
    if (earlier === it.output && it.output.length >= SKILL_REUSE_MIN_CHARS) return { ...it, output: skillReference(it.input, it.output.length) };
    seen.set(key, it.output);
    return it;
  });
}
