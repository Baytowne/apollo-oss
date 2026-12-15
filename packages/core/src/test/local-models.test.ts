// Models on the owner's own machine: a small prompt and tool set, side jobs on a cheap cloud model so the local prompt
// cache survives, a visible phase while nothing streams, and one task at a time on a role that loads on use.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest, ToolDefinition } from "@apollo/plugin-sdk";
import type { ModelRole, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const LOCAL = "ollama/flint:12g";
const CLOUD = "cloud/small";
const done = (input = 900): ProviderEvent => ({ type: "done", finishReason: "stop", usage: { inputTokens: input, outputTokens: 5, cacheReadTokens: 0 } });
const runner = {
  exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => "/home/u",
};
const tool = (name: string): ToolDefinition => ({ name, description: `${name} tool`, tier: "read", inputSchema: { type: "object", properties: {} } });
const TOOLS = ["read_file", "edit_file", "grep", "bash", "browser_open", "lsp", "image_generate", "mcp_call"].map(tool);

function handle(id: string, provider: Provider, rpc: (name: string, params: unknown) => unknown = () => null, tools: ToolDefinition[] = [], output = "ok"): PluginHandle {
  return {
    manifest: { id, version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: [id], tools } },
    state: "active", error: null, provider, runnerProvider: null, memory: null,
    callTool: async () => ({ output }), callRpc: async (name: string, params: unknown) => rpc(name, params), stop: async () => {},
  };
}

function world(opts: { local?: (req: ProviderRequest) => AsyncIterable<ProviderEvent>; cloud?: boolean; roles?: ModelRole[]; window?: number; localOnly?: boolean; toolOutput?: string } = {}) {
  const store = new Store(":memory:");
  const local: ProviderRequest[] = [];
  const cloud: ProviderRequest[] = [];
  const rpcs: [string, unknown][] = [];
  const plugins = new PluginRegistry();
  plugins.add(handle("ollama", {
    listModels: async () => [{ id: LOCAL, provider: "ollama", contextWindow: opts.window ?? 262_144 }],
    async *stream(req) {
      local.push(req);
      if (opts.local) yield* opts.local(req);
      else { yield { type: "text", text: "Local reply that is long enough to name the chat, well over a hundred and sixty characters so the title path starts while the first reply is still streaming to the owner here." }; yield done(); }
    },
  }, (name, params) => { rpcs.push([name, params]); return { ok: true }; }, TOOLS, opts.toolOutput));
  if (opts.cloud !== false) plugins.add(handle("cloud", {
    listModels: async () => [{ id: CLOUD, provider: "cloud", contextWindow: 200_000 }],
    async *stream(req) { cloud.push(req); yield { type: "text", text: "<title>Greeting</title>" }; yield done(40); },
  }));
  const roles: ModelRole[] = opts.roles ?? (opts.cloud === false ? [] : [{ name: "fast_scout", description: "scans", model: CLOUD, thinking: "auto" }]);
  const agent = new Agent({ store, plugins, runnerFor: () => runner, modelRoles: () => roles, compactionSettings: () => ({ threshold: 0.5 }), localOnly: () => opts.localOnly === true });
  const at = new Date().toISOString();
  const thread: Thread = { id: "t", title: "t", titleStatus: "pending", projectRoot: null, projectLabel: null, connectionId: "c", model: LOCAL, mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  return { store, agent, local, cloud, rpcs };
}

test("a local model gets a small prompt and tool set, with the tools for real work kept", async () => {
  const w = world();
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  const req = w.local[0]!;
  const system = String(req.messages[0]!.content);
  assert.ok(system.length < 1_500, `system prompt is ${system.length} chars`);
  assert.ok(!system.includes("apollo_harness"));
  const names = req.tools.map((t) => t.name);
  for (const keep of ["read_file", "edit_file", "grep", "bash", "todo"]) assert.ok(names.includes(keep), keep);
  for (const drop of ["browser_open", "lsp", "image_generate", "mcp_call", "task", "chat_send", "subagents"]) assert.ok(!names.includes(drop), drop);
  await w.agent.shutdown();
});

test("the title of a local chat comes from the cloud helper, never the local model; with no helper there is no side request", async () => {
  const w = world();
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.local.length, 1, "only the chat's own request reached the local model");
  assert.equal(w.cloud[0]?.model, CLOUD);
  assert.equal(w.store.getThread("t")?.title, "Greeting");
  await w.agent.shutdown();

  const alone = world({ cloud: false });
  alone.agent.prompt("t", "hello");
  await alone.agent.whenIdle("t");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(alone.local.length, 1, "no title request on the local model");
  await alone.agent.shutdown();
});

test("a provider's status shows as the turn's phase until output starts, and the request carries an estimate until then", async () => {
  const seen: (string | null | undefined)[] = [];
  let w!: ReturnType<typeof world>;
  w = world({
    local: async function* () {
      yield { type: "status", text: "Reading prompt (~4K tokens)" };
      await new Promise((r) => setImmediate(r));
      seen.push(w.store.getThread("t")?.phase_v1);
      const open = w.store.items("t").find((i) => i.kind === "model_request");
      seen.push(open?.kind === "model_request" && (open.estimatedInputTokens ?? 0) > 0 ? "estimated" : "no estimate");
      yield { type: "text", text: "Hi" };
      await new Promise((r) => setImmediate(r));
      seen.push(w.store.getThread("t")?.phase_v1 ?? null);
      yield done();
    },
  });
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  assert.deepEqual(seen, ["Reading prompt (~4K tokens)", "estimated", null]);
  assert.equal(w.store.getThread("t")?.phase_v1 ?? null, null);
  await w.agent.shutdown();
});

test("a local load refused for memory ends the turn with its reason; no model takes over, Fully local or not", async () => {
  const reason = "Not loading flint:12g: it needs about 18 GB and this Mac has about 12 GB free.";
  for (const localOnly of [true, false]) {
    const w = world({ localOnly, local: async function* () { yield { type: "error", message: reason, retryable: false }; } });
    w.store.updateThread("t", { fallbackChain_v1: [{ model: CLOUD }] });
    w.agent.prompt("t", "hello");
    await w.agent.whenIdle("t");
    const turn = w.store.latestTurn("t");
    assert.equal(turn?.status, "error");
    assert.match(turn?.error ?? "", /^Not loading flint:12g/);
    assert.equal(w.local.length, 1, "the refusal is not resent");
    assert.equal(w.cloud.filter((r) => r.messages.some((m) => m.role === "user" && String(m.content).includes("hello"))).length, 0, "the chat never went to the cloud model");
    await w.agent.shutdown();
  }
});

test("a provider's warning stays in the chat as a warning, and the request goes on", async () => {
  const w = world({
    local: async function* () {
      yield { type: "warning", text: "flint needs about 18 GB and this Mac has about 12 GB free" };
      yield { type: "text", text: "Hi" };
      yield done();
    },
  });
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  const notices = w.store.items("t").flatMap((i) => (i.kind === "notice" ? [i] : []));
  assert.deepEqual(notices.map((n) => [n.level, n.text]), [["warning", "flint needs about 18 GB and this Mac has about 12 GB free"]]);
  assert.ok(w.store.items("t").some((i) => i.kind === "assistant_message" && i.text === "Hi"));
  await w.agent.shutdown();
});

test("a role on a local model runs one task at a time, unloads when it ends, and callers are told its limits", async () => {
  const role: ModelRole = { name: "abliterated", description: "Local model.", model: LOCAL, thinking: "auto" };
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const outputs = new Map<string, string>();
  const provider: ProviderRequest[] = [];
  let parentCalls = 0;
  const w = world({
    roles: [role, { name: "fast_scout", description: "scans", model: CLOUD, thinking: "auto" }],
    local: async function* () { await held; yield { type: "text", text: "Child done." }; yield done(); },
  });
  const plugins = (w.agent as unknown as { deps: { plugins: PluginRegistry } }).deps.plugins;
  plugins.add(handle("parent", {
    listModels: async () => [{ id: "parent/big", provider: "parent", contextWindow: 200_000 }],
    async *stream(req) {
      provider.push(req);
      parentCalls++;
      if (parentCalls === 1) {
        yield { type: "tool_call", id: "a", name: "task", arguments: JSON.stringify({ task: "first", role: "abliterated", detached: true }) };
        yield { type: "tool_call", id: "b", name: "task", arguments: JSON.stringify({ task: "second", role: "abliterated", detached: true }) };
        yield { type: "done", finishReason: "tool_calls", usage: null };
        return;
      }
      for (const m of req.messages) if (m.role === "tool") outputs.set(m.toolCallId ?? "", String(m.content));
      release();
      yield { type: "text", text: "Done." };
      yield done();
    },
  }));
  w.store.updateThread("t", { model: "parent/big" });
  w.agent.prompt("t", "delegate twice");
  await w.agent.whenIdle("t");
  await new Promise((r) => setTimeout(r, 100));
  const description = provider[0]!.tools.find((t) => t.name === "task")!.description;
  assert.match(description, /loads on use and runs one task at a time/);
  assert.match(outputs.get("a") ?? "", /Detached agent thread/);
  assert.match(outputs.get("b") ?? "", /runs one task at a time/);
  assert.deepEqual(w.rpcs, [["local/unload", { model: LOCAL }]], "the model leaves memory when the task ends");
  await w.agent.shutdown();
});

test("Fully local: a cloud helper exists, but titles, stop checks and summaries never reach it, and the chat keeps working", async () => {
  const w = world({ localOnly: true });
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.local.length, 1);
  assert.equal(w.cloud.length, 0, "nothing went to the cloud model");
  assert.equal(w.store.getThread("t")?.titleStatus, "attempted", "the chat keeps its first-message label");
  for (const n of [1, 2, 3, 4]) { w.agent.prompt("t", `turn ${n} ${"x".repeat(4_000)}`); await w.agent.whenIdle("t"); }
  const before = w.local.filter((r) => r.tools.length === 0).length;
  await w.agent.compact("t");
  assert.ok(w.local.filter((r) => r.tools.length === 0).length > before, "the summary ran on the chat's own model");
  assert.ok(w.store.getThread("t")?.summary, "and the chat was really compacted");
  assert.equal(w.cloud.length, 0);
  await w.agent.shutdown();
});

test("Fully local saves no memory and sends no phone alert; off, both work as before", async () => {
  for (const localOnly of [true, false]) {
    const w = world({ localOnly });
    const inner = w.agent as unknown as { memory: { retainExchange: (...a: unknown[]) => Promise<boolean> }; alertFor: (model: string, alert: string | undefined) => string | undefined };
    let saved = 0;
    inner.memory.retainExchange = async () => { saved++; return true; };
    w.agent.prompt("t", "hello");
    await w.agent.whenIdle("t");
    assert.equal(saved, localOnly ? 0 : 1);
    assert.equal(inner.alertFor(LOCAL, "phone"), localOnly ? "desktop" : "phone");
    assert.equal(inner.alertFor(LOCAL, "both"), localOnly ? "desktop" : "both");
    assert.equal(inner.alertFor(LOCAL, undefined), undefined, "no alert stays no alert");
    assert.equal(inner.alertFor(CLOUD, "phone"), "phone", "a cloud chat is untouched");
    await w.agent.shutdown();
  }
});

test("Fully local drops cloud fallbacks and refuses other connections; off, it does neither", async () => {
  let n = 0;
  const failing = async function* (): AsyncIterable<ProviderEvent> {
    n++;
    yield { type: "error", message: "ollama is down", retryable: true, code: "usage_limit" };
  };
  const w = world({ localOnly: true, local: failing });
  w.store.updateThread("t", { fallbackChain_v1: [{ model: CLOUD, thinking: "auto" }] });
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  assert.ok(n >= 1);
  assert.equal(w.cloud.length, 0, "the chain's cloud model was not used");
  await w.agent.shutdown();

  const open = world({ local: failing });
  open.store.updateThread("t", { fallbackChain_v1: [{ model: CLOUD, thinking: "auto" }] });
  open.agent.prompt("t", "hello");
  await open.agent.whenIdle("t");
  assert.ok(open.cloud.some((r) => r.model === CLOUD), "with the button off the owner's chain still runs");
  await open.agent.shutdown();
});

test("Fully local: an agent cannot start on a cloud model, by name or by role, and list_models shows only local ones", async () => {
  let n = 0;
  const local = async function* (): AsyncIterable<ProviderEvent> {
    if (n++ === 0) {
      yield { type: "tool_call", id: "named", name: "task", arguments: JSON.stringify({ task: "x", model: CLOUD }) };
      yield { type: "tool_call", id: "by-role", name: "task", arguments: JSON.stringify({ task: "x", role: "fast_scout" }) };
      yield { type: "tool_call", id: "list", name: "list_models", arguments: "{}" };
      yield { type: "done", finishReason: "tool_calls", usage: { inputTokens: 40, outputTokens: 5, cacheReadTokens: 0 } };
      return;
    }
    yield { type: "text", text: "Done." };
    yield done(40);
  };
  const w = world({ localOnly: true, local });
  w.agent.prompt("t", "delegate");
  await w.agent.whenIdle("t");
  const output = (id: string) => w.store.items("t").flatMap((i) => (i.kind === "tool_call" && i.toolCallId === id ? [i.output ?? ""] : []))[0] ?? "";
  assert.match(output("named"), /Fully local, so it cannot start an agent/);
  assert.match(output("by-role"), /Fully local, so it cannot start an agent/);
  assert.deepEqual((JSON.parse(output("list")) as { models: { id: string }[] }).models.map((m) => m.id), [LOCAL]);
  assert.equal(w.store.listThreads().filter((t) => t.parentThreadId === "t").length, 0);
  assert.equal(w.cloud.length, 0);
  await w.agent.shutdown();
});

test("a display-only tool picture is stored for the owner and never reaches the model", async () => {
  let round = 0;
  const seen: ProviderRequest[] = [];
  const w = world({ local: async function* (req) {
    seen.push(req);
    if (round++ === 0) {
      yield { type: "tool_call", id: "shot", name: "post_tool", arguments: "{}" };
      yield { type: "done", finishReason: "tool_calls", usage: { inputTokens: 40, outputTokens: 5, cacheReadTokens: 0 } };
      return;
    }
    yield { type: "text", text: "Done." };
    yield done(40);
  } });
  w.store.appendEvent({ type: "item/completed", item: { id: "older", threadId: "t", turnId: "x", createdAt: new Date().toISOString(), kind: "tool_call", toolCallId: "older", name: "redzone_post", title: "post", tier: "read", status: "completed", input: {}, content: [], locations: [], attachments: [{ id: "blob", name: "a.png", mimeType: "image/png", size: 4 }], attachmentsDisplayOnly_v1: true, output: "Posted", error: null, startedAt: null, endedAt: null } });
  w.agent.prompt("t", "go");
  await w.agent.whenIdle("t");
  for (const req of seen) assert.equal(req.messages.some((m) => (m.images?.length ?? 0) > 0 || String(m.content).startsWith("Images returned by tool")), false);
  assert.ok(seen.some((req) => req.messages.some((m) => m.role === "tool" && m.content === "Posted")), "the model still gets the text");
  await w.agent.shutdown();
});

test("an Ollama cloud tag is not a local model", async () => {
  const { isLocalModel } = await import("../local-models.js");
  assert.equal(isLocalModel("ollama/flint-abliterated:12g"), true);
  assert.equal(isLocalModel("ollama/kimi-k3:cloud"), false);
  assert.equal(isLocalModel("ollama/glm-5-cloud"), false);
});

test("the lean prompt names the machine and shell its tools reach, so a model does not guess", async () => {
  const { leanMachine } = await import("../local-models.js");
  assert.match(leanMachine("Windows PC", "powershell"), /"Windows PC": Windows\. bash commands run in PowerShell/);
  assert.match(leanMachine("Old box", "cmd"), /cmd\.exe/);
  assert.match(leanMachine("This computer", "sh"), /POSIX shell/);
  assert.match(leanMachine(null, null), /this chat's connection: bash commands run in a POSIX shell/);
  const w = world();
  const deps = (w.agent as unknown as { deps: { connectionIdentity?: (t: Thread) => unknown } }).deps;
  deps.connectionIdentity = () => ({ id: "c", kind: "ssh", revision: "r", shell: "powershell" });
  w.store.putConnection({ id: "c", kind: "ssh", name: "Windows PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null });
  w.agent.prompt("t", "hello");
  await w.agent.whenIdle("t");
  assert.match(String(w.local[0]!.messages[0]!.content), /Your tools run on "Windows PC": Windows\. bash commands run in PowerShell/);
  await w.agent.shutdown();
});

test("a local chat's older tool output is not trimmed: the prompt prefix stays the same, so its cache survives", async () => {
  let n = 0;
  const w = world({
    toolOutput: "line of tool output\n".repeat(20_000),
    local: async function* () {
      if (++n <= 4) { yield { type: "tool_call", id: `c${n}`, name: "read_file", arguments: "{}" }; yield { type: "done", finishReason: "tool_calls", usage: null }; return; }
      yield { type: "text", text: "Done." };
      yield done();
    },
  });
  w.agent.prompt("t", "read four times");
  await w.agent.whenIdle("t");
  assert.equal(w.local.length, 5);
  assert.ok(!JSON.stringify(w.local.at(-1)!.messages).includes("Old tool output removed"));
  await w.agent.shutdown();
});

test("multi-slot local router models get compact web/swarm tools, run concurrent subagents, and stay warm", async () => {
  const { isLocalRouterModel, isMultiSlotLocalModel, leanTools } = await import("../local-models.js");
  const FAST = "ollama/@mini/Local-Fast";
  const DEEP = "ollama/@mini/Local-Deep";
  assert.equal(isLocalRouterModel(FAST), true);
  assert.equal(isMultiSlotLocalModel(FAST), true);
  assert.equal(isLocalRouterModel(DEEP), true);
  assert.equal(isMultiSlotLocalModel(DEEP), false);
  assert.equal(isLocalRouterModel(LOCAL), false);

  const sampleTools = ["read_file", "web_search", "browser_open", "task", "subagents", "chat_send", "redzone_post", "lsp", "image_generate"].map((name) => ({
    name,
    description: `${name} ${"detail ".repeat(80)}`,
    tier: "read" as const,
    inputSchema: { type: "object", properties: {} },
  }));
  const pooled = leanTools(sampleTools, FAST);
  const pooledNames = pooled.map((t) => t.name);
  for (const keep of ["read_file", "web_search", "browser_open", "task", "subagents", "chat_send", "redzone_post"]) {
    assert.ok(pooledNames.includes(keep), keep);
  }
  for (const drop of ["lsp", "image_generate"]) assert.ok(!pooledNames.includes(drop), drop);
  assert.ok(pooled.find((t) => t.name === "task")!.description.length <= 320);

  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const outputs = new Map<string, string>();
  let parentCalls = 0;
  const role: ModelRole = { name: "fast_scout", description: "Local scout.", model: FAST, thinking: "auto" };
  const store = new Store(":memory:");
  const rpcs: [string, unknown][] = [];
  const plugins = new PluginRegistry();
  plugins.add(handle("ollama", {
    listModels: async () => [{ id: FAST, provider: "ollama", contextWindow: 24_576 }],
    async *stream() { await held; yield { type: "text", text: "Worker done." }; yield done(); },
  }, (name, params) => { rpcs.push([name, params]); return { ok: true }; }, TOOLS));
  plugins.add(handle("parent", {
    listModels: async () => [{ id: "parent/big", provider: "parent", contextWindow: 200_000 }],
    async *stream(req) {
      parentCalls++;
      if (parentCalls === 1) {
        yield { type: "tool_call", id: "a", name: "task", arguments: JSON.stringify({ task: "lane 1", role: "fast_scout", detached: true }) };
        yield { type: "tool_call", id: "b", name: "task", arguments: JSON.stringify({ task: "lane 2", role: "fast_scout", detached: true }) };
        yield { type: "done", finishReason: "tool_calls", usage: null };
        return;
      }
      for (const m of req.messages) if (m.role === "tool") outputs.set(m.toolCallId ?? "", String(m.content));
      release();
      yield { type: "text", text: "Dispatched both." };
      yield done();
    },
  }));
  const agent = new Agent({ store, plugins, runnerFor: () => runner, modelRoles: () => [role] });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: null, projectLabel: null, connectionId: "c", model: "parent/big", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  agent.prompt("t", "swarm two local workers");
  await agent.whenIdle("t");
  await new Promise((r) => setTimeout(r, 100));
  assert.match(outputs.get("a") ?? "", /Detached agent thread/);
  assert.match(outputs.get("b") ?? "", /Detached agent thread/);
  assert.deepEqual(rpcs, [], "warm multi-slot local models are not unloaded between subagents");
  await agent.shutdown();
});
