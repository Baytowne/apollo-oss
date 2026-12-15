import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "@apollo/protocol";
import { toProviderMessages } from "../agent.js";
import { withContinuationNotes } from "../continuation-notes.js";

const at = (s: number) => new Date(Date.UTC(2026, 9, 24, 0, 0, s)).toISOString();
const base = (id: string, s: number) => ({ id, threadId: "th1", turnId: "t1", createdAt: at(s) });
const user = (id: string, s: number, text: string): Item => ({ ...base(id, s), kind: "user_message", text });
const reply = (id: string, s: number, text: string): Item => ({ ...base(id, s), kind: "assistant_message", text, complete: true });
const call = (id: string, s: number, output: string): Item => ({
  ...base(id, s), kind: "tool_call", toolCallId: `call_${id}`, name: "bash", title: "bash", tier: "exec", status: "completed",
  input: { command: "make test" }, content: [], locations: [], output, error: null, startedAt: at(s), endedAt: at(s + 1),
});
const convert = (items: Item[]) => toProviderMessages(items);
const REMIND = "Unfinished work remains on this turn's todo list (1/2 reminder).";
const BUDGET = "[budget notice] wrap up";

// Request N ended with text only; the core sent a reminder; request N+1 ran a call and replied; then a budget note.
const beforeN = [user("u1", 0, "build it"), reply("a1", 1, "Built; checking next.")];
const afterN = [...beforeN, reply("a2", 3, "Testing."), call("c2", 4, "pass"), reply("a3", 6, "Tests pass.")];

test("a note stays where it was sent: each request's history extends the previous one", () => {
  const anchors: string[] = [];
  const n = withContinuationNotes(beforeN, [REMIND], anchors, convert);
  assert.deepEqual(n.map((m) => [m.role, m.content]), [["user", "build it"], ["assistant", "Built; checking next."], ["user", REMIND]]);
  const next = withContinuationNotes(afterN, [REMIND, BUDGET], anchors, convert);
  assert.deepEqual(next.slice(0, n.length), n, "request N is an unchanged prefix of request N+1");
  assert.deepEqual(next.slice(n.length).map((m) => [m.role, m.content, m.toolCalls?.map((c) => c.id) ?? m.toolCallId ?? null]), [
    ["assistant", "Testing.", ["call_c2"]],
    ["tool", "pass", "call_c2"],
    ["assistant", "Tests pass.", null],
    ["user", BUDGET, null],
  ]);
  // Stable across rebuilds of the same request (fallback retry, pause): same anchors, same messages.
  assert.deepEqual(withContinuationNotes(afterN, [REMIND, BUDGET], anchors, convert), next);
});

test("regression: re-appending notes at the end rewrote earlier history (the old core layout)", () => {
  const n = [...convert(beforeN), { role: "user" as const, content: REMIND }];
  const next = [...convert(afterN), { role: "user" as const, content: REMIND }, { role: "user" as const, content: BUDGET }];
  // With no item between them the two replies fold into one message, and the old reminder reads as new input.
  assert.equal(next[1].content, "Built; checking next.Testing.");
  assert.notDeepEqual(next.slice(0, n.length), n);
});

test("a note whose anchor is gone (compaction) moves to the end with every later note, order kept, none lost", () => {
  const anchors: string[] = [];
  withContinuationNotes(beforeN, [REMIND], anchors, convert);
  const compacted = [user("u9", 10, "<summary follows>"), reply("a3", 11, "Tests pass.")];
  const out = withContinuationNotes(compacted, [REMIND, BUDGET], anchors, convert);
  assert.deepEqual(out.slice(-2).map((m) => m.content), [REMIND, BUDGET]);
  // Anchors that would reorder notes are not trusted either.
  const inverted = ["a3", "a1"];
  const ordered = withContinuationNotes(afterN, [REMIND, BUDGET], inverted, convert);
  assert.deepEqual(ordered.slice(-2).map((m) => m.content), [REMIND, BUDGET]);
  assert.equal(ordered.filter((m) => m.content === REMIND).length, 1);
});

test("notes stay verbatim: no keyword notices, no attachments, never a placeholder", () => {
  const note = "These tool calls finished late.\n<late_tool_result name=\"bash\">\nultrathink plan\n</late_tool_result>";
  const out = withContinuationNotes(beforeN, [note], [], (items) => toProviderMessages(items, undefined, null, ["todo", "ask_user"]));
  assert.equal(out.at(-1)!.content, note);
  assert.ok(!JSON.stringify(out).includes("apollo-continuation-note"));
  // No notes: exactly the plain conversion.
  assert.deepEqual(withContinuationNotes(afterN, [], [], convert), convert(afterN));
});
