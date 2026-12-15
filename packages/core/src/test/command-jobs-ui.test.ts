// What clients see of background command jobs: the display summary (no secrets), the change hook behind the live-only
// `command_job/updated` event (start, cancel, end, and a restart's reconciliation), and the owner-only
// `command_jobs/list` / `command_jobs/cancel` RPCs. The web strip and rail are tested in apps/web.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { CommandJobCancelResult, CommandJobDriver, CommandJobObservation, Runner } from "@apollo/plugin-sdk";
import type { CommandJobSummary_v1, EventEnvelope, JsonRpcNotification, JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { CommandJobs, commandJobSummary, type CommandJobsDeps } from "../command-jobs.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const tick = () => new Promise<void>((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };

/** A scripted connection: each job's process is alive until the test exits or kills it. */
class FakeConnection {
  cancelResult: CommandJobCancelResult = "terminated";
  procs = new Map<string, { pid: number | null; alive: boolean; exit: number | null }>();
  private nextPid = 7000;
  proc(id: string) {
    let p = this.procs.get(id);
    if (!p) this.procs.set(id, (p = { pid: null, alive: false, exit: null }));
    return p;
  }
  driver(): CommandJobDriver {
    const of = (dir: string) => this.proc(dir.split("/").pop()!);
    return {
      dialect: "posix",
      path: (dir, name) => `${dir}/${name}`,
      prepare: async (_r, id) => `/state/apollo/command-jobs/${id}`,
      launch: async (_r, dir) => { Object.assign(of(dir), { pid: this.nextPid++, alive: true }); return { launcherPid: 4000 }; },
      snapshot: async (_r, dir) => {
        const s = of(dir);
        const observation: CommandJobObservation = { missing: false, pid: s.pid, alive: s.alive, pidReused: false, identityChecked: true, exitCode: s.exit, cancel: null, bytes: { stdout: 10, stderr: 0 } };
        return { observation, chunks: [] };
      },
      cancel: async (_r, dir) => {
        const s = of(dir);
        if (s.exit !== null) return "already_exited";
        if (this.cancelResult === "terminated") s.alive = false;
        return this.cancelResult;
      },
    };
  }
}

const fakeRunner = { home: async () => "/home/u" } as unknown as Runner;
const target = { dialect: "posix" as const, shell: "sh" as const, nativePowerShell: false };
const owner = (threadId: string) => ({ threadId, turnId: "turn1", toolCallId: `call-${threadId}`, connectionId: "box", projectRoot: "/repo" });

function jobsFor(t: TestContext, conn: FakeConnection, db = new DatabaseSync(":memory:"), over: Partial<CommandJobsDeps> = {}) {
  const seen: CommandJobSummary_v1[] = [];
  const jobs = new CommandJobs({ db, runnerFor: () => fakeRunner, driverFor: () => conn.driver(), pollMs: 0, onChange: (j) => seen.push(j), ...over });
  t.after(() => jobs.close());
  return { jobs, seen, db };
}

const SECRET = "canary-secret-value";
const FORBIDDEN = [SECRET, "TOKEN", "/state/apollo", "/repo", "envNames", "launcherPid", "\"pid\"", "\"dir\"", "\"cwd\""];

test("summaries carry display fields only: no env names or values, cwd, job directory or pids", async (t) => {
  const conn = new FakeConnection();
  const { jobs } = jobsFor(t, conn);
  const job = await jobs.start(owner("t1"), target, { command: `deploy --x\nsecond ${SECRET}`, env: { TOKEN: SECRET }, cwd: "pkg" });
  const s = commandJobSummary(job);
  assert.deepEqual(Object.keys(s).sort(), ["cancelResult", "connectionId", "createdAt", "endedAt", "exitCode", "id", "kind", "label", "reason", "startedAt", "status", "threadId", "timeoutMs", "updatedAt"]);
  assert.deepEqual([s.label, s.kind, s.status, s.connectionId, s.threadId], ["deploy --x", "command", "running", "box", "t1"]);
  const text = JSON.stringify(s);
  for (const bad of FORBIDDEN) assert.ok(!text.includes(bad), `summary leaks ${bad}`);
  const long = await jobs.start(owner("t1"), target, { command: "x".repeat(5000) });
  assert.equal(commandJobSummary(long).label.length, 200);
});

test("the change hook fires on start, cancel and end, never for observations that change nothing visible", async (t) => {
  const conn = new FakeConnection();
  const { jobs, seen } = jobsFor(t, conn);
  const job = await jobs.start(owner("t1"), target, { command: "sleep 100", env: { TOKEN: SECRET } });
  assert.deepEqual(seen.map((s) => s.status), ["starting", "running"]);
  for (let i = 0; i < 3; i++) await jobs.sweep();
  assert.equal(seen.length, 2, "repeated observations of a running job emit nothing");
  assert.deepEqual(jobs.activeSummaries("t1").map((s) => s.id), [job.id]);

  conn.proc(job.id).alive = false;
  conn.proc(job.id).exit = 0;
  await jobs.sweep();
  await flush();
  assert.deepEqual(seen.at(-1)!.status, "exited");
  assert.equal(seen.at(-1)!.exitCode, 0);
  assert.ok(seen.at(-1)!.endedAt);
  assert.deepEqual(jobs.activeSummaries("t1"), [], "an ended job is no longer active");

  const slow = await jobs.start(owner("t1"), target, { command: "sleep 200" });
  seen.length = 0;
  const cancelled = await jobs.cancel(slow.id, "cancel", "t1");
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(seen.map((s) => [s.status, s.cancelResult]), [["cancelling", null], ["cancelling", "terminated"], ["cancelled", "terminated"]], "asked, answered, settled");
  assert.equal(seen.at(-1)!.cancelResult, "terminated");
  for (const s of seen) for (const bad of FORBIDDEN) assert.ok(!JSON.stringify(s).includes(bad), `event leaks ${bad}`);
});

test("activeSummaries lists only unfinished jobs, per thread or all, oldest first", async (t) => {
  const conn = new FakeConnection();
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const { jobs } = jobsFor(t, conn, undefined, { now: () => (clock += 1000) });
  const a = await jobs.start(owner("t1"), target, { command: "a" });
  const b = await jobs.start(owner("t2"), target, { command: "b" });
  const c = await jobs.start(owner("t1"), target, { command: "c" });
  conn.proc(c.id).exit = 1;
  conn.proc(c.id).alive = false;
  await jobs.sweep();
  assert.deepEqual(jobs.activeSummaries("t1").map((s) => s.id), [a.id]);
  assert.deepEqual(jobs.activeSummaries("t2").map((s) => s.id), [b.id]);
  assert.deepEqual(jobs.activeSummaries().map((s) => s.id), [a.id, b.id]);
  assert.deepEqual(jobs.activeSummaries("nobody"), []);
});

test("after a restart, the reconciling sweep emits the outcome of a job that ended while Apollo was down", async (t) => {
  const conn = new FakeConnection();
  const db = new DatabaseSync(":memory:");
  const before = jobsFor(t, conn, db);
  const job = await before.jobs.start(owner("t1"), target, { command: "record-screen" });
  before.jobs.close();
  // Still running across the restart: the new process lists it without emitting anything yet.
  const after = jobsFor(t, conn, db);
  assert.deepEqual(after.jobs.activeSummaries().map((s) => [s.id, s.status]), [[job.id, "running"]]);
  await after.jobs.sweep();
  assert.equal(after.seen.length, 0, "a survivor that is still running changes nothing visible");
  conn.proc(job.id).alive = false;
  conn.proc(job.id).exit = 0;
  await after.jobs.sweep();
  assert.deepEqual(after.seen.map((s) => [s.id, s.status]), [[job.id, "exited"]]);
});

test("a throwing change hook never breaks the job", async (t) => {
  const conn = new FakeConnection();
  const { jobs } = jobsFor(t, conn, undefined, { onChange: () => { throw new Error("listener broke"); } });
  const job = await jobs.start(owner("t1"), target, { command: "x" });
  assert.equal(job.status, "running");
});

async function rpcBoot(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "apollo-cmdjobs-rpc-"));
  const web = join(home, "web");
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const plugins = new PluginRegistry();
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const attachments = new AttachmentStore(home, store.db);
  const conn = new FakeConnection();
  // Wired as bin.ts wires it.
  const commandJobs = new CommandJobs({ db: store.db, runnerFor: () => fakeRunner, driverFor: () => conn.driver(), pollMs: 0, onChange: (job) => void store.broadcast({ type: "command_job/updated", job }) });
  const agent = new Agent({ store, plugins, attachments, commandJobs, runnerFor: () => fakeRunner });
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Apollo</title>");
  const server = await startServer({ store, plugins, connections, agent, attachments, commandJobs, config, serverVersion: "test", home }, "127.0.0.1", 0, { root: web });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  const events: EventEnvelope[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse | JsonRpcNotification;
    if ("id" in m && typeof m.id === "number") pending.get(m.id)?.(m);
    else if ("method" in m && m.method === "event") events.push(m.params as EventEnvelope);
  });
  const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  const call = async (method: string, params?: unknown): Promise<any> => { const r = await raw(method, params); assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`); return r.result; };
  const code = async (method: string, params?: unknown) => ((await raw(method, params)).error?.data as { code?: string } | undefined)?.code;
  t.after(async () => { commandJobs.close(); ws.close(); await server.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  return { store, commandJobs, conn, events, call, code };
}

test("command_jobs/list and command_jobs/cancel: owner-only, active jobs of that thread, live events on start and end", async (t) => {
  const f = await rpcBoot(t);
  assert.equal(await f.code("command_jobs/list", {}), "unauthorized");
  assert.equal(await f.code("command_jobs/cancel", { threadId: "x", jobId: "y" }), "unauthorized");
  await f.call("hello", { protocolVersion: 1 });
  const { connections: list } = await f.call("connections/list");
  const { thread: a } = await f.call("thread/create", { connectionId: list[0].id, projectRoot: null });
  const { thread: b } = await f.call("thread/create", { connectionId: list[0].id, projectRoot: null });
  await f.call("subscribe", { after: f.store.seq() });
  assert.deepEqual(await f.call("command_jobs/list", { threadId: a.id }), { jobs: [] });

  const mine = await f.commandJobs.start({ threadId: a.id, connectionId: "box", projectRoot: null }, target, { command: "wait-for-testflight", env: { TOKEN: SECRET } });
  const other = await f.commandJobs.start({ threadId: b.id, connectionId: "box", projectRoot: null }, target, { command: "other" });
  await flush();
  const started = f.events.filter((e) => e.event.type === "command_job/updated" && e.event.job.id === mine.id);
  assert.deepEqual(started.map((e) => e.event.type === "command_job/updated" && e.event.job.status), ["starting", "running"]);
  assert.equal(started[0]!.threadId, a.id, "the envelope is the job's chat's");
  assert.ok(started.every((e) => e.seq === started[0]!.seq), "live-only: seq stays at the log head");
  const replay = await f.call("events/replay", { after: 0, limit: 5000 });
  assert.ok(!replay.events.some((e: EventEnvelope) => e.event.type === "command_job/updated"), "never stored");

  const listedA = await f.call("command_jobs/list", { threadId: a.id });
  assert.deepEqual(listedA.jobs.map((j: CommandJobSummary_v1) => [j.id, j.label, j.status]), [[mine.id, "wait-for-testflight", "running"]]);
  assert.deepEqual((await f.call("command_jobs/list", {})).jobs.map((j: CommandJobSummary_v1) => j.id).sort(), [mine.id, other.id].sort());
  for (const bad of FORBIDDEN) assert.ok(!JSON.stringify([listedA, f.events]).includes(bad), `payload leaks ${bad}`);
  assert.equal(await f.code("command_jobs/list", { threadId: "missing" }), "not_found");

  // A job is stopped only through its own chat.
  assert.equal(await f.code("command_jobs/cancel", { threadId: b.id, jobId: mine.id }), "not_found");
  assert.equal(await f.code("command_jobs/cancel", { threadId: a.id, jobId: "nope" }), "not_found");
  assert.equal(await f.code("command_jobs/cancel", { threadId: a.id }), "invalid_params");
  const { job } = await f.call("command_jobs/cancel", { threadId: a.id, jobId: mine.id });
  assert.deepEqual([job.id, job.status, job.cancelResult], [mine.id, "cancelled", "terminated"]);
  await flush();
  const last = f.events.filter((e) => e.event.type === "command_job/updated" && e.event.job.id === mine.id).at(-1)!;
  assert.equal(last.event.type === "command_job/updated" && last.event.job.status, "cancelled", "the end is emitted");
  assert.deepEqual(await f.call("command_jobs/list", { threadId: a.id }), { jobs: [] });

  // An unverified cancel signals nothing and says so; the job is still listed as running, never as stopped.
  f.conn.cancelResult = "unverified";
  const { job: stuck } = await f.call("command_jobs/cancel", { threadId: b.id, jobId: other.id });
  assert.deepEqual([stuck.status, stuck.cancelResult], ["running", "unverified"]);
  assert.deepEqual((await f.call("command_jobs/list", { threadId: b.id })).jobs.map((j: CommandJobSummary_v1) => [j.status, j.cancelResult]), [["running", "unverified"]]);
});
