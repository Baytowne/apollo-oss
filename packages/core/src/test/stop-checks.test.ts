import assert from "node:assert/strict";
import { test } from "node:test";
import type { Provider, ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { checkUnexpectedStop, parseUnexpectedStopDecision, runStopHook, type UnexpectedStopInput } from "../stop-checks.js";

const input = (finalText = "I'll run the tests now."): UnexpectedStopInput => ({
  finalText, finishReason: "stop", hadToolCalls: false,
  authorizedWork: [{ id: "tests", description: "Run the existing test suite now." }],
});
const decision = (i = input()) => JSON.stringify({ decision: "continue", evidence: i.finalText, workId: "tests" });
const stop = JSON.stringify({ decision: "stop", evidence: "", workId: "" });
const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };
function fake(script: (req: ProviderRequest) => AsyncIterable<ProviderEvent>): Provider {
  return { listModels: async () => [], stream: script };
}
function reply(text: string): Provider {
  return fake(async function* () { yield { type: "text", text }; yield done; });
}

test("one tool-free request with exact evidence and authorized work", async () => {
  let calls = 0;
  const result = await checkUnexpectedStop(fake(async function* (req) {
    calls++;
    assert.equal(req.model, "fake/model");
    assert.deepEqual(req.tools, []);
    assert.ok(req.signal);
    assert.deepEqual(JSON.parse(req.messages[1].content), input());
    yield { type: "text", text: decision().slice(0, 20) };
    yield { type: "text", text: decision().slice(20) };
    yield done;
  }), "fake/model", input());
  assert.deepEqual(result, { continue: true, evidence: input().finalText, workId: "tests" });
  assert.equal(calls, 1);
});

test("strict parser rejects malformed, invented, partial and extra-field decisions", () => {
  for (const text of [
    "true", "null", "[]", "{}", `\`\`\`json\n${decision()}\n\`\`\``,
    JSON.stringify({ decision: "continue", evidence: "I'll run tests.", workId: "tests" }),
    JSON.stringify({ decision: "continue", evidence: input().finalText, workId: "deploy" }),
    JSON.stringify({ decision: "continue", evidence: input().finalText, workId: "tests", reason: "yes" }),
    JSON.stringify({ decision: "stop", evidence: "something", workId: "" }),
  ]) assert.throws(() => parseUnexpectedStopDecision(text, input()), text);
  assert.deepEqual(parseUnexpectedStopDecision(stop, input()), { continue: false });
});

test("conservative corpus: questions, blockers, offers, completion, quoted promises and vague status never continue", async () => {
  const corpus = [
    "Should I run tests?", "I can run tests.", "Tests passed.", "Working on it.",
    "I need credentials.", "I'll run the tests if you approve.",
    "I'll run the tests tomorrow.", "I've completed the task.",
    "The fix is done. I'll run the tests now.", 'The example says: "I will run tests."',
    "> I'll run the tests now.", "I'll run the tests now. Is that okay?",
    "I'll run the tests now, but I need permission.", "I will explain how you can run tests.",
  ];
  for (const text of corpus) {
    const i = input(text);
    const result = await checkUnexpectedStop(reply(decision(i)), "fake", i);
    assert.equal(result.continue, false, text);
    assert.ok(result.warning, text);
    assert.deepEqual(await checkUnexpectedStop(reply(stop), "fake", i), { continue: false });
  }
});

test("non-candidates do not call the provider", async () => {
  let calls = 0;
  const provider = fake(async function* () { calls++; yield done; });
  for (const i of [
    { ...input(), finishReason: "length" }, { ...input(), hadToolCalls: true },
    { ...input(), authorizedWork: [] }, input(" "),
  ]) assert.deepEqual(await checkUnexpectedStop(provider, "fake", i), { continue: false });
  assert.equal(calls, 0);
});

test("bad provider streams fail closed visibly without echoing errors", async () => {
  const scripts: Array<(req: ProviderRequest) => AsyncIterable<ProviderEvent>> = [
    async function* () { throw new Error("secret-token"); },
    async function* () { yield { type: "error", message: "secret-token", retryable: true }; },
    async function* () { yield { type: "tool_call", id: "1", name: "bash", arguments: "{}" }; },
    async function* () { yield { type: "tool_request", id: "1", name: "bash", arguments: "{}" }; },
    async function* () { yield { type: "text", text: decision() }; },
    async function* () { yield { type: "text", text: decision() }; yield { ...done, finishReason: "length" }; },
    async function* () { yield { type: "text", text: "x".repeat(4097) }; yield done; },
    async function* () { yield { type: "text", text: decision() }; yield done; yield done; },
  ];
  for (const script of scripts) {
    const result = await checkUnexpectedStop(fake(script), "fake", input());
    assert.equal(result.continue, false);
    assert.ok(result.warning);
    assert.doesNotMatch(result.warning!, /secret-token/);
  }
});

test("provider timeout bounds a stream ignoring abort; late reply cannot continue", async () => {
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const provider = fake(async function* (req) {
    signal = req.signal;
    await new Promise<void>((resolve) => { release = resolve; });
    yield { type: "text", text: decision() };
    yield done;
  });
  const result = await checkUnexpectedStop(provider, "fake", input(), { timeoutMs: 10 });
  assert.equal(result.continue, false);
  assert.match(result.warning!, /timed out/);
  assert.ok(signal?.aborted);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("hooks: pass, continuation, sync/async failures and invalid results", async () => {
  assert.deepEqual(await runStopHook(async () => {}), { continue: false });
  assert.deepEqual(await runStopHook(async () => ({ continue: true, reason: "run tests" })), { continue: true, reason: "run tests" });
  for (const hook of [
    () => { throw new Error("secret-token"); },
    async () => { throw new Error("secret-token"); },
    async () => ({ continue: true }),
  ]) {
    const result = await runStopHook(hook);
    assert.equal(result.continue, false);
    assert.ok(result.warning);
    assert.doesNotMatch(result.warning!, /secret-token/);
  }
});

test("hook timeout aborts signal and handles late rejection", async () => {
  let signal: AbortSignal | undefined;
  let reject!: (error: Error) => void;
  const result = await runStopHook((s) => {
    signal = s;
    return new Promise((_, r) => { reject = r; });
  }, { timeoutMs: 10 });
  assert.equal(result.continue, false);
  assert.match(result.warning!, /timed out/);
  assert.ok(signal?.aborted);
  reject(new Error("late"));
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("parent abort and pre-abort prevent stale hook and classifier results", async () => {
  const ctrl = new AbortController();
  const pending = runStopHook(async (signal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { continue: true, reason: "late" };
  }, { signal: ctrl.signal });
  await Promise.resolve();
  ctrl.abort();
  assert.equal((await pending).continue, false);
  let called = false;
  const result = await runStopHook(async () => { called = true; }, { signal: ctrl.signal });
  assert.equal(called, false);
  assert.match(result.warning!, /aborted/);
  const checked = await checkUnexpectedStop(reply(decision()), "fake", input(), { signal: ctrl.signal });
  assert.equal(checked.continue, false);
  assert.match(checked.warning!, /aborted/);
});

test("input bounds and invalid time budgets are visible failures", async () => {
  for (const timeoutMs of [0, -1, Infinity, NaN, 60_001]) {
    assert.ok((await runStopHook(async () => {}, { timeoutMs })).warning);
  }
  for (const i of [input("x".repeat(8001)), { ...input(), authorizedWork: [...input().authorizedWork, ...input().authorizedWork] }]) {
    const result = await checkUnexpectedStop(reply(decision()), "fake", i);
    assert.equal(result.continue, false);
    assert.ok(result.warning);
  }
});
