// The built-in plugin as the core runs it (in-process behind the plugin host) against a loopback OpenRouter-shaped
// server: in-app key setup over RPC, the private key file, catalog and a streamed tool round in uneven socket writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHandle, ProviderEvent } from "@apollo/plugin-sdk";
import type { ProviderAuthState } from "@apollo/protocol";
import { PluginRegistry } from "../plugins.js";
import { CATALOG_PROVIDERS } from "../providers/openrouter/catalog-providers.js";
import { MODEL_OPENROUTER } from "../providers/openrouter/index.js";

/** model-openrouter started by the core's plugin host with `settings` and `env`, as bin.ts starts it. */
async function startBuiltin(settings: Record<string, unknown>, env: Record<string, string | undefined>) {
  const registry = new PluginRegistry();
  registry.addBuiltin(MODEL_OPENROUTER.def, MODEL_OPENROUTER.manifest);
  await registry.start([], { settings: () => settings, disabled: [], env });
  const handle = registry.get("model-openrouter");
  assert.ok(handle?.provider, "model-openrouter is active");
  // The handle's own stop is the registry's to call; tests stop the whole host.
  return { manifest: handle.manifest, provider: handle.provider, callRpc: handle.callRpc.bind(handle), stop: () => registry.stopAll() } satisfies Pick<PluginHandle, "manifest" | "provider" | "callRpc" | "stop">;
}
const GOOD = "sk-or-v1-" + "9".repeat(64);
const BAD = "sk-or-v1-" + "1".repeat(64);
const sse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

async function fixtureApi() {
  const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer(async (rq, res) => {
    let body = "";
    for await (const chunk of rq) body += chunk;
    seen.push({ method: rq.method ?? "", url: rq.url ?? "", headers: rq.headers, body });
    const authed = rq.headers.authorization === `Bearer ${GOOD}`;
    if (rq.url === "/api/v1/key") return void res.writeHead(authed ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(authed ? { data: { usage: 0 } } : { error: { message: "User not found.", code: 401 } }));
    // Public like OpenRouter's, but a wrong key is refused the way a keyed OpenAI-compatible server does.
    if (rq.url === "/api/v1/models")
      return rq.headers.authorization && !authed
        ? void res.writeHead(401).end()
        : void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "openai/gpt-tools", context_length: 400000, supported_parameters: ["tools", "reasoning"] }, { id: "x/no-tools", supported_parameters: [] }] }));
    if (rq.url === "/api/v1/chat/completions" && authed) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const text =
        ": OPENROUTER PROCESSING\n\n" +
        sse([
          { choices: [{ index: 0, delta: { role: "assistant", content: "Checking." } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"pa' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }] }, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 40, completion_tokens: 9 } },
        ]);
      for (let i = 0; i < text.length; i += 61) {
        res.write(text.slice(i, i + 61));
        await delay(1);
      }
      return void res.end();
    }
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "User not found.", code: 401 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The plugin's auth RPCs answer ProviderAuthState; the assertions check each field. */
async function auth(handle: Pick<PluginHandle, "callRpc">, name: string, params?: unknown): Promise<ProviderAuthState> {
  const state = (await handle.callRpc(name, params)) as ProviderAuthState;
  return state;
}

test("built-in plugin: in-app key setup, private key file, catalog and a tool round over loopback HTTP", async () => {
  const api = await fixtureApi();
  const home = mkdtempSync(join(tmpdir(), "openrouter-home-"));
  const env = { ...process.env, APOLLO_OPENROUTER_API_KEY: undefined };
  const handle = await startBuiltin({ baseUrl: api.baseUrl, homeDir: home }, env);
  const file = join(home, "secrets", "model-openrouter", "openrouter.key");
  const replies: unknown[] = [];
  const rpc = async (name: string, params?: unknown) => {
    const r = await auth(handle, name, params);
    replies.push(r);
    return r;
  };
  try {
    assert.deepEqual(handle.manifest.contributes.providers, ["openrouter", "opencode", "opencode-go", "openai-compatible", ...CATALOG_PROVIDERS.map((c) => c.id)]);
    assert.deepEqual(await rpc("auth/status"), { phase: "signed_out", account: null, flow: null, message: null });
    assert.deepEqual(await handle.provider!.listModels(), [], "no key, no catalog");

    await assert.rejects(handle.callRpc("auth/key", { key: "nope" }), /doesn't look like an API key/);
    await assert.rejects(handle.callRpc("auth/key", { key: BAD }), (e: Error) => /OpenRouter refused this key/.test(e.message) && !e.message.includes(BAD));
    assert.equal(existsSync(file), false, "a refused key is never saved");
    await assert.rejects(handle.callRpc("auth/key", { provider: "openai-compatible", key: GOOD }), /Set the OpenAI-compatible server address/);
    assert.equal((await rpc("auth/status", { provider: "openai-compatible" })).phase, "unavailable");
    // OpenCode Go is the same OpenCode key: one saved key shows both connected, and removing it from either removes it.
    const opencode = join(home, "secrets", "model-openrouter", "opencode.key");
    mkdirSync(join(home, "secrets", "model-openrouter"), { recursive: true });
    writeFileSync(opencode, "oc-fixture-key\n", { mode: 0o600 });
    assert.equal((await rpc("auth/status", { provider: "opencode" })).phase, "connected");
    assert.equal((await rpc("auth/status", { provider: "opencode-go" })).phase, "connected");
    assert.equal((await rpc("auth/logout", { provider: "opencode-go" })).phase, "signed_out");
    assert.equal(existsSync(opencode), false);
    assert.equal(existsSync(join(home, "secrets", "model-openrouter", "opencode-go.key")), false);

    assert.deepEqual(await rpc("auth/key", { key: ` ${GOOD}\n` }), { phase: "connected", account: null, flow: null, message: null });
    assert.equal(readFileSync(file, "utf8"), `${GOOD}\n`);
    assert.deepEqual(await handle.provider!.listModels(), [{ id: "openrouter/openai/gpt-tools", provider: "openrouter", contextWindow: 400000, thinkingLevels: ["low", "medium", "high"] }]);

    const events: ProviderEvent[] = [];
    for await (const e of handle.provider!.stream({ model: "openrouter/openai/gpt-tools", messages: [{ role: "user", content: "read the readme" }], tools: [], reasoningEffort: "medium" })) events.push(e);
    assert.deepEqual(events, [
      { type: "text", text: "Checking." },
      { type: "tool_call", id: "call_1", name: "read_file", arguments: '{"path":"README.md"}' },
      { type: "done", finishReason: "tool_calls", usage: { inputTokens: 40, outputTokens: 9, cacheReadTokens: 0 } },
    ]);
    const chat = api.seen.find((s) => s.url === "/api/v1/chat/completions")!;
    assert.deepEqual(JSON.parse(chat.body).reasoning, { effort: "medium" });

    assert.deepEqual(await rpc("auth/logout"), { phase: "signed_out", account: null, flow: null, message: null });
    assert.equal(existsSync(file), false);
    assert.ok(!JSON.stringify(replies).includes(GOOD) && !JSON.stringify(replies).includes(GOOD.slice(-8)), "no RPC reply carries the key or a fragment");
  } finally {
    await handle.stop();
    await api.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("built-in plugin: env key and a configured OpenAI-compatible server work side by side", async () => {
  const api = await fixtureApi();
  const home = mkdtempSync(join(tmpdir(), "openrouter-home-"));
  const handle = await startBuiltin({ baseUrl: api.baseUrl, compatBaseUrl: api.baseUrl, compatName: "Lab server", homeDir: home }, { ...process.env, APOLLO_OPENROUTER_API_KEY: GOOD });
  try {
    assert.equal((await auth(handle, "auth/status")).message, "Using the key from the server's environment.");
    assert.equal((await auth(handle, "auth/status", { provider: "openai-compatible" })).phase, "signed_out");
    const ids = (await handle.provider!.listModels()).map((m) => m.id);
    assert.deepEqual(ids, ["openrouter/openai/gpt-tools", "openai-compatible/openai/gpt-tools", "openai-compatible/x/no-tools"]);
    await assert.rejects(handle.callRpc("auth/key", { provider: "openai-compatible", key: BAD }), /Lab server refused this key/);
  } finally {
    await handle.stop();
    await api.close();
    rmSync(home, { recursive: true, force: true });
  }
});
