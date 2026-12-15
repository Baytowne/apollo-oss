// Cross-unit regressions for the combined workflow branches: task worktree isolation wired through the real Agent and
// SubagentCoordinator, connection identity on plugin tool calls (in-process and over the real plugin IPC wire), and
// Claude session continuity across the lifecycle unit's skill-reference history.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { spawnPlugin } from "@apollo/plugin-sdk";
import type { PluginHandle, ProviderEvent, ProviderMessage, ProviderRequest, ProviderToolResult, Runner, ToolConnectionIdentity, ToolDefinition } from "@apollo/plugin-sdk";
import type { Connection, TaskIsolationInfo_v1, Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { connectionIdentity, connectionRevision } from "../connection-identity.js";
import { MemoryPrivacy } from "../memory-privacy.js";
import { MemoryService } from "../memory-service.js";
import { PluginRegistry } from "../plugins.js";
import { SKILL_REUSE_MIN_CHARS, skillReference } from "../skill-reuse.js";
import { Store } from "../store.js";

const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const live = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_request", id, name, arguments: JSON.stringify(input) });
type Script = (req: ProviderRequest, n: number) => AsyncIterable<ProviderEvent>;

/** Bounded wait on in-memory state the agent updates after an awaited RPC; never a fixed sleep. */
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const PARENT_ROOT = "/work/repo";
const LABEL = "repo";
const worktreeFor = (taskId: string) => `/home/u/.apollo-worktrees/repo-0123abcd/apollo-task-${taskId}`;
const WHO: ToolDefinition = { name: "who", description: "Report where this tool call runs.", tier: "read", inputSchema: { type: "object", properties: {} } };
const GIT_TOOLS: ToolDefinition[] = ["git_task_preview", "git_task_apply", "git_task_undo", "git_task_cleanup"].map((name) => ({
  name, description: name, tier: "write", inputSchema: { type: "object", properties: {} },
}));

interface Rpc { method: string; params: Record<string, unknown>; runner: string | null }

interface GitBehaviour {
  /** Runs inside prepare before it answers (a state change between prepare and launch, say). */
  onPrepare?(params: Record<string, unknown>): void;
  prepareError?: string;
  previewError?: string;
}

function world(script: Script, git: GitBehaviour = {}) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (r: ProviderToolResult) => void>();
  const result = (id: string): Promise<ProviderToolResult> => results.has(id)
    ? Promise.resolve(results.get(id)!)
    : new Promise((resolve) => waiters.set(id, resolve));
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      // Side requests (titles, stop checks) carry no cacheKey and never reach the scripts.
      async *stream(req) { if (!req.cacheKey) { yield { type: "text", text: "side request" }; yield done(); return; } requests.push(req); yield* script(req, requests.length - 1); },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(value); waiters.delete(id); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("the provider plugin has no tools"); },
    callRpc: async () => { throw new Error("unexpected provider RPC"); },
    stop: async () => {},
  };

  // git-workspaces stand-in: records every RPC and tool call so the test can prove the core never applies or cleans up.
  const rpcs: Rpc[] = [];
  const gitToolCalls: string[] = [];
  const previewed = Promise.withResolvers<void>();
  const runnerTag = new WeakMap<Runner, string>();
  const gitHandle: PluginHandle = {
    manifest: { id: "git-workspaces", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: GIT_TOOLS } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (name) => { gitToolCalls.push(name); return { output: "must not run", isError: true }; },
    callRpc: async (method, params, runner) => {
      const p = params as Record<string, unknown>;
      if (method === "checkpoints/capture") {
        // Turn checkpoints run best-effort before a parent turn and are outside the task-isolation RPC trace.
        assert.equal(p.threadId, "t", "pre-turn checkpoints run on the parent thread, never on subagents");
        return { ok: false, reason: "skipped" };
      }
      rpcs.push({ method, params: p, runner: runner ? runnerTag.get(runner) ?? "untagged" : null });
      if (method === "task_isolation/prepare") {
        git.onPrepare?.(p);
        if (git.prepareError) throw new Error(git.prepareError);
        const taskId = String(p.taskId);
        return {
          schema: "apollo.task-isolation_v1", taskId, branch: `apollo/task-${taskId}`, worktree: worktreeFor(taskId), repoRoot: PARENT_ROOT,
          baseHead: "1".repeat(40), baseTree: "2".repeat(40), carried: [{ path: "a.txt", status: "M" }], excluded: [{ path: ".env", reason: "secret" }], ignored: [],
        };
      }
      if (method === "task_isolation/preview") {
        previewed.resolve();
        if (git.previewError) throw new Error(git.previewError);
        return {
          resultTree: "3".repeat(40), conflicts: [], blocked: [], notes: [], childCommits: false, excluded: [],
          files: [{ path: "a.txt", change: "modified", parent: "unchanged" }, { path: "b.txt", change: "added", parent: "unchanged" }],
        };
      }
      throw new Error(`the core must not call ${method}`);
    },
    stop: async () => {},
  };

  // A tool plugin that reports the root and connection each call ran with.
  const whoCalls: { threadId: string; projectRoot: string | null; connection: ToolConnectionIdentity | null; runner: string }[] = [];
  const whoHandle: PluginHandle = {
    manifest: { id: "who-fixture", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [WHO] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async (_name, _input, ctx, runner) => {
      whoCalls.push({ threadId: ctx.threadId, projectRoot: ctx.projectRoot, connection: ctx.connection ?? null, runner: runnerTag.get(runner) ?? "untagged" });
      return { output: `root ${ctx.projectRoot}` };
    },
    callRpc: async () => { throw new Error("unexpected RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider); plugins.add(gitHandle); plugins.add(whoHandle);

  // Every runner the agent asks for is tagged with the thread and root it was made for; writes are recorded.
  const writes: string[] = [];
  const runnerFor = (t: Thread): Runner => {
    const runner = {
      home: async () => "/home/u",
      // The parent's project and every task worktree exist.
      stat: async (path: string) => (path === PARENT_ROOT || path.startsWith(worktreeFor("")) ? { kind: "dir", size: 0 } : null),
      readFile: async () => ({ text: "", truncated: false }),
      listDir: async () => [],
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
      writeFile: async (path: string) => { writes.push(path); },
    } as unknown as Runner;
    runnerTag.set(runner, `${t.id}@${t.projectRoot}`);
    return runner;
  };
  const connections = new Map<string, Connection>([["local", { id: "local", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }]]);
  const agent = new Agent({ store, plugins, runnerFor, connectionIdentity: (t) => connectionIdentity(connections.get(t.connectionId)!, "darwin") });
  const at = new Date().toISOString();
  const parent: Thread = { id: "t", title: "parent", projectRoot: PARENT_ROOT, projectLabel: LABEL, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread: parent });
  return {
    store, agent, requests, result, rpcs, gitToolCalls, previewed: previewed.promise, whoCalls, writes, connections,
    children: () => store.listThreads().filter((t) => t.parentThreadId === "t"),
    async close() { await agent.shutdown(); store.close(); },
  };
}

function toolItem(store: Store, threadId: string, id: string): ToolCallItem {
  const item = store.items(threadId).find((it) => it.kind === "tool_call" && it.toolCallId === id);
  assert.ok(item?.kind === "tool_call", `tool call ${id}`);
  return item;
}
const held = (req: ProviderRequest) => new Promise<void>((resolve) => {
  if (req.signal?.aborted) resolve();
  else req.signal?.addEventListener("abort", () => resolve(), { once: true });
});

/** Parent asks for one task (then answers); the child runs `child`. */
function taskScript(input: Record<string, unknown>, child: (req: ProviderRequest) => AsyncIterable<ProviderEvent>, f: () => ReturnType<typeof world>): Script {
  return async function* (req) {
    if (req.cacheKey === "t") {
      if (!req.messages.some((m) => m.role === "tool")) {
        yield live("spawn", "task", input);
        await Promise.race([f().result("spawn"), held(req)]);
        if (req.signal?.aborted) return;
      }
      yield { type: "text", text: "Parent done." };
      yield done();
    } else {
      yield* child(req);
    }
  };
}

test("an isolated task child works in its worktree with the parent's connection and memory scope; preview only, never apply", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "edit a.txt", title: "Edit", isolation: "worktree" }, async function* () {
    yield live("w1", "who", {});
    await f.result("w1");
    yield { type: "text", text: "Edited." };
    yield done();
  }, () => f));
  try {
    f.agent.prompt("t", "delegate an isolated edit");
    await f.agent.whenIdle("t");
    const [child] = f.children();
    assert.ok(child, "one child");
    const prepare = f.rpcs[0];
    assert.equal(prepare.method, "task_isolation/prepare");
    assert.equal(prepare.params.projectRoot, PARENT_ROOT);
    assert.equal(prepare.runner, `t@${PARENT_ROOT}`, "prepare runs on the parent's connection, rooted at the parent checkout");
    const taskId = String(prepare.params.taskId);
    assert.match(taskId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);

    // Worktree for the child's tools only; connection and project label are copied, not recomputed.
    assert.equal(child.projectRoot, worktreeFor(taskId));
    assert.equal(child.projectLabel, LABEL);
    assert.equal(child.connectionId, "local");
    const memory = new MemoryService({ store: f.store, backend: () => null, privacy: new MemoryPrivacy(null) });
    const parentScope = memory.scopeOf(f.store.requireThread("t"));
    const childScope = memory.scopeOf(child);
    assert.equal(parentScope.kind, "project");
    assert.deepEqual({ kind: childScope.kind, projectTag: childScope.projectTag }, { kind: parentScope.kind, projectTag: parentScope.projectTag }, "same project memory stream");
    assert.equal(childScope.agent, true);
    assert.deepEqual(memory.writeScope(childScope), memory.writeScope(parentScope), "the child's notes are saved in the project, not a new stream");

    // The child's plugin tool call ran in the worktree, on the parent's connection identity.
    assert.equal(f.whoCalls.length, 1);
    assert.deepEqual({ threadId: f.whoCalls[0].threadId, projectRoot: f.whoCalls[0].projectRoot, runner: f.whoCalls[0].runner },
      { threadId: child.id, projectRoot: worktreeFor(taskId), runner: `${child.id}@${worktreeFor(taskId)}` });
    assert.equal(f.whoCalls[0].connection?.id, "local");

    // Preview after the child's turn; nothing else reaches git-workspaces and nothing is written anywhere.
    assert.deepEqual(f.rpcs.map((r) => r.method), ["task_isolation/prepare", "task_isolation/preview"]);
    assert.deepEqual(f.rpcs[1].params, { projectRoot: PARENT_ROOT, taskId });
    assert.deepEqual(f.gitToolCalls, [], "the core never calls git_task_apply/undo/cleanup");
    assert.deepEqual(f.writes, []);

    const iso = f.store.requireThread(child.id).task_v1?.isolation_v1 as TaskIsolationInfo_v1;
    assert.equal(iso.taskId, taskId);
    assert.ok(iso.preview && !("error" in iso.preview));
    assert.deepEqual([iso.preview.files, iso.preview.added, iso.preview.modified], [2, 1, 1]);
    const out = toolItem(f.store, "t", "spawn");
    assert.equal(out.status, "completed");
    assert.match(out.output!, /Isolated worktree .*apollo-task-/);
    assert.match(out.output!, /Child changes: 2 files \(1 added, 1 modified, 0 deleted\)/);
    assert.match(out.output!, new RegExp(`Nothing is applied yet: review with git_task_preview, then git_task_apply taskId ${taskId} resultTree 3{40}`));
  } finally { await f.close(); }
});

test("a detached isolated child is previewed when it finishes and its result reaches the parent with the preview", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "edit later", detached: true, isolation: "worktree" }, async function* () { yield { type: "text", text: "Edited." }; yield done(); }, () => f));
  try {
    f.agent.prompt("t", "delegate in the background");
    await f.agent.whenIdle("t");
    assert.match(toolItem(f.store, "t", "spawn").output!, /^Detached agent thread .* Isolated worktree .*apollo-task-/);
    await f.previewed;
    const delivered = () => f.store.items("t").some((it) => it.kind === "notice" && it.text.includes("Child changes: 2 files") && it.text.includes("Nothing is applied yet"));
    await until(delivered, "the detached result with its preview to reach the parent");
    await f.agent.whenIdle("t");
    assert.deepEqual(f.rpcs.map((r) => r.method), ["task_isolation/prepare", "task_isolation/preview"]);
    assert.deepEqual(f.gitToolCalls, []);
    assert.deepEqual(f.writes, []);
    const iso = f.children()[0].task_v1?.isolation_v1 as TaskIsolationInfo_v1;
    assert.ok(iso.preview && !("error" in iso.preview));
  } finally { await f.close(); }
});

test("without isolation the child keeps the parent's checkout and git-workspaces is never asked", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "edit in place" }, async function* () { yield { type: "text", text: "ok" }; yield done(); }, () => f));
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const [child] = f.children();
    assert.equal(child.projectRoot, PARENT_ROOT);
    assert.equal(child.task_v1?.isolation_v1, undefined);
    assert.deepEqual(f.rpcs, []);
    assert.doesNotMatch(toolItem(f.store, "t", "spawn").output!, /Isolated worktree/);
  } finally { await f.close(); }
});

test("a child that fails still gets its integration preview, reported as a failed task", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "break", isolation: "worktree" }, async function* () {
    yield { type: "error", retryable: false, message: "provider exploded" };
  }, () => f));
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const out = toolItem(f.store, "t", "spawn");
    assert.match(out.output!, /Subagent thread .* error/);
    assert.match(out.output!, /Child changes: 2 files/);
    assert.deepEqual(f.rpcs.map((r) => r.method), ["task_isolation/prepare", "task_isolation/preview"]);
    assert.deepEqual(f.gitToolCalls, []);
  } finally { await f.close(); }
});

test("a failed preview stays a reported failure, never a clean result", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "edit", isolation: "worktree" }, async function* () { yield { type: "text", text: "ok" }; yield done(); }, () => f), { previewError: "worktree is locked" });
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const out = toolItem(f.store, "t", "spawn").output!;
    assert.match(out, /Integration preview failed: worktree is locked\. Nothing was applied; run git_task_preview with taskId /);
    assert.doesNotMatch(out, /Nothing is applied yet: review/);
    const iso = f.children()[0].task_v1?.isolation_v1 as TaskIsolationInfo_v1;
    assert.deepEqual(iso.preview, { error: "worktree is locked" });
  } finally { await f.close(); }
});

test("Stop during an isolated child still previews it and applies nothing", { timeout: 10000 }, async () => {
  const started = Promise.withResolvers<void>();
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "long edit", isolation: "worktree" }, async function* (req) {
    started.resolve();
    await held(req);
  }, () => f));
  try {
    f.agent.prompt("t", "delegate");
    await started.promise;
    f.agent.abort("t");
    await f.agent.whenIdle("t");
    await f.previewed;
    const child = f.children()[0];
    await until(() => !!f.store.requireThread(child.id).task_v1?.isolation_v1?.preview, "the stopped child's preview to be recorded");
    assert.deepEqual(f.rpcs.map((r) => r.method), ["task_isolation/prepare", "task_isolation/preview"]);
    assert.deepEqual(f.gitToolCalls, []);
    assert.deepEqual(f.writes, []);
  } finally { await f.close(); }
});

test("a launch refused after prepare reports the unused worktree, launches nothing and edits nothing", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  // State changes between prepare and launch: the parent reaches the depth limit, so the coordinator refuses.
  f = world(taskScript({ task: "edit", isolation: "worktree" }, async function* () { yield { type: "text", text: "never" }; yield done(); }, () => f), {
    onPrepare: () => { f.store.updateThread("t", { depth: 2 }); },
  });
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    const taskId = String(f.rpcs[0].params.taskId);
    const out = toolItem(f.store, "t", "spawn").output!;
    assert.match(out, /^Error: subagent depth limit \(2\) reached\. The child was not launched and nothing was applied\./);
    assert.match(out, /Isolated worktree .*apollo-task-/);
    assert.match(out, new RegExp(`Remove the unused worktree with git_task_cleanup taskId ${taskId} confirm true\\.`));
    assert.deepEqual(f.children(), [], "no child thread");
    assert.deepEqual(f.rpcs.map((r) => r.method), ["task_isolation/prepare"], "no preview of a child that never ran, and no automatic cleanup");
    assert.deepEqual(f.gitToolCalls, []);
    assert.deepEqual(f.writes, [], "no owner edits");
  } finally { await f.close(); }
});

test("a launch the coordinator would refuse creates no worktree; a prepare refusal launches no child", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "   ", isolation: "worktree" }, async function* () { yield done(); }, () => f));
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    assert.match(toolItem(f.store, "t", "spawn").output!, /^Error: subagent task is empty$/);
    assert.deepEqual(f.rpcs, [], "refused before prepare");
  } finally { await f.close(); }

  let g!: ReturnType<typeof world>;
  g = world(taskScript({ task: "edit", isolation: "worktree" }, async function* () { yield done(); }, () => g), { prepareError: "not a git repository" });
  try {
    g.agent.prompt("t", "delegate");
    await g.agent.whenIdle("t");
    const out = toolItem(g.store, "t", "spawn").output!;
    assert.match(out, /^Error: worktree isolation failed: not a git repository\. No child was launched and nothing was applied\./);
    assert.deepEqual(g.children(), []);
    assert.deepEqual(g.rpcs.map((r) => r.method), ["task_isolation/prepare"]);
    assert.deepEqual(g.writes, []);
  } finally { await g.close(); }
});

test("an invalid isolation value is refused before anything is prepared", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(taskScript({ task: "edit", isolation: "sandbox" }, async function* () { yield done(); }, () => f));
  try {
    f.agent.prompt("t", "delegate");
    await f.agent.whenIdle("t");
    assert.match(toolItem(f.store, "t", "spawn").output!, /isolation must be "none" or "worktree"/);
    assert.deepEqual(f.rpcs, []);
    assert.deepEqual(f.children(), []);
  } finally { await f.close(); }
});

// ---------- Connection identity ----------

const ssh = (settings: Record<string, unknown>, name = "Windows PC"): Connection =>
  ({ id: "pc", kind: "ssh", name, settings, health: "ok", lastCheckedAt: null, lastError: null });

test("connection identity: settings revision is stable, order-free and blind to name and health; shell follows the connection", () => {
  const a = connectionIdentity(ssh({ host: "pc", user: "u", shell: "powershell" }));
  assert.deepEqual(Object.keys(a).sort(), ["id", "kind", "revision", "shell"]);
  assert.equal(a.shell, "powershell");
  assert.match(a.revision, /^[0-9a-f]{16}$/);
  // The full Connection record, renamed and freshly health-checked with the same settings in another order.
  const rechecked: Connection = { ...ssh({ shell: "powershell", user: "u", host: "pc" }, "Renamed"), health: "error", lastCheckedAt: "2026-10-24T00:00:00Z", lastError: "timed out" };
  assert.equal(connectionIdentity(rechecked).revision, a.revision);
  assert.notEqual(connectionRevision(ssh({ host: "pc", user: "u", shell: "sh" })), a.revision, "a settings change invalidates");
  assert.equal(connectionIdentity(ssh({ host: "pc" })).shell, "sh");
  const local: Connection = { id: "local", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null };
  assert.equal(connectionIdentity(local, "win32").shell, "cmd");
  assert.equal(connectionIdentity(local, "darwin").shell, "sh");
  assert.notEqual(connectionRevision(local, "win32"), connectionRevision(local, "darwin"));
  // Only a digest leaves the core: no setting value appears in the identity.
  assert.ok(!JSON.stringify(connectionIdentity(ssh({ host: "secret-host.example", identityFile: "/k/id_ed25519" }))).match(/secret-host|id_ed25519/));
});

test("plugin tool calls carry the turn's connection identity, refreshed when the connection's settings change", { timeout: 10000 }, async () => {
  let f!: ReturnType<typeof world>;
  f = world(async function* (req, n) {
    if (!req.messages.some((m) => m.role === "tool" && m.toolCallId === `w${n}`)) {
      yield live(`w${n}`, "who", {});
      await f.result(`w${n}`);
    }
    yield { type: "text", text: "ok" };
    yield done();
  });
  try {
    f.connections.set("pc", ssh({ host: "pc", shell: "powershell" }));
    f.store.updateThread("t", { connectionId: "pc" });
    f.agent.prompt("t", "first");
    await f.agent.whenIdle("t");
    f.connections.set("pc", ssh({ host: "pc", shell: "powershell" }, "Renamed PC"));
    f.agent.prompt("t", "after rename");
    await f.agent.whenIdle("t");
    f.connections.set("pc", ssh({ host: "pc2", shell: "sh" }));
    f.agent.prompt("t", "after settings change");
    await f.agent.whenIdle("t");
    const seen = f.whoCalls.map((c) => c.connection);
    assert.equal(seen.length, 3);
    assert.deepEqual(seen.map((c) => [c?.id, c?.kind, c?.shell]), [["pc", "ssh", "powershell"], ["pc", "ssh", "powershell"], ["pc", "ssh", "sh"]]);
    assert.equal(seen[0]!.revision, seen[1]!.revision, "a rename keeps caches");
    assert.notEqual(seen[1]!.revision, seen[2]!.revision, "a settings change invalidates them");
    assert.ok(!JSON.stringify(seen).includes("pc2"), "settings values never reach the plugin");
  } finally { await f.close(); }
});

test("connection identity reaches a real plugin process through the core's tool dispatch and the IPC wire", { timeout: 20000 }, async () => {
  const fixture = fileURLToPath(new URL("../../../plugin-sdk/dist/test/fixtures/identity.js", import.meta.url));
  assert.ok(existsSync(fixture), `build @apollo/plugin-sdk first: ${fixture} is missing`);
  const tmp = mkdtempSync(join(tmpdir(), "apollo-identity-wire-"));
  const manifestPath = join(tmp, "identity.json");
  writeFileSync(manifestPath, JSON.stringify({
    id: "identity-fixture", version: "0.1.0", protocolVersion: 1, server: fixture, permissions: [],
    contributes: { tools: [{ name: "who", description: "Echo the call's connection identity.", tier: "read", inputSchema: { type: "object", properties: {} } }] },
  }));
  const real = await spawnPlugin({ manifestPath, settings: {}, env: process.env, log: () => {}, onExit: () => {} });
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  let agent: Agent | null = null;
  try {
    const results = new Map<string, (r: ProviderToolResult) => void>();
    const provider: PluginHandle = {
      manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
      state: "active", error: null, runnerProvider: null, memory: null,
      provider: {
        listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
        async *stream(req) {
          if (!req.cacheKey) { yield { type: "text", text: "side request" }; yield done(); return; } 
          const got = new Promise<ProviderToolResult>((resolve) => results.set("c1", resolve));
          yield live("c1", "who", {});
          await got;
          yield { type: "text", text: "ok" };
          yield done();
        },
        toolResult: async (id, value) => { results.get(id)?.(value); return { delivered: true }; },
      },
      callTool: async () => { throw new Error("no tools"); },
      callRpc: async () => { throw new Error("no RPC"); },
      stop: async () => {},
    };
    plugins.add(provider); plugins.add(real);
    const conn = ssh({ host: "pc", user: "u", shell: "powershell", password: "must-not-cross" });
    const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
    agent = new Agent({ store, plugins, runnerFor: () => runner, connectionIdentity: () => connectionIdentity(conn) });
    const at = new Date().toISOString();
    store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: null, projectLabel: null, connectionId: "pc", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
    agent.prompt("t", "who am I on");
    await agent.whenIdle("t");
    const out = toolItem(store, "t", "c1");
    assert.equal(out.status, "completed");
    const echoed = JSON.parse(out.output!) as { connection: ToolConnectionIdentity; keys: string[] };
    assert.deepEqual(echoed.connection, connectionIdentity(conn));
    assert.deepEqual(echoed.keys, ["id", "kind", "revision", "shell"]);
    assert.ok(!out.output!.includes("must-not-cross"));
  } finally {
    await agent?.shutdown();
    await real.stop();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- Claude continuity across skill-reference history ----------

interface ClaudePlan { reason: string; resume: string | null; count: number; prefix: string; held: number; heldPrefix: string; systemKey: string; sections: Record<string, string>; toolsKey: string; blocks: unknown[] }
type ClaudePlanFn = (messages: ProviderMessage[], session?: unknown, tools?: ToolDefinition[]) => ClaudePlan;

// claude-agent is a private plugin: the public build has no plugins/claude-agent, so this check runs only where it ships.
const CLAUDE_AGENT_PRESENT = existsSync(fileURLToPath(new URL("../../../../plugins/claude-agent/apollo.plugin.json", import.meta.url)));
test("Claude resumes its session across requests whose history carries repeated skill reads as references", { timeout: 20000, skip: CLAUDE_AGENT_PRESENT ? false : "claude-agent (private) is not in this build" }, async () => {
  const providerJs = fileURLToPath(new URL("../../../../plugins/claude-agent/dist/provider.js", import.meta.url));
  assert.ok(existsSync(providerJs), `build plugins/claude-agent first: ${providerJs} is missing`);
  const { plan } = (await import(new URL("../../../../plugins/claude-agent/dist/provider.js", import.meta.url).href)) as { plan: ClaudePlanFn };

  const SKILL = `# unlazy\n${"Finish the whole task. ".repeat(Math.ceil(SKILL_REUSE_MIN_CHARS / 10))}`;
  const READ: ToolDefinition = { name: "read_skill", description: "Read a skill.", tier: "read", inputSchema: { type: "object", properties: { name: { type: "string" } } } };
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const liveResults = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (r: ProviderToolResult) => void>();
  const wait = (id: string) => new Promise<ProviderToolResult>((resolve) => waiters.set(id, resolve));
  // Claude Code runs every tool of a request in its own loop (live tool_request), like the real adapter.
  const turns: string[][] = [["r1", "r2"], ["r3"], []];
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield { type: "text", text: "side request" }; yield done(); return; } 
        requests.push(req);
        for (const id of turns[requests.length - 1] ?? []) {
          const got = wait(id);
          yield live(id, "read_skill", { name: "unlazy" });
          await got;
        }
        yield { type: "text", text: `answer ${requests.length}` };
        yield done();
      },
      toolResult: async (id, value) => { liveResults.set(id, value); waiters.get(id)?.(value); waiters.delete(id); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("no tools"); },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  };
  const skills: PluginHandle = {
    manifest: { id: "skills-fixture", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { tools: [READ] } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async () => ({ output: SKILL }),
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(provider); plugins.add(skills);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }), listDir: async () => [] } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  try {
    for (const text of ["read the skill twice", "read it again", "wrap up"]) {
      agent.prompt("t", text);
      await agent.whenIdle("t");
    }
    assert.equal(requests.length, 3);
    // Live results always carried the full skill; stored items keep it too.
    for (const id of ["r1", "r2", "r3"]) {
      assert.equal(liveResults.get(id)?.output, SKILL, `live ${id}`);
      assert.equal(toolItem(store, "t", id).output, SKILL, `stored ${id}`);
    }
    // The model-facing history: the first full copy, then references.
    const toolText = (req: ProviderRequest, id: string) => req.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content;
    const ref = skillReference({ name: "unlazy" }, SKILL.length);
    assert.equal(toolText(requests[1], "r1"), SKILL);
    assert.equal(toolText(requests[1], "r2"), ref);
    assert.deepEqual([toolText(requests[2], "r1"), toolText(requests[2], "r2"), toolText(requests[2], "r3")], [SKILL, ref, ref]);

    // Claude's own planning over exactly those requests, with the session the adapter keeps after each completed one.
    const kept = (id: string, p: ClaudePlan, calls: string[]) => ({ id, count: p.count, prefix: p.prefix, calls, held: p.held, heldPrefix: p.heldPrefix, system: p.systemKey, sections: p.sections, tools: p.toolsKey });
    const first = plan(requests[0].messages, undefined, requests[0].tools);
    assert.equal(first.reason, "no_session");
    const second = plan(requests[1].messages, kept("s1", first, ["r1", "r2"]), requests[1].tools);
    assert.equal(second.reason, "continued", "a reference to a skill read inside the previous request does not break the resume");
    assert.equal(second.resume, "s1");
    const third = plan(requests[2].messages, kept("s1", second, ["r3"]), requests[2].tools);
    assert.equal(third.reason, "continued", "the reference form is stable across requests, so the held prefix still matches");
    assert.equal(third.resume, "s1");
    assert.ok(!JSON.stringify(third.blocks).includes(SKILL.slice(0, 200)), "a resumed request sends only the new prompt, not the skill again");
  } finally {
    await agent.shutdown();
    store.close();
  }
});
