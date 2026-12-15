import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { Provider, ProviderEvent } from "@apollo/plugin-sdk";
import type { ModelRequestItem, Thread, UsageDetail } from "@apollo/protocol";
import { forkThread } from "../sessions.js";
import { Store } from "../store.js";
import { RATE_CARDS } from "../api-prices.js";
import { meteredProvider, sanitiseProviderError } from "../usage-meter.js";

const NOW = Date.parse("2026-10-18T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function thread(id: string, over: Partial<Thread> = {}): Thread {
  const at = iso(NOW - 10 * 86_400_000);
  return { id, title: id, projectRoot: null, projectLabel: null, connectionId: "local", model: "claude/opus", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null, ...over };
}

function request(id: string, threadId: string, over: Partial<ModelRequestItem> = {}): ModelRequestItem {
  const at = iso(NOW - 3_600_000);
  return {
    id, threadId, turnId: "turn", createdAt: at, kind: "model_request", model: "claude/opus", thinking: null,
    startedAt: at, firstTokenAt: at, endedAt: iso(NOW - 3_590_000), inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, toolCalls: 0, error: null, ...over,
  };
}

function seed(store: Store, id = "t1") {
  store.appendEvent({ type: "thread/created", thread: thread(id) });
  store.appendEvent({ type: "turn/started", turn: { id: "turn", threadId: id, index: 1, status: "completed", startedAt: iso(NOW - 3_600_000), endedAt: iso(NOW - 3_500_000), error: null } });
  store.appendEvent({ type: "item/completed", item: request(`${id}-r1`, id, { costUsd: 0.25 }) });
}

test("usage totals add only reported tokens and prices; a missing report stays unreported", () => {
  const store = new Store(":memory:");
  seed(store);
  store.appendEvent({ type: "item/completed", item: request("r2", "t1", { model: "codex/gpt", inputTokens: null, outputTokens: null, cacheReadTokens: null }) });
  store.appendEvent({ type: "item/completed", item: request("r3", "t1", { inputTokens: 5, outputTokens: null, cacheReadTokens: null, costUsd: 1.5, startedAt: iso(NOW - 30 * 3_600_000) }) });
  store.appendEvent({ type: "item/completed", item: request("running", "t1", { endedAt: null, inputTokens: 999 }) });
  const r = store.usageAnalytics("all", NOW);
  assert.deepEqual([r.requests, r.requestsWithUsage, r.requestsWithoutUsage], [3, 2, 1]);
  assert.deepEqual([r.inputTokens, r.outputTokens, r.cacheReadTokens, r.costUsd], [105, 20, 40, 1.75]);
  assert.deepEqual([r.requestsWithCost, r.requestsWithoutCost], [2, 1]);
  assert.equal(r.models[0]?.model, "claude/opus");
  const codex = r.models.find((m) => m.model === "codex/gpt")!;
  assert.deepEqual([codex.provider, codex.requestsWithoutUsage, codex.costUsd], ["codex", 1, null]);
  // Days carry their own partial-price counts.
  const today = r.days.find((d) => d.day === "2026-10-18")!;
  assert.deepEqual([today.requests, today.requestsWithCost, today.requestsWithoutCost, today.costUsd], [2, 1, 1, 0.25]);
  assert.deepEqual(r.sources.map((s) => [s.source, s.requests]), [["chat", 3]]);
  store.close();
});

test("ranges filter by start time; a range with no price reports none", () => {
  const store = new Store(":memory:");
  seed(store);
  store.appendEvent({ type: "item/completed", item: request("old", "t1", { startedAt: iso(NOW - 20 * 86_400_000), costUsd: 9 }) });
  store.appendEvent({ type: "item/completed", item: request("edge", "t1", { startedAt: iso(NOW - 86_400_000) }) });
  assert.equal(store.usageAnalytics("24h", NOW).requests, 2, "the window includes its first instant");
  assert.equal(store.usageAnalytics("7d", NOW).costUsd, 0.25);
  assert.equal(store.usageAnalytics("30d", NOW).requests, 3);
  assert.equal(store.usageAnalytics("24h", NOW + 30 * 86_400_000).costUsd, null);
  store.close();
});

test("negative and non-finite numbers are stored as unreported, never as zero or a price", () => {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread: thread("t1") });
  store.appendEvent({ type: "item/completed", item: request("bad", "t1", { inputTokens: Number.NaN, outputTokens: -1, cacheReadTokens: -5, costUsd: Number.POSITIVE_INFINITY }) });
  store.appendEvent({ type: "item/completed", item: request("nodate", "t1", { startedAt: "not-a-date" }) });
  const r = store.usageAnalytics("all", NOW);
  assert.deepEqual([r.requests, r.requestsWithUsage, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.costUsd], [1, 0, 0, 0, 0, null]);
  assert.equal(r.days[0]?.costUsd, null);
  store.close();
});

test("clearing or deleting a chat keeps its recorded usage", () => {
  const store = new Store(":memory:");
  seed(store, "a");
  seed(store, "b");
  store.purgeThread("a");
  store.appendEvent({ type: "thread/deleted", threadId: "b" });
  const r = store.usageAnalytics("all", NOW);
  assert.deepEqual([r.requests, r.inputTokens, r.costUsd], [2, 200, 0.5]);
  store.close();
});

test("a fork's copied history is not counted again, and its own new requests are", () => {
  const store = new Store(":memory:");
  seed(store);
  const fork = forkThread(store, "t1");
  assert.equal(store.items(fork.id).filter((i) => i.kind === "model_request").length, 1, "the fork still shows the copied request");
  assert.equal(store.usageAnalytics("all", NOW).requests, 1);
  // A request that runs in the fork is started there first, as the agent does; even a skewed clock cannot hide it.
  const own = request("fork-new", fork.id, { startedAt: iso(Date.parse(fork.createdAt) - 5000), endedAt: null });
  store.appendEvent({ type: "item/started", item: own });
  store.appendEvent({ type: "item/completed", item: { ...own, endedAt: fork.createdAt } });
  forkThread(store, fork.id);
  const r = store.usageAnalytics("all", Date.now());
  assert.deepEqual([r.requests, r.inputTokens], [2, 200]);
  store.close();
});

test("an existing database is backfilled once from its surviving request records", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ledger-"));
  const path = join(dir, "apollo.db");
  try {
    const first = new Store(path);
    seed(first);
    first.close();
    // Simulate a database from before the ledger: rows gone, marker gone, items intact.
    const raw = new DatabaseSync(path);
    raw.exec("DELETE FROM usage_ledger_v1; DELETE FROM kv WHERE key = 'usage_ledger_v1';");
    raw.close();
    const upgraded = new Store(path);
    assert.equal(upgraded.usageAnalytics("all", NOW).requests, 1);
    upgraded.appendEvent({ type: "thread/deleted", threadId: "t1" });
    upgraded.close();
    const reopened = new Store(path);
    assert.equal(reopened.usageAnalytics("all", NOW).requests, 1, "backfill runs once; a later delete loses nothing");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("side requests are recorded with their source and the usage the provider reported", async () => {
  const store = new Store(":memory:");
  const fake = (events: ProviderEvent[]): Provider => ({ listModels: async () => [], async *stream() { yield* events; } });
  const done: ProviderEvent = { type: "done", finishReason: "stop", usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 10, costUsd: 0.01 } };
  const drain = async (p: Provider) => { for await (const _ of p.stream({ model: "openrouter/x/y", messages: [], tools: [] })) void _; };
  await drain(meteredProvider(fake([{ type: "text", text: "s" }, done]), store, { threadId: "t1", source: "compaction" }));
  await drain(meteredProvider(fake([{ type: "error", message: "key sk-secret rejected", retryable: false }]), store, { threadId: null, source: "btw" }));
  const r = store.usageAnalytics("all");
  assert.deepEqual(r.sources.map((s) => [s.source, s.requests]).sort(), [["btw", 1], ["compaction", 1]]);
  assert.deepEqual([r.inputTokens, r.outputTokens, r.cacheReadTokens, r.costUsd], [50, 5, 10, 0.01]);
  assert.equal(r.models[0]?.provider, "openrouter");
  const errors = store.db.prepare("SELECT error FROM usage_ledger_v1 ORDER BY error").all() as { error: string | null }[];
  assert.deepEqual(errors.map((e) => e.error), [null, "key sk-secret rejected"], "short sanitised provider message is kept");
  store.close();
});

test("a provider's own loop is counted with every model call's tokens; its last call alone stays on the request", () => {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread: thread("t1") });
  // Claude Code ran two model calls inside one Apollo request: the item's fields are the last call (the context it used).
  store.appendEvent({ type: "item/completed", item: request("loop", "t1", {
    inputTokens: 325, outputTokens: 42, cacheReadTokens: 300, toolCalls: 1,
    run: { modelCalls: 2, inputTokens: 440, outputTokens: 84, cacheReadTokens: 400 },
  }) });
  store.appendEvent({ type: "item/completed", item: request("single", "t1", { model: "openrouter/x/y" }) });
  // Malformed totals are ignored, never half-counted: the request keeps what its own fields reported.
  store.appendEvent({ type: "item/completed", item: request("one-call", "t1", { run: { modelCalls: 1, inputTokens: 9_999, outputTokens: 9_999, cacheReadTokens: 0 } }) });
  store.appendEvent({ type: "item/completed", item: request("negative", "t1", { run: { modelCalls: 3, inputTokens: -1, outputTokens: 5, cacheReadTokens: 0 } }) });
  const r = store.usageAnalytics("all", NOW);
  assert.deepEqual([r.requests, r.inputTokens, r.outputTokens, r.cacheReadTokens], [4, 440 + 100 * 3, 84 + 20 * 3, 400 + 40 * 3]);
  assert.deepEqual([r.modelCalls, r.requestsWithModelCalls], [2, 1], "only the request that totalled its loop counts calls");
  const claude = r.models.find((m) => m.model === "claude/opus")!;
  assert.deepEqual([claude.requests, claude.modelCalls, claude.requestsWithModelCalls], [3, 2, 1]);
  assert.equal(r.models.find((m) => m.model === "openrouter/x/y")!.requestsWithModelCalls, 0);
  const item = store.items("t1").find((i) => i.id === "loop") as ModelRequestItem;
  assert.deepEqual([item.inputTokens, item.outputTokens, item.run?.modelCalls], [325, 42, 2], "the transcript keeps the last call's numbers");
  store.close();
});

test("side requests that ran a provider loop record its totals", async () => {
  const store = new Store(":memory:");
  const provider: Provider = {
    listModels: async () => [],
    async *stream() {
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 30, outputTokens: 4, cacheReadTokens: 20, run: { modelCalls: 3, inputTokens: 75, outputTokens: 12, cacheReadTokens: 50 } } };
    },
  };
  for await (const _ of meteredProvider(provider, store, { threadId: "t1", source: "compaction" }).stream({ model: "claude/opus", messages: [], tools: [] })) void _;
  const r = store.usageAnalytics("all");
  assert.deepEqual([r.inputTokens, r.outputTokens, r.cacheReadTokens, r.modelCalls, r.requestsWithModelCalls, r.costUsd], [75, 12, 50, 3, 1, null]);
  store.close();
});

test("a ledger from before model-call counts gains the column and keeps every earlier row as recorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ledger-calls-"));
  const path = join(dir, "apollo.db");
  try {
    const first = new Store(path);
    seed(first);
    first.close();
    // Simulate the previous schema: the same table without model_calls, with its rows and marker intact.
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE old AS SELECT id, thread_id, source, model, provider, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cost_usd, tool_calls, error FROM usage_ledger_v1;
      DROP TABLE usage_ledger_v1; ALTER TABLE old RENAME TO usage_ledger_v1;`);
    raw.close();
    const upgraded = new Store(path);
    const r = upgraded.usageAnalytics("all", NOW);
    assert.deepEqual([r.requests, r.inputTokens, r.outputTokens, r.costUsd, r.modelCalls, r.requestsWithModelCalls], [1, 100, 20, 0.25, 0, 0], "no earlier row is rewritten or given a call count");
    upgraded.appendEvent({ type: "item/completed", item: request("new", "t1", { run: { modelCalls: 4, inputTokens: 400, outputTokens: 40, cacheReadTokens: 100 } }) });
    assert.deepEqual([upgraded.usageAnalytics("all", NOW).modelCalls, upgraded.usageAnalytics("all", NOW).inputTokens], [4, 500]);
    upgraded.close();
    // Opening again does not try to add the column twice.
    new Store(path).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const detail = (over: Partial<UsageDetail> = {}): UsageDetail => ({
  cacheWriteTokens: 30, reasoningTokens: 5, upstreamModels: ["claude-opus-5-5"], apiEstimateUsd: 0.5, rateCards: ["anthropic-api-2026-10-24"], estimateGap: null, ...over,
});

test("API-equivalent estimates sum only priced requests; every other request is counted under its reason", () => {
  const store = new Store(":memory:");
  store.appendEvent({ type: "thread/created", thread: thread("t1") });
  store.appendEvent({ type: "thread/created", thread: thread("agent", { title: "Scan", parentThreadId: "t1", lineageKind: "subagent" }) });
  store.appendEvent({ type: "thread/created", thread: thread("gone") });
  store.appendEvent({ type: "item/completed", item: request("priced", "t1", { usageDetail: detail() }) });
  store.appendEvent({ type: "item/completed", item: request("priced2", "agent", { usageDetail: detail({ apiEstimateUsd: 0.25, cacheWriteTokens: 10, reasoningTokens: null }) }) });
  store.appendEvent({ type: "item/completed", item: request("fast", "agent", { usageDetail: detail({ apiEstimateUsd: null, rateCards: [], estimateGap: "pricing_condition" }) }) });
  store.appendEvent({ type: "item/completed", item: request("old", "gone") });
  store.appendEvent({ type: "item/completed", item: request("silent", "gone", { inputTokens: null, outputTokens: null, cacheReadTokens: null }) });
  store.appendEvent({ type: "thread/deleted", threadId: "gone" });
  const r = store.usageAnalytics("all", NOW);
  assert.deepEqual([r.requests, r.apiEstimateUsd, r.requestsEstimated, r.costUsd], [5, 0.75, 2, null], "an estimate is never a reported price");
  assert.deepEqual([r.cacheWriteTokens, r.requestsWithCacheWrite, r.reasoningTokens, r.requestsWithReasoning], [70, 3, 10, 2]);
  assert.deepEqual(r.estimateGaps, [{ gap: "no_usage", requests: 1 }, { gap: "not_recorded", requests: 1 }, { gap: "pricing_condition", requests: 1 }]);
  assert.deepEqual(r.rateCards?.map((c) => c.id), RATE_CARDS.map((c) => c.id));
  assert.deepEqual([r.billedEstimateUsd, r.requestsBilledEstimated, r.requestsRecovered, r.billedByProvider], [null, 0, 0, []], "a subscription's estimate is never a charge");
  // Chats and agent threads, a deleted chat kept without its title.
  const chats = Object.fromEntries((r.chats ?? []).map((c) => [c.threadId, [c.title, c.parentThreadId, c.requests, c.apiEstimateUsd]]));
  assert.deepEqual(chats, { t1: ["t1", null, 1, 0.5], agent: ["Scan", "t1", 2, 0.25], gone: [null, null, 2, null] });
  store.close();
});

test("pay-per-use requests are priced from their totals as the likely charge, earlier rows included once a host publishes its prices", () => {
  const store = new Store(":memory:");
  const tuesdayPeak = "2026-12-08T02:30:00.000Z";
  const row = (id: string, model: string, over: Partial<Parameters<Store["recordUsage"]>[0]> = {}) =>
    store.recordUsage({ id, threadId: null, source: "chat", model, startedAt: tuesdayPeak, endedAt: tuesdayPeak, inputTokens: 1_000_000, outputTokens: 10_000, cacheReadTokens: 900_000, ...over });
  row("ds", "deepseek/deepseek-flash");
  row("grok", "grok/grok-4.7", { inputTokens: 1_000, cacheReadTokens: 0, outputTokens: 1_000 });
  row("ref", "custom-r/q");
  row("ref-failed", "custom-r/q", { inputTokens: null, outputTokens: null, cacheReadTokens: null, error: "boom" });
  let r = store.usageAnalytics("all");
  const ds = (100_000 * 0.3 + 900_000 * 0.006 + 10_000 * 1.2) / 1e6;
  const grok = (1_000 * 2 + 1_000 * 6) / 1e6;
  assert.deepEqual([r.requestsEstimated, r.requestsBilledEstimated], [2, 1], "the custom API has published no prices yet");
  assert.ok(Math.abs(r.billedEstimateUsd! - ds) < 1e-12 && Math.abs(r.apiEstimateUsd! - (ds + grok)) < 1e-12);
  assert.deepEqual(r.estimateGaps, [{ gap: "no_usage", requests: 1 }, { gap: "not_recorded", requests: 1 }]);

  assert.equal(store.updateHostPrices("custom-r", "R", { q: { input: 0.05, cached: 0.0075, output: 0.16 } }, "https://r.example/v1/models", Date.parse(tuesdayPeak)), true);
  assert.equal(store.updateHostPrices("custom-r", "R", { q: { input: 0.05, cached: 0.0075, output: 0.16 } }, "https://r.example/v1/models"), false, "the same prices keep the card");
  assert.equal(store.repriceLedger(), 1, "only the row that can now be priced");
  assert.equal(store.repriceLedger(), 0);
  r = store.usageAnalytics("all");
  const ref = (100_000 * 0.05 + 900_000 * 0.0075 + 10_000 * 0.16) / 1e6;
  assert.equal(r.requestsBilledEstimated, 2);
  assert.ok(Math.abs(r.billedEstimateUsd! - (ds + ref)) < 1e-12);
  assert.ok(r.rateCards?.some((c) => c.id === "custom-r-published-2026-12-08" && c.label === "R published prices" && !("models" in c)));
  assert.deepEqual(r.billedByProvider?.map((p) => [p.provider, p.requests, p.requestsWithUsage]), [["deepseek", 1, 1], ["custom-r", 2, 1]], "most priced first, every request of the provider counted");
  // A new row from the same host is priced as it is recorded.
  row("ref2", "custom-r/q");
  assert.equal(store.usageAnalytics("all").requestsBilledEstimated, 3);
  store.close();
});

test("pay-per-use totals add reported prices to pay-per-use estimates, and providers' own daily spend is kept apart by range", () => {
  const store = new Store(":memory:");
  const at = "2026-12-08T02:30:00.000Z";
  store.recordUsage({ id: "ds", threadId: null, source: "chat", model: "deepseek/deepseek-flash", startedAt: at, endedAt: at, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 });
  store.recordUsage({ id: "or", threadId: null, source: "chat", model: "openrouter/z-ai/glm-5.3", startedAt: at, endedAt: at, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, costUsd: 0.5 });
  store.recordUsage({ id: "sub", threadId: null, source: "chat", model: "grok/grok-4.7", startedAt: at, endedAt: at, inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0 });
  const now = Date.parse("2026-12-10T12:00:00Z");
  store.setExternalSpend("fal", { "2026-12-01": 2, "2026-12-10": 0.25, "2026-12-09": 0, bad: 5 }, now);
  const all = store.usageAnalytics("all", now);
  assert.ok(Math.abs(all.payPerUseUsd! - (0.3 + 0.5)) < 1e-12, "DeepSeek at its own rate plus OpenRouter's reported price; the subscription is not spend");
  assert.equal(all.requestsPayPerUse, 2);
  assert.deepEqual(all.externalSpend, [{ provider: "fal", usd: 2.25, through: now }]);
  assert.deepEqual(store.usageAnalytics("24h", now).externalSpend, [{ provider: "fal", usd: 0.25, through: now }], "only the days the range touches");
  store.close();
});

test("side requests record the per-call detail and estimate their provider reported", async () => {
  const store = new Store(":memory:");
  const call = { model: "claude-opus-5-5", inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteByTtl: { "5m": 0, "1h": 0 }, outputTokens: 0 };
  const provider: Provider = { listModels: async () => [], async *stream() { yield { type: "done", finishReason: "stop", usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, calls: [call] } }; } };
  for await (const _ of meteredProvider(provider, store, { threadId: null, source: "compaction" }).stream({ model: "claude/opus", messages: [], tools: [] })) void _;
  const r = store.usageAnalytics("all");
  assert.deepEqual([r.apiEstimateUsd, r.requestsEstimated, r.cacheWriteTokens, r.estimateGaps], [4, 1, 0, []], "1M ordinary input on Opus 5.5 is $4 at list price");
  store.close();
});

test("rows from before per-call detail keep their numbers and read as not recorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ledger-detail-"));
  const path = join(dir, "apollo.db");
  try {
    const first = new Store(path);
    seed(first);
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE old AS SELECT id, thread_id, source, model, provider, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cost_usd, tool_calls, error, model_calls FROM usage_ledger_v1;
      DROP TABLE usage_ledger_v1; ALTER TABLE old RENAME TO usage_ledger_v1;`);
    raw.close();
    const upgraded = new Store(path);
    const r = upgraded.usageAnalytics("all", NOW);
    assert.deepEqual([r.requests, r.inputTokens, r.costUsd, r.apiEstimateUsd, r.requestsEstimated, r.requestsWithCacheWrite], [1, 100, 0.25, null, 0, 0]);
    assert.deepEqual(r.estimateGaps, [{ gap: "not_recorded", requests: 1 }]);
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a request whose calls could not all be named keeps its tokens but gets no estimate, recorded as incomplete", async () => {
  const store = new Store(":memory:");
  // claude-agent reports an empty call list when a response named no model; the core must not price it from the alias.
  const provider: Provider = { listModels: async () => [], async *stream() { yield { type: "done", finishReason: "stop", usage: { inputTokens: 57, outputTokens: 1, cacheReadTokens: 50, calls: [] } }; } };
  for await (const _ of meteredProvider(provider, store, { threadId: null, source: "compaction" }).stream({ model: "claude/opus", messages: [], tools: [] })) void _;
  const r = store.usageAnalytics("all");
  assert.deepEqual([r.inputTokens, r.apiEstimateUsd, r.requestsEstimated, r.estimateGaps], [57, null, 0, [{ gap: "incomplete", requests: 1 }]]);
  store.close();
});

test("sanitiseProviderError strips Bearer tails, keys, and base64/hex runs, caps at 200 chars, and falls back when empty", () => {
  assert.equal(sanitiseProviderError(null), "provider error");
  assert.equal(sanitiseProviderError("   \n\t "), "provider error");
  assert.equal(sanitiseProviderError("HTTP 401: Bearer secret-token-value more"), "HTTP 401: Bearer [redacted]");
  assert.equal(sanitiseProviderError("bad key a1b2c3d4e5f60718293a4b5c6d7e8f90 rejected"), "bad key [redacted] rejected");
  assert.equal(sanitiseProviderError("bad key sk-ant-api03-abcdefghijklmnop rejected"), "bad key [redacted] rejected");
  assert.equal(sanitiseProviderError("token YWFhYWFhYWFhYWFhYWFhYWFhYWFh failed"), "token [redacted] failed");
  assert.equal(
    sanitiseProviderError("You've hit your limit · resets 3am (America/Chicago) on claude-opus-4-5-20251101"),
    "You've hit your limit · resets 3am (America/Chicago) on claude-opus-4-5-20251101",
  );
  assert.equal(sanitiseProviderError("Timezone resets 3am (America/Indiana/Indianapolis)"), "Timezone resets 3am (America/Indiana/Indianapolis)");
  const longMsg = "err ".repeat(80);
  assert.ok(sanitiseProviderError(longMsg).length <= 200);
});
