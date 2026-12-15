import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import type { JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { MODEL_LITELLM } from "../providers/litellm/index.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const prefix = "plugin/model-litellm/connections/";
const auth = "plugin/model-openrouter/auth/";

// Every network destination is a loopback fixture. Plugin env intentionally contains no host credentials.
async function endpoint(discovery = true) {
  const requests: { path: string; authorization: string | undefined; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url!, authorization: req.headers.authorization, body: text ? JSON.parse(text) : null });
    if (req.url === "/v1/models") {
      res.writeHead(discovery ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(discovery ? { data: [{ id: "org/discovered" }] } : { error: "manual only" }));
    } else if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunks = [
        { choices: [{ delta: { content: "hello " }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "lookup", arguments: '{"q":' } }] }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ok"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
      ];
      const data = chunks.map(c => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n";
      // Split an SSE line across transport writes.
      res.write(data.slice(0, 17));
      res.end(data.slice(17));
    } else { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}/v1`, requests,
    close: () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) };
}

async function boot(home: string, baseUrl: string, legacy = false) {
  const config = loadConfig(home);
  const plugins = new PluginRegistry();
  const settings = { homeDir: home, baseUrl, exclude: "", ...(legacy ? { compatBaseUrl: baseUrl, compatName: "Old server" } : {}) };
  // model-litellm is built into the core now: registered as bin.ts registers it, with no plugin folder.
  plugins.addBuiltin(MODEL_LITELLM.def, MODEL_LITELLM.manifest);
  await plugins.start([], { settings: () => settings, disabled: [], env: { PATH: process.env.PATH, APOLLO_HOME: home } });
  assert.equal(plugins.get("model-litellm")?.state, "active");
  const store = new Store(":memory:");
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({ store, plugins, runnerFor: () => { throw new Error("No runner expected"); } });
  const server = await startServer({ store, plugins, connections, agent, config, serverVersion: "test", home, attachments: new AttachmentStore(home, store.db) }, "127.0.0.1", 0);
  const clients: WebSocket[] = [];
  async function client() {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
    clients.push(ws);
    await once(ws, "open");
    let id = 0;
    const pending = new Map<number, (r: JsonRpcResponse) => void>();
    ws.on("message", d => {
      const r = JSON.parse(String(d)) as JsonRpcResponse;
      if (typeof r.id === "number") { pending.get(r.id)?.(r); pending.delete(r.id); }
    });
    const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve, reject) => {
      const n = ++id;
      const timeout = setTimeout(() => { pending.delete(n); reject(new Error("RPC timed out: " + method)); }, 5000);
      pending.set(n, r => { clearTimeout(timeout); resolve(r); });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    });
    const call = async (method: string, params?: unknown): Promise<any> => {
      const r = await raw(method, params);
      assert.equal(r.error, undefined, method + ": " + JSON.stringify(r.error));
      return r.result;
    };
    return { raw, call };
  }
  return { plugins, client, async close() {
    for (const ws of clients) ws.close();
    await server.close();
    await plugins.stopAll();
    store.close();
  } };
}

const streamRequest = (model: string): ProviderRequest => ({
  model,
  messages: [
    { role: "system", content: "Be brief" },
    { role: "user", content: "look it up" },
    { role: "assistant", content: "", toolCalls: [{ id: "previous", name: "lookup", arguments: '{"q":"old"}' }] },
    { role: "tool", toolCallId: "previous", content: "old result" },
  ],
  tools: [{ name: "lookup", description: "Find a value", tier: "read", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
  maxTokens: 99, temperature: 0.2,
});
async function stream(plugins: PluginRegistry, model: string) {
  const handle = plugins.provider(model.split("/")[0]!);
  assert.equal(handle?.manifest.id, "model-litellm", "core registry selects the compatible adapter");
  const events: ProviderEvent[] = [];
  for await (const event of handle!.provider!.stream(streamRequest(model))) events.push(event);
  assert.deepEqual(events.filter(e => e.type === "text"), [{ type: "text", text: "hello " }]);
  assert.deepEqual(events.filter(e => e.type === "tool_call"), [{ type: "tool_call", id: "call-1", name: "lookup", arguments: '{"q":"ok"}' }]);
  assert.equal(events.some(e => e.type === "error"), false, JSON.stringify(events));
  const done = events.find(e => e.type === "done");
  assert.equal(done?.type === "done" && done.finishReason, "tool_calls");
  assert.deepEqual(done?.type === "done" && done.usage, { inputTokens: 12, outputTokens: 4, cacheReadTokens: 0 });
}

test("custom connections are owner-only, isolated, durable, and route manual model/tool streams", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-custom-api-"));
  const a = await endpoint(false), b = await endpoint();
  let core: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    core = await boot(home, b.url);
    const owner = await core.client(), stranger = await core.client();
    const save = { name: "Manual", baseUrl: a.url, apiKey: "local-key-a", modelIds: ["org/manual:model"] };
    for (const [method, params] of [
      ["list", {}], ["save", save], ["delete", { id: "missing" }], ["discover", { id: "missing" }], ["test", { id: "missing" }],
    ] as const) {
      const denied = await stranger.raw(prefix + method, params);
      assert.equal((denied.error?.data as { code: string }).code, "unauthorized", method);
    }
    assert.equal(a.requests.length + b.requests.length, 0, "unauthorized calls never reach the plugin");
    await owner.call("hello", { protocolVersion: 1 });
    const first = await owner.call(prefix + "save", save);
    const second = await owner.call(prefix + "save", { name: "Other", baseUrl: b.url, apiKey: "local-key-b", modelIds: ["org/other"] });
    assert.match(first.id, /^custom-[0-9a-f-]{36}$/);
    assert.notEqual(first.id, second.id);
    assert.equal(first.hasKey, true);
    assert.ok(!JSON.stringify(first).includes(save.apiKey));
    for (const method of ["settings/get", "events/replay"]) {
      const visible = JSON.stringify(await owner.call(method, method === "events/replay" ? { after: 0 } : undefined));
      assert.ok(!visible.includes(save.apiKey));
      assert.ok(!visible.includes("local-key-b"));
    }
    const listing = await owner.call("models/list");
    assert.ok(listing.models.some((m: any) => m.id === first.modelPrefix + "org/manual:model"), "manual model survives unavailable discovery");
    assert.ok(listing.models.some((m: any) => m.id === second.modelPrefix + "org/discovered"));
    const checked = await owner.call(prefix + "test", { id: second.id });
    assert.equal(checked.inferenceTested, false);
    assert.equal(checked.authentication, "unknown");
    assert.equal(a.requests.concat(b.requests).some(r => r.path.endsWith("/chat/completions")), false);
    const connectionId = (await owner.call("connections/list")).connections[0].id;
    const chosen = await owner.call("thread/create", { connectionId, projectRoot: null, model: first.modelPrefix + "org/manual:model" });
    assert.equal(chosen.thread.model, first.modelPrefix + "org/manual:model");
    await stream(core.plugins, chosen.thread.model);
    await stream(core.plugins, second.modelPrefix + "org/other");
    for (const [fixture, key, model] of [[a, save.apiKey, "org/manual:model"], [b, "local-key-b", "org/other"]] as const) {
      const request = fixture.requests.find(r => r.path.endsWith("/chat/completions"))!;
      assert.equal(request.authorization, "Bearer " + key);
      assert.equal(request.body.model, model);
      assert.equal(request.body.stream, true);
      assert.deepEqual(request.body.stream_options, { include_usage: true });
      assert.equal(request.body.max_tokens, 99);
      assert.equal(request.body.temperature, 0.2);
      assert.deepEqual(request.body.tools, streamRequest(model).tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })));
      assert.deepEqual(request.body.messages[2], { role: "assistant", content: null, tool_calls: [{ id: "previous", type: "function", function: { name: "lookup", arguments: '{"q":"old"}' } }] });
      assert.deepEqual(request.body.messages[3], { role: "tool", tool_call_id: "previous", content: "old result" });
    }
    // A different socket remains unauthenticated after the owner signs in.
    assert.equal(((await stranger.raw(prefix + "list")).error?.data as { code: string }).code, "unauthorized");
    await owner.call(prefix + "save", { ...save, id: first.id, apiKey: undefined, name: "Renamed" });
    const file = join(home, "secrets/model-litellm/connections.json");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    await core.close(); core = undefined;
    core = await boot(home, b.url);
    const next = await core.client();
    await next.call("hello", { protocolVersion: 1 });
    const persisted = await next.call(prefix + "list");
    assert.equal(persisted.connections.find((c: any) => c.id === first.id).name, "Renamed");
    assert.ok(!JSON.stringify(persisted).includes(save.apiKey));
    await stream(core.plugins, first.modelPrefix + "org/manual:model");
    assert.equal(a.requests.at(-1)?.authorization, "Bearer " + save.apiKey);
    await next.call(prefix + "delete", { id: first.id });
    const removed: ProviderEvent[] = [];
    for await (const e of core.plugins.provider(first.id)!.provider!.stream(streamRequest(first.modelPrefix + "org/manual:model"))) removed.push(e);
    assert.ok(removed.some(e => e.type === "error"));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).connections.length, 1);
  } finally { await core?.close(); await a.close(); await b.close(); rmSync(home, { recursive: true, force: true }); }
});

test("legacy model IDs and native auth RPCs share migrated persistence without reimport after deletion", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-custom-legacy-"));
  const fixture = await endpoint();
  let core: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    mkdirSync(join(home, "secrets/model-openrouter"), { recursive: true });
    writeFileSync(join(home, "secrets/model-openrouter/openai-compatible.key"), "legacy-local-key");
    core = await boot(home, fixture.url, true);
    const owner = await core.client(), stranger = await core.client();
    for (const method of ["status", "key", "logout"]) {
      const denied = await stranger.raw(auth + method, { provider: "openai-compatible", key: "replacement-local-key" });
      assert.equal((denied.error?.data as any).code, "unauthorized");
    }
    await owner.call("hello", { protocolVersion: 1 });
    assert.equal((await owner.call(auth + "status", { provider: "openai-compatible" })).phase, "connected");
    assert.ok((await owner.call("models/list")).models.some((m: any) => m.id === "openai-compatible/org/discovered"));
    await owner.call("settings/update", { patch: { defaultModel: "openai-compatible/org/discovered" } });
    const connectionId = (await owner.call("connections/list")).connections[0].id;
    const created = await owner.call("thread/create", { connectionId, projectRoot: null });
    assert.equal(created.thread.model, "openai-compatible/org/discovered");
    await stream(core.plugins, "openai-compatible/org/discovered");
    assert.equal(fixture.requests.at(-1)?.authorization, "Bearer legacy-local-key");
    const changed = await owner.call(auth + "key", { provider: "openai-compatible", key: "replacement-local-key" });
    assert.equal(changed.phase, "connected");
    assert.ok(!JSON.stringify(changed).includes("replacement-local-key"));
    assert.equal(fixture.requests.at(-1)?.path, "/v1/models");
    assert.equal(fixture.requests.at(-1)?.authorization, "Bearer replacement-local-key");
    await core.close(); core = undefined;
    core = await boot(home, fixture.url, true);
    const next = await core.client();
    await next.call("hello", { protocolVersion: 1 });
    assert.equal((await next.call("models/list")).default, "openai-compatible/org/discovered");
    await stream(core.plugins, "openai-compatible/org/discovered");
    assert.equal(fixture.requests.at(-1)?.authorization, "Bearer replacement-local-key");
    assert.equal((await next.call(auth + "logout", { provider: "openai-compatible" })).phase, "signed_out");
    await stream(core.plugins, "openai-compatible/org/discovered");
    assert.equal(fixture.requests.at(-1)?.authorization, undefined);
    await next.call(prefix + "delete", { id: "openai-compatible" });
    await core.close(); core = undefined;
    core = await boot(home, fixture.url, true);
    const last = await core.client();
    await last.call("hello", { protocolVersion: 1 });
    assert.deepEqual(await last.call(prefix + "list"), { connections: [] });
    assert.equal((await last.call(auth + "status", { provider: "openai-compatible" })).phase, "unavailable");
    assert.equal(readFileSync(join(home, "secrets/model-openrouter/openai-compatible.key"), "utf8"), "legacy-local-key");
  } finally { await core?.close(); await fixture.close(); rmSync(home, { recursive: true, force: true }); }
});
