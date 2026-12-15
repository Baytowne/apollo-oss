import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner } from "@apollo/plugin-sdk";
import type { Item, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

// Agent-to-agent messages (chat_send, inject_subagent, a finished agent's relayed result) wait for a natural boundary:
// they never abort a model request or a running tool, and they arrive without anyone pressing Steer.

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, input: unknown, live = false): ProviderEvent =>
  ({ type: live ? "tool_request" : "tool_call", id, name, arguments: JSON.stringify(input) });
type Script = (req: ProviderRequest, n: number) => AsyncIterable<ProviderEvent>;
const text = (m: ProviderRequest["messages"][number]) => typeof m.content === "string" ? m.content : JSON.stringify(m.content);
const sees = (req: ProviderRequest, s: string) => req.messages.some(m => m.role === "user" && text(m).includes(s));
const lastUser = (req: ProviderRequest) => text(req.messages.findLast(m => m.role === "user") ?? { role: "user", content: "" });

function setup(script: Script) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (r: ProviderToolResult) => void>();
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] }],
      async *stream(req) { requests.push(req); yield* script(req, requests.length - 1); },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(value); waiters.delete(id); },
    },
    callTool: async () => { throw new Error("core tools must not reach a plugin"); },
    callRpc: async () => { throw new Error("core tools must not use owner RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry(); plugins.add(handle);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs: 1000, modelRoles: () => [], defaultAgentRole: () => null });
  const at = new Date().toISOString();
  const thread = (id: string, title: string, extra: Partial<Thread> = {}): Thread =>
    ({ id, title, projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra });
  store.appendEvent({ type: "thread/created", thread: thread("t", "parent") });
  const child = (task = false) => store.appendEvent({ type: "thread/created", thread: thread("child", "Scout", {
    parentThreadId: "t", depth: 1, lineageKind: "subagent",
    ...(task ? { task_v1: { roleSource: "inherited", tools: "all", requestLimit: 200, requestsUsed: 0 } } : {}),
  }) });
  const result = (id: string) => results.has(id) ? Promise.resolve(results.get(id)!) : new Promise<ProviderToolResult>(r => waiters.set(id, r));
  return { store, agent, requests, child, result, async close() { await agent.shutdown(); store.close(); } };
}
const agentMessages = (items: Item[]) => items.filter(i => i.kind === "user_message" && i.source === "chat_send");

test("inject into a running agent never aborts its model request; it joins the next request without a Steer", { timeout: 5000 }, async () => {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let aborted = false;
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") {
      if (!req.messages.some(m => m.role === "tool")) {
        req.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        holding.resolve();
        await release.promise;
        yield call("status", "runtime_status", {}); yield done("tool_calls"); return;
      }
      yield { type: "text", text: sees(req, "use the staging DB") ? "Switched to staging." : "No message seen." }; yield done(); return;
    }
    if (!req.messages.some(m => m.role === "tool")) { yield call("inject", "inject_subagent", { threadId: "child", text: "use the staging DB" }); yield done("tool_calls"); return; }
    yield { type: "text", text: "Sent." }; yield done();
  });
  f.child();
  try {
    f.agent.prompt("child", "long task");
    await holding.promise;
    f.agent.prompt("t", "tell the scout");
    await f.agent.whenIdle("t");
    assert.match(f.store.items("t").find(i => i.kind === "tool_call" && i.toolCallId === "inject")?.kind === "tool_call" ? (f.store.items("t").find(i => i.kind === "tool_call" && i.toolCallId === "inject") as { output: string }).output : "", /queued for running agent .*Nothing running is interrupted/);
    assert.equal(f.store.requireThread("child").queue?.length, 1, "waits in the queue while the request runs");
    release.resolve();
    await f.agent.whenIdle("child");
    assert.equal(aborted, false, "the running request was not cut off");
    const items = f.store.items("child");
    assert.equal(items.filter(i => i.kind === "tool_call").length, 1, "the round's tool ran once");
    assert.equal(items.filter(i => i.kind === "tool_call" && i.status === "completed").length, 1);
    const [msg] = agentMessages(items);
    assert.ok(msg?.kind === "user_message" && msg.steered, "delivered into the same turn");
    assert.equal(f.store.snapshot("child").turns.length, 1);
    assert.equal(items.findLast(i => i.kind === "assistant_message")?.kind === "assistant_message" ? (items.findLast(i => i.kind === "assistant_message") as { text: string }).text : "", "Switched to staging.");
    assert.equal(f.store.requireThread("child").queue?.length ?? 0, 0);
  } finally { release.resolve(); await f.close(); }
});

test("a provider running its own tool loop gets a queued agent message with its next tool result, without a restart (OMP steer)", { timeout: 5000 }, async () => {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let aborted = false;
  let handed = "";
  const f = setup(async function* (req, n) {
    if (req.cacheKey === "child") {
      req.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      holding.resolve();
      await release.promise;
      // The message is queued by now; the finished in-stream tool carries it, and this request keeps going.
      yield call("live", "runtime_status", {}, true);
      handed = (await f.result("live")).output;
      yield { type: "text", text: handed.includes("check the logs too") ? "First task done; logs checked." : "First task done." }; yield done(); return;
    }
    void n;
    if (!req.messages.some(m => m.role === "tool")) { yield call("send", "chat_send", { threadId: "child", text: "check the logs too" }); yield done("tool_calls"); return; }
    yield { type: "text", text: "Sent." }; yield done();
  });
  f.child();
  try {
    f.agent.prompt("child", "first task");
    await holding.promise;
    f.agent.prompt("t", "message the scout");
    await f.agent.whenIdle("t");
    release.resolve();
    await f.agent.whenIdle("child");
    await new Promise(r => setTimeout(r, 50));
    await f.agent.whenIdle("child");
    assert.equal(aborted, false, "the provider's request was never aborted");
    assert.match(handed, /<agent_messages>[\s\S]*not part of this tool's output[\s\S]*check the logs too[\s\S]*<\/agent_messages>$/);
    const items = f.store.items("child");
    assert.equal(items.filter(i => i.kind === "tool_call" && i.toolCallId === "live").length, 1, "the in-stream tool ran exactly once");
    const turns = f.store.snapshot("child").turns;
    assert.deepEqual(turns.map(t => t.status), ["completed"], "no follow-up turn: it was delivered in this one");
    const [msg] = agentMessages(items);
    assert.ok(msg?.kind === "user_message");
    assert.equal(msg.turnId, turns[0]!.id, "recorded in the running turn");
    assert.deepEqual(f.store.getThread("child")?.queue ?? [], [], "taken off the queue once");
    assert.deepEqual(items.filter(i => i.kind === "assistant_message").map(i => (i as { text: string }).text), ["First task done; logs checked."]);
  } finally { release.resolve(); await f.close(); }
});

test("a finished agent's result reaches a busy parent at its next request without interrupting it", { timeout: 5000 }, async () => {
  const parentHolding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let aborted = false;
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") { yield { type: "text", text: "VM is ready." }; yield done(); return; }
    if (!req.messages.some(m => m.role === "tool")) {
      req.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      parentHolding.resolve();
      await release.promise;
      yield call("status", "runtime_status", {}); yield done("tool_calls"); return;
    }
    yield { type: "text", text: sees(req, "VM is ready.") ? "The VM agent finished." : "Nothing yet." }; yield done();
  });
  f.child(true);
  try {
    f.agent.prompt("t", "parent work");
    await parentHolding.promise;
    f.agent.prompt("child", "set up the VM");
    await f.agent.whenIdle("child");
    assert.equal(f.store.requireThread("t").queue?.[0]?.source, "chat_send", "the result waits for the parent's boundary");
    release.resolve();
    await f.agent.whenIdle("t");
    assert.equal(aborted, false);
    const relayed = agentMessages(f.store.items("t"));
    assert.equal(relayed.length, 1, "delivered exactly once");
    assert.match(relayed[0]!.kind === "user_message" ? relayed[0].text : "", /Agent "Scout" \(child\) finished/);
    assert.equal(f.store.snapshot("t").turns.length, 1);
    assert.equal(f.store.items("t").findLast(i => i.kind === "assistant_message")?.kind === "assistant_message" ? (f.store.items("t").findLast(i => i.kind === "assistant_message") as { text: string }).text : "", "The VM agent finished.");
  } finally { release.resolve(); await f.close(); }
});

const queued = (id: string, body: string) => ({ id, text: `[Message from Apollo chat "Scout" (child), hop 1. Not typed by the owner; reply with chat_send to child if a reply is needed.]\n\n${body}`, source: "chat_send", createdAt: new Date().toISOString() });
const settle = async (f: { agent: Agent; store: Store }, turns: number) => {
  for (let i = 0; i < 100 && f.store.snapshot("t").turns.length < turns; i++) await new Promise(r => setTimeout(r, 10));
  await f.agent.whenIdle("t");
};
/** Runs `prompt` with its request held until `during` has queued messages behind the request boundary. */
async function gated(f: { agent: Agent; store: Store }, gate: { held: PromiseWithResolvers<void>; go: PromiseWithResolvers<void> }, prompt: string, during: () => void) {
  f.agent.prompt("t", prompt);
  await gate.held.promise;
  during();
  gate.go.resolve();
  await f.agent.whenIdle("t");
}

test("an agent message recorded before a crash is never delivered twice, at a request boundary or a turn end", { timeout: 5000 }, async () => {
  const gate = { held: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() };
  const f = setup(async function* (req) {
    if (lastUser(req) === "hold") { gate.held.resolve(); await gate.go.promise; }
    yield { type: "text", text: "ok" }; yield done();
  });
  const crashed = (id: string, body: string) => {
    // Crash window: recorded under its queued id, but never taken off the queue.
    const turnId = f.store.snapshot("t").turns.at(-1)!.id;
    const item = { id, threadId: "t", turnId, createdAt: new Date().toISOString(), kind: "user_message" as const, text: queued(id, body).text, source: "chat_send", steered: true };
    f.store.appendEvent({ type: "item/started", item });
    f.store.appendEvent({ type: "item/completed", item });
  };
  const count = (body: string) => f.store.items("t").filter(i => i.kind === "user_message" && i.text.includes(body)).length;
  try {
    f.agent.prompt("t", "first");
    await f.agent.whenIdle("t");
    crashed("q1", "boundary copy");
    f.store.updateThread("t", { queue: [queued("q1", "boundary copy")] });
    f.agent.prompt("t", "second");
    await f.agent.whenIdle("t");
    assert.equal(count("boundary copy"), 1, "request boundary skips a recorded message");
    assert.equal(f.store.requireThread("t").queue?.length ?? 0, 0);

    // Queued after this turn's last request boundary: the turn end (drain) handles them.
    await gated(f, gate, "hold", () => { crashed("q2", "drain copy"); f.store.updateThread("t", { queue: [queued("q2", "drain copy"), queued("q3", "fresh one")] }); });
    await settle(f, 4);
    assert.equal(count("drain copy"), 1, "turn-end drain skips a recorded message");
    assert.equal(count("fresh one"), 1, "the next one is delivered once");
    assert.equal(f.store.snapshot("t").turns.length, 4);
    assert.equal(f.store.requireThread("t").queue?.length ?? 0, 0);
  } finally { gate.go.resolve(); await f.close(); }
});

test("Stop holds queued agent messages; a provider error does not", { timeout: 5000 }, async () => {
  const gate = { held: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() };
  const f = setup(async function* (req) {
    if (lastUser(req) === "long") { gate.held.resolve(); await new Promise<void>(r => req.signal?.addEventListener("abort", () => r(), { once: true })); return; }
    if (lastUser(req) === "fail now") { gate.held.resolve(); await gate.go.promise; yield { type: "error", message: "boom", retryable: false }; return; }
    yield { type: "text", text: "ok" }; yield done();
  });
  try {
    f.agent.prompt("t", "long");
    await gate.held.promise;
    f.store.updateThread("t", { queue: [queued("s1", "after stop")] });
    f.agent.abort("t");
    await f.agent.whenIdle("t");
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(f.store.snapshot("t").turns.map(t => t.status), ["aborted"], "no follow-up after Stop");
    assert.equal(f.store.requireThread("t").queue?.length, 1);

    f.store.updateThread("t", { queue: [] });
    gate.held = Promise.withResolvers<void>();
    await gated(f, gate, "fail now", () => f.store.updateThread("t", { queue: [queued("e1", "after error")] }));
    await settle(f, 3);
    assert.deepEqual(f.store.snapshot("t").turns.map(t => t.status), ["aborted", "error", "completed"]);
    const msgs = agentMessages(f.store.items("t"));
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.turnId, f.store.snapshot("t").turns[2]!.id, "the agent message opened the follow-up turn");
  } finally { gate.go.resolve(); await f.close(); }
});

test("an owner message queued behind a failed turn still waits for the owner", { timeout: 5000 }, async () => {
  const release = Promise.withResolvers<void>();
  const f = setup(async function* (req) {
    if (sees(req, "fail now")) { await release.promise; yield { type: "error", message: "boom", retryable: false }; return; }
    yield { type: "text", text: "ok" }; yield done();
  });
  try {
    f.agent.prompt("t", "fail now");
    await new Promise(r => setTimeout(r, 20));
    f.store.updateThread("t", { queue: [{ id: "o1", text: "owner follow-up", createdAt: new Date().toISOString() }] });
    release.resolve();
    await f.agent.whenIdle("t");
    await new Promise(r => setTimeout(r, 30));
    assert.equal(f.store.snapshot("t").turns.length, 1);
    assert.equal(f.store.requireThread("t").queue?.[0]?.id, "o1");
  } finally { release.resolve(); await f.close(); }
});

test("a detached agent's result that is ready mid-request rides on the next in-stream tool result, not a later turn", { timeout: 5000 }, async () => {
  let handed = "";
  const f = setup(async function* () {
    // One request for the whole turn, as Claude and Codex run: the agent finishes while it is still going.
    f.agent.ownerJobs.start("t", f.store.snapshot("t").turns.at(-1)!.id, async () => "Agent thread child completed.\n\nscene built");
    await new Promise(r => setTimeout(r, 10));
    yield call("live", "runtime_status", {}, true);
    handed = (await f.result("live")).output;
    yield { type: "text", text: "Used the scene." }; yield done();
  });
  try {
    f.agent.prompt("t", "build the film");
    await f.agent.whenIdle("t");
    assert.match(handed, /<agent_messages>[\s\S]*Detached task [\s\S]*scene built[\s\S]*<\/agent_messages>$/);
    assert.equal(f.agent.ownerJobs.list("t")[0]!.status, "acknowledged");
    assert.equal(f.store.items("t").filter(i => i.kind === "notice" && i.context?.source === "owner-job").length, 1);
    assert.deepEqual(f.store.snapshot("t").turns.map(turn => turn.status), ["completed"], "nothing is left to dump into a later turn");
  } finally { await f.close(); }
});
