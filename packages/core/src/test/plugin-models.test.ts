// ctx.models (plugin-models.ts): tool-less text completions for plugins with the `models` permission, over the real
// plugin IPC path; and text-only providers (contributes.textOnly), which the agent offers no tools.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ModelInfo } from "@apollo/protocol";
import type { ModelCompleteEvent, PluginHandle, PluginManifest, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import { Agent } from "../agent.js";
import { harnessContext } from "../harness-context.js";
import { RELAYABLE_PROVIDER_PLUGINS } from "../plugin-models.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "models-plugin.js");
const tmp = mkdtempSync(join(tmpdir(), "apollo-models-"));
const registries: PluginRegistry[] = [];
after(async () => {
  await Promise.all(registries.map((r) => r.stopAll()));
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function manifest(id: string, permissions: string[]): string {
  const file = join(tmp, `${id}-${n++}.json`);
  writeFileSync(file, JSON.stringify({ id, version: "0.1.0", protocolVersion: 1, server: fixture, permissions, contributes: {} }));
  return file;
}

type Seen = { requests: ProviderRequest[]; aborted: number };

/** A provider plugin handle serving `providerId` with these models; `stream` is the script. */
function providerHandle(id: string, providerId: string, models: ModelInfo[], seen: Seen, extra: Partial<PluginManifest["contributes"]> = {}): PluginHandle {
  return {
    manifest: { id, version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: [providerId], ...extra } },
    state: "active",
    error: null,
    runnerProvider: null,
    memory: null,
    provider: {
      listModels: async () => models,
      async *stream(req): AsyncGenerator<ProviderEvent> {
        seen.requests.push({ ...req, signal: undefined });
        const last = req.messages.at(-1)?.content ?? "";
        if (last === "slow") {
          yield { type: "text", text: "a" };
          await new Promise<void>((resolve) => (req.signal?.aborted ? resolve() : req.signal?.addEventListener("abort", () => resolve(), { once: true })));
          seen.aborted++;
          return;
        }
        if (last === "fail") {
          yield { type: "error", message: "Claude rejected the sign-in for owner@example.test at /Users/someone/.claude", retryable: false };
          return;
        }
        yield { type: "reasoning", text: "thinking about it" };
        yield { type: "text", text: "Hel" };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0 } };
        yield { type: "text", text: "lo" };
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 0 } };
      },
    },
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
}

async function setup() {
  const seen: Seen = { requests: [], aborted: 0 };
  const other: Seen = { requests: [], aborted: 0 };
  const registry = new PluginRegistry();
  registries.push(registry);
  registry.add(providerHandle("codex-agent", "codex", [{ id: "codex/gpt-6.1-sol", provider: "codex", contextWindow: null, displayName: "GPT-6.1 Sol" }], seen));
  registry.add(providerHandle("model-openrouter", "openrouter", [{ id: "openrouter/acme/chat-1", provider: "openrouter", contextWindow: null }, { id: "openrouter/perplexity/sonar", provider: "openrouter", contextWindow: null }], seen));
  registry.add(providerHandle("model-ollama", "ollama", [{ id: "ollama/llama3", provider: "ollama", contextWindow: null }], seen));
  // Cursor's CLI keeps its own tools; a provider nobody checked; a text-only (relayed) provider: never offered.
  registry.add(providerHandle("cursor-agent", "cursor", [{ id: "cursor/auto", provider: "cursor", contextWindow: null }], other));
  registry.add(providerHandle("someone-provider", "acme", [{ id: "acme/m", provider: "acme", contextWindow: null }], other));
  registry.add(providerHandle("shared-models", "shared", [{ id: "shared/x", provider: "shared", contextWindow: null }], other, { textOnly: true }));
  await registry.start([manifest("relay", ["network", "models"]), manifest("plain", ["network"]), manifest("installed", ["network", "models"])], {
    settings: () => ({}),
    disabled: [],
    env: process.env,
    // `installed` came in through the app's installer: its grant even lists `models`.
    granted: (id) => (id === "installed" ? { permissions: ["network", "models"], secretRefs: [] } : undefined),
  });
  const plugin = (id: string) => registry.get(id) ?? assert.fail(`plugin ${id} not active: ${JSON.stringify(registry.summaries())}`);
  return { registry, plugin, seen, other };
}

const ASK = { model: "codex/gpt-6.1-sol", messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Say hello" }] };

test("ctx.models is refused without the models permission, to an app-installed plugin, and during activate", async () => {
  const { plugin, seen } = await setup();
  await assert.rejects(plugin("plain").callRpc("list", null), /plugin plain needs the "models" permission/);
  await assert.rejects(plugin("plain").callRpc("complete", ASK), /plugin plain needs the "models" permission/);
  await assert.rejects(plugin("installed").callRpc("list", null), /plugin installed was installed in the app/);
  await assert.rejects(plugin("installed").callRpc("complete", ASK), /plugin installed was installed in the app/);
  assert.match(String(await plugin("relay").callRpc("activate_error", null)), /not available during activate/);
  assert.equal(seen.requests.length, 0, "nothing reached a provider");
});

test("list: only providers checked to run tool-less (no web-searching model), with subscription, api-key or local kinds", async () => {
  const { plugin } = await setup();
  const models = (await plugin("relay").callRpc("list", null)) as { id: string; name: string; provider: string; kind: string }[];
  assert.deepEqual(models.map((m) => [m.id, m.provider, m.kind]).sort(), [
    ["codex/gpt-6.1-sol", "codex", "subscription"],
    ["ollama/llama3", "ollama", "local"],
    ["openrouter/acme/chat-1", "openrouter", "api-key"],
  ]);
  assert.equal(models.find((m) => m.id === "codex/gpt-6.1-sol")!.name, "GPT-6.1 Sol");
  assert.ok(models.every((m) => m.name.length > 0));
  assert.ok(!RELAYABLE_PROVIDER_PLUGINS.has("cursor-agent"), "Cursor is never relayable");
  assert.ok(!RELAYABLE_PROVIDER_PLUGINS.has("model-antigravity"), "Antigravity's terms forbid sharing its entitlements");
});

test("complete: the provider gets the messages alone, an empty tools list, contained, no thread, memory or harness text", async () => {
  const { plugin, seen } = await setup();
  const events = (await plugin("relay").callRpc("complete", { ...ASK, maxTokens: 50, temperature: 0.5 })) as ModelCompleteEvent[];
  assert.deepEqual(events, [
    { type: "text", text: "Hel" },
    { type: "text", text: "lo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 5 } },
  ], "text deltas then usage; reasoning is not part of the completion");
  assert.equal(seen.requests.length, 1);
  const req = seen.requests[0]!;
  assert.deepEqual(req.tools, [], "no tools and no tool definitions");
  assert.equal(req.contained, true, "no provider-native tools");
  assert.deepEqual(req.messages, ASK.messages, "exactly the given messages: no system prompt, memory or harness guide added");
  assert.equal(req.cacheKey, undefined, "no thread or session to persist");
  assert.equal(req.reasoningEffort, undefined);
  assert.equal(req.maxTokens, 50);
  assert.equal(req.temperature, 0.5);
  assert.doesNotMatch(JSON.stringify(req), /apollo_harness|Project root|memory|device_context/i);
});

test("complete refuses a model the catalog does not offer: unknown, Cursor, an unchecked provider, a text-only one, a web-searching one", async () => {
  const { plugin, seen, other } = await setup();
  for (const model of ["nobody/x", "cursor/auto", "acme/m", "shared/x", "openrouter/perplexity/sonar"])
    await assert.rejects(plugin("relay").callRpc("complete", { ...ASK, model }), new RegExp(`${model.replace("/", "\\/")} is not a model ctx.models offers`));
  await assert.rejects(plugin("relay").callRpc("complete", { ...ASK, messages: [{ role: "tool", content: "x" }] }), /role must be system, user or assistant/);
  await assert.rejects(plugin("relay").callRpc("complete", { ...ASK, maxTokens: 0 }), /maxTokens/);
  assert.equal(seen.requests.length + other.requests.length, 0, "no provider was called");
});

test("complete: aborting the signal, or breaking out of the loop, stops the provider request", async () => {
  const { plugin, seen } = await setup();
  const slow = { model: "codex/gpt-6.1-sol", messages: [{ role: "user", content: "slow" }] };
  const r = (await plugin("relay").callRpc("completeAbort", slow)) as { events: ModelCompleteEvent[]; ended: string };
  assert.deepEqual(r.events, [{ type: "text", text: "a" }]);
  assert.equal(r.ended, "AbortError");
  for (let i = 0; i < 100 && seen.aborted < 1; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(seen.aborted, 1, "the provider saw its signal abort");
  await plugin("relay").callRpc("completeBreak", slow);
  for (let i = 0; i < 100 && seen.aborted < 2; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(seen.aborted, 2, "a break cancels the host request too");
});

test("complete: a provider error rejects with the provider's text, for the caller to keep to itself", async () => {
  const { plugin } = await setup();
  await assert.rejects(plugin("relay").callRpc("complete", { ...ASK, messages: [{ role: "user", content: "fail" }] }), /Claude rejected the sign-in/);
});

// ---- text-only providers in the agent loop

const TOOLS: ToolDefinition[] = [{ name: "read_file", description: "read", tier: "read", inputSchema: { type: "object", properties: {} } }, { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object", properties: {} } }];

async function chat(textOnly: boolean) {
  const store = new Store(":memory:");
  store.putConnection({ id: "local", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null });
  const requests: ProviderRequest[] = [];
  const provider: PluginHandle = {
    manifest: { id: "shared-models", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["shared"], ...(textOnly ? { textOnly: true } : {}) } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "shared/m", provider: "shared", contextWindow: null }],
      async *stream(req) {
        requests.push({ ...req, signal: undefined });
        yield { type: "text", text: "Hi." };
        yield { type: "done", finishReason: "stop", usage: null };
      },
    },
    callTool: async () => ({ output: "ok" }), callRpc: async () => null, stop: async () => {},
  };
  const tools: PluginHandle = {
    manifest: { id: "tools", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: TOOLS } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "ok" }), callRpc: async () => null, stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider);
  plugins.add(tools);
  const runner = { home: async () => "/home/u", stat: async () => ({ kind: "dir" as const, size: 0 }), readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "Work", projectRoot: "/work/p", projectLabel: "p", connectionId: "local", model: "shared/m", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  agent.prompt("t", "hello");
  await agent.whenIdle("t");
  await agent.shutdown();
  store.close();
  return requests;
}

test("a text-only provider's model gets no tools at all in a Work chat, and its harness guide says so", async () => {
  const [req] = await chat(true);
  assert.deepEqual(req!.tools, [], "no plugin or core tools (task, todo, ask_user, memory)");
  assert.match(req!.messages[0]!.content, /Text-only model: this chat's model is shared with this account/);
  assert.match(req!.messages[0]!.content, /Interactive question cards are unavailable/);
});

test("the same provider without textOnly still gets the tools and no text-only section (control)", async () => {
  const [req] = await chat(false);
  const names = req!.tools.map((t) => t.name);
  for (const name of ["read_file", "bash", "todo", "ask_user"]) assert.ok(names.includes(name), `${name} offered`);
  assert.doesNotMatch(req!.messages[0]!.content, /Text-only model/);
});

test("harnessContext states the text-only section only when asked", () => {
  assert.match(harnessContext([], undefined, undefined, undefined, true), /Text-only model/);
  assert.doesNotMatch(harnessContext([]), /Text-only model/);
  assert.doesNotMatch(harnessContext(["bash"], [], undefined, undefined, false), /Text-only model/);
});
