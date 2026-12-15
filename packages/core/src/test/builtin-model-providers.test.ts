// Phases 3 and 4 of moving model support into core: model-ollama and model-anthropic are built in, under their old
// plugin ids. Provider ids, model ids, `plugin/<id>/...` RPCs, settings and file paths must be exactly what the
// plugins had, and a stale plugins/<id> folder on disk must be ignored.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonRpcResponse } from "@apollo/protocol";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { BUILTIN_PLUGINS } from "../builtins.js";
import { GRANTED_PLUGIN } from "../providers/granted/index.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { discoverManifests, PluginRegistry, type PluginStartOptions } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";
import { CATALOG } from "./anthropic-fixtures.js";
import { fakeOllama, type FakeModel } from "./fake-ollama.js";

// model-litellm and model-openrouter are built in too and use APOLLO_HOME when a test gives them no homeDir (bin.ts
// always does): keep that in a temporary folder, never the real ~/.apollo. Each test file runs in its own process.
const scratchHome = mkdtempSync(join(tmpdir(), "apollo-builtins-home-"));
process.env.APOLLO_HOME = scratchHome;
process.on("exit", () => rmSync(scratchHome, { recursive: true, force: true }));

const MB = 1024 ** 2;
// Tiny sizes, so the real memory check on this computer never refuses them.
const MODELS: FakeModel[] = [
  { name: "flint:12g", digest: "sha-flint", size: 8 * MB, capabilities: ["tools", "thinking", "completion"], numCtx: 4096 },
  { name: "org/vision:2b", digest: "sha-vision", size: 4 * MB, capabilities: ["completion", "vision"], numCtx: 4096 },
];

// The manifests the deleted plugins shipped, as an old checkout or a dist-only copy would still have them on disk.
const OLD_OLLAMA_MANIFEST = { id: "model-ollama", version: "0.1.0", protocolVersion: 1, server: "dist/server.js", permissions: ["network"], contributes: { providers: ["ollama"] } };
const OLD_ANTHROPIC_MANIFEST = { id: "model-anthropic", version: "0.1.0", protocolVersion: 1, server: "dist/server.js", permissions: ["network", "secrets"], contributes: { providers: ["anthropic"] }, secretRefs: ["APOLLO_ANTHROPIC_API_KEY"] };

type Seen = { url: string; key: string | null; agent: string | null };

async function capturedErrors<T>(fn: () => Promise<T>): Promise<{ value: T; text: string }> {
  const out: string[] = [];
  const saved = console.error;
  console.error = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  try {
    return { value: await fn(), text: out.join("\n") };
  } finally {
    console.error = saved;
  }
}

/** A registry with the real built-ins, as bin.ts registers them. */
function registry(): PluginRegistry {
  const plugins = new PluginRegistry();
  for (const b of BUILTIN_PLUGINS) plugins.addBuiltin(b.def, b.manifest);
  return plugins;
}

/**
 * The Claude API's model list for the built-in, which always talks to the fixed first-party origin; anything else
 * goes to the real fetch. The built-in takes `globalThis.fetch` when it activates.
 */
function claudeApi(seen: Seen[], real: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).startsWith("https://api.anthropic.com/")) return real(input, init);
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), key: headers.get("x-api-key"), agent: headers.get("user-agent") });
    if (String(input) === "https://api.anthropic.com/v1/models?limit=1000") return new Response(JSON.stringify({ ...CATALOG, data: CATALOG.data.slice(0, 1) }), { headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

test("built-ins: model-ollama then model-anthropic, with the old plugins' ids, provider ids, settings and secret names", () => {
  // model-litellm and model-openrouter follow (phases 5 and 6; provider-openrouter-litellm-golden.test.ts checks them),
  // then the shared-model grantee provider (granted-provider.test.ts).
  assert.deepEqual(BUILTIN_PLUGINS.map((b) => b.manifest.id), ["model-ollama", "model-anthropic", "model-litellm", "model-openrouter", GRANTED_PLUGIN]);
  const [ollama, anthropic] = BUILTIN_PLUGINS;
  assert.deepEqual(ollama!.manifest.contributes.providers, ["ollama"]);
  assert.deepEqual(ollama!.manifest.permissions, ["network"]);
  assert.deepEqual(Object.keys((ollama!.manifest.settingsSchema as { properties: object }).properties), ["baseUrl", "hosts"]);
  assert.deepEqual(Object.keys(ollama!.def.rpc ?? {}), ["local/models", "local/unload"]);
  assert.deepEqual(anthropic!.manifest.contributes.providers, ["anthropic"]);
  assert.deepEqual(anthropic!.manifest.permissions, ["network", "secrets"]);
  assert.deepEqual(anthropic!.manifest.secretRefs, ["APOLLO_ANTHROPIC_API_KEY"]);
  assert.deepEqual(Object.keys((anthropic!.manifest.settingsSchema as { properties: object }).properties), ["imageDescriptionModel"]);
  for (const b of [ollama!, anthropic!]) assert.equal(b.manifest.offByDefault, undefined, `${b.manifest.id} stays on for a new home`);
});

test("a stale plugins/model-ollama checkout and a dist-only plugins/model-anthropic are skipped: built in now; folder ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "apollo-stale-builtins-"));
  const plugins = registry();
  try {
    mkdirSync(join(root, "plugins", "model-ollama", "src"), { recursive: true });
    writeFileSync(join(root, "plugins", "model-ollama", "apollo.plugin.json"), JSON.stringify(OLD_OLLAMA_MANIFEST));
    mkdirSync(join(root, "plugins", "model-anthropic", "dist"), { recursive: true });
    writeFileSync(join(root, "plugins", "model-anthropic", "apollo.plugin.json"), JSON.stringify(OLD_ANTHROPIC_MANIFEST));
    // A half-deleted copy whose manifest no longer parses is skipped the same way, by its folder name.
    mkdirSync(join(root, "extra", "model-ollama"), { recursive: true });
    writeFileSync(join(root, "extra", "model-ollama", "apollo.plugin.json"), "{ not json");
    const paths = discoverManifests(root, [join(root, "extra", "model-ollama")]);
    assert.equal(paths.length, 3);
    const opts: PluginStartOptions = { settings: () => ({ baseUrl: "http://127.0.0.1:9" }), disabled: [], env: {} };
    const { text } = await capturedErrors(() => plugins.start(paths, opts));
    assert.match(text, /plugin model-ollama: built in now; folder ignored \(.*plugins.model-ollama.apollo\.plugin\.json\)/);
    assert.match(text, /plugin model-anthropic: built in now; folder ignored \(.*plugins.model-anthropic.apollo\.plugin\.json\)/);
    assert.match(text, /plugin model-ollama: built in now; folder ignored \(.*extra.model-ollama.apollo\.plugin\.json\)/);
    assert.doesNotMatch(text, /duplicate manifest|already served|error/);
    assert.match(text, /plugin model-ollama active \(built in\)/);
    assert.match(text, /plugin model-anthropic active \(built in\)/);

    for (const [id, provider] of [["model-ollama", "ollama"], ["model-anthropic", "anthropic"]] as const) {
      assert.equal(plugins.isBuiltin(id), true);
      assert.equal(plugins.provider(provider)?.manifest.id, id);
      assert.equal(plugins.provider(provider)?.manifest.server, "(built in)", `${provider} is served by the built-in, not the folder`);
      const summary = plugins.summaries().filter((s) => s.id === id);
      assert.equal(summary.length, 1);
      assert.deepEqual([summary[0]!.state, summary[0]!.builtin], ["active", true]);
    }
    assert.deepEqual(plugins.providers().filter((p) => p.handle.manifest.id === "model-ollama" || p.handle.manifest.id === "model-anthropic").map((p) => p.id).sort(), ["anthropic", "ollama"]);
    assert.ok(plugins.providers().every((p) => p.handle.manifest.server === "(built in)"), "every provider comes from a built-in");
  } finally {
    await plugins.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("golden: model ids, provider ids and the state file path are the plugins' own (ollama, ollama/@host/model, anthropic)", async () => {
  const local = await fakeOllama(structuredClone(MODELS));
  const remote = await fakeOllama(structuredClone(MODELS));
  const home = mkdtempSync(join(tmpdir(), "apollo-golden-home-"));
  const plugins = registry();
  const seen: Seen[] = [];
  const savedFetch = globalThis.fetch;
  try {
    const settings: Record<string, Record<string, unknown>> = {
      // bin.ts adds homeDir for model-ollama, as it did for the plugin.
      "model-ollama": { baseUrl: local.url, hosts: [{ id: "pc", name: "Gaming PC", baseUrl: remote.url }], homeDir: home },
    };
    globalThis.fetch = claudeApi(seen, savedFetch);
    await capturedErrors(() => plugins.start([], { settings: (id) => settings[id] ?? {}, disabled: [], env: { APOLLO_ANTHROPIC_API_KEY: "sk-ant-api03-golden-key" } }));
    const ollama = await plugins.provider("ollama")!.provider!.listModels();
    assert.deepEqual(ollama.map((m) => [m.id, m.provider, m.displayName]), [
      ["ollama/@pc/flint:12g", "ollama", "flint:12g on Gaming PC"],
      ["ollama/@pc/org/vision:2b", "ollama", "org/vision:2b on Gaming PC"],
      ["ollama/flint:12g", "ollama", "flint:12g"],
      ["ollama/org/vision:2b", "ollama", "org/vision:2b"],
    ]);
    assert.ok(local.agents.length > 0 && local.agents.every((a) => a === APOLLO_USER_AGENT), "the built-in sends Apollo's User-Agent");

    const anthropic = await plugins.provider("anthropic")!.provider!.listModels();
    assert.deepEqual(anthropic.map((m) => [m.id, m.provider]), [["anthropic/claude-opus-5-5", "anthropic"]]);
    assert.deepEqual(seen, [{ url: "https://api.anthropic.com/v1/models?limit=1000", key: "sk-ant-api03-golden-key", agent: APOLLO_USER_AGENT }]);

    // A turn on the remote host goes to that host, and its measured speed lands in <home>/model-ollama/state.json.
    remote.chat.push([{ message: { role: "assistant", content: "hi" }, done: true, done_reason: "stop", prompt_eval_count: 3, eval_count: 50, eval_duration: 1e9 }]);
    const events: string[] = [];
    for await (const e of plugins.provider("ollama")!.provider!.stream({ model: "ollama/@pc/flint:12g", messages: [{ role: "user", content: "hi" }], tools: [] })) events.push(e.type);
    assert.deepEqual(events, ["text", "done"]);
    assert.equal(remote.chatBodies[0]?.model, "flint:12g");
    assert.equal(local.chatBodies.length, 0);
    const state = JSON.parse(readFileSync(join(home, "model-ollama", "state.json"), "utf8"));
    assert.deepEqual(Object.keys(state.speed), ["pc/flint:12g"]);
  } finally {
    globalThis.fetch = savedFetch;
    await plugins.stopAll();
    await local.close();
    await remote.close();
    rmSync(home, { recursive: true, force: true });
  }
});

async function bootRpc(plugins: PluginRegistry, home: string) {
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: null }));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({
    store,
    plugins,
    runnerFor: () => ({
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
      readFile: async () => ({ text: "", truncated: false }),
      writeFile: async () => {},
      stat: async () => null,
      listDir: async () => [],
      home: async () => "/home/u",
    }),
  });
  const attachments = new AttachmentStore(home, store.db);
  const server = await startServer({ store, plugins, connections, agent, config, serverVersion: "test", home, attachments }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const call = (method: string, params?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (r) => (r.error ? reject(new Error(r.error.message)) : resolve(r.result)));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  await call("hello", { protocolVersion: 1 });
  return {
    call,
    async close() {
      ws.close();
      await server.close();
      store.close();
    },
  };
}

test("plugin/model-ollama/local/models, local/unload and plugin/model-anthropic/<method> resolve to the built-ins; claude/key/set still feeds it", async () => {
  const local = await fakeOllama(structuredClone(MODELS));
  const home = mkdtempSync(join(tmpdir(), "apollo-builtin-rpc-"));
  const plugins = registry();
  const seen: Seen[] = [];
  const savedKey = process.env.APOLLO_ANTHROPIC_API_KEY;
  delete process.env.APOLLO_ANTHROPIC_API_KEY;
  const savedFetch = globalThis.fetch;
  let t: Awaited<ReturnType<typeof bootRpc>> | null = null;
  try {
    globalThis.fetch = claudeApi(seen, savedFetch);
    // The env is process.env, as bin.ts passes it: loadEnvFile and claude/key/set put the .env key there.
    await capturedErrors(() => plugins.start([], { settings: (id) => (id === "model-ollama" ? { baseUrl: local.url } : {}), disabled: [], env: process.env }));
    t = await bootRpc(plugins, home);

    const report = await t.call("plugin/model-ollama/local/models", {});
    assert.deepEqual([report.host.id, report.host.baseUrl, report.host.reachable], ["local", local.url, true]);
    assert.deepEqual(report.models.map((m: { id: string }) => m.id), ["ollama/flint:12g", "ollama/org/vision:2b"]);
    assert.equal(report.hosts.length, 1);
    // agent.ts unloads a model through the ollama provider's plugin handle.
    assert.deepEqual(await plugins.provider("ollama")!.callRpc("local/unload", { model: "ollama/flint:12g" }), { ok: true });
    assert.deepEqual(await t.call("plugin/model-ollama/local/unload", { model: "ollama/flint:12g" }), { ok: true });
    await assert.rejects(t.call("plugin/model-ollama/local/unload", { model: "anthropic/x" }), /is not an Ollama model Apollo knows/);

    // model-anthropic has no RPCs: the call reaches the built-in (its own "unknown rpc"), not "plugin not active".
    await assert.rejects(t.call("plugin/model-anthropic/auth/status", {}), /unknown rpc: auth\/status/);
    await assert.rejects(t.call("plugin/model-nonexistent/auth/status", {}), /plugin not active: model-nonexistent/);

    // Without a key the provider lists nothing and makes no request; claude/key/set writes <home>/.env and the
    // built-in restarts with the key, as it restarted the spawned plugin.
    assert.deepEqual(await plugins.provider("anthropic")!.provider!.listModels(), []);
    assert.deepEqual(await t.call("claude/key/status", {}), { configured: false });
    const set = await t.call("claude/key/set", { key: "sk-ant-api03-rpc-fixture-key" });
    assert.equal(set.configured, true);
    assert.match(readFileSync(join(home, ".env"), "utf8"), /^APOLLO_ANTHROPIC_API_KEY=sk-ant-api03-rpc-fixture-key$/m);
    assert.equal(existsSync(join(home, "secrets", "model-anthropic")), false, "the key is never written under secrets/");
    assert.deepEqual(await t.call("claude/key/status", {}), { configured: true });
    assert.deepEqual((await plugins.provider("anthropic")!.provider!.listModels()).map((m) => m.id), ["anthropic/claude-opus-5-5"]);
    assert.deepEqual(seen.map((s) => [s.key, s.agent]), [["sk-ant-api03-rpc-fixture-key", APOLLO_USER_AGENT]]);
    assert.equal(plugins.isBuiltin("model-anthropic"), true);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.APOLLO_ANTHROPIC_API_KEY;
    else process.env.APOLLO_ANTHROPIC_API_KEY = savedKey;
    await t?.close();
    await plugins.stopAll();
    await local.close();
    rmSync(home, { recursive: true, force: true });
  }
});
