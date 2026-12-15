import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApolloEvent, Item, RedzoneFeed, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import { agentName, failedSubagents, REDZONE_RECENT_MS, redzoneFeed } from "../redzone.js";
import { Store } from "../store.js";

const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  return { id, title: id, projectRoot: null, projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "high", status: "idle", createdAt: ago(60_000), updatedAt: ago(60_000), usage: null, ...extra } as Thread;
}
const agent = (id: string, extra: Partial<Thread> = {}) => thread(id, { parentThreadId: "root", lineageKind: "subagent", ...extra });
const turn = (threadId: string, status: Turn["status"], extra: Partial<Turn> = {}): Turn => ({ id: `${threadId}-u`, threadId, index: 0, status, startedAt: ago(60_000), endedAt: status === "running" ? null : ago(1_000), error: null, ...extra });
const base = (id: string, threadId: string) => ({ id, threadId, turnId: `${threadId}-u`, createdAt: ago(5_000) });
const tool = (id: string, threadId: string, extra: Partial<ToolCallItem>): ToolCallItem => ({ ...base(id, threadId), kind: "tool_call", toolCallId: id, name: "bash", title: "bash", tier: "exec", status: "completed", input: {}, content: [], locations: [], output: null, error: null, startedAt: null, endedAt: null, ...extra });
const said = (id: string, threadId: string, text: string): Item => ({ ...base(id, threadId), kind: "assistant_message", text, complete: true });

function world(setup: (add: (t: Thread, status?: Turn["status"], turnExtra?: Partial<Turn>) => void, event: (e: ApolloEvent) => void) => void) {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread: thread("root") });
  setup((t, status, turnExtra) => {
    store.appendEvent({ type: "thread/created", thread: t });
    if (status) store.appendEvent({ type: status === "running" ? "turn/started" : "turn/ended", turn: turn(t.id, status, turnExtra) });
  }, (e) => store.appendEvent(e));
  return store;
}
const feed = (store: Store) => redzoneFeed(store, "root", undefined, NOW) as RedzoneFeed;
const item = (it: Item): ApolloEvent => ({ type: "item/completed", item: it });

test("a failed agent is reported even though its thread reads idle; a stopped or finished one is not", () => {
  const store = world((add) => {
    add(agent("bad"), "error", { error: "boom" });
    add(agent("worse", { status: "error" }));
    add(agent("ok"), "completed");
    add(agent("stopped"), "aborted");
    add(agent("killed", { vibeWorker: { name: "k", cli: "x", killed: true } as never }), "error");
  });
  const kids = store.listThreads().filter((t) => t.parentThreadId === "root");
  assert.deepEqual(failedSubagents(store, kids).sort(), ["bad", "worse"]);
});

test("shows current work and what just ended, nested agents included; old agents drop off", () => {
  const store = world((add) => {
    add(agent("live", { status: "running" }), "running");
    add(agent("nested", { parentThreadId: "live", status: "running" }), "running");
    add(agent("recent"), "completed", { endedAt: ago(REDZONE_RECENT_MS - 1_000) });
    add(agent("old"), "completed", { endedAt: ago(REDZONE_RECENT_MS + 1_000) });
    add(agent("oldfail"), "error", { endedAt: ago(REDZONE_RECENT_MS + 1_000) });
    add(thread("elsewhere", { status: "running" }), "running");
    add(thread("fork", { parentThreadId: "root", lineageKind: "fork", status: "running" }), "running");
  });
  assert.deepEqual(feed(store).agents.map((a) => a.id).sort(), ["live", "nested", "recent"]);
});

test("a tool picture leads, with its caption, and goes to the highlights; the file path form works too", () => {
  const png = { id: "blob1", name: "gate.png", mimeType: "image/png", size: 10 };
  const store = world((add, event) => {
    add(agent("a", { status: "running" }), "running");
    event(item(said("m1", "a", "**Checking** the gate now.")));
    event(item(tool("t1", "a", { name: "browser_screenshot", attachments: [png], endedAt: ago(4_000) })));
    event(item(tool("t2", "a", { name: "redzone_post", input: { caption: "Column at the gate" }, attachments: [{ ...png, id: "blob2" }], attachmentsDisplayOnly_v1: true, endedAt: ago(3_000) })));
    add(agent("b", { status: "running" }), "running");
    event(item(said("m2", "b", "Here it is:\n\n![camp](/Users/x/camp.png)")));
  });
  const f = feed(store);
  const a = f.agents.find((x) => x.id === "a")!;
  assert.equal(a.content?.kind, "picture");
  assert.equal(a.content?.id, "blob2");
  assert.equal(a.content?.caption, "Column at the gate");
  assert.equal(f.highlights.find((h) => h.id === "blob1")?.caption, "Checking the gate now.");
  const b = f.agents.find((x) => x.id === "b")!;
  assert.equal(b.content?.picture?.path, "/Users/x/camp.png");
  assert.equal(b.content?.caption, "Here it is:");
  assert.equal(f.highlights.length, 3);
  assert.equal(f.highlights[0]!.id, "blob2", "newest first");
});

test("without a picture it shows the newest diff, terminal or message, bounded", () => {
  const store = world((add, event) => {
    add(agent("diff", { status: "running" }), "running");
    event(item(tool("d", "diff", { name: "edit_file", title: "edit a.lua", content: [{ type: "diff", path: "a.lua", oldText: "one\ntwo\nthree", newText: "one\nTWO\nthree" }] })));
    add(agent("term", { status: "running" }), "running");
    event(item(tool("x", "term", { content: [{ type: "terminal", command: "run_tests\nmore", output: Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n"), exitCode: 1 }] })));
    add(agent("msg", { status: "running" }), "running");
    event(item(said("m", "msg", `${"long ".repeat(200)}`)));
  });
  const f = feed(store);
  const by = (id: string) => f.agents.find((a) => a.id === id)!.content!;
  assert.deepEqual(by("diff").lines, [{ kind: "del", text: "-two" }, { kind: "add", text: "+TWO" }]);
  assert.equal(by("term").heading, "$ run_tests");
  assert.equal(by("term").lines!.length, 14);
  assert.deepEqual(by("term").lines!.at(-1), { kind: "err", text: "l39" });
  assert.ok(by("msg").caption.length <= 400);
});

test("status, activity and checklist: open question, tool in progress, failure", () => {
  const store = world((add, event) => {
    add(agent("q", { status: "running" }), "running");
    event({ type: "question/requested", request: { ...base("r", "q"), kind: "question_request", requestId: "r1", question: "Publish to dev?", options: ["Yes", "No"], answer: null, expiresAt: ago(-60_000) } as never });
    add(agent("w", { status: "running" }), "running");
    event(item(tool("td", "w", { name: "todo", output: "Todos (3/7 done):\n1. [x] a" })));
    event({ type: "item/started", item: tool("run", "w", { title: "Reading src/a.ts", status: "in_progress" }) });
    add(agent("f"), "error", { error: "Studio crashed\nstack" });
  });
  const f = feed(store);
  assert.deepEqual(f.agents.map((a) => a.id), ["q", "w", "f"], "needs you first, then live work, then what ended");
  const [q, w, x] = f.agents;
  assert.deepEqual([q!.status, q!.needs, q!.activity], ["waiting", "question", "Publish to dev?"]);
  assert.deepEqual([w!.status, w!.activity, w!.done, w!.total], ["running", "Reading src/a.ts", 3, 7]);
  assert.deepEqual([x!.status, x!.activity], ["failed", "Studio crashed"]);
});

test("nothing new answers unchanged, and new work moves the version", () => {
  const store = world((add) => add(agent("a", { status: "running" }), "running"));
  const first = feed(store);
  assert.deepEqual(redzoneFeed(store, "root", first.version, NOW), { version: first.version, unchanged: true });
  store.appendEvent(item(said("m", "a", "More.")));
  assert.equal((redzoneFeed(store, "root", first.version, NOW) as RedzoneFeed).agents[0]!.content?.caption, "More.");
});

test("streaming snippets are skipped, so a huge agent chat stays cheap", () => {
  const store = world((add, event) => {
    add(agent("big", { status: "running" }), "running");
    event({ type: "item/started", item: said("s", "big", "") });
    for (let i = 0; i < 3_000; i++) event({ type: "item/delta", itemId: "s", threadId: "big", turnId: "big-u", delta: { type: "text", text: "x" } } as never);
    event(item(said("s", "big", "Final words")));
  });
  const started = performance.now();
  assert.equal(feed(store).agents[0]!.content?.caption, "Final words");
  assert.ok(performance.now() - started < 200);
});

test("agent names read like the scoreboard", () => {
  assert.equal(agentName({ title: "CAMPS: find every built camp" }), "CAMPS");
  assert.equal(agentName({ title: "Subagent: Fix the login page" }), "FIX THE LOGIN");
  assert.equal(agentName({ title: "A very long title before a colon here: x" }), "A VERY LONG");
  assert.equal(agentName({ title: "x", vibeWorker: { name: "Scout" } as never }), "SCOUT");
});

test("redzone includes model and role on agents and carries all active swarm workers", () => {
  const store = world((add) => {
    for (let i = 1; i <= 32; i++) {
      add(agent(`w${i}`, { status: "running", model: i <= 10 ? "ollama/@mini/Local-Fast" : "grok/grok-4.7", role: i <= 10 ? "fast_scout" : "builder" }), "running");
    }
  });
  const f = feed(store);
  assert.equal(f.agents.length, 32);
  const local = f.agents.find((a) => a.id === "w1")!;
  assert.equal(local.model, "ollama/@mini/Local-Fast");
  assert.equal(local.role, "fast_scout");
});
