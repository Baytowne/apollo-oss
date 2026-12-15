import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { MemoryBackend, PluginHandle, ToolDefinition } from "@apollo/plugin-sdk";
import { DEFAULT_ASK_RULES, type HarnessSettings, type JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig, loadEnvFile, readPluginSecrets, validatePatch } from "../config.js";
import { Connections } from "../connections.js";
import { LocalMemory } from "../memory-local.js";
import { discoverManifests, PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const TOOLS: ToolDefinition[] = [
  { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
];
const ENV_TEXT = "APOLLO_LITELLM_KEY=sk-env-secret\n";

const memory: MemoryBackend = { invalidate: async () => [], recall: async () => [], retain: async () => {}, mentalModels: async () => "" };

async function boot(opts: { token?: string; headers?: Record<string, string>; remoteToken?: boolean; memoryPlugin?: boolean } = {}) {
  const memoryPlugin = opts.memoryPlugin ?? true;
  const home = mkdtempSync(join(tmpdir(), "apollo-settings-"));
  writeFileSync(join(home, ".env"), ENV_TEXT);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ token: opts.token ?? null, ...(opts.remoteToken && { remoteToken_v1: true }), custom: "keep", plugins: { settings: { fake: { baseUrl: "http://x", apiKey: "sk-hidden" } } } }),
  );
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS, memory: memoryPlugin } },
    state: "active",
    error: null,
    // Model gateway outage: settings and thread creation must not depend on it.
    provider: {
      listModels: async () => {
        throw new Error("gateway down");
      },
      stream: async function* () {},
    },
    runnerProvider: null,
    memory: memoryPlugin ? memory : null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  // The same start options bin.ts passes, so installs and toggles run real plugin processes.
  await plugins.start([], {
    settings: (id) => config.plugins.settings[id] ?? {},
    disabled: config.plugins.disabled,
    env: process.env,
    granted: (id) => config.plugins.granted[id],
    secrets: (id) => readPluginSecrets(home, id),
  });
  plugins.add(handle);
  plugins.toolPolicy = config.toolPolicy;
  plugins.memoryEnabled = config.memoryEnabled;
  plugins.localMemory = new LocalMemory(store); // as bin.ts does
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({
    store,
    plugins,
    // Plain chats with no project: nothing reads files or runs commands.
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
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers: opts.headers });
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const call = async (method: string, params?: unknown): Promise<any> => {
    const r = await raw(method, params);
    assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`);
    return r.result;
  };
  const errorCode = async (method: string, params?: unknown) => ((await raw(method, params)).error?.data as { code?: string } | undefined)?.code;
  return {
    home,
    config,
    store,
    agent,
    plugins,
    raw,
    call,
    errorCode,
    hello: (token?: string) => call("hello", { protocolVersion: 1, token }),
    readConfig: () => readFileSync(join(home, "config.json"), "utf8"),
    async close() {
      ws.close();
      await server.close();
      await plugins.stopAll();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("settings round-trip persists atomically and applies defaults to new threads", async () => {
  const t = await boot();
  try {
    await t.hello();
    const initial = await t.call("settings/get");
    assert.equal(initial.settings.defaultMode, "normal");
    assert.equal(initial.settings.defaultAutonomy, "medium", "Ask before risky commands when config.json sets none");
    assert.equal(initial.settings.memoryEnabled, true);
    assert.deepEqual(initial.settings.pluginSettings, { fake: { baseUrl: "http://x" } });
    assert.ok(!JSON.stringify(initial).includes("sk-"), "no secret value is returned");
    assert.deepEqual(
      initial.tools.map((x: { name: string; enabled: boolean }) => [x.name, x.enabled]),
      [
        ["bash", true],
        ["read_file", true],
        ["task", true],
        ["ask_user", true],
        ["todo", true],
        ["memory", true],
        ["list_models", true],
        ["runtime_status", true],
        ["harness_guide", true],
        ["usage_status", true], ["update_settings", true],
        ["subagents", true],
        ["wait_subagent", true],
        ["pause_subagent", true],
        ["resume_subagent", true],
        ["inject_subagent", true],
        ["cancel_subagents", true],
        ["chats_list", true],
        ["chat_read", true],
        ["chat_send", true],
        ["workspace", true],
        ["save_to_device", true],
        ["artifact", true],
        ["save_command", true],
      ],
    );

    const patch: Partial<HarnessSettings> = {
      defaultModel: "fake/other",
      defaultMode: "plan",
      defaultAutonomy: "high",
      toolPolicy: { bash: "deny", read_file: "allow" },
      memoryEnabled: false,
      disabledSkills: ["demo", "demo"],
      disabledRules: ["RULES"],
      notificationsEnabled: false,
    };
    const updated = await t.call("settings/update", { patch });
    assert.equal(updated.plugins.find((p: { id: string }) => p.id === "fake").state, "active", "non-plugin settings restart no plugin");
    assert.deepEqual(updated.settings.disabledSkills, ["demo"]);
    const after = await t.call("settings/get");
    assert.deepEqual(after.settings, updated.settings);
    assert.equal(after.tools.find((x: { name: string }) => x.name === "bash").enabled, false);

    // Live effect: denied tools and disabled memory are gone from the agent's view.
    assert.deepEqual(
      t.plugins.tools().map((d) => d.name),
      ["read_file"],
    );
    assert.equal(t.plugins.tool("bash"), null);
    assert.equal(t.plugins.memory(), null);

    const file = JSON.parse(t.readConfig());
    assert.equal(file.custom, "keep");
    assert.equal(file.token, null);
    assert.equal(file.defaultMode, "plan");
    assert.equal(file.plugins.settings.fake.apiKey, "sk-hidden", "hand-set secret survives");
    assert.equal(readFileSync(join(t.home, ".env"), "utf8"), ENV_TEXT, ".env is never rewritten");
    assert.deepEqual(
      readdirSync(t.home).filter((f) => f.endsWith(".tmp")),
      [],
    );
    if (process.platform !== "win32") assert.equal(statSync(join(t.home, "config.json")).mode & 0o777, 0o600);
    const reloaded = loadConfig(t.home);
    assert.equal(reloaded.defaultAutonomy, "high");
    assert.deepEqual(reloaded.toolPolicy, { bash: "deny", read_file: "allow" });
    assert.equal(reloaded.memoryEnabled, false);
    assert.equal(reloaded.notificationsEnabled, false);

    const { connections } = await t.call("connections/list");
    const { thread } = await t.call("thread/create", { connectionId: connections[0].id, projectRoot: null });
    assert.equal(thread.mode, "plan");
    assert.equal(thread.autonomy, "high");
    assert.equal(thread.model, "fake/other");
    assert.equal(await t.errorCode("memory/recall", { threadId: thread.id, query: "x" }), "plugin_unavailable");
  } finally {
    await t.close();
  }
});

test("model roles start unassigned with OMP's names, persist the owner's choices and reject bad ones", async () => {
  const t = await boot();
  try {
    await t.hello();
    const initial = await t.call("settings/get");
    assert.deepEqual(initial.settings.modelRoles_v1.map((r: { name: string; model: string | null }) => [r.name, r.model]),
      [["fast_scout", null], ["fast_work", null], ["builder", null], ["review_model", null], ["designer", null], ["plan", null], ["advisor", null]]);
    const roles = [
      { name: "fast_scout", description: "Searching.", model: "fake/one", thinking: "low" },
      { name: "my_writer", description: "Docs and copy.", model: null, thinking: "auto" },
    ];
    const updated = await t.call("settings/update", { patch: { modelRoles_v1: roles } });
    assert.deepEqual(updated.settings.modelRoles_v1, roles);
    assert.deepEqual(JSON.parse(t.readConfig()).modelRoles_v1, roles);
    // A saved list without the built-in advisor role gets it back on load, unassigned.
    assert.deepEqual(loadConfig(t.home).modelRoles.map((r) => r.name), ["fast_scout", "my_writer", "advisor"]);
    for (const bad of [
      [{ ...roles[0], name: "Bad Name" }],
      [roles[0], roles[0]],
      [{ ...roles[0], model: "no-provider" }],
      [{ ...roles[0], thinking: "turbo" }],
      [{ ...roles[0], description: "x".repeat(201) }],
      [{ ...roles[0], fallbacks: [{ model: "fake/one" }] }],
      [{ ...roles[0], fallbacks: [{ model: "nope" }] }],
      [{ ...roles[1], fallbacks: [{ model: "fake/two" }] }],
      [{ ...roles[0], fallbacks: Array.from({ length: 6 }, (_, i) => ({ model: `fake/m${i}` })) }],
      "fast_scout",
    ]) assert.equal(await t.errorCode("settings/update", { patch: { modelRoles_v1: bad } }), "invalid_params");
    assert.deepEqual((await t.call("settings/get")).settings.modelRoles_v1, roles, "a refused patch changes nothing");
    const withChain = [{ ...roles[0], fallbacks: [{ model: "fake/two", thinking: "low" }, { model: "fake/three" }] }, roles[1]];
    assert.deepEqual((await t.call("settings/update", { patch: { modelRoles_v1: withChain } })).settings.modelRoles_v1, withChain);
    assert.deepEqual(loadConfig(t.home).modelRoles[0]!.fallbacks, [{ model: "fake/two", thinking: "low" }, { model: "fake/three" }]);
  } finally {
    await t.close();
  }
});

test("the default agent role starts unset, persists the owner's choice, clears to null and rejects bad names", async () => {
  const t = await boot();
  try {
    await t.hello();
    assert.equal((await t.call("settings/get")).settings.defaultAgentRole_v1, null, "unset by default: children inherit");
    const set = await t.call("settings/update", { patch: { defaultAgentRole_v1: "fast_scout" } });
    assert.equal(set.settings.defaultAgentRole_v1, "fast_scout");
    assert.equal(JSON.parse(t.readConfig()).defaultAgentRole_v1, "fast_scout");
    assert.equal(loadConfig(t.home).defaultAgentRole, "fast_scout");
    for (const bad of ["Fast Scout", "", 3, ["fast_scout"]])
      assert.equal(await t.errorCode("settings/update", { patch: { defaultAgentRole_v1: bad } }), "invalid_params");
    assert.equal((await t.call("settings/get")).settings.defaultAgentRole_v1, "fast_scout", "a refused patch changes nothing");
    await t.call("settings/update", { patch: { memoryEnabled: false } });
    assert.equal(loadConfig(t.home).defaultAgentRole, "fast_scout", "other patches keep it");
    assert.equal((await t.call("settings/update", { patch: { defaultAgentRole_v1: null } })).settings.defaultAgentRole_v1, null);
    assert.equal(loadConfig(t.home).defaultAgentRole, null);
  } finally {
    await t.close();
  }
});

test("settings report the memory backend in use: built-in with no memory plugin, the plugin when one runs, off only when memory is off", async () => {
  const local = await boot({ memoryPlugin: false });
  try {
    await local.hello();
    assert.deepEqual((await local.call("settings/get")).memory_v1, { backend: "builtin" }, "no memory plugin: the built-in store, nothing to set up");
    assert.equal(local.agent.memory.available(), true);
    assert.ok((await local.call("settings/get")).tools.some((x: { name: string; enabled: boolean }) => x.name === "memory" && x.enabled));
    const off = await local.call("settings/update", { patch: { memoryEnabled: false } });
    assert.deepEqual(off.memory_v1, { backend: "off" }, "the update result says so at once");
    assert.deepEqual((await local.call("settings/get")).memory_v1, { backend: "off" });
    assert.equal(local.agent.memory.available(), false, "off means no backend anywhere");
    assert.equal(local.plugins.memoryBackend(), null);
    assert.deepEqual((await local.call("settings/update", { patch: { memoryEnabled: true } })).memory_v1, { backend: "builtin" });
  } finally {
    await local.close();
  }
  const plugin = await boot();
  try {
    await plugin.hello();
    assert.deepEqual((await plugin.call("settings/get")).memory_v1, { backend: "plugin", pluginId: "fake" }, "a running memory plugin wins");
    assert.deepEqual((await plugin.call("settings/update", { patch: { memoryEnabled: false } })).memory_v1, { backend: "off" });
  } finally {
    await plugin.close();
  }
});

test("the owner's gates start as the defaults, save only once changed, apply live and reject bad lists", async () => {
  const t = await boot();
  try {
    await t.hello();
    assert.deepEqual((await t.call("settings/get")).settings.askBefore_v1, DEFAULT_ASK_RULES);
    await t.call("settings/update", { patch: { memoryEnabled: false } });
    assert.equal("askBefore_v1" in JSON.parse(t.readConfig()), false, "an untouched install keeps following the built-in defaults");
    const mine = [{ match: "release.sh publish", say: "Publish an Apollo release" }];
    assert.deepEqual((await t.call("settings/update", { patch: { askBefore_v1: mine } })).settings.askBefore_v1, mine);
    assert.deepEqual(JSON.parse(t.readConfig()).askBefore_v1, mine);
    assert.deepEqual(loadConfig(t.home).askBefore, mine);
    assert.deepEqual(t.plugins.askBefore, mine, "the agent uses the new list at once");
    await t.call("settings/update", { patch: { memoryEnabled: true } });
    assert.deepEqual(loadConfig(t.home).askBefore, mine, "other patches keep it");
    for (const bad of [
      "git commit", [{ match: "", say: "x" }], [{ match: "x", say: "" }], [{ match: "x", say: "y", extra: 1 }],
      [{ match: "x".repeat(201), say: "y" }], Array.from({ length: 101 }, () => ({ match: "x", say: "y" })),
    ]) assert.equal(await t.errorCode("settings/update", { patch: { askBefore_v1: bad } }), "invalid_params");
    assert.deepEqual((await t.call("settings/get")).settings.askBefore_v1, mine, "a refused patch changes nothing");
    assert.deepEqual((await t.call("settings/update", { patch: { askBefore_v1: [] } })).settings.askBefore_v1, [], "no gates at all is allowed");
    // A retired "max" default reads as Full access.
    writeFileSync(join(t.home, "config.json"), JSON.stringify({ ...JSON.parse(t.readConfig()), defaultAutonomy: "max" }));
    assert.equal(loadConfig(t.home).defaultAutonomy, "high");
  } finally {
    await t.close();
  }
});

test("plugin toggles stop the plugin live, persist, and keep hidden secrets", async () => {
  const t = await boot();
  try {
    await t.hello();
    const patch = { disabledPlugins: ["fake"], pluginSettings: { fake: { baseUrl: "http://y", maxTokens: 10, apiKeyEnv: "MY_KEY" } } };
    const r = await t.call("settings/update", { patch });
    assert.deepEqual(r.settings.disabledPlugins, ["fake"]);
    assert.deepEqual(r.settings.pluginSettings.fake, { baseUrl: "http://y", maxTokens: 10, apiKeyEnv: "MY_KEY" });
    assert.equal(r.plugins.find((p: { id: string }) => p.id === "fake").state, "disabled");
    assert.equal(t.plugins.provider("fake"), null, "a disabled plugin serves nothing");
    assert.deepEqual(t.plugins.tools(), []);
    assert.deepEqual(JSON.parse(t.readConfig()).plugins, {
      settings: { fake: { baseUrl: "http://y", maxTokens: 10, apiKeyEnv: "MY_KEY", apiKey: "sk-hidden" } },
      disabled: ["fake"],
    });
  } finally {
    await t.close();
  }
});

const LIFECYCLE_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "lifecycle-plugin.js");

test("an owner installs a local plugin, configures and toggles it live, busy chats refuse only an install, and a prompt during a swap waits for it", async () => {
  const t = await boot();
  const dir = join(t.home, "my-plugin");
  mkdirSync(dir);
  const writeManifest = (permissions: string[]) =>
    writeFileSync(
      join(dir, "apollo.plugin.json"),
      JSON.stringify({
        id: "lifecycle",
        version: "1.0.0",
        protocolVersion: 1,
        server: LIFECYCLE_SERVER,
        permissions,
        secretRefs: ["LIFECYCLE_TOKEN_REF"],
        contributes: { providers: ["lifecycle"], tools: [{ name: "lifecycle_echo", description: "echo", tier: "read", inputSchema: { type: "object" } }, { name: "lifecycle_wait", description: "wait", tier: "read", inputSchema: { type: "object" } }] },
        settingsSchema: { type: "object", properties: { model: { type: "string" } }, additionalProperties: false },
      }),
    );
  writeManifest(["network"]);
  const models = async () => (await t.call("models/list")).models.map((m: { id: string }) => m.id).filter((id: string) => id.startsWith("lifecycle/"));
  const state = async () => (await t.call("settings/get")).plugins.find((p: { id: string }) => p.id === "lifecycle");
  const thread = (await t.call("thread/create", { connectionId: (await t.call("connections/list")).connections[0].id, projectRoot: null })).thread;
  const busy = () => t.store.updateThread(thread.id, { status: "running" });
  const idle = () => t.store.updateThread(thread.id, { status: "idle" });
  const grant = { path: dir, permissions: ["network"], secretRefs: ["LIFECYCLE_TOKEN_REF"] };
  try {
    assert.equal(await t.errorCode("plugins/inspect", { path: dir }), "unauthorized");
    await t.hello();
    assert.deepEqual(await t.call("plugins/inspect", { path: dir }), {
      id: "lifecycle",
      version: "1.0.0",
      path: dir,
      permissions: ["network"],
      secretRefs: ["LIFECYCLE_TOKEN_REF"],
      settingsSchema: { type: "object", properties: { model: { type: "string" } }, additionalProperties: false },
      tools: ["lifecycle_echo", "lifecycle_wait"],
      providers: ["lifecycle"],
      installed: false,
    });
    for (const bad of [{ path: "relative/dir" }, { path: join(t.home, "missing") }, { path: t.home }])
      assert.equal(await t.errorCode("plugins/inspect", bad), "invalid_params");

    // The grant must repeat exactly what the manifest asks for; a busy chat refuses the install. Neither writes anything.
    const before = t.readConfig();
    for (const ack of [{ permissions: [], secretRefs: ["LIFECYCLE_TOKEN_REF"] }, { permissions: ["network", "shell"], secretRefs: ["LIFECYCLE_TOKEN_REF"] }, { permissions: ["network"], secretRefs: [] }])
      assert.equal(await t.errorCode("plugins/install", { path: dir, ...ack }), "invalid_params");
    busy();
    assert.equal(await t.errorCode("plugins/install", grant), "session_busy");
    idle();
    assert.equal(t.readConfig(), before);
    assert.equal(await state(), undefined);

    const installed = await t.call("plugins/install", grant);
    assert.equal(installed.plugins.find((p: { id: string }) => p.id === "lifecycle").state, "active");
    assert.deepEqual(await models(), ["lifecycle/first"]);
    assert.ok((await t.call("settings/get")).tools.some((x: { name: string; pluginId: string }) => x.name === "lifecycle_echo" && x.pluginId === "lifecycle"));
    assert.equal((await t.call("plugins/inspect", { path: dir })).installed, true);
    const saved = JSON.parse(t.readConfig()).plugins;
    assert.deepEqual(saved.paths, [dir]);
    assert.deepEqual(saved.granted, { lifecycle: { permissions: ["network"], secretRefs: ["LIFECYCLE_TOKEN_REF"] } });
    assert.deepEqual(discoverManifests(join(t.home, "no-repo"), loadConfig(t.home).plugins.paths), [join(dir, "apollo.plugin.json")], "found again at next boot");

    // Settings are checked against settingsSchema and restart the plugin with the new values.
    for (const bad of [{ model: 5 }, { other: "x" }])
      assert.equal(await t.errorCode("settings/update", { patch: { pluginSettings: { lifecycle: bad } } }), "invalid_params");
    await t.call("settings/update", { patch: { pluginSettings: { lifecycle: { model: "second" } } } });
    assert.deepEqual(await models(), ["lifecycle/second"]);

    // A busy chat that is not using the plugin never blocks a change: disabling applies at once.
    busy();
    await t.call("settings/update", { patch: { disabledPlugins: ["lifecycle"] } });
    idle();
    assert.deepEqual(JSON.parse(t.readConfig()).plugins.disabled, ["lifecycle"]);
    assert.equal((await state()).state, "disabled");
    assert.deepEqual(await models(), []);
    assert.equal(t.plugins.tool("lifecycle_echo"), null);
    await t.call("settings/update", { patch: { disabledPlugins: [] } });
    assert.equal((await state()).state, "active");
    assert.deepEqual(await models(), ["lifecycle/second"]);

    // A manifest that later asks for more than was granted does not start until the owner installs it again.
    writeManifest(["network", "shell"]);
    await t.call("settings/update", { patch: { pluginSettings: { lifecycle: { model: "third" } } } });
    const refused = await state();
    assert.equal(refused.state, "error");
    assert.match(refused.error, /shell beyond what the owner granted/);
    assert.deepEqual(await models(), []);
    await t.call("plugins/install", { ...grant, permissions: ["network", "shell"] });
    assert.equal((await state()).state, "active");
    assert.deepEqual(await models(), ["lifecycle/third"]);
    assert.deepEqual(JSON.parse(t.readConfig()).plugins.paths, [dir], "re-install keeps one path");

    // A prompt sent while a restart is in flight waits for it: its one provider request reaches the new process, never a gap.
    const chat = (await t.call("thread/create", { connectionId: (await t.call("connections/list")).connections[0].id, projectRoot: null, model: "lifecycle/third" })).thread;
    const swap = t.call("settings/update", { patch: { pluginSettings: { lifecycle: { model: "fourth" } } } });
    const prompt = t.call("thread/prompt", { threadId: chat.id, text: "hi" });
    let swapped = false;
    void swap.then(() => (swapped = true));
    await prompt;
    assert.equal(swapped, false, "the prompt was accepted while the swap was still running");
    await swap;
    await t.agent.whenIdle(chat.id);
    const items = t.store.items(chat.id);
    assert.deepEqual(items.flatMap((it) => (it.kind === "notice" && it.level === "error" ? [it.text] : [])), [], "no plugin_unavailable or other error");
    assert.deepEqual(items.flatMap((it) => (it.kind === "assistant_message" ? [it.text] : [])), ["served by fourth"]);

    // A change waits only for its own plugin's call in flight: the reply does not wait for it and says the change is
    // pending, the call finishes under the old settings, and the plugin restarts with the new ones as soon as it ends.
    const inflight = t.plugins.get("lifecycle")!.callTool("lifecycle_wait", { ms: 5_000 }, { threadId: chat.id, toolCallId: "w1", projectRoot: null } as never, {} as never, () => {}, new AbortController().signal);
    const asked = Date.now();
    const reply = await t.call("settings/update", { patch: { pluginSettings: { lifecycle: { model: "fifth" } } } });
    assert.ok(Date.now() - asked < 4_900, "the reply did not wait for the call in flight");
    assert.equal(reply.plugins.find((p: { id: string }) => p.id === "lifecycle").pendingChange, true);
    assert.deepEqual(JSON.parse(t.readConfig()).plugins.settings.lifecycle, { model: "fifth" }, "saved at once");
    assert.equal((await inflight).output, "waited under fourth", "the running call was not cut off");
    for (let i = 0; i < 50 && (await state()).pendingChange; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((await state()).pendingChange, undefined);
    assert.equal((await state()).state, "active");
    assert.deepEqual(await models(), ["lifecycle/fifth"]);

    // Stop ends a turn still waiting for a change.
    const release = t.plugins.hold();
    await t.call("thread/prompt", { threadId: chat.id, text: "again" });
    await t.call("thread/abort", { threadId: chat.id });
    await t.agent.whenIdle(chat.id);
    const compaction = t.raw("thread/compact", { threadId: chat.id });
    release();
    await compaction;
    const after = t.store.items(chat.id);
    assert.deepEqual(after.flatMap((it) => (it.kind === "assistant_message" ? [it.text] : [])), ["served by fourth"], "the stopped turn sent no request");
    assert.deepEqual(after.flatMap((it) => (it.kind === "notice" && it.level === "error" ? [it.text] : [])), []);
    assert.equal(t.store.getThread(chat.id)!.status, "idle");
  } finally {
    await t.close();
  }
});

test("plugin secrets are owner-only and write-only, reach only that plugin over the environment, and restart it live", async () => {
  const t = await boot({ token: "dev" });
  const dir = join(t.home, "secret-plugin");
  mkdirSync(dir);
  const secretRefs = ["LIFECYCLE_TOKEN_REF", "APOLLO_ANTHROPIC_API_KEY"];
  writeFileSync(
    join(dir, "apollo.plugin.json"),
    JSON.stringify({ id: "lifecycle", version: "1.0.0", protocolVersion: 1, server: LIFECYCLE_SERVER, permissions: ["secrets"], secretRefs, contributes: { providers: ["lifecycle"] } }),
  );
  const value = "app-saved-value-0123456789";
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const received = () => t.plugins.get("lifecycle")!.callRpc("secret_digest", {});
  const file = join(t.home, "secrets", "plugin-settings", "lifecycle.json");
  const status = async () => (await t.call("plugins/secrets/status", { pluginId: "lifecycle" })).secrets.find((x: { name: string }) => x.name === "LIFECYCLE_TOKEN_REF");
  process.env.LIFECYCLE_TOKEN_REF = "from-env";
  try {
    for (const [method, params] of [["plugins/secrets/status", { pluginId: "fake" }], ["plugins/secret/set", { pluginId: "fake", name: "X", value }], ["plugins/secret/clear", { pluginId: "fake", name: "X" }]] as const)
      assert.equal(await t.errorCode(method, params), "unauthorized");
    await t.hello("dev");
    await t.call("plugins/install", { path: dir, permissions: ["secrets"], secretRefs });
    assert.equal((await t.call("settings/get")).plugins.find((p: { id: string }) => p.id === "lifecycle").secretRefs.length, 2);
    assert.deepEqual(await status(), { name: "LIFECYCLE_TOKEN_REF", configured: true, source: "env" });
    assert.equal(await received(), sha("from-env"));

    // Refused, writing nothing: undeclared names, the Claude key (its own RPC keeps the subscription-token guard), bad values.
    for (const bad of [
      { pluginId: "lifecycle", name: "OTHER", value },
      { pluginId: "fake", name: "LIFECYCLE_TOKEN_REF", value },
      { pluginId: "lifecycle", name: "APOLLO_ANTHROPIC_API_KEY", value: "sk-ant-oat01-" + "x".repeat(32) },
      { pluginId: "lifecycle", name: "LIFECYCLE_TOKEN_REF", value: "two\nlines" },
      { pluginId: "lifecycle", name: "LIFECYCLE_TOKEN_REF", value: "" },
    ])
      assert.equal(await t.errorCode("plugins/secret/set", bad), "invalid_params");
    assert.equal(existsSync(file), false);

    const set = await t.call("plugins/secret/set", { pluginId: "lifecycle", name: "LIFECYCLE_TOKEN_REF", value });
    assert.equal(set.plugins.find((p: { id: string }) => p.id === "lifecycle").state, "active");
    assert.deepEqual(set.secrets.find((x: { name: string }) => x.name === "LIFECYCLE_TOKEN_REF"), { name: "LIFECYCLE_TOKEN_REF", configured: true, source: "app" });
    assert.equal(await received(), sha(value), "the restarted plugin got the saved value over the environment");
    assert.equal(process.env.LIFECYCLE_TOKEN_REF, "from-env", "never put in the core's environment");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { LIFECYCLE_TOKEN_REF: value });
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    for (const seen of [JSON.stringify(set), t.readConfig(), JSON.stringify(await t.call("settings/get")), JSON.stringify(await t.call("events/replay", { after: 0 }))])
      assert.ok(!seen.includes(value));

    const cleared = await t.call("plugins/secret/clear", { pluginId: "lifecycle", name: "LIFECYCLE_TOKEN_REF" });
    assert.equal(cleared.secrets.find((x: { name: string }) => x.name === "LIFECYCLE_TOKEN_REF").source, "env");
    assert.equal(await received(), sha("from-env"));
    assert.equal(existsSync(file), false);
  } finally {
    delete process.env.LIFECYCLE_TOKEN_REF;
    await t.close();
  }
});

test("settings/update rejects invalid values and secrets without writing", async () => {
  const t = await boot();
  try {
    await t.hello();
    const before = t.readConfig();
    const bad: unknown[] = [
      undefined,
      { defaultMode: "yolo" },
      { defaultAutonomy: "unrestricted" },
      { defaultModel: "no-provider" },
      { defaultModel: "" },
      { toolPolicy: { bash: "always" } },
      { toolPolicy: { "bad name!": "allow" } },
      { toolPolicy: [] },
      { disabledSkills: "demo" },
      { disabledRules: [""] },
      { disabledPlugins: ["Bad_Id"] },
      { memoryEnabled: "yes" },
      { notificationsEnabled: 1 },
      { token: "abc" },
      { pluginSettings: { fake: [] } },
      { pluginSettings: { "Not An Id": {} } },
      { pluginSettings: { fake: { apiKey: "x" } } },
      { pluginSettings: { fake: { nested: { accessToken: "x" } } } },
      { pluginSettings: { fake: { header: "Bearer abc" } } },
      { pluginSettings: { fake: { list: ["sk-live-123"] } } },
    ];
    for (const patch of bad) assert.equal(await t.errorCode("settings/update", { patch }), "invalid_params", JSON.stringify(patch));
    assert.equal(t.readConfig(), before, "rejected patches never touch config.json");
    // NaN cannot cross the JSON wire (it arrives as null), so check the in-process guard directly.
    assert.throws(() => validatePatch({ pluginSettings: { fake: { n: Number.NaN } } }), { code: "invalid_params" });
    assert.deepEqual(validatePatch({ pluginSettings: { fake: { n: null } } }), { pluginSettings: { fake: { n: null } } });
  } finally {
    await t.close();
  }
});

test("model outage does not block settings or thread defaults", async () => {
  const t = await boot();
  try {
    await t.hello();
    assert.deepEqual(await t.call("models/list"), { models: [], default: null });
    await t.call("settings/update", { patch: { defaultModel: "fake/test" } });
    assert.equal((await t.call("models/list")).default, "fake/test");
    const { connections } = await t.call("connections/list");
    assert.equal((await t.call("thread/create", { connectionId: connections[0].id, projectRoot: null })).thread.model, "fake/test");
  } finally {
    await t.close();
  }
});

test("profile import is owner-only, validated, and dryRun writes nothing", async () => {
  const t = await boot();
  const src = mkdtempSync(join(tmpdir(), "apollo-omp-"));
  try {
    writeFileSync(join(src, "AGENTS.md"), "# rules\nBe brief.\n");
    mkdirSync(join(src, "skills", "demo"), { recursive: true });
    writeFileSync(join(src, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nDo the demo.\n");

    // No hello yet: the session is not the owner.
    assert.equal(await t.errorCode("profile/import", { sourceDir: src, dryRun: true }), "unauthorized");
    await t.hello();
    assert.deepEqual(await t.call("profile/status"), { imported: false, source: null, lastImportedAt: null });
    assert.equal(await t.errorCode("profile/import", { sourceDir: "relative/dir" }), "invalid_params");
    assert.equal(await t.errorCode("profile/import", { sourceDir: join(src, "missing") }), "invalid_params");
    assert.equal(await t.errorCode("profile/import", { sourceDir: src, dryRun: "yes" }), "invalid_params");

    const dry = await t.call("profile/import", { sourceDir: src, dryRun: true });
    assert.ok(dry.skills >= 1 && dry.rules >= 1, JSON.stringify(dry));
    assert.equal(existsSync(join(t.home, "import")), false, "dryRun writes nothing");
    assert.equal((await t.call("profile/status")).imported, false);

    await t.call("profile/import", { sourceDir: src });
    const status = await t.call("profile/status");
    assert.equal(status.imported, true);
    assert.ok([src, realpathSync.native(src)].includes(status.source), status.source);
    const { skills } = await t.call("profile/skills");
    assert.equal(skills.find((s: { name: string }) => s.name === "demo")?.enabled, true);
    assert.ok((await t.call("profile/rules")).rules.length >= 1);
    await t.call("settings/update", { patch: { disabledSkills: ["demo"] } });
    assert.equal((await t.call("profile/skills")).skills.find((s: { name: string }) => s.name === "demo")?.enabled, false);
    const catalog = await t.call("profile/tool-catalog");
    assert.deepEqual(
      catalog.tools.map((x: { name: string; pluginId: string }) => `${x.pluginId}:${x.name}`),
      ["fake:bash", "fake:read_file", "core:task", "core:ask_user", "core:todo", "core:memory", "core:list_models", "core:runtime_status", "core:harness_guide", "core:usage_status", "core:update_settings", "core:subagents", "core:wait_subagent", "core:pause_subagent", "core:resume_subagent", "core:inject_subagent", "core:cancel_subagents", "core:chats_list", "core:chat_read", "core:chat_send", "core:workspace", "core:save_to_device", "core:artifact", "core:save_command"],
    );
    assert.ok(Array.isArray(catalog.mcpServers));
    assert.equal(readFileSync(join(src, "AGENTS.md"), "utf8"), "# rules\nBe brief.\n", "source untouched");
  } finally {
    rmSync(src, { recursive: true, force: true });
    await t.close();
  }
});

test("proxied loopback peers are never authenticated by the dev token or no token", async () => {
  // Tailscale Serve connects from 127.0.0.1 but adds identity/forwarding headers.
  const denied = async (errorCode: (method: string, params?: unknown) => Promise<string | undefined>) => {
    for (const [method, params] of [
      ["thread/list", undefined],
      ["thread/create", { connectionId: "c1", projectRoot: null }],
      ["thread/prompt", { threadId: "th1", text: "run bash" }],
      ["settings/get", undefined],
      ["settings/update", { patch: { memoryEnabled: false } }],
      ["image/key/status", undefined],
      ["image/key/set", { key: "sk-" + "x".repeat(32) }],
      ["claude/key/status", undefined],
      ["claude/key/set", { key: "sk-ant-" + "x".repeat(32) }],
      ["profile/import", { sourceDir: tmpdir(), dryRun: true }],
    ] as const)
      assert.equal(await errorCode(method, params), "unauthorized", method);
  };
  const anon = await boot({ headers: { "X-Forwarded-For": "198.51.100.7" } });
  try {
    assert.equal(await anon.errorCode("hello", { protocolVersion: 1 }), "unauthorized");
    await denied(anon.errorCode);
  } finally {
    await anon.close();
  }

  const tailnet = await boot({ token: "dev", headers: { "Tailscale-User-Login": "alex@example.com" } });
  try {
    assert.equal(await tailnet.errorCode("hello", { protocolVersion: 1, token: "wrong" }), "unauthorized");
    assert.equal(await tailnet.errorCode("hello", { protocolVersion: 1, token: "dev" }), "unauthorized", "dev token is loopback-only");
    await denied(tailnet.errorCode);
  } finally {
    await tailnet.close();
  }

  const direct = await boot({ token: "dev" });
  try {
    assert.equal(await direct.errorCode("settings/get"), "unauthorized", "hello first");
    assert.equal(await direct.errorCode("hello", { protocolVersion: 1 }), "unauthorized", "configured token is required on loopback too");
    await direct.hello("dev");
    assert.equal((await direct.call("settings/get")).settings.defaultMode, "normal");
  } finally {
    await direct.close();
  }
});

test("remoteToken_v1 lets the core token sign in a proxied peer; never tokenless, never a wrong token, never set over RPC", async () => {
  const TOKEN = "core-token-" + "x".repeat(32);
  const proxied = { "X-Forwarded-For": "198.51.100.9", "Tailscale-User-Login": "alex@example.com" };
  const on = await boot({ token: TOKEN, remoteToken: true, headers: proxied });
  try {
    assert.equal(on.config.remoteToken, true);
    assert.equal(await on.errorCode("hello", { protocolVersion: 1 }), "unauthorized", "no token");
    assert.equal(await on.errorCode("hello", { protocolVersion: 1, token: "wrong" }), "unauthorized", "wrong token");
    assert.equal(await on.errorCode("hello", { protocolVersion: 1, token: TOKEN.slice(0, -1) + "y" }), "unauthorized", "same length, one character off");
    await on.hello(TOKEN);
    assert.equal((await on.call("settings/get")).settings.defaultMode, "normal");
  } finally {
    await on.close();
  }

  // No token configured: a proxied peer still gets nothing, whatever remoteToken_v1 says.
  const tokenless = await boot({ remoteToken: true, headers: proxied });
  try {
    assert.equal(await tokenless.errorCode("hello", { protocolVersion: 1 }), "unauthorized");
    assert.equal(await tokenless.errorCode("hello", { protocolVersion: 1, token: "anything" }), "unauthorized");
  } finally {
    await tokenless.close();
  }

  // Off unless config.json says so, and no client or agent can switch it on.
  const direct = await boot({ token: TOKEN });
  try {
    assert.equal(direct.config.remoteToken, false);
    await direct.hello(TOKEN);
    assert.equal(await direct.errorCode("settings/update", { patch: { remoteToken_v1: true } }), "invalid_params");
    assert.equal(JSON.parse(direct.readConfig()).remoteToken_v1, undefined);
  } finally {
    await direct.close();
  }
});

test("owner-only image API key bind preserves other secrets, replaces old key and never echoes it", async () => {
  const t = await boot({ token: "dev" });
  const path = join(t.home, ".env");
  const key = "sk-" + "a".repeat(32);
  try {
    assert.equal(await t.errorCode("image/key/set", { key }), "unauthorized");
    await t.hello("dev");
    chmodSync(path, 0o600);
    assert.deepEqual(await t.call("image/key/status"), { configured: false });
    await t.call("settings/update", { patch: { disabledPlugins: ["image-generate"], pluginSettings: { "image-generate": { baseUrl: "http://127.0.0.1:4100/v1", size: "512x512" } } } });
    for (const bad of ["", "short", "line\n" + key, "x".repeat(1025), "x".repeat(20) + "#comment"]) {
      assert.equal(await t.errorCode("image/key/set", { key: bad }), "invalid_params");
      assert.equal(readFileSync(path, "utf8"), ENV_TEXT);
    }
    const result = await t.call("image/key/set", { key });
    assert.equal(result.configured, true);
    assert.equal(process.env.APOLLO_IMAGE_API_KEY, key, "plugins started from now on receive the key without a core restart");
    assert.deepEqual(result.settings.pluginSettings["image-generate"], { provider: "apiKey", model: "gpt-image-2.5-flare", size: "512x512" });
    assert.ok(!result.settings.disabledPlugins.includes("image-generate"));
    assert.deepEqual(await t.call("image/key/status"), { configured: true });
    assert.equal(readFileSync(path, "utf8"), `${ENV_TEXT}APOLLO_IMAGE_API_KEY=${key}\n`);
    assert.ok(!JSON.stringify(await t.call("settings/get")).includes(key));
    assert.ok(!JSON.stringify(await t.call("events/replay", { after: 0 })).includes(key));
    const next = "sk-" + "b".repeat(32);
    await t.call("image/key/set", { key: next });
    assert.equal(readFileSync(path, "utf8"), `${ENV_TEXT}APOLLO_IMAGE_API_KEY=${next}\n`);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    delete process.env.APOLLO_IMAGE_API_KEY;
    await t.close();
  }
});

test("Claude API key stays private and never switches the selected billing path", async () => {
  const t = await boot({ token: "dev" });
  const path = join(t.home, ".env");
  const key = "sk-ant-" + "c".repeat(32);
  try {
    assert.equal(await t.errorCode("claude/key/set", { key }), "unauthorized");
    await t.hello("dev");
    chmodSync(path, 0o600);
    await t.call("settings/update", { patch: { defaultModel: "claude/opus", disabledPlugins: ["model-anthropic"] } });
    const before = readFileSync(path, "utf8");
    for (const bad of ["", "short", "line\n" + key, key + "#comment", "sk-ant-oat01-" + "x".repeat(32), "sk-ant-ort01-" + "x".repeat(32)]) {
      assert.equal(await t.errorCode("claude/key/set", { key: bad }), "invalid_params");
      assert.equal(readFileSync(path, "utf8"), before);
    }
    const result = await t.call("claude/key/set", { key });
    assert.equal(result.settings.defaultModel, "claude/opus");
    assert.ok(!result.settings.disabledPlugins.includes("model-anthropic"));
    assert.equal(readFileSync(path, "utf8"), `${before}APOLLO_ANTHROPIC_API_KEY=${key}\n`);
    assert.deepEqual(await t.call("claude/key/status"), { configured: true });
    assert.ok(!JSON.stringify(result).includes(key));
    assert.ok(!JSON.stringify(await t.call("settings/get")).includes(key));
    assert.ok(!JSON.stringify(await t.call("events/replay", { after: 0 })).includes(key));
    const replacement = "sk-ant-" + "d".repeat(32);
    await t.call("claude/key/set", { key: replacement });
    assert.equal(readFileSync(path, "utf8"), `${before}APOLLO_ANTHROPIC_API_KEY=${replacement}\n`);
    const env = { APOLLO_ANTHROPIC_API_KEY: "old-launch-key", APOLLO_LITELLM_KEY: "keep-launch-key" };
    loadEnvFile(t.home, env);
    assert.equal(env.APOLLO_ANTHROPIC_API_KEY, replacement);
    assert.equal(env.APOLLO_LITELLM_KEY, "keep-launch-key");
  } finally {
    delete process.env.APOLLO_ANTHROPIC_API_KEY;
    await t.close();
  }
});

test("an unavailable subscription never implicitly selects the separate Claude API allowance", async () => {
  const t = await boot();
  const fake = t.plugins.get("fake")!;
  t.plugins.add({ ...fake, manifest: { ...fake.manifest, id: "api", contributes: { providers: ["anthropic"] } }, provider: {
    listModels: async () => [{ id: "anthropic/claude-opus-5-5", provider: "anthropic", contextWindow: 1_000_000 }],
    stream: async function* () { throw new Error("No inference expected during model selection"); },
  } });
  try {
    await t.hello();
    assert.equal((await t.call("models/list")).default, null);
    const { connections } = await t.call("connections/list");
    const implicit = await t.call("thread/create", { connectionId: connections[0].id, projectRoot: null });
    assert.equal(implicit.thread.model, "");
    const explicit = await t.call("thread/create", { connectionId: connections[0].id, projectRoot: null, model: "anthropic/claude-opus-5-5" });
    assert.equal(explicit.thread.model, "anthropic/claude-opus-5-5");
    await t.call("settings/update", { patch: { defaultModel: "anthropic/claude-opus-5-5" } });
    assert.equal((await t.call("models/list")).default, "anthropic/claude-opus-5-5");
  } finally { await t.close(); }
});

test("usage analytics is owner-only and totals completed recorded requests without estimating missing prices", async () => {
  const t = await boot();
  try {
    assert.equal(await t.errorCode("usage/analytics", { range: "7d" }), "unauthorized");
    await t.hello();
    assert.equal(await t.errorCode("usage/analytics", { range: "yesterday" }), "invalid_params");
    const now = new Date().toISOString();
    const thread = { id: "th-usage", title: "Usage", projectRoot: null, projectLabel: null, connectionId: "local", model: "claude/opus", mode: "normal", autonomy: "low", status: "idle", createdAt: now, updatedAt: now, usage: null } as const;
    t.store.appendEvent({ type: "thread/created", thread });
    const base = { threadId: thread.id, turnId: "turn-usage", createdAt: now };
    t.store.appendEvent({ type: "item/completed", item: { ...base, id: "running", kind: "model_request", model: "claude/opus", thinking: "high", startedAt: now, firstTokenAt: null, endedAt: null, inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, toolCalls: 0, error: null } });
    t.store.appendEvent({ type: "item/completed", item: { ...base, id: "priced", kind: "model_request", model: "claude/opus", thinking: "high", startedAt: now, firstTokenAt: now, endedAt: now, inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, costUsd: 0.25, toolCalls: 1, error: null } });
    t.store.appendEvent({ type: "item/completed", item: { ...base, id: "unpriced", kind: "model_request", model: "codex/gpt", thinking: null, startedAt: now, firstTokenAt: now, endedAt: now, inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCalls: 0, error: null } });
    const report = await t.call("usage/analytics", { range: "all" });
    assert.equal(report.requests, 2, "a request still running has no final usage");
    assert.equal(report.requestsWithUsage, 1);
    assert.equal(report.requestsWithoutUsage, 1);
    assert.equal(report.inputTokens, 100);
    assert.equal(report.outputTokens, 20);
    assert.equal(report.cacheReadTokens, 40);
    assert.equal(report.costUsd, 0.25);
    assert.equal(report.requestsWithoutCost, 1);
    assert.equal(report.models.find((m: { model: string }) => m.model === "codex/gpt").costUsd, null);
    assert.equal(JSON.stringify(report).includes("sk-"), false);
  } finally {
    await t.close();
  }
});

test("the advisor role reviews when /advisor names no model, and is never offered to subagents", async () => {
  const { advisorModel } = await import("../advisor.js");
  const { taskTool } = await import("../agent.js");
  const t = { model: "claude/opus", advisor: { on: true } };
  assert.deepEqual(advisorModel(t, null), { model: "claude/opus" }, "unassigned: the chat's own model");
  assert.deepEqual(advisorModel(t, { model: "codex/gpt-sol", thinking: "high" }), { model: "codex/gpt-sol", effort: "high" });
  assert.deepEqual(advisorModel(t, { model: "codex/gpt-sol", thinking: "auto" }), { model: "codex/gpt-sol" });
  assert.deepEqual(advisorModel({ ...t, advisor: { on: true, model: "grok/fast" } }, { model: "codex/gpt-sol", thinking: "high" }), { model: "grok/fast" }, "a named model wins");
  const tool = taskTool([
    { name: "builder", description: "Builds.", model: "claude/opus", thinking: "auto" },
    { name: "advisor", description: "Reviews.", model: "codex/gpt-sol", thinking: "auto" },
  ]);
  assert.match(tool.description, /builder/);
  assert.doesNotMatch(tool.description, /advisor/);
});
