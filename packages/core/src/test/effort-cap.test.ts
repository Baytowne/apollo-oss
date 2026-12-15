import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { ModelInfo, ModelRequestItem, Thread, ThreadMode } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { pickEffort } from "../auto-effort.js";
import { configuredEffort, requestEffort } from "../effort-state.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const EVERY = ["none", "low", "medium", "high", "xhigh", "max"] as const;

test("Apollo's own Auto pick never goes above high, whatever the message, mode or offered levels", () => {
  const prompts = ["hi", "ok", "rename the button", "debug the race condition and audit the security of the migration", "```ts\nx\n```\nwhy does this crash?", "x".repeat(5000)];
  const modes: ThreadMode[] = ["normal", "plan", "orchestrate"];
  const offers = [EVERY, ["xhigh", "max"], ["high", "xhigh", "max"], ["medium", "max"]] as const;
  for (const text of prompts) for (const mode of modes) for (const levels of offers) {
    const picked = pickEffort(text, levels, mode);
    assert.ok(picked === undefined || ["low", "medium", "high"].includes(picked), `${picked} for ${JSON.stringify(text.slice(0, 20))} in ${mode}`);
  }
  assert.equal(pickEffort("debug it", ["xhigh", "max"]), undefined, "a model offering only xhigh/max gets no Auto level");
});

test("effort state labels: adaptive with its cap, the level Auto picked, or the explicit level", () => {
  assert.equal(requestEffort({ thinking: "auto", autoEffort: "adaptive", effortCap: "high" }), "Auto · adaptive (≤ high)");
  assert.equal(requestEffort({ thinking: "auto", autoEffort: "adaptive" }), "Auto · adaptive (no cap)");
  assert.equal(requestEffort({ thinking: "medium", autoEffort: "picked" }), "Auto → medium");
  assert.equal(requestEffort({ thinking: "max" }), "max");
  assert.equal(requestEffort({ thinking: "auto" }), "Auto");
  assert.equal(requestEffort({ thinking: null }), "Auto");
  assert.equal(configuredEffort("auto"), "Auto (≤ high)");
  assert.equal(configuredEffort(undefined), "Auto (≤ high)");
  assert.equal(configuredEffort("max"), "max");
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
  const thread = (id: string, model: string, thinking: Thread["thinking"], extra: Partial<Thread> = {}): Thread =>
    ({ id, title: id, projectRoot: null, projectLabel: null, connectionId: "local", model, thinking, mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra });
  return { store, agent, requests, thread, async close() { await agent.shutdown(); store.close(); } };
}
const lastRequest = (store: Store, id: string) => store.items(id).findLast((i): i is ModelRequestItem => i.kind === "model_request")!;
type Status = { role: string | null; lastRequest: { thinking: string; autoEffort: string | null; effortCap: string | null; effort: string }; configuredNext: { thinking: string; effort: string } };
const status = (agent: Agent, id: string) => (agent as unknown as { runtimeStatus(id: string): Status }).runtimeStatus(id);

test("Auto on adaptive thinking sends high as its ceiling; explicit max stays max; runtime_status shows the real state", { timeout: 5000 }, async () => {
  const f = setup([
    { id: "fake/opus", provider: "fake", contextWindow: null, thinkingLevels: ["none", "low", "medium", "high", "xhigh", "max"], adaptiveThinking: true },
    { id: "fake/lowonly", provider: "fake", contextWindow: null, thinkingLevels: ["none", "low"], adaptiveThinking: true },
    { id: "fake/plain", provider: "fake", contextWindow: null, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  ]);
  try {
    const cases = [
      ["auto", "fake/opus", "auto", { role: "fast_scout", lineageKind: "subagent" as const }],
      ["max", "fake/opus", "max", {}],
      ["xhigh", "fake/plain", "xhigh", {}],
      ["nocap", "fake/lowonly", "auto", {}],
      ["plan", "fake/plain", "auto", { mode: "plan" as const }],
    ] as const;
    for (const [id, model, thinking, extra] of cases) f.store.appendEvent({ type: "thread/created", thread: f.thread(id, model, thinking, extra) });
    for (const [id] of cases) { f.agent.prompt(id, "debug and audit why the whole build architecture crashes"); await f.agent.whenIdle(id); }
    const [auto, max, xhigh, nocap, plan] = f.requests;

    assert.equal(auto!.reasoningEffort, "high", "adaptive Auto is capped at high");
    assert.deepEqual([lastRequest(f.store, "auto").thinking, lastRequest(f.store, "auto").autoEffort, lastRequest(f.store, "auto").effortCap], ["auto", "adaptive", "high"]);
    const s = status(f.agent, "auto");
    assert.equal(s.role, "fast_scout");
    assert.deepEqual([s.lastRequest.thinking, s.lastRequest.autoEffort, s.lastRequest.effortCap, s.lastRequest.effort], ["auto", "adaptive", "high", "Auto · adaptive (≤ high)"]);
    assert.deepEqual(s.configuredNext.effort, "Auto (≤ high)");
    assert.equal(f.store.requireThread("auto").thinking, "auto", "the saved choice is not changed");

    assert.equal(max!.reasoningEffort, "max", "an explicit max is never capped");
    assert.equal(lastRequest(f.store, "max").effortCap, undefined);
    assert.deepEqual([status(f.agent, "max").lastRequest.effort, status(f.agent, "max").role], ["max", null]);
    assert.equal(xhigh!.reasoningEffort, "xhigh", "an explicit xhigh is never capped");

    assert.equal(nocap!.reasoningEffort, undefined, "no high level to cap at: the model decides alone");
    assert.equal(status(f.agent, "nocap").lastRequest.effort, "Auto · adaptive (no cap)");

    assert.equal(plan!.reasoningEffort, "high", "plan-mode Auto picks high, never xhigh or max");
    assert.equal(status(f.agent, "plan").lastRequest.effort, "Auto → high");
  } finally { await f.close(); }
});
