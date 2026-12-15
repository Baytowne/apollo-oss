import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { PlanProposalItem, Thread, ThreadMode } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { MAX_GOAL_CONTINUATIONS } from "../goal-mode.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;

const USAGE = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 };
const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: USAGE });
const toolCall = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(input) });
const text = (t: string): ProviderEvent[] => [{ type: "text", text: t }, done()];

const TOOLS: ToolDefinition[] = [
  { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
];

function setup(script: Script, mode: ThreadMode = "normal") {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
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
  const at = new Date().toISOString();
  const thread: Thread = {
    id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test",
    mode, autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  /** Waits until no turn runs, following any turns started at the end of the previous one. */
  const settle = async () => {
    for (let i = 0; i < 100 && store.requireThread("th1").status !== "idle"; i++) await agent.whenIdle("th1");
  };
  return { store, agent, requests, settle };
}

const toolNames = (req: ProviderRequest) => req.tools.map((t) => t.name);
const system = (req: ProviderRequest) => req.messages[0]!.content;
const proposals = (store: Store) => store.items("th1").filter((i): i is PlanProposalItem => i.kind === "plan_proposal");
const notices = (store: Store) => store.items("th1").flatMap((i) => (i.kind === "notice" ? [i.text] : []));
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof RpcError ? e.code : String(e);
  }
  return null;
};

const PLAN = { title: "Fix the bug", plan: "## Context\nFix it.\n\n## Approach\n1. Edit a.ts." };
/** Plan-mode script: the first request proposes the plan, anything later answers in text. */
const planner: Script = (_req, call) => (call === 0 ? [toolCall("p1", "propose_plan", PLAN), done("tool_calls")] : text(`reply ${call}`));

test("propose_plan is offered only in plan mode, records an undecided proposal and ends the turn", async () => {
  const normal = setup(() => text("hi"));
  normal.agent.prompt("th1", "hello");
  await normal.settle();
  assert.ok(!toolNames(normal.requests[0]!).includes("propose_plan"));
  assert.doesNotMatch(system(normal.requests[0]!), /Plan mode active/);

  const { store, agent, requests, settle } = setup(planner, "plan");
  agent.prompt("th1", "plan a fix");
  await settle();
  assert.ok(toolNames(requests[0]!).includes("propose_plan"));
  assert.ok(!toolNames(requests[0]!).includes("bash"), "plan mode stays read-only");
  assert.match(system(requests[0]!), /Plan mode active[\s\S]*propose_plan/);
  assert.equal(requests.length, 1, "no request after the proposal");
  assert.deepEqual(proposals(store).map((p) => [p.title, p.text, p.decision]), [[PLAN.title, PLAN.plan, null]]);
  assert.equal(store.snapshot("th1").turns[0]!.status, "completed");

  // Outside plan mode the model cannot submit one.
  const stray = setup((_r, call) => (call === 0 ? [toolCall("p1", "propose_plan", PLAN), done("tool_calls")] : text("ok")));
  stray.agent.prompt("th1", "go");
  await stray.settle();
  assert.equal(proposals(stray.store).length, 0);
  assert.match(stray.requests[1]!.messages.at(-1)!.content, /only available in plan mode/);
});

test("plan/resolve approved leaves plan mode and runs the plan in a new turn", async () => {
  const { store, agent, requests, settle } = setup(planner, "plan");
  agent.prompt("th1", "plan a fix");
  await settle();
  const [proposal] = proposals(store);
  agent.resolvePlan("th1", proposal!.id, "approved");
  await settle();
  assert.equal(store.requireThread("th1").mode, "normal");
  assert.equal(proposals(store)[0]!.decision, "approved");
  assert.equal(requests.length, 2);
  const run = requests[1]!;
  assert.ok(toolNames(run).includes("bash"), "full tools after approval");
  assert.ok(!toolNames(run).includes("propose_plan"));
  assert.match(run.messages.at(-1)!.content, /Plan approved[\s\S]*## Approach\n1\. Edit a\.ts/);
  assert.equal(store.snapshot("th1").turns.length, 2);
  // Decided: it cannot be resolved again.
  assert.equal(code(() => agent.resolvePlan("th1", proposal!.id, "approved")), "request_expired");
});

test("plan/resolve refine needs a note and plans again with it; keep planning only records", async () => {
  const { store, agent, requests, settle } = setup(planner, "plan");
  agent.prompt("th1", "plan a fix");
  await settle();
  const id = proposals(store)[0]!.id;
  assert.equal(code(() => agent.resolvePlan("th1", id, "refine")), "invalid_params");
  assert.equal(code(() => agent.resolvePlan("th1", "nope", "refine", "x")), "not_found");
  agent.resolvePlan("th1", id, "refine", "also cover b.ts");
  await settle();
  assert.equal(store.requireThread("th1").mode, "plan");
  assert.equal(proposals(store)[0]!.decision, "refine");
  const users = store.items("th1").filter((i) => i.kind === "user_message");
  assert.equal(users.at(-1)!.kind === "user_message" && users.at(-1)!.text, "also cover b.ts");
  assert.ok(toolNames(requests[1]!).includes("propose_plan"));

  const kept = setup(planner, "plan");
  kept.agent.prompt("th1", "plan");
  await kept.settle();
  kept.agent.resolvePlan("th1", proposals(kept.store)[0]!.id, "keep_planning");
  await kept.settle();
  assert.equal(proposals(kept.store)[0]!.decision, "keep_planning");
  assert.equal(kept.requests.length, 1, "no new turn");
  assert.equal(kept.store.requireThread("th1").mode, "plan");
});

test("plan/resolve refuses a busy thread and anything but the latest undecided proposal", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, agent, settle } = setup(async function* (req, call) {
    if (call < 2) return yield* [toolCall(`p${call}`, "propose_plan", { ...PLAN, title: `plan ${call}` }), done("tool_calls")];
    await gate.promise;
    yield* text("late");
  }, "plan");
  agent.prompt("th1", "one");
  await settle();
  agent.prompt("th1", "two");
  await settle();
  const [first, second] = proposals(store);
  assert.equal(code(() => agent.resolvePlan("th1", first!.id, "approved")), "request_expired", "superseded");
  agent.prompt("th1", "three");
  assert.equal(code(() => agent.resolvePlan("th1", second!.id, "approved")), "session_busy");
  gate.resolve();
  await settle();
  assert.equal(proposals(store)[1]!.decision, null);
});

test("thread/goal validates set, pause, resume and drop", async () => {
  const { store, agent, settle } = setup((req) => (req.messages.at(-1)!.role === "tool" ? text("ok") : [toolCall("g", "goal", { op: "complete" }), done("tool_calls")]));
  assert.equal(code(() => agent.goal("th1", "set", "  ")), "invalid_params");
  assert.equal(code(() => agent.goal("th1", "set", "ship it", 0)), "invalid_params");
  assert.equal(code(() => agent.goal("th1", "pause")), "invalid_params", "no goal yet");
  assert.equal(code(() => agent.goal("th1", "resume")), "invalid_params");
  agent.goal("th1", "set", "ship it", 1000);
  assert.equal(code(() => agent.goal("th1", "set", "another")), "invalid_params", "refused while active");
  assert.equal(code(() => agent.goal("th1", "resume")), "invalid_params", "not paused");
  agent.goal("th1", "pause");
  assert.equal(store.requireThread("th1").goal!.status, "paused");
  assert.equal(code(() => agent.goal("th1", "set", "another")), "invalid_params", "refused while paused");
  assert.equal(code(() => agent.goal("th1", "pause")), "invalid_params");
  await settle();
  agent.goal("th1", "resume");
  await settle();
  assert.equal(store.requireThread("th1").goal!.status, "complete");
  agent.goal("th1", "drop");
  assert.equal(store.requireThread("th1").goal, null);
  agent.goal("th1", "set", "next one");
  assert.equal(store.requireThread("th1").goal!.objective, "next one");
  await settle();
});

test("an active goal continues after each completed turn until the model completes it", async () => {
  const { store, agent, requests, settle } = setup((req, call) => {
    if (req.messages.at(-1)!.role === "tool") return text("done");
    return call === 4 ? [toolCall("g", "goal", { op: "complete" }), done("tool_calls")] : text(`step ${call}`);
  });
  agent.goal("th1", "set", "## Objective\nShip.");
  await settle();
  assert.equal(store.requireThread("th1").goal!.status, "complete");
  assert.equal(requests.length, 6);
  assert.deepEqual(toolNames(requests[0]!).filter((n) => n === "goal"), ["goal"]);
  assert.match(system(requests[0]!), /<goal_context>[\s\S]*Ship\./);
  assert.match(requests[1]!.messages.at(-1)!.content, /^Continue active goal/);
  // Continuations show a notice, never a user message.
  assert.equal(store.items("th1").filter((i) => i.kind === "user_message").length, 0);
  assert.equal(notices(store).filter((n) => n.startsWith("Continuing the goal")).length, 4);
  // Every request while the goal was active; the last one followed completion.
  assert.equal(store.requireThread("th1").goal!.tokensUsed, 5 * 10);
});

test("goal continuation stops at the token budget and after the continuation cap", async () => {
  const budget = setup(() => text("working"));
  budget.agent.goal("th1", "set", "ship", 25);
  await budget.settle();
  assert.equal(budget.requests.length, 3, "10 tokens per request reach 25 on the third");
  const goal = budget.store.requireThread("th1").goal!;
  assert.deepEqual([goal.status, goal.tokensUsed], ["paused", 30]);
  assert.match(notices(budget.store).at(-1)!, /token budget reached/);
  assert.equal(code(() => budget.agent.goal("th1", "resume")), "invalid_params", "budget still used up");
  budget.agent.goal("th1", "resume", undefined, 45);
  await budget.settle();
  assert.equal(budget.requests.length, 5);

  const cap = setup(() => text("working"));
  cap.agent.goal("th1", "set", "ship");
  await cap.settle();
  assert.equal(cap.requests.length, 1 + MAX_GOAL_CONTINUATIONS);
  assert.equal(cap.store.requireThread("th1").goal!.status, "paused");
  assert.match(notices(cap.store).at(-1)!, /after 25 continuations/);
});

test("aborting a goal turn pauses the goal; a prompt without a goal never continues", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, agent, requests, settle } = setup(async function* () {
    await gate.promise;
    yield* text("x");
  });
  agent.goal("th1", "set", "ship");
  await new Promise((r) => setImmediate(r));
  agent.abort("th1");
  await settle();
  assert.equal(store.requireThread("th1").goal!.status, "paused");
  assert.match(notices(store).at(-1)!, /stopped/);
  gate.resolve();

  const plain = setup(() => text("hi"));
  plain.agent.prompt("th1", "hello");
  await plain.settle();
  assert.equal(plain.requests.length, 1);
  assert.equal(requests.length, 1);
});

test("a guided-goal interview keeps its instructions and goal create until the goal is created", async () => {
  const { store, agent, requests, settle } = setup((req) => {
    const last = req.messages.at(-1)!;
    if (last.role === "tool") return text("Goal set.");
    if (last.content === "yes, that's it") return [toolCall("g", "goal", { op: "create", objective: "## Objective\nFaster build", token_budget: 15 }), done("tool_calls")];
    return text("What counts as done?");
  });
  agent.prompt("th1", "make the build faster", undefined, "guided-goal");
  await settle();
  const directive = store.items("th1").find((i) => i.kind === "user_message");
  assert.equal(directive?.kind === "user_message" && directive.directive, "guided-goal");
  assert.match(system(requests[0]!), /Guided goal[\s\S]*<rough-goal>\nmake the build faster/);
  const goalTool = (r: ProviderRequest) => r.tools.find((t) => t.name === "goal");
  assert.deepEqual((goalTool(requests[0]!)!.inputSchema as { properties: { op: { enum: string[] } } }).properties.op.enum, ["create", "get"]);

  agent.prompt("th1", "under 30 seconds");
  await settle();
  assert.match(system(requests[1]!), /Guided goal/, "the interview persists across turns");

  agent.prompt("th1", "yes, that's it");
  await settle();
  const goal = store.requireThread("th1").goal!;
  assert.equal(goal.objective, "## Objective\nFaster build");
  assert.equal(goal.tokenBudget, 15);
  // The goal continues once (and reaches its budget); the interview is over.
  const after = requests.at(-1)!;
  assert.doesNotMatch(system(after), /Guided goal/);
  assert.match(system(after), /<goal_context>/);
  assert.deepEqual((goalTool(after)!.inputSchema as { properties: { op: { enum: string[] } } }).properties.op.enum, ["get", "complete"]);
  assert.equal(goal.status, "paused");

  // Without an interview or goal, the tool is not offered and create is refused.
  const plain = setup((req, call) => (call === 0 ? [toolCall("g", "goal", { op: "create", objective: "x" }), done("tool_calls")] : text("ok")));
  plain.agent.prompt("th1", "hi");
  await plain.settle();
  assert.ok(!toolNames(plain.requests[0]!).includes("goal"));
  assert.equal(plain.store.requireThread("th1").goal ?? null, null);
});

test("a guided-plan interview switches to plan mode and ends when the plan is proposed or plan mode is left", async () => {
  const { store, agent, requests, settle } = setup((req, call) =>
    call === 1 ? [toolCall("p", "propose_plan", PLAN), done("tool_calls")] : text("Which files are in scope?"),
  );
  agent.prompt("th1", "plan the refactor", undefined, "guided-plan");
  await settle();
  assert.equal(store.requireThread("th1").mode, "plan");
  assert.match(system(requests[0]!), /Guided plan[\s\S]*<rough-plan>\nplan the refactor[\s\S]*Acceptance checks/);
  agent.prompt("th1", "only src/");
  await settle();
  assert.match(system(requests[1]!), /Guided plan/);
  assert.equal(proposals(store).length, 1);
  agent.resolvePlan("th1", proposals(store)[0]!.id, "keep_planning");
  agent.prompt("th1", "more");
  await settle();
  assert.doesNotMatch(system(requests.at(-1)!), /Guided plan/);

  const left = setup(() => text("Which files?"));
  left.agent.prompt("th1", "plan it", undefined, "guided-plan");
  await left.settle();
  left.store.updateThread("th1", { mode: "normal" });
  left.agent.prompt("th1", "never mind");
  await left.settle();
  assert.doesNotMatch(system(left.requests[1]!), /Guided plan/);
});
