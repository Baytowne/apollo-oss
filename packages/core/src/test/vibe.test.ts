import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";
import { vibeModels, vibePatch } from "../vibe.js";

type Script = (req: ProviderRequest, call: number) => AsyncIterable<ProviderEvent> | Iterable<ProviderEvent>;

const USAGE = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 };
const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: USAGE });
const toolCall = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(input) });
const text = (t: string): ProviderEvent[] => [{ type: "text", text: t }, done()];

const TOOLS: ToolDefinition[] = [
  { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
];

/** `director` answers the vibe chat (th1) by its own call count; `worker` answers every worker thread. */
function setup(director: Script, worker: Script) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const calls = new Map<string, number>();
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        const key = req.cacheKey ?? "";
        const n = calls.get(key) ?? 0;
        calls.set(key, n + 1);
        yield* (key === "th1" ? director : worker)(req, n);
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
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs: 1000, vibeModels: () => vibeModels({ fastModel: "fake/fast" }) });
  const at = new Date().toISOString();
  const thread: Thread = {
    id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test",
    mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, vibe: { on: true },
  };
  store.appendEvent({ type: "thread/created", thread });
  const workers = () => agent.vibe.workers("th1");
  /** Until every thread is idle, following turns started at the end of earlier ones (deliveries, queued messages). */
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      const busy = store.listThreads().filter((t) => t.status !== "idle" && t.status !== "error");
      if (busy.length === 0) {
        await new Promise((r) => setImmediate(r));
        if (store.listThreads().every((t) => t.status === "idle" || t.status === "error")) return;
      }
      for (const t of busy) await agent.whenIdle(t.id);
    }
  };
  const forThread = (id: string) => requests.filter((r) => r.cacheKey === id);
  return { store, agent, requests, settle, workers, forThread };
}

const toolNames = (req: ProviderRequest) => req.tools.map((t) => t.name).sort();
const vibeCalls = (store: Store, name: string) => store.items("th1").filter((i): i is ToolCallItem => i.kind === "tool_call" && i.name === name);

test("vibe on: the director gets read-only tools plus the vibe tools and the director prompt", async () => {
  const { store, agent, requests, settle } = setup(() => text("ok"), () => text("w"));
  agent.prompt("th1", "hello");
  await settle();
  assert.deepEqual(toolNames(requests[0]!), ["ask_user", "chat_read", "chats_list", "harness_guide", "read_file", "runtime_status", "subagents", "todo", "usage_status", "vibe_kill", "vibe_list", "vibe_send", "vibe_spawn", "vibe_wait"]);
  assert.match(requests[0]!.messages[0]!.content, /Vibe mode ON[\s\S]*vibe_spawn/);

  store.updateThread("th1", { vibe: null });
  agent.prompt("th1", "again");
  await settle();
  const off = requests.at(-1)!;
  assert.ok(toolNames(off).includes("bash") && toolNames(off).includes("task"));
  assert.ok(!toolNames(off).some((n) => n.startsWith("vibe_")));
  assert.doesNotMatch(off.messages[0]!.content, /Vibe mode ON/);
});

test("vibe_spawn creates a persistent hidden worker thread and its result is delivered to the idle director", async () => {
  const { store, agent, settle, workers, forThread } = setup(
    (req, n) => (n === 0 ? [toolCall("s1", "vibe_spawn", { cli: "fast", name: "renamer", prompt: "rename foo to bar" }), done("tool_calls")] : text(`director ${n}`)),
    (_req, n) => text(`worker answer ${n}`),
  );
  agent.prompt("th1", "do it");
  await settle();
  const [w] = workers();
  assert.ok(w);
  assert.equal(w.lineageKind, "subagent", "hidden from the sidebar like any subagent");
  assert.equal(w.parentThreadId, "th1");
  assert.deepEqual(w.vibeWorker, { cli: "fast", name: "renamer" });
  assert.equal(w.model, "fake/fast", "fast flavor runs on the configured fast model");
  assert.equal(forThread(w.id)[0]!.messages.at(-1)!.content, "rename foo to bar");
  assert.match(vibeCalls(store, "vibe_spawn")[0]!.output!, /Spawned fast session `renamer`/);

  // Delivered: a director turn opened by a recorded vibe_wait result carrying the worker's answer.
  const delivered = vibeCalls(store, "vibe_wait");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!.output!, /<vibe-turn session="renamer" cli="fast" turn="1" status="completed"[\s\S]*worker answer 0/);
  assert.equal(store.snapshot("th1").turns.length, 2);
  const last = forThread("th1").at(-1)!;
  assert.ok(last.messages.some((m) => m.role === "tool" && m.content.includes("worker answer 0")), "the director's model sees the result");
});

test("vibe_send continues the same worker thread with its history", async () => {
  const { store, agent, settle, workers, forThread } = setup(
    (_req, n) =>
      n === 0
        ? [toolCall("s1", "vibe_spawn", { cli: "good", prompt: "first job" }), done("tool_calls")]
        : n === 1
          ? text("noted")
          : n === 2
            ? [toolCall("s2", "vibe_send", { session: "good-1", message: "now the follow-up" }), done("tool_calls")]
            : text(`director ${n}`),
    (_req, n) => text(`worker answer ${n}`),
  );
  agent.prompt("th1", "start");
  await settle();
  agent.prompt("th1", "follow up");
  await settle();
  assert.equal(workers().length, 1, "no second worker");
  const w = workers()[0]!;
  assert.equal(w.model, "fake/test", "good flavor defaults to the chat's model");
  assert.equal(store.countTurns(w.id), 2);
  const second = forThread(w.id)[1]!;
  assert.deepEqual(
    second.messages.slice(1).map((m) => [m.role, m.content]),
    [["user", "first job"], ["assistant", "worker answer 0"], ["user", "now the follow-up"]],
  );
  assert.match(vibeCalls(store, "vibe_send")[0]!.output!, /Started a new turn on `good-1`/);
  assert.match(vibeCalls(store, "vibe_wait").at(-1)!.output!, /turn="2"[\s\S]*worker answer 1/);
});

test("vibe_wait blocks until the worker's turn ends and returns its result instead of a delivery", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, agent, settle } = setup(
    (_req, n) =>
      n === 0
        ? [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "slow job" }), toolCall("w1", "vibe_wait", { timeout: 5 }), done("tool_calls")]
        : text("director done"),
    async function* () {
      await gate.promise;
      yield* text("slow answer");
    },
  );
  agent.prompt("th1", "go");
  setTimeout(() => gate.resolve(), 50);
  await settle();
  const waits = vibeCalls(store, "vibe_wait");
  assert.equal(waits.length, 1, "returned by the wait, not delivered again");
  assert.match(waits[0]!.output!, /status="completed"[\s\S]*slow answer/);
  assert.equal(store.snapshot("th1").turns.length, 1);
});

test("vibe_wait times out with the worker still running", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, agent, settle, workers } = setup(
    (_req, n) => (n === 0 ? [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "slow" }), toolCall("w1", "vibe_wait", { timeout: 0.05 }), done("tool_calls")] : text("ok")),
    async function* () {
      await gate.promise;
      yield* text("late");
    },
  );
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.match(vibeCalls(store, "vibe_wait")[0]!.output!, /Still running: `fast-1`[\s\S]*Wait window elapsed/);
  gate.resolve();
  await settle();
  assert.match(vibeCalls(store, "vibe_wait").at(-1)!.output!, /late/, "delivered once the director is idle");
  assert.equal(workers()[0]!.status, "idle");
});

test("vibe_kill aborts the worker's turn, retires it and reports nothing; vibe off kills the rest", async () => {
  const { store, agent, settle, workers } = setup(
    (_req, n) =>
      n === 0
        ? [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "forever" }), toolCall("s2", "vibe_spawn", { cli: "good", prompt: "forever" }), toolCall("k1", "vibe_kill", { session: "fast-1" }), toolCall("l1", "vibe_list", {}), done("tool_calls")]
        : n === 1
          ? text("killed")
          : n === 2
            ? [toolCall("x", "vibe_send", { session: "fast-1", message: "hello?" }), done("tool_calls")]
            : text("ok"),
    async function* (req) {
      await new Promise((r) => req.signal?.addEventListener("abort", r, { once: true }));
      yield* text("never");
    },
  );
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  // Workers can share a creation millisecond; select identity rather than relying on timestamp order.
  const fast = workers().find(w => w.vibeWorker?.name === "fast-1");
  const good = workers().find(w => w.vibeWorker?.name === "good-1");
  await agent.whenIdle(fast!.id);
  assert.equal(store.requireThread(fast!.id).vibeWorker?.killed, true);
  assert.equal(store.snapshot(fast!.id).turns[0]!.status, "aborted");
  assert.match(vibeCalls(store, "vibe_kill")[0]!.output!, /Killed session `fast-1`\. Its in-flight turn was cancelled/);
  assert.match(vibeCalls(store, "vibe_list")[0]!.output!, /`good-1` \[good\] running[\s\S]*Killed \(1\): `fast-1`/);
  assert.equal(vibeCalls(store, "vibe_wait").length, 0, "a killed worker's turn is not delivered");

  agent.prompt("th1", "talk to it");
  await agent.whenIdle("th1");
  assert.match(vibeCalls(store, "vibe_send")[0]!.output!, /is dead/);

  // Leaving vibe mode kills every live worker.
  assert.equal(agent.vibe.killAll("th1"), 1);
  await settle();
  assert.equal(store.requireThread(good!.id).vibeWorker?.killed, true);
  assert.equal(vibeCalls(store, "vibe_wait").length, 0);
});

test("vibe and plan mode exclude each other; vibe tools are refused outside vibe mode", async () => {
  const at = new Date().toISOString();
  const base: Thread = { id: "x", title: "t", projectRoot: null, projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
  const code = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (e) {
      return e instanceof RpcError ? e.code : String(e);
    }
  };
  assert.deepEqual(vibePatch(base, true, undefined), { vibe: { on: true } });
  assert.deepEqual(vibePatch({ ...base, vibe: { on: true } }, false, "plan"), { vibe: null });
  assert.equal(code(() => vibePatch({ ...base, mode: "plan" }, true, undefined)), "invalid_params");
  assert.equal(code(() => vibePatch({ ...base, vibe: { on: true } }, undefined, "plan")), "invalid_params");
  assert.equal(code(() => vibePatch(base, "yes", undefined)), "invalid_params");
  assert.equal(code(() => vibePatch({ ...base, depth: 2 }, true, undefined)), "invalid_params");

  const { store, agent, settle, workers } = setup(
    (_req, n) => (n === 0 ? [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "x" }), done("tool_calls")] : text("ok")),
    () => text("w"),
  );
  store.updateThread("th1", { vibe: null });
  agent.prompt("th1", "go");
  await settle();
  assert.equal(workers().length, 0);
  assert.match(vibeCalls(store, "vibe_spawn")[0]!.output!, /only available in vibe mode/);
  assert.equal(code(() => agent.prompt("th1", "x", undefined, "guided-plan")), null, "guided plan fine outside vibe");
  await settle();
  store.updateThread("th1", { mode: "normal", vibe: { on: true } });
  assert.equal(code(() => agent.prompt("th1", "x", undefined, "guided-plan")), "invalid_params");
});

test("a stopped director turn never starts a delivery; the next completed turn delivers", { timeout: 5000 }, async () => {
  const directorWaiting = Promise.withResolvers<void>();
  const { store, agent, settle, workers } = setup(
    async function* (req, n) {
      if (n === 0) yield* [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "quick" }), done("tool_calls")];
      else if (n === 1) {
        directorWaiting.resolve();
        await new Promise((r) => req.signal?.aborted ? r(undefined) : req.signal?.addEventListener("abort", r, { once: true }));
        yield* text("stopped");
      } else yield* text(`director ${n}`);
    },
    () => text("worker answer"),
  );
  agent.prompt("th1", "go");
  for (let i = 0; i < 100 && workers().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  await agent.whenIdle(workers()[0]!.id);
  await directorWaiting.promise;
  agent.abort("th1");
  await settle();
  assert.equal(store.snapshot("th1").turns.length, 1);
  assert.equal(store.snapshot("th1").turns[0]!.status, "aborted");
  assert.equal(vibeCalls(store, "vibe_wait").length, 0, "no hidden turn after the stop");

  agent.prompt("th1", "carry on");
  await settle();
  assert.equal(vibeCalls(store, "vibe_wait").length, 1, "kept for the next completed turn");
  assert.match(vibeCalls(store, "vibe_wait")[0]!.output!, /worker answer/);
});

test("after a turn an active goal continues before vibe results are delivered", { timeout: 5000 }, async () => {
  const directorWaiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let agentRef: Agent | null = null;
  const { store, agent, settle, workers } = setup(
    async function* (_req, n) {
      if (n === 0) yield* [toolCall("s1", "vibe_spawn", { cli: "fast", prompt: "quick" }), done("tool_calls")];
      else if (n === 1) {
        directorWaiting.resolve();
        await release.promise;
        yield* text("first done");
      } else {
        // The goal turn: the goal ends here, so the delivery follows.
        if (n === 2) agentRef!.goal("th1", "drop");
        yield* text(`director ${n}`);
      }
    },
    () => text("worker answer"),
  );
  agentRef = agent;
  agent.prompt("th1", "go");
  for (let i = 0; i < 100 && workers().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  await agent.whenIdle(workers()[0]!.id);
  await directorWaiting.promise;
  agent.goal("th1", "set", "finish it");
  release.resolve();
  await settle();
  const items = store.items("th1");
  const goalAt = items.findIndex((i) => i.kind === "notice" && i.text.startsWith("Continuing the goal"));
  const waitAt = items.findIndex((i) => i.kind === "tool_call" && i.name === "vibe_wait");
  assert.ok(goalAt > 0, "the goal continued");
  assert.ok(waitAt > goalAt, "the delivery came after the goal turn");
  assert.equal(store.snapshot("th1").turns.length, 3);
});

test("a director can keep more than sixteen sessions", async () => {
  const { store, agent, workers, settle } = setup(() => text("ok"), () => text("w"));
  const director = store.listThreads()[0]!;
  for (let i = 0; i < 24; i++) agent.vibe.spawn(director, "fast", "work");
  assert.equal(new Set(workers().map(w => w.vibeWorker!.name)).size, 24);
  await settle();
  store.close();
});
