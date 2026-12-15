import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type {
  MemoryBackend,
  MemoryRecallRequest,
  MemoryRetainRequest,
  PluginHandle,
  ProviderEvent,
  ProviderRequest,
  Runner,
  ToolDefinition,
  ToolResult,
} from "@apollo/plugin-sdk";
import type { ApolloEvent, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { TurnAlerts } from "../alerts.js";
import { decide } from "../approval.js";
import { AttachmentStore } from "../attachments.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";
import { listSubagents } from "../subagents.js";

type Script = (req: ProviderRequest, call: number) => ProviderEvent[];

const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };
const say = (text: string): ProviderEvent[] => [{ type: "text", text }, done];
const toolCall = (id: string, name: string, input: unknown): ProviderEvent[] => [
  { type: "tool_call", id, name, arguments: JSON.stringify(input) },
  { type: "done", finishReason: "tool_calls", usage: null },
];
/** Compaction summaries are requested without tools; turn requests always offer some. */
const isSummary = (req: ProviderRequest) => req.tools.length === 0;
const userTexts = (req: ProviderRequest) => req.messages.filter((m) => m.role === "user").map((m) => m.content);
const isCode = (code: string) => (e: unknown) => e instanceof RpcError && e.code === code;

const TOOLS: ToolDefinition[] = [
  { name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } },
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

interface Options {
  script: Script;
  contextWindow?: number | null;
  tool?: (name: string, input: unknown) => Promise<ToolResult>;
  files?: Record<string, string>;
  knowledge?: string;
  memory?: MemoryBackend;
  dbPath?: string;
  /** Enables attachments with blobs under this home. */
  home?: string;
  thread?: Partial<Thread>;
  alerts?: TurnAlerts;
  /** Owner compaction settings for this agent; omitted keeps Apollo's defaults. */
  compaction?: { threshold?: number; keepRecentTokens?: number };
}

function setup(o: Options) {
  const store = new Store(o.dbPath ?? ":memory:");
  const requests: ProviderRequest[] = [];
  const toolRuns: { name: string; input: unknown }[] = [];
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: {
      id: "fake",
      version: "0.1.0",
      protocolVersion: 1,
      server: "server.js",
      permissions: [],
      contributes: { providers: ["fake"], tools: TOOLS, memory: o.memory !== undefined },
    },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: o.contextWindow ?? null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        for (const ev of o.script(req, requests.length - 1)) yield ev;
      },
    },
    runnerProvider: null,
    memory: o.memory ?? null,
    callTool: async (name, input) => {
      toolRuns.push({ name, input });
      return o.tool ? o.tool(name, input) : { output: "ok" };
    },
    callRpc: async () => null,
    stop: async () => {},
  });
  if (o.knowledge !== undefined) {
    const knowledge: PluginHandle = {
      manifest: { id: "workspace-knowledge", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: {} },
      state: "active",
      error: null,
      provider: null,
      runnerProvider: null,
      memory: null,
      callTool: async () => ({ output: "" }),
      callRpc: async (name) => (name === "context" ? { prompt: o.knowledge } : null),
      stop: async () => {},
    };
    plugins.add(knowledge);
  }
  const files = o.files ?? {};
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async (path) => ({ text: files[path] ?? "", truncated: false }),
    writeFile: async () => {},
    stat: async (path) => (Object.hasOwn(files, path) ? { kind: "file", size: files[path].length } : path === "/home/u/work/proj" ? { kind: "dir", size: 0 } : null),
    listDir: async () => [],
    home: async () => "/home/u",
  };
  const attachments = o.home ? new AttachmentStore(o.home, store.db) : undefined;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, attachments, ...(o.compaction ? { compactionSettings: () => ({ ...o.compaction, idle: false }) } : {}), ...(o.alerts ? { alerts: o.alerts } : {}) });
  if (!store.getThread("th1")) {
    const at = new Date().toISOString();
    store.appendEvent({
      type: "thread/created",
      thread: {
        id: "th1",
        title: "t",
        projectRoot: "/home/u/work/proj",
        projectLabel: "proj",
        connectionId: "c1",
        model: "fake/test",
        mode: "normal",
        autonomy: "low",
        status: "idle",
        createdAt: at,
        updatedAt: at,
        usage: null,
        ...o.thread,
      },
    });
  }
  return { store, agent, plugins, requests, toolRuns, attachments };
}

function next<T extends ApolloEvent["type"]>(store: Store, type: T): Promise<Extract<ApolloEvent, { type: T }>> {
  const { promise, resolve } = Promise.withResolvers<Extract<ApolloEvent, { type: T }>>();
  const off = store.onEvent((env) => {
    if (env.event.type !== type) return;
    off();
    resolve(env.event as Extract<ApolloEvent, { type: T }>);
  });
  return promise;
}

async function turn(agent: Agent, text: string, ids?: string[]) {
  agent.prompt("th1", text, ids);
  await agent.whenIdle("th1");
}

for (const [contextWindow, message] of [
  [1_000_000, "Prompt is too long · the request is ~1180802 tokens (limit 1000000)"],
  [null, "Codex request failed: Input exceeds the maximum length of 1048576 characters."],
] as const) test(`provider overflow recovers with ${contextWindow ?? "unknown"} context window`, async () => {
  let overflowed = false;
  const { store, agent, requests } = setup({
    contextWindow,
    script: (req) => {
      if (isSummary(req)) return [{ type: "text", text: "earlier work summarized" }, { type: "done", finishReason: "stop", usage: null }];
      if (userTexts(req).at(-1) === "four" && !overflowed) {
        overflowed = true;
        return [{ type: "error", message, retryable: false }];
      }
      return [{ type: "text", text: "ok" }, { type: "done", finishReason: "stop", usage: null }];
    },
  });
  for (const t of ["one", "two", "three", "four"]) await turn(agent, t);
  const snap = store.snapshot("th1");
  assert.equal(snap.turns.at(-1)?.status, "completed");
  assert.equal(requests.filter(isSummary).length, 1);
  const retry = requests.at(-1)!;
  assert.match(userTexts(retry)[0], /<conversation_summary>\nearlier work summarized/);
  assert.ok(!userTexts(retry).includes("one"), "the retry carries the summary, not the summarized turns");
  assert.deepEqual(snap.items.filter((i) => i.kind === "user_message").map((i) => i.text), ["one", "two", "three", "four"], "compaction preserves the visible transcript");
  store.close();
});

function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "apollo-agent-"));
  return fn(home).finally(() => rmSync(home, { recursive: true, force: true }));
}

test("system prompt joins user context and project rules, project rules taking precedence; recall rides on the user turn", async () => {
  const memory: MemoryBackend = { invalidate: async () => [],
    recall: async () => [{ id: "m1", text: "RECALLED FACT", type: "world", tags: [], date: null }],
    retain: async () => {},
    mentalModels: async () => null,
  };
  const { store, agent, requests } = setup({
    script: () => say("hi"),
    knowledge: `<user_rules source="imported">GLOBAL RULE</user_rules>\n\n<skills>\n- lint: run lint\n</skills>`,
    memory,
    files: {
      "/home/u/AGENTS.md": "HOME FILE",
      "/home/u/work/AGENTS.md": "ANCESTOR RULE",
      "/home/u/work/proj/AGENTS.md": "PROJECT AGENTS\n@docs/extra.md",
      "/home/u/work/proj/docs/extra.md": "IMPORTED NOTE",
      "/home/u/work/proj/.omp/RULES.md": "PROJECT RULES",
    },
  });
  await turn(agent, "hello");
  const system = requests[0].messages[0].content;
  const order = ["GLOBAL RULE", "- lint: run lint", "ANCESTOR RULE", "PROJECT AGENTS\nIMPORTED NOTE", "PROJECT RULES"].map((s) => system.indexOf(s));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `order ${order}`);
  assert.doesNotMatch(system, /RECALLED FACT/);
  assert.match(requests[0].messages.at(-1)!.content, /<assistant_context>\n<memories>[\s\S]*RECALLED FACT[\s\S]*<\/assistant_context>\n\nhello$/);
  assert.doesNotMatch(system, /HOME FILE/);
  assert.match(system, /later file wins/);
  assert.ok(requests[0].tools.some((t) => t.name === "task" && t.tier === "exec"));
  store.close();
});

test("text and image attachments reach the provider by reference; PDFs fail before the turn", () =>
  withHome(async (home) => {
    const { store, agent, requests, attachments } = setup({ script: () => say("seen"), home });
    const notes = attachments!.put("notes.md", "text/markdown", Buffer.from("hello notes").toString("base64"));
    const image = attachments!.put("shot.png", "image/png", PNG.toString("base64"));
    const pdf = attachments!.put("spec.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF").toString("base64"));

    assert.throws(() => agent.prompt("th1", "read this", [pdf.id]), (e: unknown) => isCode("invalid_params")(e) && /PDF attachments are not supported/.test((e as Error).message));
    assert.throws(() => agent.prompt("th1", "x", ["f".repeat(64)]), isCode("not_found"));
    assert.equal(store.countTurns("th1"), 0);

    await turn(agent, "look", [notes.id, image.id]);
    const user = requests[0].messages.find((m) => m.role === "user")!;
    assert.match(user.content, /^look\n\n<attachment name="notes\.md" mimeType="text\/markdown">\nhello notes\n<\/attachment>/);
    assert.match(user.content, /<attachment name="shot\.png" mimeType="image\/png" \/>/);
    assert.deepEqual(user.images, [{ mimeType: "image/png", dataBase64: PNG.toString("base64") }]);

    const item = store.snapshot("th1").items.find((i) => i.kind === "user_message");
    assert.deepEqual(item?.kind === "user_message" && item.attachments, [notes, image]);
    const log = JSON.stringify(store.threadEvents("th1"));
    assert.ok(!log.includes(PNG.toString("base64")) && !log.includes("hello notes"), "no attachment bytes in events");
    store.close();
  }));

test("tool policy: deny is absolute, ask forces a prompt, allow skips autonomy but not hard deny", async () => {
  const none = new Set<string>();
  assert.equal(decide("read", "high", "read_file", {}, none, "ask"), "ask");
  assert.equal(decide("exec", "off", "bash", { command: "make" }, none, "allow"), "allow");
  assert.equal(decide("exec", "high", "bash", { command: "rm -rf /" }, none, "allow"), "deny");
  assert.equal(decide("exec", "high", "bash", { command: "ls" }, new Set(["bash:ls"]), "deny"), "deny");

  const allowAsk = setup({
    script: (req) => {
      const tools = req.messages.filter((m) => m.role === "tool").length;
      return tools === 0 ? toolCall("c1", "bash", { command: "make" }) : tools === 1 ? toolCall("c2", "read_file", { path: "a" }) : say("done");
    },
    thread: { autonomy: "off" },
  });
  allowAsk.plugins.toolPolicy = { bash: "allow", read_file: "ask" };
  const requested = next(allowAsk.store, "approval/requested");
  allowAsk.agent.prompt("th1", "go");
  const { request } = await requested;
  assert.equal(request.toolName, "read_file");
  assert.deepEqual(allowAsk.toolRuns.map((r) => r.name), ["bash"], "bash ran without approval at autonomy off");
  allowAsk.agent.resolveApproval("th1", request.requestId, "allow_once");
  await allowAsk.agent.whenIdle("th1");
  assert.deepEqual(allowAsk.toolRuns.map((r) => r.name), ["bash", "read_file"]);
  allowAsk.store.close();

  const denied = setup({ script: (_req, n) => (n === 0 ? toolCall("c1", "bash", { command: "ls" }) : say("ok")), thread: { autonomy: "high" } });
  denied.plugins.toolPolicy = { bash: "deny" };
  await turn(denied.agent, "list");
  assert.ok(!denied.requests[0].tools.some((t) => t.name === "bash"));
  const tool = denied.store.snapshot("th1").items.find((i) => i.kind === "tool_call");
  assert.ok(tool?.kind === "tool_call" && tool.status === "denied" && tool.output === "Denied by tool policy.");
  assert.equal(denied.toolRuns.length, 0);
  denied.store.close();
});

test("task tool runs a visible child thread and returns its real answer", async () => {
  const { store, agent, requests, plugins } = setup({
    script: (req) => {
      if (req.cacheKey !== "th1") return say("child answer: 42");
      return req.messages.at(-1)?.role === "tool" ? say("parent done") : toolCall("t1", "task", { task: "compute the answer", title: "Calc" });
    },
  });
  plugins.toolPolicy = { task: "allow" };
  const created = next(store, "thread/created");
  await turn(agent, "delegate");

  const [child] = listSubagents(store, "th1");
  assert.equal((await created).thread.id, child.id);
  assert.deepEqual([child.parentThreadId, child.depth, child.lineageKind, child.title, child.status], ["th1", 1, "subagent", "Calc", "idle"]);
  const childSnap = store.snapshot(child.id);
  assert.deepEqual(childSnap.turns.map((t) => t.status), ["completed"]);
  assert.deepEqual(childSnap.items.filter((i) => i.kind !== "model_request").map((i) => i.kind === "user_message" || i.kind === "assistant_message" ? i.text : i.kind), ["compute the answer", "child answer: 42"]);
  assert.match(requests.find((r) => r.cacheKey === child.id)!.messages[0].content, /subagent/);

  const tool = store.snapshot("th1").items.find((i) => i.kind === "tool_call");
  assert.ok(tool?.kind === "tool_call" && tool.status === "completed");
  assert.match(tool.output!, new RegExp(`Subagent thread ${child.id} completed\\.\\nRole: none \\(no role; this chat's model\\); all tools; requests 1/200\\.\\n\\nchild answer: 42`));
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  store.close();
});

test("manual compaction stores summary + boundary, keeps the transcript, and survives restart", () =>
  withHome(async (home) => {
    const dbPath = join(home, "core.db");
    const script: Script = (req, n) => (isSummary(req) ? say("SUMMARY OF EARLY WORK") : say(`reply ${n}`));
    const first = setup({ script, dbPath, home });
    await turn(first.agent, "first question");
    await assert.rejects(first.agent.compact("th1"), (e: unknown) => isCode("invalid_params")(e) && /Nothing to compact/.test((e as Error).message));
    await turn(first.agent, "second question");
    await turn(first.agent, "third question");

    const res = await first.agent.compact("th1");
    assert.equal(res.summary, "SUMMARY OF EARLY WORK");
    const summaryReq = first.requests.find(isSummary)!;
    assert.match(summaryReq.messages.at(-1)!.content, /first question/);
    assert.doesNotMatch(summaryReq.messages.at(-1)!.content, /second question|third question/);

    const snap = first.store.snapshot("th1");
    const firstReply = snap.items.find((i) => i.kind === "assistant_message")!;
    // The boundary is the first event of the last summarized item: history hides items by their first event.
    const boundary = Math.min(
      ...first.store.threadEvents("th1").filter((e) => (e.event.type === "item/completed" || e.event.type === "item/started") && e.event.item.id === firstReply.id).map((e) => e.seq),
    );
    assert.equal(res.throughSeq, boundary);
    assert.deepEqual([snap.thread.summary, snap.thread.compactedThroughSeq], ["SUMMARY OF EARLY WORK", boundary]);
    assert.deepEqual(snap.items.filter((i) => i.kind === "user_message").map((i) => i.kind === "user_message" && i.text), ["first question", "second question", "third question"]);
    const divider = snap.items.at(-1);
    assert.ok(divider?.kind === "notice" && /^Compacted 2 earlier items/.test(divider.text));
    first.store.close();

    const second = setup({ script, dbPath, home });
    const notes = second.attachments!.put("n.txt", "text/plain", Buffer.from("restart notes").toString("base64"));
    await turn(second.agent, "fourth question", [notes.id]);
    const req = second.requests[0];
    assert.doesNotMatch(req.messages[0].content, /SUMMARY OF EARLY WORK/, "the summary is conversation, not system prompt");
    assert.equal(req.messages[1].content, "<conversation_summary>\nSUMMARY OF EARLY WORK\n</conversation_summary>");
    assert.deepEqual(userTexts(req).slice(1).map((t) => t.split("\n")[0]), ["second question", "third question", "fourth question"]);
    assert.match(userTexts(req)[3], /restart notes/);
    assert.ok(!JSON.stringify(req.messages).includes("first question"));
    second.store.close();
  }));

test("compaction summarizer gets scoped memory as background; memory failure does not block compaction", async () => {
  const recalls: MemoryRecallRequest[] = [];
  const retained: MemoryRetainRequest[] = [];
  const mmTags: (string | null)[] = [];
  const memory: MemoryBackend = { invalidate: async () => [],
    recall: async (req) => {
      recalls.push(req);
      return [{ id: "m1", text: "BACKGROUND FACT", type: "world", tags: [], date: "2026-09-01" }];
    },
    retain: async (req) => void retained.push(req),
    mentalModels: async (tag) => {
      mmTags.push(tag);
      return "<mental_models>\nMM NOTE\n</mental_models>";
    },
  };
  const script: Script = (req) => (isSummary(req) ? say("SUMMARY <background_memory>leak</background_memory>") : say("ok"));
  const ok = setup({ script, memory });
  for (const t of ["first question", "second question", "third question"]) await turn(ok.agent, t);
  recalls.length = 0;
  mmTags.length = 0;
  const res = await ok.agent.compact("th1");

  assert.equal(res.summary, "SUMMARY");
  assert.deepEqual(recalls, [{ query: "third question", scope: { projectTag: "project:proj" }, maxTokens: 512 }]);
  assert.deepEqual(mmTags, ["project:proj"]);
  const req = ok.requests.find(isSummary)!;
  assert.deepEqual(req.messages.map((m) => m.role), ["system", "user"]);
  assert.match(req.messages[0].content, /^You write a summary[^\n]*no tools[^\n]*plain text only\.\n\nBackground memory[\s\S]*<background_memory>\nMM NOTE\n- BACKGROUND FACT \(2026-09-01\)\n<\/background_memory>$/);
  assert.doesNotMatch(req.messages[1].content, /BACKGROUND FACT|MM NOTE/);
  assert.equal(ok.store.getThread("th1")?.summary, "SUMMARY");
  const log = JSON.stringify(ok.store.threadEvents("th1"));
  assert.ok(!log.includes("MM NOTE"), "the summarizer's background never enters the event log");
  // Turn recall is stored only as each user message's model context, so later requests replay it unchanged.
  const userContexts = ok.store.items("th1").flatMap((i) => (i.kind === "user_message" ? [i.modelContext ?? ""] : []));
  assert.ok(userContexts.length === 3 && userContexts.every((c) => c.includes("BACKGROUND FACT")));
  assert.ok(!JSON.stringify(ok.store.items("th1").filter((i) => i.kind !== "user_message")).includes("BACKGROUND FACT"));
  assert.ok(!JSON.stringify(ok.store.getThread("th1")).includes("BACKGROUND FACT"), "the summary carries no memory");
  await tick();
  assert.ok(retained.length > 0 && retained.every((r) => !/BACKGROUND FACT|MM NOTE/.test(r.content)));
  ok.store.close();

  const failing: MemoryBackend = { invalidate: async () => [],
    recall: async () => {
      throw new Error("hindsight down");
    },
    retain: async () => {},
    mentalModels: async () => {
      throw new Error("hindsight down");
    },
  };
  const down = setup({ script, memory: failing });
  for (const t of ["first question", "second question", "third question"]) await turn(down.agent, t);
  assert.equal((await down.agent.compact("th1")).summary, "SUMMARY");
  // Without memory the system message still says the request has no tools.
  const plain = down.requests.find(isSummary)!;
  assert.deepEqual(plain.messages.map((m) => m.role), ["system", "user"]);
  assert.match(plain.messages[0].content, /no tools/);
  assert.doesNotMatch(plain.messages[0].content, /background_memory/);
  down.store.close();
});

test("subagent compaction does not independently recall or retain owner memory", async () => {
  let reads = 0, writes = 0;
  const memory: MemoryBackend = { invalidate: async () => [],
    recall: async () => { reads++; return []; },
    mentalModels: async () => { reads++; return null; },
    retain: async () => { writes++; },
  };
  const child = setup({ memory, script: req => isSummary(req) ? say("SUMMARY") : say("ok") });
  child.store.updateThread("th1", { lineageKind: "subagent", parentThreadId: "owner" });
  for (const text of ["first", "second", "third"]) await turn(child.agent, text);
  assert.equal((await child.agent.compact("th1")).summary, "SUMMARY");
  await tick();
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  child.store.close();
});

test("auto-compacts when the estimate crosses 85% of a finite context window, keeping whole user turns only while they fit", async () => {
  const script: Script = (req) => (isSummary(req) ? say("AUTO SUMMARY") : say("ok"));
  const { store, agent, requests } = setup({ script, contextWindow: 3_000, compaction: { threshold: 0.85, keepRecentTokens: 0 } });
  await turn(agent, "one ".repeat(1_000));
  assert.equal(store.getThread("th1")?.summary ?? null, null);
  // Two ~1.3k-token turns plus the system prompt cross 85% of 3k, and keeping both would stay over it.
  await turn(agent, "two ".repeat(1_000));
  assert.equal(store.getThread("th1")?.summary, "AUTO SUMMARY");
  assert.match(requests.find(isSummary)!.messages.at(-1)!.content, /User: one one/);
  const second = requests.at(-1)!;
  assert.ok(!isSummary(second));
  assert.deepEqual(userTexts(second).map((t) => t.slice(0, 4)), ["<con", "two "]);
  await turn(agent, "three ".repeat(700));

  const last = requests.at(-1)!;
  assert.ok(!isSummary(last));
  assert.doesNotMatch(last.messages[0].content, /AUTO SUMMARY/);
  assert.deepEqual(userTexts(last).map((t) => t.slice(0, 4)), ["<con", "thre"]);
  assert.ok(store.snapshot("th1").items.some((i) => i.kind === "notice" && i.text.startsWith("Compacted")));

  const none = setup({ script, contextWindow: null });
  for (const t of ["one ".repeat(5_000), "two", "three"]) await turn(none.agent, t);
  assert.ok(!none.requests.some(isSummary), "unknown window never auto-compacts");
  none.store.close();
  store.close();
});


test("child agents do not receive the owner question tool", async () => {
  const { store, agent, requests } = setup({ script: () => say("done"), thread: { lineageKind: "subagent", parentThreadId: "parent", depth: 1 } });
  agent.prompt("th1", "work");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.tools.some(t => t.name === "ask_user"), false);
  store.close();
});

test("mental models stay frozen in the system prompt; changes ride on the next message once; a compaction or failed read is handled", async () => {
  let mm: string | Error = "## Prefs\n- likes tea";
  const memory: MemoryBackend = { invalidate: async () => [], recall: async () => [], retain: async () => {},
    mentalModels: async () => { if (mm instanceof Error) throw mm; return mm; } };
  const { store, agent, requests } = setup({
    script: (req) => (isSummary(req) ? [{ type: "text", text: "summary" }, { type: "done", finishReason: "stop", usage: null }] : say("ok")),
    memory,
  });
  const sys = (i: number) => requests.filter((r) => !isSummary(r))[i]!.messages[0].content;
  const last = (i: number) => requests.filter((r) => !isSummary(r))[i]!.messages.at(-1)!.content;
  await turn(agent, "one");
  assert.match(sys(0), /likes tea/);
  mm = "## Prefs\n- likes coffee";
  await turn(agent, "two");
  assert.equal(sys(1), sys(0), "system prompt unchanged mid-chat");
  assert.match(last(1), /<mental_models_update>[\s\S]*New or revised:\n- likes coffee[\s\S]*No longer current:\n- likes tea[\s\S]*two$/);
  await turn(agent, "three");
  assert.equal(sys(2), sys(0));
  assert.doesNotMatch(last(2), /mental_models_update/, "an update is delivered once");
  assert.match(requests.filter((r) => !isSummary(r))[2]!.messages.map((m) => m.content).join("\n"), /<mental_models_update>[\s\S]*two/, "and replays with its message");
  mm = new Error("hindsight down");
  await turn(agent, "four");
  assert.equal(sys(3), sys(0), "a failed read keeps the frozen copy");
  mm = "## Prefs\n- likes coffee";
  await agent.compact("th1");
  await turn(agent, "five");
  assert.match(sys(4), /likes coffee/, "a compaction loads a fresh copy");
  assert.doesNotMatch(sys(4), /likes tea/);
  assert.doesNotMatch(last(4), /mental_models_update/);
  store.close();
});

test("a turn the owner started from the phone settles with a phone alert once; a system turn after it carries none", async () => {
  const kv = new Map<string, string>();
  const alerts = new TurnAlerts({ getKv: (k) => kv.get(k) ?? null, setKv: (k, v) => void kv.set(k, v) });
  const { store, agent } = setup({ script: () => say("done"), alerts });
  const settled = () => store.threadEvents("th1").map((e) => e.event).filter((e) => e.type === "run/settled");
  alerts.arm("th1", "ios");
  await turn(agent, "build it");
  assert.equal(settled().at(-1)?.type === "run/settled" && settled().at(-1)!.alert, "phone");
  await turn(agent, "[job result delivered]"); // nothing re-armed it, like a background job's result turn
  const last = settled().at(-1)!;
  assert.equal(last.type === "run/settled" && last.alert, undefined);
  alerts.arm("th1", "desktop");
  await turn(agent, "from the PC");
  const pc = settled().at(-1)!;
  assert.equal(pc.type === "run/settled" && pc.alert, "desktop");
  store.close();
});
