import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUDGET_GRACE_CALLS, budgetStopped, budgetWarning, callKey, countInStreamCall, newBudget, recordBudgetCall, REQUEST_CEILING,
  resumeBudget, spendTranche, taskInfoLine, trancheProgress, type RequestBudget,
} from "../task-launch.js";
import { harnessContext } from "../harness-context.js";

/** Spends `n` requests, one tool call each, from `make(i)` = [tool, input, ok]. */
function spend(b: RequestBudget, n: number, make: (i: number) => [string, unknown, boolean]): void {
  for (let i = 0; i < n; i++) {
    b.used++;
    const [tool, input, ok] = make(i);
    recordBudgetCall(b, tool, input, ok);
  }
}

test("progress signals: a write, a finished todo, distinct successful calls or a new command; each extends silently", () => {
  const write = newBudget(10);
  spend(write, 10, () => ["mcp__apollo__edit_file", { path: "a.ts" }, true]);
  assert.deepEqual(trancheProgress(write), { progressing: true, signal: "10 file edits", stall: "the same edit_file call 10 times" }, "a write counts even in a repetitive tranche");
  assert.equal(spendTranche(write), "extended");
  assert.deepEqual([write.limit, write.trancheStart, write.calls.length, write.extensions, write.wrapUp], [20, 10, 0, 1, false]);
  assert.deepEqual(write.notices, ["Budget extended to 20 (agent is making progress: 10 file edits)."]);

  let done = 0;
  const todo = newBudget(10, () => done);
  spend(todo, 10, () => ["read_file", { path: "same" }, true]);
  done = 2;
  assert.equal(trancheProgress(todo).signal, "2 todo items done");

  const distinct = newBudget(10);
  spend(distinct, 10, (i) => ["grep", { pattern: `p${i % 5}` }, true]);
  assert.equal(trancheProgress(distinct).signal, "5 distinct successful calls out of 10", "half distinct is progress");

  const command = newBudget(10);
  spend(command, 10, (i) => i === 9 ? ["bash", { command: "npm test" }, true] : ["read_file", { path: `f${i % 3}` }, true]);
  assert.equal(trancheProgress(command).signal, "a new command succeeded");
});

test("stall signals: one call repeated, most calls failing, few distinct calls, or nothing at all", () => {
  const repeat = newBudget(10);
  spend(repeat, 10, () => ["bash", { command: "npm  test" }, false]);
  assert.deepEqual(trancheProgress(repeat), { progressing: false, signal: null, stall: "the same bash call 10 times" });
  assert.equal(spendTranche(repeat), "paused");
  assert.deepEqual([repeat.wrapUp, repeat.pause], [true, { reason: "stalled", detail: "the same bash call 10 times" }]);
  assert.equal(budgetStopped(repeat), "Paused at budget (10 requests; stalled: the same bash call 10 times). Resume with resume_subagent or inject_subagent 'continue'.");

  const failing = newBudget(10);
  spend(failing, 10, (i) => ["read_file", { path: `missing${i}` }, i < 4]);
  assert.equal(trancheProgress(failing).stall, "6 of 10 calls failed", "distinct but mostly failing");

  const few = newBudget(20);
  spend(few, 20, (i) => ["read_file", { path: `f${i % 4}` }, true]);
  assert.equal(trancheProgress(few).stall, "only 4 distinct calls out of 20");

  // Below the five-call minimum a loop cannot be shown; with no other signal the tranche still does not progress.
  const short = newBudget(3);
  spend(short, 3, () => ["runtime_status", {}, true]);
  assert.deepEqual(trancheProgress(short), { progressing: false, signal: null, stall: "no file edits, finished todos or new distinct calls" });
  assert.equal(trancheProgress(newBudget(3)).stall, "no tool calls");

  // A new command in a stalled tranche does not outweigh the stall.
  const noisy = newBudget(10);
  spend(noisy, 10, (i) => i === 0 ? ["bash", { command: "ls" }, true] : ["bash", { command: "make" }, false]);
  assert.equal(trancheProgress(noisy).progressing, false);
});

test("a call's identity ignores key order, whitespace and MCP prefixes", () => {
  assert.equal(callKey("mcp__apollo__bash", { command: "npm   test", cwd: "a" }), callKey("bash", { cwd: "a", command: " npm test " }));
  assert.notEqual(callKey("bash", { command: "npm test" }), callKey("bash", { command: "npm run build" }));
});

test("extensions stop at the ceiling, which pauses even a progressing agent; a resume gives a fresh tranche and ceiling", () => {
  const b = newBudget(500);
  assert.equal(b.ceiling, REQUEST_CEILING);
  for (const next of [1000, 1500, 2000]) {
    spend(b, b.limit - b.used, (i) => ["read_file", { path: `${b.used}-${i}` }, true]);
    assert.equal(spendTranche(b), "extended");
    assert.equal(b.limit, next);
  }
  spend(b, b.limit - b.used, (i) => ["read_file", { path: `last-${i}` }, true]);
  assert.equal(spendTranche(b), "paused");
  assert.deepEqual(b.pause, { reason: "ceiling", detail: "the ceiling of 2000 requests per turn" });
  assert.equal(budgetStopped(b), "Paused at budget (2000 requests; ceiling reached). Resume with resume_subagent or inject_subagent 'continue'.");
  resumeBudget(b);
  assert.deepEqual([b.limit, b.ceiling, b.wrapUp, b.pause, b.refused, b.calls.length, b.trancheStart], [2500, 4000, false, null, 0, 0, 2000]);
  // A partial last tranche: 300-request tranches end at the ceiling, not past it.
  const odd = newBudget(300);
  while (odd.limit < odd.ceiling) {
    spend(odd, odd.limit - odd.used, (i) => ["read_file", { path: `${odd.used}-${i}` }, true]);
    assert.equal(spendTranche(odd), "extended");
  }
  assert.equal(odd.limit, 2000);
});

test("the stop warning comes only when the stop is certain: a stalled tranche or the last one before the ceiling", () => {
  const progressing = newBudget(20);
  spend(progressing, 19, (i) => ["read_file", { path: `f${i}` }, true]);
  assert.equal(budgetWarning(progressing), null, "a progressing tranche will be extended: no warning");

  const stalled = newBudget(20);
  spend(stalled, 17, () => ["bash", { command: "make" }, false]);
  assert.equal(budgetWarning(stalled), null, "before 90% of the tranche");
  spend(stalled, 1, () => ["bash", { command: "make" }, false]);
  assert.equal(budgetWarning(stalled), "[budget notice] This agent has used 18 model requests and this stretch of work shows no progress (the same bash call 18 times). At 20 it will be paused and asked for a checkpoint unless that changes: stop repeating calls that fail or return the same thing, and change approach.");
  assert.equal(budgetWarning(stalled), null, "once per tranche");

  const last = newBudget(1000);
  spend(last, 1000, (i) => ["read_file", { path: `a${i}` }, true]);
  spendTranche(last);
  spend(last, 900, (i) => ["read_file", { path: `b${i}` }, true]);
  assert.equal(budgetWarning(last), "[budget notice] This agent has used 1900 of the 2000 model requests one turn may use. At 2000 it will be paused and asked for a checkpoint (what is done, what is next, the exact next step); the parent can resume it with its context. Keep working, and keep track of where you are.");

  const tiny = newBudget(5);
  spend(tiny, 5, () => ["bash", { command: "make" }, false]);
  assert.equal(budgetWarning(tiny), null, "tranches under 10 get no warning");
  for (const b of [progressing, stalled, last, tiny]) assert.ok(!/Wrap up/.test(budgetWarning(b) ?? ""));
});

test("countInStreamCall extends a progressing tranche, then refuses every call once paused", () => {
  const b = newBudget(3);
  for (let i = 0; i < 3; i++) { assert.equal(countInStreamCall(b), true); recordBudgetCall(b, "edit_file", { path: `f${i}` }, true); }
  assert.equal(countInStreamCall(b), true, "edits made: the fourth call opens a second tranche");
  assert.deepEqual([b.used, b.limit, b.notices.length], [4, 6, 1]);
  const stuck = newBudget(2);
  assert.equal(countInStreamCall(stuck), true);
  assert.equal(countInStreamCall(stuck), true);
  for (let i = 0; i <= BUDGET_GRACE_CALLS; i++) assert.equal(countInStreamCall(stuck), false);
  assert.deepEqual([stuck.used, stuck.wrapUp, stuck.pause?.reason], [2, true, "stalled"]);
  resumeBudget(stuck);
  assert.equal(countInStreamCall(stuck), true, "a resume admits calls again");
});

test("taskInfoLine shows the allowance, extensions and a budget pause; older records keep their wording", () => {
  const base = { roleSource: "inherited" as const, tools: "all" as const, requestLimit: 200 };
  assert.equal(taskInfoLine(null, { ...base, requestsUsed: 12 }), "Role: none (no role; this chat's model); all tools; requests 12/200.");
  assert.equal(taskInfoLine("builder", { ...base, roleSource: "call", requestsUsed: 450, requestAllowance: 600, requestCeiling: 2000 }),
    "Role: builder (named in the task call); all tools; requests 450/600 (extended from 200; ceiling 2000).");
  assert.equal(taskInfoLine(null, { ...base, requestsUsed: 201, budgetStopped: true, budgetPaused: true, budgetPauseReason: "stalled: x" }),
    "Role: none (no role; this chat's model); all tools; requests 201/200 (paused at budget).");
  assert.equal(taskInfoLine(null, { ...base, requestsUsed: 201, budgetStopped: true }), "Role: none (no role; this chat's model); all tools; requests 201/200 (budget used up).", "a record saved before budget pauses");
});

test("the harness guide describes tranches, extension, the ceiling and pause/resume only when task is offered", () => {
  const withTask = harnessContext(["task", "subagents", "resume_subagent", "inject_subagent", "pause_subagent"], []);
  assert.match(withTask, new RegExp(`up to ${REQUEST_CEILING} requests per turn`));
  assert.match(withTask, /Paused at budget \(N requests; stalled: <reason> \| ceiling reached\)/);
  assert.match(withTask, /resume_subagent, or inject_subagent with a message such as 'continue', resumes it with its full context and a fresh tranche/);
  assert.doesNotMatch(withTask, /final report|budget used up|Wrap up/);
  assert.doesNotMatch(harnessContext(["read_file"], []), /Paused at budget|tranche/);
});
