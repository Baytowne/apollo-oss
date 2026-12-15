// Streaming snippets (`item/delta`) of completed items are deleted, at completion and by the one-time backlog pruner,
// without changing what any reader sees; the kept fold matches a fresh one; the reader worker answers like the store.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventEnvelope, Item, ModelRequestItem, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import { BLOAT_PRUNE_KEY, DELTA_PRUNE_KEY, fold, RpcError, Store } from "../store.js";
import { StoreReader } from "../store-reader.js";
import { startBloatPruner, startDeltaPruner } from "../delta-prune.js";

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = { id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c", model: "fake/test", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
const turn: Turn = { id: "turn1", threadId: "th1", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
const base = { threadId: "th1", turnId: "turn1", createdAt: at };
const msg = (id: string, text = "", complete = false): Item => ({ ...base, id, kind: "assistant_message", text, complete });
const tool: ToolCallItem = { ...base, id: "t1", kind: "tool_call", toolCallId: "c1", name: "bash", title: "$ ls", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: at, endedAt: null };
const text = (itemId: string, t: string) => ({ type: "item/delta" as const, threadId: "th1", itemId, delta: { type: "text" as const, text: t } });
const deltas = (store: Store) => store.replay(0, undefined, 5000).events.filter((e) => e.event.type === "item/delta").map((e) => (e.event.type === "item/delta" ? e.event.itemId : ""));

/** a1 and t1 stream; a2 streams and is never completed (cut off). */
function stream(store: Store): void {
  store.appendEvent({ type: "thread/created", thread });
  store.appendEvent({ type: "turn/started", turn });
  store.appendEvent({ type: "item/started", item: msg("a1") });
  store.appendEvent(text("a1", "hel"));
  store.appendEvent({ type: "item/started", item: tool });
  store.appendEvent({ type: "item/delta", threadId: "th1", itemId: "t1", delta: { type: "tool_content", content: { type: "terminal", command: "ls", output: "a", exitCode: null } } });
  store.appendEvent(text("a1", "lo"));
  store.appendEvent({ type: "item/started", item: msg("a2") });
  store.appendEvent(text("a2", "cut"));
}
function complete(store: Store): void {
  store.appendEvent({ type: "item/completed", item: msg("a1", "hello", true) });
  store.appendEvent({ type: "item/completed", item: { ...tool, status: "completed", output: "a", content: [{ type: "terminal", command: "ls", output: "a", exitCode: 0 }], endedAt: at } });
}

test("a completion drops its item's snippets; folds, replay head and a cut-off item are unchanged", () => {
  const store = new Store(":memory:");
  const seen: EventEnvelope[] = [];
  store.onEvent((e) => seen.push(e));
  stream(store);
  complete(store);
  assert.deepEqual(deltas(store), ["a2"]);
  assert.deepEqual(store.snapshot("th1").items, fold(seen).items, "the same as folding every event ever appended");
  assert.equal(store.seq(), seen.at(-1)!.seq);
  store.appendEvent({ type: "turn/ended", turn: { ...turn, status: "completed", endedAt: at } });
  assert.equal(store.seq(), seen.at(-1)!.seq, "the head only moves forward");
  store.close();
});

test("the backlog pruner deletes older snippets in steps, resumes after a restart and keeps a cut-off item's", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-prune-"));
  try {
    const path = join(dir, "apollo.db");
    let store = new Store(path);
    stream(store);
    store.close();
    // A new process never saw these items stream, so their completions leave the snippets for the backlog.
    store = new Store(path);
    complete(store);
    const before = fold(store.threadEvents("th1"));
    assert.equal(deltas(store).length, 4);
    assert.equal(store.pruneSnippetBacklog(3).done, false);
    store.close();
    store = new Store(path);
    let steps = 1;
    while (!store.pruneSnippetBacklog(3).done) steps++;
    assert.ok(steps > 2, `it took ${steps} steps`);
    assert.deepEqual(deltas(store), ["a2"]);
    assert.deepEqual(fold(store.threadEvents("th1")), before);
    assert.equal(store.getKv(DELTA_PRUNE_KEY), "done");
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'delta_prune_v1_completed'").get(), undefined);
    assert.equal(store.pruneSnippetBacklog(3).done, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with the reader worker finding them, the pruner deletes the same snippets; a new worker rebuilds what lies above", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-prune-worker-"));
  const path = join(dir, "apollo.db");
  let store = new Store(path);
  let reader: StoreReader | null = null;
  try {
    stream(store);
    store.close();
    store = new Store(path);
    complete(store);
    const before = fold(store.threadEvents("th1"));
    // As if an earlier run had already looked at the completions: only a worker that reads the log above the cursor
    // knows a1 and t1 completed.
    const head = store.seq();
    store.setKv(DELTA_PRUNE_KEY, JSON.stringify({ next: head - 2, from: head }));
    reader = new StoreReader(path, store);
    const logs: string[] = [];
    startDeltaPruner(store, (m) => logs.push(m), { reader, delayMs: 0, pauseMs: 0 });
    for (let n = 0; store.getKv(DELTA_PRUNE_KEY) !== "done" && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getKv(DELTA_PRUNE_KEY), "done");
    assert.deepEqual(deltas(store), ["a2"]);
    assert.deepEqual(fold(store.threadEvents("th1")), before);
    assert.ok(!logs.some((m) => m.includes("main thread:")), logs.join("\n"));
  } finally {
    await reader?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a kept fold matches a fresh fold as events arrive, and a purge starts it over", () => {
  const store = new Store(":memory:");
  stream(store);
  assert.deepEqual(store.threadFold("th1").result(), fold(store.threadEvents("th1")));
  const kept = store.items("th1");
  store.appendEvent(text("a2", "!"));
  store.appendEvent({ type: "approval/requested", request: { ...base, id: "r1", kind: "approval_request", requestId: "q", toolCallId: "c1", toolName: "bash", tier: "exec", title: "ls", content: [], decision: null, expiresAt: at } });
  store.appendEvent({ type: "approval/resolved", threadId: "th1", requestId: "q", decision: "deny" });
  complete(store);
  assert.ok(store.hasFold("th1"));
  assert.deepEqual(store.threadFold("th1").result(), fold(store.threadEvents("th1")));
  assert.equal(kept.find((i) => i.id === "a2")?.kind === "assistant_message" && (kept.find((i) => i.id === "a2") as { text: string }).text, "cut", "an earlier result stays as it was");
  store.purgeThread("th1");
  store.appendEvent({ type: "thread/created", thread });
  assert.deepEqual(store.snapshot("th1").items, []);
  store.close();
});

test("the reader worker answers thread/get and events/replay as the store does, and checkpoints while it runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-reader-"));
  const store = new Store(join(dir, "apollo.db"));
  const reader = new StoreReader(join(dir, "apollo.db"), store);
  try {
    stream(store);
    complete(store);
    assert.deepEqual(await reader.snapshot("th1"), store.snapshot("th1"));
    assert.deepEqual(await reader.snapshot("th1", { turnLimit: 1 }), store.snapshot("th1", { turnLimit: 1 }));
    assert.deepEqual(await reader.replay(2, "th1", 3), store.replay(2, "th1", 3));
    assert.deepEqual(await reader.replay(0, undefined, 500, true), store.replay(0, undefined, 500, true));
    await assert.rejects(reader.snapshot("nope"), (e) => e instanceof RpcError && e.code === "not_found");
    const auto = () => Number((store.db.prepare("PRAGMA wal_autocheckpoint").get() as { wal_autocheckpoint: number }).wal_autocheckpoint);
    assert.equal(auto(), 0, "the worker checkpoints, the main connection does not");
    await reader.close();
    assert.equal(auto(), 1000, "without the worker the main connection checkpoints again");
  } finally {
    await reader.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("items table keeps only in-flight tool calls and model requests; Store compacts oversized diffs centrally", () => {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread });
  store.appendEvent({ type: "turn/started", turn });
  store.appendEvent({ type: "item/started", item: msg("a1") });
  store.appendEvent({ type: "item/started", item: tool });
  const mr: ModelRequestItem = {
    ...base, id: "mr1", kind: "model_request", model: "fake/test", thinking: null,
    startedAt: at, firstTokenAt: null, endedAt: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, costUsd: null, toolCalls: 0, error: null,
  };
  store.appendEvent({ type: "item/started", item: mr });

  const itemIds = () => (store.db.prepare("SELECT id FROM items ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(itemIds(), ["mr1", "t1"], "messages are not mirrored into items; in-flight tool_call and model_request are");

  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}: ${"x".repeat(40)}`);
  const oldText = lines.join("\n");
  const nextLines = [...lines];
  nextLines[500] = "line 500: CHANGED";
  const newText = nextLines.join("\n");
  store.appendEvent({
    type: "item/completed",
    item: { ...tool, status: "completed", output: "ok", content: [{ type: "diff", path: "big.ts", oldText, newText }], endedAt: at },
  });
  store.appendEvent({ type: "item/completed", item: msg("a1", "done", true) });
  store.appendEvent({ type: "item/completed", item: { ...mr, endedAt: at, inputTokens: 10, outputTokens: 5 } });

  assert.deepEqual(itemIds(), ["mr1"], "completed tool_call is removed from items while model_request remains");
  const snapTool = store.snapshot("th1").items.find((i): i is ToolCallItem => i.id === "t1")!;
  const diff = snapTool.content[0]!;
  assert.equal(diff.type, "diff");
  if (diff.type === "diff") {
    assert.ok(diff.oldText.length < 2000 && diff.newText.length < 2000, "Store.boundContent compacted oversized diff");
    assert.ok(diff.newText.includes("line 500: CHANGED"));
  }
  store.close();
});

test("startBloatPruner removes legacy duplicate items rows and compacts historical oversized diffs without losing state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-bloat-prune-"));
  const path = join(dir, "apollo.db");
  const store = new Store(path);
  let stop: (() => void) | null = null;
  try {
    store.appendEvent({ type: "thread/created", thread });
    store.appendEvent({ type: "turn/started", turn });
    // Simulate an in-flight tool call that must survive pruning, plus a completed model_request that must survive.
    store.appendEvent({ type: "item/started", item: { ...tool, id: "t-live" } });
    const mr: ModelRequestItem = {
      ...base, id: "mr-done", kind: "model_request", model: "fake/test", thinking: null,
      startedAt: at, firstTokenAt: at, endedAt: at, inputTokens: 10, outputTokens: 5, cacheReadTokens: null, costUsd: null, toolCalls: 0, error: null,
    };
    store.appendEvent({ type: "item/completed", item: mr });

    // Inject legacy duplicate rows directly into `items` and an uncompacted 80 KB diff event directly into `events`.
    const oldLines = Array.from({ length: 1200 }, (_, i) => `row ${i}: ${"a".repeat(35)}`);
    const newLines = [...oldLines];
    newLines[600] = "row 600: UPDATED";
    const bigTool: ToolCallItem = {
      ...tool, id: "t-old", name: "edit_file", status: "completed", output: "Edited", endedAt: at,
      content: [{ type: "diff", path: "legacy.ts", oldText: oldLines.join("\n"), newText: newLines.join("\n") }],
    };
    store.db.prepare("INSERT INTO events (thread_id, at, json) VALUES (?, ?, ?)").run("th1", at, JSON.stringify({ type: "item/completed", item: bigTool }));
    store.db.prepare("INSERT INTO items (id, thread_id, json) VALUES (?, ?, ?)").run("t-old", "th1", JSON.stringify(bigTool));
    store.db.prepare("INSERT INTO items (id, thread_id, json) VALUES (?, ?, ?)").run("m-old", "th1", JSON.stringify(msg("m-old", "hello", true)));
    // Populate fold cache so we also verify cache invalidation after diff compaction.
    assert.ok(store.snapshot("th1").items.some((i) => i.id === "t-old"));

    const logs: string[] = [];
    stop = startBloatPruner(store, (m) => logs.push(m), { delayMs: 0, pauseMs: 0, itemBatch: 1, diffSpan: 2 });
    for (let n = 0; store.getKv(BLOAT_PRUNE_KEY) !== "done" && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
    stop();
    stop = null;

    assert.equal(store.getKv(BLOAT_PRUNE_KEY), "done");
    const surviving = (store.db.prepare("SELECT id FROM items ORDER BY id").all() as { id: string }[]).map((r) => r.id);
    assert.deepEqual(surviving, ["mr-done", "t-live"]);
    const updated = store.snapshot("th1").items.find((i): i is ToolCallItem => i.id === "t-old")!;
    assert.equal(updated.content[0]?.type, "diff");
    if (updated.content[0]?.type === "diff") {
      assert.ok(updated.content[0].oldText.length < 2000 && updated.content[0].newText.length < 2000);
      assert.ok(updated.content[0].newText.includes("row 600: UPDATED"));
    }
    assert.ok(logs.some((l) => l.includes("db bloat cleanup done")), logs.join("\n"));
  } finally {
    stop?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const COMPACT_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../infra/apollo/deploy/apollo-db-compact.mjs");

// infra/ is the owner's deploy tooling and is not part of the public export; there this test has nothing to run.
test("apollo-db-compact.mjs --prune shrinks a bloated database while preserving threads, live items and max(seq)", { skip: !existsSync(COMPACT_SCRIPT) && "infra/ is not in this tree" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-compact-script-"));
  const dbPath = join(dir, "apollo.db");
  const script = COMPACT_SCRIPT;
  try {
    const store = new Store(dbPath);
    store.appendEvent({ type: "thread/created", thread });
    store.appendEvent({ type: "turn/started", turn });
    // In-flight tool_call + completed model_request must survive in `items`.
    store.appendEvent({ type: "item/started", item: { ...tool, id: "t-live" } });
    const mr: ModelRequestItem = {
      ...base, id: "mr1", kind: "model_request", model: "fake/test", thinking: null,
      startedAt: at, firstTokenAt: at, endedAt: at, inputTokens: 1, outputTokens: 1, cacheReadTokens: null, costUsd: null, toolCalls: 0, error: null,
    };
    store.appendEvent({ type: "item/completed", item: mr });

    // Inject historical bloat: old thread/updated duplicates, orphan events, legacy items rows, and 250 KiB diffs.
    const bigPad = "z".repeat(4000);
    for (let i = 0; i < 40; i++) {
      store.appendEvent({ type: "thread/updated", thread: { ...thread, title: `t-${i} ${bigPad}` } });
    }
    const oldLines = Array.from({ length: 2000 }, (_, i) => `l${i}:${"q".repeat(50)}`);
    const newLines = [...oldLines];
    newLines[1000] = "l1000:EDITED";
    for (let i = 0; i < 6; i++) {
      const bt: ToolCallItem = {
        ...tool, id: `old-diff-${i}`, name: "edit_file", status: "completed", output: "ok", endedAt: at,
        content: [{ type: "diff", path: `f${i}.ts`, oldText: oldLines.join("\n"), newText: newLines.join("\n") }],
      };
      store.db.prepare("INSERT INTO events (thread_id, at, json) VALUES (?, ?, ?)").run("th1", at, JSON.stringify({ type: "item/completed", item: bt }));
      store.db.prepare("INSERT INTO items (id, thread_id, json) VALUES (?, ?, ?)").run(bt.id, "th1", JSON.stringify(bt));
    }
    // Orphan non-tombstone event + tombstone event for a deleted thread.
    store.db.prepare("INSERT INTO events (thread_id, at, json) VALUES (?, ?, ?)").run("gone", at, JSON.stringify({ type: "item/completed", item: { ...msg("g1", "x".repeat(4000), true), threadId: "gone" } }));
    store.db.prepare("INSERT INTO events (thread_id, at, json) VALUES (?, ?, ?)").run("gone", at, JSON.stringify({ type: "thread/deleted", threadId: "gone" }));
    // Push head > 1005 seqs past the old thread/updated rows so they fall below the 1000-seq recency window.
    for (let i = 0; i < 1010; i++) store.appendEvent({ type: "thread/read", threadId: "th1", throughSeq: i + 1 });
    store.appendEvent({ type: "thread/updated", thread: { ...thread, title: "final-title" } });
    const headBefore = store.seq();
    const itemCountBefore = store.snapshot("th1").items.length;
    store.close();

    const sizeBefore = statSync(dbPath).size;
    const stdout = execFileSync(process.execPath, [script, dbPath, "--prune", "--no-backup"], { encoding: "utf8" });
    assert.match(stdout, /DB_COMPACT_OK/);
    assert.match(stdout, /pruned\(items=6, diffs=6, threadUpdates=40, orphans=1\)/);
    const sizeAfter = statSync(dbPath).size;
    assert.ok(sizeAfter < sizeBefore * 0.5, `expected DB to shrink >50%, got ${sizeBefore} -> ${sizeAfter}`);

    const reopened = new Store(dbPath);
    assert.equal(reopened.seq(), headBefore, "events max(seq) is preserved");
    assert.equal(reopened.getKv(BLOAT_PRUNE_KEY), "done");
    assert.equal(reopened.snapshot("th1").items.length, itemCountBefore);
    assert.equal(reopened.getThread("th1")?.title, "final-title");
    assert.deepEqual(
      (reopened.db.prepare("SELECT id FROM items ORDER BY id").all() as { id: string }[]).map((r) => r.id),
      ["mr1", "t-live"],
    );
    const goneEvents = reopened.threadEvents("gone");
    assert.equal(goneEvents.length, 1);
    assert.equal(goneEvents[0]?.event.type, "thread/deleted");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
