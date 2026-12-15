// A `connection` input on the file and shell tools runs that one call on another of the owner's connections: its runner,
// its identity and no project root, with the key removed from what the tool sees. Unknown names run nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner, ToolConnectionIdentity, ToolDefinition } from "@apollo/plugin-sdk";
import type { Connection, Thread, ToolCallItem } from "@apollo/protocol";
import { Agent, briefConnections, CROSS_CONNECTION_TOOLS, withConnectionInput } from "../agent.js";
import { connectionIdentity } from "../connection-identity.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const live = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_request", id, name, arguments: JSON.stringify(input) });

const READ: ToolDefinition = { name: "read_file", description: "Read a file.", tier: "read", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };
const WHO: ToolDefinition = { name: "who", description: "Not a file tool.", tier: "read", inputSchema: { type: "object", properties: {} } };
const conn = (id: string, name: string, kind: Connection["kind"], settings: Record<string, unknown> = {}): Connection => ({ id, kind, name, settings, health: "ok", lastCheckedAt: null, lastError: null });
const MAC = conn("local", "This computer", "local");
const PC = conn("pc", "Windows PC", "ssh", { host: "pc", user: "u", shell: "powershell" });

function world(calls: ProviderEvent[], connections: Connection[] = [MAC, PC], extra: Partial<Thread> = {}) {
  const store = new Store(":memory:");
  for (const c of connections) store.putConnection(c);
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, () => void>();
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield { type: "text", text: "side" }; yield done(); return; }
        requests.push(req);
        if (requests.length > 1) { yield { type: "text", text: "Done." }; yield done(); return; }
        for (const c of calls) {
          yield c;
          if (c.type === "tool_request" && !results.has(c.id)) await new Promise<void>((r) => waiters.set(c.id, r));
        }
        yield done("tool_calls");
      },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("no tools"); },
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const seen: { input: unknown; projectRoot: string | null; connection: ToolConnectionIdentity | null; runner: string }[] = [];
  const tag = new WeakMap<Runner, string>();
  const tools: PluginHandle = {
    manifest: { id: "files", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [READ, WHO] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (_name, input, ctx, runner) => {
      seen.push({ input, projectRoot: ctx.projectRoot, connection: ctx.connection ?? null, runner: tag.get(runner) ?? "untagged" });
      return { output: "ok" };
    },
    callRpc: async () => { throw new Error("no rpc"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider); plugins.add(tools);
  const byId = new Map(connections.map((c) => [c.id, c]));
  const runnerFor = (t: Thread): Runner => {
    if (!byId.has(t.connectionId)) throw new Error(`no connection ${t.connectionId}`);
    const r = { home: async () => "/home/u", stat: async (path: string) => (path.endsWith("/missing") ? null : { kind: "dir" as const, size: 0 }), readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
    tag.set(r, `${t.connectionId}@${t.projectRoot}`);
    return r;
  };
  const agent = new Agent({ store, plugins, runnerFor, connectionIdentity: (t) => connectionIdentity(byId.get(t.connectionId)!, "darwin") });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: "/work/repo", projectLabel: "repo", connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra } });
  const item = (id: string) => store.items("t").find((it): it is ToolCallItem => it.kind === "tool_call" && it.toolCallId === id)!;
  return { store, agent, requests, seen, item, async run() { agent.prompt("t", "go"); await agent.whenIdle("t"); }, async close() { await agent.shutdown(); store.close(); } };
}

test("the file and shell tools offer a connection input naming the other connections; other tools and single-connection setups do not", async () => {
  const f = world([]);
  try {
    await f.run();
    const offered = f.requests[0]!.tools;
    const read = offered.find((t) => t.name === "read_file")!;
    const prop = (read.inputSchema.properties as Record<string, { enum?: string[] }>).connection;
    assert.deepEqual(prop?.enum, ["Windows PC"], "only the owner's other connections, by name");
    assert.equal((read.inputSchema as { additionalProperties?: boolean }).additionalProperties, false, "the rest of the schema is kept");
    assert.ok(!("connection" in (offered.find((t) => t.name === "who")!.inputSchema.properties as object)));
    for (const name of ["command_start", "command_artifact", "bash", "edit_file", "write_file", "grep", "glob", "list_dir", "view_image"]) assert.ok(CROSS_CONNECTION_TOOLS.has(name), name);
  } finally { await f.close(); }
  assert.equal(withConnectionInput(READ, []), READ, "no other connection: the schema is untouched");
});

test("a call naming another connection runs on its runner and identity, with no project root and without the connection key", async () => {
  const f = world([live("r1", "read_file", { path: "D:/Projects/Apollo/README.md", connection: "windows pc" })]);
  try {
    await f.run();
    assert.equal(f.seen.length, 1);
    assert.deepEqual(f.seen[0]!.input, { path: "D:/Projects/Apollo/README.md" });
    assert.equal(f.seen[0]!.runner, "pc@null");
    assert.equal(f.seen[0]!.projectRoot, null);
    assert.equal(f.seen[0]!.connection?.id, "pc");
    assert.equal(f.seen[0]!.connection?.shell, "powershell");
    const it = f.item("r1");
    assert.equal(it.status, "completed");
    assert.match(it.title, /· on windows pc$/, "the card says where the call ran");
  } finally { await f.close(); }
});

test("naming this chat's own connection is the same as leaving it out", async () => {
  const f = world([live("r1", "read_file", { path: "README.md", connection: "This computer" }), live("r2", "read_file", { path: "README.md" })]);
  try {
    await f.run();
    assert.deepEqual(f.seen.map((s) => [s.runner, s.projectRoot, s.connection?.id]), [["local@/work/repo", "/work/repo", "local"], ["local@/work/repo", "/work/repo", "local"]]);
    assert.deepEqual(f.seen[0]!.input, { path: "README.md" });
  } finally { await f.close(); }
});

test("an unknown connection runs nothing and lists the owner's connections", async () => {
  const f = world([live("r1", "read_file", { path: "/x", connection: "Laptop" }), live("r2", "read_file", { path: "/x", connection: 7 })]);
  try {
    await f.run();
    assert.equal(f.seen.length, 0, "the tool never ran");
    assert.equal(f.item("r1").status, "failed");
    assert.match(f.item("r1").output ?? "", /no connection named "Laptop"\. The owner's connections: "This computer", "Windows PC"\. Nothing was run\./);
    assert.match(f.item("r2").output ?? "", /connection must be a connection name/);
  } finally { await f.close(); }
});


test("workspace moves the chat to another connection and project: the rest of the turn, the thread and later turns run there", async () => {
  const f = world([
    live("a", "read_file", { path: "before.txt" }),
    live("w", "workspace", { connection: "Windows PC", projectRoot: "D:/Projects/Pompeii" }),
    live("b", "read_file", { path: "after.txt" }),
  ]);
  try {
    await f.run();
    assert.deepEqual(f.seen.map((s) => [s.runner, s.projectRoot, s.connection?.id]), [["local@/work/repo", "/work/repo", "local"], ["pc@D:/Projects/Pompeii", "D:/Projects/Pompeii", "pc"]]);
    assert.match(f.item("w").output ?? "", /Moved this chat to "Windows PC" with project D:\/Projects\/Pompeii/);
    const t = f.store.requireThread("t");
    assert.deepEqual([t.connectionId, t.projectRoot, t.projectLabel], ["pc", "D:/Projects/Pompeii", "pompeii"]);
  } finally { await f.close(); }
});

test("workspace refuses an unknown connection, a folder that is not there, and a Fully local chat leaving its machine; nothing changes", async () => {
  const f = world([
    live("x", "workspace", { connection: "Nope", projectRoot: "/w" }),
    live("y", "workspace", { connection: "Windows PC", projectRoot: "D:/missing" }),
    live("z", "workspace", { projectRoot: "relative/path" }),
    live("k", "workspace", { projectRoot: null }),
  ]);
  try {
    await f.run();
    assert.match(f.item("x").output ?? "", /no connection named "Nope".*"This computer", "Windows PC".*Nothing changed/);
    assert.match(f.item("y").output ?? "", /D:\/missing is not a directory on "Windows PC"\. Nothing changed/);
    assert.match(f.item("z").output ?? "", /must be an absolute path/);
    assert.match(f.item("k").output ?? "", /Moved this chat to "This computer" with project none/);
    const t = f.store.requireThread("t");
    assert.deepEqual([t.connectionId, t.projectRoot], ["local", null]);
  } finally { await f.close(); }
});

const CHILD = { roleSource: "model" as const, tools: "all" as const, requestLimit: 200, requestsUsed: 0 };

test("a task child gets no connection input unless its brief named one, and a call naming another connection anyway runs nothing", async () => {
  const f = world([live("r1", "bash", { command: "ls" }), live("r2", "read_file", { path: "/x", connection: "Windows PC" })], [MAC, PC], { task_v1: CHILD });
  try {
    await f.run();
    const read = f.requests[0]!.tools.find((t) => t.name === "read_file")!;
    assert.ok(!("connection" in (read.inputSchema.properties as object)), "no connection enum for a brief that named none");
    assert.equal(f.seen.length, 0);
    assert.match(f.item("r2").output ?? "", /this agent's task did not name connection "Windows PC".*Nothing was run\./);
  } finally { await f.close(); }
});

test("a task child whose brief named a connection is offered and may use that one", async () => {
  const f = world([live("r1", "read_file", { path: "D:/x", connection: "Windows PC" })], [MAC, PC], { task_v1: { ...CHILD, connections: ["Windows PC"] } });
  try {
    await f.run();
    const read = f.requests[0]!.tools.find((t) => t.name === "read_file")!;
    assert.deepEqual((read.inputSchema.properties as Record<string, { enum?: string[] }>).connection?.enum, ["Windows PC"]);
    assert.equal(f.seen[0]!.runner, "pc@null");
  } finally { await f.close(); }
  assert.deepEqual(briefConnections("Check the build on the windows pc, then report.", [MAC, PC]), ["Windows PC"]);
  assert.deepEqual(briefConnections("Research Gaia lenses in /Users/alex/Research.", [MAC, PC]), []);
});
