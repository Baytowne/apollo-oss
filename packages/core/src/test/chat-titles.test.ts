import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { EventEnvelope, Item, JsonRpcResponse, Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { generateChatTitle, titleContext, TITLE_SYSTEM } from "../chat-titles.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { PluginThreads } from "../plugin-threads.js";
import { createThread, startServer } from "../rpc.js";
import { Store } from "../store.js";

const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };
const reply = "You can take the train to Paris and spend the afternoon exploring the city. ".repeat(3);
const titleReply = (text = "Planning a Paris trip"): ProviderEvent[] => [{ type: "text", text: `<title>${text}</title>` }, done];
type Script = (request: ProviderRequest, call: number) => AsyncIterable<ProviderEvent> | Iterable<ProviderEvent>;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition did not become true");
}

async function setup(t: TestContext, titleScript: Script = () => titleReply(), opts: { main?: Script; timeoutMs?: number; dbPath?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "apollo-titles-"));
  const store = new Store(opts.dbPath ?? join(home, "test.db"));
  const requests: ProviderRequest[] = [];
  const titles: ProviderRequest[] = [];
  const plugins = new PluginRegistry();
  const handle: PluginHandle = {
    manifest: { id: "selected", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["selected"] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "selected/exact-model", provider: "selected", contextWindow: null }],
      async *stream(request) {
        requests.push(request);
        if (request.messages[0]?.content === TITLE_SYSTEM) {
          titles.push(request);
          yield* titleScript(request, titles.length);
        } else yield* (opts.main?.(request, requests.length) ?? [{ type: "text", text: reply }, done]);
      },
    },
    callTool: async () => { throw new Error("title must never execute tools"); },
    callRpc: async () => null, stop: async () => {},
  };
  plugins.add(handle);
  const runner: Runner = {
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {},
    stat: async () => null, listDir: async () => [], home: async () => "/test/home",
  };
  const agent = new Agent({ store, plugins, runnerFor: () => runner, titleTimeoutMs: opts.timeoutMs ?? 500 });
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const config = loadConfig(home);
  config.token = null;
  const ctx = { store, plugins, connections, agent, attachments: new AttachmentStore(home, store.db), config, home, serverVersion: "test" };
  const connectionId = store.listConnections()[0]!.id;
  const create = (extra: { title?: string; autoTitle?: boolean } = { title: "Help plan my Paris trip", autoTitle: true }) =>
    createThread(ctx, { connectionId, projectRoot: null, model: "selected/exact-model", ...extra });
  let closed = false;
  async function close() { if (!closed) { await agent.shutdown(); store.close(); closed = true; } }
  t.after(async () => { await close(); rmSync(home, { recursive: true, force: true }); });
  return { home, store, plugins, agent, ctx, create, connectionId, requests, titles, close };
}

async function rpc(t: TestContext, ctx: Parameters<typeof startServer>[0]) {
  const server = await startServer(ctx, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  t.after(async () => { ws.terminate(); await server.close(); });
  let id = 0;
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  const events: EventEnvelope[] = [];
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.method === "event") events.push(message.params);
    else { pending.get(message.id)?.(message); pending.delete(message.id); }
  });
  const call = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
    const next = ++id;
    pending.set(next, (response) => response.error ? reject(response.error) : resolve(response.result));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: next, method, params }));
  });
  await call("hello", { protocolVersion: 1 });
  return { call, events };
}

test("RPC new chat uses its selected provider in the background, persists and broadcasts one model title", async (t) => {
  const titleGate = Promise.withResolvers<void>();
  const chatGate = Promise.withResolvers<void>();
  const f = await setup(t, async function* () { await titleGate.promise; yield* titleReply(); }, {
    main: async function* () { yield { type: "text", text: reply }; await chatGate.promise; yield done; },
  });
  const client = await rpc(t, f.ctx);
  await client.call("subscribe", { after: f.store.seq() });
  const { thread } = await client.call("thread/create", {
    connectionId: f.connectionId, projectRoot: null, model: "selected/exact-model", title: "Help plan my Paris trip", autoTitle: true,
  });
  assert.equal(thread.titleStatus, "pending");
  const { turnId } = await client.call("thread/prompt", { threadId: thread.id, text: "Help plan my Paris trip" });
  assert.ok(turnId);
  await until(() => f.titles.length === 1);
  assert.equal(f.store.requireThread(thread.id).status, "running", "naming starts during the first reply");
  const request = f.titles[0]!;
  assert.equal(request.model, "selected/exact-model");
  assert.deepEqual(request.tools, []);
  assert.equal(request.maxTokens, 256);
  assert.equal(request.cacheKey, undefined, "isolated from the main turn's session/cache");
  assert.deepEqual(JSON.parse(request.messages[1]!.content), [
    { role: "user", content: "Help plan my Paris trip" }, { role: "assistant", content: reply },
  ]);
  const before = f.store.seq();
  titleGate.resolve();
  await until(() => f.store.requireThread(thread.id).titleStatus === "generated");
  await until(() => client.events.some((event) => event.event.type === "thread/updated" && event.event.thread.title === "Planning a Paris trip"));
  assert.equal(f.store.requireThread(thread.id).status, "running", "title does not finish or block the turn");
  assert.equal((await client.call("thread/get", { threadId: thread.id })).thread.title, "Planning a Paris trip");
  const replay = await client.call("events/replay", { after: before, threadId: thread.id });
  assert.ok(replay.events.some((event: EventEnvelope) => event.event.type === "thread/updated" && event.event.thread.titleStatus === "generated"));
  chatGate.resolve();
  await f.agent.whenIdle(thread.id);
  f.agent.prompt(thread.id, "What about hotels?");
  await f.agent.whenIdle(thread.id);
  assert.equal(f.titles.length, 1);
  assert.equal(f.store.items(thread.id).filter((item) => item.kind === "assistant_message").length, 2, "title text never enters the conversation");
});

test("manual RPC rename, including the identical placeholder text, wins an in-flight title", async (t) => {
  for (const sameText of [false, true]) {
    const gate = Promise.withResolvers<void>();
    const f = await setup(t, async function* () { await gate.promise; yield* titleReply(); });
    const client = await rpc(t, f.ctx);
    const thread = await f.create();
    f.agent.prompt(thread.id, "Help plan my Paris trip");
    await f.agent.whenIdle(thread.id);
    await until(() => f.titles.length === 1);
    const title = sameText ? thread.title : "My travel notes";
    await client.call("thread/update", { threadId: thread.id, title });
    assert.equal(f.titles[0]!.signal!.aborted, true);
    gate.resolve();
    await tick();
    assert.equal(f.store.requireThread(thread.id).title, title);
    assert.equal(f.store.requireThread(thread.id).titleStatus, "manual");
    f.agent.prompt(thread.id, "One more question");
    await f.agent.whenIdle(thread.id);
    assert.equal(f.titles.length, 1);
  }
});

test("automatic admission is explicit for first-message labels and protects old/manual/plugin/child titles", async (t) => {
  const f = await setup(t);
  const client = await rpc(t, f.ctx);
  await assert.rejects(client.call("thread/create", { connectionId: f.connectionId, autoTitle: "yes" }));
  const unnamed = await f.create({});
  assert.equal(unnamed.titleStatus, "pending");
  const explicit = await f.create({ title: "Travel notebook" });
  const optedOut = await f.create({ autoTitle: false });
  const legacy = await f.create({ title: "Old chat" });
  const old = { ...legacy };
  delete old.titleStatus;
  f.store.appendEvent({ type: "thread/updated", thread: old });
  const child = await f.create();
  f.store.updateThread(child.id, { parentThreadId: explicit.id, lineageKind: "subagent" });
  const homes = new PluginThreads({ store: f.store, agent: f.agent, create: (title) => f.create({ title }) });
  const home = await homes.ensure("fx-plugin", "home", { title: "Inbox", pinned: true });
  for (const id of [explicit.id, optedOut.id, legacy.id, child.id, home.threadId]) {
    f.agent.prompt(id, "Help plan a trip");
    await f.agent.whenIdle(id);
  }
  assert.equal(f.titles.length, 0);
  assert.equal(f.store.requireThread(home.threadId).title, "Inbox");
  f.agent.prompt(unnamed.id, "Help plan a trip");
  await f.agent.whenIdle(unnamed.id);
  await until(() => f.store.requireThread(unnamed.id).titleStatus === "generated");
  assert.equal(f.titles.length, 1);
});

test("short completed replies also name the chat, while a stalled title never delays turn completion", async (t) => {
  const f = await setup(t, async function* () { await new Promise(() => {}); }, {
    main: () => [{ type: "text", text: "Paris." }, done], timeoutMs: 20,
  });
  const thread = await f.create();
  f.agent.prompt(thread.id, "Which city is the capital of France?");
  await f.agent.whenIdle(thread.id);
  assert.equal(f.store.requireThread(thread.id).status, "idle");
  assert.equal(f.store.requireThread(thread.id).titleStatus, "attempted");
  await until(() => f.titles[0]!.signal!.aborted);
  f.agent.prompt(thread.id, "More details");
  await f.agent.whenIdle(thread.id);
  assert.equal(f.titles.length, 1, "timeout is not retried");
});

test("failed title request is tried once and cannot affect the chat or fall back to another provider", async (t) => {
  const f = await setup(t, () => [{ type: "error", message: "private provider failure", retryable: true }]);
  const thread = await f.create();
  f.agent.prompt(thread.id, "Help plan a trip");
  await f.agent.whenIdle(thread.id);
  await tick();
  f.agent.prompt(thread.id, "And hotels?");
  await f.agent.whenIdle(thread.id);
  assert.equal(f.store.requireThread(thread.id).title, thread.title);
  assert.equal(f.store.requireThread(thread.id).titleStatus, "attempted");
  assert.equal(f.titles.length, 1);
  assert.equal(f.requests.length, 3, "two normal turns and exactly one naming call");
  assert.ok(f.requests.every((request) => request.model === thread.model));
});

test("Stop cancels naming even after the main turn is idle; late output is ignored and never retried", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = await setup(t, async function* () { await gate.promise; yield* titleReply(); });
  const thread = await f.create();
  f.agent.prompt(thread.id, "Help plan a trip");
  await f.agent.whenIdle(thread.id);
  f.agent.abort(thread.id);
  assert.equal(f.titles[0]!.signal!.aborted, true);
  gate.resolve();
  await tick();
  assert.equal(f.store.requireThread(thread.id).title, thread.title);
  f.agent.prompt(thread.id, "And hotels?");
  await f.agent.whenIdle(thread.id);
  assert.equal(f.titles.length, 1);
});

test("deletion and reset discard late title results, while reset can name its new conversation", async (t) => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const f = await setup(t, async function* (_request, call) {
    if (call <= 2) await gates[call - 1]!.promise;
    yield* titleReply(call <= 2 ? "Stale Paris title" : "Fresh conversation title");
  });
  const client = await rpc(t, f.ctx);
  const deleted = await f.create();
  f.agent.prompt(deleted.id, "Paris");
  await f.agent.whenIdle(deleted.id);
  await client.call("thread/delete", { threadId: deleted.id });
  gates[0]!.resolve();
  await tick();
  assert.equal(f.store.getThread(deleted.id), null);
  const reset = await f.create();
  f.agent.prompt(reset.id, "Paris");
  await f.agent.whenIdle(reset.id);
  const before = f.store.requireThread(reset.id);
  const result = await client.call("thread/reset", { threadId: reset.id });
  assert.equal(result.thread.title, before.title);
  assert.equal(result.thread.titleStatus, before.titleStatus);
  f.agent.prompt(reset.id, "Now help with a new topic");
  await f.agent.whenIdle(reset.id);
  gates[1]!.resolve();
  await tick();
  assert.equal(f.store.requireThread(reset.id).title, before.title);
  assert.equal(f.store.items(reset.id).some((item) => item.kind === "user_message" && item.text === "Paris"), false);
  assert.equal(f.titles.length, 2);
});

test("shutdown cancels uncooperative naming without waiting for its deadline or writing after store close", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = await setup(t, async function* () { await gate.promise; yield* titleReply(); }, { timeoutMs: 60_000 });
  const thread = await f.create();
  f.agent.prompt(thread.id, "Paris");
  await f.agent.whenIdle(thread.id);
  await Promise.race([f.close(), new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown waited on naming")), 500).unref())]);
  assert.equal(f.titles[0]!.signal!.aborted, true);
  gate.resolve();
  await tick();
});

test("generated titles and attempted markers survive a database reopen and event replay without another naming call", async (t) => {
  for (const success of [true, false]) {
    const gate = Promise.withResolvers<void>();
    const f = await setup(t, success ? () => titleReply() : async function* () { await gate.promise; yield* titleReply(); });
    const thread = await f.create();
    f.agent.prompt(thread.id, "Help plan a trip");
    await f.agent.whenIdle(thread.id);
    if (success) await until(() => f.store.requireThread(thread.id).titleStatus === "generated");
    await f.close();
    const next = await setup(t, () => { assert.fail("must not retry after restart"); }, { dbPath: join(f.home, "test.db") });
    const saved = next.store.requireThread(thread.id);
    assert.equal(saved.titleStatus, success ? "generated" : "attempted");
    assert.equal(saved.title, success ? "Planning a Paris trip" : thread.title);
    const replayed = new Store(":memory:");
    for (const env of next.store.threadEvents(thread.id)) replayed.appendEvent(env.event);
    assert.deepEqual(replayed.requireThread(thread.id), saved);
    replayed.close();
    next.agent.prompt(thread.id, "A followup");
    await next.agent.whenIdle(thread.id);
    assert.equal(next.titles.length, 0);
    gate.resolve();
    await tick();
    await next.close();
  }
});

test("changing the selected model while naming runs discards the old model's title", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = await setup(t, async function* () { await gate.promise; yield* titleReply(); });
  const thread = await f.create();
  f.agent.prompt(thread.id, "Help plan a trip");
  await f.agent.whenIdle(thread.id);
  f.store.updateThread(thread.id, { model: "different/model" });
  gate.resolve();
  await tick();
  assert.equal(f.store.requireThread(thread.id).title, thread.title);
});

test("title request bounds input/output/time and refuses malformed, truncated or tool-bearing replies", async () => {
  const run = (events: ProviderEvent[]) => generateChatTitle({
    listModels: async () => [],
    async *stream(request) {
      assert.ok(request.messages[1]!.content.length <= 12_000);
      yield* events;
    },
  }, { model: "selected/exact-model", context: "x".repeat(30_000), signal: new AbortController().signal });
  assert.equal(await run(titleReply()), "Planning a Paris trip");
  for (const events of [
    [{ type: "text", text: "Here is a title: Paris" }, done],
    titleReply("x".repeat(65)),
    titleReply("Paris\ntrip"),
    titleReply("Paris\u202etrip"),
    [{ type: "text", text: "<title>Paris</title>" }, { type: "done", finishReason: "length", usage: null }],
    [{ type: "tool_request", id: "t", name: "bash", arguments: "{}" }],
    [{ type: "reasoning", text: "x".repeat(8_193) }, ...titleReply()],
    [{ type: "text", text: "x".repeat(2_049) }],
    [...Array.from({ length: 256 }, () => ({ type: "reasoning", text: "" })), ...titleReply()],
  ] as ProviderEvent[][]) assert.equal(await run(events), null);
  const cancelled = new AbortController();
  cancelled.abort();
  const provider: Provider = { listModels: async () => [], stream: () => { assert.fail("aborted request must not invoke provider"); } };
  assert.equal(await generateChatTitle(provider, { model: "selected/exact-model", context: "x", signal: cancelled.signal }), null);
  assert.equal(await generateChatTitle({ listModels: async () => [], stream: () => { throw new Error("sync failure"); } },
    { model: "selected/exact-model", context: "x", signal: new AbortController().signal }), null);
});

test("title context is limited to early conversational text and excludes tools, reasoning and plugin context", () => {
  const item = (kind: string, text: string, extra = {}) => ({ id: kind, threadId: "t", turnId: "u", createdAt: "", kind, text, ...extra }) as Item;
  const context = titleContext([
    item("user_message", "owner text", { modelContext: "PRIVATE MEMORY" }),
    item("reasoning", "PRIVATE THINKING"), item("tool_call", "PRIVATE FILE"),
    item("user_message", "PLUGIN NOTE", { source: "plugin" }),
    item("assistant_message", "a".repeat(9_000)),
    ...Array.from({ length: 10 }, () => item("user_message", "b".repeat(9_000))),
  ]);
  const messages = JSON.parse(context);
  assert.equal(messages.length, 4);
  assert.ok(messages.every((message: { content: string }) => message.content.length <= 2_000));
  assert.ok(messages.reduce((n: number, message: { content: string }) => n + message.content.length, 0) <= 6_000);
  assert.ok(!context.includes("PRIVATE"));
  assert.ok(!context.includes("PLUGIN"));
});
