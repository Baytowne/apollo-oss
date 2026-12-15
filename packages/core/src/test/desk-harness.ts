// Shared harness for the Desk tests: a core on a temp APOLLO_HOME with the real git-workspaces code (session isolation,
// checkpoints) on the real local runner, a scripted provider, and the JSON-RPC WebSocket.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { JsonRpcResponse, ModelInfo, Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

type Rpc = (params: unknown, runner: Runner) => Promise<unknown>;

/** The git-workspaces plugin's own RPC code, loaded from its build (plugins/git-workspaces/dist). */
async function gitRpcs(): Promise<Record<string, Rpc>> {
  const base = new URL("../../../../plugins/git-workspaces/dist/", import.meta.url);
  const iso = await import(new URL("task-isolation.js", base).href) as { sessionIsolationRpc: Record<string, Rpc>; taskIsolationRpc: Record<string, Rpc> };
  const cp = await import(new URL("checkpoints.js", base).href) as { checkpointCapture: Rpc; checkpointDiff: Rpc; checkpointRestore: Rpc };
  return { ...iso.taskIsolationRpc, ...iso.sessionIsolationRpc, "checkpoints/capture": cp.checkpointCapture, "checkpoints/diff": cp.checkpointDiff, "checkpoints/restore": cp.checkpointRestore };
}

const PUT: ToolDefinition = { name: "put", description: "write a file", tier: "write", inputSchema: { type: "object" } };

/**
 * Provider script: "put <file> <text>" writes the file through the `put` tool (in the thread's project folder) and
 * then replies "done"; "hang" waits on `gate`; anything else gets "reply to <text>".
 */
function provider(gate: { promise: Promise<void> }) {
  return {
    listModels: async (): Promise<ModelInfo[]> => [{ id: "fake/test", provider: "fake", contextWindow: null }],
    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
      if (!req.cacheKey) { yield { type: "text", text: "side" }; return yield done(); }
      const last = req.messages.at(-1);
      if (last?.role === "tool") { yield { type: "text", text: "done" }; return yield done(); }
      const user = req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
      const named = /^call (\S+) (\{.*\})$/s.exec(user.trim());
      if (named) {
        yield { type: "tool_call", id: `call_${Math.random().toString(36).slice(2)}`, name: named[1]!, arguments: named[2]! };
        return yield done("tool_calls");
      }
      const put = /^put (\S+) (.*)$/s.exec(user.trim());
      if (put) {
        yield { type: "tool_call", id: `call_${Math.random().toString(36).slice(2)}`, name: "put", arguments: JSON.stringify({ path: put[1], text: put[2] }) };
        return yield done("tool_calls");
      }
      if (user.trim() === "hang") await gate.promise;
      yield { type: "text", text: `reply to ${user.trim().slice(0, 40)}` };
      yield done();
    },
  };
}

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();

/** A committed repo (a.txt, b.txt, sub/s.txt) in a fresh temp folder; returns its real path. */
export function repo(root: string, name = "repo"): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "sub"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) git(dir, "config", k!, v!);
  writeFileSync(join(dir, "a.txt"), "a one\n");
  writeFileSync(join(dir, "b.txt"), "b one\n");
  writeFileSync(join(dir, "sub", "s.txt"), "s one\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return realpathSync(dir);
}

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Polls in-memory state the core updates after awaited work; never a fixed sleep. */
export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

export async function boot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "apollo-desk-")));
  const home = join(root, "apollo-home");
  // The runner's home (task worktrees live under it) stays inside the temp folder, never the real ~.
  const runnerHome = join(root, "runner-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(runnerHome, { recursive: true });
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const gate = Promise.withResolvers<void>();
  const rpcs = await gitRpcs();
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [PUT] } },
    state: "active", error: null, provider: provider(gate), runnerProvider: null, memory: null,
    callTool: async (_name, input, ctx, runner) => {
      const { path, text } = input as { path: string; text: string };
      await runner.writeFile(`${ctx.projectRoot}/${path}`, `${text}\n`);
      return { output: "written" };
    },
    callRpc: async () => null,
    stop: async () => {},
  };
  const gitHandle: PluginHandle = {
    manifest: { id: "git-workspaces", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "unused", isError: true }),
    callRpc: async (method, params, runner) => {
      const fn = rpcs[method];
      if (!fn || !runner) throw new Error(`unexpected git-workspaces RPC ${method}`);
      return fn(params, runner);
    },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(fake);
  plugins.add(gitHandle);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const homed = (r: Runner): Runner => ({ ...r, home: async () => runnerHome });
  const runnerFor = (t: Thread) => homed(connections.runner(connections.require(t.connectionId), t.projectRoot));
  // Thread runners from the RPC layer go through Connections too: give its local runner the temp home as well.
  const realRunner = connections.runner.bind(connections);
  connections.runner = (c, projectRoot) => homed(realRunner(c, projectRoot));
  const attachments = new AttachmentStore(home, store.db);
  const agent = new Agent({ store, plugins, attachments, runnerFor, memoryHome: home, approvalTimeoutMs: 60_000 });
  const server = await startServer({ store, plugins, connections, agent, attachments, config: { ...config, defaultAutonomy: "high" }, serverVersion: "test", home }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (method: string, params?: unknown): Promise<any> => {
    const r = await raw(method, params);
    assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`);
    return r.result;
  };
  /** The error a call fails with: its code and message. */
  const fails = async (method: string, params?: unknown) => {
    const r = await raw(method, params);
    assert.ok(r.error, `${method} should have failed`);
    return { code: (r.error.data as { code?: string } | undefined)?.code, message: r.error.message };
  };
  await call("hello", { protocolVersion: 1 });
  const localId = (await call("connections/list")).connections[0].id as string;
  return {
    root, home, runnerHome, store, agent, gate, call, fails, localId,
    async thread(projectRoot: string | null, extra: Record<string, unknown> = {}): Promise<Thread> {
      return (await call("thread/create", { connectionId: localId, projectRoot, title: "t", ...extra })).thread;
    },
    /** Sends a message and waits for its turn, its start checkpoint (project sessions) and its end snapshot. */
    async turn(threadId: string, text: string): Promise<string> {
      const { turnId } = await call("thread/prompt", { threadId, text });
      await agent.whenIdle(threadId);
      const t = store.requireThread(threadId);
      if (t.projectRoot && !t.parentThreadId) {
        await until(() => !!store.snapshot(threadId).turns.find((x) => x.id === turnId)?.checkpoint, "the turn's checkpoint");
        await agent.turnEnds.settled(threadId);
      }
      return turnId as string;
    },
    userItems(threadId: string) {
      return store.snapshot(threadId).items.filter((i) => i.kind === "user_message");
    },
    async close() {
      gate.resolve();
      for (const t of store.listThreads()) {
        await agent.whenIdle(t.id);
        await agent.turnEnds.settled(t.id);
      }
      ws.close();
      await server.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
