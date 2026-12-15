import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Item, ModelRequestItem, Thread } from "@apollo/protocol";
import { Agent, toProviderMessages } from "../agent.js";
import { compact } from "../compaction.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;
const TOOLS: ToolDefinition[] = [{ name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } }];
const usage = (i: number, o: number, c: number): ProviderEvent => ({ type: "done", finishReason: "stop", usage: { inputTokens: i, outputTokens: o, cacheReadTokens: c } });

function setup(script: Script) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* script(req, requests.length - 1);
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "file body" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  const runner = { home: async () => "/home/u" } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const now = new Date().toISOString();
  const thread: Thread = {
    id: "th1", title: "t", projectRoot: "/home/u/proj", projectLabel: "proj", connectionId: "c1", model: "fake/test",
    mode: "normal", autonomy: "high", status: "idle", createdAt: now, updatedAt: now, usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  return { store, agent, requests };
}

const requestsOf = (items: readonly Item[]) => items.filter((i): i is ModelRequestItem => i.kind === "model_request");

test("shutdown aborts model work before providers stop", async () => {
  const entered = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    entered.resolve();
    await once(req.signal!, "abort");
  });
  agent.prompt("th1", "keep working");
  await entered.promise;
  await agent.shutdown();
  assert.equal(store.requireThread("th1").status, "idle");
  assert.equal(store.snapshot("th1").turns.at(-1)?.status, "aborted");
  assert.doesNotMatch(JSON.stringify(store.items("th1")), /plugin .* is disabled/);
  store.close();
});

test("each provider request records one model_request with real timing, usage and tool count", async () => {
  const { store, agent, requests } = setup((_req, n) =>
    n === 0
      ? [{ type: "reasoning", text: "look" }, { type: "tool_call", id: "c1", name: "read_file", arguments: '{"path":"a"}' }, usage(100, 10, 40)]
      : [{ type: "text", text: "done" }, usage(150, 5, 90)],
  );
  const started: Item[] = [];
  store.onEvent((env) => env.event.type === "item/started" && env.event.item.kind === "model_request" && started.push(env.event.item));
  agent.prompt("th1", "read a");
  await agent.whenIdle("th1");
  const items = store.snapshot("th1").items;
  const reqs = requestsOf(items);
  assert.equal(requests.length, 2);
  assert.equal(reqs.length, 2, "one record per provider request");
  assert.equal(started.length, 2, "started when the request starts");
  assert.ok(started.every((s) => s.kind === "model_request" && s.endedAt === null && s.firstTokenAt === null));
  assert.deepEqual(reqs.map((r) => [r.model, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.toolCalls, r.error]), [
    ["fake/test", 100, 10, 40, 1, null],
    ["fake/test", 150, 5, 90, 0, null],
  ]);
  for (const r of reqs) {
    assert.ok(r.firstTokenAt && r.endedAt);
    assert.ok(Date.parse(r.startedAt) <= Date.parse(r.firstTokenAt!) && Date.parse(r.firstTokenAt!) <= Date.parse(r.endedAt!));
  }
  // Recorded before the round's output, so the ledger orders request → reply.
  assert.deepEqual(items.map((i) => i.kind), ["user_message", "model_request", "reasoning", "tool_call", "model_request", "assistant_message"]);
  // Never sent to the provider: the second request sees exactly the conversation.
  assert.deepEqual(requests[1].messages.slice(1).map((m) => m.role), ["user", "assistant", "tool"]);
  assert.ok(!JSON.stringify(requests[1].messages).includes("model_request"));
  store.close();
});

test("a steered request is marked steered, an aborted one aborted; neither invents a first token", async () => {
  const live = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { store, agent } = setup((req, n) => {
    if (n === 0 || n === 2)
      return (async function* (): AsyncGenerator<ProviderEvent> {
        live[n / 2].resolve();
        await once(req.signal!, "abort");
      })();
    return [{ type: "text", text: "ok" }, usage(1, 1, 0)];
  });
  agent.prompt("th1", "go");
  await live[0].promise;
  await agent.steer("th1", "actually stop");
  await agent.whenIdle("th1");
  let reqs = requestsOf(store.snapshot("th1").items);
  assert.deepEqual(reqs.map((r) => r.error), ["steered", null]);
  assert.equal(reqs[0].firstTokenAt, null);
  assert.ok(reqs[0].endedAt);

  agent.prompt("th1", "hang");
  await live[1].promise;
  agent.abort("th1");
  await agent.whenIdle("th1");
  reqs = requestsOf(store.snapshot("th1").items);
  assert.deepEqual(reqs.map((r) => r.error), ["steered", null, "aborted"]);
  assert.equal(reqs[2].firstTokenAt, null);
  store.close();
});

test("history replay and compaction ignore model_request items", async () => {
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const base = (id: string, turnId: string, s: number) => ({ id, threadId: "th1", turnId, createdAt: at(s) });
  const req = (id: string, turnId: string, s: number): Item => ({
    ...base(id, turnId, s), kind: "model_request", model: "m", thinking: null, startedAt: at(s), firstTokenAt: at(s), endedAt: at(s + 1),
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, toolCalls: 0, error: null,
  });
  const items: Item[] = [
    { ...base("u1", "t1", 0), kind: "user_message", text: "one" },
    req("r1", "t1", 1),
    { ...base("a1", "t1", 2), kind: "assistant_message", text: "first", complete: true },
    { ...base("u2", "t2", 3), kind: "user_message", text: "two" },
    req("r2", "t2", 4),
    { ...base("a2", "t2", 5), kind: "assistant_message", text: "second", complete: true },
  ];
  assert.deepEqual(toProviderMessages(items).map((m) => [m.role, m.content]), [["user", "one"], ["assistant", "first"], ["user", "two"], ["assistant", "second"]]);
  let prompt = "";
  const res = await compact(items, { force: true, contextWindow: null, keepUserTurns: 1, summarize: async (p) => ((prompt = p), "S") });
  assert.ok(res.compacted);
  assert.equal(res.compactedCount, 2, "request records are not counted as conversation");
  assert.doesNotMatch(prompt, /model_request/);
});


test("runtime context replaces the pre-request catalog window in durable usage and later rounds", async () => {
  const { store, agent, requests } = setup((_req, n) => n === 0
    ? [{ type: "tool_call", id: "read", name: "read_file", arguments: "{}" }, { type: "done", finishReason: "tool_calls", usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 0, contextWindow: 828400 } }]
    : [{ type: "text", text: "Done" }, usage(120, 5, 0)]);
  agent.prompt("th1", "read the file");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 2);
  const records = requestsOf(store.items("th1"));
  assert.deepEqual(records.map(r => r.contextWindow), [828400, 828400]);
  assert.equal(store.requireThread("th1").usage?.contextWindow, 828400);
  assert.equal(store.requireThread("th1").usage?.modelId, "fake/test");
  const replay = store.threadEvents("th1").filter(e => e.event.type === "item/completed" && e.event.item.kind === "model_request");
  assert.equal(replay.length, 2);
  store.close();
});


test("a provider-reported price is recorded on its request and the thread's last usage; none reported stays null", async () => {
  const { store, agent } = setup((_req, n) => n === 0
    ? [{ type: "tool_call", id: "read", name: "read_file", arguments: "{}" }, { type: "done", finishReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, costUsd: 0.0125 } }]
    : [{ type: "text", text: "Done" }, usage(12, 3, 0)]);
  agent.prompt("th1", "read");
  await agent.whenIdle("th1");
  assert.deepEqual(requestsOf(store.items("th1")).map((r) => r.costUsd ?? null), [0.0125, null]);
  assert.equal(store.requireThread("th1").usage?.costUsd, null, "the last request reported no price");
  store.close();
});

test("a provider loop's total is kept on its request; the thread's usage stays the last call's context", async () => {
  const run = { modelCalls: 2, inputTokens: 440, outputTokens: 84, cacheReadTokens: 400 };
  const call = (inputTokens: number, cacheReadTokens: number) => ({ model: "claude-opus-5-5", inputTokens, cacheReadTokens, cacheWriteTokens: 5, cacheWriteByTtl: { "5m": 5, "1h": 0 }, outputTokens: 42 });
  const calls = [call(115, 100), call(325, 300)];
  const { store, agent } = setup(() => [{ type: "text", text: "Done" }, { type: "done", finishReason: "stop", usage: { inputTokens: 325, outputTokens: 42, cacheReadTokens: 300, run, calls } }]);
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  const [req] = requestsOf(store.items("th1"));
  assert.deepEqual([req?.inputTokens, req?.outputTokens, req?.cacheReadTokens, req?.run], [325, 42, 300, run]);
  const usage = store.requireThread("th1").usage!;
  assert.equal(usage.inputTokens, 325, "the context meter reads the last call, not the loop's sum");
  assert.equal("run" in usage, false);
  assert.equal("calls" in usage, false, "per-call detail stays off the thread's context snapshot");
  // (10 + 20 ordinary) x $4 + 10 5m-writes x $5 + 400 hits x $0.20 + 84 output x $20, per million.
  const est = (30 * 4 + 10 * 5 + 400 * 0.2 + 84 * 20) / 1e6;
  assert.equal(req?.usageDetail?.estimateGap, null);
  assert.ok(Math.abs((req?.usageDetail?.apiEstimateUsd ?? 0) - est) < 1e-12);
  assert.deepEqual([req?.usageDetail?.cacheWriteTokens, req?.usageDetail?.upstreamModels, req?.costUsd], [10, ["claude-opus-5-5"], undefined], "the estimate is never a reported price");
  const chat = store.usageAnalytics("all").sources.find((s) => s.source === "chat")!;
  assert.deepEqual([chat.requests, chat.inputTokens, chat.outputTokens, chat.modelCalls], [1, 440, 84, 2], "the ledger counts every call");
  store.close();
});
