// The memory plugin's own model requests (Hindsight's) reach the usage ledger as source `memory`: once each however
// often they are read, from where the last read stopped, and an older plugin without the RPC reports nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle } from "@apollo/plugin-sdk";
import { Store } from "../store.js";
import { IMPORT_OVERLAP_MS, importMemoryUsage, MEMORY_USAGE_RPC } from "../usage-import.js";

function plugin(answer: (params: { since: string | null }) => unknown) {
  const calls: { name: string; params: { since: string | null } }[] = [];
  const handle = {
    manifest: { id: "hindsight-memory", version: "0.1.0", protocolVersion: 1, server: "s.js", permissions: [], contributes: { memory: true } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "" }), stop: async () => {},
    callRpc: async (name: string, params: unknown) => {
      calls.push({ name, params: params as { since: string | null } });
      const a = answer(params as { since: string | null });
      if (a instanceof Error) throw a;
      return a;
    },
  } as unknown as PluginHandle;
  return { handle, calls };
}

const row = (id: string, startedAt: string, extra: Record<string, unknown> = {}) =>
  ({ id, model: "hindsight/claude-haiku-4-5", operation: "retain", startedAt, endedAt: startedAt, inputTokens: 1_000, outputTokens: 50, cacheReadTokens: null, error: null, ...extra });
const ledger = (store: Store) => (store as unknown as { db: { prepare(sql: string): { all(): Record<string, unknown>[] } } }).db
  .prepare("SELECT id, source, model, provider, input_tokens AS input, output_tokens AS output, error, thread_id AS thread, api_estimate_gap AS gap FROM usage_ledger_v1 ORDER BY started_at").all().map((r) => ({ ...r }));

test("memory requests are recorded once each, as source memory, and the next read starts from the newest seen", async () => {
  const store = new Store(":memory:");
  const t1 = "2026-11-05T09:00:00.000Z";
  const t2 = "2026-11-05T09:30:00.000Z";
  const { handle, calls } = plugin(() => ({ rows: [row("b", t2), row("a", t1, { inputTokens: null, outputTokens: null, error: "HTTP 529 overloaded" })], more: false }));
  assert.equal(await importMemoryUsage(store, handle), 2);
  assert.equal(await importMemoryUsage(store, handle), 2);
  assert.deepEqual(calls.map((c) => [c.name, c.params.since]), [[MEMORY_USAGE_RPC, null], [MEMORY_USAGE_RPC, new Date(Date.parse(t2) - IMPORT_OVERLAP_MS).toISOString()]]);
  assert.deepEqual(ledger(store), [
    { id: "hindsight-memory:a", source: "memory", model: "hindsight/claude-haiku-4-5", provider: "hindsight", input: null, output: null, error: "HTTP 529 overloaded", thread: null, gap: "no_usage" },
    { id: "hindsight-memory:b", source: "memory", model: "hindsight/claude-haiku-4-5", provider: "hindsight", input: 1_000, output: 50, error: null, thread: null, gap: "provider" },
  ], "read twice, recorded once");
  const a = store.usageAnalytics("all");
  assert.equal(a.requests, 2);
  assert.deepEqual(a.sources.map((s) => [s.source, s.requests]), [["memory", 2]]);
  assert.equal(a.requestsWithoutUsageFailed, 1);
});

test("no memory plugin, or one without the RPC, records nothing; a read cut short says so", async () => {
  const store = new Store(":memory:");
  assert.equal(await importMemoryUsage(store, null), 0);
  assert.equal(await importMemoryUsage(store, plugin(() => new Error("unknown rpc: usage/requests")).handle), 0);
  await assert.rejects(importMemoryUsage(store, plugin(() => new Error("hindsight usage failed: HTTP 500")).handle), /HTTP 500/);
  await assert.rejects(importMemoryUsage(store, plugin(() => ({ nope: true })).handle), /returned no usage rows/);
  await assert.rejects(importMemoryUsage(store, plugin(() => ({ rows: [row("x", "2026-11-05T10:00:00.000Z")], more: true })).handle), /older ones skipped/);
  assert.equal(ledger(store).length, 1, "the rows it did return are kept");
});
