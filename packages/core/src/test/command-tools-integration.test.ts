// Command jobs wired into the core: the five tools are the core's own (AgentDeps.commandJobs), dispatched by agent.ts
// with the turn's connection identity, real POSIX processes through the real local runner, durable completion through
// the agent-message queue keyed by the outbox key, command_wait ack/release only around its stored result, Stop versus
// shutdown, restart notes, script approvals, and the agent-tools plugin's stale-write precondition over real IPC.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { spawnPlugin, type CommandJobDriver, type PluginHandle, type ProviderEvent, type ProviderRequest, type ProviderToolResult, type Runner, type ToolConnectionIdentity, type WriteFileOptions } from "@apollo/plugin-sdk";
import type { Connection, Thread, ToolCallItem, UserMessageItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { decide, sessionKey } from "../approval.js";
import { CommandJobs, commandRecoveryNote, outboxKey, type CommandTarget } from "../command-jobs.js";
import { connectionIdentity, commandTargetForShell } from "../connection-identity.js";
import { PluginRegistry } from "../plugins.js";
import { createLocalRunner } from "../runner-local.js";
import { Store } from "../store.js";
import { reconcileInterruptedTools, TOOL_INTERRUPTED_ERROR } from "../tool-recovery.js";

const POSIX = process.platform !== "win32";
const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
const live = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_request", id, name, arguments: JSON.stringify(input) });
const jobIdOf = (output: string) => /^Command job (\S+):/.exec(output)?.[1] ?? assert.fail(`no job id in: ${output}`);

async function until(cond: () => boolean | Promise<boolean>, what: string | (() => string), ms = 20_000, step?: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await step?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${typeof what === "string" ? what : what()}`);
}

const LOCAL: Connection = { id: "local", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null };

type Script = (req: ProviderRequest, n: number, ctx: World) => AsyncIterable<ProviderEvent>;
interface World {
  store: Store;
  agent: Agent;
  jobs: CommandJobs;
  requests: ProviderRequest[];
  result(id: string): Promise<ProviderToolResult>;
  tool(id: string): ToolCallItem;
  state: string;
}

/** A real Store, Agent and CommandJobs on the real local runner; the provider is scripted, the processes are real. */
function world(t: TestContext, script: Script, opts: { mode?: Thread["mode"]; autonomy?: Thread["autonomy"]; jobs?: false; deliveryOpen?: boolean } = {}): World {
  const state = mkdtempSync(join(tmpdir(), "apollo-core-cmd-"));
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state; // job directories go to the temp folder, never the user's state
  const store = new Store(join(state, "core.db"));
  const runner = createLocalRunner(state);
  const requests: ProviderRequest[] = [];
  const results = new Map<string, ProviderToolResult>();
  const waiters = new Map<string, (r: ProviderToolResult) => void>();
  const w = {} as World;
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield { type: "text", text: "side request" }; yield done(); return; }
        requests.push(req);
        yield* script(req, requests.length - 1, w);
      },
      toolResult: async (id, value) => { results.set(id, value); waiters.get(id)?.(value); waiters.delete(id); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("command tools must never reach a plugin"); },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  let agent!: Agent;
  const jobs = new CommandJobs({
    db: store.db,
    runnerFor: (id) => { if (id !== "local") throw new Error(`no connection ${id}`); return runner; },
    onSettled: (job, text, key) => agent.deliverCommandOutcome(job, text, key),
    toolResultPersisted: (threadId, toolCallId) => agent.commandToolResultPersisted(threadId, toolCallId),
    pollMs: 0,
  });
  agent = new Agent({ store, plugins, runnerFor: () => runner, connectionIdentity: () => connectionIdentity(LOCAL), ...(opts.jobs === false ? {} : { commandJobs: jobs }) });
  if (opts.deliveryOpen !== false) agent.deliverReadyResults();
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: state, projectLabel: null, connectionId: "local", model: "fake/one", mode: opts.mode ?? "normal", autonomy: opts.autonomy ?? "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  Object.assign(w, {
    store, agent, jobs, requests, state,
    result: (id: string) => (results.has(id) ? Promise.resolve(results.get(id)!) : new Promise<ProviderToolResult>((resolve) => waiters.set(id, resolve))),
    tool: (id: string) => {
      const item = store.items("t").find((it) => it.kind === "tool_call" && it.toolCallId === id);
      assert.ok(item?.kind === "tool_call", `tool call ${id}`);
      return item;
    },
  });
  t.after(async () => {
    for (const j of jobs.list("t", 50)) if (j.status === "running" || j.status === "starting") await jobs.cancel(j.id, "cancel", "t").catch(() => {});
    jobs.close();
    await agent.shutdown();
    store.close();
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    rmSync(state, { recursive: true, force: true });
  });
  return w;
}

const deliveredItems = (w: World, key: string) => w.store.items("t").filter((it): it is UserMessageItem => it.kind === "user_message" && it.id === key);

test("the core offers its command tools by tier: none without CommandJobs, read-tier only in plan mode", { timeout: 20_000 }, async (t) => {
  const seen: string[][] = [];
  const answer: Script = async function* (req) { seen.push(req.tools.map((tool) => tool.name)); yield { type: "text", text: "ok" }; yield done(); };
  const full = world(t, answer);
  full.agent.prompt("t", "tools?");
  await full.agent.whenIdle("t");
  const plan = world(t, answer, { mode: "plan" });
  plan.agent.prompt("t", "tools?");
  await plan.agent.whenIdle("t");
  const off = world(t, answer, { jobs: false });
  off.agent.prompt("t", "tools?");
  await off.agent.whenIdle("t");
  const pick = (names: string[]) => names.filter((n) => n.startsWith("command_")).sort();
  assert.deepEqual(pick(seen[0]!), ["command_artifact", "command_cancel", "command_read", "command_start", "command_wait"]);
  assert.deepEqual(pick(seen[1]!), ["command_artifact", "command_read", "command_wait"], "plan mode keeps only the read tier");
  assert.deepEqual(pick(seen[2]!), []);
});

test("real local job: command_start returns at once, command_wait stores the outcome and the outbox row is acknowledged, never delivered twice", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let jobId = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield live("s", "command_start", { command: "printf 'out-line\\n'; printf 'FAILED at the end\\n' >&2; exit 3" });
      jobId = jobIdOf((await w.result("s")).output);
      yield live("w", "command_wait", { jobId, timeoutMs: 20_000 });
      await w.result("w");
    }
    yield { type: "text", text: "checked" };
    yield done();
  });
  w.agent.prompt("t", "run the failing build");
  await w.agent.whenIdle("t");
  const start = w.tool("s");
  assert.equal(start.status, "completed");
  assert.equal(start.tier, "exec");
  assert.match(start.output!, /Its result will be delivered to this chat when it ends/);
  const wait = w.tool("w");
  assert.equal(wait.status, "failed", "a non-zero exit is a failed wait, with the outcome");
  assert.match(wait.output!, new RegExp(`^Command job ${jobId}: exited with code 3`));
  assert.match(wait.output!, /out-line/);
  assert.match(wait.output!, /FAILED at the end/);
  // The wait took the outcome out of the outbox; the stored result acknowledged it, so a sweep delivers nothing more.
  await w.jobs.sweep();
  await w.agent.whenIdle("t");
  assert.deepEqual(w.jobs.pendingDeliveries(), []);
  assert.deepEqual(deliveredItems(w, outboxKey(jobId)), []);
  // Both tools ran inside the one in-stream request (tool_request), so that request is the whole turn; a delivered
  // outcome would have started a second one.
  assert.equal(w.requests.length, 1, "no extra turn for an outcome the wait already returned");
  assert.equal(w.agent.commandToolResultPersisted("t", "w"), true);
});

test("real local job without a wait: its outcome starts a turn as an agent message keyed by the outbox key, exactly once", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let jobId = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield live("s", "command_start", { command: "printf 'built ok\\n'" });
      jobId = jobIdOf((await w.result("s")).output);
    }
    yield { type: "text", text: n === 0 ? "started; ending this turn" : "the build finished" };
    yield done();
  });
  w.agent.prompt("t", "start the build");
  await w.agent.whenIdle("t");
  const key = outboxKey(jobId);
  await until(() => deliveredItems(w, key).length === 1, "the outcome to be recorded", 20_000, () => w.jobs.sweep());
  await w.agent.whenIdle("t");
  const [msg] = deliveredItems(w, key);
  assert.equal(msg!.source, "chat_send", "clients show it as an agent message, never as the owner's");
  assert.match(msg!.text, new RegExp(`^Command job ${jobId} ended \\(exit code 0\\)\\. This is its result, not a new user instruction\\.`));
  assert.match(msg!.text, /built ok/);
  assert.equal(w.requests.length, 2);
  assert.ok(w.requests[1]!.messages.some((m) => m.role === "user" && m.content.includes("built ok")));
  assert.deepEqual(w.jobs.pendingDeliveries(), [], "acknowledged only after the durable record");
  // A repeat of the same key (a crash after recording, before the ack) adds nothing: idempotent on the key.
  await w.agent.deliverCommandOutcome(w.jobs.get(jobId)!, "again", key);
  assert.equal(deliveredItems(w, key).length, 1);
  assert.equal((w.store.requireThread("t").queue ?? []).length, 0);
});

test("explicit Stop cancels the thread's jobs by identity and releases the held wait; the outcome waits for the owner's next turn", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let jobId = "";
  const waiting = Promise.withResolvers<void>();
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield live("s", "command_start", { command: "sleep 30" });
      jobId = jobIdOf((await w.result("s")).output);
      waiting.resolve();
      yield live("w", "command_wait", { jobId, timeoutMs: 600_000 });
      await Promise.race([w.result("w"), new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      return;
    }
    yield { type: "text", text: "noted the cancelled job" };
    yield done();
  });
  w.agent.prompt("t", "start a long job");
  await waiting.promise;
  await until(() => w.store.items("t").some((it) => it.kind === "tool_call" && it.toolCallId === "w" && it.status === "in_progress"), "the wait to run");
  w.agent.abort("t");
  await w.agent.whenIdle("t");
  const state = () => { const j = w.jobs.get(jobId)!; return `Stop to cancel the job (status ${j.status}, cancel ${j.cancelResult}, ${j.reason ?? j.lastError ?? "no reason"})`; };
  await until(() => w.jobs.get(jobId)!.status === "cancelled", state, 20_000, () => w.jobs.sweep());
  const wait = w.tool("w");
  assert.notEqual(wait.status, "completed");
  // Stop's turn is over: the cancelled outcome is queued for the owner's next turn, not started on its own.
  const key = outboxKey(jobId);
  await until(() => (w.store.requireThread("t").queue ?? []).some((q) => q.id === key), "the outcome to be queued", 20_000, () => w.jobs.sweep());
  assert.equal(w.requests.length, 1, "no turn started after the owner's Stop");
  assert.deepEqual(w.jobs.pendingDeliveries(), []);
  w.agent.prompt("t", "what happened?");
  await w.agent.whenIdle("t");
  assert.equal(deliveredItems(w, key).length, 1, "recorded once, under the outbox key, in the owner's next turn");
  assert.match(deliveredItems(w, key)[0]!.text, /ended \(cancelled\)/);
  assert.equal((w.store.requireThread("t").queue ?? []).length, 0);
});

test("shutdown stops watching only: a running job keeps running, and a new manager reconciles it without relaunching", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let jobId = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      // Long enough that a loaded machine still reaches the liveness check before the job exits; the wait for it to finish afterwards has 20 s.
      yield live("s", "command_start", { command: "sleep 8; printf 'survived\\n'" });
      jobId = jobIdOf((await w.result("s")).output);
    }
    yield { type: "text", text: "ok" };
    yield done();
  });
  w.agent.prompt("t", "start");
  await w.agent.whenIdle("t");
  await until(() => w.jobs.get(jobId)!.pid !== null, "the wrapper to record its pid", 10_000, () => w.jobs.read("t", jobId));
  await w.agent.shutdown(); // closes CommandJobs; must not cancel
  const pid = w.jobs.get(jobId)!.pid!;
  assert.doesNotThrow(() => process.kill(pid, 0), "the job is still running after shutdown");
  assert.notEqual(w.jobs.get(jobId)!.status, "cancelled");
  const settled: string[] = [];
  const after = new CommandJobs({ db: w.store.db, runnerFor: () => createLocalRunner(w.state), onSettled: (job) => { settled.push(job.status); }, pollMs: 0 });
  t.after(() => after.close());
  await until(() => after.get(jobId)!.status === "exited", "the job to finish under the new manager", 20_000, () => after.sweep());
  await after.sweep();
  assert.deepEqual(settled, ["exited"]);
  assert.match((await after.read("t", jobId)).stdout, /survived/, "the original process finished; nothing was relaunched");
});

test("restart recovery adds what the job records establish to an interrupted command_start, never that it was killed", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  const w = world(t, async function* () { yield done(); });
  const job = await w.jobs.start({ threadId: "t", turnId: "u1", toolCallId: "cs1", connectionId: "local", projectRoot: w.state }, commandTargetForShell("sh"), { command: "sleep 30" });
  const at = new Date().toISOString();
  w.store.appendEvent({ type: "turn/started", turn: { id: "u1", threadId: "t", index: 0, status: "running", startedAt: at, endedAt: null, error: null } as never });
  const base = { threadId: "t", turnId: "u1", createdAt: at, kind: "tool_call" as const, title: "command_start", content: [], locations: [], output: null, error: null, endedAt: null };
  w.store.appendEvent({ type: "item/started", item: { ...base, id: "i-start", toolCallId: "cs1", name: "command_start", tier: "exec", status: "in_progress", input: { command: "sleep 30" }, startedAt: at } });
  w.store.appendEvent({ type: "item/started", item: { ...base, id: "i-wait", toolCallId: "cw1", name: "command_wait", tier: "read", status: "in_progress", input: { jobId: job.id }, startedAt: at } });
  const closed = reconcileInterruptedTools(w.store, "the Apollo core restarted", (item, started) =>
    commandRecoveryNote(w.jobs, { threadId: item.threadId, toolCallId: item.toolCallId, name: item.name, started, input: item.input }));
  assert.equal(closed, 2);
  const start = w.tool("cs1");
  assert.equal(start.error, TOOL_INTERRUPTED_ERROR);
  assert.match(start.output!, new RegExp(`^Command job ${job.id}: `));
  assert.match(start.output!, /Apollo never relaunches it/);
  assert.match(start.output!, new RegExp(`Use command_read ${job.id} instead of starting it again`));
  assert.match(start.output!, /Interrupted: the Apollo core restarted while this command_start call was running/);
  assert.doesNotMatch(start.output!, /killed|stopped the process/);
  // An interrupted wait is not a persisted result: its outcome must still be delivered after the restart.
  assert.equal(w.agent.commandToolResultPersisted("t", "cw1"), false);
});

test("outcomes that arrive during startup are queued, then started once deliverReadyResults opens delivery", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  const w = world(t, async function* () { yield { type: "text", text: "resumed with the outcome" }; yield done(); }, { deliveryOpen: false });
  const job = await w.jobs.start({ threadId: "t", turnId: null, toolCallId: null, connectionId: "local", projectRoot: w.state }, commandTargetForShell("sh"), { command: "printf 'early\\n'" });
  const key = outboxKey(job.id);
  await until(() => (w.store.requireThread("t").queue ?? []).some((q) => q.id === key), "the outcome to be queued", 20_000, () => w.jobs.sweep());
  assert.equal(w.requests.length, 0, "nothing starts before restart resume");
  w.agent.deliverReadyResults();
  await w.agent.whenIdle("t");
  assert.equal(deliveredItems(w, key).length, 1);
  assert.equal(w.requests.length, 1);
});

test("the job target follows the turn's connection identity; a mismatched identity starts nothing", { timeout: 20_000 }, async (t) => {
  const targets: CommandTarget[] = [];
  const launches: string[] = [];
  const driver: CommandJobDriver = {
    dialect: "windows",
    path: (dir, name) => `${dir}\\${name}`,
    prepare: async (_r, id) => `C:\\jobs\\${id}`,
    launch: async (_r, _dir, spec) => { launches.push(JSON.stringify(spec)); return { launcherPid: 7 }; },
    snapshot: async () => ({ observation: { missing: false, pid: 8, alive: true, pidReused: false, identityChecked: true, exitCode: null, cancel: null, bytes: { stdout: 0, stderr: 0 } }, chunks: [] }),
    cancel: async () => "terminated",
  };
  const store = new Store(":memory:");
  const results = new Map<string, (r: ProviderToolResult) => void>();
  let calls = 0;
  let identity: ToolConnectionIdentity = { id: "pc", kind: "ssh", revision: "0123456789abcdef", shell: "powershell" };
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield done(); return; }
        // One command_start per owner prompt: a call when the newest message is the owner's, text after its result.
        if (req.messages.at(-1)?.role === "user") {
          const id = `s${calls++}`;
          const got = new Promise<ProviderToolResult>((resolve) => results.set(id, resolve));
          yield live(id, "command_start", { command: "Get-ChildItem" });
          await got;
        }
        yield { type: "text", text: "ok" };
        yield done();
      },
      toolResult: async (id, value) => { results.get(id)?.(value); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("no plugin tools"); },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  });
  const runner = { home: async () => "C:\\Users\\dev", stat: async () => null, readFile: async () => ({ text: "", truncated: false }), listDir: async () => [], writeFile: async () => {} } as unknown as Runner;
  const jobs = new CommandJobs({ db: store.db, runnerFor: () => runner, driverFor: (target) => (targets.push(target), driver), pollMs: 0 });
  const agent = new Agent({ store, plugins, runnerFor: () => runner, connectionIdentity: () => identity, commandJobs: jobs });
  t.after(async () => { jobs.close(); await agent.shutdown(); store.close(); });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: "C:\\work", projectLabel: null, connectionId: "pc", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  agent.prompt("t", "list files");
  await agent.whenIdle("t");
  assert.deepEqual(targets.at(-1), { dialect: "windows", shell: "powershell", nativePowerShell: true });
  assert.equal(launches.length, 1);
  // An identity for another connection (a stale lookup) is refused: Apollo never guesses the shell.
  identity = { ...identity, id: "other" };
  agent.prompt("t", "again");
  await agent.whenIdle("t");
  const second = store.items("t").filter((it): it is ToolCallItem => it.kind === "tool_call").at(-1)!;
  assert.match(second.output!, /connection identity is unavailable.*Nothing was started/);
  assert.equal(launches.length, 1);
});

test("command_start scripts: exact-script grants, screened shell sources and asking for unscreenable languages at medium", () => {
  const script = (interpreter: string, source: string, args: string[] = []) => ({ script: { interpreter, source, args } });
  const py = script("python", "print('hi')");
  const key = sessionKey("command_start", "exec", py);
  assert.match(key, /^command_start:#[0-9a-f]{24}$/);
  assert.notEqual(sessionKey("command_start", "exec", script("python", "print('bye')")), key, "another script is another grant");
  assert.notEqual(sessionKey("command_start", "exec", script("python", "print('hi')", ["--all"])), key, "arguments are part of it");
  assert.notEqual(key, "command_start", "never the whole tool");
  assert.equal(decide("exec", "high", "command_start", script("sh", "rm -rf / "), new Set()), "deny", "a hard-denied shell source never runs");
  assert.equal(decide("exec", "medium", "command_start", script("bash", "git reset --hard"), new Set()), "ask");
  assert.equal(decide("exec", "medium", "command_start", script("sh", "ls"), new Set()), "allow");
  assert.equal(decide("exec", "medium", "command_start", py, new Set()), "ask", "node/python sources cannot be screened");
  assert.equal(decide("exec", "medium", "command_start", py, new Set([key])), "allow", "the exact script approved for this chat");
  assert.equal(decide("exec", "medium", "command_start", { command: "ls -la" }, new Set()), "allow", "plain commands keep bash's rules");
  assert.equal(decide("exec", "high", "command_start", { command: "rm -rf ~" }, new Set()), "deny");
});

test("agent-tools edit_file over the real plugin IPC passes expectSha256; the local runner refuses an edit that landed after the guard", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  const manifestPath = fileURLToPath(new URL("../../../../plugins/agent-tools/apollo.plugin.json", import.meta.url));
  assert.ok(existsSync(fileURLToPath(new URL("../../../../plugins/agent-tools/dist/server.js", import.meta.url))), "build plugins/agent-tools first");
  const dir = mkdtempSync(join(tmpdir(), "apollo-stale-ipc-"));
  const file = join(dir, "a.ts");
  writeFileSync(file, "const a = 1;\n");
  const real = await spawnPlugin({ manifestPath, settings: {}, env: process.env, log: () => {}, onExit: () => {} });
  const local = createLocalRunner(dir);
  const seen: (WriteFileOptions | undefined)[] = [];
  let lateEdit = true;
  // The owner's edit lands inside the write, after the plugin's own re-read: only the runner's precondition can see it.
  const runner: Runner = {
    ...local,
    exec: local.exec.bind(local), readFile: local.readFile.bind(local), stat: local.stat.bind(local), listDir: local.listDir.bind(local), home: local.home.bind(local),
    writeFile: async (path, text, opts) => {
      seen.push(opts);
      if (lateEdit) { lateEdit = false; writeFileSync(path, "const a = 41; // owner\n"); }
      return local.writeFile(path, text, opts);
    },
  };
  const store = new Store(":memory:");
  const results = new Map<string, (r: ProviderToolResult) => void>();
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield done(); return; }
        // In-stream tools: both edits run inside this one request, the second after the first's result came back.
        for (const [id, old] of [["e0", "1;"], ["e1", "41;"]] as const) {
          const got = new Promise<ProviderToolResult>((resolve) => results.set(id, resolve));
          yield live(id, "edit_file", { path: "a.ts", old_string: old, new_string: "2;" });
          await got;
        }
        yield { type: "text", text: "ok" };
        yield done();
      },
      toolResult: async (id, value) => { results.get(id)?.(value); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("no tools"); },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  });
  plugins.add(real);
  const agent = new Agent({ store, plugins, runnerFor: () => runner, connectionIdentity: () => connectionIdentity(LOCAL) });
  t.after(async () => { await agent.shutdown(); await real.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "t", title: "t", projectRoot: dir, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  agent.prompt("t", "edit a.ts");
  await agent.whenIdle("t");
  const items = store.items("t").filter((it): it is ToolCallItem => it.kind === "tool_call");
  assert.deepEqual(items.map((it) => it.toolCallId), ["e0", "e1"]);
  assert.equal(items[0]!.status, "failed");
  assert.match(items[0]!.output!, /changed since this call read it/);
  assert.match(String(seen[0]?.expectSha256), /^[0-9a-f]{64}$/, "the precondition crossed the plugin IPC");
  // The second edit, made against the owner's new content, goes through.
  assert.equal(items[1]!.status, "completed", items[1]!.output ?? "");
  assert.equal(readFileSync(file, "utf8"), "const a = 2; // owner\n", "the owner's late edit was not overwritten by the first call");
});

test("an outcome already queued as a notice is withdrawn once command_wait returns it; the agent's own cancel adds no notice (OMP: consumed)", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let done1 = "", slow = "";
  let waitOut = "";
  const w = world(t, async function* (req, n, w) {
    if (n === 0) {
      yield live("s", "command_start", { command: "printf 'quick\\n'" });
      done1 = jobIdOf((await w.result("s")).output);
      // The job ends and its notice is queued while this request is still running, before the agent waits.
      await until(() => (w.store.requireThread("t").queue ?? []).some((q) => q.id === outboxKey(done1)), "the notice to be queued", 20_000, () => w.jobs.sweep());
      yield live("w", "command_wait", { jobId: done1, timeoutMs: 20_000 });
      waitOut = (await w.result("w")).output;
      yield live("s2", "command_start", { command: "sleep 30" });
      slow = jobIdOf((await w.result("s2")).output);
      yield live("c", "command_cancel", { jobId: slow });
      await w.result("c");
    }
    yield { type: "text", text: "done" };
    yield done();
  });
  w.agent.prompt("t", "run both");
  await w.agent.whenIdle("t");
  assert.match(waitOut, /quick/);
  assert.doesNotMatch(waitOut, /agent_messages/, "the duplicate never rides on a tool result either");
  assert.deepEqual(w.store.requireThread("t").queue ?? [], [], "the queued duplicate was withdrawn");
  await until(() => w.jobs.get(slow)!.status === "cancelled", "the cancel", 20_000, () => w.jobs.sweep());
  await w.jobs.sweep();
  await w.agent.whenIdle("t");
  assert.deepEqual(w.jobs.pendingDeliveries(), [], "both outcomes acknowledged");
  assert.deepEqual(deliveredItems(w, outboxKey(done1)), []);
  assert.deepEqual(deliveredItems(w, outboxKey(slow)), []);
  assert.deepEqual(w.store.requireThread("t").queue ?? [], []);
  assert.equal(w.requests.length, 1, "no extra turn for outcomes the agent already had");
});

test("command_read on a terminal job marks it consumed and prevents a redundant completion wakeup", { skip: !POSIX, timeout: 30_000 }, async (t) => {
  let jobId = "";
  let readOut = "";
  const w = world(t, async function* (_req, n, w) {
    if (n === 0) {
      yield live("s", "command_start", { command: "printf 'all green\\n'" });
      jobId = jobIdOf((await w.result("s")).output);
      // Wait for the process to exit and its notice to queue, then read it via command_read.
      await until(() => (w.store.requireThread("t").queue ?? []).some((q) => q.id === outboxKey(jobId)), "the notice to be queued", 20_000, () => w.jobs.sweep());
      yield live("r", "command_read", { jobId });
      readOut = (await w.result("r")).output;
    }
    yield { type: "text", text: "verified via command_read" };
    yield done();
  });
  w.agent.prompt("t", "check the job");
  await w.agent.whenIdle("t");
  assert.match(readOut, /exited with code 0/);
  assert.match(readOut, /all green/);
  await w.jobs.sweep();
  await w.agent.whenIdle("t");
  assert.deepEqual(w.jobs.pendingDeliveries(), [], "outbox row was durably consumed");
  assert.deepEqual(deliveredItems(w, outboxKey(jobId)), []);
  assert.deepEqual(w.store.requireThread("t").queue ?? [], []);
  assert.equal(w.requests.length, 1, "no second turn for a job already read after finishing");
});
