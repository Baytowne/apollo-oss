import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, ToolCallItem } from "@apollo/protocol";
import { MIN_PRUNE_TOKENS, PRUNE_MINIMUM_SAVINGS, PRUNE_PROTECT_TOKENS, prunableToolOutputs, prunedPlaceholder, pruneToolOutputs } from "../context-pruning.js";

let n = 0;
function tool(output: string, name = "read_file", status: ToolCallItem["status"] = "completed"): Item {
  return {
    id: `i${++n}`, threadId: "t", turnId: "a", createdAt: "2026-01-01T00:00:00Z",
    kind: "tool_call", toolCallId: `call-${n}`, name, title: name, tier: "read", status,
    input: { path: "a.ts" }, content: [], locations: [], output, error: null, startedAt: null, endedAt: null,
  };
}
const chars = (tokens: number) => "x".repeat(tokens * 3);
const outputs = (items: Item[]) => items.map((it) => (it.kind === "tool_call" ? it.output : null));

test("old large outputs become a placeholder once newer output reaches the protect window; recent ones stay", () => {
  const old = [tool(chars(15_000)), tool(chars(15_000))];
  const recent = [tool(chars(20_000)), tool(chars(20_000)), tool(chars(10))];
  const items = Object.freeze([...old, ...recent]) as Item[];
  const pruned = pruneToolOutputs(items);
  assert.deepEqual(outputs(pruned).slice(0, 2), [prunedPlaceholder(15_000), prunedPlaceholder(15_000)]);
  assert.deepEqual(outputs(pruned).slice(2), outputs(recent));
  assert.equal((items[0] as ToolCallItem).output, chars(15_000), "stored items are never mutated");
});

test("nothing is pruned below the savings floor, for small outputs, or for skill reads", () => {
  assert.equal(prunableToolOutputs([tool(chars(PRUNE_MINIMUM_SAVINGS - 1000)), tool(chars(PRUNE_PROTECT_TOKENS))]).size, 0);
  const small = Array.from({ length: 600 }, () => tool(chars(MIN_PRUNE_TOKENS - 1)));
  assert.equal(prunableToolOutputs([...small, tool(chars(PRUNE_PROTECT_TOKENS))]).size, 0);
  assert.equal(prunableToolOutputs([tool(chars(30_000), "read_skill"), tool(chars(PRUNE_PROTECT_TOKENS))]).size, 0);
});

test("pruning is stable: a pruned output stays pruned as the conversation grows and after a compaction hides older items", () => {
  const items: Item[] = [tool(chars(25_000)), tool(chars(45_000))];
  let before = prunableToolOutputs(items);
  assert.deepEqual([...before], [items[0].id]);
  for (let i = 0; i < 20; i++) {
    items.push(tool(chars(3_000 + i * 500)));
    const now = prunableToolOutputs(items);
    for (const id of before) assert.ok(now.has(id), "a pruned output never comes back");
    before = now;
  }
  // A compaction that hid the first two items keeps the rest pruned exactly as before.
  const visible = items.slice(2);
  const projected = pruneToolOutputs(visible, items);
  for (const it of projected) if (it.kind === "tool_call" && before.has(it.id)) assert.match(it.output!, /^\[Old tool output removed/);
});

test("running tools are never pruned", () => {
  const running = tool(chars(30_000), "bash", "in_progress");
  assert.equal(prunableToolOutputs([running, tool(chars(PRUNE_PROTECT_TOKENS))]).size, 0);
});

test("once pruning starts, it advances only in batches of the savings floor, so most turns keep the history (and cache) unchanged", () => {
  const items: Item[] = [tool(chars(25_000)), tool(chars(45_000))];
  let before = prunableToolOutputs(items);
  let changes = 0;
  for (let i = 0; i < 60; i++) {
    items.push(tool(chars(2_000)));
    const now = prunableToolOutputs(items);
    for (const id of before) assert.ok(now.has(id), "a pruned output never comes back");
    if (now.size !== before.size) changes++;
    before = now;
  }
  // 60 turns of 2k-token outputs make ~120k newly prunable: about six 20k batches, not a change every turn.
  assert.ok(changes >= 4 && changes <= 7, `changed ${changes} times`);
});
