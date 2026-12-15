// Phases 5 and 6 of moving model support into core: model-litellm and model-openrouter are built in under their old
// plugin ids. Everything they produce (provider ids, model ids and lists, RPC answers, key and connection files) must be
// exactly what the spawned plugins produced; the golden was recorded from those plugins before they were removed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle } from "@apollo/plugin-sdk";
import type { JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { BUILTIN_PLUGINS } from "../builtins.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { discoverManifests, offByDefaultIds, PluginRegistry } from "../plugins.js";
import { CATALOG_PROVIDERS } from "../providers/openrouter/catalog-providers.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";
import { CUSTOM_ID, goldenFixture, recordGolden, type Fixture } from "./provider-golden-fixture.js";
import { GOLDEN } from "./provider-golden-recorded.js";

const IDS = ["model-litellm", "model-openrouter"] as const;
// The RPCs the plugins' server.ts registered, in their order.
const LITELLM_RPCS = ["auth/status", "auth/key", "auth/logout", "connections/list", "connections/save", "connections/delete", "connections/discover", "connections/test", "usage", "usage/accounts"];
const OPENROUTER_RPCS = ["catalog/list", "auth/status", "auth/key", "usage", "usage/accounts", "auth/logout"];
// The 49 provider ids plugins/model-openrouter/apollo.plugin.json declared at e51e0fe.
const OPENROUTER_PROVIDERS = [
  "openrouter", "opencode", "opencode-go", "openai-compatible", "cline-pass", "firepass", "minimax-code-cn", "minimax-code", "synthetic", "umans",
  "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp", "zai", "zhipu-coding-plan", "abliteration", "aiand", "aimlapi", "baseten",
  "cerebras", "commandcode", "coreweave", "deepinfra", "deepseek", "fireworks", "gmi-cloud", "google", "groq", "helmcode", "huggingface", "meta",
  "minimax", "mistral", "moonshot", "nanogpt", "novita", "nvidia", "openai", "qianfan", "qwen-portal", "sakana", "stepfun", "together", "venice",
  "vercel-ai-gateway", "wafer-serverless", "xai", "yolo-auto", "zenmux",
];
const GOOD = "sk-or-v1-" + "7".repeat(64);
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const saved = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = saved;
  }
};

/** The two built-ins exactly as bin.ts registers them (the same objects, from BUILTIN_PLUGINS). */
async function start(fx: Fixture, env: Record<string, string | undefined> = fx.env): Promise<PluginRegistry> {
  const plugins = new PluginRegistry();
  for (const b of BUILTIN_PLUGINS.filter((b) => (IDS as readonly string[]).includes(b.manifest.id))) plugins.addBuiltin(b.def, b.manifest);
  await quiet(() => plugins.start([], { settings: (id) => fx.settings[id] ?? {}, disabled: [], env }));
  for (const id of IDS) assert.equal(plugins.get(id)?.manifest.server, "(built in)", `${id} is the built-in`);
  return plugins;
}

test("built-ins: model-litellm and model-openrouter keep their manifests; model-litellm stays off for a new home", () => {
  const byId = new Map(BUILTIN_PLUGINS.map((b) => [b.manifest.id, b]));
  const litellm = byId.get("model-litellm")!;
  const openrouter = byId.get("model-openrouter")!;
  assert.deepEqual(litellm.manifest.contributes.providers, ["litellm"]);
  assert.deepEqual(openrouter.manifest.contributes.providers, OPENROUTER_PROVIDERS);
  assert.equal(openrouter.manifest.contributes.providers!.length, 49);
  assert.deepEqual(Object.keys(litellm.def.rpc ?? {}), LITELLM_RPCS);
  assert.deepEqual(Object.keys(openrouter.def.rpc ?? {}), OPENROUTER_RPCS);
  assert.deepEqual(Object.keys((openrouter.manifest.settingsSchema as { properties: object }).properties), ["baseUrl", "compatBaseUrl", "compatName", "homeDir", "imageDescriptionModel", "compatManagedExternally"]);
  assert.equal(litellm.manifest.offByDefault, true);
  assert.equal(openrouter.manifest.offByDefault, undefined);
  // bin.ts's first-start list: the built-in flag decides, whether or not a plugins/ folder still exists.
  assert.deepEqual(offByDefaultIds([], BUILTIN_PLUGINS.map((b) => b.manifest)), ["model-litellm"]);
  const staleOn = { ...litellm.manifest, server: "dist/server.js", offByDefault: undefined };
  assert.ok(offByDefaultIds([staleOn], BUILTIN_PLUGINS.map((b) => b.manifest)).includes("model-litellm"), "a stale folder cannot turn it on");
});

test("golden: provider ids, model ids and lists, catalog, accounts and sign-in states match the spawned plugins'", async () => {
  const fx = await goldenFixture(CATALOG_PROVIDERS.map((c) => c.id));
  const plugins = await start(fx);
  try {
    const got = await recordGolden(fx, (id) => plugins.get(id)!);
    assert.deepEqual(got, GOLDEN);
    assert.equal(got.openrouter.modelCount, 3349);
    // Routing the core does by provider id: custom-<uuid> and the migrated openai-compatible go to model-litellm.
    assert.equal(plugins.provider(CUSTOM_ID)?.manifest.id, "model-litellm");
    assert.equal(plugins.provider("openai-compatible")?.manifest.id, "model-litellm");
    assert.equal(plugins.provider("litellm")?.manifest.id, "model-litellm");
    for (const p of OPENROUTER_PROVIDERS.filter((p) => p !== "openai-compatible")) assert.equal(plugins.provider(p)?.manifest.id, "model-openrouter", p);
  } finally {
    await plugins.stopAll();
    await fx.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

async function bootRpc(plugins: PluginRegistry, home: string) {
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: null }));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({ store, plugins, runnerFor: () => { throw new Error("No runner expected"); } });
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

/** A usage add-on (as the private owner-usage plugin) serving OpenCode Go's usage for model-openrouter. */
function usageAddon(calls: string[]): PluginHandle {
  return {
    manifest: { id: "usage-addon", version: "0.1.0", protocolVersion: 1, server: "x", permissions: [], contributes: { usageFor: { "model-openrouter": ["opencode-go"] } } },
    state: "active",
    error: null,
    provider: null,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ content: "" }) as never,
    async callRpc(name, params) {
      calls.push(`${name}:${JSON.stringify(params)}`);
      return { provider: "opencode-go", account: null, plan: null, windows: [{ id: "rolling", label: "5 hours", usedFraction: 0.5, status: "ok" }], resets: [], balance: null, fetchedAt: 1, error: null, status: "ok" };
    },
    stop: async () => {},
  };
}

test("every plugin/model-litellm/* and plugin/model-openrouter/* method resolves to the built-ins over a real WebSocket", async () => {
  const fx = await goldenFixture(CATALOG_PROVIDERS.map((c) => c.id), { "/or/api/v1/key": { data: { usage: 0 } } });
  // The env fallback: an OpenCode Go key in the core's environment signs in both OpenCode providers.
  const plugins = await start(fx, { ...fx.env, APOLLO_OPENCODE_GO_API_KEY: "oc-go-env-fixture-key" });
  const calls: string[] = [];
  plugins.add(usageAddon(calls));
  const rpcHome = mkdtempSync(join(tmpdir(), "apollo-golden-rpc-"));
  const t = await bootRpc(plugins, rpcHome);
  const reached: string[] = [];
  /** Calls the method; a plugin-level error counts as reaching the built-in, never "not active" or "unknown rpc". */
  const call = async (plugin: string, method: string, params: unknown): Promise<{ ok: true; value: any } | { ok: false; error: string }> => {
    reached.push(`${plugin}/${method}`);
    try {
      return { ok: true, value: await t.call(`plugin/${plugin}/${method}`, params) };
    } catch (e) {
      const error = (e as Error).message;
      assert.doesNotMatch(error, /plugin not active|unknown rpc|method not found/, `${plugin}/${method}`);
      return { ok: false, error };
    }
  };
  const ok = async (plugin: string, method: string, params: unknown = {}) => {
    const r = await call(plugin, method, params);
    assert.ok(r.ok, `${plugin}/${method}: ${r.ok ? "" : r.error}`);
    return r.value;
  };
  try {
    // model-litellm
    assert.deepEqual((await ok("model-litellm", "connections/list")).connections.map((c: { id: string }) => c.id), [CUSTOM_ID]);
    const second = await ok("model-litellm", "connections/save", { name: "Second", baseUrl: `${fx.base}/custom/v1`, apiKey: "sk-second-key", modelIds: ["m"] });
    assert.match(second.id, /^custom-[0-9a-f-]{36}$/);
    assert.equal(second.modelPrefix, `${second.id}/`);
    assert.deepEqual((await ok("model-litellm", "connections/discover", { id: CUSTOM_ID })).models.map((m: { id: string }) => m.id), [`${CUSTOM_ID}/vendor/found`]);
    assert.equal((await ok("model-litellm", "connections/test", { id: CUSTOM_ID })).modelsReachable, true);
    assert.equal((await ok("model-litellm", "usage", { provider: CUSTOM_ID })).status, "unsupported");
    assert.deepEqual((await ok("model-litellm", "usage/accounts")).accounts.map((a: { id: string }) => a.id), [CUSTOM_ID, second.id]);
    assert.equal((await ok("model-litellm", "auth/status")).phase, "unavailable");
    const key = await call("model-litellm", "auth/key", { key: "sk-anything" });
    assert.deepEqual(key, { ok: false, error: "Custom API connection does not exist." });
    assert.equal((await ok("model-litellm", "auth/logout")).phase, "unavailable");
    assert.deepEqual(await ok("model-litellm", "connections/delete", { id: second.id }), { deleted: true });
    // The compatibility alias: older clients ask model-openrouter for the migrated openai-compatible sign-in.
    assert.equal((await ok("model-openrouter", "auth/status", { provider: "openai-compatible" })).message, "This custom API connection is no longer configured.");

    // model-openrouter
    assert.equal((await ok("model-openrouter", "catalog/list")).providers.length, CATALOG_PROVIDERS.length);
    assert.equal((await ok("model-openrouter", "auth/status", { provider: "openrouter" })).phase, "connected");
    const opencode = await ok("model-openrouter", "auth/status", { provider: "opencode" });
    assert.deepEqual([opencode.phase, opencode.message], ["connected", "Using the key from the server's environment."]);
    assert.equal((await ok("model-openrouter", "auth/status", { provider: "opencode-go" })).phase, "connected");
    assert.equal((await ok("model-openrouter", "auth/key", { provider: "openrouter", key: GOOD })).phase, "connected");
    assert.equal(readFileSync(join(fx.home, "secrets", "model-openrouter", "openrouter.key"), "utf8"), `${GOOD}\n`);
    assert.equal((await ok("model-openrouter", "usage", { provider: "openrouter" })).provider, "openrouter");
    // OpenCode Go's usage comes from the add-on; the built-in has no reader for it.
    const go = await ok("model-openrouter", "usage", { provider: "opencode-go" });
    assert.deepEqual([go.provider, go.status, go.windows.length], ["opencode-go", "ok", 1]);
    assert.deepEqual(calls, ['usage:{"provider":"opencode-go","plugin":"model-openrouter"}']);
    const accounts = (await ok("model-openrouter", "usage/accounts")).accounts as { id: string; usage: string }[];
    assert.equal(accounts.find((a) => a.id === "opencode-go")?.usage, "supported");
    assert.equal((await ok("model-openrouter", "auth/logout", { provider: "openrouter" })).phase, "signed_out");
    assert.equal(existsSync(join(fx.home, "secrets", "model-openrouter", "openrouter.key")), false);

    assert.deepEqual(reached.filter((m) => m.startsWith("model-litellm/")).map((m) => m.slice(14)).sort(), [...LITELLM_RPCS].sort());
    assert.deepEqual([...new Set(reached.filter((m) => m.startsWith("model-openrouter/")).map((m) => m.slice(17)))].sort(), [...OPENROUTER_RPCS].sort());

    // The catalog's connections/list coupling: models/list carries the custom API, LiteLLM and OpenRouter models.
    const models = (await t.call("models/list")).models.map((m: { id: string }) => m.id);
    for (const id of [`${CUSTOM_ID}/vendor/found`, `${CUSTOM_ID}/manual/model`, "litellm/gpt-sol", "openai-compatible/org/compat", GOLDEN.openrouter.models.deepseek.first]) assert.ok(models.includes(id), id);
    assert.ok(!models.includes("litellm/omp-hidden"), "the exclude setting still applies");
  } finally {
    await t.close();
    await plugins.stopAll();
    await fx.close();
    rmSync(fx.home, { recursive: true, force: true });
    rmSync(rpcHome, { recursive: true, force: true });
  }
});

test("keys: secrets/model-litellm/connections.json and secrets/model-openrouter/<id>.key, same paths and format, written then read back", async () => {
  const fx = await goldenFixture(CATALOG_PROVIDERS.map((c) => c.id), { "/or/api/v1/key": { data: { usage: 0 } } });
  const plugins = await start(fx, {});
  const file = join(fx.home, "secrets", "model-litellm", "connections.json");
  const keys = join(fx.home, "secrets", "model-openrouter");
  try {
    const ll = plugins.get("model-litellm")!;
    const saved = (await ll.callRpc("connections/save", { name: "Written", baseUrl: `${fx.base}/custom/v1`, apiKey: "sk-written", modelIds: ["a", "b"] })) as { id: string };
    const raw = readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    // The plugin's format: compact JSON, version 1, each entry exactly id, name, baseUrl, modelIds, apiKey.
    assert.equal(raw, JSON.stringify(data));
    assert.equal(data.version, 1);
    assert.deepEqual(data.connections.map((c: object) => Object.keys(c)), [["id", "name", "baseUrl", "modelIds", "apiKey"], ["id", "name", "baseUrl", "modelIds", "apiKey"]]);
    assert.deepEqual(data.connections[1], { id: saved.id, name: "Written", baseUrl: `${fx.base}/custom/v1`, modelIds: ["a", "b"], apiKey: "sk-written" });

    const or = plugins.get("model-openrouter")!;
    await or.callRpc("auth/key", { provider: "openrouter", key: GOOD });
    assert.equal(readFileSync(join(keys, "openrouter.key"), "utf8"), `${GOOD}\n`);
    // Keys saved by the plugin (any catalog id, and opencode.key shared by opencode and opencode-go) are read as they are.
    rmSync(join(keys, "deepseek.key"));
    writeFileSync(join(keys, "opencode.key"), "oc-written-key\n");

    // A restart re-reads both from disk.
    await quiet(() => plugins.apply([...IDS], []));
    const listed = ((await plugins.get("model-litellm")!.callRpc("connections/list", {})) as { connections: { id: string; hasKey: boolean }[] }).connections;
    assert.deepEqual(listed.map((c) => [c.id, c.hasKey]), [[CUSTOM_ID, true], [saved.id, true]]);
    const after = plugins.get("model-openrouter")!;
    const phase = async (provider: string) => ((await after.callRpc("auth/status", { provider })) as { phase: string; message: string | null });
    assert.deepEqual(await phase("openrouter"), { phase: "connected", account: null, flow: null, message: null });
    assert.equal((await phase("opencode")).phase, "connected");
    assert.equal((await phase("opencode-go")).phase, "connected");
    assert.equal((await phase("deepseek")).phase, "signed_out");
    assert.equal((await phase("groq")).phase, "connected");
    await after.callRpc("auth/logout", { provider: "opencode-go" });
    assert.equal(existsSync(join(keys, "opencode.key")), false, "logging out of either removes the shared key");
    assert.equal((await phase("opencode")).phase, "signed_out");
    assert.equal(existsSync(join(fx.home, "secrets", "model-openrouter", "opencode-go.key")), false);
  } finally {
    await plugins.stopAll();
    await fx.close();
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test("stale plugins/model-litellm and plugins/model-openrouter folders are skipped: built in now; folder ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "apollo-stale-56-"));
  const fx = await goldenFixture([]);
  const out: string[] = [];
  const saved = console.error;
  const plugins = new PluginRegistry();
  for (const b of BUILTIN_PLUGINS.filter((b) => (IDS as readonly string[]).includes(b.manifest.id))) plugins.addBuiltin(b.def, b.manifest);
  try {
    // The old manifests, as an old checkout or a dist-only copy still has them.
    const old = {
      "model-litellm": { id: "model-litellm", version: "0.1.0", protocolVersion: 1, offByDefault: true, server: "dist/server.js", permissions: ["network", "secrets"], contributes: { providers: ["litellm"] } },
      "model-openrouter": { id: "model-openrouter", version: "0.1.0", protocolVersion: 1, server: "dist/server.js", permissions: ["network", "secrets"], contributes: { providers: OPENROUTER_PROVIDERS } },
    };
    for (const [id, manifest] of Object.entries(old)) {
      mkdirSync(join(root, "plugins", id, "dist"), { recursive: true });
      writeFileSync(join(root, "plugins", id, "apollo.plugin.json"), JSON.stringify(manifest));
    }
    const paths = discoverManifests(root, []);
    assert.equal(paths.length, 2);
    console.error = (...a: unknown[]) => void out.push(a.map(String).join(" "));
    await plugins.start(paths, { settings: (id) => fx.settings[id] ?? {}, disabled: [], env: {} });
    console.error = saved;
    const text = out.join("\n");
    assert.match(text, /plugin model-litellm: built in now; folder ignored \(.*plugins.model-litellm.apollo\.plugin\.json\)/);
    assert.match(text, /plugin model-openrouter: built in now; folder ignored \(.*plugins.model-openrouter.apollo\.plugin\.json\)/);
    assert.doesNotMatch(text, /duplicate manifest|already served/);
    for (const id of IDS) {
      const summary = plugins.summaries().filter((s) => s.id === id);
      assert.deepEqual(summary.map((s) => [s.state, s.builtin]), [["active", true]]);
    }
  } finally {
    console.error = saved;
    await plugins.stopAll();
    await fx.close();
    rmSync(fx.home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});