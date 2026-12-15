import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Thread, Turn } from "@apollo/protocol";
import { BackgroundJobs } from "../background-jobs.js";
import { Store } from "../store.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function setup(path = ":memory:") {
  const store = new Store(path);
  if (!store.getThread("home")) store.appendEvent({ type: "thread/created", thread: {
    id: "home", title: "Home", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/test",
    mode: "normal", autonomy: "low", status: "idle", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: null,
  } satisfies Thread });
  const calls: string[] = [], aborted: string[] = [];
  const jobs = new BackgroundJobs(store, { prompt(id) {
    calls.push(id);
    store.appendEvent({ type: "turn/started", turn: turn(id) });
    return "turn-" + id;
  }, abort(id) { aborted.push(id); } });
  return { store, jobs, calls, aborted, close() { jobs.close(); store.close(); } };
}
function turn(id: string): Turn {
  return { id: "turn-" + id, threadId: id, index: 0, status: "running", startedAt: new Date().toISOString(), endedAt: null, error: null };
}
const input = { key: "request-1", task: "work" };
test("handoff returns queued before execution, deduplicates intent, isolates home, completes once", async () => {
  const f = setup();
  try {
    f.store.updateThread("home", { queue: [{ id: "queued-home", text: "private home queue", createdAt: new Date().toISOString() }],
      summary: "home summary", compactedThroughSeq: 10, goal: { objective: "home objective", status: "active", tokenBudget: null, tokensUsed: 0, createdAt: new Date().toISOString() } });
    const job = f.jobs.start("assistant", "home", input);
    assert.equal(job.status, "queued");
    assert.deepEqual(f.calls, []);
    assert.equal(f.jobs.start("assistant", "home", input).id, job.id);
    await tick();
    assert.deepEqual(f.calls, [job.childThreadId]);
    assert.equal(f.store.snapshot("home").turns.length, 0);
    assert.equal(f.store.requireThread("home").status, "idle");
    assert.equal(f.store.requireThread(job.childThreadId).parentThreadId, "home");
    assert.equal(f.store.requireThread(job.childThreadId).queue, undefined);
    assert.equal(f.store.requireThread(job.childThreadId).summary, undefined);
    assert.equal(f.store.requireThread(job.childThreadId).goal, undefined);
    const t = { ...turn(job.childThreadId), status: "completed" as const, endedAt: new Date().toISOString() };
    f.store.appendEvent({ type: "turn/ended", turn: t });
    f.store.appendEvent({ type: "turn/ended", turn: t });
    assert.equal(f.jobs.list("assistant", "home")[0].status, "done");
    const completions = f.store.threadEvents("home").filter(e => e.event.type === "background/updated" && e.event.job.status === "done");
    assert.equal(completions.length, 1);
    assert.equal(f.jobs.cancel("assistant", "home", job.id).status, "done");
    assert.deepEqual(f.aborted, []);
  } finally { f.close(); }
});

test("durable queued intent resumes after reopening SQLite, interrupted running work fails honestly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-bg-"));
  const path = join(dir, "state.db");
  let f = setup(path);
  try {
    const job = f.jobs.start("assistant", "home", input);
    f.close();
    f = setup(path);
    f.jobs.recover();
    await tick();
    assert.deepEqual(f.calls, [job.childThreadId]);
    f.close();
    f = setup(path);
    f.jobs.recover();
    await tick();
    const recovered = f.jobs.list("assistant", "home")[0];
    assert.equal(recovered.status, "failed");
    assert.match(recovered.error!, /avoid repeating side effects/);
    assert.deepEqual(f.calls, []);
    assert.equal(f.jobs.start("assistant", "home", input).id, job.id);
  } finally { f.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("restart reconciles a persisted completed turn and never duplicates completion", async () => {
  const f = setup();
  try {
    const job = f.jobs.start("assistant", "home", input);
    await tick();
    f.jobs.close();
    f.store.appendEvent({ type: "turn/ended", turn: { ...turn(job.childThreadId), status: "completed", endedAt: new Date().toISOString() } });
    const followup: Turn = { ...turn(job.childThreadId), id: "recovered-followup", index: 1 };
    f.store.appendEvent({ type: "turn/started", turn: followup });
    f.store.appendEvent({ type: "turn/ended", turn: { ...followup, status: "error", error: "follow-up failed" } });
    const recovered = new BackgroundJobs(f.store, { prompt() { assert.fail("must not replay"); }, abort() {} });
    try {
      recovered.recover();
      recovered.recover();
      assert.equal(recovered.list("assistant", "home")[0].status, "failed");
      assert.equal(recovered.list("assistant", "home")[0].turnId, "recovered-followup");
      assert.equal(recovered.list("assistant", "home")[0].error, "follow-up failed");
      assert.equal(f.store.threadEvents("home").filter(e => e.event.type === "background/updated" && e.event.job.status === "failed").length, 1);
    } finally { recovered.close(); }
  } finally { f.close(); }
});

test("queued and running cancellation suppress late completion; job access is scoped", async () => {
  const f = setup();
  try {
    const j = f.jobs.start("assistant", "home", input);
    assert.throws(() => f.jobs.cancel("other", "home", j.id), /not found/);
    assert.deepEqual(f.jobs.list("other", "home"), []);
    f.jobs.cancel("assistant", "home", j.id);
    await tick();
    assert.deepEqual(f.calls, []);
    const running = f.jobs.start("assistant", "home", { ...input, key: "second" });
    await tick();
    f.jobs.cancel("assistant", "home", running.id);
    f.store.appendEvent({ type: "turn/ended", turn: { ...turn(running.childThreadId), status: "completed" } });
    assert.equal(f.jobs.list("assistant", "home")[1].status, "cancelled");
    assert.ok(f.aborted.includes(running.childThreadId));
  } finally { f.close(); }
});

test("provider startup failure and abort failure remain explicit", async () => {
  const f = setup();
  f.jobs.close();
  const jobs = new BackgroundJobs(f.store, { prompt() { throw new Error("provider offline"); }, abort() { throw new Error("abort unavailable"); } });
  try {
    jobs.start("assistant", "home", input);
    await tick();
    assert.equal(jobs.list("assistant", "home")[0].error, "provider offline");
    const j = jobs.start("assistant", "home", { ...input, key: "second" });
    assert.throws(() => jobs.cancel("assistant", "home", j.id), /abort unavailable/);
    assert.equal(jobs.list("assistant", "home")[1].status, "queued");
  } finally { jobs.close(); f.close(); }
});

test("approval waiting resolves back to running and deleted child cancels", async () => {
  const f = setup();
  try {
    const j = f.jobs.start("assistant", "home", input);
    await tick();
    f.store.appendEvent({ type: "approval/requested", request: {
      id: "approval", requestId: "req", threadId: j.childThreadId, turnId: "turn-" + j.childThreadId, kind: "approval_request",
      toolCallId: "call", tier: "write", createdAt: new Date().toISOString(), title: "Approve", toolName: "bash", content: [], decision: null, expiresAt: new Date(Date.now() + 60000).toISOString(),
    } });
    assert.equal(f.jobs.list("assistant", "home")[0].status, "waiting");
    f.store.appendEvent({ type: "approval/resolved", threadId: j.childThreadId, requestId: "req", decision: "deny" });
    assert.equal(f.jobs.list("assistant", "home")[0].status, "running");
    f.store.appendEvent({ type: "thread/deleted", threadId: j.childThreadId });
    assert.equal(f.jobs.list("assistant", "home")[0].status, "cancelled");
  } finally { f.close(); }
});

test("rejects malformed input and accepts large batches", () => {
  const f = setup();
  try {
    assert.throws(() => f.jobs.start("assistant", "home", { key: "", task: "x" }), /needs key/);
    for (let n = 0; n < 32; n++) f.jobs.start("assistant", "home", { ...input, key: String(n) });
    assert.equal(f.jobs.list("assistant", "home").length, 32);
  } finally { f.close(); }
});

test("job intent and replay event roll back together when event persistence fails", async () => {
  const f = setup();
  try {
    f.store.db.exec("CREATE TEMP TRIGGER fail_job_event BEFORE INSERT ON events WHEN json_extract(NEW.json, '$.type') = 'background/updated' BEGIN SELECT RAISE(ABORT, 'disk failure'); END");
    assert.throws(() => f.jobs.start("assistant", "home", input), /disk failure/);
    assert.deepEqual(f.jobs.list("assistant", "home"), []);
    await tick();
    assert.deepEqual(f.calls, []);
    f.store.db.exec("DROP TRIGGER fail_job_event");
    assert.equal(f.jobs.start("assistant", "home", input).status, "queued");
  } finally { f.close(); }
});

test("synchronous completion cannot be overwritten by running; final summary is durable", async () => {
  const f = setup();
  f.jobs.close();
  const jobs = new BackgroundJobs(f.store, { prompt(id) {
    const t = turn(id);
    f.store.appendEvent({ type: "turn/started", turn: t });
    f.store.appendEvent({ type: "item/completed", item: {
      id: "answer", threadId: id, turnId: t.id, kind: "assistant_message", complete: true, text: "finished work", createdAt: new Date().toISOString(),
    } });
    f.store.appendEvent({ type: "turn/ended", turn: { ...t, status: "completed", endedAt: new Date().toISOString() } });
    return t.id;
  }, abort() {} });
  try {
    jobs.start("assistant", "home", input);
    await tick();
    const result = jobs.list("assistant", "home")[0];
    assert.equal(result.status, "done");
    assert.equal(result.summary, "finished work");
    assert.equal(result.turnId, "turn-" + result.childThreadId);
    const replay = f.store.replay(0, "home").events.filter(e => e.event.type === "background/updated");
    const last = replay.at(-1)?.event;
    assert.equal(last?.type === "background/updated" && last.job.summary, "finished work");
  } finally { jobs.close(); f.close(); }
});

for (const cancel of [false, true]) test(`background settlement follows newest turn${cancel ? " without resurrecting cancellation" : " exactly once"}`, async () => {
  const f = setup();
  f.jobs.close();
  const idle = Promise.withResolvers<void>();
  let waits = 0;
  const jobs = new BackgroundJobs(f.store, {
    prompt(id) {
      const first = turn(id);
      f.store.appendEvent({ type: "turn/started", turn: first });
      f.store.appendEvent({ type: "turn/ended", turn: { ...first, status: "completed" } });
      f.store.appendEvent({ type: "turn/started", turn: { ...first, id: "followup", index: 1 } });
      return first.id;
    }, abort() {}, whenIdle() { waits++; return idle.promise; },
  });
  try {
    const job = jobs.start("assistant", "home", input);
    await tick();
    assert.equal(jobs.list("assistant", "home")[0].status, "running");
    if (cancel) jobs.cancel("assistant", "home", job.id);
    const last: Turn = { ...turn(job.childThreadId), id: "followup", index: 1, status: "completed" };
    f.store.appendEvent({ type: "item/completed", item: { id: "final", threadId: job.childThreadId, turnId: last.id,
      kind: "assistant_message", complete: true, text: "follow-up answer", createdAt: new Date().toISOString() } });
    f.store.appendEvent({ type: "turn/ended", turn: last });
    f.store.appendEvent({ type: "turn/ended", turn: last });
    // A stale event must not replace the newest terminal turn.
    f.store.appendEvent({ type: "turn/ended", turn: { ...turn(job.childThreadId), status: "completed" } });
    idle.resolve();
    await tick();
    const result = jobs.list("assistant", "home")[0];
    assert.equal(waits, 1);
    assert.equal(result.status, cancel ? "cancelled" : "done");
    if (!cancel) {
      assert.equal(result.turnId, "followup");
      assert.equal(result.summary, "follow-up answer");
    }
    assert.equal(f.store.threadEvents("home").filter(e => e.event.type === "background/updated" && ["done", "cancelled"].includes(e.event.job.status)).length, 1);
  } finally { jobs.close(); f.close(); }
});
