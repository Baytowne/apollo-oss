// The usage ledger holds every model request with what it used: requests stopped or steered before `done` keep the
// running total their provider reported, the image-description helper's requests are metered, analytics says why a
// request has no tokens, and idle compaction does not retry a failed chat at every sweep.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { Agent, IDLE_RETRY_MS } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";
import { meteredProvider } from "../usage-meter.js";

type Usage = NonNullable<Extract<ProviderEvent, { type: "done" }>["usage"]>;
const done = (usage: Usage | null = null): ProviderEvent => ({ type: "done", finishReason: "stop", usage });
const isSummary = (req: ProviderRequest) => req.tools.length === 0;
const runner = {
  exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => "/home/u",
};

function handle(id: string, provider: Provider): PluginHandle {
  return {
    manifest: { id, version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: [id], tools: [{ name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } }] } },
    state: "active", error: null, provider, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "ok" }), callRpc: async () => null, stop: async () => {},
  };
}

function setup(stream: (req: ProviderRequest, n: number) => AsyncIterable<ProviderEvent>, contextWindow: number | null = null) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const plugins = new PluginRegistry();
  plugins.add(handle("fake", {
    listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow }],
    async *stream(req) { requests.push(req); yield* stream(req, requests.length - 1); },
  }));
  const agent = new Agent({ store, plugins, runnerFor: () => runner, compactionSettings: () => ({ threshold: 0.85 }) });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  return { store, agent, requests };
}

const rows = (store: Store) => (store as unknown as { db: { prepare(sql: string): { all(): Record<string, unknown>[] } } }).db
  .prepare("SELECT source, model, input_tokens AS input, output_tokens AS output, error, model_calls AS calls, thread_id AS thread FROM usage_ledger_v1 ORDER BY started_at").all();

test("a chat request stopped before done keeps the running total its provider reported", async () => {
  const usage: Usage = { inputTokens: 5_000, outputTokens: 120, cacheReadTokens: 4_000, run: { modelCalls: 3, inputTokens: 14_000, outputTokens: 300, cacheReadTokens: 11_000 } };
  let reached!: () => void;
  const atUsage = new Promise<void>((r) => (reached = r));
  const { store, agent } = setup(async function* (req) {
    yield { type: "usage", usage: { inputTokens: 4_000, outputTokens: 10, cacheReadTokens: 3_000 } };
    yield { type: "text", text: "Working" };
    yield { type: "usage", usage };
    reached();
    await new Promise<void>((r) => req.signal?.addEventListener("abort", () => r(), { once: true }));
  });
  agent.prompt("th1", "go");
  await atUsage;
  await new Promise((r) => setImmediate(r));
  agent.abort("th1");
  await agent.whenIdle("th1");
  const [row] = rows(store);
  assert.deepEqual({ ...row }, { source: "chat", model: "fake/test", input: 14_000, output: 300, error: "aborted", calls: 3, thread: "th1" }, "the whole loop's tokens, from the last running total");
  const all = store.usageAnalytics("all");
  assert.equal(all.requestsWithoutUsage, 0);
  // The chat's context meter waits for done: a running total is the request's record only.
  assert.equal(store.getThread("th1")?.usage ?? null, null);
});

test("done replaces the running totals", async () => {
  const { store, agent } = setup(async function* () {
    yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, run: { modelCalls: 2, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0 } } };
    yield { type: "text", text: "ok" };
    yield done({ inputTokens: 900, outputTokens: 40, cacheReadTokens: 100 });
  });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.deepEqual(rows(store).filter((r) => r.source === "chat").map((r) => [r.input, r.output, r.calls, r.error]), [[900, 40, null, null]]);
  assert.equal(store.getThread("th1")?.usage?.inputTokens, 900);
});

test("a metered side request that fails after a running total records the total, not nothing", async () => {
  const store = new Store(":memory:");
  const provider: Provider = {
    listModels: async () => [],
    async *stream() {
      yield { type: "usage", usage: { inputTokens: 700, outputTokens: 5, cacheReadTokens: 0 } };
      yield { type: "error", message: "boom", retryable: false };
    },
  };
  for await (const _ of meteredProvider(provider, store, { threadId: "t", source: "compaction" }).stream({ model: "fake/test", messages: [], tools: [] })) { /* drain */ }
  assert.deepEqual(rows(store).map((r) => [r.source, r.input, r.output, r.error]), [["compaction", 700, 5, "boom"]]);
});

test("analytics says why requests have no tokens: cut off, or failed and refused", () => {
  const store = new Store(":memory:");
  const at = new Date().toISOString();
  const add = (id: string, error: string | null, inputTokens: number | null = null) =>
    store.recordUsage({ id, threadId: "t", source: "chat", model: "fake/test", startedAt: at, endedAt: at, inputTokens, outputTokens: inputTokens === null ? null : 1, error });
  add("a", "steered"); add("b", "aborted"); add("c", "paused");
  add("d", "ChatGPT plan limit reached"); add("e", "provider error");
  add("f", null);
  add("g", "steered", 500);
  const t = store.usageAnalytics("all");
  assert.equal(t.requests, 7);
  assert.equal(t.requestsWithoutUsage, 6);
  assert.equal(t.requestsWithoutUsageCutOff, 3);
  assert.equal(t.requestsWithoutUsageFailed, 2);
});

test("idle compaction that fails is not retried at every sweep: it waits, doubling, until the chat changes", async () => {
  // Every summarizer request is refused as out of quota, which later resets, so the turn path's own guard lets it through.
  const usage: Usage = { inputTokens: 2_900, outputTokens: 1, cacheReadTokens: 0 };
  const { store, agent, requests } = setup(async function* (req) {
    if (isSummary(req)) { yield { type: "error", message: "ChatGPT plan limit reached", retryable: false, code: "usage_limit" }; return; }
    yield { type: "text", text: "ok" };
    yield done(usage);
  }, 3_000);
  for (let k = 0; k < 4; k++) { agent.prompt("th1", `${k} ${"x".repeat(2_000)}`); await agent.whenIdle("th1"); }
  const summaries = () => requests.filter(isSummary).length;
  const t0 = Date.now() + 60_000;
  const before = summaries();
  await agent.compactIdleThreads(0, t0);
  assert.equal(summaries(), before + 1, "the first sweep tries");
  for (const minutes of [5, 10, 55]) await agent.compactIdleThreads(0, t0 + minutes * 60_000);
  assert.equal(summaries(), before + 1, "the next sweeps within the hour leave it alone");
  await agent.compactIdleThreads(0, t0 + IDLE_RETRY_MS + 1);
  assert.equal(summaries(), before + 2, "after the wait it tries once more");
  await agent.compactIdleThreads(0, t0 + IDLE_RETRY_MS + 1 + IDLE_RETRY_MS);
  assert.equal(summaries(), before + 2, "the wait doubled");
  await agent.compactIdleThreads(0, t0 + IDLE_RETRY_MS + 1 + 2 * IDLE_RETRY_MS + 1);
  assert.equal(summaries(), before + 3);
  // A new message changes the chat: the next sweep may try at once.
  agent.prompt("th1", "more");
  await agent.whenIdle("th1");
  const afterTurn = summaries();
  await agent.compactIdleThreads(0, Date.now() + 120_000);
  assert.equal(summaries(), afterTurn + 1, "a changed chat is tried again without waiting");
  await agent.shutdown();
});

test("idle compaction reads a chat under its threshold once, then not again until the chat changes", async () => {
  const { store, agent } = setup(async function* () { yield { type: "text", text: "ok" }; yield done(); }, 1_000_000);
  agent.prompt("th1", "hello");
  await agent.whenIdle("th1");
  let reads = 0;
  const threadFold = store.threadFold.bind(store);
  store.threadFold = (id, keep) => { if (keep === false) reads++; return threadFold(id, keep); };
  for (const minutes of [1, 6, 11]) await agent.compactIdleThreads(0, Date.now() + minutes * 60_000);
  assert.equal(reads, 1, "unchanged, it is not read again");
  agent.prompt("th1", "more");
  await agent.whenIdle("th1");
  await agent.compactIdleThreads(0, Date.now() + 120_000);
  assert.equal(reads, 2, "a changed chat is read again");
  await agent.shutdown();
});

test("the image-description helper's requests are metered under the chat that asked", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-usage-images-"));
  const store = new Store(":memory:");
  const attachments = new AttachmentStore(home);
  const plugins = new PluginRegistry();
  const main: ProviderRequest[] = [];
  plugins.add(handle("fake", {
    listModels: async () => [{ id: "fake/text", provider: "fake", contextWindow: null, inputModalities: ["text"] }],
    async *stream(req) { main.push(req); yield { type: "text", text: "Seen." }; yield done({ inputTokens: 300, outputTokens: 2, cacheReadTokens: 0 }); },
  }));
  plugins.add(handle("vision", {
    listModels: async () => [{ id: "vision/yes", provider: "vision", contextWindow: null, inputModalities: ["text", "image"] }],
    async *stream() { yield { type: "text", text: "A red square." }; yield done({ inputTokens: 1_200, outputTokens: 6, cacheReadTokens: 0 }); },
  }));
  (plugins as unknown as { opts: unknown }).opts = { settings: (id: string) => (id === "fake" ? { imageDescriptionModel: "vision/yes" } : {}) };
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => runner });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "img", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/text", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const info = attachments.put("square.png", "image/png", png);
  agent.prompt("img", "what is this", [info.id]);
  await agent.whenIdle("img");
  assert.match(main[0]!.messages.map((m) => m.content).join("\n"), /A red square/);
  const ledger = rows(store).map((r) => [r.source, r.model, r.input, r.thread]);
  assert.deepEqual(ledger.filter((r) => r[0] === "image_description"), [["image_description", "vision/yes", 1_200, "img"]]);
  assert.ok(ledger.some((r) => r[0] === "chat" && r[2] === 300));
  await agent.shutdown();
});
