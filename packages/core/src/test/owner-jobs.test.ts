import assert from "node:assert/strict";
import { test } from "node:test";
import type { Thread, NoticeItem } from "@apollo/protocol";
import { Store } from "../store.js";
import { OwnerJobs, planDelivery } from "../owner-jobs.js";

function setup() {
  const store = new Store(":memory:");
  const at = new Date().toISOString();
  const thread: Thread = { id: "owner", title: "", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  let notifications = 0;
  const jobs = new OwnerJobs(store, () => notifications++);
  return { store, jobs, notifications: () => notifications };
}
test("owner completion is isolated, acknowledged atomically and duplicate-safe", async () => {
  const { store, jobs, notifications } = setup();
  const id = jobs.start("owner", "turn", async () => "result");
  await jobs.settle("owner");
  assert.equal(notifications(), 1);
  assert.equal(jobs.complete(id, "duplicate"), false);
  assert.equal(jobs.list("other").length, 0);
  jobs.acknowledge("owner", (job, ack) => {
    const item: NoticeItem = { id: job.id, threadId: "owner", turnId: "turn", createdAt: new Date().toISOString(), kind: "notice", level: "info", text: job.output };
    store.appendEvent({ type: "item/completed", item }, ack);
  });
  assert.equal(jobs.list("owner")[0].status, "acknowledged");
  assert.equal(store.items("owner")[0].kind, "notice");
  assert.equal(jobs.acknowledge("owner", () => assert.fail("duplicate delivery")), 0);
  const restarted = new OwnerJobs(store, () => assert.fail("restart must not execute"));
  assert.equal(restarted.list("owner")[0].status, "acknowledged");
  store.close();
});
test("Stop invalidates ready and running generations, including late completion", async () => {
  const { store, jobs, notifications } = setup();
  const pending = Promise.withResolvers<string>();
  let signal: AbortSignal | undefined;
  const id = jobs.start("owner", "turn", async s => { signal = s; return pending.promise; });
  await Promise.resolve();
  jobs.cancel("owner");
  assert.ok(signal?.aborted);
  pending.resolve("late");
  await jobs.settle("owner");
  assert.equal(jobs.complete(id, "later"), false);
  assert.equal(notifications(), 0);
  const next = jobs.start("owner", "next", async () => "new");
  await jobs.settle("owner");
  assert.equal(jobs.list("owner").find(j => j.id === next)?.generation, 1);
  jobs.cancel("owner");
  assert.equal(jobs.list("owner").find(j => j.id === next)?.status, "cancelled");
  store.close();
});
test("restart tells the owner its agent was stopped, and never replays the producer", async () => {
  const { store, jobs } = setup();
  const wait = Promise.withResolvers<string>();
  jobs.start("owner", "turn", () => wait.promise);
  await Promise.resolve();
  const restarted = new OwnerJobs(store, () => assert.fail("no replay"));
  assert.equal(restarted.list("owner")[0].status, "ready", "delivered so the parent hears about it");
  assert.match(restarted.list("owner")[0].output, /Apollo restarted while this agent was running/);
  wait.resolve("late old-process result");
  await jobs.settle("owner");
  assert.match(restarted.list("owner")[0].output, /Apollo restarted/, "a late old-process result cannot overwrite it");
  store.close();
});
test("an agent the update restart resumed: its parent's note says so instead of asking for a resume", async () => {
  const { store, jobs } = setup();
  const id = jobs.start("owner", "turn", () => new Promise<string>(() => {}));
  jobs.setMeta(id, { childThreadId: "kid", title: "LENS-EUCLID" });
  const other = jobs.start("owner", "turn", () => new Promise<string>(() => {}));
  jobs.setMeta(other, { childThreadId: "kid2" });
  await Promise.resolve();
  const restarted = new OwnerJobs(store, () => {});
  assert.equal(restarted.markResumed(["kid"]), 1);
  const out = (job: string) => restarted.list("owner").find(j => j.id === job)!.output;
  assert.match(out(id), /resumed it automatically; it reports here when it finishes\. Do not resume or start it again/);
  assert.match(out(other), /^Apollo restarted while this agent was running/, "an agent not resumed keeps the stopped note");
  assert.equal(restarted.markResumed(["kid"]), 0, "only once");
  store.close();
});
test("failed transcript insertion leaves inbox ready and retryable", async () => {
  const { store, jobs } = setup();
  jobs.start("owner", "turn", async () => "result");
  await jobs.settle("owner");
  assert.throws(() => jobs.acknowledge("owner", () => { throw new Error("write failed"); }));
  assert.equal(jobs.list("owner")[0].status, "ready");
  store.close();
});

test("detached launches continue past both running and ready batches", async () => {
  const { store, jobs } = setup();
  for (let batch = 1; batch <= 2; batch++) {
    for (let i = 0; i < 32; i++) jobs.start("owner", "turn", async () => "done");
    assert.equal(jobs.list("owner").filter(j => j.status === "running").length, 32);
    await jobs.settle("owner");
    assert.equal(jobs.list("owner").filter(j => j.status === "ready").length, batch * 32);
  }
  store.close();
});

test("a failed detached producer reports the child's own error, not a generic sentence", async () => {
  const { store, jobs } = setup();
  // A real child thread whose last turn died on a provider quota, exactly as the owner's screenshot showed.
  const at = new Date().toISOString();
  const child: Thread = { id: "child-1", title: "5E mid-Atlantic sonar", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "owner", lineageKind: "subagent" } as Thread;
  store.appendEvent({ type: "thread/created", thread: child });
  store.appendEvent({ type: "turn/started", turn: { id: "t1", threadId: "child-1", index: 0, status: "running", startedAt: at } as never });
  store.appendEvent({ type: "turn/ended", turn: { id: "t1", threadId: "child-1", index: 0, status: "error", error: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 39m48s.", startedAt: at, endedAt: at } as never });
  const err = Object.assign(new Error("provider refused"), { childThreadId: "child-1" });
  jobs.start("owner", "turn", async () => { throw err; });
  await jobs.settle("owner");
  const out = jobs.list("owner")[0].output;
  assert.match(out, /Individual quota reached/);
  assert.match(out, /5E mid-Atlantic sonar/);
  assert.match(out, /child-1/);
  assert.doesNotMatch(out, /^Detached task failed; inspect the child transcript before retrying\.$/);
  store.close();
});

test("a failure with no child thread still states the reason thrown", async () => {
  const { store, jobs } = setup();
  jobs.start("owner", "turn", async () => { throw new Error("model not available"); });
  await jobs.settle("owner");
  assert.match(jobs.list("owner")[0].output, /model not available/);
  store.close();
});

test("finished detached results are not held forever by a sibling that never settles", () => {
  const now = Date.parse("2026-12-14T07:20:00Z");
  const job = (over: Partial<{ status: string; readyAt: string; startedAt: string }>) => ({
    id: Math.random().toString(16).slice(2), ownerId: "o", turnId: "turn-1", generation: 0,
    output: "", ...over,
  }) as never;
  // The live case: five lanes finished at 07:15-07:18, two siblings never reported, and the parent was never woken.
  const ready = ["2026-12-14T07:15:16Z", "2026-12-14T07:15:45Z", "2026-12-14T07:16:10Z", "2026-12-14T07:16:24Z", "2026-12-14T07:16:58Z"]
    .map(readyAt => job({ status: "ready", readyAt, startedAt: "2026-12-14T07:11:00Z" }));
  const zombie = job({ status: "running", startedAt: "2026-12-14T07:11:00Z" });
  const plan = planDelivery([...ready, zombie], now);
  assert.equal(plan.lagging.length, 1, "the stubborn sibling is given up on");
  assert.equal(plan.holding.length, 0, "nothing holds the finished results back");
  assert.equal(plan.ready.length, 5);

  // Siblings that are genuinely recent still coalesce into one delivery.
  const fresh = job({ status: "running", startedAt: "2026-12-14T07:19:50Z" });
  const early = planDelivery([job({ status: "ready", readyAt: "2026-12-14T07:19:40Z", startedAt: "2026-12-14T07:19:00Z" }), fresh], now);
  assert.equal(early.lagging.length, 0);
  assert.equal(early.holding.length, 1, "a live sibling is waited for");

  // A long wait alone is enough, even when the sibling looks recent.
  const late = planDelivery([job({ status: "ready", readyAt: "2026-12-14T07:15:00Z", startedAt: "2026-12-14T07:14:00Z" }), fresh], now);
  assert.equal(late.lagging.length, 1, "past the deadline the laggard is named");
});

test("a ready result written before the bound existed is treated as long overdue", () => {
  const now = Date.parse("2026-12-14T07:20:00Z");
  const legacy = { id: "a", ownerId: "o", turnId: "t", generation: 0, status: "ready", output: "" } as never;
  const running = { id: "b", ownerId: "o", turnId: "t", generation: 0, status: "running", output: "" } as never;
  const plan = planDelivery([legacy, running], now);
  assert.equal(plan.lagging.length, 1);
});
