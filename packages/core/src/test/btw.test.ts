import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { askBtw } from "../btw.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => AsyncIterable<ProviderEvent> | Iterable<ProviderEvent>;

const TOOLS: ToolDefinition[] = [{ name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } }];

function setup(script: Script) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push({ ...req, signal: undefined });
        yield* script(req, requests.length - 1);
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async () => null,
    listDir: async () => [],
    home: async () => "/home/u",
  };
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const thread: Thread = {
    id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "low",
    status: "idle", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  return { store, agent, requests };
}

test("btw answers from the chat's context with no tools and writes no events", async () => {
  const { store, agent, requests } = setup((_req, call) =>
    call === 0 ? [{ type: "text", text: "Paris is the capital." }, { type: "done", finishReason: "stop", usage: null }] : [{ type: "text", text: " It's " }, { type: "text", text: "Paris. " }, { type: "done", finishReason: "stop", usage: null }],
  );
  agent.prompt("th1", "What is the capital of France?");
  await agent.whenIdle("th1");
  const seq = store.seq();
  const answer = await agent.btw("th1", "remind me which city?");
  assert.equal(answer, "It's Paris.");
  assert.equal(store.seq(), seq, "no event appended");
  assert.equal(store.snapshot("th1").items.filter((i) => i.kind !== "model_request").length, 2);
  const req = requests[1]!;
  assert.deepEqual(req.tools, []);
  assert.equal(req.messages[0]!.role, "system");
  assert.equal(req.messages[0]!.content.split("\n\n<apollo_harness>")[0], requests[0]!.messages[0]!.content.split("\n\n<apollo_harness>")[0], "shared identity and conversation context");
  assert.match(req.messages[0]!.content, /Interactive question cards are unavailable/);
  assert.match(req.messages[0]!.content, /tool-free side answer: do not ask follow-up questions/);
  assert.doesNotMatch(req.messages[0]!.content, /Interactive questions: use Apollo ask_user|Progress: todo updates|Delegation: task creates/);
  assert.deepEqual(req.messages.slice(1, 3).map((m) => [m.role, m.content]), [["user", "What is the capital of France?"], ["assistant", "Paris is the capital."]]);
  const last = req.messages.at(-1)!;
  assert.equal(last.role, "user");
  assert.match(last.content, /^<btw>\nEphemeral side question[\s\S]*NEVER use tools\.[\s\S]*Question:\nremind me which city\?\n<\/btw>$/);
});

test("btw works while a run is busy", async () => {
  const { promise: release, resolve } = Promise.withResolvers<void>();
  const { agent, store } = setup(async function* (_req, call) {
    if (call === 0) {
      yield { type: "text", text: "working" };
      await release;
      yield { type: "done", finishReason: "stop", usage: null };
    } else yield { type: "text", text: "side answer" };
  });
  agent.prompt("th1", "long task");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getThread("th1")!.status, "running");
  assert.equal(await agent.btw("th1", "quick?"), "side answer");
  resolve();
  await agent.whenIdle("th1");
});

test("btw times out and reports provider errors", async () => {
  const provider = {
    listModels: async () => [],
    async *stream(): AsyncIterable<ProviderEvent> {
      await new Promise(() => {});
    },
  };
  await assert.rejects(askBtw(provider, { model: "m", system: "s", history: [], question: "q", timeoutMs: 20 }), /timed out after 20 ms/);
  const failing = { listModels: async () => [], async *stream(): AsyncIterable<ProviderEvent> { yield { type: "error", message: "rate limited", retryable: false }; } };
  await assert.rejects(askBtw(failing, { model: "m", system: "s", history: [], question: "q" }), /rate limited/);
});
