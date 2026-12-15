import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, Thread, ThreadId, Turn, TurnId, TurnStatus } from "@apollo/protocol";
import { RpcError, Store } from "../store.js";
import { listSubagents, MAX_SUBAGENT_RESULT, SubagentCoordinator, type SubagentRunner } from "../subagents.js";

const at = "2026-01-01T00:00:00.000Z";

/** Emits the same events an `Agent` turn does; the test decides when and how each turn ends. */
class FakeRunner implements SubagentRunner {
  prompts: { threadId: ThreadId; text: string }[] = [];
  aborted: ThreadId[] = [];
  fail: Error | null = null;
  private turns = new Map<ThreadId, Turn>();

  constructor(private store: Store) {}

  prompt(threadId: ThreadId, text: string): TurnId {
    if (this.fail) throw this.fail;
    this.prompts.push({ threadId, text });
    const turn: Turn = { id: `turn-${threadId}`, threadId, index: 0, status: "running", startedAt: at, endedAt: null, error: null };
    this.turns.set(threadId, turn);
    this.store.appendEvent({ type: "turn/started", turn });
    const user: Item = { id: `u-${threadId}`, threadId, turnId: turn.id, createdAt: at, kind: "user_message", text };
    this.store.appendEvent({ type: "item/completed", item: user });
    this.store.updateThread(threadId, { status: "running" });
    return turn.id;
  }

  finish(threadId: ThreadId, texts: string[], status: TurnStatus = "completed", error: string | null = null): void {
    const turn = this.turns.get(threadId);
    assert.ok(turn, `no turn for ${threadId}`);
    this.turns.delete(threadId);
    texts.forEach((text, i) => {
      const item: Item = { id: `a${i}-${threadId}`, threadId, turnId: turn.id, createdAt: at, kind: "assistant_message", text, complete: true };
      this.store.appendEvent({ type: "item/completed", item });
    });
    this.store.appendEvent({ type: "turn/ended", turn: { ...turn, status, endedAt: at, error } });
    this.store.updateThread(threadId, { status: "idle" });
  }

  abort(threadId: ThreadId): void {
    this.aborted.push(threadId);
    if (this.turns.has(threadId)) this.finish(threadId, [], "aborted");
  }
}

function setup(depth?: number) {
  const store = new Store(":memory:");
  const parent: Thread = {
    id: "parent",
    title: "p",
    projectRoot: "/repo",
    projectLabel: "repo",
    connectionId: "local",
    model: "fake/parent",
    mode: "orchestrate",
    autonomy: "medium",
    status: "running",
    createdAt: at,
    updatedAt: at,
    usage: null,
    ...(depth === undefined ? {} : { depth }),
  };
  store.appendEvent({ type: "thread/created", thread: parent });
  store.appendEvent({ type: "turn/started", turn: { id: "pturn", threadId: parent.id, index: 0, status: "running", startedAt: at, endedAt: null, error: null } });
  const runner = new FakeRunner(store);
  return { store, runner, coord: new SubagentCoordinator(store, runner) };
}

const isCode = (code: string) => (e: unknown) => e instanceof RpcError && e.code === code;

test("spawns a linked, isolated child and returns its bounded final answer", async () => {
  const { store, runner, coord } = setup();
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "  audit the parser\nthoroughly  " });
  assert.equal(runner.prompts.length, 1);
  const childId = runner.prompts[0].threadId;
  assert.equal(runner.prompts[0].text, "audit the parser\nthoroughly");

  const child = store.requireThread(childId);
  assert.equal(child.parentThreadId, "parent");
  assert.equal(child.depth, 1);
  assert.equal(child.title, "Subagent: audit the parser");
  assert.deepEqual(
    [child.projectRoot, child.projectLabel, child.connectionId, child.model, child.autonomy, child.mode, child.status],
    ["/repo", "repo", "local", "fake/parent", "medium", "normal", "running"],
  );
  assert.deepEqual(listSubagents(store, "parent").map((t) => t.id), [childId]);
  assert.deepEqual(listSubagents(store, childId), []);

  runner.finish(childId, ["working on it", "x".repeat(MAX_SUBAGENT_RESULT + 100)]);
  const result = await pending;
  assert.equal(result.threadId, childId);
  assert.equal(result.turnId, `turn-${childId}`);
  assert.equal(result.status, "completed");
  assert.equal(result.error, null);
  assert.ok(result.text.startsWith("x".repeat(MAX_SUBAGENT_RESULT)));
  assert.match(result.text, /\[truncated 100 chars\]$/);
  assert.equal(store.requireThread(childId).status, "idle");
});

test("model override and error status pass through", async () => {
  const { store, runner, coord } = setup();
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "t", title: "Named", model: "fake/small" });
  const childId = runner.prompts[0].threadId;
  assert.equal(store.requireThread(childId).model, "fake/small");
  assert.equal(store.requireThread(childId).title, "Named");
  runner.finish(childId, ["partial"], "error", "provider down");
  assert.deepEqual(await pending, { threadId: childId, turnId: `turn-${childId}`, status: "error", text: "partial", error: "provider down" });
});

test("depth cap allows two levels and rejects a third without creating a thread", async () => {
  const { store, runner, coord } = setup(1);
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "level two" });
  const childId = runner.prompts[0].threadId;
  assert.equal(store.requireThread(childId).depth, 2);
  runner.finish(childId, ["ok"]);
  await pending;

  const deep = setup(2);
  await assert.rejects(deep.coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "level three" }), isCode("invalid_params"));
  assert.equal(deep.store.listThreads().length, 1);
  assert.equal(deep.runner.prompts.length, 0);
});

test("rejects empty tasks, unknown parents and non-running parent turns", async () => {
  const { store, runner, coord } = setup();
  await assert.rejects(coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "   " }), isCode("invalid_params"));
  await assert.rejects(coord.spawn({ parentThreadId: "nope", parentTurnId: "pturn", task: "t" }), isCode("not_found"));
  await assert.rejects(coord.spawn({ parentThreadId: "parent", parentTurnId: "other", task: "t" }), isCode("invalid_params"));
  store.appendEvent({ type: "turn/ended", turn: { id: "pturn", threadId: "parent", index: 0, status: "completed", startedAt: at, endedAt: at, error: null } });
  await assert.rejects(coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "t" }), isCode("invalid_params"));
  assert.equal(store.listThreads().length, 1);
  assert.equal(runner.prompts.length, 0);
});

test("aborting the parent signal aborts the child turn", async () => {
  const { store, runner, coord } = setup();
  const ctrl = new AbortController();
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "long job", signal: ctrl.signal });
  const childId = runner.prompts[0].threadId;
  ctrl.abort();
  const result = await pending;
  assert.deepEqual(runner.aborted, [childId]);
  assert.equal(result.status, "aborted");
  assert.equal(result.text, "");
  assert.equal(store.requireThread(childId).status, "idle");

  await assert.rejects(coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "late", signal: ctrl.signal }), { name: "AbortError" });
  assert.equal(listSubagents(store, "parent").length, 1);
});

test("deleting the child thread settles the spawn as aborted", async () => {
  const { store, runner, coord } = setup();
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "t" });
  const childId = runner.prompts[0].threadId;
  store.appendEvent({ type: "thread/deleted", threadId: childId });
  assert.deepEqual(await pending, { threadId: childId, turnId: `turn-${childId}`, status: "aborted", text: "", error: "subagent thread deleted" });
});

test("supports a large concurrent swarm and further launches as children finish", async () => {
  const { runner, coord } = setup();
  const pending = Array.from({ length: 32 }, (_, i) => coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: `job ${i}` }));
  assert.equal(runner.prompts.length, 32);
  runner.finish(runner.prompts[0].threadId, ["done 0"]);
  assert.equal((await pending[0]).text, "done 0");

  const extra = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "fits now" });
  for (const { threadId } of runner.prompts.slice(1)) runner.finish(threadId, ["done"]);
  const results = await Promise.all([...pending.slice(1), extra]);
  assert.equal(results.length, 32);
  assert.ok(results.every((r) => r.status === "completed"));
});

test("a launch failure marks the child thread as errored and rethrows", async () => {
  const { store, runner, coord } = setup();
  runner.fail = new RpcError("session_busy", "busy");
  await assert.rejects(coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "t" }), isCode("session_busy"));
  const [child] = listSubagents(store, "parent");
  assert.equal(child.status, "error");
});

for (const cancel of [false, true]) test(`child waits for follow-up settlement${cancel ? " with parent cancellation" : ""}`, async () => {
  const { store, runner } = setup();
  const idle = Promise.withResolvers<void>();
  const coord = new SubagentCoordinator(store, {
    prompt: (id, text) => runner.prompt(id, text), abort: id => runner.abort(id), whenIdle: () => idle.promise,
  });
  const ctrl = new AbortController();
  let settled = false;
  const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "work", signal: ctrl.signal })
    .then(result => { settled = true; return result; });
  const id = runner.prompts[0].threadId;
  runner.finish(id, ["first answer"]);
  const followup: Turn = { id: "followup", threadId: id, index: 1, status: "running", startedAt: at, endedAt: null, error: null };
  store.appendEvent({ type: "turn/started", turn: followup });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  if (cancel) ctrl.abort();
  store.appendEvent({ type: "item/completed", item: { id: "final", threadId: id, turnId: followup.id, kind: "assistant_message", text: "final answer", complete: true, createdAt: at } });
  store.appendEvent({ type: "turn/ended", turn: { ...followup, status: "completed", endedAt: at } });
  idle.resolve();
  const result = await pending;
  assert.equal(result.turnId, followup.id);
  assert.equal(result.text, "final answer");
  assert.equal(result.status, cancel ? "aborted" : "completed");
  assert.deepEqual(runner.aborted, cancel ? [id] : []);
});

test("subagents inherit only an explicitly configured parent's chain with the inherited primary", async () => {
  const { store, runner, coord } = setup();
  const chain = [{ model: "fake/alternative", thinking: "low" as const }];
  try {
    for (const mode of ["legacy", "configured", "override"]) {
      if (mode === "configured") store.updateThread("parent", { fallbackChain_v1: chain });
      const pending = coord.spawn({ parentThreadId: "parent", parentTurnId: "pturn", task: "t", ...(mode === "override" ? { model: "fake/small" } : {}) });
      const childId = runner.prompts.at(-1)!.threadId;
      assert.deepEqual(store.requireThread(childId).fallbackChain_v1, mode === "configured" ? chain : undefined);
      runner.finish(childId, ["done"]); await pending;
    }
  } finally { store.close(); }
});
