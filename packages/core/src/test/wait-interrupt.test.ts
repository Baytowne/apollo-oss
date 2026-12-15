// Pure waits end for agent messages (OMP's interruptible tools): a chat_send, a relayed agent result or a command
// outcome queued for a thread ends its running command_wait or wait_subagent at once, the job or agent keeps running,
// and the message reaches the model exactly once (on the in-stream result, or with the next request). Tools with
// effects are never interrupted for it, and the owner's steer ends a wait as before.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { CommandJobDriver, PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner, ToolConnectionIdentity } from "@apollo/plugin-sdk";
import type { Item, Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { CommandJobs } from "../command-jobs.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, input: unknown, live = false): ProviderEvent =>
  ({ type: live ? "tool_request" : "tool_call", id, name, arguments: JSON.stringify(input) });
const jobIdOf = (output: string) => /^Command job (\S+):/.exec(output)?.[1] ?? assert.fail(`no job id in: ${output}`);
const text = (m: ProviderRequest["messages"][number]) => typeof m.content === "string" ? m.content : JSON.stringify(m.content);
const count = (s: string, needle: string) => s.split(needle).length - 1;
const MESSAGE = "ping from the scout: the API moved to v2";
const ENDED = /ended early because an agent message arrived/;

type Script = (req: ProviderRequest, n: number, w: World) => AsyncIterable<ProviderEvent>;
interface World {
  store: Store;
  agent: Agent;
  jobs: CommandJobs;
  requests: ProviderRequest[];
  result(id: string): Promise<ProviderToolResult>;
  tool(threadId: string, id: string): ToolCallItem;
  /** Resolves when the tool call with this provider id starts running. */
  running(id: string): Promise<void>;
  /** Whether the held `bash` tool saw its signal abort. */
  bashAborted: boolean;
  releaseBash(): void;
}

/** A job that never ends by itself: the driver always reports it alive. */
const driver: CommandJobDriver = {
  dialect: "windows",
  path: (dir, name) => `${dir}\\${name}`,
  prepare: async (_r, id) => `C:\\jobs\\${id}`,
  launch: async () => ({ launcherPid: 7 }),
  snapshot: async () => ({ observation: { missing: false, pid: 8, alive: true, pidReused: false, identityChecked: true, exitCode: null, cancel: null, bytes: { stdout: 0, stderr: 0 } }, chunks: [] }),
  cancel: async () => "terminated",
};

function world(t: TestContext, script: Script): World {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (r: ProviderToolResult) => void>();
  const bash = Promise.withResolvers<void>();
  const w = { bashAborted: false, releaseBash: () => bash.resolve() } as World;
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [{ name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } }] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield done(); return; }
        requests.push(req);
        yield* script(req, requests.length - 1, w);
      },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(value); waiters.delete(id); return { delivered: true }; },
    },
    callTool: async (name, _input, _ctx, _runner, _content, signal) => {
      if (name !== "bash") throw new Error(`unexpected plugin tool ${name}`);
      signal?.addEventListener("abort", () => { w.bashAborted = true; }, { once: true });
      await bash.promise;
      return { output: "build finished" };
    },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  const runner = { home: async () => "C:\\Users\\dev", stat: async () => null, readFile: async () => ({ text: "", truncated: false }), listDir: async () => [], writeFile: async () => {} } as unknown as Runner;
  const identity: ToolConnectionIdentity = { id: "pc", kind: "ssh", revision: "0123456789abcdef", shell: "powershell" };
  const jobs = new CommandJobs({ db: store.db, runnerFor: () => runner, driverFor: () => driver, pollMs: 0 });
  const agent = new Agent({ store, plugins, runnerFor: () => runner, connectionIdentity: () => identity, commandJobs: jobs, approvalTimeoutMs: 1000, modelRoles: () => [], defaultAgentRole: () => null });
  const at = new Date().toISOString();
  const thread = (id: string, extra: Partial<Thread> = {}): Thread =>
    ({ id, title: id === "t" ? "parent" : "Scout", projectRoot: "C:\\work", projectLabel: null, connectionId: "pc", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra });
  store.appendEvent({ type: "thread/created", thread: thread("t") });
  store.appendEvent({ type: "thread/created", thread: thread("child", { parentThreadId: "t", depth: 1, lineageKind: "subagent" }) });
  t.after(async () => { bash.resolve(); jobs.close(); await agent.shutdown(); store.close(); });
  Object.assign(w, {
    store, agent, jobs, requests,
    result: (id: string) => (results.has(id) ? Promise.resolve(results.get(id)!) : new Promise<ProviderToolResult>((resolve) => waiters.set(id, resolve))),
    tool: (threadId: string, id: string) => {
      const item = store.items(threadId).find((it) => it.kind === "tool_call" && it.toolCallId === id);
      assert.ok(item?.kind === "tool_call", `tool call ${id}`);
      return item;
    },
    running: (id: string) => new Promise<void>((resolve) => {
      let itemId: string | null = null;
      const off = store.onEvent(({ event }) => {
        if (event.type === "item/started" && event.item.kind === "tool_call" && event.item.toolCallId === id) itemId = event.item.id;
        if (event.type === "item/delta" && event.itemId === itemId && event.delta.type === "tool_status" && event.delta.status === "in_progress") { off(); resolve(); }
      });
    }),
  });
  return w;
}

const agentMessages = (items: Item[]) => items.filter((i) => i.kind === "user_message" && i.source === "chat_send");
const settle = () => new Promise((r) => setTimeout(r, 50));

test("an agent message ends a running command_wait at once; the job keeps running and the message rides on the wait's result exactly once", { timeout: 10_000 }, async (t) => {
  let jobId = "";
  let handed = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield call("s", "command_start", { command: "Start-Sleep 900" }, true);
      jobId = jobIdOf((await w.result("s")).output);
      yield call("w", "command_wait", { jobId, timeoutMs: 600_000 }, true);
      handed = (await w.result("w")).output;
    }
    yield { type: "text", text: "read it" };
    yield done();
  });
  const waiting = w.running("w");
  w.agent.prompt("t", "build it");
  await waiting;
  await settle();
  const sent = Date.now();
  w.agent.queue.add("t", MESSAGE, undefined, "chat_send");
  await w.agent.whenIdle("t");
  assert.ok(Date.now() - sent < 5000, "the 10-minute wait ended at once");
  const wait = w.tool("t", "w");
  assert.equal(wait.status, "completed");
  assert.match(wait.output!, ENDED);
  assert.match(wait.output!, /The job is still running\./);
  assert.ok(!wait.output!.includes(MESSAGE), "the stored tool output stays the tool's own");
  assert.match(handed, /<agent_messages>[\s\S]*ping from the scout[\s\S]*<\/agent_messages>$/);
  assert.equal(count(handed, MESSAGE), 1, "handed over once, with the wait's result");
  assert.equal(agentMessages(w.store.items("t")).length, 1, "recorded once in the transcript");
  assert.deepEqual(w.store.requireThread("t").queue ?? [], [], "taken off the queue");
  assert.equal(w.requests.length, 1, "delivered in the running request: no follow-up turn");
  assert.deepEqual(w.store.snapshot("t").turns.map((turn) => turn.status), ["completed"]);
  assert.equal(w.jobs.list("t").find((j) => j.id === jobId)?.status, "running", "only the wait ended, never the job");
});

test("an agent message ends wait_subagent at once for a provider whose tools run between requests; the agent keeps running and the next request carries the message once", { timeout: 10_000 }, async (t) => {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let childAborted = false;
  const w = world(t, async function* (req) {
    if (req.cacheKey === "child") {
      req.signal?.addEventListener("abort", () => { childAborted = true; }, { once: true });
      holding.resolve();
      await release.promise;
      yield { type: "text", text: "child done" };
      yield done();
      return;
    }
    if (!req.messages.some((m) => m.role === "tool")) { yield call("wait", "wait_subagent", { threadId: "child", timeoutMs: 600_000 }); yield done("tool_calls"); return; }
    yield { type: "text", text: "noted" };
    yield done();
  });
  w.agent.prompt("child", "long research");
  await holding.promise;
  const waiting = w.running("wait");
  w.agent.prompt("t", "wait for the scout");
  await waiting;
  await settle();
  const sent = Date.now();
  w.agent.queue.add("t", MESSAGE, undefined, "chat_send");
  await w.agent.whenIdle("t");
  assert.ok(Date.now() - sent < 5000, "the wait ended at once");
  const out = JSON.parse(w.tool("t", "wait").output!) as { state: string; endedEarly?: string };
  assert.equal(out.state, "still_running");
  assert.match(out.endedEarly ?? "", /An agent message arrived for this chat and follows this result/);
  const parent = w.requests.filter((r) => r.cacheKey === "t");
  assert.equal(parent.length, 2);
  assert.equal(parent[1]!.messages.filter((m) => m.role === "user" && text(m).includes(MESSAGE)).length, 1, "the next request carries it once");
  assert.equal(agentMessages(w.store.items("t")).length, 1);
  assert.deepEqual(w.store.requireThread("t").queue ?? [], []);
  assert.equal(w.store.requireThread("child").status, "running", "the agent was not stopped");
  assert.equal(childAborted, false);
  release.resolve();
  await w.agent.whenIdle("child");
});

test("a tool with effects is not interrupted by an agent message; the message rides on its result when it finishes", { timeout: 10_000 }, async (t) => {
  let handed = "";
  const w = world(t, async function* (_req, n, w) {
    if (n === 0) {
      yield call("b", "bash", { command: "npm run build" }, true);
      handed = (await w.result("b")).output;
    }
    yield { type: "text", text: "built" };
    yield done();
  });
  const started = w.running("b");
  w.agent.prompt("t", "build");
  await started;
  await settle();
  w.agent.queue.add("t", MESSAGE, undefined, "chat_send");
  await settle();
  assert.notEqual(w.tool("t", "b").status, "completed", "still running after the message arrived");
  assert.equal(w.store.requireThread("t").queue?.length, 1, "the message waits for the tool's result");
  w.releaseBash();
  await w.agent.whenIdle("t");
  assert.equal(w.bashAborted, false, "bash was never aborted");
  const bash = w.tool("t", "b");
  assert.equal(bash.status, "completed");
  assert.equal(bash.output, "build finished");
  assert.match(handed, /^build finished\n\n<agent_messages>[\s\S]*ping from the scout/);
  assert.equal(count(handed, MESSAGE), 1);
  assert.equal(agentMessages(w.store.items("t")).length, 1);
});

test("the owner's steer still ends command_wait as before, and is not reported as an agent message", { timeout: 10_000 }, async (t) => {
  let jobId = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield call("s", "command_start", { command: "Start-Sleep 900" }, true);
      jobId = jobIdOf((await w.result("s")).output);
      yield call("w", "command_wait", { jobId, timeoutMs: 600_000 }, true);
      await w.result("w");
    }
    yield { type: "text", text: req.messages.some((m) => m.role === "user" && text(m).includes("use staging")) ? "switching to staging" : "done" };
    yield done();
  });
  const waiting = w.running("w");
  w.agent.prompt("t", "build it");
  await waiting;
  await settle();
  const sent = Date.now();
  await w.agent.steer("t", "use staging");
  await w.agent.whenIdle("t");
  assert.ok(Date.now() - sent < 5000);
  const wait = w.tool("t", "w");
  assert.match(wait.output!, /The wait was interrupted; the job is still running\./);
  assert.doesNotMatch(wait.output!, /agent message/);
  assert.equal(w.jobs.list("t").find((j) => j.id === jobId)?.status, "running");
  const last = w.store.items("t").findLast((i) => i.kind === "assistant_message");
  assert.equal(last?.kind === "assistant_message" ? last.text : "", "switching to staging");
  assert.equal(agentMessages(w.store.items("t")).length, 0);
});
