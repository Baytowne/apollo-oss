import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Item, NoticeItem, Thread } from "@apollo/protocol";
import { ADVISOR_SYSTEM, AdvisorEmissionGuard, advisorSettings, parseAdvisorReply } from "../advisor.js";
import { Agent, toProviderMessages } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const toolCall = (id: string): ProviderEvent => ({ type: "tool_call", id, name: "bash", arguments: JSON.stringify({ command: "ls" }) });
const isAdvisor = (req: ProviderRequest) => req.messages[0]?.content === ADVISOR_SYSTEM;

/** `main` scripts the chat model by main-request index, `advisor` the reviewer by advisor-request index. */
function setup(main: Script, advisor: Script, opts: { advisor?: Thread["advisor"]; advisorTimeoutMs?: number; advisorCatchUpMs?: number } = {}) {
  const store = new Store(":memory:");
  const mainReqs: ProviderRequest[] = [];
  const advisorReqs: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: {
      id: "fake",
      version: "0.1.0",
      protocolVersion: 1,
      server: "server.js",
      permissions: [],
      contributes: { providers: ["fake"], tools: [{ name: "bash", description: "run", tier: "read", inputSchema: { type: "object" } }] },
    },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        const list = isAdvisor(req) ? advisorReqs : mainReqs;
        list.push(structuredClone({ ...req, signal: undefined }));
        yield* (isAdvisor(req) ? advisor : main)(req, list.length - 1);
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
  const agent = new Agent({ store, plugins, runnerFor: () => runner, advisorTimeoutMs: opts.advisorTimeoutMs, advisorCatchUpMs: opts.advisorCatchUpMs ?? 2_000 });
  const thread: Thread = {
    id: "th1",
    title: "t",
    projectRoot: null,
    projectLabel: null,
    connectionId: "c1",
    model: "fake/test",
    mode: "normal",
    autonomy: "high",
    status: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    usage: null,
    ...(opts.advisor !== undefined ? { advisor: opts.advisor } : {}),
  };
  store.appendEvent({ type: "thread/created", thread });
  const run = async (text: string) => {
    agent.prompt("th1", text);
    await agent.whenIdle("th1");
    await agent.advisor.settled("th1");
  };
  const notes = () => store.snapshot("th1").items.filter((i): i is NoticeItem => i.kind === "notice" && !!i.advisor);
  return { store, agent, mainReqs, advisorReqs, run, notes };
}

/** Each turn: one tool round, then a text answer. */
const toolThenAnswer: Script = (_req, call) => (call % 2 === 0 ? [toolCall(`c${call}`), done("tool_calls")] : [{ type: "text", text: "all set" }, done()]);

test("advisor off: no advisor requests, nothing extra in the chat", async () => {
  const { mainReqs, advisorReqs, run, notes } = setup(toolThenAnswer, () => [{ type: "text", text: "concern: nope" }, done()]);
  await run("list files");
  assert.equal(mainReqs.length, 2);
  assert.equal(advisorReqs.length, 0);
  assert.deepEqual(notes(), []);
});

test("advisor on: reviews after each round; a note is recorded and reaches the next main request", async () => {
  const { store, mainReqs, advisorReqs, run, notes } = setup(
    toolThenAnswer,
    (_req, call) => [{ type: "text", text: call === 0 ? "concern: check the exit code before moving on" : "SILENT" }, done()],
    { advisor: { on: true } },
  );
  await run("list files");
  assert.equal(advisorReqs.length, 2, "one review after the tool round, one after the answer");
  assert.equal(advisorReqs[0].model, "fake/test", "defaults to the chat's model");
  assert.deepEqual(advisorReqs[0].tools, []);
  const review = advisorReqs[0].messages[1].content;
  assert.match(review, /## User\nlist files/);
  assert.match(review, /## Tool bash \(completed\)/);
  assert.match(review, /\[in progress — more steps follow\]$/, "mid-turn review is tagged in progress");
  assert.doesNotMatch(advisorReqs[1].messages[1].content, /in progress/, "the answer's review is final");
  assert.match(advisorReqs[1].messages[1].content, /## Your earlier note \(concern\)/);

  const [note] = notes();
  assert.equal(notes().length, 1);
  assert.equal(note.level, "info");
  assert.deepEqual(note.advisor, { severity: "concern", model: "fake/test" });
  assert.equal(note.text, "check the exit code before moving on");

  const last = mainReqs[1].messages.at(-1)!;
  assert.equal(last.role, "user");
  assert.match(last.content, /aggregated review from another model/);
  assert.match(last.content, /<advisory severity="concern" guidance="weigh, don't blindly obey">\ncheck the exit code before moving on\n<\/advisory>/);
  assert.equal(mainReqs[1].messages.at(-2)!.role, "tool", "the note follows the round's tool results");
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
});

test("advisor model override is used for the review", async () => {
  const { advisorReqs, run } = setup(toolThenAnswer, () => [{ type: "text", text: "SILENT" }, done()], { advisor: { on: true, model: "fake/other" } });
  await run("go");
  assert.ok(advisorReqs.length > 0);
  assert.ok(advisorReqs.every((r) => r.model === "fake/other"));
});

test("advisor errors and timeouts never touch the turn; three failures pause it with one warning", async () => {
  let calls = 0;
  const { store, agent, mainReqs, advisorReqs, run, notes } = setup(
    toolThenAnswer,
    async function* (req) {
      calls++;
      if (calls % 2) throw new Error("advisor provider down");
      // Hangs until the timeout aborts the request.
      await new Promise((resolve) => req.signal?.addEventListener("abort", resolve, { once: true }));
      yield { type: "text", text: "concern: too late" };
    },
    { advisor: { on: true }, advisorTimeoutMs: 50, advisorCatchUpMs: 500 },
  );
  await run("first");
  await run("second");
  const snap = store.snapshot("th1");
  assert.deepEqual(snap.turns.map((t) => t.status), ["completed", "completed"]);
  assert.equal(mainReqs.length, 4);
  assert.deepEqual(notes(), []);
  assert.equal(advisorReqs.length, 3, "paused after the third failure");
  const warnings = snap.items.filter((i) => i.kind === "notice" && i.level === "warning");
  assert.equal(warnings.length, 1);
  assert.match((warnings[0] as NoticeItem).text, /Advisor paused after errors/);
  assert.ok(mainReqs.every((r) => r.messages.every((m) => !m.content.includes("Advisor paused"))), "the pause is not model-visible");

  // A toggle resets the pause.
  agent.advisor.reset("th1");
  await run("third");
  assert.equal(advisorReqs.length, 5, "reviews again after the round and the answer");
  assert.equal(store.snapshot("th1").turns[2].status, "completed");
});

test("repeat-note guard: the same note and filler are dropped, an escalation passes", async () => {
  const replies = ["nit: Use the existing helper.", "nit: use the existing helper!!\nnit: LGTM", "blocker: use the existing helper"];
  const main: Script = (_req, call) => (call < 3 ? [toolCall(`c${call}`), done("tool_calls")] : [{ type: "text", text: "ok" }, done()]);
  const { advisorReqs, run, notes } = setup(main, (_req, call) => [{ type: "text", text: replies[call] ?? "SILENT" }, done()], { advisor: { on: true } });
  await run("go");
  assert.equal(advisorReqs.length, 4);
  assert.deepEqual(notes().map((n) => [n.advisor?.severity, n.text]), [
    ["nit", "Use the existing helper."],
    ["blocker", "use the existing helper"],
  ]);
  assert.match(advisorReqs[1].messages[1].content, /Notes you already gave \(never repeat\)\n- Use the existing helper\./);
});

test("emission guard: noise, dedupe, escalation and the per-review budget", () => {
  const g = new AdvisorEmissionGuard(2);
  g.beginUpdate();
  assert.deepEqual(g.admit("Stop."), { accepted: false, reason: "noise" });
  assert.deepEqual(g.admit("  "), { accepted: false, reason: "empty" });
  assert.deepEqual(g.admit("a real issue"), { accepted: true });
  assert.deepEqual(g.admit("A real issue."), { accepted: false, reason: "duplicate" });
  assert.deepEqual(g.admit("a real issue", "concern"), { accepted: true });
  assert.deepEqual(g.admit("another thing"), { accepted: false, reason: "rate-limit" });
  assert.deepEqual(g.admit("ship stopper", "blocker"), { accepted: true }, "blockers are exempt from the budget");
  g.beginUpdate();
  assert.deepEqual(g.admit("another thing"), { accepted: true });
});

test("reply parsing: SILENT, severity lines, continuations, bare prose", () => {
  assert.deepEqual(parseAdvisorReply("SILENT"), []);
  assert.deepEqual(parseAdvisorReply("  silent. "), []);
  assert.deepEqual(parseAdvisorReply("- concern: a\n  more of a\nBlocker: b"), [
    { severity: "concern", note: "a\nmore of a" },
    { severity: "blocker", note: "b" },
  ]);
  assert.deepEqual(parseAdvisorReply("just prose"), [{ note: "just prose" }]);
});

test("advisor notes fold into one user message; the guidance header shows once", () => {
  const base = { threadId: "t", turnId: "u", createdAt: "2026-01-01T00:00:00.000Z" };
  const items: Item[] = [
    { ...base, id: "1", kind: "user_message", text: "hi" },
    { ...base, id: "2", kind: "notice", level: "info", text: "a", advisor: { severity: "nit" } },
    { ...base, id: "3", kind: "notice", level: "info", text: "b <x>", advisor: {} },
    { ...base, id: "4", kind: "assistant_message", text: "ok", complete: true },
    { ...base, id: "5", kind: "notice", level: "info", text: "c", advisor: { severity: "blocker" } },
    { ...base, id: "6", kind: "notice", level: "info", text: "not for the model" },
  ];
  const msgs = toProviderMessages(items);
  assert.deepEqual(msgs.map((m) => m.role), ["user", "user", "assistant", "user"]);
  assert.match(msgs[1].content, /^<system-notice>[\s\S]*<advisory severity="nit"[^>]*>\na\n<\/advisory>\n<advisory guidance="weigh, don't blindly obey">\nb &lt;x&gt;\n<\/advisory>$/);
  assert.equal(msgs[3].content, '<advisory severity="blocker" guidance="weigh, don\'t blindly obey">\nc\n</advisory>');
});

test("advisor settings validation", () => {
  assert.equal(advisorSettings(null), null);
  assert.deepEqual(advisorSettings({ on: true, model: " " }), { on: true });
  assert.deepEqual(advisorSettings({ on: false, model: "x/y" }), { on: false, model: "x/y" });
  assert.throws(() => advisorSettings({ on: "yes" }), RpcError);
  assert.throws(() => advisorSettings({ on: true, model: 3 }), RpcError);
});
