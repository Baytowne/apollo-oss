import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  MemoryBackend,
  MemoryRetainRequest,
  PluginHandle,
  ProviderEvent,
  ProviderRequest,
  ProviderToolResult,
  Runner,
  ToolDefinition,
  ToolResult,
} from "@apollo/plugin-sdk";
import type { Item, ApolloEvent, Thread } from "@apollo/protocol";
import type { StopHook } from "../stop-checks.js";
import { Agent, CUT_RECOVERY_MAX, CUT_RECOVERY_NOTE, MAX_ANSWER, MAX_TOOL_ROUNDS, toProviderMessages } from "../agent.js";
import { transcript } from "../memory.js";

const INTERJECTION = "<system-notice>\nUser interjection during work: priority; supersedes the prior instructions it conflicts with, and refines the rest. Preserve the active objective, its other constraints and completed work unless the owner cancels or replaces it. Answer status questions briefly, then continue authorized work.\n</system-notice>\n";
import { PluginRegistry } from "../plugins.js";
import { MAX_TOOL_OUTPUT, RpcError, Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const toolCall = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(input) });

const TOOLS: ToolDefinition[] = [
  { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
];

function setup(
  script: Script,
  opts: {
    tool?: (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult>;
    toolResult?: (id: string, result: ProviderToolResult) => Promise<void>;
    memory?: MemoryBackend;
    approvalTimeoutMs?: number;
    maxToolRounds?: number;
    dbPath?: string;
    stopHooks?: StopHook[];
  } = {},
) {
  const store = new Store(opts.dbPath ?? ":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: {
      id: "fake",
      version: "0.1.0",
      protocolVersion: 1,
      server: "server.js",
      permissions: [],
      contributes: { providers: ["fake"], tools: TOOLS, memory: opts.memory !== undefined },
    },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* script(req, requests.length - 1);
      },
      ...(opts.toolResult ? { toolResult: opts.toolResult } : {}),
    },
    runnerProvider: null,
    memory: opts.memory ?? null,
    callTool: (name, input, _ctx, _runner, _progress, signal) => (opts.tool ?? (async () => ({ output: "ok" })))(name, input, signal),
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
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs: opts.approvalTimeoutMs, maxToolRounds: opts.maxToolRounds, stopHooks: opts.stopHooks, stopHookTimeoutMs: 20 });
  const thread: Thread = {
    id: "th1",
    title: "t",
    projectRoot: "/home/u/proj",
    projectLabel: "proj",
    connectionId: "c1",
    model: "fake/test",
    mode: "normal",
    autonomy: "low",
    status: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  return { store, agent, requests, plugins };
}

/** Resolves with the next event of `type`. */
function next<T extends ApolloEvent["type"]>(store: Store, type: T): Promise<Extract<ApolloEvent, { type: T }>> {
  const { promise, resolve } = Promise.withResolvers<Extract<ApolloEvent, { type: T }>>();
  const off = store.onEvent((env) => {
    if (env.event.type !== type) return;
    off();
    resolve(env.event as Extract<ApolloEvent, { type: T }>);
  });
  return promise;
}

test("authorization continuity is in the normal prompt", async () => {
  const { store, agent, requests } = setup(() => [{ type: "text", text: "done" }, done()]);
  agent.prompt("th1", "implement the approved change");
  await agent.whenIdle("th1");
  assert.match(requests[0].messages[0].content, /Authorization and accepted decisions persist across turns and compaction/);
  // The shared identity keeps the whole request in view and treats feedback as cumulative, not as a replacement.
  assert.match(requests[0].messages[0].content, /Treat feedback as cumulative\. A correction refines earlier requirements/);
  assert.match(requests[0].messages[0].content, /Do straightforward work yourself/);
  assert.match(requests[0].messages[0].content, /plan mode and tool approval gates still apply/);
  store.close();
});

test("empty and reasoning-only responses recover without a user go-ahead", async () => {
  const { store, agent, requests } = setup((_r, n) => n === 0 ? [done()] : n === 1 ? [{ type: "reasoning", text: "thinking" }, done()] : [{ type: "text", text: "answer" }, done()]);
  agent.prompt("th1", "answer");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 3);
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  assert.match(requests[1].messages.at(-1)!.content, /returned no answer/);
  store.close();
});

test("empty recovery exhausts visibly and does not drain queued work", async () => {
  const { store, agent, requests } = setup(() => [done()]);
  agent.prompt("th1", "answer");
  agent.queue.add("th1", "later");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 3);
  assert.equal(store.snapshot("th1").turns[0].status, "error");
  assert.equal(store.requireThread("th1").queue?.length, 1);
  store.close();
});

test("a transient uncommitted response retries, but partial output never replays", async () => {
  for (const committed of [false, true]) {
    const { store, agent, requests } = setup((_r, n) => n === 0
      ? [...(committed ? [{ type: "text" as const, text: "partial" }] : []), { type: "error", retryable: true, message: "503 temporarily unavailable" }]
      : [{ type: "text", text: "recovered" }, done()]);
    agent.prompt("th1", "go");
    await agent.whenIdle("th1");
    assert.equal(requests.length, committed ? 1 : 2);
    assert.equal(store.snapshot("th1").turns[0].status, committed ? "error" : "completed");
    store.close();
  }
});

test("an in-stream tool side effect is not replayed after a transient error", async () => {
  let executions = 0;
  const { store, agent, requests } = setup(() => [
    { type: "tool_request", id: "side-effect", name: "read_file", arguments: "{}" },
    { type: "error", retryable: true, message: "503 unavailable" },
  ], { tool: async () => { executions++; return { output: "committed" }; }, toolResult: async () => {} });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.equal(executions, 1);
  assert.equal(requests.length, 1);
  assert.equal(store.snapshot("th1").turns[0].status, "error");
  store.close();
});

test("a model process killed from outside after tools ran continues the turn from the recorded results, never re-running them", async () => {
  let executions = 0;
  const { store, agent, requests } = setup((_r, n) => n === 0
    ? [{ type: "tool_request", id: "long-job", name: "read_file", arguments: "{}" }, { type: "error", retryable: true, message: "Claude Code failed: Claude Code process exited with code 143" }]
    : [{ type: "text", text: "picked up" }, done()],
  { tool: async () => { executions++; return { output: "batch done" }; }, toolResult: async () => {} });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.equal(executions, 1, "the tool ran once");
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), new RegExp(CUT_RECOVERY_NOTE.slice(0, 60)));
  assert.match(JSON.stringify(requests[1].messages), /batch done/);
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  assert.ok(store.snapshot("th1").items.some((i) => i.kind === "notice" && /continuing from the recorded tool results \(1\/2\)/.test(i.text)));
  store.close();
});

test("a process killed over and over ends the turn after the recovery limit", async () => {
  const { store, agent, requests } = setup(() => [
    { type: "tool_request", id: `t${Math.random()}`, name: "read_file", arguments: "{}" },
    { type: "error", retryable: true, message: "Claude Code failed: Claude Code process exited with code 143" },
  ], { tool: async () => ({ output: "ok" }), toolResult: async () => {} });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 1 + CUT_RECOVERY_MAX);
  assert.equal(store.snapshot("th1").turns[0].status, "error");
  store.close();
});

test("Stop during recovery backoff prevents all retries", async () => {
  const { store, agent, requests } = setup(() => [{ type: "error", retryable: true, message: "503 unavailable" }]);
  const off = store.onEvent(({ event }) => {
    if (event.type === "item/started" && event.item.kind === "notice" && event.item.text.includes("Retrying transient")) agent.abort("th1");
  });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  off();
  assert.equal(requests.length, 1);
  assert.equal(store.snapshot("th1").turns[0].status, "aborted");
  store.close();
});

test("unfinished current todos continue and a completed list settles", async () => {
  const { store, agent, requests } = setup((_r, n) => {
    if (n === 0) return [toolCall("todos", "todo", { op: "set", items: [{ text: "verify" }] }), done("tool_calls")];
    if (n === 1) return [{ type: "text", text: "I will verify next." }, done()];
    if (n === 2) return [toolCall("verified", "todo", { op: "update", id: "1", status: "done" }), done("tool_calls")];
    return [{ type: "text", text: "Verified." }, done()];
  });
  agent.prompt("th1", "implement and verify");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 4);
  assert.match(requests[2].messages.at(-1)!.content, /Unfinished work remains/);
  assert.equal(store.requireThread("th1").todos?.[0].status, "done");
  store.close();
});

test("todo reminders are bounded and never falsify completion", async () => {
  const { store, agent, requests } = setup((_r, n) => n === 0
    ? [toolCall("todos", "todo", { op: "set", items: [{ text: "verify" }] }), done("tool_calls")]
    : [{ type: "text", text: "No progress." }, done()]);
  agent.prompt("th1", "verify");
  await agent.whenIdle("th1");
  // One reminder; a reply with no new tool work after it ends the turn instead of nudging again.
  assert.equal(requests.length, 3);
  assert.equal(store.requireThread("th1").todos?.[0].status, "pending");
  // Checklist bookkeeping is not a model error: the turn ends normally, open and waiting on the owner.
  const turn = store.snapshot("th1").turns[0];
  assert.deepEqual([turn.status, turn.error], ["completed", null]);
  assert.ok(store.items("th1").some(it => it.kind === "notice" && it.level === "warning" && /1 of 1 checklist item\(s\) still open.*not marked done/.test(it.text)));
  assert.equal(settlements(store).at(-1)?.needsInput, true);
  store.close();
});

test("todo reminders continue only on progress, flag a stale checklist and stop at the cap without an error", async () => {
  const { store, agent, requests } = setup((_r, n) => n === 0
    ? [toolCall("todos", "todo", { op: "set", items: [{ text: "build" }, { text: "verify" }] }), done("tool_calls")]
    : n % 2 === 0 ? [toolCall(`work${n}`, "read_file", {}), done("tool_calls")]
    : [{ type: "text", text: "Progress made." }, done()]);
  agent.prompt("th1", "build and verify");
  await agent.whenIdle("th1");
  // Three reminders, each after new tool work, then the cap ends the turn.
  assert.equal(requests.length, 8);
  assert.match(requests[2].messages.at(-1)!.content, /Unfinished work remains on this turn's todo list \(1\/3 reminder\)\. Continue/);
  assert.match(requests[4].messages.at(-1)!.content, /\(2\/3 reminder\), and 1 tool call\(s\) ran after its last update\. Reconcile/);
  const turn = store.snapshot("th1").turns[0];
  assert.deepEqual([turn.status, turn.error], ["completed", null]);
  assert.ok(store.items("th1").some(it => it.kind === "notice" && it.level === "warning" && /after 3 reminders/.test(it.text)));
  assert.deepEqual(store.requireThread("th1").todos?.map(t => t.status), ["pending", "pending"]);
  store.close();
});

test("open todos while a detached agent works are waiting, not unfinished: no reminder, no error", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, agent, requests } = setup(async function* (req) {
    if (req.cacheKey !== "th1") { await gate.promise; yield { type: "text", text: "child result" }; yield done(); return; }
    const users = req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
    if (req.messages.some(m => m.role === "tool" && m.toolCallId === "finish")) { yield { type: "text", text: "Verified with the child result." }; yield done(); return; }
    if (users.includes("child result")) { yield toolCall("finish", "todo", { op: "update", id: "1", status: "done" }); yield done("tool_calls"); return; }
    if (!req.messages.some(m => m.role === "tool")) {
      yield toolCall("todos", "todo", { op: "set", items: [{ text: "merge child result" }] });
      yield toolCall("detach", "task", { task: "child work", detached: true });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "The child is still working." }; yield done();
  });
  const off = store.onEvent(({ event }) => { if (event.type === "turn/ended" && event.turn.threadId === "th1") gate.resolve(); });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "delegate and merge");
  await agent.whenIdle("th1");
  off();
  const first = store.snapshot("th1").turns[0];
  assert.deepEqual([first.status, first.error], ["completed", null]);
  const firstNotices = store.items("th1").filter(it => it.kind === "notice" && it.turnId === first.id).map(it => it.kind === "notice" ? it.text : "");
  assert.ok(!firstNotices.some(text => /Unfinished work remains/.test(text)));
  assert.ok(firstNotices.some(text => /while 1 agent\(s\) are still working/.test(text)));
  assert.equal(store.requireThread("th1").todos?.[0].status, "done");
  assert.ok(requests.filter(r => r.cacheKey === "th1").length >= 3);
  store.close();
});

test("a child that ends with open checklist items is reported as not finished", async () => {
  const { store, agent } = setup((req, n) => {
    if (req.cacheKey !== "th1") return req.messages.some(m => m.role === "tool")
      ? [{ type: "text", text: "Stopping here." }, done()]
      : [toolCall("child-todos", "todo", { op: "set", items: [{ text: "step one", status: "done" }, { text: "step two" }] }), done("tool_calls")];
    return n === 0 ? [toolCall("spawn", "task", { task: "two steps" }), done("tool_calls")] : [{ type: "text", text: "Reported." }, done()];
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "delegate");
  await agent.whenIdle("th1");
  const spawn = store.items("th1").find(it => it.kind === "tool_call" && it.toolCallId === "spawn");
  assert.ok(spawn?.kind === "tool_call");
  assert.match(spawn.output!, /Checklist left open: 1 of 2 item\(s\) not done \(2\. step two\)\. Open items are not finished work\./);
  store.close();
});

test("the unexpected-stop classifier is metered with only the usage its provider reported", async () => {
  const { store, agent } = setup((req) => req.messages[0].content.startsWith("Classify only")
    ? [{ type: "text", text: JSON.stringify({ decision: "stop", evidence: "", workId: "" }) }, { type: "done", finishReason: "stop", usage: { inputTokens: 120, outputTokens: 9, cacheReadTokens: 0 } }]
    : [{ type: "text", text: "I'll run the tests now." }, done()]);
  agent.prompt("th1", "run the tests");
  await agent.whenIdle("th1");
  const source = store.usageAnalytics("all").sources.find(s => s.source === "stop_check");
  assert.ok(source, "stop check recorded in the usage ledger");
  assert.deepEqual([source.requests, source.inputTokens, source.outputTokens, source.costUsd], [1, 120, 9, null]);
  store.close();
});

test("stale todos, questions and plan mode do not trigger work continuation", async () => {
  for (const boundary of ["stale", "question", "plan", "unanswered"]) {
    const { store, agent, requests } = setup((_r, n) => {
      if (boundary === "stale") return [{ type: "text", text: "hello" }, done()];
      if (n === 0) return [toolCall("todos", "todo", { op: "set", items: [{ text: "verify" }] }), done("tool_calls")];
      if (boundary === "unanswered" && n === 1) return [toolCall("ask", "ask_user", { question: "Which target?", options: ["a", "b"] }), done("tool_calls")];
      return [{ type: "text", text: boundary === "question" ? "Which target?" : "Waiting for the owner." }, done()];
    });
    if (boundary === "stale") store.updateThread("th1", { todos: [{ id: "1", text: "old", status: "pending" }] });
    if (boundary === "plan") store.updateThread("th1", { mode: "plan" });
    agent.prompt("th1", "go");
    // A question waits with no deadline: stopping the turn is what closes it unanswered.
    if (boundary === "unanswered") {
      await next(store, "question/requested");
      agent.abort("th1");
    }
    await agent.whenIdle("th1");
    assert.equal(requests.length, boundary === "stale" ? 1 : boundary === "unanswered" ? 2 : 2, boundary);
    store.close();
  }
});

test("task returns the child's settled follow-up answer through the real agent", async () => {
  let childRequests = 0;
  let parentRequests = 0;
  const { store, agent, requests } = setup(req => {
    if (req.cacheKey !== "th1") {
      childRequests++;
      if (childRequests === 1) {
        agent.queue.add(req.cacheKey!, "finish verification");
        return [{ type: "text", text: "interim progress" }, done()];
      }
      return [{ type: "text", text: "verified final child result" }, done()];
    }
    parentRequests++;
    return parentRequests === 1 ? [toolCall("child", "task", { task: "implement" }), done("tool_calls")] : [{ type: "text", text: "all verified" }, done()];
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "implement");
  await agent.whenIdle("th1");
  assert.equal(childRequests, 2);
  const result = store.items("th1").find(it => it.kind === "tool_call" && it.name === "task");
  assert.ok(result?.kind === "tool_call");
  assert.match(result.output!, /verified final child result/);
  assert.doesNotMatch(result.output!, /interim progress/);
  assert.equal(requests.length, 4);
  assert.equal(settlements(store).length, 1);
  assert.equal(settlements(store)[0].turn.threadId, "th1");
  store.close();
});

test("Stop racing turn completion prevents queue autoresume", async () => {
  const { store, agent, requests } = setup(() => [{ type: "text", text: "done" }, done()]);
  const off = store.onEvent(({ event }) => { if (event.type === "turn/ended") agent.abort("th1"); });
  agent.prompt("th1", "first");
  agent.queue.add("th1", "second");
  await agent.whenIdle("th1");
  off();
  assert.equal(requests.length, 1);
  assert.equal(store.requireThread("th1").queue?.length, 1);
  store.close();
});

test("provider-managed tool loops obey a finite execution budget", async () => {
  let executions = 0;
  const { store, agent } = setup(() => [
    { type: "tool_request", id: "one", name: "read_file", arguments: "{}" },
    { type: "tool_request", id: "two", name: "read_file", arguments: "{}" },
    { type: "tool_request", id: "three", name: "read_file", arguments: "{}" },
    done(),
  ], { maxToolRounds: 2, tool: async () => { executions++; return { output: "ok" }; }, toolResult: async () => {} });
  agent.prompt("th1", "go");
  agent.queue.add("th1", "later");
  await agent.whenIdle("th1");
  assert.equal(executions, 2);
  assert.equal(store.snapshot("th1").turns[0].status, "error");
  assert.equal(store.requireThread("th1").queue?.length, 1);
  store.close();
});

test("detached task delivery reaches the owner once before quiescence", async () => {
  const { store, agent, requests } = setup((req) => {
    const users = req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
    if (users.includes("child work")) return [{ type: "text", text: "child result" }, done()];
    if (!req.messages.some(m => m.role === "tool")) return [toolCall("detach", "task", { task: "child work", detached: true }), done("tool_calls")];
    return [{ type: "text", text: users.includes("child result") ? "verified result" : "Waiting on child." }, done()];
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "do parent work");
  await agent.whenIdle("th1");
  assert.equal(agent.ownerJobs.list("th1")[0].status, "acknowledged");
  assert.equal(settlements(store).length, 1);
  assert.equal(settlements(store)[0].needsInput, false);
  assert.equal(store.items("th1").filter(it => it.kind === "notice" && it.context?.source === "owner-job").length, 1);
  assert.ok(requests.some(req => req.messages.some(m => m.content.includes("child result"))));
  store.close();
});

test("explicit Stop cancels detached child and descendant work without delivery", async () => {
  const started = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.messages.some(m => m.role === "user" && m.content.includes("leaf work"))) {
      started.resolve();
      await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return;
    }
    if (req.messages.some(m => m.role === "user" && m.content.includes("child work"))) {
      yield toolCall("leaf", "task", { task: "leaf work", detached: true }); yield done("tool_calls"); return;
    }
    if (!req.messages.some(m => m.role === "tool")) {
      yield toolCall("child", "task", { task: "child work", detached: true }); yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Waiting." }; yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "do parent work");
  await started.promise;
  agent.abort("th1");
  await agent.whenIdle("th1");
  assert.equal(agent.ownerJobs.list("th1")[0].status, "cancelled");
  for (const t of store.listThreads()) assert.notEqual(t.status, "running");
  assert.equal(store.items("th1").filter(it => it.kind === "notice" && it.context?.source === "owner-job").length, 0);
  store.close();
});

test("a prose question no longer holds a detached result; Stop still invalidates a pending one", async () => {
  const release = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.messages.some(m => m.role === "user" && m.content.includes("child work"))) {
      await release.promise; yield { type: "text", text: "child result" }; yield done(); return;
    }
    if (!req.messages.some(m => m.role === "tool")) {
      yield toolCall("child", "task", { task: "child work", detached: true }); yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Which option?" }; yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "do parent work");
  // Owner can stop at its question while the independent producer finishes.
  await next(store, "turn/ended");
  release.resolve();
  await agent.whenIdle("th1");
  assert.equal(agent.ownerJobs.list("th1")[0].status, "acknowledged", "the result reaches the parent");
  assert.equal(store.snapshot("th1").turns.length, 2);
  store.close();
});

test("bounded stop hooks continue twice and cannot loop indefinitely", async () => {
  const { store, agent, requests } = setup(() => [{ type: "text", text: "status" }, done()], {
    stopHooks: [async () => ({ continue: true, reason: "Verified work remains." })],
  });
  agent.prompt("th1", "finish work");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 3);
  assert.equal(store.snapshot("th1").turns[0].status, "error");
  store.close();
});

test("stop hooks cannot override questions and timeout does not hang a turn", async () => {
  let hooks = 0;
  const first = setup(() => [{ type: "text", text: "Which option?" }, done()], {
    stopHooks: [async () => { hooks++; return { continue: true, reason: "work" }; }],
  });
  first.agent.prompt("th1", "work");
  await first.agent.whenIdle("th1");
  assert.equal(hooks, 0); first.store.close();
  const second = setup(() => [{ type: "text", text: "final" }, done()], { stopHooks: [() => new Promise(() => {})] });
  second.agent.prompt("th1", "work");
  await second.agent.whenIdle("th1");
  assert.ok(second.store.items("th1").some(i => i.kind === "notice" && i.text.includes("timed out")));
  second.store.close();
});

test("explicit immediate promise gets a validated bounded continuation without todos", async () => {
  let main = 0;
  const { store, agent, requests } = setup(req => {
    if (req.messages[0].content.startsWith("Classify only")) {
      const input = JSON.parse(req.messages[1].content);
      return [{ type: "text", text: JSON.stringify({ decision: "continue", evidence: input.finalText, workId: "current-request" }) }, done()];
    }
    return main++ === 0 ? [{ type: "text", text: "I'll inspect the file now." }, done()] : [{ type: "text", text: "Inspection complete." }, done()];
  });
  agent.prompt("th1", "inspect the file");
  await agent.whenIdle("th1");
  assert.equal(main, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].tools.length, 0);
  store.close();
});

test("mid-run todo bookkeeping appears after twelve completed mutating calls", async () => {
  let n = 0;
  const { store, agent, requests } = setup(() => {
    if (n++ === 0) return [toolCall("todo", "todo", { op: "set", items: [{ text: "finish work" }] }), done("tool_calls")];
    if (n <= 13) return [toolCall("write" + n, "bash", { command: "work" }), done("tool_calls")];
    return [{ type: "text", text: "Which next step?" }, done()];
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "finish work");
  await agent.whenIdle("th1");
  assert.ok(requests.at(-1)!.messages.some(m => m.content.includes("Reconcile this turn's todo")));
  store.close();
});

test("Stop aborts a pending stop hook without an automatic follow-up", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { store, agent, requests } = setup(() => [{ type: "text", text: "status" }, done()], {
    stopHooks: [async () => { started.resolve(); await release.promise; return { continue: true, reason: "old work" }; }],
  });
  agent.prompt("th1", "work");
  await started.promise;
  agent.abort("th1");
  release.resolve();
  await agent.whenIdle("th1");
  assert.equal(requests.length, 1);
  assert.equal(store.snapshot("th1").turns[0].status, "aborted");
  store.close();
});

test("steering invalidates a pending stop-hook decision", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { store, agent, requests } = setup((_req, n) => [{ type: "text", text: n === 0 ? "status" : "Which option?" }, done()], {
    stopHooks: [async () => { calls++; started.resolve(); await release.promise; return { continue: true, reason: "STALE HOOK" }; }],
  });
  agent.prompt("th1", "work");
  await started.promise;
  await agent.steer("th1", "different direction");
  release.resolve();
  await agent.whenIdle("th1");
  assert.equal(calls, 1);
  assert.equal(requests.length, 2);
  assert.ok(!requests[1].messages.some(m => m.content.includes("STALE HOOK")));
  store.close();
});

test("an in-stream promise after a completed side effect continues without replay", async () => {
  let effects = 0; let main = 0;
  const delivered = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.messages[0].content.startsWith("Classify only")) {
      const input = JSON.parse(req.messages[1].content);
      yield { type: "text", text: JSON.stringify({ decision: "continue", evidence: input.finalText, workId: "current-request" }) }; yield done(); return;
    }
    if (main++ === 0) {
      yield { type: "text", text: "Starting." };
      yield { type: "tool_request", id: "side-effect", name: "bash", arguments: "{}" };
      await delivered.promise;
      // Let the provider-result acknowledgement settle before sending a new action promise.
      await new Promise(resolve => setImmediate(resolve));
      yield { type: "text", text: "I'll verify the result now." }; yield done(); return;
    }
    yield { type: "text", text: "Verified." }; yield done();
  }, { tool: async () => { effects++; return { output: "side effect complete" }; }, toolResult: async () => { delivered.resolve(); } });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "perform and verify");
  await agent.whenIdle("th1");
  assert.equal(main, 2); assert.equal(effects, 1); store.close();
});

test("provider tool requests and commentary are drained while an earlier tool is pending", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const results = new Set<string>();
  const { store, agent } = setup(async function* () {
    yield { type: "tool_request", id: "slow", name: "bash", arguments: JSON.stringify({ command: "slow" }) };
    yield { type: "text", text: "Progress while slow work runs." };
    yield { type: "tool_request", id: "release", name: "bash", arguments: JSON.stringify({ command: "release" }) };
    await second.promise;
    yield { type: "text", text: "Both completed." }; yield done();
  }, {
    tool: async (_name, input) => {
      if ((input as { command: string }).command === "slow") { await first.promise; return { output: "slow complete" }; }
      assert.ok(store.items("th1").some(i => i.kind === "assistant_message" && i.text.includes("Progress while")));
      first.resolve(); return { output: "release complete" };
    },
    toolResult: async id => { results.add(id); if (results.size === 2) second.resolve(); },
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "parallel tools");
  const timeout = setTimeout(() => agent.abort("th1"), 500);
  await agent.whenIdle("th1"); clearTimeout(timeout);
  assert.deepEqual([...results].sort(), ["release", "slow"]);
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  const calls = store.items("th1").filter(i => i.kind === "tool_call");
  assert.equal(calls.length, 2);
  store.close();
});

test("Stop cancels all concurrent provider-managed tools with no late result delivery", async () => {
  const started = Promise.withResolvers<void>();
  let active = 0; let aborted = 0; let deliveries = 0;
  const { store, agent } = setup(async function* (req) {
    for (const id of ["one", "two"]) yield { type: "tool_request", id, name: "bash", arguments: "{}" };
    await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
  }, {
    tool: async (_name, _input, signal) => {
      active++; if (active === 2) started.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted++; resolve(); }, { once: true }));
      return { output: "late" };
    },
    toolResult: async () => { deliveries++; },
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "parallel tools");
  await started.promise;
  agent.abort("th1");
  await agent.whenIdle("th1");
  assert.equal(aborted, 2);
  assert.equal(deliveries, 0);
  assert.equal(store.snapshot("th1").turns[0].status, "aborted");
  store.close();
});

test("mid-run todo nudges also reach provider-managed tool results", async () => {
  const answers = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  let last = "";
  const { store, agent } = setup(async function* () {
    for (let i = 0; i < 13; i++) {
      const id = "call" + i;
      const answer = Promise.withResolvers<string>(); answers.set(id, answer);
      yield { type: "tool_request", id, name: i === 0 ? "todo" : "bash", arguments: JSON.stringify(i === 0 ? { op: "set", items: [{ text: "finish work" }] } : {}) };
      last = await answer.promise;
    }
    yield { type: "text", text: "Which next step?" }; yield done();
  }, { toolResult: async (id, result) => { answers.get(id)!.resolve(result.output); } });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "work");
  await agent.whenIdle("th1");
  assert.match(last, /Reconcile this turn's todo/);
  store.close();
});

test("a detached agent has its own thread and never holds its parent turn open", async () => {
  const release = Promise.withResolvers<void>();
  const childStarted = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.cacheKey !== "th1") {
      childStarted.resolve();
      await release.promise;
      yield { type: "text", text: "child finished" }; yield done(); return;
    }
    const messages = req.messages;
    const userIndex = messages.findLastIndex(m => m.role === "user");
    const users = messages.filter(m => m.role === "user").map(m => m.content).join("\n");
    const last = userIndex >= 0 ? String(messages[userIndex]!.content) : "";
    const toolForThisMessage = messages.slice(userIndex + 1).some(m => m.role === "tool");
    if (last.includes("A detached agent's result arrived")) { yield { type: "text", text: "The scout result is here." }; yield done(); return; }
    if (last === "complete child work" && !toolForThisMessage) {
      yield toolCall("spawn", "task", { task: "slow child", detached: true }); yield done("tool_calls"); return;
    }
    if (last === "owner is still here") { yield { type: "text", text: "Yes, I can keep working while the child runs." }; yield done(); return; }
    yield { type: "text", text: "The scout is running in its own thread; I can continue here." }; yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  try {
    const ended = next(store, "turn/ended");
    agent.prompt("th1", "complete child work");
    await ended;
    await childStarted.promise;
    const child = store.listThreads().find(t => t.lineageKind === "subagent");
    assert.ok(child, "the detached agent is a real thread");
    assert.equal(store.requireThread("th1").status, "idle", "the parent is available to the owner");
    assert.equal(agent.ownerJobs.list("th1")[0].status, "running");

    const ownerReply = next(store, "turn/ended");
    agent.prompt("th1", "owner is still here");
    await ownerReply;
    assert.ok(store.items("th1").some(i => i.kind === "assistant_message" && i.text.includes("keep working while the child runs")));

    release.resolve();
    await agent.whenIdle("th1");
    assert.equal(agent.ownerJobs.list("th1")[0].status, "acknowledged");
    assert.ok(store.items("th1").some(i => i.kind === "notice" && i.context?.source === "owner-job"));
  } finally {
    release.resolve();
    await agent.shutdown();
    store.close();
  }
});

test("a promise overlapping an active tool cannot trigger a replay continuation", async () => {
  let effects = 0; let classifiers = 0;
  const delivered = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.messages[0].content.startsWith("Classify only")) { classifiers++; yield { type: "text", text: "{}" }; yield done(); return; }
    yield { type: "tool_request", id: "work", name: "bash", arguments: "{}" };
    yield { type: "text", text: "I'll inspect the file now." };
    await delivered.promise; yield done();
  }, {
    tool: async () => { effects++; await new Promise(resolve => setTimeout(resolve, 10)); return { output: "inspected" }; },
    toolResult: async () => { delivered.resolve(); },
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "inspect the file");
  await agent.whenIdle("th1");
  assert.equal(effects, 1); assert.equal(classifiers, 0);
  store.close();
});

const settlements = (store: Store) => store.replay(0).events.flatMap(({ event }) => event.type === "run/settled" ? [event] : []);

test("main completion waits for queued input and emits only the last turn's settlement", async () => {
  const release = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (_req, n) {
    if (n === 1) await release.promise;
    yield { type: "text", text: n === 0 ? "intermediate reply" : "finished work" }; yield done();
  });
  agent.prompt("th1", "first");
  agent.queue.add("th1", "second");
  await next(store, "turn/ended");
  assert.equal(settlements(store).length, 0);
  release.resolve();
  await agent.whenIdle("th1");
  assert.equal(settlements(store).length, 1);
  assert.equal(settlements(store)[0].turn.id, store.snapshot("th1").turns.at(-1)!.id);
  assert.equal(settlements(store)[0].needsInput, false);
  store.close();
});

test("goal continuation does not alert until goal completion; a paused goal needs input", async () => {
  const { store, agent } = setup((_req, n) => n === 1
    ? [toolCall("goal-done", "goal", { op: "complete" }), done("tool_calls")]
    : [{ type: "text", text: n === 0 ? "progress" : "verified" }, done()]);
  store.updateThread("th1", { goal: { objective: "finish", status: "active", tokenBudget: null, tokensUsed: 0, createdAt: "2026-01-01" } });
  agent.prompt("th1", "go");
  await agent.whenIdle("th1");
  assert.equal(store.snapshot("th1").turns.length, 2);
  assert.equal(settlements(store).length, 1);
  assert.equal(settlements(store)[0].needsInput, false);
  store.updateThread("th1", { goal: { objective: "finish", status: "active", tokenBudget: 1, tokensUsed: 1, createdAt: "2026-01-01" } });
  agent.prompt("th1", "continue");
  await agent.whenIdle("th1");
  assert.equal(store.requireThread("th1").goal?.status, "paused");
  assert.equal(settlements(store).at(-1)!.needsInput, true);
  store.close();
});

test("questions while detached work runs alert as input, never completion or child settlement", async () => {
  const release = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.cacheKey !== "th1") { await release.promise; yield { type: "text", text: "child finished" }; yield done(); return; }
    if (!req.messages.some(m => m.role === "tool")) {
      yield toolCall("child", "task", { task: "child work", detached: true }); yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Which option?" }; yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  const settled = next(store, "run/settled");
  agent.prompt("th1", "go");
  assert.equal((await settled).needsInput, true);
  release.resolve();
  await agent.whenIdle("th1");
  assert.equal(settlements(store)[0].needsInput, true);
  assert.equal(agent.ownerJobs.list("th1")[0].status, "acknowledged", "the child's result is delivered");
  agent.abort("th1");
  store.close();
});

test("Stop at turn end keeps its interrupted outcome and cannot announce queued work complete", async () => {
  const { store, agent } = setup(() => [{ type: "text", text: "done" }, done()]);
  const off = store.onEvent(({ event }) => { if (event.type === "turn/ended") agent.abort("th1"); });
  agent.prompt("th1", "first");
  agent.queue.add("th1", "second");
  await agent.whenIdle("th1");
  off();
  assert.equal(settlements(store).length, 1);
  assert.equal(settlements(store)[0].turn.status, "aborted");
  assert.equal(store.requireThread("th1").queue?.length, 1);
  store.close();
});

test("vibe worker progress holds main completion until the director has consumed its result", async () => {
  const release = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.cacheKey !== "th1") await release.promise;
    yield { type: "text", text: req.cacheKey === "th1" ? "director result" : "worker result" }; yield done();
  });
  store.updateThread("th1", { vibe: { on: true } });
  const child = agent.vibe.spawn(store.requireThread("th1"), "fast", "worker task");
  agent.prompt("th1", "direct");
  await agent.whenIdle("th1");
  assert.equal(settlements(store).length, 0, "a busy worker can still resume the director");
  const settled = next(store, "run/settled");
  release.resolve();
  await agent.whenIdle(child.id);
  assert.equal((await settled).turn.threadId, "th1");
  await agent.whenIdle("th1");
  assert.equal(settlements(store).length, 1);
  assert.equal(store.snapshot("th1").turns.length, 2);
  store.close();
});

test("independent background children neither delay nor create a main-agent settlement", async () => {
  const { BackgroundJobs } = await import("../background-jobs.js");
  const release = Promise.withResolvers<void>();
  const childStarted = Promise.withResolvers<void>();
  const { store, agent } = setup(async function* (req) {
    if (req.cacheKey !== "th1") { childStarted.resolve(); await release.promise; }
    yield { type: "text", text: "done" }; yield done();
  });
  const jobs = new BackgroundJobs(store, agent);
  const job = jobs.start("assistant", "th1", { key: "independent", task: "separate task" });
  await childStarted.promise;
  agent.prompt("th1", "answer now");
  await agent.whenIdle("th1");
  assert.equal(settlements(store).length, 1);
  release.resolve();
  await agent.whenIdle(job.childThreadId);
  assert.equal(settlements(store).length, 1);
  jobs.close(); store.close();
});

for (const detached of [true, false]) {
  test(`sequential provider task calls ${detached ? "overlap detached children and deliver both durably" : "preserve blocking dependency order"}`, { timeout: 5000 }, async () => {
    const bothStarted = Promise.withResolvers<void>();
    const replies = new Map<string, ReturnType<typeof Promise.withResolvers<ProviderToolResult>>>();
    for (const id of ["first", "second"]) replies.set(id, Promise.withResolvers<ProviderToolResult>());
    const trace: string[] = [];
    const tickets: ProviderToolResult[] = [];
    let dispatched = false;
    const { store, agent } = setup(async function* (req) {
    const users = req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
      const child = users === "investigator first" ? "first" : users === "investigator second" ? "second" : null;
      if (child) {
        trace.push(`start:${child}`);
        if (trace.filter(e => e.startsWith("start:")).length === 2) bothStarted.resolve();
        // A blocking implementation cannot pass this barrier for detached dispatch.
        if (detached) await bothStarted.promise;
        trace.push(`complete:${child}`);
        yield { type: "text", text: `verified ${child} result` }; yield done(); return;
      }
      if (!dispatched) {
        dispatched = true;
        for (const id of ["first", "second"]) {
          yield { type: "tool_request", id, name: "task", arguments: JSON.stringify({ task: `investigator ${id}`, detached }) };
          // Model the strictest SDK schedule: no next MCP call until this result.
          tickets.push(await replies.get(id)!.promise);
          trace.push(`returned:${id}`);
        }
      }
      yield { type: "text", text: "Continuing authorized work." }; yield done();
    }, { toolResult: async (id, result) => { replies.get(id)!.resolve(result); } });
    store.updateThread("th1", { autonomy: "high" });
    try {
      agent.prompt("th1", "investigate independently");
      await agent.whenIdle("th1");
      assert.equal(tickets.length, 2);
      assert.ok(tickets.every(t => !t.isError));
      if (detached) {
        assert.ok(trace.indexOf("start:second") < trace.indexOf("complete:first"), JSON.stringify(trace));
        assert.ok(trace.indexOf("start:first") < trace.indexOf("complete:second"), JSON.stringify(trace));
        assert.ok(tickets.every(t => /Detached agent thread [0-9a-f-]+ is running/.test(t.output)));
        const jobs = agent.ownerJobs.list("th1");
        assert.equal(jobs.length, 2);
        assert.ok(jobs.every(j => j.status === "acknowledged"));
        const notices = store.items("th1").filter(it => it.kind === "notice" && it.context?.source === "owner-job");
        assert.equal(notices.length, 2);
        for (const id of ["first", "second"]) assert.equal(notices.filter(it => JSON.stringify(it).includes(`verified ${id} result`)).length, 1);
      } else {
        assert.ok(trace.indexOf("complete:first") < trace.indexOf("returned:first"), JSON.stringify(trace));
        assert.ok(trace.indexOf("returned:first") < trace.indexOf("start:second"), JSON.stringify(trace));
        assert.match(tickets[0].output, /verified first result/);
        assert.match(tickets[1].output, /verified second result/);
        assert.equal(agent.ownerJobs.list("th1").length, 0);
      }
    } finally {
      bothStarted.resolve();
      agent.abort("th1");
      await agent.whenIdle("th1");
      store.close();
    }
  });
}

test("a message sent while detached children run is answered at once, not after they finish", async () => {
  const release = Promise.withResolvers<void>();
  const { store, agent, requests } = setup(async function* (req) {
    const users = req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
    if (users.includes("slow scout")) { await release.promise; yield { type: "text", text: "scout result" }; yield done(); return; }
    if (!req.messages.some(m => m.role === "tool")) { yield toolCall("detach", "task", { task: "slow scout", detached: true }); yield done("tool_calls"); return; }
    yield { type: "text", text: users.includes("u fixing that?") ? "Yes, on it." : "Scouts running." };
    yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  agent.prompt("th1", "find options");
  // The reply ends and the turn waits on the scout.
  while (!store.items("th1").some(i => i.kind === "assistant_message" && i.text === "Scouts running.")) await new Promise(r => setTimeout(r, 5));
  await agent.steer("th1", "u fixing that?");
  while (!store.items("th1").some(i => i.kind === "assistant_message" && i.text === "Yes, on it.")) await new Promise(r => setTimeout(r, 5));
  assert.ok(!requests.some(r => r.messages.some(m => String(m.content).includes("scout result"))), "answered before the scout finished");
  release.resolve();
  await agent.whenIdle("th1");
  assert.ok(requests.some(r => r.messages.some(m => String(m.content).includes("scout result"))), "the scout's result still arrives");
  store.close();
});

test("sibling detached agents coalesce into one wrap-up turn anchored to the original owner request", async () => {
  const finishA = Promise.withResolvers<void>();
  const finishB = Promise.withResolvers<void>();
  const startedA = Promise.withResolvers<void>();
  const startedB = Promise.withResolvers<void>();
  const parentResumePrompts: string[] = [];
  const { store, agent } = setup(async function* (req) {
    const users = req.messages.filter(m => m.role === "user").map(m => String(m.content));
    const last = users.at(-1) ?? "";
    if (req.cacheKey !== "th1") {
      if (last.includes("speed work")) { startedA.resolve(); await finishA.promise; yield { type: "text", text: "speed done" }; yield done(); return; }
      if (last.includes("ui work")) { startedB.resolve(); await finishB.promise; yield { type: "text", text: "ui done" }; yield done(); return; }
    }
    const resumeMsg = users.find(u => u.includes("detached agents' results arrived"));
    if (resumeMsg) {
      parentResumePrompts.push(resumeMsg);
      yield { type: "text", text: "Combined summary of speed and UI." };
      yield done();
      return;
    }
    if (!req.messages.some(m => m.role === "tool")) {
      yield toolCall("sp1", "task", { task: "speed work", detached: true });
      yield toolCall("sp2", "task", { task: "ui work", detached: true });
      yield done("tool_calls");
      return;
    }
    yield { type: "text", text: "Both agents started." };
    yield done();
  });
  store.updateThread("th1", { autonomy: "high" });
  try {
    const firstTurnDone = next(store, "turn/ended");
    agent.prompt("th1", "Make Apollo 100x faster and polish the UI");
    await firstTurnDone;
    await Promise.all([startedA.promise, startedB.promise]);

    // Finish A while B is still running: parent must wait instead of waking on partial results.
    finishA.resolve();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(parentResumePrompts.length, 0, "does not wake before sibling finishes");
    assert.equal(store.snapshot("th1").turns.length, 1);

    // Finish B: parent wakes once with both results and the original owner request.
    finishB.resolve();
    await agent.whenIdle("th1");
    assert.equal(parentResumePrompts.length, 1, "coalesces both siblings into a single wrap-up turn");
    assert.match(parentResumePrompts[0]!, /2 detached agents' results arrived/);
    assert.match(parentResumePrompts[0]!, /end-to-end summary/i);
    assert.match(parentResumePrompts[0]!, /Original owner request: Make Apollo 100x faster and polish the UI/);
    const notices = store.items("th1").filter(it => it.kind === "notice" && it.context?.source === "owner-job");
    assert.equal(notices.length, 2);
    assert.equal(store.snapshot("th1").turns.length, 2);
  } finally {
    finishA.resolve();
    finishB.resolve();
    await agent.shutdown();
    store.close();
  }
});
