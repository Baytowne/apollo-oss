// The grantee side of the shared-model relay (providers/granted): models another Apollo shares with this account, the
// sign-in token the desktop hands its local core (`bayid/token/set`, memory only), against a fake relay's grantee routes.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import type { JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { GRANTED_PLUGIN, GRANTED_PROVIDER, GranteeToken, grantedPlugin } from "../providers/granted/index.js";
import { OFFLINE_SUFFIX, relayBase, SIGN_IN, SIGN_IN_AGAIN } from "../providers/granted/provider.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const TOKEN = "bayid-access-token-0123456789abcdef";
const id = (model: string) => `${GRANTED_PROVIDER}/${model}`;
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

interface Relay {
  base: string;
  /** Chat bodies the relay received, and the Authorization header of each request. */
  bodies: Record<string, unknown>[];
  auths: string[];
  /** The next chat answer: "stream" (default), "cap", "offline", "midError", "cut" or "unauthorized". */
  mode: string;
  available: boolean;
}

/** A fake relay implementing the contract's grantee routes for one valid token. */
async function fakeRelay(): Promise<Relay> {
  const relay: Relay = { base: "", bodies: [], auths: [], mode: "stream", available: true };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    relay.auths.push(String(req.headers.authorization ?? ""));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.headers.authorization !== `Bearer ${TOKEN}` || relay.mode === "unauthorized") return json(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    if (req.method === "GET" && req.url === "/api/apollo/relay/v1/models")
      return json(res, 200, { object: "list", data: [
        { id: "claude/sonnet", object: "model", created: 0, owned_by: "apollo-relay", name: "Claude Sonnet", available: relay.available },
        { id: "openrouter/acme/chat-1", object: "model", created: 0, owned_by: "apollo-relay", name: "Acme Chat", available: relay.available },
        { id: "bad id with spaces", object: "model", name: "dropped" },
      ] });
    if (req.method !== "POST" || req.url !== "/api/apollo/relay/v1/chat/completions") return json(res, 404, { error: "not_found" });
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    relay.bodies.push(body);
    if (relay.mode === "cap") return json(res, 429, { error: "cap_exceeded", cap: "dailyTokens", resetAt: "2026-11-18T00:00:00.000Z" }, { "retry-after": "3600" });
    if (relay.mode === "offline") return json(res, 503, { error: "owner_offline" });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "chatcmpl-job_x", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ role: "assistant", content: "" });
    res.write(": keepalive\n\n");
    chunk({ content: "Once " });
    if (relay.mode === "midError") {
      res.write(`data: ${JSON.stringify({ error: { code: "upstream_error", message: "The model request failed." } })}\n\n`);
      return res.end();
    }
    if (relay.mode === "cut") return res.end();
    chunk({ content: "upon" });
    chunk({}, "stop");
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-job_x", object: "chat.completion.chunk", created: 1, model: body.model, choices: [], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  relay.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/apollo/relay/v1`;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return relay;
}

/** A core with only the grantee built-in (over its own token holder), served over WebSocket. */
async function boot(opts: { token?: string | null; remoteToken?: boolean } = {}) {
  const relay = await fakeRelay();
  const home = mkdtempSync(join(tmpdir(), "apollo-granted-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: opts.token === undefined ? "dev" : opts.token, ...(opts.remoteToken && { remoteToken_v1: true }), plugins: { settings: { [GRANTED_PLUGIN]: { baseUrl: relay.base } } } }));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const token = new GranteeToken();
  const plugins = new PluginRegistry();
  plugins.addBuiltin(grantedPlugin(token).def, grantedPlugin(token).manifest);
  await plugins.start([], { settings: (pid) => config.plugins.settings[pid] ?? {}, disabled: [], env: {} });
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({ store, plugins, runnerFor: () => { throw new Error("no runner"); } });
  const attachments = new AttachmentStore(home, store.db);
  const server = await startServer({ store, plugins, connections, agent, attachments, config, serverVersion: "test", home, granteeToken: token }, "127.0.0.1", 0);
  const sockets: WebSocket[] = [];
  const connect = async (headers?: Record<string, string>) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers });
    sockets.push(ws);
    await once(ws, "open");
    let next = 0;
    const pending = new Map<number, (r: JsonRpcResponse) => void>();
    ws.on("message", (d) => {
      const m = JSON.parse(String(d)) as JsonRpcResponse;
      if (typeof m.id === "number") pending.get(m.id)?.(m);
    });
    const raw = (method: string, params: unknown) =>
      new Promise<JsonRpcResponse>((resolve) => {
        const rid = ++next;
        pending.set(rid, resolve);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }));
      });
    return {
      raw,
      async call(method: string, params: unknown) {
        const r = await raw(method, params);
        if ("error" in r && r.error) throw new Error(`${r.error.message}`);
        return (r as { result: unknown }).result;
      },
      async code(method: string, params: unknown) {
        const r = await raw(method, params);
        return "error" in r && r.error ? (r.error.data as { code?: string } | undefined)?.code ?? String(r.error.code) : "ok";
      },
    };
  };
  const provider = () => plugins.get(GRANTED_PLUGIN)!.provider!;
  const collect = async (req: Partial<ProviderRequest> = {}) => {
    const out: ProviderEvent[] = [];
    for await (const e of provider().stream({ model: id("claude/sonnet"), messages: [{ role: "user", content: "Tell me a story" }], tools: [], ...req })) out.push(e);
    return out;
  };
  cleanups.push(async () => {
    for (const s of sockets) s.close();
    await server.close();
    await agent.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { relay, home, token, plugins, connect, provider, collect, authStatus: () => plugins.get(GRANTED_PLUGIN)!.callRpc("auth/status", {}) };
}

test("without a token the provider lists nothing, says to sign in, and sends nothing", async () => {
  const t = await boot();
  assert.deepEqual(await t.provider().listModels(), []);
  assert.deepEqual(await t.authStatus(), { phase: "signed_out", account: null, flow: null, message: SIGN_IN });
  assert.deepEqual(await t.collect(), [{ type: "error", message: SIGN_IN, retryable: false }]);
  assert.equal(t.relay.auths.length, 0, "no request reached the relay");
  assert.equal(t.plugins.textOnlyModel(id("claude/sonnet")), true, "the provider declares its models text only");
});

test("with the desktop's token: granted models list under their names; an offline owner shows them unavailable", async () => {
  const t = await boot();
  const app = await t.connect();
  await app.call("hello", { protocolVersion: 1, token: "dev" });
  assert.deepEqual(await app.call("bayid/token/set", { token: TOKEN, expiresAt: Date.now() + 3_600_000 }), { ok: true });
  const models = await t.provider().listModels();
  assert.deepEqual(models.map((m) => [m.id, m.displayName, m.provider]), [
    [id("claude/sonnet"), "Claude Sonnet", GRANTED_PROVIDER],
    [id("openrouter/acme/chat-1"), "Acme Chat", GRANTED_PROVIDER],
  ]);
  assert.equal(t.relay.auths.at(-1), `Bearer ${TOKEN}`);
  assert.deepEqual(await t.authStatus(), { phase: "connected", account: null, flow: null, message: null });
  // The token reached the model picker's catalog too (the RPC invalidated it).
  assert.ok((await t.plugins.modelCatalog.listModels()).some((m) => m.id === id("claude/sonnet")));
  t.relay.available = false;
  assert.ok((await t.provider().listModels()).every((m) => m.displayName!.endsWith(OFFLINE_SUFFIX)), "listed, marked offline, not silently gone");
  t.relay.mode = "offline";
  const [ev] = await t.collect();
  assert.equal(ev!.type, "error");
  assert.match((ev as { message: string }).message, /offline right now/);
});

test("a streamed reply: text deltas, then usage; the request is text-only OpenAI chat completions", async () => {
  const t = await boot();
  t.token.set(TOKEN);
  const events = await t.collect({
    messages: [
      { role: "system", content: "You are Apollo." },
      { role: "user", content: "Read my file", images: [{ mimeType: "image/png", dataBase64: "AAAA" }] },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", content: "file text", toolCallId: "c1" },
      { role: "user", content: "Tell me a story" },
    ],
    maxTokens: 64,
    temperature: 0.3,
  });
  assert.deepEqual(events, [
    { type: "warning", text: "Shared models take text only, so the images in this chat were not sent." },
    { type: "text", text: "Once " },
    { type: "text", text: "upon" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0 } },
  ]);
  assert.deepEqual(t.relay.bodies[0], {
    model: "claude/sonnet",
    messages: [
      { role: "system", content: "You are Apollo." },
      { role: "user", content: "Read my file" },
      { role: "user", content: "[Result of an earlier tool call]\nfile text" },
      { role: "user", content: "Tell me a story" },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 64,
    temperature: 0.3,
  }, "no tools, tool roles or images reach the relay");
});

test("relay failures: a daily cap names its reset time, a mid-stream error and a cut stream are errors, never a finished reply", async () => {
  const t = await boot();
  t.token.set(TOKEN);
  t.relay.mode = "cap";
  const [cap] = await t.collect();
  assert.deepEqual(cap, { type: "error", message: "The daily token limit for models shared with you is reached. It resets at 2026-11-18T00:00:00.000Z (midnight UTC).", retryable: false, code: "usage_limit" });
  t.relay.mode = "midError";
  const mid = await t.collect();
  assert.deepEqual(mid.map((e) => e.type), ["text", "error"]);
  assert.match((mid[1] as { message: string }).message, /failed on the Apollo that shares it/);
  t.relay.mode = "cut";
  const cut = await t.collect();
  assert.deepEqual(cut.map((e) => e.type), ["text", "error"]);
  assert.match((cut[1] as { message: string }).message, /dropped before the reply finished/);
});

test("a 401 means sign in again: the token is not offered again until the desktop sends a new one", async () => {
  const t = await boot();
  t.token.set(TOKEN);
  t.relay.mode = "unauthorized";
  assert.deepEqual(await t.collect(), [{ type: "error", message: SIGN_IN_AGAIN, retryable: false }]);
  const sent = t.relay.auths.length;
  assert.deepEqual(await t.provider().listModels(), []);
  assert.deepEqual(await t.collect(), [{ type: "error", message: SIGN_IN_AGAIN, retryable: false }]);
  assert.equal(t.relay.auths.length, sent, "the refused token is not sent again");
  assert.equal(((await t.authStatus()) as { phase: string }).phase, "needs_reauth");
  t.relay.mode = "stream";
  t.token.set(`${TOKEN}-refreshed`);
  assert.equal(((await t.authStatus()) as { phase: string }).phase, "connected", "a new token is tried");
});

test("the token stays in memory: nothing under the core's home or in its log holds it", async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    const t = await boot();
    const app = await t.connect();
    await app.call("hello", { protocolVersion: 1, token: "dev" });
    await app.call("bayid/token/set", { token: TOKEN });
    await t.provider().listModels();
    await t.collect();
    t.relay.mode = "unauthorized";
    await t.collect();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(t.home);
    assert.ok(files.length > 0, "the core wrote its own files");
    for (const f of files) assert.ok(!readFileSync(f, "utf8").includes(TOKEN), `${f} does not hold the token`);
    assert.ok(!lines.some((l) => l.includes(TOKEN)), "no log line holds the token");
    assert.ok(!JSON.stringify(await app.call("settings/get", {})).includes(TOKEN));
  } finally {
    console.error = original;
  }
});

test("bayid/token/set: owner only, direct loopback only, and checks its params", async () => {
  const t = await boot();
  const stranger = await t.connect();
  assert.equal(await stranger.code("bayid/token/set", { token: TOKEN }), "unauthorized", "no hello: not the owner");
  const wrong = await t.connect();
  await wrong.raw("hello", { protocolVersion: 1, token: "not-the-token" });
  assert.equal(await wrong.code("bayid/token/set", { token: TOKEN }), "unauthorized");
  const app = await t.connect();
  await app.call("hello", { protocolVersion: 1, token: "dev" });
  for (const bad of [{ token: "" }, { token: 5 }, { token: "two words" }, { token: TOKEN, expiresAt: -1 }, { token: null, expiresAt: 5 }]) assert.equal(await app.code("bayid/token/set", bad), "invalid_params");
  assert.equal(t.token.state(), "none", "nothing was stored by a refused call");

  // A proxied socket (Tailscale Serve, a reverse proxy) is not this machine's app, even holding the core token.
  const remote = await boot({ remoteToken: true });
  const proxied = await remote.connect({ "x-forwarded-for": "203.0.113.9" });
  await proxied.call("hello", { protocolVersion: 1, token: "dev" });
  assert.equal(await proxied.code("bayid/token/set", { token: TOKEN }), "unauthorized");
  assert.equal(remote.token.state(), "none");

  await app.call("bayid/token/set", { token: TOKEN });
  assert.equal(t.token.state(), "ok");
  await app.call("bayid/token/set", { token: null });
  assert.equal(t.token.state(), "none", "signing out clears it");
});

test("relayBase: https, or http only to loopback; anything else is the default", () => {
  const d = "https://default.example/v1";
  assert.equal(relayBase("https://relay.example/v1/", d), "https://relay.example/v1");
  assert.equal(relayBase("http://127.0.0.1:9/v1", d), "http://127.0.0.1:9/v1");
  for (const bad of ["http://relay.example/v1", "ftp://x", "https://u:p@relay.example", "", 5, "not a url"]) assert.equal(relayBase(bad, d), d);
});

test("an expired token is not sent", () => {
  let now = 1_000_000;
  const token = new GranteeToken(() => now);
  token.set(TOKEN, now + 3_600_000);
  assert.equal(token.current(), TOKEN);
  now += 3_600_000;
  assert.equal(token.current(), null);
});
