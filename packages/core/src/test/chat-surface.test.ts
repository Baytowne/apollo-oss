// Chat mode (`Thread.surface_v1 === "chat"`): thread/create on the core's own connection with no project and the Chat
// autonomy, Move to Work through thread/update, the refusals a Chat thread gives until then, /clear keeping the
// surface, and the per-chat scratch folder its runner and command jobs start in (chat-surface.ts, wired in bin.ts).
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { CommandJobDriver, CommandJobObservation, PluginHandle, Runner } from "@apollo/plugin-sdk";
import { CHAT_DEFAULT_AUTONOMY, type Connection, type JsonRpcResponse, type Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { CHAT_FILES_DIR, chatRootId, chatScratchDir, ensureChatScratch, isChatThread, threadRunnerRoot } from "../chat-surface.js";
import { CommandJobs } from "../command-jobs.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { createThread, startServer, type CoreContext } from "../rpc.js";
import { RpcError, Store } from "../store.js";

const conn = (id: string, name: string, kind: Connection["kind"]): Connection => ({ id, kind, name, settings: {}, health: "ok", lastCheckedAt: null, lastError: null });

// ---------- helpers ----------
type Lineage = Pick<Thread, "id" | "parentThreadId">;
const lineage = (...threads: Lineage[]) => {
  const byId = new Map(threads.map((t) => [t.id, t]));
  return (id: string) => byId.get(id) ?? null;
};

test("chatRootId walks a subagent or fork up to its root chat, and stops at a cycle or a missing parent", () => {
  const root = { id: "root", parentThreadId: undefined };
  const kid = { id: "kid", parentThreadId: "root" };
  const grandkid = { id: "grandkid", parentThreadId: "kid" };
  const get = lineage(root, kid, grandkid);
  assert.equal(chatRootId(grandkid, get), "root");
  assert.equal(chatRootId(kid, get), "root");
  assert.equal(chatRootId(root, get), "root");
  assert.equal(chatRootId({ id: "orphan", parentThreadId: "gone" }, get), "orphan", "a deleted parent leaves the child as the root");
  const a = { id: "a", parentThreadId: "b" };
  const b = { id: "b", parentThreadId: "a" };
  assert.ok(["a", "b"].includes(chatRootId(a, lineage(a, b))), "a cycle ends the walk");
});

test("chatScratchDir is <home>/chat-files/<id> and refuses ids that could leave that folder", () => {
  const home = join(tmpdir(), "apollo-home");
  assert.equal(chatScratchDir(home, "abc-123_X"), join(home, CHAT_FILES_DIR, "abc-123_X"));
  for (const bad of ["../x", "..", "a/b", "a\\b", "", "x y", "C:"]) assert.throws(() => chatScratchDir(home, bad), /invalid thread id/, bad);
});

test("ensureChatScratch creates the root chat's folder on first use, shared by its agents", (t) => {
  const home = mkdtempSync(join(tmpdir(), "apollo-chat-scratch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = { id: "root1", parentThreadId: undefined };
  const kid = { id: "kid1", parentThreadId: "root1" };
  const get = lineage(root, kid);
  const expected = join(home, CHAT_FILES_DIR, "root1");
  assert.equal(existsSync(expected), false, "nothing is made before first use");
  assert.equal(ensureChatScratch(home, root, get), expected);
  assert.ok(statSync(expected).isDirectory());
  assert.equal(ensureChatScratch(home, kid, get), expected, "a subagent works in its root chat's folder");
  assert.equal(ensureChatScratch(home, root, get), expected, "a second call reuses the folder");
});

test("threadRunnerRoot: a Chat thread on the local connection gets its scratch folder; Work and remote calls keep projectRoot", (t) => {
  const home = mkdtempSync(join(tmpdir(), "apollo-chat-root-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const chat = { id: "c1", parentThreadId: undefined, surface_v1: "chat" as const, projectRoot: null };
  const agentOfChat = { id: "c1kid", parentThreadId: "c1", surface_v1: "chat" as const, projectRoot: null };
  const work = { id: "w1", parentThreadId: undefined, projectRoot: "/repo" };
  const plain = { id: "w2", parentThreadId: undefined, projectRoot: null };
  const get = lineage(chat, agentOfChat, work, plain);
  const scratch = join(home, CHAT_FILES_DIR, "c1");
  assert.equal(threadRunnerRoot(home, chat, get, true), scratch);
  assert.ok(existsSync(scratch));
  assert.equal(threadRunnerRoot(home, agentOfChat, get, true), scratch);
  assert.equal(threadRunnerRoot(home, chat, get, false), null, "a call routed to another connection has no scratch folder there");
  assert.equal(threadRunnerRoot(home, work, get, true), "/repo");
  assert.equal(threadRunnerRoot(home, plain, get, true), null, "a project-less Work chat still starts in the runner's home");
  assert.equal(threadRunnerRoot(home, { ...work, surface_v1: "work" as const }, get, true), "/repo");
  assert.equal(existsSync(join(home, CHAT_FILES_DIR, "w2")), false, "Work threads get no scratch folder");
  assert.equal(isChatThread({}), false);
  assert.equal(isChatThread({ surface_v1: "work" }), false);
  assert.equal(isChatThread({ surface_v1: "chat" }), true);
});

// ---------- command jobs ----------
function scriptedDriver(): CommandJobDriver {
  const observation: CommandJobObservation = { missing: false, pid: 7000, alive: true, pidReused: false, identityChecked: true, exitCode: null, cancel: null, bytes: { stdout: 0, stderr: 0 } };
  return {
    dialect: "posix",
    path: (dir, name) => `${dir}/${name}`,
    prepare: async (_r, id) => `/state/apollo/command-jobs/${id}`,
    launch: async () => ({ launcherPid: 4000 }),
    snapshot: async () => ({ observation, chunks: [] }),
    cancel: async () => "terminated",
  };
}

test("command jobs: defaultRoot sets a project-less owner's start folder and relative cwd base; a project root still wins", async (t: TestContext) => {
  const target = { dialect: "posix" as const, shell: "sh" as const, nativePowerShell: false };
  const asked: string[] = [];
  const jobs = new CommandJobs({
    db: new DatabaseSync(":memory:"),
    runnerFor: () => ({ home: async () => "/home/u" }) as unknown as Runner,
    driverFor: () => scriptedDriver(),
    pollMs: 0,
    defaultRoot: (owner) => { asked.push(owner.threadId); return owner.threadId === "chat" ? "/apollo/chat-files/chat" : null; },
  });
  t.after(() => jobs.close());
  let n = 0;
  const owner = (threadId: string, projectRoot: string | null) => ({ threadId, turnId: "turn1", toolCallId: `call-${threadId}-${++n}`, connectionId: "local", projectRoot });
  assert.equal((await jobs.start(owner("chat", null), target, { command: "ls" })).cwd, "/apollo/chat-files/chat");
  assert.equal((await jobs.start(owner("chat", null), target, { command: "ls", cwd: "sub" })).cwd, "/apollo/chat-files/chat/sub");
  assert.equal((await jobs.start(owner("chat", null), target, { command: "ls", cwd: "/abs" })).cwd, "/abs");
  assert.equal((await jobs.start(owner("work", null), target, { command: "ls" })).cwd, "/home/u", "no default root: the runner's home, as before");
  const before = asked.length;
  assert.equal((await jobs.start(owner("repo", "/repo"), target, { command: "ls" })).cwd, "/repo");
  assert.equal(asked.length, before, "a job with a project root never asks");
});

// ---------- RPC ----------
async function boot(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "apollo-chat-surface-"));
  const project = mkdtempSync(join(tmpdir(), "apollo-chat-project-"));
  const config = loadConfig(home);
  // The owner's Work default is Full access; Chat must not inherit it.
  config.defaultAutonomy = "high";
  const store = new Store(join(home, "apollo.db"));
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream() { yield { type: "text", text: "hi" }; yield { type: "done", finishReason: "stop", usage: null }; },
    },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(fake);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const local = store.listConnections().find((c) => c.kind === "local")!.id;
  store.putConnection(conn("box", "Lab VM", "ssh"));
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
  t.after(async () => { ws.close(); await server.close(); await agent.shutdown(); store.close(); rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true }); });
  return {
    store, agent, rpc, refused, local, project,
    newChat: async (): Promise<Thread> => (await rpc("thread/create", { surface_v1: "chat" })).thread,
  };
}

test("thread/create surface chat: no project, the core's local connection, Chat autonomy whatever the owner's default", async (t) => {
  const b = await boot(t);
  const chat = await b.newChat();
  assert.equal(chat.surface_v1, "chat");
  assert.equal(chat.projectRoot, null);
  assert.equal(chat.projectLabel, null);
  assert.equal(chat.connectionId, b.local);
  assert.equal(chat.autonomy, CHAT_DEFAULT_AUTONOMY);
  assert.equal(chat.autonomy, "medium");
  assert.equal(chat.model, "fake/test", "the model is chosen as for any chat");
  assert.equal(b.store.getThread(chat.id)!.surface_v1, "chat", "recorded, not only returned");
  // A client's connection is ignored: Chat always runs on the core's own machine.
  const elsewhere = (await b.rpc("thread/create", { surface_v1: "chat", connectionId: "box" })).thread as Thread;
  assert.equal(elsewhere.connectionId, b.local);
  assert.equal((await b.rpc("thread/create", { surface_v1: "chat", projectRoot: null })).thread.projectRoot, null);
});

test("thread/create surface chat with a project folder, or an unknown surface, is invalid_params", async (t) => {
  const b = await boot(t);
  const withProject = await b.refused("thread/create", { surface_v1: "chat", projectRoot: b.project });
  assert.equal(withProject.code, "invalid_params");
  assert.match(withProject.message, /no project folder/);
  assert.equal((await b.refused("thread/create", { surface_v1: "chats", connectionId: b.local })).code, "invalid_params");
  assert.equal((await b.refused("thread/create", { surface_v1: "work" })).code, "invalid_params", "Work still needs a connectionId");
  assert.equal(b.store.listThreads().length, 0, "nothing was recorded");
});

test("thread/create without a surface is unchanged: no surface_v1 field and the configured default autonomy", async (t) => {
  const b = await boot(t);
  const work = (await b.rpc("thread/create", { connectionId: b.local, projectRoot: b.project })).thread as Thread;
  assert.equal("surface_v1" in work, false);
  assert.equal("surface_v1" in b.store.getThread(work.id)!, false);
  assert.equal(work.autonomy, "high");
  assert.equal(work.projectRoot, b.project);
  const explicit = (await b.rpc("thread/create", { connectionId: b.local, projectRoot: null, surface_v1: "work" })).thread as Thread;
  assert.equal("surface_v1" in explicit, false, "an explicit work surface is still omitted");
  assert.equal(explicit.autonomy, "high");
});

test("createThread: a Chat thread with no local connection is not_found", async () => {
  const store = new Store(":memory:");
  try {
    store.putConnection(conn("box", "Lab VM", "ssh"));
    await assert.rejects(createThread({ store } as unknown as CoreContext, { projectRoot: null, surface_v1: "chat" }), (e: unknown) => e instanceof RpcError && e.code === "not_found");
  } finally { store.close(); }
});

test("thread/update surface: only work is accepted; a Chat thread moves to Work with its history, onto a project if given", async (t) => {
  const b = await boot(t);
  const chat = await b.newChat();
  // History before the move.
  b.agent.prompt(chat.id, "hello");
  await b.agent.whenIdle(chat.id);
  const itemsBefore = b.store.items(chat.id).map((it) => it.id);
  assert.ok(itemsBefore.length > 0, "the prompt recorded items");

  for (const surface of ["chat", "nope"]) assert.equal((await b.refused("thread/update", { threadId: chat.id, surface_v1: surface })).code, "invalid_params", surface);
  assert.equal(b.store.getThread(chat.id)!.surface_v1, "chat", "a refused update changes nothing");

  // The label a Work chat on the same project gets (retarget labeling unchanged).
  const reference = (await b.rpc("thread/create", { connectionId: b.local, projectRoot: b.project })).thread as Thread;
  const { thread: moved } = await b.rpc("thread/update", { threadId: chat.id, surface_v1: "work", connectionId: b.local, projectRoot: b.project });
  assert.equal(moved.surface_v1, "work");
  assert.equal(moved.projectRoot, b.project);
  assert.equal(moved.connectionId, b.local);
  assert.ok("projectLabel" in moved);
  assert.equal(moved.projectLabel, reference.projectLabel, "the project is labeled as on any retarget");
  assert.equal(moved.id, chat.id, "same thread");
  assert.equal(moved.createdAt, chat.createdAt);
  assert.equal(moved.autonomy, chat.autonomy, "the autonomy is kept");
  assert.deepEqual(b.store.items(chat.id).map((it) => it.id), itemsBefore, "history is preserved");
  const snapshot = await b.rpc("thread/get", { threadId: chat.id });
  assert.equal(snapshot.thread.surface_v1, "work");
  assert.ok(snapshot.items.length >= itemsBefore.length);

  // Now Work: "work" is a no-op, "chat" is still refused, and retargeting works as for any Work chat.
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, surface_v1: "work" })).thread.surface_v1, "work");
  assert.equal((await b.refused("thread/update", { threadId: chat.id, surface_v1: "chat" })).code, "invalid_params");
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, projectRoot: null })).thread.projectRoot, null);
});

test("thread/update surface work without a workspace leaves a project-less Work chat on its local connection", async (t) => {
  const b = await boot(t);
  const chat = await b.newChat();
  const { thread: moved } = await b.rpc("thread/update", { threadId: chat.id, surface_v1: "work" });
  assert.equal(moved.surface_v1, "work");
  assert.equal(moved.projectRoot, null);
  assert.equal(moved.connectionId, b.local);
  // A Work thread that never was Chat: "work" changes nothing and never adds the field.
  const work = (await b.rpc("thread/create", { connectionId: b.local, projectRoot: null })).thread as Thread;
  const same = (await b.rpc("thread/update", { threadId: work.id, surface_v1: "work" })).thread as Thread;
  assert.equal("surface_v1" in same, false);
});

test("a Chat thread refuses workspace changes and containment until it moves to Work", async (t) => {
  const b = await boot(t);
  const chat = await b.newChat();
  for (const p of [{ projectRoot: b.project }, { connectionId: b.local }, { connectionId: "box", projectRoot: null }, { projectRoot: null }]) {
    const r = await b.refused("thread/update", { threadId: chat.id, ...p });
    assert.equal(r.code, "invalid_params", JSON.stringify(p));
    assert.match(r.message, /Work first/);
  }
  const contained = await b.refused("thread/update", { threadId: chat.id, contained: true });
  assert.equal(contained.code, "invalid_params");
  assert.match(contained.message, /Work/);
  const after = b.store.getThread(chat.id)!;
  assert.equal(after.surface_v1, "chat");
  assert.equal(after.projectRoot, null);
  assert.equal(after.contained_v1, undefined);
  // Ordinary settings still change on a Chat thread.
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, title: "Renamed", autonomy: "low" })).thread.autonomy, "low");
  // Full access is accepted; an older client still sending the retired "max" (Unrestricted) gets Full access.
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, autonomy: "high" })).thread.autonomy, "high");
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, autonomy: "max" })).thread.autonomy, "high");
  // contained:false on a never-contained Chat thread is the usual no-op.
  assert.equal((await b.rpc("thread/update", { threadId: chat.id, contained: false })).thread.contained_v1, undefined);
});

test("thread/reset keeps a Chat thread a Chat thread, and adds no surface to a Work thread", async (t) => {
  const b = await boot(t);
  const chat = await b.newChat();
  b.agent.prompt(chat.id, "hello");
  await b.agent.whenIdle(chat.id);
  const { thread: cleared } = await b.rpc("thread/reset", { threadId: chat.id });
  assert.equal(cleared.surface_v1, "chat");
  assert.equal(b.store.getThread(chat.id)!.surface_v1, "chat");
  assert.equal(cleared.projectRoot, null);
  assert.equal(cleared.autonomy, CHAT_DEFAULT_AUTONOMY);
  const work = (await b.rpc("thread/create", { connectionId: b.local, projectRoot: null })).thread as Thread;
  const { thread: workCleared } = await b.rpc("thread/reset", { threadId: work.id });
  assert.equal("surface_v1" in workCleared, false);
});