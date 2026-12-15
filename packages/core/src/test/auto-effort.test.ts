import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { ModelInfo, ModelRequestItem, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { pickEffort } from "../auto-effort.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const ALL = ["none", "low", "medium", "high", "xhigh"] as const;

test("pickEffort: trivial replies low, ordinary requests medium, hard or plan work high, only offered levels", () => {
  assert.equal(pickEffort("deploy it", ALL), "low");
  assert.equal(pickEffort("thanks!", ALL), "low");
  assert.equal(pickEffort("rename the settings button label to Preferences and update its test", ALL), "medium");
  assert.equal(pickEffort("debug why the queue drops messages after a reconnect", ALL), "high");
  assert.equal(pickEffort("```ts\nconst a = 1;\n```\nwhat does this print when run twice in a row?", ALL), "high");
  assert.equal(pickEffort("hi", ALL, "plan"), "high");
  assert.equal(pickEffort("debug the crash", ["low", "medium"]), "medium", "nearest offered level");
  assert.equal(pickEffort("ok", ["medium", "high"]), "medium");
  assert.equal(pickEffort("debug the crash", ["none", "max"]), undefined, "never picks off or max by itself");
});

function setup(models: ModelInfo[]) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => models,
      async *stream(req): AsyncGenerator<ProviderEvent> { requests.push(req); yield { type: "text", text: "ok" }; yield { type: "done", finishReason: "stop", usage: null }; },
    },
    callTool: async () => { throw new Error("no tools"); },
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry(); plugins.add(handle);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs: 1000 });
  const at = new Date().toISOString();
  const thread = (id: string, model: string, thinking: Thread["thinking"]): Thread =>
    ({ id, title: id, projectRoot: null, projectLabel: null, connectionId: "local", model, thinking, mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null });
  return { store, agent, requests, thread, async close() { await agent.shutdown(); store.close(); } };
}
const lastRequest = (store: Store, id: string) => store.items(id).findLast((i): i is ModelRequestItem => i.kind === "model_request")!;

test("Auto uses native adaptive thinking where the model has it, otherwise picks an effort for the message", { timeout: 5000 }, async () => {
  const f = setup([
    { id: "fake/adaptive", provider: "fake", contextWindow: null, thinkingLevels: ["none", "low", "high"], adaptiveThinking: true },
    { id: "fake/plain", provider: "fake", contextWindow: null, thinkingLevels: ["low", "medium", "high"] },
    { id: "fake/none", provider: "fake", contextWindow: null },
  ]);
  try {
    for (const [id, model, thinking] of [["a", "fake/adaptive", "auto"], ["p", "fake/plain", "auto"], ["n", "fake/none", "auto"], ["x", "fake/plain", "low"]] as const)
      f.store.appendEvent({ type: "thread/created", thread: f.thread(id, model, thinking) });
    for (const id of ["a", "p", "n", "x"]) { f.agent.prompt(id, "debug why the build crashes on startup"); await f.agent.whenIdle(id); }
    const [a, p, n, x] = f.requests;
    assert.equal(a!.reasoningEffort, "high", "adaptive: the model decides, with high sent as Auto's ceiling");
    assert.deepEqual([lastRequest(f.store, "a").autoEffort, lastRequest(f.store, "a").effortCap, lastRequest(f.store, "a").thinking], ["adaptive", "high", "auto"]);
    assert.equal(p!.reasoningEffort, "high");
    assert.deepEqual([lastRequest(f.store, "p").autoEffort, lastRequest(f.store, "p").thinking], ["picked", "high"]);
    assert.equal(n!.reasoningEffort, undefined, "no levels: nothing to pick");
    assert.equal(lastRequest(f.store, "n").autoEffort, undefined);
    assert.equal(x!.reasoningEffort, "low", "an explicit level is never overridden");
    assert.equal(lastRequest(f.store, "x").autoEffort, undefined);
  } finally { await f.close(); }
});
