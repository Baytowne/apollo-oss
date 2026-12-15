import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APOLLO_USER_AGENT, type PluginHandle, type ProviderEvent } from "@apollo/plugin-sdk";
import { PluginRegistry } from "../plugins.js";
import { Connections } from "../providers/litellm/connections.js";
import { MODEL_LITELLM } from "../providers/litellm/index.js";

test("built-in plugin behind the core's plugin host: multiple APIs, manual models, CRUD isolation and streamed tools", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-custom-"));
  const seen: { url: string; method: string; key?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    seen.push({ url: req.url!, method: req.method!, key: req.headers.authorization, body });
    if (req.url === "/a/models") { res.writeHead(404).end(); return; }
    if (req.url === "/b/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "vendor/shared" }] })); return; }
    if (req.url?.endsWith("/chat/completions")) {
      res.setHeader("content-type", "text/event-stream");
      const chunks = [
        { choices: [{ delta: { content: "Hello" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x"}' } }] }, finish_reason: "tool_calls" }] },
      ];
      const text = chunks.map(c => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n";
      for (let i = 0; i < text.length; i += 13) res.write(text.slice(i, i + 13));
      res.end(); return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  // The built-in as the core runs it; a restart (re-activation with a fresh ctx) reads the store back from disk.
  const registry = new PluginRegistry();
  registry.addBuiltin(MODEL_LITELLM.def, MODEL_LITELLM.manifest);
  await registry.start([], { settings: () => ({ homeDir: home, baseUrl: base + "/legacy" }), disabled: [], env: {} });
  const active = (): PluginHandle => {
    const h = registry.get("model-litellm");
    assert.ok(h?.provider, "model-litellm is active");
    return h;
  };
  let handle = active();
  try {
    const a = await handle.callRpc("connections/save", { name: "A", baseUrl: base + "/a", apiKey: "key-a", modelIds: ["vendor/shared"] }) as { id: string };
    const b = await handle.callRpc("connections/save", { name: "B", baseUrl: base + "/b", apiKey: "key-b", modelIds: [] }) as { id: string };
    assert.notEqual(a.id, b.id);
    // Owner-only on POSIX; Windows has no mode bits (the profile ACL protects the file there).
    if (process.platform !== "win32") assert.equal(statSync(join(home, "secrets/model-litellm/connections.json")).mode & 0o777, 0o600);
    const catalog = await handle.provider!.listModels();
    assert.ok(catalog.some(m => m.id === a.id + "/vendor/shared"), "manual selection survives missing discovery");
    assert.ok(catalog.some(m => m.id === b.id + "/vendor/shared"));
    // Every model carries its connection's own name, so clients head the list "A" and "B", never the internal id.
    assert.deepEqual([...new Set(catalog.filter(m => m.provider === a.id || m.provider === b.id).map(m => `${m.provider === a.id ? "a" : "b"}:${m.providerName}`))].sort(), ["a:A", "b:B"]);
    const before = seen.length;
    const result = await handle.callRpc("connections/test", { id: b.id }) as Record<string, unknown>;
    assert.equal(result.inferenceTested, false);
    assert.equal(result.authentication, "unknown");
    assert.deepEqual(seen.slice(before).map(x => x.method + " " + x.url), ["GET /b/models"]);
    const events: ProviderEvent[] = [];
    for await (const e of handle.provider!.stream({ model: a.id + "/vendor/shared", messages: [{ role: "user", content: "hi" }], tools: [{ name: "read_file", tier: "read", description: "Read", inputSchema: { type: "object" } }] })) events.push(e);
    assert.deepEqual(events.slice(0, 2), [{ type: "text", text: "Hello" }, { type: "tool_call", id: "c1", name: "read_file", arguments: '{"path":"x"}' }]);
    const post = seen.find(x => x.method === "POST")!;
    assert.equal(post.url, "/a/chat/completions");
    assert.equal(post.key, "Bearer key-a");
    assert.equal(JSON.parse(post.body).model, "vendor/shared");
    assert.equal(JSON.parse(post.body).tools[0].function.name, "read_file");
    await assert.rejects(handle.callRpc("connections/save", { id: a.id, name: "A", baseUrl: base + "/b", modelIds: [] }), /Re-enter/);
    await handle.callRpc("connections/save", { id: b.id, name: "Renamed", baseUrl: base + "/b", modelIds: ["manual"] });
    await registry.apply(["model-litellm"], []);
    handle = active();
    const persisted = await handle.callRpc("connections/list", {}) as { connections: { id: string; name: string; hasKey: boolean }[] };
    assert.equal(persisted.connections.find(e => e.id === b.id)?.name, "Renamed");
    assert.equal(persisted.connections.find(e => e.id === b.id)?.hasKey, true);
    assert.ok(!JSON.stringify(persisted).includes("key-b"));
    await handle.callRpc("connections/delete", { id: a.id });
    const removed: ProviderEvent[] = [];
    for await (const e of handle.provider!.stream({ model: a.id + "/vendor/shared", messages: [], tools: [] })) removed.push(e);
    assert.equal(removed[0].type, "error");
    assert.ok((await handle.provider!.listModels()).some(m => m.id === b.id + "/manual"));
    assert.equal((await handle.callRpc("connections/list", {}) as typeof persisted).connections.length, 1);
  } finally {
    await registry.stopAll();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});

test("legacy migration preserves prefix and saved secret; deletion never reimports", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-migrate-"));
  try {
    mkdirSync(join(home, "secrets/model-openrouter"), { recursive: true });
    writeFileSync(join(home, "secrets/model-openrouter/openai-compatible.key"), "saved-key");
    const settings = { homeDir: home, compatBaseUrl: "http://localhost:1234/v1", compatName: "Legacy" };
    const calls: RequestInit[] = [];
    const fetchImpl = (async (_: unknown, init?: RequestInit) => { calls.push(init!); return Response.json({ data: [] }); }) as typeof fetch;
    const c = new Connections(settings, { APOLLO_OPENAI_COMPATIBLE_API_KEY: "env-key" }, fetchImpl);
    assert.equal(c.list().connections[0].modelPrefix, "openai-compatible/");
    await c.test({ id: "openai-compatible" });
    assert.equal((calls[0].headers as Record<string, string>).authorization, "Bearer saved-key");
    assert.equal(c.authStatus().phase, "connected");
    await c.authKey({ key: "updated-key" });
    assert.equal((calls[1].headers as Record<string, string>).authorization, "Bearer updated-key");
    assert.equal(c.authLogout().phase, "signed_out");
    await c.test({ id: "openai-compatible" });
    // No key: only Apollo's User-Agent goes out.
    assert.deepEqual(calls[2].headers, { "user-agent": APOLLO_USER_AGENT });
    assert.ok(calls.every((init) => (init.headers as Record<string, string>)["user-agent"] === APOLLO_USER_AGENT));
    c.delete({ id: "openai-compatible" });
    assert.deepEqual(new Connections(settings, {}, fetchImpl).list(), { connections: [] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("truthful rejected auth, malformed discovery, URL validation and redacted errors", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-check-"));
  try {
    let status = 401;
    const c = new Connections({ homeDir: home }, {}, (async () => new Response("echo private-key", { status })) as typeof fetch);
    const e = c.save({ name: "Test", baseUrl: "https://example.com/v1", apiKey: "private-key", modelIds: ["manual"] });
    assert.equal((await c.test({ id: e.id })).authentication, "rejected");
    status = 200;
    assert.equal((await c.test({ id: e.id })).modelsReachable, false);
    await assert.rejects(c.discover({ id: e.id }), /Could not discover/);
    assert.throws(() => c.save({ name: "X", baseUrl: "https://user:pass@example.com", modelIds: [] }), /credentials/);
    status = 400;
    const events: ProviderEvent[] = [];
    for await (const event of c.stream({ model: e.id + "/manual", messages: [], tools: [] })) events.push(event);
    assert.ok(!JSON.stringify(events).includes("private-key"));
    assert.ok(JSON.stringify(events).includes("[redacted]"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("usage: a known host's credits are read with its own saved key; every other connection says unsupported and gets no request", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-custom-usage-"));
  const calls: { url: string; auth: string | undefined }[] = [];
  // api.refuseless.com/v1/credits as it answered on 2026-11-10.
  const credits = { object: "credits", balance: 0.945176, reserved: 0.114993, available: 0.830183, key_limit: null, key_spent: 14.054824, key_spent_since: null, unit: "usd", updated_at: 1794347180 };
  let status = 200;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    return url === "https://api.refuseless.com/v1/credits" && status === 200 ? Response.json(credits) : new Response("no", { status: status === 200 ? 404 : status });
  }) as typeof fetch;
  try {
    const c = new Connections({ homeDir: home }, {}, fetchImpl);
    const r = c.save({ name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", apiKey: "sk-r", modelIds: [] });
    const local = c.save({ name: "Local", baseUrl: "http://localhost:1234/v1", apiKey: "", modelIds: [] });
    assert.deepEqual(c.usageAccounts().accounts.map(a => [a.id, a.params.provider, a.plan, a.usage]), [[r.id, r.id, "pay-as-you-go", "supported"], [local.id, local.id, "pay-as-you-go", "unsupported"]]);
    assert.ok(!JSON.stringify(c.usageAccounts()).includes("sk-r"));
    const report = await c.usage({ provider: r.id });
    assert.deepEqual([report.provider, report.status, report.error], [r.id, "ok", null]);
    assert.deepEqual(report.balance, { usd: 0.830183, amounts: [{ currency: "USD", available: 0.830183 }], spentUsd: 14.054824, label: "$0.83 available · $0.11 reserved · $14.05 spent on this key" });
    assert.equal((await c.usage({ provider: local.id })).status, "unsupported");
    assert.deepEqual(calls, [{ url: "https://api.refuseless.com/v1/credits", auth: "Bearer sk-r" }], "the key goes to the documented credits URL only");
    status = 401;
    assert.match((await c.usage({ provider: r.id })).error ?? "", /Refuseless rejected the saved key/);
    c.save({ id: r.id, name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", apiKey: "", modelIds: [] });
    assert.equal((await c.usage({ provider: r.id })).status, "disconnected");
    await assert.rejects(c.usage({ provider: "custom-nope" }), /does not exist/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

