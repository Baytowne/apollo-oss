import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, Thread, Turn } from "@apollo/protocol";
import { snapshotWindow } from "../rpc.js";
import { PAGE_BYTES, RpcError, Store, fold } from "../store.js";

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c", model: "fake/test",
  mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null,
};
const turnOf = (index: number, status: Turn["status"] = "completed"): Turn =>
  ({ id: `turn${index}`, threadId: "th1", index, status, startedAt: at, endedAt: status === "running" ? null : at, error: null });
const user = (index: number): Item => ({ kind: "user_message", id: `u${index}`, threadId: "th1", turnId: `turn${index}`, createdAt: at, text: `prompt ${index}` });
const answer = (index: number, text = `answer ${index}`): Item =>
  ({ kind: "assistant_message", id: `a${index}`, threadId: "th1", turnId: `turn${index}`, createdAt: at, text, complete: true });

/** `count` finished turns of one prompt and one answer each; `bytes` makes an answer that long. */
function chat(count: number, bytes: (i: number) => number = () => 0): Store {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread });
  for (let i = 0; i < count; i++) {
    const text = bytes(i) ? "x".repeat(bytes(i)) : `answer ${i}`;
    store.appendEvent({ type: "turn/started", turn: { ...turnOf(i), status: "running", endedAt: null } });
    store.appendEvent({ type: "item/completed", item: user(i) });
    store.appendEvent({ type: "item/started", item: { ...answer(i, ""), complete: false } as Item });
    store.appendEvent({ type: "item/delta", threadId: "th1", itemId: `a${i}`, delta: { type: "text", text } });
    store.appendEvent({ type: "item/completed", item: answer(i, text) });
    store.appendEvent({ type: "turn/ended", turn: turnOf(i) });
  }
  return store;
}

test("thread/get without a window is unchanged: every item and no history_v1", () => {
  const store = chat(30);
  const snap = store.snapshot("th1");
  assert.equal(snap.items.length, 60);
  assert.equal(snap.history_v1, undefined);
  assert.equal(snapshotWindow({ threadId: "th1" }), undefined);
  store.close();
});

test("the latest page holds the newest turns in fold order and pages back to the first turn with nothing lost", () => {
  const store = chat(30);
  const full = store.snapshot("th1");
  const latest = store.snapshot("th1", { turnLimit: 8 });
  assert.deepEqual(latest.turns.map((t) => t.index), [22, 23, 24, 25, 26, 27, 28, 29]);
  assert.deepEqual(latest.items.map((i) => i.id), full.items.slice(44).map((i) => i.id));
  assert.deepEqual(latest.history_v1, { complete: false, beforeTurnIndex: 22, olderTurns: 22, latestPlanId: null });
  assert.equal(latest.seq, full.seq);
  // Page back exactly as a client does, and the pages concatenate to the full fold.
  let pages = [latest.items];
  // The cursor ends as null once the start is reached; annotated so the loop can assign the null back.
  let before: number | null = latest.history_v1?.beforeTurnIndex ?? null;
  let requests = 0;
  while (before !== null) {
    const cursor: number = before;
    const page = store.snapshot("th1", { turnLimit: 8, beforeTurnIndex: cursor });
    assert.ok(page.turns.every((t) => t.index < cursor));
    pages = [page.items, ...pages];
    const history = page.history_v1;
    assert.ok(history, "every windowed page reports its place");
    before = history.beforeTurnIndex;
    if (history.complete) assert.equal(before, null);
    else assert.ok(before !== null && before < cursor, "each page moves the cursor back");
    requests += 1;
    assert.ok(requests <= 4, "paging ends at the first turn");
  }
  assert.equal(requests, 3);
  assert.deepEqual(pages.flat(), full.items);
  store.close();
});

test("a page also stops at about PAGE_BYTES, keeps at least one turn, and the pages still add up to the whole chat", () => {
  // Turns 25-29 answer with 900 KB each, like an agent turn of many tool calls; turn 29 alone passes the budget below.
  const store = chat(30, (i) => (i >= 25 ? 900_000 : 0));
  const full = store.snapshot("th1");
  const pageTurns: number[][] = [];
  let pages: Item[][] = [];
  let before: number | null = null;
  do {
    const page = store.snapshot("th1", before === null ? { turnLimit: 20 } : { turnLimit: 20, beforeTurnIndex: before });
    pageTurns.unshift(page.turns.map((t) => t.index));
    pages = [page.items, ...pages];
    assert.ok(JSON.stringify(page.items).length < PAGE_BYTES || page.turns.length === 1, "under the budget, or one turn");
    before = page.history_v1!.beforeTurnIndex;
  } while (before !== null);
  assert.deepEqual(pageTurns.map((p) => [p[0], p.at(-1)]), [[0, 5], [6, 25], [26, 27], [28, 29]]);
  assert.deepEqual(pages.flat(), full.items);
  // One turn bigger than the budget is still a page of its own, never an empty one.
  const huge = chat(3, (i) => (i === 2 ? PAGE_BYTES + 1 : 0));
  assert.deepEqual(huge.snapshot("th1", { turnLimit: 20 }).turns.map((t) => t.index), [2]);
  huge.close();
  store.close();
});

test("a short chat is complete in its latest page", () => {
  const store = chat(3);
  const snap = store.snapshot("th1", { turnLimit: 20 });
  assert.equal(snap.items.length, 6);
  assert.deepEqual(snap.history_v1, { complete: true, beforeTurnIndex: null, olderTurns: 0, latestPlanId: null });
  store.close();
});

test("running turns, open requests and the newest undecided plan always stay in the latest page", () => {
  const store = chat(10);
  // An undecided plan in turn 2 and a question still open in a running turn 3 (out of index order on purpose).
  store.appendEvent({ type: "item/completed", item: { kind: "plan_proposal", id: "plan", threadId: "th1", turnId: "turn2", createdAt: at, title: "Plan", text: "do it", decision: null } });
  store.appendEvent({ type: "turn/started", turn: { ...turnOf(10), status: "running", endedAt: null } });
  store.appendEvent({ type: "question/requested", request: { kind: "question_request", id: "q", threadId: "th1", turnId: "turn10", createdAt: at, requestId: "req", question: "Which?", options: ["a"], answer: null } });
  const snap = store.snapshot("th1", { turnLimit: 2 });
  assert.equal(snap.history_v1?.beforeTurnIndex, 2);
  assert.ok(snap.items.some((i) => i.id === "plan"));
  assert.ok(snap.items.some((i) => i.id === "q"));
  assert.deepEqual(snap.pendingQuestions?.map((q) => q.requestId), ["req"]);
  assert.equal(snap.history_v1?.latestPlanId, "plan");
  store.close();
});

test("a decided plan does not pin the window, but stays the latest plan id", () => {
  const store = chat(10);
  store.appendEvent({ type: "item/completed", item: { kind: "plan_proposal", id: "plan", threadId: "th1", turnId: "turn1", createdAt: at, title: "Plan", text: "x", decision: "approved" } });
  const snap = store.snapshot("th1", { turnLimit: 3 });
  assert.equal(snap.history_v1?.beforeTurnIndex, 7);
  assert.ok(!snap.items.some((i) => i.id === "plan"));
  assert.equal(snap.history_v1?.latestPlanId, "plan");
  store.close();
});

test("fromTurnIndex keeps a reload as wide as what the client already shows", () => {
  const store = chat(30);
  const snap = store.snapshot("th1", { turnLimit: 5, fromTurnIndex: 10 });
  assert.equal(snap.turns[0]?.index, 10);
  assert.equal(snap.history_v1?.olderTurns, 10);
  store.close();
});

test("items whose turn is unknown stay with the item before them", () => {
  const items: Item[] = [
    { kind: "notice", id: "n0", threadId: "th1", turnId: "imported", createdAt: at, level: "info", text: "before any turn" } as Item,
    user(0), answer(0),
    { kind: "notice", id: "n1", threadId: "th1", turnId: "imported", createdAt: at, level: "info", text: "after turn 0" } as Item,
    user(1), answer(1),
  ];
  const folded = fold([
    { seq: 1, threadId: "th1", at, event: { type: "turn/started", turn: turnOf(0) } },
    { seq: 2, threadId: "th1", at, event: { type: "turn/started", turn: turnOf(1) } },
    ...items.map((item, n) => ({ seq: 3 + n, threadId: "th1", at, event: { type: "item/completed" as const, item } })),
  ]);
  const store = new Store(":memory:");
  // windowFold is exercised through the same fold result a Store returns.
  store.appendEvent({ type: "thread/created", thread });
  for (const t of folded.turns) store.appendEvent({ type: "turn/started", turn: t });
  for (const item of folded.items) store.appendEvent({ type: "item/completed", item });
  const latest = store.snapshot("th1", { turnLimit: 1 });
  assert.deepEqual(latest.items.map((i) => i.id), ["u1", "a1"]);
  const older = store.snapshot("th1", { turnLimit: 1, beforeTurnIndex: 1 });
  assert.deepEqual(older.items.map((i) => i.id), ["n0", "u0", "a0", "n1"]);
  assert.equal(older.history_v1?.complete, true);
  store.close();
});

test("window parameters are validated", () => {
  assert.deepEqual(snapshotWindow({ turnLimit_v1: 20 }), { turnLimit: 20 });
  assert.deepEqual(snapshotWindow({ turnLimit_v1: 20, beforeTurnIndex_v1: 4 }), { turnLimit: 20, beforeTurnIndex: 4 });
  assert.deepEqual(snapshotWindow({ turnLimit_v1: 20, fromTurnIndex_v1: 0 }), { turnLimit: 20, fromTurnIndex: 0 });
  for (const bad of [{ turnLimit_v1: 0 }, { turnLimit_v1: 1001 }, { turnLimit_v1: "5" }, { turnLimit_v1: 1.5 }, { beforeTurnIndex_v1: 3 },
    { turnLimit_v1: 5, beforeTurnIndex_v1: -1 }, { turnLimit_v1: 5, beforeTurnIndex_v1: 2, fromTurnIndex_v1: 1 }]) {
    assert.throws(() => snapshotWindow(bad), RpcError, JSON.stringify(bad));
  }
});

test("a reconnect replay can leave transcript items out and still page to the head", () => {
  const store = chat(40);
  const all = store.replay(0, undefined, 5000).events;
  const kept: number[] = [];
  for (let after = 0; ; ) {
    const page = store.replay(after, undefined, 7, true);
    kept.push(...page.events.map((e) => e.seq));
    assert.ok(page.events.every((e) => !e.event.type.startsWith("item/")));
    after = page.nextAfter;
    if (page.done) break;
  }
  assert.deepEqual(kept, all.filter((e) => !e.event.type.startsWith("item/")).map((e) => e.seq));
  assert.equal(store.replay(0, "th1", 5000, false).events.length, all.length);
  store.close();
});
