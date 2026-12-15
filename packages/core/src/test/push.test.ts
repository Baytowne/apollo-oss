import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EventEnvelope } from "@apollo/protocol";
import { startPushDelivery } from "../push.js";
import { Store } from "../store.js";

function ended(id: string) {
  const at = "2026-01-01T00:00:00Z";
  return { type: "run/settled" as const, needsInput: false, turn: { id, threadId: "th", index: 0, status: "completed" as const, startedAt: at, endedAt: at, error: null } };
}

function eventSeq(params: unknown): number {
  assert.ok(params && typeof params === "object" && "envelope" in params);
  const envelope = params.envelope;
  assert.ok(envelope && typeof envelope === "object" && "seq" in envelope && typeof envelope.seq === "number");
  return envelope.seq;
}

async function waitForCheckpoint(store: Store, seq: number, key = "event-sink:lastSeq"): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (store.getKv(key) === String(seq)) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  assert.fail(`push cursor never acknowledged event ${seq}`);
}

test("phone events resume a failed committed event after restart, then checkpoint without replaying a success", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-phone-replay-"));
  const path = join(home, "core.db");
  try {
    const first = new Store(path);
    const attempted = Promise.withResolvers<void>();
    let attempts = 0;
    const stop = startPushDelivery(first, { callRpc: async () => { attempts++; attempted.resolve(); throw new Error("backend unavailable"); } }, () => {}, 10);
    const event = first.appendEvent(ended("turn-1"));
    await attempted.promise;
    stop();
    first.close();

    const second = new Store(path);
    const delivered = Promise.withResolvers<void>();
    const seen: number[] = [];
    const stopSecond = startPushDelivery(second, { callRpc: async (_method, params) => {
      const seq = eventSeq(params);
      seen.push(seq);
      delivered.resolve();
      return { ok: true };
    } }, () => {}, 1);
    await delivered.promise;
    assert.deepEqual(seen, [event.seq]);
    await waitForCheckpoint(second, event.seq);
    stopSecond();
    second.close();

    const third = new Store(path);
    const next = Promise.withResolvers<void>();
    const replayed: number[] = [];
    const stopThird = startPushDelivery(third, { callRpc: async (_method, params) => {
      replayed.push(eventSeq(params));
      next.resolve();
      return { ok: true };
    } }, () => {}, 1);
    const later = third.appendEvent(ended("turn-2"));
    await next.promise;
    await waitForCheckpoint(third, later.seq);
    assert.deepEqual(replayed, [later.seq], "an acknowledged event never replays on the next start");
    stopThird();
    third.close();
    assert.equal(attempts, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("question events reach the event sink; a resolution carries what still waits in a running turn as of that event", async () => {
  const store = new Store(":memory:");
  const at = "2026-01-01T00:00:00Z";
  const turn = (id: string, status: "running" | "aborted") => ({ id, threadId: "th", index: 0, status, startedAt: at, endedAt: null, error: null });
  const base = (requestId: string, turnId: string) => ({ id: `item-${requestId}`, threadId: "th", turnId, createdAt: at, requestId, expiresAt: at });
  const approval = (requestId: string, turnId: string, title: string) =>
    ({ ...base(requestId, turnId), kind: "approval_request" as const, toolCallId: "c", toolName: "bash", tier: "exec" as const, title, content: [], decision: null });
  // Delivery is down while all of this commits, so every event is replayed afterwards from the checkpoint.
  store.setKv("event-sink:lastSeq", "0");
  // A crashed core left an approval in a turn that has since ended; it can never be answered.
  store.appendEvent({ type: "turn/started", turn: turn("t0", "running") });
  store.appendEvent({ type: "approval/requested", request: approval("stale", "t0", "rm -r old") });
  store.appendEvent({ type: "turn/ended", turn: turn("t0", "aborted") });
  store.appendEvent({ type: "turn/started", turn: turn("t1", "running") });
  store.appendEvent({ type: "approval/requested", request: approval("a1", "t1", "npm test") });
  store.appendEvent({ type: "question/requested", request: { ...base("q1", "t1"), kind: "question_request", question: "Which branch?", options: ["main", "dev"], answer: null } });
  store.appendEvent({ type: "item/delta", threadId: "th", itemId: "x", delta: { type: "text", text: "thinking" } });
  store.appendEvent({ type: "question/answered", threadId: "th", requestId: "q1", answer: "dev" });
  const resolved = store.appendEvent({ type: "approval/resolved", threadId: "th", requestId: "a1", decision: "allow_once" });

  type Sent = { envelope: EventEnvelope; threadTitle: unknown; pendingRequests?: unknown };
  const sent: Sent[] = [];
  const sink = {
    callRpc: async (_method: string, params: unknown) => {
      // startPushDelivery's own params, recorded as sent.
      const event = params as Sent;
      sent.push(event);
      return { ok: true };
    },
  };
  const stop = startPushDelivery(store, sink, () => {}, 1);
  await waitForCheckpoint(store, resolved.seq);
  stop();
  const types = sent.map((p) => p.envelope.event.type);
  assert.deepEqual(types, ["turn/started", "approval/requested", "turn/ended", "turn/started", "approval/requested", "question/requested", "question/answered", "approval/resolved"], "item deltas never reach the phone");
  assert.deepEqual(sent[6].pendingRequests, [{ requestId: "a1", title: "npm test" }], "as of the answer the approval still waited; the stale one does not count");
  assert.deepEqual(sent[7].pendingRequests, []);
  assert.ok(sent.slice(0, 6).every((p) => !("pendingRequests" in p)), "only resolutions are folded");
  store.close();
});

test("delivery supplies fail-closed main-thread lineage for roots, forks and delegated children, including replay", async () => {
  const store = new Store(":memory:");
  const at = "2026-01-01T00:00:00Z";
  const base = { title: "Review", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/test", mode: "normal" as const, autonomy: "low" as const, status: "idle" as const, createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread: { ...base, id: "root" } });
  store.appendEvent({ type: "thread/created", thread: { ...base, id: "fork", parentThreadId: "root", lineageKind: "fork" } });
  store.appendEvent({ type: "thread/created", thread: { ...base, id: "child", parentThreadId: "root", lineageKind: "subagent" } });
  // A sink with a manifest keeps its cursor under its own plugin id.
  store.setKv("notify:lastSeq", String(store.seq()));
  for (const id of ["root", "fork", "child", "missing"]) {
    store.appendEvent({ type: "question/requested", request: { id: `item-${id}`, requestId: `q-${id}`, threadId: id, turnId: "turn", kind: "question_request", createdAt: at, question: "Which branch?", options: ["main", "dev"], answer: null } });
    store.appendEvent({ ...ended(`turn-${id}`), turn: { ...ended(`turn-${id}`).turn, threadId: id } });
  }
  const head = store.seq();
  const sent: { envelope: EventEnvelope; mainThread: boolean }[] = [];
  const stop = startPushDelivery(store, { manifest: { id: "notify" }, callRpc: async (_method, params) => { sent.push(params as typeof sent[number]); return { ok: true }; } });
  await waitForCheckpoint(store, head, "notify:lastSeq");
  stop();
  assert.equal(store.getKv("event-sink:lastSeq"), null, "no shared cursor");
  assert.deepEqual(sent.map(p => [p.envelope.threadId, p.mainThread]), [
    ["root", true], ["root", true], ["fork", true], ["fork", true], ["child", false], ["child", false], ["missing", false], ["missing", false],
  ]);
  store.close();
});
