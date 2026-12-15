import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Item, ModelRole, Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { compact } from "../compaction.js";
import { pruneToolOutputs } from "../context-pruning.js";
import { withImageInput } from "../image-input.js";
import { isFailedOwnerJobOutput, MAX_DELIVER_WAIT_MS, nextDeliveryDelayMs, OwnerJobs, planDelivery } from "../owner-jobs.js";
import { PluginRegistry } from "../plugins.js";
import { createProvider } from "../providers/openrouter/provider.js";
import { KeyStore } from "../providers/openrouter/credentials.js";
import { Store } from "../store.js";
import { parseLimitResetAt, parseQuotaLimit } from "../usage-meter.js";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, args: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(args) });

const dummyRunner: Runner = {
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }),
  writeFile: async () => {},
  stat: async () => null,
  listDir: async () => [],
  home: async () => "/tmp",
};

test("owner-jobs: max-wait ceiling prevents trickle arrivals from starving finished detached results", () => {
  const base = Date.parse("2026-12-14T07:15:00Z");
  const mk = (over: Record<string, unknown>) => ({
    id: Math.random().toString(16).slice(2), ownerId: "o", turnId: "t1", generation: 0, output: "ok", ...over,
  }) as never;
  // Five lanes finish 30 s apart (never hitting the 45 s quiet window), while one sibling stays running.
  const ready = [0, 30, 60, 90, 120].map(sec => mk({ status: "ready", readyAt: new Date(base + sec * 1000).toISOString(), startedAt: new Date(base - 60_000).toISOString() }));
  const running = mk({ status: "running", startedAt: new Date(base - 60_000).toISOString() });
  // At base + 125 s: newest arrived 5 s ago (<45 s quiet), but oldest has waited 125 s (>120 s max wait).
  const plan = planDelivery([...ready, running], base + MAX_DELIVER_WAIT_MS + 5_000);
  assert.equal(plan.ready.length, 5);
  assert.equal(plan.lagging.length, 1);
  assert.equal(plan.holding.length, 0);
  // Before max wait, nextDeliveryDelayMs returns the shorter of quiet-left and max-wait-left.
  assert.equal(nextDeliveryDelayMs(ready.slice(0, 4), base + 100_000), 20_000);
});

test("owner-jobs: restart recovery names the interrupted child thread, model, tool count and progress snippet", async () => {
  const store = new Store(":memory:");
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "owner", title: "Geo", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/a", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  store.appendEvent({ type: "thread/created", thread: { id: "child-mh", title: "MH370 drift", projectRoot: null, projectLabel: null, connectionId: "local", model: "grok/grok-4.7", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "owner", lineageKind: "subagent" } as Thread });
  store.appendEvent({ type: "item/completed", item: { id: "tc1", threadId: "child-mh", turnId: "t1", createdAt: at, kind: "tool_call", toolCallId: "c1", name: "web_search", title: "search", tier: "read", status: "completed", input: {}, content: [], locations: [], output: "ok", error: null, startedAt: at, endedAt: at } });
  store.appendEvent({ type: "item/completed", item: { id: "m1", threadId: "child-mh", turnId: "t1", createdAt: at, kind: "assistant_message", text: "Recomputed arc at 35S 92.9E from raw BTO log.", complete: true } });

  const jobs = new OwnerJobs(store, () => {});
  const pending = Promise.withResolvers<string>();
  const jobId = jobs.start("owner", "turn1", () => pending.promise);
  jobs.setMeta(jobId, { childThreadId: "child-mh", title: "MH370 drift", model: "grok/grok-4.7" });

  const restarted = new OwnerJobs(store, () => {});
  const recovered = restarted.list("owner")[0]!;
  assert.equal(recovered.status, "ready");
  assert.ok(recovered.readyAt, "restart recovery sets readyAt");
  assert.match(recovered.output, /MH370 drift/);
  assert.match(recovered.output, /child-mh/);
  assert.match(recovered.output, /grok\/grok-4\.7/);
  assert.match(recovered.output, /1 completed tool call/);
  assert.match(recovered.output, /Recomputed arc at 35S/);
  assert.equal(isFailedOwnerJobOutput(recovered.output), true);
  assert.equal(isFailedOwnerJobOutput("Agent thread abc error: OpenCode Go HTTP 429"), true);
  assert.equal(isFailedOwnerJobOutput("Agent thread abc aborted: Apollo restarted to install an update."), true);
  assert.equal(isFailedOwnerJobOutput("Agent thread abc completed.\n\nFindings..."), false);
  pending.resolve("stale");
  await jobs.settle("owner");
  store.close();
});

test("parseLimitResetAt handles relative reset windows (OpenCode Go and quota messages)", () => {
  const now = Date.parse("2026-12-14T06:00:00.000Z");
  assert.equal(parseLimitResetAt("OpenCode Go HTTP 429: OpenCode Go usage limit reached (5-hour, resets in 1h 41m).", now), "2026-12-14T07:41:00.000Z");
  assert.equal(parseLimitResetAt("Individual quota reached. Resets in 39m48s.", now), "2026-12-14T06:39:48.000Z");
  const q = parseQuotaLimit("OpenCode Go HTTP 429: OpenCode Go usage limit reached (5-hour, resets in 1h 41m).", { now });
  assert.deepEqual(q, { limitKind: "quota", limitResetAt: "2026-12-14T07:41:00.000Z" });
});

test("withImageInput circuit breaker stops hammering a quota-limited vision helper across images and turns", async () => {
  let helperCalls = 0;
  const main: Provider = {
    listModels: async () => [{ id: "text/only", provider: "text", contextWindow: 128_000, inputModalities: ["text"] }],
    async *stream() { yield { type: "text", text: "ok" }; yield done(); },
  };
  const helper: Provider = {
    listModels: async () => [{ id: "claude/opus", provider: "claude", contextWindow: 200_000, inputModalities: ["text", "image"] }],
    async *stream() {
      helperCalls++;
      yield { type: "error", code: "usage_limit", message: "You've hit your weekly limit · resets in 2h", retryable: false };
    },
  };
  const wrapped = withImageInput(main, { helperModel: () => "claude/opus", providerFor: () => helper });
  const imgs = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.png`, mimeType: "image/png", dataBase64: Buffer.from(`img-${i}`).toString("base64") }));
  const collect = async () => { for await (const _ of wrapped.stream({ model: "text/only", tools: [], messages: [{ role: "user", content: "see", images: imgs }] })) {} };
  await collect();
  await collect();
  assert.equal(helperCalls, 1, "one quota refusal cools down the helper instead of firing 10 doomed requests");
});

test("openrouter provider marks 429 quota limits as usage_limit (non-retryable) and transient SSE internal errors as retryable", async () => {
  let mode: "quota429" | "sseInternal" = "quota429";
  const server = createServer((_req, res) => {
    if (mode === "quota429") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "OpenCode Go usage limit reached (5-hour, resets in 1h 41m)." } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"error":{"message":"Internal error during token generation"}}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const home = mkdtempSync(join(tmpdir(), "apollo-or-resilience-"));
  const p = createProvider([{ id: "xai", name: "xAI", baseUrl: `http://127.0.0.1:${addr.port}`, keys: new KeyStore(join(home, "k"), "test-secret-key-123", "xAI"), keyRequired: true, verifyPath: "/models" }]);
  try {
    const ev1: ProviderEvent[] = [];
    for await (const e of p.stream({ model: "xai/grok", tools: [], messages: [{ role: "user", content: "hi" }] })) ev1.push(e);
    assert.equal(ev1[0]?.type, "error");
    if (ev1[0]?.type === "error") {
      assert.equal(ev1[0].code, "usage_limit");
      assert.equal(ev1[0].retryable, false);
    }

    mode = "sseInternal";
    const ev2: ProviderEvent[] = [];
    for await (const e of p.stream({ model: "xai/grok", tools: [], messages: [{ role: "user", content: "hi" }] })) ev2.push(e);
    assert.equal(ev2[0]?.type, "error");
    if (ev2[0]?.type === "error") {
      assert.equal(ev2[0].retryable, true);
      assert.match(ev2[0].message, /Internal error during token generation/);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("parallel read-only tools execute concurrently within a single turn", async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  let inFlight = 0;
  let peak = 0;
  const slowSearch: ToolDefinition = { name: "web_search", description: "search", tier: "read", inputSchema: { type: "object", properties: { q: { type: "string" } } } };
  let turnCalls = 0;
  const provider: Provider = {
    listModels: async () => [{ id: "fake/m", provider: "fake", contextWindow: 128_000 }],
    async *stream() {
      if (turnCalls++ === 0) {
        yield call("s1", "web_search", { q: "1" });
        yield call("s2", "web_search", { q: "2" });
        yield call("s3", "web_search", { q: "3" });
        yield call("s4", "web_search", { q: "4" });
        yield done("tool_calls");
        return;
      }
      yield { type: "text", text: "All four done." };
      yield done();
    },
  };
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "x", permissions: [], contributes: { providers: ["fake"], tools: [slowSearch] } },
    state: "active", error: null, provider, runnerProvider: null, memory: null,
    callTool: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 40));
      inFlight--;
      return { output: "ok" };
    },
    callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "T", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/m", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  const agent = new Agent({ store, plugins, runnerFor: () => dummyRunner });
  try {
    agent.prompt("t", "search four topics");
    await agent.whenIdle("t");
    assert.ok(peak >= 3, `expected concurrent read tool execution, saw peak=${peak}`);
  } finally {
    await agent.shutdown();
    store.close();
  }
});

test("wait_subagent with threadIds returns as soon as the first descendant finishes", async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const slowRelease = Promise.withResolvers<void>();
  let parentTurn = 0;
  let fastId = "";
  let slowId = "";
  const provider: Provider = {
    listModels: async () => [{ id: "fake/m", provider: "fake", contextWindow: 128_000 }],
    async *stream(req: ProviderRequest) {
      if (req.cacheKey === "t") {
        if (parentTurn === 0) {
          parentTurn++;
          yield call("a", "task", { task: "fast lane", title: "Fast", detached: true });
          yield call("b", "task", { task: "slow lane", title: "Slow", detached: true });
          yield done("tool_calls");
          return;
        }
        if (parentTurn === 1) {
          parentTurn++;
          const kids = store.listThreads().filter(th => th.parentThreadId === "t");
          fastId = kids.find(k => k.title === "Fast")!.id;
          slowId = kids.find(k => k.title === "Slow")!.id;
          yield call("w", "wait_subagent", { threadIds: [fastId, slowId], timeoutMs: 5000 });
          yield done("tool_calls");
          return;
        }
        yield { type: "text", text: "Got first." };
        yield done();
        return;
      }
      const user = req.messages.find(m => m.role === "user")?.content ?? "";
      if (user.includes("slow lane")) await slowRelease.promise;
      yield { type: "text", text: user.includes("fast") ? "Fast finding" : "Slow finding" };
      yield done();
    },
  };
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "x", permissions: [], contributes: { providers: ["fake"] } },
    state: "active", error: null, provider, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "T", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/m", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  const agent = new Agent({ store, plugins, runnerFor: () => dummyRunner });
  try {
    agent.prompt("t", "go");
    // Wait until wait_subagent completes while slow lane is still blocked.
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for wait_subagent")), 4000);
      const off = store.onEvent(({ event }) => {
        if (event.type === "item/completed" && event.item.kind === "tool_call" && event.item.toolCallId === "w") {
          clearTimeout(t);
          off();
          resolve();
        }
      });
    });
    const wItem = store.items("t").find(i => i.kind === "tool_call" && i.toolCallId === "w") as ToolCallItem;
    const res = JSON.parse(wItem.output!);
    assert.equal(res.settled.length, 1);
    assert.equal(res.settled[0].threadId, fastId);
    assert.equal(res.settled[0].lastMessage, "Fast finding");
    assert.equal(res.remaining.length, 1);
    assert.equal(res.remaining[0].threadId, slowId);
    slowRelease.resolve();
    await agent.whenIdle("t");
  } finally {
    slowRelease.resolve();
    await agent.shutdown();
    store.close();
  }
});

test("list_models surfaces active quota limits and runTask skips quota-limited primary to healthy fallback", async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
  store.recordUsage({
    id: "u-limit", threadId: "t", source: "chat", model: "dry/one",
    startedAt: new Date(Date.now() - 10_000).toISOString(), endedAt: new Date(Date.now() - 5_000).toISOString(),
    inputTokens: null, outputTokens: null, cacheReadTokens: null, costUsd: null,
    error: `Dry usage limit reached (resets ${futureReset})`, errorCode: "usage_limit",
  });
  const makeProv = (id: string): Provider => ({
    listModels: async () => [{ id: `${id}/one`, provider: id, contextWindow: 128_000 }],
    async *stream(req) {
      if (req.cacheKey === "t" && !req.messages.some(m => m.role === "tool")) {
        yield call("lm", "list_models", {});
        yield call("tk", "task", { task: "research", title: "Sub", role: "researcher" });
        yield done("tool_calls");
        return;
      }
      yield { type: "text", text: `ran on ${req.model}` };
      yield done();
    },
  });
  for (const id of ["dry", "healthy"]) {
    plugins.add({
      manifest: { id, version: "0.1.0", protocolVersion: 1, server: "x", permissions: [], contributes: { providers: [id] } },
      state: "active", error: null, provider: makeProv(id), runnerProvider: null, memory: null,
      callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
    } as PluginHandle);
  }
  const roles: ModelRole[] = [{ name: "researcher", description: "Research", model: "dry/one", thinking: "auto", fallbacks: [{ model: "healthy/one" }] }];
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "T", projectRoot: null, projectLabel: null, connectionId: "local", model: "healthy/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  const agent = new Agent({ store, plugins, runnerFor: () => dummyRunner, modelRoles: () => roles });
  try {
    agent.prompt("t", "check models and delegate");
    await agent.whenIdle("t");
    const lm = JSON.parse((store.items("t").find(i => i.kind === "tool_call" && i.toolCallId === "lm") as ToolCallItem).output!);
    assert.equal(lm.limitedProviders.length, 1);
    assert.equal(lm.limitedProviders[0].provider, "dry");
    assert.equal(lm.models.find((m: any) => m.id === "dry/one").quotaLimitedUntil, futureReset);
    assert.equal(lm.models.find((m: any) => m.id === "healthy/one").quotaLimitedUntil, undefined);

    const child = store.listThreads().find(th => th.parentThreadId === "t")!;
    assert.equal(child.model, "healthy/one", "proactively skipped exhausted primary to healthy configured fallback");
  } finally {
    await agent.shutdown();
    store.close();
  }
});

test("compaction summarizes real unpruned older tool outputs when sourceItems is supplied", async () => {
  const mkTool = (id: string, output: string): Item => ({
    id, threadId: "t", turnId: "u1", createdAt: "2026-12-14T00:00:00Z", kind: "tool_call", toolCallId: id,
    name: "web_fetch", title: "fetch", tier: "read", status: "completed", input: { url: "https://example.org/evidence" },
    content: [], locations: [], output, error: null, startedAt: null, endedAt: null,
  });
  const mkUser = (id: string, text: string): Item => ({
    id, threadId: "t", turnId: id, createdAt: "2026-12-14T00:00:00Z", kind: "user_message", text,
  });
  const sourceItems: Item[] = [
    mkUser("u1", "Research MH370"),
    mkTool("t1", "CRITICAL_SOURCE_URL=https://atsb.gov.au/arc35s " + "x".repeat(65_000)),
    mkTool("t2", "SECONDARY_DATA " + "y".repeat(65_000)),
    mkTool("t3", "RECENT_1 " + "z".repeat(70_000)),
    mkTool("t4", "RECENT_2 " + "w".repeat(70_000)),
    mkUser("u2", "Follow up"),
    mkUser("u3", "Latest"),
  ];
  const pruned = pruneToolOutputs(sourceItems);
  assert.match((pruned[1] as ToolCallItem).output!, /^\[Old tool output removed/);
  let seenPrompt = "";
  const res = await compact(pruned, {
    sourceItems,
    contextWindow: 100_000,
    force: true,
    requireHeadroom: false,
    summarize: async (prompt) => { seenPrompt = prompt; return "Summary preserving https://atsb.gov.au/arc35s"; },
  });
  assert.equal(res.compacted, true);
  assert.match(seenPrompt, /CRITICAL_SOURCE_URL=https:\/\/atsb\.gov\.au\/arc35s/);
  assert.doesNotMatch(seenPrompt, /Old tool output removed/);
});
