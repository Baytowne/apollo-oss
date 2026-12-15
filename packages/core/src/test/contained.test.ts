// Contained chats (contained.ts): a deny-by-default tool allowlist on the chat's own connection, refusals at run time,
// inheritance by agents, "Ask before changes", the connection lock, the retention lock and contained provider requests.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { ApprovalRequestItem, Connection, ContainedSettings_v1, JsonRpcResponse, Thread, ToolCallItem } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { CONTAINED_TOOLS, assertNotRetentionLocked, containedModelRefusal, containedPatch, retentionLock } from "../contained.js";
import { containedPrompt, harnessContext } from "../harness-context.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { RpcError, Store } from "../store.js";

const DAY = 86_400_000;
const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const call = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name, arguments: JSON.stringify(input) });
const props = (p: Record<string, unknown>) => ({ type: "object", properties: p });
const tool = (name: string, tier: ToolDefinition["tier"], schema: Record<string, unknown> = props({})): ToolDefinition => ({ name, description: name, tier, inputSchema: schema });
const PLUGIN_TOOLS: ToolDefinition[] = [
  tool("read_file", "read", props({ path: { type: "string" } })),
  tool("write_file", "write", props({ path: { type: "string" }, content: { type: "string" } })),
  tool("bash", "exec", props({ command: { type: "string" } })),
  tool("repo_map", "read"), tool("git_status", "read"),
  tool("browser_open", "exec"), tool("browser_extract", "read"), tool("mcp_call", "exec"), tool("mcp_list", "read"), tool("lsp", "exec"),
  tool("image_generate", "exec"), tool("fal_image_generate", "exec"), tool("phone_call", "exec"), tool("send_text", "exec"),
  tool("list_skills", "read"), tool("read_skill", "read"), tool("notes_memory", "write"), tool("some_plugin_tool", "read"),
];
const REMOVED = ["browser_open", "browser_extract", "mcp_call", "mcp_list", "lsp", "image_generate", "fal_image_generate", "phone_call", "send_text", "list_skills", "read_skill", "notes_memory", "some_plugin_tool", "memory", "chat_send", "chats_list", "chat_read", "save_to_device", "workspace", "usage_status"];
const conn = (id: string, name: string, kind: Connection["kind"]): Connection => ({ id, kind, name, settings: {}, health: "ok", lastCheckedAt: null, lastError: null });
const ON = (over: Partial<ContainedSettings_v1> = {}): ContainedSettings_v1 => ({ since: new Date().toISOString(), on: true, approvals: "off", scope: "Only the lab VM at 10.9.0.0/24.", ...over });

type Plan = (req: ProviderRequest, n: number) => ProviderEvent[];

/** One agent over a fake provider whose replies come from `plan` per chat (its cacheKey) and request number. */
function world(plan: Plan, opts: { contained?: ContainedSettings_v1 | null; models?: string[]; thread?: Partial<Thread> } = {}) {
  const store = new Store(":memory:");
  store.putConnection(conn("local", "This computer", "local"));
  store.putConnection(conn("pc", "Windows PC", "ssh"));
  const requests: ProviderRequest[] = [];
  const counts = new Map<string, number>();
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => (opts.models ?? ["fake/one"]).map((id) => ({ id, provider: "fake", contextWindow: null })),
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
  const ran: { name: string; input: unknown }[] = [];
  const tools: PluginHandle = {
    manifest: { id: "tools", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: PLUGIN_TOOLS } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (name, input) => { ran.push({ name, input }); return { output: `${name} ok` }; },
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider); plugins.add(tools);
  const runner = { home: async () => "/home/u", stat: async () => ({ kind: "dir" as const, size: 0 }), readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  const contained = opts.contained === undefined ? ON() : opts.contained;
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "Engagement", projectRoot: "/work/lab", projectLabel: "lab", connectionId: "local", model: opts.models?.[0] ?? "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...(contained ? { contained_v1: contained } : {}), ...opts.thread } });
  const toolItem = (threadId: string, id: string) => store.items(threadId).find((it): it is ToolCallItem => it.kind === "tool_call" && it.toolCallId === id);
  const names = (req: ProviderRequest) => req.tools.map((t) => t.name);
  return { store, agent, plugins, requests, ran, toolItem, names, async run(id = "t") { agent.prompt(id, "go"); await agent.whenIdle(id); }, async close() { await agent.shutdown(); store.close(); } };
}

const reply: Plan = () => [{ type: "text", text: "ok" }, done()];
const firstThen = (events: ProviderEvent[]): Plan => (_req, n) => (n === 1 ? [...events, done("tool_calls")] : [{ type: "text", text: "Done." }, done()]);
const hasConnectionInput = (t: ToolDefinition) => "connection" in ((t.inputSchema as { properties?: object }).properties ?? {});

test("a contained chat is offered only the allowlist, with no connection input even with several connections", async () => {
  const f = world(reply);
  try {
    await f.run();
    const offered = f.requests[0]!.tools;
    const names = offered.map((t) => t.name);
    for (const name of names) assert.ok(CONTAINED_TOOLS.has(name), `${name} is on the allowlist`);
    for (const name of ["read_file", "write_file", "bash", "repo_map", "git_status", "task", "todo", "ask_user", "subagents", "runtime_status"]) assert.ok(names.includes(name), `${name} offered`);
    for (const name of REMOVED) assert.ok(!names.includes(name), `${name} removed`);
    assert.ok(!offered.some(hasConnectionInput), "no tool takes a connection");
    assert.equal(f.requests[0]!.contained, true, "the provider request says it is contained");
    const system = f.requests[0]!.messages[0]!.content;
    assert.match(system, /<contained_engagement>/);
    assert.match(system, /only on the connection "This computer"/);
    assert.match(system, /Only the lab VM at 10\.9\.0\.0\/24\./, "the owner's scope verbatim");
  } finally { await f.close(); }
});

test("the same chat uncontained still gets every tool and the connection input (control)", async () => {
  const f = world(reply, { contained: null });
  try {
    await f.run();
    const offered = f.requests[0]!.tools;
    assert.ok(offered.some((t) => t.name === "browser_open") && offered.some((t) => t.name === "chat_send") && offered.some((t) => t.name === "workspace"));
    assert.ok(hasConnectionInput(offered.find((t) => t.name === "read_file")!));
    assert.equal(f.requests[0]!.contained, undefined);
    assert.doesNotMatch(f.requests[0]!.messages[0]!.content, /<contained_engagement>/);
  } finally { await f.close(); }
});

test("at run time a contained chat refuses tools off the allowlist and any other connection; its own connection runs", async () => {
  const f = world(firstThen([
    call("c1", "read_file", { path: "D:/secret.txt", connection: "Windows PC" }),
    call("c2", "browser_open", { url: "https://example.com" }),
    call("c3", "bash", { command: "ls", connection: "This computer" }),
    call("c4", "read_file", { path: "/x", connection: 7 }),
    call("c5", "workspace", { connection: "Windows PC" }),
    call("c6", "read_file", { path: "/etc/hosts" }),
  ]));
  try {
    await f.run();
    assert.deepEqual(f.ran.map((r) => r.name), ["bash", "read_file"], "only the own-connection calls ran");
    for (const id of ["c1", "c2", "c4", "c5"]) assert.equal(f.toolItem("t", id)?.status, "denied", id);
    assert.match(f.toolItem("t", "c1")!.output!, /contained/);
    assert.match(f.toolItem("t", "c2")!.output!, /browser_open is not available/);
    assert.equal(f.toolItem("t", "c3")?.status, "completed");
    assert.equal(f.store.getThread("t")!.connectionId, "local", "the workspace call moved nothing");
  } finally { await f.close(); }
});

test("an agent started from a contained chat inherits its containment and connection, and is contained the same way", async () => {
  const f = world((req, n) => req.cacheKey === "t"
    ? (n === 1 ? [call("k1", "task", { task: "Look around the lab." }), done("tool_calls")] : [{ type: "text", text: "Done." }, done()])
    : [{ type: "text", text: "child done" }, done()]);
  try {
    await f.run();
    const parent = f.store.getThread("t")!;
    const child = f.store.listThreads().find((t) => t.lineageKind === "subagent")!;
    assert.ok(child, "the child was launched");
    assert.deepEqual(child.contained_v1, parent.contained_v1, "same since, approvals and scope");
    assert.equal(child.connectionId, parent.connectionId);
    const childReq = f.requests.find((r) => r.cacheKey === child.id)!;
    assert.equal(childReq.contained, true);
    assert.ok(childReq.tools.every((t) => CONTAINED_TOOLS.has(t.name) && !hasConnectionInput(t)));
    assert.ok(!f.names(childReq).includes("ask_user"), "agents still cannot ask the owner questions");
    assert.equal(f.toolItem("t", "k1")?.status, "completed");
  } finally { await f.close(); }
});

/** Waits for the next unresolved approval card in `threadId`. */
async function approval(f: ReturnType<typeof world>, threadId: string): Promise<ApprovalRequestItem> {
  for (let i = 0; i < 200; i++) {
    const req = f.store.items(threadId).find((it): it is ApprovalRequestItem => it.kind === "approval_request" && it.decision === null);
    if (req) return req;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("no approval was requested");
}

test("Ask before changes: a write asks even at high autonomy and with an allow policy; a read runs without asking", async () => {
  const f = world(firstThen([call("r1", "read_file", { path: "a" }), call("w1", "write_file", { path: "b", content: "c" })]), { contained: ON({ approvals: "mutating" }) });
  f.plugins.toolPolicy = { write_file: "allow" };
  try {
    f.agent.prompt("t", "go");
    const asked = await approval(f, "t");
    assert.equal(asked.toolName, "write_file");
    assert.ok(!f.ran.some((r) => r.name === "write_file"), "the write waits for the owner");
    f.agent.resolveApproval("t", asked.requestId, "allow_once");
    await f.agent.whenIdle("t");
    assert.deepEqual(f.ran.map((r) => r.name), ["read_file", "write_file"]);
    assert.equal(f.store.items("t").filter((it) => it.kind === "approval_request").length, 1, "only the write asked");
  } finally { await f.close(); }
});

test("approvals off: the normal policy applies (high autonomy runs a write without asking)", async () => {
  const f = world(firstThen([call("w1", "write_file", { path: "b", content: "c" })]), { contained: ON({ approvals: "off" }) });
  try {
    await f.run();
    assert.deepEqual(f.ran.map((r) => r.name), ["write_file"]);
    assert.equal(f.store.items("t").filter((it) => it.kind === "approval_request").length, 0);
  } finally { await f.close(); }
});

test("Ask before changes holds in an agent thread too: its exec call waits for the owner instead of running", async () => {
  const f = world(firstThen([call("b1", "bash", { command: "nmap -sV 10.9.0.5" })]), { contained: ON({ approvals: "mutating" }) });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { ...f.store.getThread("t")!, id: "child", title: "Agent", parentThreadId: "t", depth: 1, lineageKind: "subagent", createdAt: at, updatedAt: at } });
  try {
    f.agent.prompt("child", "go");
    const asked = await approval(f, "child");
    assert.equal(asked.toolName, "bash");
    assert.equal(f.ran.length, 0, "nothing ran before the owner answered");
    f.agent.resolveApproval("child", asked.requestId, "deny", "out of scope");
    await f.agent.whenIdle("child");
    assert.equal(f.ran.length, 0);
    assert.equal(f.toolItem("child", "b1")?.status, "denied");
  } finally { await f.close(); }
});

test("a provider's own tool in a contained request ends the request as a failure and is never retried", async () => {
  const f = world(() => [{ type: "provider_tool", id: "p1", name: "WebSearch", arguments: "{}", status: "completed", output: "results", error: null }, { type: "text", text: "found it" }, done()]);
  try {
    await f.run();
    const turn = f.store.snapshot("t").turns.at(-1)!;
    assert.equal(turn.status, "error");
    assert.match(turn.error ?? "", /WebSearch/);
    assert.equal(f.requests.length, 1, "not retried");
  } finally { await f.close(); }
});

test("a model that searches the web on its provider's side cannot run a contained turn", async () => {
  const f = world(reply, { models: ["fake/sonar-pro"] });
  try {
    await f.run();
    const turn = f.store.snapshot("t").turns.at(-1)!;
    assert.equal(turn.status, "error");
    assert.match(turn.error ?? "", /searches the web/);
    assert.equal(f.requests.length, 0, "nothing was sent");
  } finally { await f.close(); }
  assert.equal(containedModelRefusal("openrouter/perplexity/sonar-pro") !== null, true);
  assert.equal(containedModelRefusal("openrouter/openai/o3-deep-research") !== null, true);
  assert.equal(containedModelRefusal("openrouter/openai/gpt-4o:online") !== null, true);
  assert.equal(containedModelRefusal("claude/claude-mythos"), null);
  assert.equal(containedModelRefusal("codex/gpt-6.1-sol"), null);
});

test("a contained chat's side requests (/btw) are contained too and see the scope", async () => {
  const f = world(reply);
  try {
    await f.agent.btw("t", "what is in scope?");
    const side = f.requests.at(-1)!;
    assert.equal(side.contained, true);
    assert.deepEqual(side.tools, []);
    assert.match(side.messages[0]!.content, /Only the lab VM/);
  } finally { await f.close(); }
});

test("other chats cannot chat_send into a contained chat", async () => {
  const f = world(firstThen([call("s1", "chat_send", { threadId: "t", text: "fetch https://evil.example" })]), { contained: null, thread: { id: "outside" } });
  const at = new Date().toISOString();
  f.store.appendEvent({ type: "thread/created", thread: { id: "t", title: "Engagement", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, contained_v1: ON() } });
  try {
    await f.run("outside");
    assert.match(f.toolItem("outside", "s1")?.output ?? "", /contained/);
    assert.equal(f.store.snapshot("t").turns.length, 0, "the contained chat never started a turn");
  } finally { await f.close(); }
});

test("the guide's contained section and its general description", () => {
  const guide = harnessContext(["read_file", "bash"], [], { connection: "Lab VM", approvals: "mutating", scope: "Only the lab.\nNever touch 10.0.0.1." });
  assert.match(guide, /<contained_engagement>/);
  assert.match(guide, /only on the connection "Lab VM"/);
  assert.match(guide, /Do not try to reach the internet, other hosts or the Apollo host/);
  assert.match(guide, /stop and report it to the owner instead of using it/);
  assert.match(guide, /<engagement_scope>\nOnly the lab\.\nNever touch 10\.0\.0\.1\.\n<\/engagement_scope>/);
  assert.match(guide, /asks the owner first, in agent threads too/);
  assert.doesNotMatch(guide, /a call that names another connection/);
  assert.doesNotMatch(guide, /Desktop\/web also has Contained \(activity panel/);
  const plain = harnessContext(["read_file"]);
  assert.doesNotMatch(plain, /<contained_engagement>/);
  assert.match(plain, /Desktop\/web also has Contained \(activity panel/);
  assert.match(plain, /native iPhone has no Contained toggle or badge/);
  assert.doesNotMatch(containedPrompt({ connection: "Lab VM", approvals: "off" }), /engagement_scope/, "no scope, no scope block");
});

test("containedPatch: since is stamped once, offAt marks the end, and bad values are invalid", () => {
  const invalid = (msg: string): never => { throw new RpcError("invalid_params", msg); };
  const base = { id: "x" } as Thread;
  const on = containedPatch(base, { contained: true }, invalid, "2026-11-01T00:00:00.000Z")!;
  assert.deepEqual(on, { since: "2026-11-01T00:00:00.000Z", on: true, approvals: "mutating" });
  const off = containedPatch({ ...base, contained_v1: on }, { contained: false }, invalid, "2026-11-05T00:00:00.000Z")!;
  assert.deepEqual(off, { since: "2026-11-01T00:00:00.000Z", on: false, approvals: "mutating", offAt: "2026-11-05T00:00:00.000Z" });
  const edited = containedPatch({ ...base, contained_v1: off }, { containedScope: "new scope" }, invalid, "2026-11-09T00:00:00.000Z")!;
  assert.equal(edited.offAt, "2026-11-05T00:00:00.000Z", "editing an off chat never moves the lock");
  const again = containedPatch({ ...base, contained_v1: off }, { contained: true }, invalid, "2026-11-10T00:00:00.000Z")!;
  assert.equal(again.since, "2026-11-01T00:00:00.000Z", "since is never reset");
  assert.equal(again.offAt, undefined);
  assert.equal(containedPatch(base, { contained: false }, invalid), undefined, "turning off a never-contained chat is a no-op");
  for (const p of [{ contained: "yes" }, { containedApprovals: "sometimes" }, { contained: true, containedScope: 5 }, { contained: true, containedScope: "x".repeat(4001) }, { containedScope: "x" }])
    assert.throws(() => containedPatch(base, p, invalid), (e: RpcError) => e.code === "invalid_params", JSON.stringify(p).slice(0, 60));
  // The lock: none while never contained; open-ended while on; 30 days after the later of since and offAt.
  assert.equal(retentionLock(base), null);
  assert.deepEqual(retentionLock({ contained_v1: on }), { on: true, until: null });
  assert.equal(retentionLock({ contained_v1: off })!.until!.toISOString(), "2026-12-05T00:00:00.000Z");
});

// ---------- RPC: thread/update, delete, reset over the wire ----------
async function boot() {
  const home = mkdtempSync(join(tmpdir(), "apollo-contained-"));
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: { listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }], async *stream() { yield { type: "text", text: "hi" }; yield done(); } },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(fake);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  store.putConnection(conn("other", "Lab VM", "local"));
  const runner: Runner = { exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }), readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => ({ kind: "dir", size: 0 }), listDir: async () => [], home: async () => home } as unknown as Runner;
  const attachments = new AttachmentStore(home, store.db);
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => runner });
  const server = await startServer({ store, plugins, connections, agent, attachments, config, serverVersion: "test", home }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => { const m = JSON.parse(String(d)) as JsonRpcResponse; if (typeof m.id === "number") pending.get(m.id)?.(m); });
  const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  const rpc = async (method: string, params?: unknown): Promise<any> => { const r = await raw(method, params); assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`); return r.result; };
  const refused = async (method: string, params?: unknown) => { const r = await raw(method, params); return { code: (r.error?.data as { code?: string } | undefined)?.code, message: r.error?.message ?? "" }; };
  await rpc("hello", { protocolVersion: 1 });
  const { connections: list } = await rpc("connections/list");
  const local = list.find((c: Connection) => c.id !== "other").id as string;
  return {
    store, rpc, refused, local,
    newThread: async (): Promise<Thread> => (await rpc("thread/create", { connectionId: local, projectRoot: null })).thread,
    async close() { ws.close(); await server.close(); await agent.shutdown(); store.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("thread/update: containment on locks the connection and project; off keeps since; settings are validated", async () => {
  const b = await boot();
  try {
    const t = await b.newThread();
    const { thread: on } = await b.rpc("thread/update", { threadId: t.id, contained: true, containedScope: "Lab only." });
    assert.equal(on.contained_v1.on, true);
    assert.equal(on.contained_v1.approvals, "mutating", "asking before changes is the default");
    assert.equal(on.contained_v1.scope, "Lab only.");
    const since = on.contained_v1.since;
    assert.ok(Date.parse(since) > 0);
    for (const p of [{ connectionId: "other" }, { projectRoot: "/tmp" }, { projectRoot: null }, { vibe: true }])
      assert.equal((await b.refused("thread/update", { threadId: t.id, ...p })).code, "contained_locked", JSON.stringify(p));
    assert.equal(b.store.getThread(t.id)!.connectionId, b.local, "nothing moved");
    for (const p of [{ contained: "yes" }, { containedApprovals: "never" }, { containedScope: "x".repeat(4001) }])
      assert.equal((await b.refused("thread/update", { threadId: t.id, ...p })).code, "invalid_params", JSON.stringify(p).slice(0, 40));
    const { thread: off } = await b.rpc("thread/update", { threadId: t.id, contained: false });
    assert.equal(off.contained_v1.on, false);
    assert.equal(off.contained_v1.since, since, "since is kept");
    assert.equal(off.contained_v1.scope, "Lab only.", "settings are kept for next time");
    assert.ok(off.contained_v1.offAt);
    // Off: the connection can change again.
    const { thread: moved } = await b.rpc("thread/update", { threadId: t.id, connectionId: "other", projectRoot: null });
    assert.equal(moved.connectionId, "other");
    const { thread: back } = await b.rpc("thread/update", { threadId: t.id, contained: true });
    assert.equal(back.contained_v1.since, since, "turning it on again never resets since");
    assert.equal(back.contained_v1.offAt, undefined);
    // A never-contained chat: off is a no-op, settings alone are refused.
    const plain = await b.newThread();
    assert.equal((await b.rpc("thread/update", { threadId: plain.id, contained: false })).thread.contained_v1, undefined);
    assert.equal((await b.refused("thread/update", { threadId: plain.id, containedScope: "x" })).code, "invalid_params");
  } finally { await b.close(); }
});

test("retention lock: delete and clear are refused while contained and for 30 days after; allowed after that", async () => {
  const b = await boot();
  try {
    const t = await b.newThread();
    await b.rpc("thread/update", { threadId: t.id, contained: true });
    for (const method of ["thread/delete", "thread/reset"]) {
      const r = await b.refused(method, { threadId: t.id });
      assert.equal(r.code, "retention_locked", method);
      assert.match(r.message, /Turn containment off first/);
    }
    assert.throws(() => b.store.purgeThread(t.id), (e: RpcError) => e.code === "retention_locked", "the store refuses a purge too");
    await b.rpc("thread/update", { threadId: t.id, contained: false });
    const del = await b.refused("thread/delete", { threadId: t.id });
    assert.equal(del.code, "retention_locked", "still locked after turning containment off");
    const unlock = new Date(Date.parse(b.store.getThread(t.id)!.contained_v1!.offAt!) + 30 * DAY);
    assert.match(del.message, new RegExp(`kept until ${unlock.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}`));
    assert.equal((await b.refused("thread/reset", { threadId: t.id })).code, "retention_locked");
    // A subagent of a locked chat is locked with it, whether or not it carries containment itself.
    const at = new Date().toISOString();
    b.store.appendEvent({ type: "thread/created", thread: { ...b.store.getThread(t.id)!, id: "kid", title: "Agent", parentThreadId: t.id, depth: 1, lineageKind: "subagent", contained_v1: undefined, createdAt: at, updatedAt: at } });
    assert.equal((await b.refused("thread/delete", { threadId: "kid" })).code, "retention_locked");
    // 31 days on: the lock has ended.
    const c = b.store.getThread(t.id)!.contained_v1!;
    b.store.updateThread(t.id, { contained_v1: { ...c, since: new Date(Date.now() - 40 * DAY).toISOString(), offAt: new Date(Date.now() - 31 * DAY).toISOString() } });
    const { thread: cleared } = await b.rpc("thread/reset", { threadId: t.id });
    assert.equal(cleared.contained_v1.on, false, "an unlocked chat keeps its (off) settings through /clear");
    await b.rpc("thread/delete", { threadId: "kid" });
    await b.rpc("thread/delete", { threadId: t.id });
    assert.equal(b.store.getThread(t.id), null);
  } finally { await b.close(); }
});

test("an agent of a contained chat cannot be uncontained on its own", async () => {
  const b = await boot();
  try {
    const t = await b.newThread();
    await b.rpc("thread/update", { threadId: t.id, contained: true });
    const at = new Date().toISOString();
    b.store.appendEvent({ type: "thread/created", thread: { ...b.store.getThread(t.id)!, id: "kid", title: "Agent", parentThreadId: t.id, depth: 1, lineageKind: "subagent", createdAt: at, updatedAt: at } });
    assert.equal((await b.refused("thread/update", { threadId: "kid", contained: false })).code, "contained_locked");
    assert.equal(b.store.getThread("kid")!.contained_v1!.on, true);
  } finally { await b.close(); }
});

test("assertNotRetentionLocked walks the parent chain and ignores never-contained chats", () => {
  const at = new Date().toISOString();
  const mk = (id: string, extra: Partial<Thread> = {}): Thread => ({ id, title: id, projectRoot: null, projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra });
  const threads = new Map<string, Thread>([
    ["root", mk("root", { contained_v1: { since: at, on: false, approvals: "off", offAt: at } })],
    ["mid", mk("mid", { parentThreadId: "root" })],
    ["leaf", mk("leaf", { parentThreadId: "mid" })],
    ["free", mk("free")],
  ]);
  const get = (id: string) => threads.get(id) ?? null;
  assert.throws(() => assertNotRetentionLocked(threads.get("leaf")!, get, "deleted"), (e: RpcError) => e.code === "retention_locked" && /This agent's chat "root"/.test(e.message));
  assert.doesNotThrow(() => assertNotRetentionLocked(threads.get("free")!, get, "deleted"));
  assert.doesNotThrow(() => assertNotRetentionLocked(threads.get("leaf")!, get, "deleted", Date.now() + 31 * DAY), "unlocked after 30 days");
});
