// Phase 1 and 2 of moving model support into core: built-in plugins (an in-process PluginDefinition served as a
// PluginHandle under its old plugin id), usage add-ons (contributes.usageFor) and the image-generate provider pin.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginDefinition, PluginHandle, PluginManifest, ProviderEvent } from "@apollo/plugin-sdk";
import type { JsonRpcResponse, UsageReport } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig, pinImageProvider, prepareHome } from "../config.js";
import { Connections } from "../connections.js";
import { offByDefaultIds, PluginRegistry, type PluginStartOptions } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";
import { readUsageStatus } from "../usage-status.js";
import { usageReaderTargets } from "../usage-routing.js";

const LIFECYCLE_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "lifecycle-plugin.js");

const builtinManifest = (over: Partial<PluginManifest> = {}): PluginManifest => ({
  id: "fake-builtin",
  version: "0.1.0",
  protocolVersion: 1,
  server: "(built in)",
  permissions: ["secrets"],
  secretRefs: ["FAKE_BUILTIN_KEY"],
  contributes: { providers: ["fakebi"] },
  ...over,
});

const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };
const fakeDef: PluginDefinition = {
  provider: (ctx) => {
    const model = typeof ctx.settings.model === "string" ? ctx.settings.model : "one";
    return {
      listModels: async () => [{ id: `fakebi/${model}`, provider: "fakebi", contextWindow: null }],
      async *stream(req) {
        if (req.model === "fakebi/broken") throw new Error("stream bug");
        yield { type: "text", text: `built-in ${model}` };
        yield done;
      },
    };
  },
  rpc: {
    echo: async (params, ctx) => ({ params, model: ctx.settings.model ?? null, key: ctx.secrets.FAKE_BUILTIN_KEY ?? null, other: ctx.secrets.OTHER_SECRET ?? null }),
    boom: async () => {
      throw new Error("kaboom");
    },
    syncBoom: (() => {
      throw new Error("sync kaboom");
    }) as never,
  },
};

/** Everything written to console.error while `fn` runs. */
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

function lifecycleManifest(dir: string, id: string, providers: string[]): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "apollo.plugin.json");
  writeFileSync(path, JSON.stringify({ id, version: "1.0.0", protocolVersion: 1, server: LIFECYCLE_SERVER, permissions: [], contributes: { providers } }));
  return path;
}

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

test("a built-in provider is served in-process beside spawned plugins; a stale folder with its id is ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "apollo-builtin-"));
  const plugins = new PluginRegistry();
  try {
    // An old plugins/fake-builtin checkout (valid manifest) and a stale dist-only copy elsewhere (unreadable manifest).
    const stale = lifecycleManifest(join(root, "fake-builtin"), "fake-builtin", ["fakebi"]);
    const brokenDir = join(root, "elsewhere");
    mkdirSync(brokenDir);
    writeFileSync(join(brokenDir, "apollo.plugin.json"), JSON.stringify({ id: "fake-builtin", version: "1", protocolVersion: 1, server: "dist/missing.js", permissions: [] }));
    const spawned = lifecycleManifest(join(root, "lifecycle"), "lifecycle", ["lifecycle"]);
    const settings: Record<string, Record<string, unknown>> = {};
    plugins.addBuiltin(fakeDef, builtinManifest());
    const opts: PluginStartOptions = { settings: (id) => settings[id] ?? {}, disabled: [], env: { FAKE_BUILTIN_KEY: "env-key", OTHER_SECRET: "never" } };
    const { text } = await capturedErrors(() => plugins.start([stale, join(brokenDir, "apollo.plugin.json"), spawned], opts));
    assert.match(text, /plugin fake-builtin: built in now; folder ignored \(.*fake-builtin.apollo\.plugin\.json\)/);
    assert.match(text, /plugin fake-builtin: built in now; folder ignored \(.*elsewhere.apollo\.plugin\.json\)/);
    assert.doesNotMatch(text, /duplicate manifest|already served/);

    assert.equal(plugins.isBuiltin("fake-builtin"), true);
    assert.equal(plugins.provider("fakebi")?.manifest.server, "(built in)", "the built-in serves its provider id, not the stale folder");
    assert.deepEqual(plugins.providers().map((p) => p.id).sort(), ["fakebi", "lifecycle"]);
    assert.deepEqual(await plugins.provider("fakebi")!.provider!.listModels(), [{ id: "fakebi/one", provider: "fakebi", contextWindow: null }]);
    assert.deepEqual(await plugins.provider("lifecycle")!.provider!.listModels(), [{ id: "lifecycle/first", provider: "lifecycle", contextWindow: null }], "a spawned provider still runs");
    const events = await collect(plugins.provider("fakebi")!.provider!.stream({ model: "fakebi/one", messages: [], tools: [] }));
    assert.deepEqual(events, [{ type: "text", text: "built-in one" }, done]);

    const summaries = plugins.summaries();
    assert.equal(summaries.find((s) => s.id === "fake-builtin")?.builtin, true);
    assert.equal(summaries.find((s) => s.id === "fake-builtin")?.state, "active");
    assert.equal("builtin" in summaries.find((s) => s.id === "lifecycle")!, false, "ordinary plugins carry no builtin field");
    assert.equal(summaries.filter((s) => s.id === "fake-builtin").length, 1);

    // ctx.secrets: only its secretRefs, as a spawned plugin gets them; owner-saved values would win over env.
    assert.deepEqual(await plugins.get("fake-builtin")!.callRpc("echo", { a: 1 }), { params: { a: 1 }, model: null, key: "env-key", other: null });
    await assert.rejects(plugins.get("fake-builtin")!.callRpc("nope", {}), /unknown rpc: nope/);
  } finally {
    await plugins.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("each plugin says where it came from: built into the core, bundled in plugins/, or added by the owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "apollo-origin-"));
  const plugins = new PluginRegistry();
  try {
    const bundledDir = join(root, "repo", "plugins");
    const bundled = lifecycleManifest(join(bundledDir, "bundled-one"), "bundled-one", ["bundledone"]);
    const added = lifecycleManifest(join(root, "mine", "added-one"), "added-one", ["addedone"]);
    const installed = lifecycleManifest(join(root, "installed", "installed-one"), "installed-one", ["installedone"]);
    // A broken bundled manifest still says it is bundled; a switched-off owner plugin still says it is the owner's.
    mkdirSync(join(bundledDir, "broken"));
    writeFileSync(join(bundledDir, "broken", "apollo.plugin.json"), "{");
    const off = lifecycleManifest(join(root, "mine", "off-one"), "off-one", ["offone"]);
    plugins.addBuiltin(fakeDef, builtinManifest());
    const opts: PluginStartOptions = { settings: () => ({}), disabled: ["off-one"], env: {}, bundledDir, granted: (id) => (id === "installed-one" ? { permissions: [], secretRefs: [] } : undefined) };
    await capturedErrors(() => plugins.start([bundled, join(bundledDir, "broken", "apollo.plugin.json"), added, installed, off], opts));
    const origin = Object.fromEntries(plugins.summaries().map((s) => [s.id, [s.origin_v1, s.state]]));
    assert.deepEqual(origin, {
      "fake-builtin": ["core", "active"], "bundled-one": ["bundled", "active"], broken: ["bundled", "error"],
      "added-one": ["owner", "active"], "installed-one": ["owner", "active"], "off-one": ["owner", "disabled"],
    });
    // An in-process handle (tests, fakes) has no known origin and carries no field.
    const bare = new PluginRegistry();
    bare.add({ ...plugins.get("fake-builtin")!, manifest: builtinManifest({ id: "bare" }) });
    assert.equal("origin_v1" in bare.summaries()[0]!, false);
  } finally {
    await plugins.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a settings change rebuilds a built-in's ctx; a throwing built-in never crashes the core; disabled ones are not served", async () => {
  const plugins = new PluginRegistry();
  const settings: Record<string, Record<string, unknown>> = {};
  const brokenDef: PluginDefinition = { provider: () => { throw new Error("provider factory bug"); } };
  plugins.addBuiltin(fakeDef, builtinManifest());
  plugins.addBuiltin(brokenDef, builtinManifest({ id: "broken-builtin", permissions: [], secretRefs: [], contributes: { providers: ["brokenbi"] } }));
  await capturedErrors(() => plugins.start([], { settings: (id) => settings[id] ?? {}, disabled: [], env: {} }));
  try {
    // A factory that throws marks only that plugin errored.
    const broken = plugins.summaries().find((s) => s.id === "broken-builtin")!;
    assert.deepEqual([broken.state, broken.error, broken.builtin], ["error", "provider factory bug", true]);
    assert.equal(plugins.provider("brokenbi"), null);

    settings["fake-builtin"] = { model: "two" };
    await capturedErrors(() => plugins.apply(["fake-builtin"], []));
    assert.deepEqual((await plugins.provider("fakebi")!.provider!.listModels()).map((m) => m.id), ["fakebi/two"], "next call sees the new settings");
    assert.equal(((await plugins.get("fake-builtin")!.callRpc("echo", {})) as { model: string }).model, "two");

    // Errors cross the handle boundary as rejections and stream errors, never as a throw out of the core.
    await assert.rejects(plugins.get("fake-builtin")!.callRpc("boom", {}), /kaboom/);
    await assert.rejects(plugins.get("fake-builtin")!.callRpc("syncBoom", {}), /sync kaboom/);
    await assert.rejects(collect(plugins.provider("fakebi")!.provider!.stream({ model: "fakebi/broken", messages: [], tools: [] })), /stream bug/);
    assert.equal(plugins.get("fake-builtin")!.state, "active", "still serving after its bugs");

    await capturedErrors(() => plugins.apply(["fake-builtin"], ["fake-builtin"]));
    assert.equal(plugins.provider("fakebi"), null);
    assert.equal(plugins.get("fake-builtin"), null);
    assert.deepEqual(plugins.summaries().find((s) => s.id === "fake-builtin")?.state, "disabled");
    await capturedErrors(() => plugins.apply(["fake-builtin"], []));
    assert.ok(plugins.provider("fakebi"), "enabled again");

    // Built-ins register before start, and an id is registered once.
    assert.throws(() => plugins.addBuiltin(fakeDef, builtinManifest({ id: "late" })), /before plugins start/);
    await assert.rejects(plugins.install("fake-builtin", "/x/apollo.plugin.json", []), /built into Apollo/);
  } finally {
    await plugins.stopAll();
  }
});

test("a disabled built-in does not start; built-ins are never app-installed, whatever config.plugins.granted holds", async () => {
  const plugins = new PluginRegistry();
  plugins.addBuiltin(fakeDef, builtinManifest({ contributes: { providers: ["fakebi"], capabilities: ["restart-guard"] } }));
  assert.throws(() => plugins.addBuiltin(fakeDef, builtinManifest()), /already registered/);
  assert.throws(() => plugins.addBuiltin({}, builtinManifest({ id: "no-provider" })), /defines no provider/);
  await capturedErrors(() => plugins.start([], { settings: () => ({}), disabled: ["fake-builtin"], env: {}, granted: () => ({ permissions: [], secretRefs: [] }) }));
  assert.equal(plugins.provider("fakebi"), null);
  assert.equal(plugins.summaries()[0]?.state, "disabled");
  await capturedErrors(() => plugins.apply(["fake-builtin"], []));
  // A pinned grant would bar an in-app install from serving a capability; a built-in is not one.
  assert.equal(plugins.withCapability("restart-guard")?.manifest.id, "fake-builtin");
  await plugins.stopAll();
});

// ---------- prepareHome and the image-generate pin ----------

test("a new home starts with offByDefault built-ins disabled, over any stale folder of the same id", () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-builtin-home-"));
  try {
    const discovered = [builtinManifest({ id: "mail" , offByDefault: true }), builtinManifest({ id: "fake-builtin", offByDefault: false }), builtinManifest({ id: "plain" })];
    const builtins = [builtinManifest({ id: "fake-builtin", offByDefault: true }), builtinManifest({ id: "on-builtin" })];
    assert.deepEqual(offByDefaultIds(discovered, builtins), ["mail", "fake-builtin"]);
    assert.equal(prepareHome(home, () => offByDefaultIds(discovered, builtins)), "created");
    assert.deepEqual(loadConfig(home).plugins.disabled, ["mail", "fake-builtin"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("image-generate: an unset provider is pinned to chatgpt once when codex-agent is here; anything else is untouched", () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-image-pin-"));
  const path = join(home, "config.json");
  const write = (v: unknown) => writeFileSync(path, JSON.stringify(v, null, 2));
  const read = () => readFileSync(path, "utf8");
  try {
    // Unset and codex-agent discovered: pinned, every other key kept, and the loaded config sees it.
    write({ token: "t", custom: { keep: true }, plugins: { disabled: ["x"], settings: { "image-generate": { size: "1024x1536" }, other: { a: 1 } } } });
    let config = loadConfig(home);
    assert.equal(pinImageProvider(home, config, true), true);
    const pinned = JSON.parse(read());
    assert.deepEqual(pinned, { token: "t", custom: { keep: true }, plugins: { disabled: ["x"], settings: { "image-generate": { size: "1024x1536", provider: "chatgpt" }, other: { a: 1 } } } });
    assert.deepEqual(config.plugins.settings["image-generate"], { size: "1024x1536", provider: "chatgpt" });
    assert.deepEqual(loadConfig(home).plugins.settings["image-generate"], { size: "1024x1536", provider: "chatgpt" });
    // Second run: a no-op, the file byte-identical.
    const before = read();
    assert.equal(pinImageProvider(home, loadConfig(home), true), false);
    assert.equal(read(), before);

    // No settings block at all (the owner's config): pinned.
    write({ token: "t" });
    assert.equal(pinImageProvider(home, loadConfig(home), true), true);
    assert.deepEqual(JSON.parse(read()).plugins, { settings: { "image-generate": { provider: "chatgpt" } } });

    // An explicit choice is never changed.
    for (const provider of ["apiKey", "litellm", "chatgpt"]) {
      write({ plugins: { settings: { "image-generate": { provider, model: "m" } } } });
      const text = read();
      assert.equal(pinImageProvider(home, loadConfig(home), true), false, provider);
      assert.equal(read(), text);
    }
    // An image model with no provider is the older LiteLLM setup, which still means LiteLLM: untouched.
    write({ plugins: { settings: { "image-generate": { model: "img" } } } });
    assert.equal(pinImageProvider(home, loadConfig(home), true), false);

    // No codex-agent: untouched.
    write({ token: "t" });
    const text = read();
    config = loadConfig(home);
    assert.equal(pinImageProvider(home, config, false), false);
    assert.equal(read(), text);
    assert.equal(config.plugins.settings["image-generate"], undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------- Usage add-ons (contributes.usageFor) ----------

function fakeHandle(manifest: Partial<PluginManifest> & { id: string }, rpc: Record<string, (p: unknown) => unknown>, calls: string[] = []): PluginHandle {
  return {
    manifest: { version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: {}, ...manifest } as PluginManifest,
    state: "active",
    error: null,
    provider: null,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "" }),
    callRpc: async (name, params) => {
      calls.push(`${manifest.id}:${name}:${JSON.stringify(params)}`);
      const fn = rpc[name];
      if (!fn) throw new Error(`unknown rpc: ${name}`);
      return fn(params);
    },
    stop: async () => {},
  };
}

const report = (provider: string, over: Partial<UsageReport> = {}): UsageReport =>
  ({ provider, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: 1, error: null, status: "ok", ...over });

/** model-openrouter's and image-fal's public answers: opencode-go and fal have no reader there. */
function publicPlugins(calls: string[]) {
  const openrouter = fakeHandle({ id: "model-openrouter", contributes: { providers: ["openrouter", "opencode", "opencode-go"] } }, {
    "usage/accounts": () => ({ accounts: [
      { id: "openrouter", name: "OpenRouter", params: { provider: "openrouter" }, plan: "pay-as-you-go", usage: "supported" },
      { id: "opencode-go", name: "OpenCode Go", params: { provider: "opencode-go" }, plan: "subscription", usage: "unsupported", sharedWith: "opencode" },
    ] }),
    usage: (p) => (p as { provider?: string }).provider === "opencode-go" ? report("opencode-go", { status: "unsupported" }) : report("openrouter", { balance: { usd: 3, label: "$3.00 left" } }),
  }, calls);
  const fal = fakeHandle({ id: "image-fal" }, { usage: () => report("fal", { status: "unsupported" }) }, calls);
  return [openrouter, fal];
}

const usageAddon = (calls: string[]) =>
  fakeHandle({ id: "usage-addon", contributes: { usageFor: { "model-openrouter": ["opencode-go"], "image-fal": ["fal"] } } }, {
    usage: (p) => {
      const provider = (p as { provider: string }).provider;
      return provider === "fal" ? report("fal", { balance: { usd: 7, label: "$7.00 left" } }) : report("opencode-go", { windows: [{ id: "rolling", label: "5 hours", usedFraction: 0.25, status: "ok" }] });
    },
  }, calls);

async function bootRpc(plugins: PluginRegistry) {
  const home = mkdtempSync(join(tmpdir(), "apollo-usage-routing-"));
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
    store,
    call,
    async close() {
      ws.close();
      await server.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("usage add-on: plugin/<owner>/usage and usage/accounts route to it for the accounts it serves, and to nothing else", async () => {
  const calls: string[] = [];
  const plugins = new PluginRegistry();
  for (const h of publicPlugins(calls)) plugins.add(h);
  plugins.add(usageAddon(calls));
  const t = await bootRpc(plugins);
  try {
    const go = await t.call("plugin/model-openrouter/usage", { provider: "opencode-go" });
    assert.deepEqual([go.provider, go.status, go.windows.length], ["opencode-go", "ok", 1]);
    const fal = await t.call("plugin/image-fal/usage", {});
    assert.deepEqual([fal.provider, fal.balance], ["fal", { usd: 7, label: "$7.00 left" }]);
    // OpenRouter's own account still comes from model-openrouter.
    assert.equal((await t.call("plugin/model-openrouter/usage", { provider: "openrouter" })).balance.usd, 3);
    const accounts = (await t.call("plugin/model-openrouter/usage/accounts", {})).accounts;
    assert.deepEqual(accounts.map((a: { id: string; usage: string }) => [a.id, a.usage]), [["openrouter", "supported"], ["opencode-go", "supported"]]);
    assert.equal(accounts[1].sharedWith, "opencode", "other fields pass through");
    assert.deepEqual(calls.filter((c) => c.startsWith("usage-addon")), [
      'usage-addon:usage:{"provider":"opencode-go","plugin":"model-openrouter"}',
      'usage-addon:usage:{"provider":"fal","plugin":"image-fal"}',
    ]);

    // usage_status reads the same routing: both add-on readings appear, OpenRouter's too.
    const status = await readUsageStatus(plugins, t.store, { refresh: true });
    assert.deepEqual(status.providers.map((p) => p.provider).sort(), ["fal", "opencode-go", "openrouter"]);
    assert.equal(status.providers.find((p) => p.provider === "fal")?.balance?.usd, 7);
  } finally {
    await t.close();
  }
});

test("without the add-on (the public build) opencode-go and fal report unsupported; an in-app install never reads usage", async () => {
  const calls: string[] = [];
  const plugins = new PluginRegistry();
  for (const h of publicPlugins(calls)) plugins.add(h);
  const t = await bootRpc(plugins);
  try {
    assert.equal((await t.call("plugin/model-openrouter/usage", { provider: "opencode-go" })).status, "unsupported");
    assert.equal((await t.call("plugin/image-fal/usage", {})).status, "unsupported");
    const accounts = (await t.call("plugin/model-openrouter/usage/accounts", {})).accounts;
    assert.deepEqual(accounts.map((a: { id: string; usage: string }) => [a.id, a.usage]), [["openrouter", "supported"], ["opencode-go", "unsupported"]]);
    const status = await readUsageStatus(plugins, t.store, { refresh: true });
    assert.deepEqual(status.providers.map((p) => p.provider), ["openrouter"], "unsupported accounts are left out of usage_status");
  } finally {
    await t.close();
  }

  // The same add-on installed in-app (an install grant pins it) is ignored, and gets neither home nor other plugins' keys.
  const granted = new PluginRegistry();
  await granted.start([], { settings: () => ({}), disabled: [], env: {}, granted: (id) => (id === "usage-addon" ? { permissions: [], secretRefs: [] } : undefined) });
  for (const h of publicPlugins([])) granted.add(h);
  granted.add(usageAddon([]));
  assert.equal(granted.usageReader("image-fal", "fal"), null);
  const manifests = [usageAddon([]).manifest];
  assert.deepEqual(usageReaderTargets(manifests, "usage-addon", ["usage-addon"]), []);
  assert.deepEqual(usageReaderTargets(manifests, "usage-addon", []), ["model-openrouter", "image-fal"]);
  await granted.stopAll();
});
