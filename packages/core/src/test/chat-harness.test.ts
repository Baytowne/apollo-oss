// Chat mode in the harness guide and the agent loop: the <chat_mode> section with the chat's scratch folder, the static
// Layout description of the Chat | Work switch, and the `workspace` tool, which a Chat chat is never offered and refuses.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Connection, ToolCallItem } from "@apollo/protocol";
import { Agent, CHAT_WORKSPACE_REFUSAL } from "../agent.js";
import { chatPrompt, harnessContext } from "../harness-context.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(input) });
const tool = (name: string, tier: ToolDefinition["tier"]): ToolDefinition => ({ name, description: name, tier, inputSchema: { type: "object", properties: {} } });
const conn = (id: string, name: string, kind: Connection["kind"]): Connection => ({ id, kind, name, settings: {}, health: "ok", lastCheckedAt: null, lastError: null });

type Plan = (req: ProviderRequest, n: number) => ProviderEvent[];
const reply: Plan = () => [{ type: "text", text: "ok" }, done()];
const firstThen = (events: ProviderEvent[]): Plan => (_req, n) => (n === 1 ? [...events, done("tool_calls")] : [{ type: "text", text: "Done." }, done()]);

/** One agent over a fake provider that records each request; thread "t" is a Chat chat unless `thread` says otherwise. */
function world(plan: Plan, opts: { work?: boolean; home?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "apollo-chat-harness-"));
  const store = new Store(":memory:");
  store.putConnection(conn("local", "This computer", "local"));
  store.putConnection(conn("pc", "Windows PC", "ssh"));
  const requests: ProviderRequest[] = [];
  const counts = new Map<string, number>();
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push({ ...req, signal: undefined });
        const key = req.cacheKey ?? "side";
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        for (const ev of plan(req, n)) yield ev;
      },
    },
    callTool: async () => { throw new Error("no tools"); },
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const tools: PluginHandle = {
    manifest: { id: "tools", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [tool("read_file", "read"), tool("bash", "exec")] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (name) => ({ output: `${name} ok` }),
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider); plugins.add(tools);
  const runner = { home: async () => "/home/u", stat: async () => ({ kind: "dir" as const, size: 0 }), readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, ...(opts.home === false ? {} : { memoryHome: home }) });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "Chat", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...(opts.work ? {} : { surface_v1: "chat" as const }) } });
  const system = (req: ProviderRequest) => req.messages[0]!.content;
  const names = (req: ProviderRequest) => req.tools.map((t) => t.name);
  const toolItem = (threadId: string, id: string) => store.items(threadId).find((it): it is ToolCallItem => it.kind === "tool_call" && it.toolCallId === id);
  return {
    home, store, agent, requests, system, names, toolItem,
    async run(id = "t") { agent.prompt(id, "go"); await agent.whenIdle(id); },
    async close() { await agent.shutdown(); store.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("the guide has a <chat_mode> section only for a Chat chat, with its folder", () => {
  const plain = harnessContext(["read_file", "bash"]);
  assert.doesNotMatch(plain, /<chat_mode>/);
  const chat = harnessContext(["read_file", "bash"], [], undefined, { scratchDir: "/h/chat-files/t1" });
  assert.match(chat, /<chat_mode>[\s\S]*<\/chat_mode>/);
  assert.ok(chat.includes("/h/chat-files/t1"), "the scratch folder is named");
  assert.match(chat, /no project folder/);
  assert.match(chat, /Move to Work in the chat's title menu/);
  assert.match(chat, /You cannot do it for them/);
  assert.match(chat, /say it in prose, with paths/);
  assert.ok(chat.indexOf("<chat_mode>") < chat.indexOf("Layout:"), "the section comes before the general description");
  // With a contained section too, the chat section follows it.
  const both = harnessContext(["read_file"], [], { connection: "Lab VM", approvals: "off" }, { scratchDir: "/h/chat-files/t1" });
  assert.ok(both.indexOf("</contained_engagement>") < both.indexOf("<chat_mode>"));
  // No Apollo home: the section stays, without a folder sentence.
  const bare = chatPrompt({});
  assert.match(bare, /<chat_mode>/);
  assert.doesNotMatch(bare, /working folder/);
});

test("the Layout paragraph describes one sidebar for Chat and Work sessions, where a new session's kind is chosen, and what a Chat session hides; densities are for Work sessions", () => {
  const guide = harnessContext([]);
  assert.match(guide, /one list for every session, Chat and Work alike/);
  assert.match(guide, /folder menu shows and switches which kind a send creates/);
  assert.match(guide, /A Chat session hides the work views \(Trajectory, Subagents, Redzone, Source control\)/);
  assert.doesNotMatch(guide, /Chat \| Work switch at the top/);
  assert.match(guide, /Detail density \(Normal, Thinking, Verbose; Ctrl\+O\) applies to Work sessions/);
  assert.match(guide, /A Chat session shows its reasoning and folds each turn's tool calls and agents into one summary line the same way/);
  assert.equal(guide, harnessContext([]), "static text: the same every time");
});

test("a Chat chat gets the chat section with its chat-files folder and is not offered workspace", async () => {
  const f = world(reply);
  try {
    await f.run();
    const req = f.requests[0]!;
    const dir = join(f.home, "chat-files", "t");
    assert.match(f.system(req), /<chat_mode>/);
    assert.ok(f.system(req).includes(dir), "the chat's own scratch folder is in the guide");
    assert.ok(existsSync(dir), "the folder exists once the guide names it");
    assert.ok(!f.names(req).includes("workspace"), "workspace is not offered");
    assert.ok(f.names(req).includes("read_file") && f.names(req).includes("bash"), "the rest of the tool set stays");
  } finally { await f.close(); }
});

test("an otherwise identical Work chat has no chat section and is still offered workspace (control)", async () => {
  const f = world(reply, { work: true });
  try {
    await f.run();
    const req = f.requests[0]!;
    assert.doesNotMatch(f.system(req), /<chat_mode>/);
    assert.ok(f.names(req).includes("workspace"));
    assert.ok(!existsSync(join(f.home, "chat-files")), "no scratch folder for a Work chat");
  } finally { await f.close(); }
});

test("a Chat chat without an Apollo home still gets the section, without a folder", async () => {
  const f = world(reply, { home: false });
  try {
    await f.run();
    const system = f.system(f.requests[0]!);
    assert.match(system, /<chat_mode>/);
    assert.doesNotMatch(system, /chat-files/);
  } finally { await f.close(); }
});

test("workspace called anyway in a Chat chat refuses and moves nothing", async () => {
  const f = world(firstThen([call("w1", "workspace", { connection: "Windows PC", projectRoot: "D:/Projects/Pompeii" })]));
  try {
    await f.run();
    const item = f.toolItem("t", "w1");
    assert.ok(item, "the call was recorded");
    assert.equal(item!.status, "failed");
    assert.equal(item!.output, CHAT_WORKSPACE_REFUSAL);
    assert.match(CHAT_WORKSPACE_REFUSAL, /Chat-mode chat/);
    assert.match(CHAT_WORKSPACE_REFUSAL, /Move to Work in the chat's title menu/);
    const t = f.store.getThread("t")!;
    assert.equal(t.connectionId, "local");
    assert.equal(t.projectRoot, null);
    assert.equal(t.surface_v1, "chat");
  } finally { await f.close(); }
});

test("an agent of a Chat chat shares its root chat's folder", async () => {
  const f = world(reply);
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { ...f.store.getThread("t")!, id: "kid", title: "Agent", parentThreadId: "t", depth: 1, lineageKind: "subagent", createdAt: at, updatedAt: at } });
  try {
    await f.run("kid");
    const req = f.requests.find((r) => r.cacheKey === "kid")!;
    assert.ok(f.system(req).includes(join(f.home, "chat-files", "t")), "the root chat's folder, not the agent's own");
    assert.ok(!f.names(req).includes("workspace"));
  } finally { await f.close(); }
});

test("a Chat chat's side requests (/btw) carry the chat section too", async () => {
  const f = world(reply);
  try {
    await f.agent.btw("t", "where do my files go?");
    const side = f.requests.at(-1)!;
    assert.match(f.system(side), /<chat_mode>/);
    assert.ok(f.system(side).includes(join(f.home, "chat-files", "t")));
  } finally { await f.close(); }
});
