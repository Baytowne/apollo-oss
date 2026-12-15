import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner } from "@apollo/plugin-sdk";
import type { ModelRole, Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, input: unknown, live = false): ProviderEvent =>
  ({ type: live ? "tool_request" : "tool_call", id, name, arguments: JSON.stringify(input) });
type Script = (req: ProviderRequest, n: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;

function setup(script: Script, roles: ModelRole[] = [], approvalTimeoutMs = 1000, defaultAgentRole: string | null = null, applySettings?: (patch: unknown) => Promise<unknown>) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (result: ProviderToolResult) => void>();
  const result = (id: string): Promise<ProviderToolResult> => results.has(id)
    ? Promise.resolve(results.get(id)!)
    : new Promise(resolve => waiters.set(id, resolve));
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => ["one", "two"].map(name => ({ id: `fake/${name}`, provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] })),
      async *stream(req) { requests.push(req); yield* script(req, requests.length - 1); },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(value); waiters.delete(id); },
    },
    callTool: async () => { throw new Error("core tools must not reach a plugin"); },
    callRpc: async () => { throw new Error("core tools must not use owner RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry(); plugins.add(handle);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs, modelRoles: () => roles, defaultAgentRole: () => defaultAgentRole, applySettings });
  const at = new Date().toISOString();
  const thread: Thread = { id: "t", title: "parent", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  return {
    store, agent, plugins, requests, result,
    async close() { await agent.shutdown(); store.close(); },
  };
}
function tool(store: Store, threadId: string, id: string): ToolCallItem {
  const item = store.items(threadId).find(item => item.kind === "tool_call" && item.toolCallId === id);
  assert.ok(item?.kind === "tool_call", id);
  return item;
}
const output = (store: Store, threadId: string, id: string) => JSON.parse(tool(store, threadId, id).output!);
const held = (req: ProviderRequest) => new Promise<void>(resolve => {
  if (req.signal?.aborted) resolve();
  else req.signal?.addEventListener("abort", () => resolve(), { once: true });
});

test("runtime status reports actual active/last requests separately from owner edits for the next turn", { timeout: 5000 }, async () => {
  const f = setup(async function* (_req, n) {
    if (n === 0) {
      f.store.updateThread("t", { model: "fake/two", thinking: "low" });
      yield call("live", "runtime_status", {}, true);
      await f.result("live");
      yield call("ended", "runtime_status", {});
      yield done("tool_calls");
    } else { yield { type: "text", text: "Verified." }; yield done(); }
  });
  try {
    f.agent.prompt("t", "inspect runtime");
    await f.agent.whenIdle("t");
    const live = output(f.store, "t", "live");
    assert.deepEqual([live.activeRequest.model, live.activeRequest.thinking, live.activeRequest.endedAt], ["fake/one", "high", null]);
    assert.equal(live.lastRequest, null);
    assert.deepEqual(live.configuredNext, { model: "fake/two", thinking: "low", effort: "low", fallbackChain: [] });
    assert.equal(live.activeTurnId, f.store.snapshot("t").turns[0].id);
    assert.equal(live.status, "running");
    const ended = output(f.store, "t", "ended");
    assert.equal(ended.activeRequest, null);
    assert.deepEqual([ended.lastRequest.model, ended.lastRequest.thinking], ["fake/one", "high"]);
    assert.ok(ended.lastRequest.endedAt);
    assert.deepEqual(f.requests.map(r => [r.model, r.reasoningEffort]), [["fake/one", "high"], ["fake/one", "high"]]);
    assert.equal(tool(f.store, "t", "live").status, "completed");
    assert.ok(f.store.threadEvents("t").some(e => e.event.type === "item/completed" && e.event.item.id === tool(f.store, "t", "live").id));
  } finally { await f.close(); }
});

test("fallback runtime status reports the requested fallback without rewriting configured choices", { timeout: 5000 }, async () => {
  const f = setup(async function* (_req, n) {
    if (n === 0) { yield { type: "error", retryable: true, message: "503 temporarily unavailable" }; return; }
    yield call("fallback", "runtime_status", {}, true); await f.result("fallback");
    yield { type: "text", text: "Verified." }; yield done();
  });
  try {
    f.store.updateThread("t", { fallbackChain_v1: [{ model: "fake/two", thinking: "low" }] });
    f.agent.prompt("t", "inspect fallback");
    await f.agent.whenIdle("t");
    const status = output(f.store, "t", "fallback");
    assert.deepEqual([status.activeRequest.model, status.activeRequest.thinking], ["fake/two", "low"]);
    assert.deepEqual([status.lastRequest.model, status.lastRequest.thinking], ["fake/one", "high"]);
    assert.deepEqual(status.configuredNext, { model: "fake/one", thinking: "high", effort: "high", fallbackChain: [{ model: "fake/two", thinking: "low" }] });
  } finally { await f.close(); }
});

test("real child subtree and all cancellation settle detached producers while siblings and another parent remain independent", { timeout: 5000 }, async () => {
  const started = new Map(["a", "b", "foreign"].map(key => [key, Promise.withResolvers<void>()]));
  const aborted = new Set<string>();
  let foreignId = "";
  const f = setup(async function* (req) {
    const id = req.cacheKey!;
    const task = req.messages.find(m => m.role === "user")?.content ?? "";
    if (id === "t") {
      yield call("spawn-a", "task", { task: "branch a", title: "Branch A", detached: true }, true); await f.result("spawn-a");
      yield call("spawn-b", "task", { task: "branch b", title: "Branch B", detached: true }, true); await f.result("spawn-b");
      await Promise.all([...started.values()].map(gate => gate.promise));
      yield call("before", "subagents", {}, true); await f.result("before");
      const a = f.store.listThreads().find(t => t.title === "Branch A")!;
      yield call("foreign", "cancel_subagents", { threadId: foreignId }, true); await f.result("foreign");
      yield call("single", "cancel_subagents", { threadId: a.id }, true); await f.result("single");
      assert.ok(aborted.has("leaf a")); assert.ok(aborted.has("branch a"));
      assert.ok(!aborted.has("leaf b")); assert.ok(!aborted.has("branch b"));
      assert.ok(!aborted.has("leaf foreign"));
      yield call("middle", "subagents", {}, true); await f.result("middle");
      yield call("all", "cancel_subagents", { all: true }, true); await f.result("all");
      yield call("after", "subagents", { status: "all" }, true); await f.result("after");
      yield call("after-active", "subagents", {}, true); await f.result("after-active");
      yield { type: "text", text: "Stopped owned work." }; yield done();
    } else if (id === "other") {
      yield call("spawn-foreign", "task", { task: "leaf foreign", detached: true }, true); await f.result("spawn-foreign");
      await held(req);
    } else if (task.startsWith("branch ")) {
      const label = task.slice("branch ".length);
      yield call("leaf-" + label, "task", { task: "leaf " + label, detached: true }, true); await f.result("leaf-" + label);
      await held(req); aborted.add(task);
    } else {
      const label = task.slice("leaf ".length);
      if (label === "foreign") foreignId = id;
      started.get(label)!.resolve();
      await held(req); aborted.add(task);
    }
  });
  try {
    f.store.appendEvent({ type: "thread/created", thread: { ...f.store.requireThread("t"), id: "other", title: "other parent" } });
    f.agent.prompt("other", "foreign parent");
    f.agent.prompt("t", "own work");
    await f.agent.whenIdle("t");
    assert.equal(tool(f.store, "t", "foreign").status, "failed");
    assert.match(tool(f.store, "t", "foreign").output!, /not a descendant/);
    const before = output(f.store, "t", "before").children;
    assert.equal(before.length, 4);
    assert.ok(before.every((child: any) => child.activeRequest.model === "fake/one" && child.activeRequest.thinking === "high"));
    assert.deepEqual(before.filter((child: any) => child.parentThreadId === "t").map((child: any) => child.title).sort(), ["Branch A", "Branch B"]);
    assert.ok(before.some((child: any) => child.task === "leaf a"));
    const single = output(f.store, "t", "single").stopped;
    assert.equal(single.length, 2);
    assert.ok(single.every((child: any) => child.activeTurnId === null && child.lastTurn.status === "aborted"));
    const middle = output(f.store, "t", "middle").children;
    assert.ok(middle.filter((child: any) => child.task.endsWith("b")).every((child: any) => child.activeTurnId !== null));
    const after = output(f.store, "t", "after").children;
    assert.equal(after.length, 4);
    // The default view lists only current work, but still counts and names the finished children.
    const afterActive = output(f.store, "t", "after-active");
    assert.deepEqual([afterActive.children.length, afterActive.counts.total, afterActive.counts.finished, afterActive.recentFinished.length], [0, 4, 4, 3]);
    assert.ok(after.every((child: any) => child.activeTurnId === null && child.lastTurn.status === "aborted"));
    assert.ok(aborted.has("leaf b"));
    assert.ok(!aborted.has("leaf foreign"));
    assert.equal(f.store.requireThread(foreignId).status, "running");
    assert.equal(f.agent.ownerJobs.pending("t"), false);
    for (const child of after) assert.equal(f.agent.ownerJobs.pending(child.threadId), false);
    // Branch A's aborted result reached the parent with its next tool result; only B's delivery was still pending at "all".
    assert.deepEqual(f.agent.ownerJobs.list("t").map(job => job.status), ["acknowledged", "cancelled"]);
    assert.equal(f.agent.ownerJobs.list("other")[0].status, "running");
    assert.equal(f.store.items("t").filter(item => item.kind === "notice" && item.context?.source === "owner-job").length, 1);
  } finally { await f.close(); }
});

test("completed descendants report settled lifecycle, inherited settings and task without pending questions", { timeout: 5000 }, async () => {
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: "Child verified." }; yield done(); }
    else if (n === 0) { yield call("spawn", "task", { task: "bounded child", title: "Verifier" }); yield done("tool_calls"); }
    else if (!req.messages.some(m => m.role === "tool" && m.toolCallId === "list")) { yield call("list", "subagents", { status: "all" }); yield done("tool_calls"); }
    else if (!req.messages.some(m => m.role === "tool" && m.toolCallId === "inspect")) {
      const listed = JSON.parse(req.messages.find(m => m.role === "tool" && m.toolCallId === "list")!.content);
      yield call("inspect", "subagents", { threadId: listed.children[0].threadId }); yield done("tool_calls");
    }
    else { yield { type: "text", text: "Verified." }; yield done(); }
  });
  try {
    f.store.updateThread("t", { fallbackChain_v1: [{ model: "fake/two", thinking: "low" }] });
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const [child] = output(f.store, "t", "list").children;
    assert.deepEqual([child.title, child.task, child.state, child.lastTurn.status, child.activeRequest], ["Verifier", "bounded child", "idle", "completed", null]);
    assert.deepEqual(output(f.store, "t", "inspect").configuredNext, { model: "fake/one", thinking: "high", effort: "high", fallbackChain: [{ model: "fake/two", thinking: "low" }] });
    assert.deepEqual([child.lastRequest.model, child.lastRequest.thinking], ["fake/one", "high"]);
    assert.ok(!("questions" in child));
  } finally { await f.close(); }
});

test("runtime tools and guide follow deny policy, plan/vibe modes and depth limits; forged calls are denied", { timeout: 5000 }, async () => {
  for (const mode of ["deny", "plan", "vibe", "depth"] as const) {
    const f = setup((_req, n) => n === 0
      ? [call("cancel", "cancel_subagents", { all: true }), done("tool_calls")]
      : [{ type: "text", text: "Verified." }, done()]);
    try {
      if (mode === "deny") f.plugins.toolPolicy = { runtime_status: "deny", subagents: "deny", wait_subagent: "deny", cancel_subagents: "deny" };
      if (mode === "plan") f.store.updateThread("t", { mode: "plan" });
      if (mode === "vibe") f.store.updateThread("t", { vibe: { on: true } });
      if (mode === "depth") f.store.updateThread("t", { depth: 2, lineageKind: "subagent" });
      f.agent.prompt("t", "inspect tools");
      await f.agent.whenIdle("t");
      const names = f.requests[0].tools.map(t => t.name);
      const guide = f.requests[0].messages[0].content;
      if (mode === "deny") {
        assert.ok(!names.includes("runtime_status") && !names.includes("subagents") && !names.includes("wait_subagent"));
        assert.doesNotMatch(guide, /Runtime facts:|Child inspection:/);
      } else {
        assert.ok(names.includes("runtime_status") && names.includes("subagents"));
        if (mode === "vibe") assert.ok(!names.includes("wait_subagent"));
        else assert.ok(names.includes("wait_subagent"));
        assert.match(guide, /Runtime facts:|Child inspection:/);
      }
      if (mode !== "depth") {
        assert.ok(!names.includes("cancel_subagents"));
        assert.doesNotMatch(guide, /Child cancellation:/);
        assert.equal(tool(f.store, "t", "cancel").status, "denied");
      } else {
        assert.ok(names.includes("cancel_subagents"));
        assert.ok(!names.includes("task"));
        assert.match(guide, /Child cancellation:/);
        assert.equal(tool(f.store, "t", "cancel").status, "completed");
      }
    } finally { await f.close(); }
  }
});

test("child tools cannot read or answer a pending owner question or inspect ancestors/siblings/forks", { timeout: 5000 }, async () => {
  const question = Promise.withResolvers<string>();
  const childDone = Promise.withResolvers<void>();
  const f = setup(async function* (req, n) {
    if (req.cacheKey === "t") {
      if (n === 0) {
        yield call("child", "task", { task: "check isolation", detached: true }, true); await f.result("child");
        yield call("owner-question", "ask_user", { question: "PRIVATE OWNER QUESTION", options: ["Private first", "Private second"] }, true);
        await f.result("owner-question");
      }
      yield { type: "text", text: "Verified." }; yield done(); return;
    }
    const requestId = await question.promise;
    const own = f.store.requireThread(req.cacheKey!);
    f.store.appendEvent({ type: "thread/created", thread: { ...own, id: "sibling", title: "PRIVATE SIBLING" } });
    f.store.appendEvent({ type: "thread/created", thread: { ...own, id: "fork", title: "PRIVATE FORK", parentThreadId: own.id, lineageKind: "fork" } });
    assert.ok(!req.tools.some(tool => tool.name === "ask_user"));
    yield call("self", "runtime_status", {}, true); await f.result("self");
    yield call("forged-self", "runtime_status", { threadId: "t", requestId }, true); await f.result("forged-self");
    yield call("ancestor", "subagents", { threadId: "t" }, true); await f.result("ancestor");
    yield call("sibling", "subagents", { threadId: "sibling" }, true); await f.result("sibling");
    yield call("fork", "subagents", { threadId: "fork" }, true); await f.result("fork");
    yield call("cancel-ancestor", "cancel_subagents", { threadId: "t" }, true); await f.result("cancel-ancestor");
    yield call("child-question", "ask_user", { question: "child asks", options: ["yes", "no"] }, true); await f.result("child-question");
    childDone.resolve();
    yield { type: "text", text: "Isolation verified." }; yield done();
  });
  const off = f.store.onEvent(({ event }) => {
    if (event.type === "question/requested" && event.request.threadId === "t") question.resolve(event.request.requestId);
  });
  try {
    f.agent.prompt("t", "start isolated child");
    await childDone.promise;
    const child = f.store.listThreads().find(t => t.parentThreadId === "t" && t.id !== "sibling")!;
    const self = output(f.store, child.id, "self");
    assert.equal(self.threadId, child.id);
    assert.equal(self.task, "check isolation");
    assert.doesNotMatch(JSON.stringify(self), /PRIVATE OWNER|Private first|Private second|PRIVATE SIBLING|PRIVATE FORK/);
    for (const id of ["forged-self", "ancestor", "sibling", "fork", "cancel-ancestor"]) assert.equal(tool(f.store, child.id, id).status, "failed", id);
    assert.equal(tool(f.store, child.id, "child-question").status, "denied");
    assert.ok(!f.store.threadEvents(child.id).some(e => e.event.type === "question/requested"));
    // Only the owner path settles the still-pending question.
    f.agent.resolveQuestion("t", await question.promise, "Private first");
    await f.agent.whenIdle("t");
    assert.equal(tool(f.store, "t", "owner-question").output, "Private first");
  } finally { off(); await f.close(); }
});

test("invalid runtime selectors cannot mutate settings or cancel work; repeated all cancellation is harmless", { timeout: 5000 }, async () => {
  const invalid: [string, string, unknown][] = [
    ["bad-status", "runtime_status", { model: "fake/two" }],
    ["bad-list", "subagents", { threadId: 42 }],
    ["bad-list-owner", "subagents", { ownerId: "other" }],
    ["bad-list-status", "subagents", { status: "done" }],
    ["bad-list-limit", "subagents", { limit: 0 }],
    ["bad-list-cursor", "subagents", { cursor: "page-2" }],
    ["missing", "cancel_subagents", {}],
    ["false", "cancel_subagents", { all: false }],
    ["both", "cancel_subagents", { all: true, threadId: "t" }],
    ["wrong-type", "cancel_subagents", { all: "true" }],
    ["empty", "cancel_subagents", { threadId: " " }],
    ["self", "cancel_subagents", { threadId: "t" }],
    ["unknown", "cancel_subagents", { threadId: "missing" }],
    ["rpc", "cancel_subagents", { all: true, method: "thread/delete" }],
  ];
  const f = setup((_req, n) => n === 0 ? [
    ...invalid.map(([id, name, input]) => call(id, name, input)),
    call("all-first", "cancel_subagents", { all: true }),
    call("all-again", "cancel_subagents", { all: true }),
    done("tool_calls"),
  ] : [{ type: "text", text: "Verified." }, done()]);
  try {
    f.agent.prompt("t", "validate controls");
    await f.agent.whenIdle("t");
    for (const [id] of invalid) assert.equal(tool(f.store, "t", id).status, "failed", id);
    assert.deepEqual(output(f.store, "t", "all-first"), { stopped: [] });
    assert.deepEqual(output(f.store, "t", "all-again"), { stopped: [] });
    assert.equal(f.store.requireThread("t").model, "fake/one");
    assert.equal(f.store.requireThread("t").thinking, "high");
    assert.equal(f.store.listThreads().length, 1);
  } finally { await f.close(); }
});

test("cancellation respects explicit approval denial without cancelling an owner producer", { timeout: 5000 }, async () => {
  const f = setup((_req, n) => n === 0 ? [call("cancel", "cancel_subagents", { all: true }), done("tool_calls")] : [{ type: "text", text: "Which next step?" }, done()]);
  const release = Promise.withResolvers<void>();
  const off = f.store.onEvent(({ event }) => {
    if (event.type === "approval/requested") f.agent.resolveApproval("t", event.request.requestId, "deny", "Keep working");
  });
  try {
    f.plugins.toolPolicy = { cancel_subagents: "ask" };
    const id = f.agent.ownerJobs.start("t", "test-producer", async signal => {
      await Promise.race([release.promise, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
      return "producer result";
    });
    f.agent.prompt("t", "try cancellation");
    // whenIdle also waits for the independent producer, so observe the ended turn directly.
    await new Promise<void>(resolve => {
      const stop = f.store.onEvent(({ event }) => { if (event.type === "turn/ended" && event.turn.threadId === "t") { stop(); resolve(); } });
    });
    assert.equal(tool(f.store, "t", "cancel").status, "denied");
    assert.equal(f.agent.ownerJobs.list("t").find(job => job.id === id)!.status, "running");
    release.resolve();
    await f.agent.whenIdle("t");
  } finally { off(); release.resolve(); await f.close(); }
});

test("a role picks model and effort, omitted inherits, an unassigned or unrunnable role fails", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [
    { name: "fast_scout", description: "Searching and reading.", model: "fake/two", thinking: "low" },
    { name: "builder", description: "Implementing.", model: null, thinking: "auto" },
    { name: "gone", description: "Removed route.", model: "fake/missing", thinking: "auto" },
    { name: "too_hard", description: "Bad effort.", model: "fake/two", thinking: "max" },
  ];
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: `ran on ${req.model} ${req.reasoningEffort ?? "auto"}` }; yield done(); return; }
    if (n === 0) {
      yield call("scout", "task", { task: "search", title: "Search", role: "fast_scout" });
      yield call("same", "task", { task: "inherit", title: "Inherit" });
      yield call("unassigned", "task", { task: "x", role: "builder" });
      yield call("missing", "task", { task: "x", role: "gone" });
      yield call("effort", "task", { task: "x", role: "too_hard" });
      yield done("tool_calls");
    } else { yield { type: "text", text: "Done." }; yield done(); }
  }, roles);
  try {
    f.agent.prompt("t", "delegate by role");
    await f.agent.whenIdle("t");
    const task = f.requests[0]!.tools.find(t => t.name === "task")!;
    const props = task.inputSchema.properties as Record<string, { enum?: string[] }>;
    assert.deepEqual(props.role!.enum, ["fast_scout", "gone", "too_hard"], "only assigned roles are offered");
    assert.match(task.description, /fast_scout: Searching and reading\. \(fake\/two, low effort\)/);
    const children = f.store.listThreads().filter(t => t.parentThreadId === "t");
    const by = (title: string) => children.find(c => c.title === title)!;
    assert.deepEqual([by("Search").model, by("Search").thinking], ["fake/two", "low"]);
    assert.deepEqual([by("Inherit").model, by("Inherit").thinking], ["fake/one", "high"]);
    assert.deepEqual([by("Search").role, by("Inherit").role], ["fast_scout", undefined], "the role a child ran on is recorded; no role, none");
    assert.equal(children.length, 2, "invalid choices spawn nothing");
    assert.match(tool(f.store, "t", "scout").output!, /ran on fake\/two low/);
    assert.match(tool(f.store, "t", "unassigned").output!, /"builder" is not an assigned role; assigned roles: fast_scout, gone, too_hard/);
    assert.match(tool(f.store, "t", "missing").output!, /no provider offers right now/);
    assert.match(tool(f.store, "t", "effort").output!, /asks for max effort, which fake\/two does not offer/);
  } finally { await f.close(); }
});

test("an agent can name its own model and effort, with or without a default role, and bad choices spawn nothing", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [{ name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low" }];
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: `ran on ${req.model} ${req.reasoningEffort ?? "auto"}` }; yield done(); return; }
    if (n === 0) {
      yield call("chosen", "task", { task: "a", title: "Chosen", model: "fake/two", effort: "high" });
      yield call("plain", "task", { task: "b", title: "Plain", model: "fake/two" });
      yield call("both", "task", { task: "c", title: "Both", model: "fake/one", role: "fast_scout" });
      yield call("bad-role", "task", { task: "x", model: "fake/two", role: "ghost" });
      yield call("unknown", "task", { task: "x", model: "two" });
      yield call("nothing-near", "task", { task: "x", model: "fake/zzz" });
      yield call("bad-effort", "task", { task: "x", model: "fake/two", effort: "max" });
      yield call("lone-effort", "task", { task: "x", effort: "high" });
      yield call("all", "list_models", {});
      yield call("some", "list_models", { query: "TWO" });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Done." }; yield done();
  }, roles, 1000, "fast_scout");
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const props = f.requests[0]!.tools.find(t => t.name === "task")!.inputSchema.properties as Record<string, unknown>;
    assert.ok("model" in props && "effort" in props && "role" in props);
    const chosen = childOf(f, "Chosen"), plain = childOf(f, "Plain"), both = childOf(f, "Both");
    assert.deepEqual([chosen.model, chosen.thinking, chosen.role, chosen.task_v1!.roleSource, chosen.task_v1!.tools, chosen.task_v1!.requestLimit], ["fake/two", "high", undefined, "model", "all", 200], "the owner's default role does not override a named model");
    assert.equal(plain.thinking, "auto", "another model keeps its own default, not this chat's level");
    assert.ok((plain.fallbackChain_v1 ?? []).length === 0);
    assert.deepEqual([both.model, both.role, both.task_v1!.roleSource, both.task_v1!.tools, both.task_v1!.requestLimit], ["fake/one", "fast_scout", "call", "read_only", 100], "role + model keeps role profile and budget while overriding model");
    assert.match(tool(f.store, "t", "chosen").output!, /Role: none \(model named in the task call\); all tools; requests 1\/200/);
    assert.equal(f.store.listThreads().filter(t => t.parentThreadId === "t").length, 3, "invalid choices spawn nothing");
    assert.match(tool(f.store, "t", "bad-role").output!, /is not an assigned role/);
    assert.match(tool(f.store, "t", "unknown").output!, /"two" is not a model any provider offers right now; did you mean fake\/two\? list_models shows every id/);
    assert.match(tool(f.store, "t", "nothing-near").output!, /"fake\/zzz" is not a model any provider offers right now; list_models shows every id/);
    assert.match(tool(f.store, "t", "bad-effort").output!, /fake\/two does not offer max effort; it takes auto, low, high/);
    assert.match(tool(f.store, "t", "lone-effort").output!, /effort goes with model/);
    assert.deepEqual((output(f.store, "t", "all").models as { id: string }[]).map(m => m.id), ["fake/one", "fake/two"]);
    assert.deepEqual(output(f.store, "t", "some"), { total: 1, models: [{ id: "fake/two", name: null, provider: "fake", contextWindow: null, efforts: ["auto", "low", "high"] }] });
  } finally { await f.close(); }
});

test("with no role assigned the task tool offers no role and every child inherits", { timeout: 5000 }, async () => {
  const f = setup((_req, n) => n === 0 ? [done()] : [done()]);
  try {
    f.agent.prompt("t", "look");
    await f.agent.whenIdle("t");
    const task = f.requests[0]!.tools.find(t => t.name === "task")!;
    assert.ok(!("role" in (task.inputSchema.properties as Record<string, unknown>)));
  } finally { await f.close(); }
});

test("a role's fallbacks go to its subagent in order; a role without them drops the parent's; an unrunnable fallback is skipped loudly", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [
    { name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low", fallbacks: [{ model: "fake/one", thinking: "high" }] },
    { name: "plain", description: "No fallbacks.", model: "fake/two", thinking: "auto" },
    { name: "broken", description: "Bad fallback.", model: "fake/two", thinking: "auto", fallbacks: [{ model: "fake/gone" }, { model: "fake/one" }] },
  ];
  const saved = structuredClone(roles);
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: "ok" }; yield done(); return; }
    if (n === 0) {
      yield call("a", "task", { task: "x", title: "Scout", role: "fast_scout" });
      yield call("b", "task", { task: "x", title: "Plain", role: "plain" });
      yield call("c", "task", { task: "x", title: "Broken", role: "broken" });
      yield done("tool_calls");
    } else { yield { type: "text", text: "Done." }; yield done(); }
  }, roles);
  try {
    f.store.updateThread("t", { fallbackChain_v1: [{ model: "fake/two", thinking: "low" }] });
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const task = f.requests[0]!.tools.find(t => t.name === "task")!;
    assert.match(task.description, /fast_scout: Searching\. \(fake\/two, low effort, then fake\/one\)/);
    const children = f.store.listThreads().filter(t => t.parentThreadId === "t");
    const by = (title: string) => children.find(c => c.title === title)!;
    assert.deepEqual(by("Scout").fallbackChain_v1, [{ model: "fake/one", thinking: "high" }]);
    assert.deepEqual(by("Plain").fallbackChain_v1, [], "the parent's chain is not borrowed");
    // The primary runs; only the fallback no provider offers is dropped, for this task only, and the result says so.
    assert.deepEqual(by("Broken").fallbackChain_v1, [{ model: "fake/one" }]);
    assert.deepEqual(by("Broken").task_v1!.skippedFallbacks, ["fallback fake/gone skipped: not available now"]);
    assert.equal(tool(f.store, "t", "c").status, "completed");
    assert.match(tool(f.store, "t", "c").output!, /fallback fake\/gone skipped: not available now/);
    assert.deepEqual(roles, saved, "the owner's role is not changed");
  } finally { await f.close(); }
});

test("chats_list and chat_read show another chat's pending question and recent messages, read-only", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const other: Thread = { id: "ps5", title: "AnyPS5 Contributions", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/two", mode: "normal", autonomy: "high", status: "waiting_approval", createdAt: at, updatedAt: at, usage: null };
  const f = setup((_req, n) => n === 0
    ? [call("l", "chats_list", { query: "anyps5" }), call("r", "chat_read", { threadId: "ps5", limit: 2 }), call("bad", "chat_read", { threadId: "nope" }), done("tool_calls")]
    : [{ type: "text", text: "It wants a yes or no on posting the comment." }, done()]);
  try {
    f.store.appendEvent({ type: "thread/created", thread: other });
    const base = { threadId: "ps5", turnId: "pt", createdAt: at };
    f.store.appendEvent({ type: "turn/started", turn: { id: "pt", threadId: "ps5", index: 0, status: "running", startedAt: at, endedAt: null, error: null } });
    f.store.appendEvent({ type: "item/completed", item: { ...base, id: "u1", kind: "user_message", text: "do we need to do anything here" } });
    f.store.appendEvent({ type: "item/completed", item: { ...base, id: "x", kind: "reasoning", text: "secret thoughts", complete: true } });
    f.store.appendEvent({ type: "item/completed", item: { ...base, id: "a1", kind: "assistant_message", text: "Probably not; checking.", complete: true } });
    f.store.appendEvent({ type: "item/completed", item: { ...base, id: "a2", kind: "assistant_message", text: "Here is the comment: “Manual overlap check…”", complete: true } });
    f.store.appendEvent({ type: "question/requested", request: { ...base, id: "q1", kind: "question_request", requestId: "rq", question: "Post the overlap-check comment on #8610?", options: ["Yes", "No"], answer: null } });
    f.agent.prompt("t", "what is my any ps5 chat asking of me");
    await f.agent.whenIdle("t");
    const list = output(f.store, "t", "l");
    assert.deepEqual(list.chats.map((c: { threadId: string }) => c.threadId), ["ps5"]);
    assert.equal(list.chats[0].waitingOnOwner, true);
    assert.equal(list.chats[0].pendingQuestions[0].question, "Post the overlap-check comment on #8610?");
    const read = output(f.store, "t", "r");
    assert.deepEqual(read.pendingQuestions[0].options, ["Yes", "No"]);
    assert.deepEqual(read.messages.map((m: { text: string }) => m.text), ["Probably not; checking.", "Here is the comment: “Manual overlap check…”"]);
    assert.equal(read.messagesTotal, 3);
    assert.ok(!JSON.stringify(read).includes("secret thoughts"), "reasoning stays out");
    assert.match(tool(f.store, "t", "bad").output!, /no chat with id nope/);
    assert.equal(f.store.snapshot("ps5").pendingQuestions?.length, 1, "reading answers nothing");
    assert.ok(f.requests[0].tools.some(t => t.name === "chats_list" && t.tier === "read"));
    assert.match(f.requests[0].messages[0].content, /Other chats: chats_list/);
  } finally { await f.close(); }
});

test("chat_send delivers a labelled message to another chat, queues when it is busy, and stops chains after three hops", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const other: Thread = { id: "b", title: "Other chat", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/two", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  const f = setup((req, n) => {
    const last = String(req.messages.at(-1)?.content ?? "");
    if (n === 0) return [call("s1", "chat_send", { threadId: "b", text: "Please check the PR status." }), call("self", "chat_send", { threadId: "t", text: "x" }), done("tool_calls")];
    // Chat b's turn (hop 1) replies; its reply is hop 2 into t.
    if (req.model === "fake/two" && /hop 1\./.test(last)) return [call("r1", "chat_send", { threadId: "t", text: "Merged." }), done("tool_calls")];
    return [{ type: "text", text: "ok" }, done()];
  });
  try {
    f.store.appendEvent({ type: "thread/created", thread: other });
    f.agent.prompt("t", "ask the other chat");
    await f.agent.whenIdle("t");
    await f.agent.whenIdle("b");
    await f.agent.whenIdle("t");
    assert.match(tool(f.store, "t", "s1").output!, /Sent to "Other chat"/);
    assert.match(tool(f.store, "t", "self").output!, /that is this chat/);
    const inB = f.store.items("b").find(i => i.kind === "user_message");
    assert.ok(inB?.kind === "user_message" && inB.text.startsWith('[Message from Apollo chat "parent" (t), hop 1.') && inB.text.endsWith("Please check the PR status."));
    assert.equal(inB?.kind === "user_message" ? inB.source : null, "chat_send");
    assert.equal(inB?.kind === "user_message" ? inB.source : null, "chat_send");
    const back = f.store.items("t").filter(i => i.kind === "user_message").at(-1);
    assert.ok(back?.kind === "user_message" && /\(b\), hop 2\./.test(back.text) && back.text.endsWith("Merged."), "the reply came back as hop 2");
    assert.equal(tool(f.store, "t", "s1").tier, "write");
  } finally { await f.close(); }
});

test("chat_send refuses a chain past three hops outside the agent tree, but a parent and its workers keep waking each other", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const f = setup((req, n) => {
    if (n === 0) return [call("deep", "chat_send", { threadId: "b", text: "again" }), call("kid", "chat_send", { threadId: "kid", text: "hi" }), done("tool_calls")];
    // The worker's turn opened by that inject (hop 4) answers READY to its parent: same tree, so it is delivered.
    if (String(req.messages.at(-1)?.content ?? "").includes("hop 4.")) return [call("up", "chat_send", { threadId: "t", text: "READY kid R1" }), done("tool_calls")];
    return [{ type: "text", text: "ok" }, done()];
  });
  try {
    for (const t of [{ id: "b", parentThreadId: null }, { id: "kid", parentThreadId: "t", lineageKind: "subagent" as const }])
      f.store.appendEvent({ type: "thread/created", thread: { id: t.id, title: t.id, projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/two", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: t.parentThreadId, ...(t.lineageKind ? { lineageKind: t.lineageKind } : {}) } });
    f.agent.prompt("t", '[Message from Apollo chat "b" (b), hop 3. Not typed by the owner; reply with chat_send to b if a reply is needed.]\n\nkeep going');
    await f.agent.whenIdle("t");
    await f.agent.whenIdle("kid");
    await f.agent.whenIdle("t");
    assert.match(tool(f.store, "t", "deep").output!, /chains stop at 3 outside/);
    assert.equal(f.store.items("b").length, 0, "nothing was delivered outside the tree");
    assert.match(tool(f.store, "t", "kid").output!, /^(Sent to idle agent|Message queued)/, "an own worker is reachable at any hop");
    const inKid = f.store.items("kid").find(i => i.kind === "user_message");
    assert.ok(inKid?.kind === "user_message" && /hop 4\./.test(inKid.text), "the label still counts hops");
    assert.match(tool(f.store, "kid", "up").output!, /^Sent to "parent"/, "the worker's READY reaches its parent at hop 4");
    const ready = f.store.items("t").filter(i => i.kind === "user_message").at(-1);
    assert.ok(ready?.kind === "user_message" && ready.text.endsWith("READY kid R1"), "and it is the last message there");
  } finally { await f.close(); }
});

test("pause_subagent parks its own thread, inject_subagent queues, and resume_subagent continues it", { timeout: 5000 }, async () => {
  const childStarted = Promise.withResolvers<void>();
  let childRequests = 0;
  const f = setup(async function* (req) {
    const users = req.messages.filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content));
    const last = users.at(-1) ?? "";
    if (req.cacheKey === "child") {
      childRequests++;
      if (childRequests === 1) {
        childStarted.resolve();
        await new Promise<void>(resolve => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return;
      }
      if (last.includes("resume scout")) { yield { type: "text", text: "The injected instruction is complete." }; yield done(); return; }
      yield { type: "text", text: "The first task is complete." }; yield done(); return;
    }
    if (req.cacheKey !== "t") { yield { type: "text", text: "unexpected thread" }; yield done(); return; }
    const lastUserIndex = req.messages.findLastIndex(m => m.role === "user");
    if (req.messages.slice(lastUserIndex + 1).some(m => m.role === "tool")) { yield { type: "text", text: "Done." }; yield done(); return; }
    if (last === "pause scout") yield call("pause", "pause_subagent", { threadId: "child" });
    else if (last === "inspect paused scout") yield call("inspect", "subagents", { threadId: "child" });
    else if (last === "inject scout") yield call("inject", "inject_subagent", { threadId: "child", text: "resume scout" });
    else if (last === "resume scout") yield call("resume", "resume_subagent", { threadId: "child" });
    else yield { type: "text", text: "unknown" };
    yield done("tool_calls");
  });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Scout", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  try {
    f.agent.prompt("child", "initial scout task");
    await childStarted.promise;
    f.agent.prompt("t", "pause scout");
    await f.agent.whenIdle("t");
    const pauseTool = tool(f.store, "t", "pause");
    assert.match(pauseTool.output ?? "", /Paused agent/);
    f.agent.prompt("t", "inspect paused scout");
    await f.agent.whenIdle("t");
    assert.equal(output(f.store, "t", "inspect").agentPaused, true);
    // Clients see the parked agent: its turn is still open, so only the flag tells it from a working one.
    assert.deepEqual([f.store.requireThread("child").status, f.store.requireThread("child").agentPaused], ["running", true]);

    f.agent.prompt("t", "inject scout");
    await f.agent.whenIdle("t");
    assert.match(tool(f.store, "t", "inject").output ?? "", /queued for paused agent/);
    assert.equal(f.store.requireThread("child").queue?.length, 1);

    f.agent.prompt("t", "resume scout");
    await f.agent.whenIdle("t");
    await f.agent.whenIdle("child");
    assert.match(tool(f.store, "t", "resume").output ?? "", /Resumed agent/);
    const injected = f.store.items("child").filter(i => i.kind === "user_message").some(i => i.text.includes("resume scout"));
    assert.equal(injected, true, "queued injection runs in the child's own transcript");
    assert.equal(childRequests, 2, "the queued message joins the resumed turn's next request instead of waiting for the turn to end");
    assert.equal(f.store.requireThread("child").queue?.length ?? 0, 0);
    assert.equal(f.store.requireThread("child").agentPaused, false, "resume clears the published pause");
  } finally { await f.close(); }
});

test("a paused idle agent publishes its pause, and Stop clears it without starting a turn", { timeout: 5000 }, async () => {
  const f = setup(async function* (req) {
    const lastUserIndex = req.messages.findLastIndex(m => m.role === "user");
    if (req.messages.slice(lastUserIndex + 1).some(m => m.role === "tool")) { yield { type: "text", text: "Done." }; yield done(); return; }
    yield call("pause", "pause_subagent", { threadId: "child" });
    yield done("tool_calls");
  });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Scout", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  try {
    f.agent.prompt("t", "pause scout");
    await f.agent.whenIdle("t");
    assert.match(tool(f.store, "t", "pause").output ?? "", /Paused idle agent/);
    assert.deepEqual([f.store.requireThread("child").status, f.store.requireThread("child").agentPaused], ["idle", true]);
    assert.equal(f.store.requireThread("t").agentPaused, undefined, "the parent itself is not marked");
    f.agent.abort("child");
    assert.deepEqual([f.store.requireThread("child").status, f.store.requireThread("child").agentPaused], ["idle", false]);
    assert.equal(f.store.items("child").length, 0, "no turn was started");
  } finally { await f.close(); }
});

test("detached task returns a real child thread id immediately, separate from its job ticket", { timeout: 5000 }, async () => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const f = setup(async function* (req) {
    if (req.cacheKey !== "t") { started.resolve(); await release.promise; yield { type: "text", text: "child finished" }; yield done(); return; }
    if (!req.messages.some(m => m.role === "tool")) { yield call("detach", "task", { task: "slow scout", detached: true }); yield done("tool_calls"); return; }
    yield { type: "text", text: "I launched a scout." }; yield done();
  });
  try {
    const parentEnded = new Promise<void>(resolve => {
      f.store.onEvent(({ event }) => { if (event.type === "turn/ended" && event.turn.threadId === "t") resolve(); });
    });
    f.agent.prompt("t", "start scout");
    await parentEnded;
    await started.promise;
    const outputText = tool(f.store, "t", "detach").output ?? "";
    const m = /Detached agent thread ([0-9a-f-]{36}) is running \(job ([0-9a-f-]{36})\)/.exec(outputText);
    assert.ok(m, outputText);
    assert.notEqual(m[1], m[2], "agent thread id and OwnerJobs ticket id are distinct");
    assert.equal(f.store.getThread(m[1]!)?.lineageKind, "subagent");
    release.resolve();
    await f.agent.whenIdle("t");
  } finally { release.resolve(); await f.close(); }
});


test("a child agent can message its parent and the message appears in the parent's own thread", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") {
      if (!req.messages.some(m => m.role === "tool")) {
        yield call("reply", "chat_send", { threadId: "t", text: "The build is green." }); yield done("tool_calls"); return;
      }
      yield { type: "text", text: "Update sent." }; yield done(); return;
    }
    yield { type: "text", text: "I received the agent update." }; yield done();
  });
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Scout", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  try {
    f.agent.prompt("child", "investigate");
    await f.agent.whenIdle("child");
    await f.agent.whenIdle("t");
    const message = f.store.items("t").find(i => i.kind === "user_message" && i.text.includes("The build is green."));
    assert.ok(message?.kind === "user_message");
    assert.equal(message.source, "chat_send");
    assert.match(message.text, /^\[Message from Apollo chat "Scout" \(child\), hop 1\./);
    assert.match(message.text, /Not typed by the owner/);
    assert.ok(f.store.items("child").some(i => i.kind === "tool_call" && i.name === "chat_send" && i.status === "completed"));
  } finally { await f.close();  }
});


test("agents never wait on the owner: autonomy asks run, an owner 'ask' tool is refused with a note for the parent", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") {
      if (!req.messages.some(m => m.role === "tool")) { yield call("send", "chat_send", { threadId: "t", text: "Child update." }); yield call("stop", "cancel_subagents", { all: true }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Child work complete." }; yield done(); return;
    }
    yield { type: "text", text: "ok" }; yield done();
  });
  f.plugins.toolPolicy = { cancel_subagents: "ask" };
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Writer", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "off", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  let asked = false;
  const off = f.store.onEvent(({ event }) => { if (event.type === "approval/requested") asked = true; });
  try {
    f.agent.prompt("child", "send the update");
    await f.agent.whenIdle("child");
    assert.equal(asked, false, "no approval card in an agent thread");
    const stop = tool(f.store, "child", "stop");
    assert.equal(stop.status, "denied");
    assert.match(stop.output ?? "", /agents cannot ask\. Report it to the parent/);
    assert.equal(tool(f.store, "child", "send").status, "completed", "autonomy 'off' would ask; the agent's call runs instead");
  } finally { off(); await f.close(); }
});

test("pause parks before running tool calls already returned by the provider", { timeout: 5000 }, async () => {
  const childStarted = Promise.withResolvers<void>();
  let childCalls = 0;
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") {
      childCalls++;
      if (childCalls === 1) {
        childStarted.resolve();
        yield call("nested", "task", { task: "nested agent" });
        await new Promise<void>(resolve => {
          if (req.signal?.aborted) {  resolve(); }
          else req.signal?.addEventListener("abort", () => {  resolve(); }, { once: true });
        });
        return;
      }
      yield { type: "text", text: "Child turn complete." }; yield done(); return;
    }
    const lastUserIndex = req.messages.findLastIndex(m => m.role === "user");
    const last = lastUserIndex >= 0 ? req.messages[lastUserIndex]!.content : "";
    if (req.messages.slice(lastUserIndex + 1).some(m => m.role === "tool")) { yield { type: "text", text: "Parent done." }; yield done(); return; }
    if (last === "pause before tools") { yield call("pause", "pause_subagent", { threadId: "child" }); }
    else if (last === "resume tools") yield call("resume", "resume_subagent", { threadId: "child" });
    else { yield { type: "text", text: "Parent done." }; yield done(); return; }
    yield done("tool_calls");
  });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Planner", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  try {
    f.agent.prompt("child", "start and return a nested task call");
    await childStarted.promise;
    f.agent.prompt("t", "pause before tools");
    await f.agent.whenIdle("t");
    assert.equal(f.store.listThreads().filter(t => t.parentThreadId === "child").length, 0, "returned provider tools wait behind the pause");
    f.agent.prompt("t", "resume tools");
    await f.agent.whenIdle("t");
    await f.agent.whenIdle("child");
    assert.equal(f.store.listThreads().filter(t => t.parentThreadId === "child").length, 1, "the pending tool runs after resume");
    assert.ok(childCalls >= 2);
  } finally { await f.close();  }
});

test("a queued chat_send remains labelled as an agent message when the busy chat starts it", { timeout: 5000 }, async () => {
  const busyStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const other: Thread = { id: "b", title: "Busy chat", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/two", mode: "normal", autonomy: "high", status: "idle", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: null };
  const f = setup(async function* (req, n) {
    if (req.cacheKey === "b" && n === 0) {
      busyStarted.resolve();
      await release.promise;
      yield { type: "text", text: "Current work done." }; yield done(); return;
    }
    if (req.cacheKey === "t" && !req.messages.some(m => m.role === "tool")) {
      yield call("send", "chat_send", { threadId: "b", text: "Please inspect the test failure." }); yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Message received." }; yield done();
  });
  f.store.appendEvent({ type: "thread/created", thread: other });
  try {
    f.agent.prompt("b", "long current task");
    await busyStarted.promise;
    f.agent.prompt("t", "send to busy chat");
    await f.agent.whenIdle("t");
    const queued = f.store.requireThread("b").queue?.[0];
    assert.equal(queued?.source, "chat_send");
    assert.ok(queued?.text.includes("Please inspect the test failure."));
    release.resolve();
    await f.agent.whenIdle("b");
    const delivered = f.store.items("b").find(i => i.kind === "user_message" && i.text.includes("Please inspect the test failure."));
    assert.equal(delivered?.kind === "user_message" ? delivered.source : null, "chat_send");
    assert.match(delivered?.kind === "user_message" ? delivered.text : "", /Not typed by the owner/);
  } finally { release.resolve(); await f.close(); }
});

test("wait_subagent waits for its own agent thread and returns its last answer", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") { await new Promise(resolve => setTimeout(resolve, 20)); yield { type: "text", text: "Scout finished." }; yield done(); return; }
    if (!req.messages.some(m => m.role === "tool")) { yield call("wait", "wait_subagent", { threadId: "child", timeoutMs: 1000 }); yield done("tool_calls"); return; }
    yield { type: "text", text: "Wait result received." }; yield done();
  });
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Scout", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  try {
    f.agent.prompt("child", "scout task");
    f.agent.prompt("t", "wait for scout");
    await f.agent.whenIdle("t");
    const result = output(f.store, "t", "wait");
    assert.equal(result.state, "idle");
    assert.equal(result.lastMessage, "Scout finished.");
    assert.equal(f.store.requireThread("child").status, "idle");
  } finally { await f.close(); }
});

test("wait_subagent wakes when a running descendant reaches its pause boundary", { timeout: 5000 }, async () => {
  const childStarted = Promise.withResolvers<void>();
  const waitStarted = Promise.withResolvers<void>();
  const at = new Date().toISOString();
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") {
      childStarted.resolve();
      await new Promise<void>(resolve => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return;
    }
    if (!req.messages.some(m => m.role === "tool")) {
      yield call("wait", "wait_subagent", { threadId: "child", timeoutMs: 1000 });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "The scout is paused." }; yield done();
  });
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Scout", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent" } });
  const off = f.store.onEvent(({ event }) => {
    if (event.type === "item/started" && event.item.threadId === "t" && event.item.kind === "tool_call" && event.item.name === "wait_subagent") waitStarted.resolve();
  });
  try {
    f.agent.prompt("child", "long scout task");
    await childStarted.promise;
    f.agent.prompt("t", "wait for scout");
    await waitStarted.promise;
    const pause = (f.agent as any).controlSubagent(f.store.requireThread("t"), "pause_subagent", { threadId: "child" }) as Promise<{ output: string }>;
    await pause;
    await f.agent.whenIdle("t");
    assert.equal(output(f.store, "t", "wait").state, "paused");
    assert.equal(f.store.items("child").filter(i => i.kind === "tool_call").length, 0);
  } finally { off(); await f.close(); }
});

// ---------- Task budgets, scout tools and the default agent role ----------

const READ_ONLY_TOOLS = ["read_file", "browser_open"];
function withTools(f: ReturnType<typeof setup>) {
  const ran: string[] = [];
  f.plugins.add({
    manifest: { id: "tools", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [
      { name: "read_file", description: "Read.", tier: "read", inputSchema: { type: "object" } },
      { name: "write_file", description: "Write.", tier: "write", inputSchema: { type: "object" } },
      { name: "bash", description: "Shell.", tier: "exec", inputSchema: { type: "object" } },
      { name: "browser_open", description: "Open a page.", tier: "exec", inputSchema: { type: "object" } },
      { name: "mcp_call", description: "Call MCP.", tier: "exec", inputSchema: { type: "object" } },
    ] } },
    state: "active", error: null, runnerProvider: null, memory: null, provider: null,
    callTool: async (name: string) => { ran.push(name); return { output: `${name} ok` }; },
    callRpc: async () => ({}), stop: async () => {},
  } as unknown as PluginHandle);
  return ran;
}
const childOf = (f: ReturnType<typeof setup>, title: string) => f.store.listThreads().find(t => t.parentThreadId === "t" && t.title === title)!;
const lastUser = (req: ProviderRequest) => req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");

const childRequests = (f: ReturnType<typeof setup>, id: string) => f.requests.filter(r => r.cacheKey === id);
const everything = (req: ProviderRequest) => req.messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
/** Resolves once `ready()` holds, checked now and after every store event. */
function until(f: ReturnType<typeof setup>, ready: () => boolean): Promise<void> {
  return new Promise(resolve => {
    if (ready()) { resolve(); return; }
    const off = f.store.onEvent(() => { if (ready()) { off(); resolve(); } });
  });
}
const noticeTexts = (f: ReturnType<typeof setup>, id: string, level?: string) =>
  f.store.items(id).flatMap(it => it.kind === "notice" && (!level || it.level === level) ? [it.text] : []);

test("a stalled task child writes a checkpoint and is paused, not ended; the blocking call returns at once and resume_subagent continues it with a fresh tranche", { timeout: 5000 }, async () => {
  let parent = 0;
  let pausedState: unknown = null;
  const f = setup(function* (req, n) {
    if (req.cacheKey === "t") {
      parent++;
      if (parent === 1) { yield call("spawn", "task", { task: "keep looking", title: "Loop", maxRequests: 3 }); yield done("tool_calls"); return; }
      const child = childOf(f, "Loop");
      if (parent === 2) {
        const c = f.store.requireThread(child.id);
        pausedState = [c.status, c.agentPaused, c.task_v1?.budgetPaused, f.agent.budgetParked(child.id)];
        yield call("list", "subagents", {}); yield done("tool_calls"); return;
      }
      if (parent === 3) { yield call("resume", "resume_subagent", { threadId: child.id }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    if (everything(req).includes("Resumed after a budget pause")) { yield { type: "text", text: "Finished after resume." }; yield done(); return; }
    if (lastUser(req).includes("Write a checkpoint now")) { yield { type: "text", text: "Checkpoint: found A and B. Next: check C by reading c.ts." }; yield call(`late${n}`, "runtime_status", {}); yield done("tool_calls"); return; }
    yield call(`c${n}`, "runtime_status", {}); yield done("tool_calls");
  });
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const child = childOf(f, "Loop");
    await f.agent.whenIdle(child.id);
    await f.agent.whenIdle("t");
    const reqs = childRequests(f, child.id);
    assert.equal(reqs.length, 5, "three requests, one checkpoint, one after the resume");
    assert.ok(!reqs.some(r => /Wrap up|final report/.test(everything(r))), "no wrap-up or final-report text");
    assert.match(lastUser(reqs[3]!), /\[budget notice\] This agent is being paused at 3 model requests \(no progress: no file edits, finished todos or new distinct calls\)\. Do not call more tools; they will not run\. Write a checkpoint now: what is done, what is next, and the exact next step\./);
    const out = tool(f.store, "t", "spawn");
    assert.equal(out.status, "completed", "a budget pause is not a failure");
    assert.match(out.output!, /^Subagent thread \S+ paused: Paused at budget \(4 requests; stalled: no file edits, finished todos or new distinct calls\)\. Resume with resume_subagent or inject_subagent 'continue'\.\n/);
    assert.match(out.output!, /Role: none \(no role; this chat's model\); all tools; requests 4\/3 \(paused at budget\)/);
    assert.match(out.output!, /Checkpoint: found A and B\. Next: check C/);
    assert.ok(!f.store.items(child.id).some(it => it.kind === "tool_call" && it.toolCallId.startsWith("late")), "the checkpoint's tool calls never run");
    assert.deepEqual(pausedState, ["running", true, true, true], "parked: the turn is open, the thread paused and budget-paused");
    const [listed] = output(f.store, "t", "list").children;
    assert.deepEqual([listed.state, listed.taskLaunch.budgetStopped, listed.taskLaunch.requests], ["paused", true, "4/3"]);
    assert.ok(noticeTexts(f, child.id, "warning").some(t => t === "Request budget reached at 3 requests (stalled: no file edits, finished todos or new distinct calls); asking the agent for a checkpoint, then pausing it."));
    assert.ok(noticeTexts(f, child.id, "warning").some(t => t.startsWith("Paused at budget (4 requests;")));
    // resume_subagent: the same turn continues with its history and a fresh tranche.
    assert.match(tool(f.store, "t", "resume").output!, /from its budget pause with a fresh request tranche; it continues from its checkpoint with its full context/);
    const resumed = reqs[4]!;
    assert.match(everything(resumed), /Checkpoint: found A and B/, "the resumed request keeps the thread's history");
    assert.ok(resumed.messages.filter(m => m.role === "tool").length >= 3, "earlier tool results are still there");
    assert.match(everything(resumed), /\[budget notice\] Resumed after a budget pause with a fresh tranche of 3 model requests\. Continue from your checkpoint's exact next step; do not redo finished work\./);
    assert.equal(f.store.snapshot(child.id).turns.length, 1, "the same turn continued");
    assert.equal(f.store.snapshot(child.id).turns[0]!.status, "completed");
    assert.ok(noticeTexts(f, child.id, "info").includes("Resumed after the budget pause with a fresh tranche of 3 requests (allowance 7; up to 2000 more this turn)."));
    const after = f.store.requireThread(child.id);
    assert.deepEqual([after.task_v1!.requestsUsed, after.task_v1!.requestAllowance, after.task_v1!.budgetStopped, after.task_v1!.budgetPaused, after.agentPaused], [5, 7, false, undefined, false]);
    assert.ok(f.store.items("t").some(it => it.kind === "user_message" && it.text.includes("finished. This is its result") && it.text.includes("Finished after resume.")), "the resumed turn's answer is relayed to the parent");
    assert.equal(f.store.getThread("t")!.task_v1, undefined, "owner chats keep their old limit");
  } finally { await f.close(); }
});

test("a task child making progress gets another tranche silently, with one owner notice", { timeout: 5000 }, async () => {
  let parent = 0;
  const f = setup(function* (req, n) {
    if (req.cacheKey === "t") {
      if (parent++ === 0) { yield call("spawn", "task", { task: "read the files", title: "Reader", maxRequests: 3 }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    const reads = req.messages.filter(m => m.role === "tool").length;
    if (reads >= 5) { yield { type: "text", text: "Read all five files." }; yield done(); return; }
    yield call(`r${n}`, "read_file", { path: `src/file${reads}.ts` }); yield done("tool_calls");
  });
  withTools(f);
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const child = childOf(f, "Reader");
    const reqs = childRequests(f, child.id);
    assert.equal(reqs.length, 6, "past the first tranche of 3 without stopping");
    assert.ok(!reqs.some(r => everything(r).includes("[budget notice]")), "the agent is told nothing about the extension");
    assert.deepEqual(noticeTexts(f, child.id).filter(t => /budget|Budget/.test(t)), ["Budget extended to 6 (agent is making progress: 3 distinct successful calls out of 3)."]);
    const out = tool(f.store, "t", "spawn");
    assert.equal(out.status, "completed");
    assert.match(out.output!, /^Subagent thread \S+ completed\.\n/);
    assert.match(out.output!, /requests 6\/6 \(extended from 3; ceiling 2000\)/);
    assert.match(out.output!, /Read all five files\./);
    const info = f.store.requireThread(child.id).task_v1!;
    assert.deepEqual([info.requestsUsed, info.requestLimit, info.requestAllowance, info.requestCeiling, info.budgetStopped, info.budgetPaused], [6, 3, 6, 2000, false, undefined]);
  } finally { await f.close(); }
});

test("in a provider's own tool loop each call counts; a stalled tranche refuses further calls, asks for a checkpoint and pauses", { timeout: 5000 }, async () => {
  let parent = 0;
  const f = setup(async function* (req) {
    if (req.cacheKey === "t") {
      if (parent++ === 0) { yield call("spawn", "task", { task: "dig", title: "Stream", maxRequests: 3 }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    for (let i = 0; ; i++) {
      yield call(`s${i}`, "runtime_status", {}, true);
      const r = await f.result(`s${i}`);
      if (r.output.includes("write a checkpoint now")) { yield { type: "text", text: "Checkpoint from stream." }; yield done(); return; }
    }
  });
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const child = childOf(f, "Stream");
    const out = tool(f.store, "t", "spawn").output!;
    assert.match(out, /paused: Paused at budget \(3 requests; stalled: no file edits, finished todos or new distinct calls\)\. Resume with resume_subagent or inject_subagent 'continue'\./);
    assert.match(out, /Checkpoint from stream\./);
    const cards = f.store.items(child.id).filter((it): it is ToolCallItem => it.kind === "tool_call");
    assert.deepEqual(cards.map(c => c.status), ["completed", "completed", "denied"]);
    assert.equal(cards[2]!.output, "Not run: this agent is being paused at its request budget. Stop calling tools and write a checkpoint now: what is done, what is next, and the exact next step.");
    assert.deepEqual([f.store.requireThread(child.id).agentPaused, f.store.requireThread(child.id).task_v1!.budgetPaused], [true, true]);
    // Refused calls do not count, and no further call is admitted while paused (countInStreamCall).
    assert.equal(f.store.requireThread(child.id).task_v1!.requestsUsed, 3);
  } finally { await f.close(); }
});

test("a provider loop that ignores the budget refusal is cut off after a few refused calls, then paused", { timeout: 5000 }, async () => {
  let parent = 0;
  const f = setup(async function* (req) {
    if (req.cacheKey === "t") {
      if (parent++ === 0) { yield call("spawn", "task", { task: "dig", title: "Stubborn", maxRequests: 1 }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    yield { type: "text", text: "Started digging." };
    for (let i = 0; ; i++) { yield call(`s${i}`, "runtime_status", {}, true); await f.result(`s${i}`); }
  });
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const child = childOf(f, "Stubborn");
    assert.match(tool(f.store, "t", "spawn").output!, /paused: Paused at budget \(1 requests; stalled: no tool calls\)/);
    const cards = f.store.items(child.id).filter((it): it is ToolCallItem => it.kind === "tool_call");
    assert.equal(cards.filter(c => c.status === "denied").length, 5);
    assert.equal(cards.filter(c => c.status === "completed").length, 0);
  } finally { await f.close(); }
});

test("repeated identical failing calls: one stall warning, a checkpoint and a pause delivered to a detached parent; inject_subagent 'continue' resumes with a fresh tranche", { timeout: 5000 }, async () => {
  let parent = 0;
  let injected = false;
  const results: string[] = [];
  const f = setup(async function* (req) {
    if (req.cacheKey === "t") {
      if (parent++ === 0) { yield call("spawn", "task", { task: "fix it", title: "Stuck", maxRequests: 10, detached: true }); yield done("tool_calls"); return; }
      if (!injected && everything(req).includes("paused: Paused at budget")) {
        injected = true;
        yield call("inject", "inject_subagent", { threadId: childOf(f, "Stuck").id, text: "continue" }); yield done("tool_calls"); return;
      }
      yield { type: "text", text: "ok" }; yield done(); return;
    }
    if (lastUser(req).includes("continue")) { yield { type: "text", text: "Resumed and done." }; yield done(); return; }
    for (let i = 0; ; i++) {
      yield call(`s${i}`, "nope", { x: 1 }, true);
      const r = await f.result(`s${i}`);
      results.push(r.output);
      if (r.output.includes("write a checkpoint now")) { yield { type: "text", text: "Checkpoint: nope keeps failing. Next: use yes instead." }; yield done(); return; }
    }
  });
  try {
    f.agent.prompt("t", "delegate");
    await until(f, () => f.store.items("t").some(it => it.kind === "user_message" && it.text.includes("Resumed and done.")));
    await f.agent.whenIdle("t");
    const child = childOf(f, "Stuck");
    const warned = results.filter(r => r.includes("[budget notice]"));
    assert.equal(warned.length, 1, "one warning, and only because the coming stop is certain");
    assert.match(warned[0]!, /This agent has used 9 model requests and this stretch of work shows no progress \(the same nope call 8 times\)\. At 10 it will be paused and asked for a checkpoint unless that changes/);
    assert.ok(!results.some(r => /Wrap up/.test(r)));
    const delivered = f.store.items("t").find(it => it.kind === "notice" && it.text.includes("paused: Paused at budget"));
    assert.ok(delivered?.kind === "notice");
    assert.match(delivered.text, /Agent thread \S+ paused: Paused at budget \(10 requests; stalled: the same nope call 9 times\)\. Resume with resume_subagent or inject_subagent 'continue'\./);
    assert.match(delivered.text, /requests 10\/10 \(paused at budget\)/);
    assert.match(delivered.text, /Checkpoint: nope keeps failing\. Next: use yes instead\./);
    assert.match(tool(f.store, "t", "inject").output!, /^Sent to budget-paused agent "Stuck"; it resumed with a fresh request tranche and gets the message at its next model request, with its full context\.$/);
    const reqs = childRequests(f, child.id);
    assert.equal(reqs.length, 2, "the stalled stream, then one request after the resume");
    assert.match(everything(reqs[1]!), /Checkpoint: nope keeps failing/, "history kept, no re-briefing");
    assert.equal(f.store.snapshot(child.id).turns.length, 1, "the parked turn continued");
    const info = f.store.requireThread(child.id).task_v1!;
    assert.deepEqual([info.requestsUsed, info.requestAllowance, info.budgetPaused, f.store.requireThread(child.id).agentPaused], [11, 20, undefined, false]);
  } finally { await f.close(); }
});

test("a child that keeps making progress is extended up to the ceiling, warned once before it, then paused there", { timeout: 30000 }, async () => {
  let parent = 0;
  const warnings: string[] = [];
  const f = setup(async function* (req) {
    if (req.cacheKey === "t") {
      if (parent++ === 0) { yield call("spawn", "task", { task: "read everything", title: "Long", maxRequests: 500 }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    for (let i = 0; ; i++) {
      yield call(`r${i}`, "read_file", { path: `src/f${i}.ts` }, true);
      const r = await f.result(`r${i}`);
      if (r.output.includes("[budget notice]")) warnings.push(r.output);
      if (r.output.includes("write a checkpoint now")) { yield { type: "text", text: "Checkpoint at the ceiling." }; yield done(); return; }
    }
  });
  withTools(f);
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const child = childOf(f, "Long");
    assert.deepEqual(noticeTexts(f, child.id, "info").filter(t => t.startsWith("Budget extended")), [
      "Budget extended to 1000 (agent is making progress: 499 distinct successful calls out of 499).",
      "Budget extended to 1500 (agent is making progress: 500 distinct successful calls out of 500).",
      "Budget extended to 2000 (agent is making progress: 500 distinct successful calls out of 500).",
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /This agent has used 1950 of the 2000 model requests one turn may use\. At 2000 it will be paused and asked for a checkpoint/);
    const out = tool(f.store, "t", "spawn").output!;
    assert.match(out, /paused: Paused at budget \(2000 requests; ceiling reached\)\. Resume with resume_subagent or inject_subagent 'continue'\./);
    assert.match(out, /requests 2000\/2000 \(extended from 500; ceiling 2000\) \(paused at budget\)/);
    assert.match(out, /Checkpoint at the ceiling\./);
  } finally { await f.close(); }
});

test("resume_subagent continues a budget-paused agent whose parked turn a restart ended, in a new turn with its history", { timeout: 5000 }, async () => {
  let parent = 0;
  const f = setup(function* (req) {
    if (req.cacheKey === "child") { yield { type: "text", text: "Continuing from the checkpoint." }; yield done(); return; }
    parent++;
    if (parent === 1) { yield call("resume", "resume_subagent", { threadId: "child" }); yield done("tool_calls"); return; }
    if (parent === 2) { yield call("again", "resume_subagent", { threadId: "child" }); yield done("tool_calls"); return; }
    yield { type: "text", text: "ok" }; yield done();
  });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "Worker", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent",
    task_v1: { roleSource: "inherited", tools: "all", requestLimit: 200, requestsUsed: 400, requestAllowance: 400, budgetStopped: true, budgetPaused: true, budgetPauseReason: "stalled: the same bash call 90 times" } } });
  try {
    f.agent.prompt("t", "resume it");
    await until(f, () => f.store.snapshot("child").turns.some(t => t.status === "completed"));
    await f.agent.whenIdle("child");
    await f.agent.whenIdle("t");
    assert.match(tool(f.store, "t", "resume").output!, /^Resumed budget-paused agent "Worker" in a new turn with a fresh request tranche; it continues from its checkpoint with its thread's history\.$/);
    assert.match(tool(f.store, "t", "again").output!, /is not paused/);
    const [req] = childRequests(f, "child");
    assert.match(everything(req!), /You were paused at your request budget and are now resumed in a new turn with a fresh tranche\. Continue from your checkpoint's exact next step/);
    const info = f.store.requireThread("child").task_v1!;
    assert.deepEqual([info.budgetPaused, info.budgetStopped, info.requestsUsed, info.requestAllowance], [undefined, false, 1, 200]);
  } finally { await f.close(); }
});

test("maxRequests is bounded to 1..500 and budgets default to 100 for fast_scout and 200 otherwise", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [
    { name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low" },
    { name: "builder", description: "Building.", model: "fake/two", thinking: "low" },
  ];
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: "ok" }; yield done(); return; }
    if (n === 0) {
      for (const [id, max] of [["zero", 0], ["big", 501], ["frac", 1.5], ["text", "9"]] as const) yield call(id, "task", { task: "x", maxRequests: max });
      yield call("scout", "task", { task: "x", title: "Scout", role: "fast_scout" });
      yield call("build", "task", { task: "x", title: "Build", role: "builder" });
      yield call("own", "task", { task: "x", title: "Own", role: "fast_scout", maxRequests: 7 });
      yield done("tool_calls");
    } else { yield { type: "text", text: "Done." }; yield done(); }
  }, roles);
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    for (const id of ["zero", "big", "frac", "text"]) assert.match(tool(f.store, "t", id).output!, /maxRequests must be an integer from 1 to 500/, id);
    assert.equal(f.store.listThreads().filter(t => t.parentThreadId === "t").length, 3, "a bad budget spawns nothing");
    assert.deepEqual([childOf(f, "Scout").task_v1!.requestLimit, childOf(f, "Build").task_v1!.requestLimit, childOf(f, "Own").task_v1!.requestLimit], [100, 200, 7]);
    assert.match(tool(f.store, "t", "scout").output!, /requests 1\/100/);
    const task = f.requests[0]!.tools.find(t => t.name === "task")!;
    assert.deepEqual((task.inputSchema.properties as Record<string, { minimum?: number; maximum?: number }>).maxRequests, { type: "integer", minimum: 1, maximum: 500, description: (task.inputSchema.properties as Record<string, { description: string }>).maxRequests.description });
    assert.match(task.description, /Use fast_scout for searching, reading and summarising scans/);
    assert.match(task.description, /Use builder only to make changes, not for scans/);
    assert.match(task.description, /Paused at budget \(N requests; stalled: <reason> \| ceiling reached\)/);
    assert.match(task.description, /resume_subagent or inject_subagent \(e\.g\. 'continue'\) resumes it with its full context and a fresh tranche/);
  } finally { await f.close(); }
});

test("a fast_scout child gets only read tools and is denied anything else by name; other roles keep every tool", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [
    { name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low" },
    { name: "builder", description: "Building.", model: "fake/two", thinking: "low" },
  ];
  const f = setup(function* (req) {
    if (req.cacheKey === "t") {
      if (!req.messages.some(m => m.role === "tool")) {
        yield call("scout", "task", { task: "scan", title: "Scout", role: "fast_scout" });
        yield call("build", "task", { task: "edit", title: "Build", role: "builder" });
        yield done("tool_calls"); return;
      }
      yield { type: "text", text: "Done." }; yield done(); return;
    }
    if (!req.messages.some(m => m.role === "tool")) {
      yield call("w", "write_file", { path: "a" }); yield call("b", "bash", { command: "ls" }); yield call("r", "read_file", { path: "a" }); yield call("o", "browser_open", { url: "https://example.com" });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Scanned." }; yield done();
  }, roles);
  const ran = withTools(f);
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const scout = childOf(f, "Scout"), build = childOf(f, "Build");
    const offered = (id: string) => f.requests.find(r => r.cacheKey === id)!.tools.map(t => t.name);
    const scoutTools = offered(scout.id);
    for (const name of [...READ_ONLY_TOOLS, "runtime_status", "subagents", "chats_list", "chat_read"]) assert.ok(scoutTools.includes(name), name);
    for (const name of ["write_file", "bash", "mcp_call", "task", "inject_subagent", "pause_subagent", "cancel_subagents"]) assert.ok(!scoutTools.includes(name), name);
    assert.ok(scoutTools.includes("chat_send"), "a scout can still message its parent");
    for (const name of ["write_file", "bash", "task", "chat_send"]) assert.ok(offered(build.id).includes(name), name);
    assert.equal(scout.task_v1!.tools, "read_only");
    assert.equal(build.task_v1!.tools, "all");
    const card = (thread: string, id: string) => f.store.items(thread).find((it): it is ToolCallItem => it.kind === "tool_call" && it.toolCallId === id)!;
    assert.deepEqual(["w", "b", "r", "o"].map(id => card(scout.id, id).status), ["denied", "denied", "completed", "completed"]);
    assert.match(card(scout.id, "w").output!, /read-only tools/);
    assert.deepEqual(["w", "b", "r", "o"].map(id => card(build.id, id).status), ["completed", "completed", "completed", "completed"]);
    assert.deepEqual(ran.filter(n => n === "write_file" || n === "bash").length, 2, "only the builder's write and shell ran");
    assert.match(tool(f.store, "t", "scout").output!, /Role: fast_scout \(named in the task call\); read-only tools; requests 2\/100/);
  } finally { await f.close(); }
});

test("the owner's default agent role fills an omitted role, never an explicit one, and says where the role came from", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [
    { name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low" },
    { name: "builder", description: "Building.", model: "fake/one", thinking: "high" },
  ];
  let parent = 0;
  const f = setup(function* (req) {
    if (req.cacheKey !== "t") { yield { type: "text", text: `ran on ${req.model}` }; yield done(); return; }
    if (parent++ === 0) {
      yield call("omit", "task", { task: "scan", title: "Default" });
      yield call("named", "task", { task: "edit", title: "Explicit", role: "builder" });
      yield call("list", "subagents", { status: "all" });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Done." }; yield done();
  }, roles, 1000, "fast_scout");
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const omitted = childOf(f, "Default"), named = childOf(f, "Explicit");
    assert.deepEqual([omitted.model, omitted.role, omitted.task_v1!.roleSource, omitted.task_v1!.tools], ["fake/two", "fast_scout", "default", "read_only"]);
    assert.deepEqual([named.model, named.role, named.task_v1!.roleSource, named.task_v1!.tools], ["fake/one", "builder", "call", "all"]);
    assert.match(tool(f.store, "t", "omit").output!, /Role: fast_scout \(the owner's default agent role\); read-only tools; requests 1\/100/);
    assert.match(tool(f.store, "t", "named").output!, /Role: builder \(named in the task call\); all tools; requests 1\/200/);
    const listed = output(f.store, "t", "list").children as { title: string; taskLaunch: { roleSource: string; requests: string } }[];
    assert.deepEqual(listed.map(c => [c.title, c.taskLaunch.roleSource, c.taskLaunch.requests]).sort(), [["Default", "default", "1/100"], ["Explicit", "call", "1/200"]]);
    const task = f.requests[0]!.tools.find(t => t.name === "task")!;
    assert.match(task.description, /A call without a role runs on the owner's default agent role, fast_scout\./);
    assert.doesNotMatch(task.description, /Without a role the child inherits/);
    assert.match((task.inputSchema.properties as Record<string, { description: string }>).role.description, /Omit to use the owner's default agent role, fast_scout\./);
  } finally { await f.close(); }
});

test("an unassigned default agent role fails the call loudly; no default keeps inheriting", { timeout: 5000 }, async () => {
  const roles: ModelRole[] = [{ name: "fast_scout", description: "Searching.", model: "fake/two", thinking: "low" }, { name: "plan", description: "Planning.", model: null, thinking: "auto" }];
  const script: Script = function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: "ok" }; yield done(); return; }
    if (n === 0) { yield call("omit", "task", { task: "x", title: "Omit" }); yield done("tool_calls"); return; }
    yield { type: "text", text: "Done." }; yield done();
  };
  const broken = setup(script, roles, 1000, "plan");
  try {
    broken.agent.prompt("t", "delegate");
    await broken.agent.whenIdle("t");
    assert.match(tool(broken.store, "t", "omit").output!, /the owner's default agent role plan has no model assigned/);
    assert.equal(broken.store.listThreads().filter(t => t.parentThreadId === "t").length, 0);
  } finally { await broken.close(); }
  const plain = setup(script, roles);
  try {
    plain.agent.prompt("t", "delegate");
    await plain.agent.whenIdle("t");
    const child = childOf(plain, "Omit");
    assert.deepEqual([child.model, child.task_v1!.roleSource, child.task_v1!.tools, child.task_v1!.requestLimit], ["fake/one", "inherited", "all", 200]);
    assert.match(tool(plain.store, "t", "omit").output!, /Role: none \(no role; this chat's model\); all tools; requests 1\/200/);
  } finally { await plain.close(); }
});

test("an agent re-tasked outside a task call reports its final answer to the parent", { timeout: 5000 }, async () => {
  const at = new Date().toISOString();
  const f = setup(async function* (req) {
    if (req.cacheKey === "child") { yield { type: "text", text: "VM is ready." }; yield done(); return; }
    yield { type: "text", text: "Noted." }; yield done();
  });
  f.store.appendEvent({ type: "thread/created", thread: { id: "child", title: "VM setup", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, parentThreadId: "t", depth: 1, lineageKind: "subagent", task_v1: { roleSource: "inherited", tools: "all", requestLimit: 200, requestsUsed: 0 } } });
  try {
    f.agent.prompt("child", "set up the VM again");
    await f.agent.whenIdle("child");
    await f.agent.whenIdle("t");
    const relayed = f.store.items("t").find(i => i.kind === "user_message" && i.text.includes("VM is ready."));
    assert.ok(relayed, "the parent hears the agent finished");
    assert.match(relayed!.kind === "user_message" ? relayed!.text : "", /Agent "VM setup" \(child\) finished/);
  } finally { await f.close(); }
});

test("a broken tool call is answered as a failed tool result and the turn goes on; good calls in the same reply run", async () => {
  const f = setup(function* (req, n) {
    if (n === 0) {
      yield { type: "tool_call", id: "good", name: "runtime_status", arguments: "{}" };
      yield { type: "tool_call", id: "bad", name: "runtime_status", arguments: '{"x":1}{"y":2}' };
      yield { type: "tool_call", id: "list", name: "runtime_status", arguments: "[1]" };
      yield done("tool_calls");
      return;
    }
    yield { type: "text", text: "Retried." };
    yield done();
  });
  try {
    f.agent.prompt("t", "go");
    await f.agent.whenIdle("t");
    assert.equal(tool(f.store, "t", "good").status, "completed");
    assert.equal(tool(f.store, "t", "bad").status, "failed");
    assert.match(tool(f.store, "t", "bad").output!, /^Invalid JSON arguments: /);
    assert.equal(tool(f.store, "t", "list").output, "Invalid JSON arguments: arguments must be a JSON object");
    assert.equal(f.requests.length, 2, "the model got a second request instead of the turn ending");
    // The next request replays the broken calls as {} with their failure, so the provider never sees invalid JSON.
    const replay = f.requests[1]!.messages.find((m) => m.role === "assistant" && m.toolCalls?.length);
    assert.deepEqual(replay?.toolCalls?.map((c) => [c.id, c.arguments]), [["good", "{}"], ["bad", "{}"], ["list", "{}"]]);
    assert.ok(f.store.threadEvents("t").some((e) => e.event.type === "turn/ended" && e.event.turn.status === "completed"));
  } finally { await f.close(); }
});

test("a tool call written as text is retried, not taken as the end of the turn, and the shown reply is cleaned", async () => {
  const f = setup(function* (req, n) {
    if (n === 0) { yield { type: "text", text: "Checking:\n\n</｜DSML｜ invoke>\n</｜DSML｜ calls>" }; yield done(); return; }
    if (n === 1) { yield call("real", "runtime_status", {}); yield done("tool_calls"); return; }
    yield { type: "text", text: "Done." }; yield done();
  });
  try {
    f.agent.prompt("t", "go");
    await f.agent.whenIdle("t");
    assert.equal(f.requests.length, 3, "asked again, then the real call ran and the turn finished");
    assert.match(JSON.stringify(f.requests[1]!.messages), /written out as plain text, so no tool ran/);
    assert.ok(!JSON.stringify(f.requests[1]!.messages).includes("DSML"), "the leak is not replayed");
    assert.equal(tool(f.store, "t", "real").status, "completed");
    const shown = f.store.items("t").flatMap((i) => (i.kind === "assistant_message" ? [i.text] : []));
    assert.deepEqual(shown, ["Checking:", "Done."]);
    assert.ok(f.store.items("t").some((i) => i.kind === "notice" && /wrote a tool call as text/.test(i.text)));
  } finally { await f.close(); }
});

test("a model that keeps writing calls as text stops with a clear error after the bounded retries", async () => {
  const f = setup(function* () { yield { type: "text", text: "On it.\n<｜DSML｜ calls>" }; yield done(); });
  try {
    f.agent.prompt("t", "go");
    await f.agent.whenIdle("t");
    assert.equal(f.requests.length, 3);
    assert.ok(f.store.items("t").some((i) => i.kind === "notice" && i.level === "error" && /wrote its tool call as text 3 times/.test(i.text)));
  } finally { await f.close(); }
});

// The owner (2026-11-14): agents may manage the dev tracker freely, but a delete or a void asks first. Tool policy
// could only name a whole tool, and every MCP call is `mcp_call`, so one server tool could not ask on its own.
test("an mcp_call:<server>/<tool> policy asks for that server tool only, even at high autonomy, and an agent is refused it", { timeout: 5000 }, async () => {
  let n = 0;
  const f = setup(function* (req) {
    if (req.cacheKey !== "t") {
      if (!req.messages.some(m => m.role === "tool")) { yield call("cdel", "mcp_call", { server: "devtrack", tool: "delete_task", arguments: { id: "x" } }); yield done("tool_calls"); return; }
      yield { type: "text", text: "Reported." }; yield done(); return;
    }
    if (n++ === 0) {
      yield call("del", "mcp_call", { server: "devtrack", tool: "delete_task", arguments: { id: "x" } });
      yield call("list", "mcp_call", { server: "devtrack", tool: "list_tasks", arguments: {} });
      yield call("other", "mcp_call", { server: "elsewhere", tool: "delete_task", arguments: {} });
      yield call("spawn", "task", { task: "delete it", title: "Deleter" });
      yield done("tool_calls"); return;
    }
    yield { type: "text", text: "Done." }; yield done();
  }, [], 200);
  const ran = withTools(f);
  f.plugins.toolPolicy = { "mcp_call:devtrack/delete_task": "ask" };
  try {
    f.agent.prompt("t", "tidy the tracker");
    await f.agent.whenIdle("t");
    const asked = f.store.replay(0, "t").events.filter(e => e.event.type === "approval/requested");
    assert.equal(asked.length, 1, "only the devtrack delete asked");
    assert.equal(tool(f.store, "t", "del").status, "denied", "the unanswered approval expired");
    assert.equal(tool(f.store, "t", "list").status, "completed");
    assert.equal(tool(f.store, "t", "other").status, "completed", "the same tool name on another server is not covered");
    const child = childOf(f, "Deleter");
    assert.equal(tool(f.store, child.id, "cdel").status, "denied");
    assert.match(tool(f.store, child.id, "cdel").output!, /owner set mcp_call:devtrack\/delete_task to ask first/);
    assert.equal(ran.filter(x => x === "mcp_call").length, 2, "only the list and the other server's call ran");
  } finally { await f.close(); }
});

test("update_settings asks the owner even in Full access, then applies the patch through the owner's settings path", { timeout: 5000 }, async () => {
  const applied: unknown[] = [];
  const f = setup((_req, n) => n === 0
    ? [call("c1", "update_settings", { settings: { defaultAgentRole_v1: "builder" }, reason: "builder should lead" }), done("tool_calls")]
    : [{ type: "text", text: "done" }, done()],
  [], 1000, null, async (patch) => { applied.push(patch); return { settings: { defaultAgentRole_v1: "builder" } }; });
  const cards: string[] = [];
  const requested = Promise.withResolvers<string>();
  f.store.onEvent(({ event }) => { if (event.type === "approval/requested") { cards.push(event.request.title ?? ""); requested.resolve(event.request.requestId); } });
  void f.agent.prompt("t", "make builder the default");
  const id = await requested.promise;
  // The thread's autonomy is "high" (Full access): every other write runs unasked, but this one made a card whose title
  // carries the agent's reason.
  assert.deepEqual(cards, ["Settings: builder should lead"]);
  assert.deepEqual(applied, [], "nothing applies before the owner answers");
  f.agent.resolveApproval("t", id, "allow_once");
  await f.agent.whenIdle("t");
  assert.equal(JSON.stringify(applied), JSON.stringify([{ defaultAgentRole_v1: "builder" }]));
  assert.equal(JSON.stringify(output(f.store, "t", "c1").applied), JSON.stringify(["defaultAgentRole_v1"]));
  await f.close();
});

test("a plugin tool marked askFirst asks the owner on every call even in Full access, and an agent thread is refused", { timeout: 5000 }, async () => {
  const ran: unknown[] = [];
  const f = setup((_req, n) => n === 0
    ? [call("b1", "shop_buy", { summary: "Buy the lamp" }), done("tool_calls")]
    : n === 1 ? [call("b2", "shop_buy", { summary: "Buy it again" }), done("tool_calls")]
    : [{ type: "text", text: "done" }, done()]);
  f.plugins.add({
    manifest: { id: "shop", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [{ name: "shop_buy", description: "buy", tier: "write", askFirst: true, inputSchema: { type: "object" } }] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (_name, input) => { ran.push(input); return { output: "bought" }; },
    callRpc: async () => null,
    stop: async () => {},
  });
  const requested: string[] = [];
  f.store.onEvent(({ event }) => {
    if (event.type !== "approval/requested") return;
    requested.push(event.request.requestId);
    // "Allow for this chat" on the first card still leaves the second call asking.
    queueMicrotask(() => f.agent.resolveApproval("t", event.request.requestId, requested.length === 1 ? "allow_session" : "deny"));
  });
  f.agent.prompt("t", "buy the lamp");
  await f.agent.whenIdle("t");
  assert.equal(requested.length, 2, "both calls asked, in Full access and after Allow for this chat");
  assert.deepEqual(ran, [{ summary: "Buy the lamp" }]);
  assert.equal(tool(f.store, "t", "b2").status, "denied");

  const g = setup((_req, n) => n === 0 ? [call("c1", "shop_buy", { summary: "x" }), done("tool_calls")] : [{ type: "text", text: "done" }, done()]);
  g.plugins.add({
    manifest: { id: "shop", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [{ name: "shop_buy", description: "buy", tier: "write", askFirst: true, inputSchema: { type: "object" } }] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (_name, input) => { (ran as unknown[]).push(input); return { output: "bought" }; },
    callRpc: async () => null,
    stop: async () => {},
  });
  g.store.updateThread("t", { depth: 2, lineageKind: "subagent" });
  g.agent.prompt("t", "buy");
  await g.agent.whenIdle("t");
  assert.equal(tool(g.store, "t", "c1").status, "denied");
  assert.match(tool(g.store, "t", "c1").output ?? "", /shop_buy needs the owner's approval for every call, and agents cannot ask/);
  assert.equal(ran.length, 1);
  await f.close();
  await g.close();
});

test("update_settings is refused in an agent thread and never offered in a contained chat", { timeout: 5000 }, async () => {
  const applied: unknown[] = [];
  const f = setup((_req, n) => n === 0
    ? [call("c1", "update_settings", { settings: { defaultModel: "fake/two" } }), done("tool_calls")]
    : [{ type: "text", text: "done" }, done()],
  [], 1000, null, async (patch) => { applied.push(patch); return {}; });
  // An agent thread (the same shape the depth case above uses): it cannot wait on the owner, so it is refused instead.
  f.store.updateThread("t", { depth: 2, lineageKind: "subagent" });
  f.agent.prompt("t", "swap the default model");
  await f.agent.whenIdle("t");
  assert.deepEqual(applied, []);
  assert.equal(tool(f.store, "t", "c1").status, "denied");
  assert.match(tool(f.store, "t", "c1").output ?? "", /agents cannot ask/);
  await f.close();
});

test("a contained chat never offers update_settings and refuses a forged call", { timeout: 5000 }, async () => {
  const applied: unknown[] = [];
  const f = setup((_req, n) => n === 0
    ? [call("c1", "update_settings", { settings: { defaultModel: "fake/two" } }), done("tool_calls")]
    : [{ type: "text", text: "done" }, done()],
  [], 1000, null, async (patch) => { applied.push(patch); return {}; });
  f.store.updateThread("t", { contained_v1: { since: new Date().toISOString(), on: true, approvals: "mutating" } });
  f.agent.prompt("t", "change the default model");
  await f.agent.whenIdle("t");
  assert.ok(!f.requests[0].tools.some(t => t.name === "update_settings"), "not offered inside a contained engagement");
  assert.deepEqual(applied, [], "a contained engagement must not change the harness around its sandbox");
  assert.match(tool(f.store, "t", "c1").output ?? "", /contained/);
  await f.close();
});

test("wait_subagent returns an agent's answer up to the task result bound, not chat_read's per-message size", { timeout: 5000 }, async () => {
  const long = "seat position. ".repeat(600); // ~9 KB: over the 4 KB chat_read size, under the 16 KB result bound
  const f = setup(function* (req, n) {
    if (req.cacheKey !== "t") { yield { type: "text", text: long }; yield done(); }
    else if (n === 0) { yield call("spawn", "task", { task: "answer at length", title: "Seat", detached: true }); yield done("tool_calls"); }
    else if (!req.messages.some(m => m.role === "tool" && m.toolCallId === "wait")) {
      const spawned = req.messages.find(m => m.role === "tool" && m.toolCallId === "spawn")!.content;
      const id = /thread ([0-9a-f-]{36})/.exec(spawned)?.[1];
      yield call("wait", "wait_subagent", { threadId: id, timeoutMs: 3000 }); yield done("tool_calls");
    }
    else { yield { type: "text", text: "Collected." }; yield done(); }
  });
  try {
    f.agent.prompt("t", "convene");
    await f.agent.whenIdle("t");
    const waited = output(f.store, "t", "wait");
    assert.equal(waited.lastMessage, long, "the whole answer comes back, untruncated");
  } finally { await f.close(); }
});

test("harness_guide serves tool-gated reference slices on demand while turns inject the slim guide", { timeout: 5000 }, async () => {
  const f = setup(function* (_req, n) {
    if (n === 0) { yield call("hg", "harness_guide", { topic: "layout" }); yield done("tool_calls"); }
    else { yield { type: "text", text: "Checked." }; yield done(); }
  });
  try {
    f.agent.prompt("t", "how does the work layout behave?");
    await f.agent.whenIdle("t");
    const system = f.requests[0].messages[0].content;
    assert.ok(system.length < 15_000, `expected slim injected system prompt, got ${system.length}`);
    assert.match(system, /call harness_guide\(\{ topic \}\)/);
    const res = tool(f.store, "t", "hg");
    assert.equal(res.status, "completed");
    assert.match(res.output ?? "", /Work views also open from the title menu's View section/);
    assert.match(res.output ?? "", /Ctrl\+J toggles a resizable bottom terminal drawer/);
  } finally { await f.close(); }
});
