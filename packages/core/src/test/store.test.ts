import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequestItem, Item, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import { MAX_TOOL_OUTPUT, Store } from "../store.js";

const at = "2026-01-01T00:00:00.000Z";
const thread = (id: string): Thread => ({
  id,
  title: "t",
  projectRoot: null,
  projectLabel: null,
  connectionId: "c",
  model: "fake/test",
  mode: "normal",
  autonomy: "low",
  status: "idle",
  createdAt: at,
  updatedAt: at,
  usage: null,
});
const turn: Turn = { id: "turn1", threadId: "th1", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
const base = { threadId: "th1", turnId: "turn1", createdAt: at };

function seed(store: Store): void {
  store.appendEvent({ type: "thread/created", thread: thread("th1") });
  store.appendEvent({ type: "thread/created", thread: thread("th2") });
  store.appendEvent({ type: "turn/started", turn });
  const msg: Item = { ...base, id: "a1", kind: "assistant_message", text: "", complete: false };
  store.appendEvent({ type: "item/started", item: msg });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "a1", delta: { type: "text", text: "hel" } });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "a1", delta: { type: "text", text: "lo" } });
  const tool: ToolCallItem = {
    ...base,
    id: "t1",
    kind: "tool_call",
    toolCallId: "call1",
    name: "bash",
    title: "$ echo hi",
    tier: "exec",
    status: "pending",
    input: { command: "echo hi" },
    content: [],
    locations: [],
    output: null,
    error: null,
    startedAt: null,
    endedAt: null,
  };
  store.appendEvent({ type: "item/started", item: tool });
  const request: ApprovalRequestItem = {
    ...base,
    id: "r1",
    kind: "approval_request",
    requestId: "req1",
    toolCallId: "call1",
    toolName: "bash",
    tier: "exec",
    title: "$ echo hi",
    content: [],
    decision: null,
    expiresAt: at,
  };
  store.appendEvent({ type: "approval/requested", request });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "t1", delta: { type: "tool_status", status: "in_progress" } });
  const term = (output: string) => ({ type: "terminal" as const, command: "echo hi", output, exitCode: null });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "t1", delta: { type: "tool_content", content: term("h") } });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "t1", delta: { type: "tool_content", content: term("hi") } });
}

test("purgeThread permanently removes local history but keeps a replay tombstone", () => {
  const store = new Store(":memory:");
  seed(store);
  store.purgeThread("th1");
  assert.equal(store.getThread("th1"), null);
  assert.equal(store.getThread("th2")?.id, "th2");
  const events = store.replay(0, "th1").events;
  assert.ok(events.length > 1 && events.every((e) => e.event.type === "thread/deleted"));
  assert.doesNotMatch(JSON.stringify(events), /hello|echo hi/);
  const head = store.seq();
  store.appendEvent({ type: "thread/created", thread: thread("th1") });
  assert.ok(store.seq() > head, "global sequence remains monotonic after redaction");
  assert.deepEqual(store.snapshot("th1").items, []);
  store.close();
});

test("fold rebuilds items from deltas and tracks approvals", () => {
  const store = new Store(":memory:");
  seed(store);
  let snap = store.snapshot("th1");
  assert.equal(snap.seq, store.seq());
  assert.deepEqual(snap.turns.map((t) => t.id), ["turn1"]);
  const msg = snap.items.find((i) => i.id === "a1");
  assert.equal(msg?.kind === "assistant_message" && msg.text, "hello");
  const tool = snap.items.find((i) => i.id === "t1");
  assert.ok(tool?.kind === "tool_call");
  assert.equal(tool.status, "in_progress");
  assert.deepEqual(tool.content, [{ type: "terminal", command: "echo hi", output: "hi", exitCode: null }]);
  assert.deepEqual(snap.pendingApprovals.map((a) => a.requestId), ["req1"]);

  store.appendEvent({ type: "approval/resolved", threadId: "th1", requestId: "req1", decision: "allow_once" });
  snap = store.snapshot("th1");
  assert.equal(snap.pendingApprovals.length, 0);
  const req = snap.items.find((i) => i.id === "r1");
  assert.equal(req?.kind === "approval_request" && req.decision, "allow_once");
  store.close();
});

test("restart-ended turns preserve unanswered requests but never offer dead approvals or questions", () => {
  const store = new Store(":memory:");
  seed(store);
  store.appendEvent({ type: "question/requested", request: {
    ...base, id: "q1", kind: "question_request", requestId: "question1", question: "Which database?",
    options: ["Postgres", "SQLite"], answer: null
  } });
  assert.equal(store.snapshot("th1").pendingQuestions?.length, 1);
  store.appendEvent({ type: "turn/ended", turn: { ...turn, status: "aborted", endedAt: at, error: "core restarted" } });
  const snap = store.snapshot("th1");
  assert.deepEqual(snap.pendingApprovals, []);
  assert.deepEqual(snap.pendingQuestions, []);
  assert.equal(snap.items.find((i) => i.id === "r1")?.kind, "approval_request");
  assert.equal(snap.items.find((i) => i.id === "q1")?.kind, "question_request");
  store.close();
});

test("deltas are stored as deltas and seq is the only, monotonic sequence", () => {
  const store = new Store(":memory:");
  seed(store);
  const all = store.replay(0, undefined, 5000).events;
  assert.deepEqual(all.map((e) => e.seq), all.map((_, i) => i + 1));
  const deltas = all.filter((e) => e.event.type === "item/delta" && e.event.delta.type === "text");
  assert.deepEqual(deltas.map((e) => (e.event.type === "item/delta" && e.event.delta.type === "text" ? e.event.delta.text : null)), ["hel", "lo"]);
  store.close();
});

test("replay pages, filters by thread, and reports done", () => {
  const store = new Store(":memory:");
  seed(store);
  const total = store.seq();
  const seen: number[] = [];
  let after = 0;
  for (let pages = 0; ; pages++) {
    assert.ok(pages < 100);
    const page = store.replay(after, undefined, 3);
    seen.push(...page.events.map((e) => e.seq));
    assert.ok(page.events.length <= 3);
    after = page.nextAfter;
    if (page.done) break;
  }
  assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i + 1));
  const empty = store.replay(total);
  assert.deepEqual(empty, { events: [], nextAfter: total, done: true });
  const th2 = store.replay(0, "th2");
  assert.deepEqual(th2.events.map((e) => e.event.type), ["thread/created"]);
  store.close();
});

test("listeners receive envelopes; tool output is bounded before storage", () => {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread: thread("th1") });
  const got: number[] = [];
  const off = store.onEvent((e) => got.push(e.seq));
  const big: ToolCallItem = {
    ...base,
    id: "t9",
    kind: "tool_call",
    toolCallId: "c9",
    name: "bash",
    title: "x",
    tier: "exec",
    status: "completed",
    input: {},
    content: [{ type: "text", text: "y".repeat(300 * 1024) }],
    locations: [],
    output: "x".repeat(MAX_TOOL_OUTPUT + 10),
    error: null,
    startedAt: null,
    endedAt: null,
  };
  store.appendEvent({ type: "item/completed", item: big });
  off();
  store.appendEvent({ type: "thread/updated", thread: thread("th1") });
  assert.deepEqual(got, [2]);
  const item = store.items("th1")[0];
  assert.ok(item.kind === "tool_call");
  assert.ok(item.output!.length < MAX_TOOL_OUTPUT + 100 && item.output!.includes("[truncated"));
  assert.ok(item.content[0].type === "text" && item.content[0].text.length < 300 * 1024);
  store.close();
});

test("connections and session_allow round-trip", () => {
  const store = new Store(":memory:");
  const c = { id: "c1", kind: "local" as const, name: "box", settings: {}, health: "unknown" as const, lastCheckedAt: null, lastError: null };
  store.putConnection(c);
  store.putConnection({ ...c, name: "box2" });
  assert.deepEqual(store.listConnections().map((x) => x.name), ["box2"]);
  assert.equal(store.replay(0).events.filter((e) => e.event.type === "connections/changed").length, 2);
  store.deleteConnection("c1");
  assert.equal(store.getConnection("c1"), null);
  store.addSessionAllow("th1", "bash:git");
  store.addSessionAllow("th1", "bash:git");
  assert.deepEqual([...store.sessionAllowKeys("th1")], ["bash:git"]);
  store.close();
});

test("reading a session reads its finished agent sessions at any depth, not failed ones or later replies", () => {
  const store = new Store(":memory:");
  try {
    store.appendEvent({ type: "thread/created", thread: thread("p") });
    store.appendEvent({ type: "thread/created", thread: { ...thread("a"), parentThreadId: "p" } });
    store.appendEvent({ type: "thread/created", thread: { ...thread("a2"), parentThreadId: "a" } });
    store.appendEvent({ type: "thread/created", thread: { ...thread("bad"), parentThreadId: "p" } });
    store.appendEvent({ type: "thread/created", thread: { ...thread("late"), parentThreadId: "p" } });
    store.appendEvent({ type: "thread/created", thread: thread("other") });
    const ended = (threadId: string, status: "completed" | "error") =>
      store.appendEvent({ type: "turn/ended", turn: { ...turn, id: `t-${threadId}`, threadId, status } }).seq;
    ended("a", "completed");
    ended("a2", "completed");
    ended("bad", "error");
    ended("other", "completed");
    const parentReply = ended("p", "completed");
    ended("late", "completed");
    store.markRead("p", parentReply);
    const by = new Map(store.listActivity().map((a) => [a.threadId, a]));
    assert.equal(by.get("a")!.readSeq, by.get("a")!.replySeq, "a direct agent is read");
    assert.equal(by.get("a2")!.readSeq, by.get("a2")!.replySeq, "an agent's agent is read");
    assert.equal(by.get("bad")!.readSeq, 0, "a failed agent keeps its dot");
    assert.equal(by.get("late")!.readSeq, 0, "a reply after what the owner read stays unread");
    assert.equal(by.get("other")!.readSeq, 0, "another session is untouched");
    const reads = store.replay(0).events.filter((e) => e.event.type === "thread/read").map((e) => (e.event as { threadId: string }).threadId);
    assert.deepEqual(reads.sort(), ["a", "a2", "p"], "each read is an event clients follow");
    const before = store.seq();
    store.markRead("p", parentReply);
    assert.equal(store.seq(), before, "reading again adds nothing");
  } finally { store.close(); }
});

test("shared read cursors are monotonic, scoped, replayable and cannot acknowledge future replies", () => {
  const store = new Store(":memory:");
  try {
    seed(store);
    const first = store.appendEvent({ type: "turn/ended", turn: { ...turn, status: "completed" } });
    const beforeRead = store.seq();
    assert.equal(store.markRead("th1", first.seq).readSeq, first.seq);
    assert.deepEqual(store.replay(beforeRead).events.map(e => e.event), [{ type: "thread/read", threadId: "th1", throughSeq: first.seq }]);
    const afterRead = store.seq();
    store.markRead("th1", first.seq - 1);
    assert.equal(store.seq(), afterRead, "duplicate and stale receipts do not create events");
    const second = store.appendEvent({ type: "turn/ended", turn: { ...turn, id: "turn2", status: "error" } });
    store.markRead("th1", first.seq);
    const activity = store.listActivity().find(a => a.threadId === "th1")!;
    assert.equal(activity.replySeq, second.seq);
    assert.equal(activity.readSeq, first.seq);
    assert.equal(activity.status, "error");
    assert.equal(store.listActivity().some(a => a.threadId === "th2"), false);
    for (const invalid of [-1, 0.5, NaN, store.seq() + 1]) assert.throws(() => store.markRead("th1", invalid), /observed event sequence/);
    assert.throws(() => store.markRead("missing", 0), /thread not found/);
    store.purgeThread("th1");
    assert.deepEqual(store.listActivity(), []);
  } finally { store.close(); }
});

test("activity migration restores only the latest completion for existing threads", () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-activity-"));
  const path = join(home, "test.db");
  try {
    const old = new Store(path);
    seed(old);
    old.appendEvent({ type: "turn/ended", turn: { ...turn, status: "completed" } });
    const latest = old.appendEvent({ type: "turn/ended", turn: { ...turn, id: "last", status: "error" } });
    old.appendEvent({ type: "turn/ended", turn: { ...turn, threadId: "th2", status: "completed" } });
    old.purgeThread("th2");
    old.db.exec("DROP TABLE thread_activity; DELETE FROM kv WHERE key = 'thread_activity_v1'");
    old.close();
    const upgraded = new Store(path);
    try {
      assert.deepEqual(upgraded.listActivity().map(a => ({ ...a })), [{ threadId: "th1", readSeq: 0, replySeq: latest.seq, status: "error" }]);
      upgraded.markRead("th1", latest.seq);
    } finally { upgraded.close(); }
    const reopened = new Store(path);
    try { assert.equal(reopened.listActivity()[0]?.readSeq, latest.seq); }
    finally { reopened.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a chat saved with the retired Unrestricted level reopens as Full access", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-store-max-"));
  try {
    const file = join(dir, "apollo.db");
    const first = new Store(file);
    first.appendEvent({ type: "thread/created", thread: { ...thread("old"), autonomy: "max" as Thread["autonomy"] } });
    first.appendEvent({ type: "thread/created", thread: thread("other") });
    first.close();
    const reopened = new Store(file);
    assert.equal(reopened.getThread("old")?.autonomy, "high");
    assert.equal(reopened.getThread("other")?.autonomy, "low", "other levels are untouched");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
