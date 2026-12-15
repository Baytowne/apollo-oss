import { describe, expect, it } from "vitest";
import type { ApprovalRequestItem, EventEnvelope, ApolloEvent, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import { Store } from "../client/store";

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  id: "t1",
  title: "demo",
  projectRoot: "/work/demo",
  projectLabel: "demo",
  connectionId: "c1",
  model: "fake/model",
  mode: "normal",
  autonomy: "low",
  status: "running",
  createdAt: at,
  updatedAt: at,
  usage: null,
};
const turn: Turn = { id: "u1", threadId: "t1", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
const base = { threadId: "t1", turnId: "u1", createdAt: at };
const tool: ToolCallItem = {
  ...base,
  id: "i3",
  kind: "tool_call",
  toolCallId: "tc1",
  name: "bash",
  title: "run tests",
  tier: "exec",
  status: "pending",
  input: { command: "npm test" },
  content: [],
  locations: [],
  output: null,
  error: null,
  startedAt: null,
  endedAt: null,
};
const approval: ApprovalRequestItem = {
  ...base,
  id: "i4",
  kind: "approval_request",
  requestId: "r1",
  toolCallId: "tc1",
  toolName: "bash",
  tier: "exec",
  title: "npm test",
  content: [],
  decision: null,
  expiresAt: at,
};

function feed(store: Store, events: ApolloEvent[], from = 1): void {
  events.forEach((event, i) => store.apply({ seq: from + i, threadId: "t1", at, event }));
}

describe("store folding", () => {
  it("folds threads, turns, deltas, tool updates and approvals", () => {
    const store = new Store();
    feed(store, [
      { type: "thread/created", thread },
      { type: "turn/started", turn },
      { type: "item/started", item: { ...base, id: "i1", kind: "user_message", text: "hi" } },
      { type: "item/started", item: { ...base, id: "i2", kind: "assistant_message", text: "", complete: false } },
      { type: "item/delta", threadId: "t1", itemId: "i2", delta: { type: "text", text: "Hel" } },
      { type: "item/delta", threadId: "t1", itemId: "i2", delta: { type: "text", text: "lo" } },
      { type: "item/started", item: tool },
      { type: "item/delta", threadId: "t1", itemId: "i3", delta: { type: "tool_status", status: "in_progress" } },
      {
        type: "item/delta",
        threadId: "t1",
        itemId: "i3",
        delta: { type: "tool_content", content: { type: "terminal", command: "npm test", output: "ok 1\n", exitCode: null } },
      },
      {
        type: "item/delta",
        threadId: "t1",
        itemId: "i3",
        delta: { type: "tool_content", content: { type: "terminal", command: "npm test", output: "ok 2\n", exitCode: 0 } },
      },
      { type: "approval/requested", request: approval },
    ]);

    let v = store.getState().threads.t1!;
    expect(store.getState().lastSeq).toBe(11);
    expect(v.turns).toHaveLength(1);
    expect(v.items.map((i) => i.id)).toEqual(["i1", "i2", "i3", "i4"]);
    expect(v.items[1]).toMatchObject({ text: "Hello" });
    expect(v.items[2]).toMatchObject({
      status: "in_progress",
      content: [{ type: "terminal", output: "ok 1\nok 2\n", exitCode: 0 }],
    });
    expect(v.pendingApprovals.map((a) => a.requestId)).toEqual(["r1"]);

    feed(
      store,
      [
        { type: "approval/resolved", threadId: "t1", requestId: "r1", decision: "allow_once" },
        { type: "item/delta", threadId: "t1", itemId: "i3", delta: { type: "tool_status", status: "completed", title: "ran tests" } },
        { type: "turn/ended", turn: { ...turn, status: "completed", endedAt: at } },
      ],
      12,
    );
    v = store.getState().threads.t1!;
    expect(v.pendingApprovals).toEqual([]);
    expect(v.items[3]).toMatchObject({ decision: "allow_once" });
    expect(v.items[2]).toMatchObject({ status: "completed", title: "ran tests" });
    expect(v.turns[0]!.status).toBe("completed");
  });

  it("ignores duplicate seqs and removes deleted threads", () => {
    const store = new Store();
    expect(store.apply({ seq: 1, threadId: "t1", at, event: { type: "thread/created", thread } })).toBe(true);
    expect(store.apply({ seq: 1, threadId: "t1", at, event: { type: "thread/created", thread } })).toBe(false);
    store.apply({ seq: 2, threadId: "t1", at, event: { type: "thread/deleted", threadId: "t1" } });
    expect(store.getState().threads).toEqual({});
  });

  it("re-folds events that arrived while a snapshot was loading", () => {
    const store = new Store();
    store.setThreads([thread]);
    store.beginLoad("t1");
    const live: EventEnvelope[] = [
      { seq: 5, threadId: "t1", at, event: { type: "item/started", item: { ...base, id: "a", kind: "assistant_message", text: "", complete: false } } },
      { seq: 6, threadId: "t1", at, event: { type: "item/delta", threadId: "t1", itemId: "a", delta: { type: "text", text: "x" } } },
    ];
    for (const e of live) store.apply(e);
    // Snapshot taken at seq 5: it already holds item "a" but not the seq-6 delta.
    store.applySnapshot({
      thread,
      turns: [turn],
      items: [{ ...base, id: "a", kind: "assistant_message", text: "", complete: false }],
      pendingApprovals: [],
      seq: 5,
    });
    const v = store.getState().threads.t1!;
    expect(v.loaded).toBe(true);
    expect(v.items).toEqual([{ ...base, id: "a", kind: "assistant_message", text: "x", complete: false }]);
    expect(store.isLoading("t1")).toBe(false);
  });
});

it("activity hydration cannot overwrite live reads or newer completions", () => {
  const store = new Store();
  const initial = { threadId: "t1", readSeq: 0, replySeq: 5, status: "completed" as const };
  store.setActivity([initial]);
  feed(store, [{ type: "turn/ended", turn: { ...turn, status: "error" } }], 4);
  expect(store.getState().activity.t1).toEqual(initial);
  feed(store, [{ type: "thread/read", threadId: "t1", throughSeq: 5 }], 6);
  store.setActivity([initial]);
  expect(store.getState().activity.t1?.readSeq).toBe(5);
  feed(store, [{ type: "turn/ended", turn: { ...turn, status: "error" } }], 7);
  store.setActivity([{ ...initial, readSeq: 5 }]);
  expect(store.getState().activity.t1).toEqual({ ...initial, readSeq: 5, replySeq: 7, status: "error" });
  store.resync(10);
  store.setActivity([{ ...initial, readSeq: 7, replySeq: 7 }]);
  expect(store.getState().activity.t1?.readSeq).toBe(7);
  feed(store, [{ type: "thread/deleted", threadId: "t1" }], 11);
  expect(store.getState().activity.t1).toBeUndefined();
});

it("ignores stale snapshot successes and failures from a pre-resync load", () => {
 const store = new Store(); store.setThreads([thread]);
 const old = store.beginLoad(thread.id);
 store.resync(10); store.setThreads([thread]);
 const current = store.beginLoad(thread.id);
 store.applySnapshot({ thread: { ...thread, status: "idle" }, turns: [{ ...turn, status: "completed" }], items: [], pendingApprovals: [], seq: 4 }, old);
 store.failLoad(thread.id, "Old disconnect", old);
 expect(store.isLoading(thread.id)).toBe(true);
 expect(store.getState().threads[thread.id]?.loaded).toBe(false);
 const todo = { ...tool, name: "todo", status: "completed" as const, output: "Todos (1/2 done):\n1. [x] Read\n2. [~] Verify" };
 store.applySnapshot({ thread, turns: [turn], items: [todo], pendingApprovals: [], seq: 10 }, current);
 expect(store.getState().threads[thread.id]?.items).toEqual([todo]);
 expect(store.getState().threads[thread.id]?.loadError).toBeUndefined();
});

it("list hydration keeps live thread metadata, creations and deletions received during the read", () => {
 const store = new Store(); const removed = { ...thread, id: "removed" };
 store.setThreads([thread, removed]); const read = store.threadListRead();
 const latest = { ...thread, status: "idle" as const, todos: [{ id: "1", text: "Verified", status: "done" as const }] };
 feed(store, [{ type: "thread/updated", thread: latest }, { type: "thread/created", thread: { ...thread, id: "new-child", parentThreadId: thread.id, lineageKind: "subagent" } }, { type: "thread/deleted", threadId: removed.id }]);
 store.setThreads([thread, removed], read);
 expect(store.getState().threads[thread.id]?.thread).toEqual(latest);
 expect(store.getState().threads[removed.id]).toBeUndefined();
 expect(store.getState().threads["new-child"]).toBeDefined();
 const stale = store.threadListRead(); store.resync(20); store.setThreads([thread], stale);
 expect(store.getState().threads).toEqual({});
});
