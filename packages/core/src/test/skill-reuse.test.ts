import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, ToolCallItem } from "@apollo/protocol";
import { pruneToolOutputs } from "../context-pruning.js";
import { reuseRepeatedSkillReads, SKILL_REUSE_MIN_CHARS, skillReference } from "../skill-reuse.js";

let n = 0;
function read(output: string, input: unknown = { name: "unlazy" }, name = "read_skill", status: ToolCallItem["status"] = "completed"): ToolCallItem {
  return {
    id: `i${++n}`, threadId: "t", turnId: "a", createdAt: "2026-01-01T00:00:00Z", kind: "tool_call", toolCallId: `call-${n}`, name, title: name, tier: "read",
    status, input, content: [], locations: [], output, error: null, startedAt: null, endedAt: null,
  };
}
const outputs = (items: Item[]) => items.map(it => (it.kind === "tool_call" ? it.output : null));
const skill = "S".repeat(SKILL_REUSE_MIN_CHARS + 500);

test("an identical repeat read goes out as a reference while the first full copy stays", () => {
  const items = Object.freeze([read(skill), read(skill), read(skill)]) as Item[];
  const sent = reuseRepeatedSkillReads(items);
  assert.deepEqual(outputs(sent), [skill, skillReference({ name: "unlazy" }, skill.length), skillReference({ name: "unlazy" }, skill.length)]);
  assert.match(outputs(sent)[1]!, /same 1500-character result as the earlier read_skill call for "unlazy".*still above/);
  assert.equal((items[1] as ToolCallItem).output, skill, "stored items are never mutated");
});

test("changed content, other files, other tools, failures and small results are sent in full", () => {
  const changed = skill + " updated";
  const items = [read(skill), read(changed), read(changed), read(skill, { name: "unlazy", path: "refs/a.md" }), read(skill, { name: "unlazy" }, "read_file"), read(skill, { name: "unlazy" }, "read_skill", "failed"), read("small"), read("small")];
  const sent = outputs(reuseRepeatedSkillReads(items));
  assert.equal(sent[1], changed, "a changed skill is sent in full and becomes the new reference copy");
  assert.equal(sent[2], skillReference({ name: "unlazy" }, changed.length));
  assert.deepEqual(sent.slice(3), [skill, skill, skill, "small", "small"]);
  // An unchanged reread after the skill changed matches the newest full copy, not the older one.
  assert.equal(outputs(reuseRepeatedSkillReads([read(skill), read(changed), read(skill)]))[2], skill);
});

test("after compaction hides the first copy, the next identical read is sent in full again", () => {
  const first = read(skill), later = read(skill), latest = read(skill);
  // history() decides over the items left after the compaction cut.
  assert.deepEqual(outputs(reuseRepeatedSkillReads([later, latest])), [skill, skillReference({ name: "unlazy" }, skill.length)]);
  assert.equal(outputs(reuseRepeatedSkillReads([first, later, latest]))[1], skillReference({ name: "unlazy" }, skill.length));
});

test("skill reads stay protected from pruning, so a reference never points at a placeholder", () => {
  const big = "x".repeat(150_000);
  const items: Item[] = [read(skill), read(big, { path: "a.ts" }, "read_file"), read(big, { path: "b.ts" }, "read_file"), read(big, { path: "c.ts" }, "read_file"), read(skill)];
  const sent = outputs(reuseRepeatedSkillReads(pruneToolOutputs(items)));
  assert.equal(sent[0], skill);
  assert.equal(sent[4], skillReference({ name: "unlazy" }, skill.length));
});
