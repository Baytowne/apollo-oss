import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Item, Thread, ThinkingLevel } from "@apollo/protocol";
import { Agent, toProviderMessages } from "../agent.js";
import { JEVIFY_NOTICE, keywordNotice, orchestrateNotice, ULTRATHINK_NOTICE, ultrathinkEffort, withKeywordNotices, workflowNotice } from "../keywords.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const ALL = ["bash", "read_file", "edit_file", "write_file", "task", "ask_user"];
const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };

function user(text: string, i = 0): Item {
  return { id: `u${i}`, threadId: "th1", turnId: "t1", createdAt: new Date(0).toISOString(), kind: "user_message", text };
}

function setup(levels: Exclude<ThinkingLevel, "auto">[] | undefined, thread: Partial<Thread> = {}) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const tools: ToolDefinition[] = [
    { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
    { name: "edit_file", description: "edit", tier: "write", inputSchema: { type: "object" } },
  ];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null, ...(levels ? { thinkingLevels: levels } : {}) }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield { type: "text", text: "ok" };
        yield done;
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
  store.appendEvent({
    type: "thread/created",
    thread: { id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null, ...thread },
  });
  return { store, agent, requests };
}

test("each keyword puts its notice before the user's text; the stored text is unchanged", () => {
  const cases: [string, string][] = [
    ["ultrathink about this", ULTRATHINK_NOTICE],
    ["please orchestrate the refactor", orchestrateNotice(ALL)],
    ["run a workflowz over the repo", workflowNotice(ALL)],
    ["jevify these logs.", JEVIFY_NOTICE],
  ];
  for (const [text, notice] of cases) {
    const items = [user(text)];
    const [msg] = toProviderMessages(items, undefined, null, ALL);
    assert.equal(msg.content, `${notice}\n\n${text}`);
    assert.equal(items[0].kind === "user_message" && items[0].text, text);
  }
});

test("several keywords: each notice once, in MAGIC_KEYWORDS order, and deterministic", () => {
  const text = "jevify then ultrathink, then ultrathink again and orchestrate";
  const content = withKeywordNotices(text, ALL);
  assert.equal(content, [ULTRATHINK_NOTICE, orchestrateNotice(ALL), JEVIFY_NOTICE, text].join("\n\n"));
  assert.equal(withKeywordNotices(text, ALL), content);
  assert.deepEqual(toProviderMessages([user(text)], undefined, null, ALL), toProviderMessages([user(text)], undefined, null, ALL));
});

test("keywords in code spans, fences, paths, flags and identifiers add nothing", () => {
  for (const text of ["`ultrathink`", "```\norchestrate\n```", "see src/orchestrate.ts", "/jevify", "--ultrathink", "my_jevify", "Orchestrate", "workflow"])
    assert.equal(withKeywordNotices(text, ALL), text, text);
});

test("notices are skipped without the tools they need, and name only offered tools", () => {
  assert.equal(keywordNotice("orchestrate", ["bash"]), null);
  assert.equal(keywordNotice("workflow", ["bash"]), null);
  assert.equal(keywordNotice("jevify", ["task"]), null);
  assert.equal(keywordNotice("ultrathink", []), ULTRATHINK_NOTICE);
  const bare = orchestrateNotice(["task"]);
  assert.doesNotMatch(bare, /`bash`|`edit_file`|`todo`|sonic|lsp/);
  assert.match(orchestrateNotice(ALL), /`edit_file`\/`write_file` trivial inline fixes only/);
  assert.match(orchestrateNotice([...ALL, "todo"]), /`todo` tracking/);
  assert.doesNotMatch(workflowNotice(["task"]), /`bash`/);
  assert.match(workflowNotice(ALL), /<glue>/);
});

test("orchestrate mode adds the orchestrator contract to the system prompt every turn", async () => {
  const { agent, requests } = setup(undefined, { mode: "orchestrate" });
  agent.prompt("th1", "fix the bugs");
  await agent.whenIdle("th1");
  agent.prompt("th1", "and the rest");
  await agent.whenIdle("th1");
  for (const req of requests) {
    assert.match(req.messages[0].content, /Orchestrate mode: the owner set this chat to orchestration/);
    assert.match(req.messages[0].content, /`task` dispatch/);
  }
  const normal = setup(undefined);
  normal.agent.prompt("th1", "fix the bugs");
  await normal.agent.whenIdle("th1");
  assert.doesNotMatch(normal.requests[0].messages[0].content, /Orchestrate mode/);
});

test("ultrathink requests the highest offered effort for that turn only", async () => {
  assert.equal(ultrathinkEffort(["low", "high", "max"]), "max");
  assert.equal(ultrathinkEffort(["low", "xhigh", "high"]), "xhigh");
  assert.equal(ultrathinkEffort(["low", "high"]), "high");
  assert.equal(ultrathinkEffort(["low"]), undefined);
  assert.equal(ultrathinkEffort(undefined), undefined);

  const { store, agent, requests } = setup(["low", "high", "xhigh"], { thinking: "low" });
  agent.prompt("th1", "ultrathink: why is this slow?");
  await agent.whenIdle("th1");
  assert.equal(requests[0].reasoningEffort, "xhigh");
  assert.equal(store.requireThread("th1").thinking, "low", "the stored setting is unchanged");
  agent.prompt("th1", "thanks");
  await agent.whenIdle("th1");
  assert.equal(requests[1].reasoningEffort, "low", "the next turn is back to the thread setting");
  assert.match(requests[1].messages[1].content, /^<system-notice>\nMulti-step reasoning/, "the earlier message replays with its notice");

  const none = setup(undefined);
  none.agent.prompt("th1", "ultrathink");
  await none.agent.whenIdle("th1");
  assert.ok(!("reasoningEffort" in none.requests[0]), "a model with no levels gets only the notice");
  assert.equal(none.requests[0].messages.at(-1)!.content, `${ULTRATHINK_NOTICE}\n\nultrathink`);
});

test("orchestrate mode leaves out the orchestrate keyword notice the system prompt already carries; other keywords stay", async () => {
  const text = "ultrathink, then orchestrate the refactor";
  const orch = setup(undefined, { mode: "orchestrate" });
  orch.agent.prompt("th1", text);
  await orch.agent.whenIdle("th1");
  const last = orch.requests[0].messages.at(-1)!.content;
  assert.equal(last, `${ULTRATHINK_NOTICE}\n\n${text}`);
  assert.doesNotMatch(last, /<system-notice>[\s\S]*`task` dispatch/);
  assert.match(orch.requests[0].messages[0].content, /Orchestrate mode: the owner set this chat to orchestration/);

  const normal = setup(undefined);
  normal.agent.prompt("th1", text);
  await normal.agent.whenIdle("th1");
  assert.match(normal.requests[0].messages.at(-1)!.content, /^<system-notice>\nMulti-step reasoning[\s\S]*`task` dispatch[\s\S]*ultrathink, then orchestrate the refactor$/);
});

test("btw sends the same history as the loop, keyword notices included, in each mode", async () => {
  for (const mode of ["normal", "orchestrate"] as const) {
    const { agent, requests } = setup(undefined, { mode });
    agent.prompt("th1", "please orchestrate the refactor");
    await agent.whenIdle("th1");
    agent.prompt("th1", "thanks");
    await agent.whenIdle("th1");
    await agent.btw("th1", "which step are we on?");
    const loop = requests[1]!.messages;
    const btw = requests[2]!.messages;
    // The loop's last request plus that turn's answer, then the side question.
    assert.deepEqual(btw.slice(1, -1), [...loop.slice(1), { role: "assistant", content: "ok" }], mode);
    assert.equal(btw[0]!.content.split("\n\n<apollo_harness>")[0], loop[0]!.content.split("\n\n<apollo_harness>")[0], mode);
    assert.match(btw[0]!.content, /Interactive question cards are unavailable/);
    assert.match(loop[0]!.content, /Interactive questions: use Apollo ask_user/);
    assert.deepEqual(requests[2]!.tools, []);
    assert.equal(/`task` dispatch/.test(btw[1]!.content), mode === "normal", mode);
  }
});
