// CommandJobs lifecycle: durable records, cursors, waits that steers end without killing the job, explicit Stop,
// restart without replay, disconnects, duplicate completion and unknown outcomes. A scripted fake connection covers
// the edge cases; the last tests run real processes through the local runner.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommandJobCancelResult, CommandJobDriver, CommandJobObservation, CommandJobRange, CommandJobSpec, Runner } from "@apollo/plugin-sdk";
import {
  CANCEL_GIVE_UP_MS,
  COMMAND_JOB_STEER_STOPS,
  COMMAND_JOB_TOOLS,
  CommandJobs,
  commandRecoveryNote,
  completeUtf8,
  runCommandJobTool,
  START_GRACE_MS,
  type CommandJobsDeps,
  type CommandToolContext,
} from "../command-jobs.js";
import { harnessContext } from "../harness-context.js";
import { createLocalRunner } from "../runner-local.js";

const tick = () => new Promise<void>((r) => setImmediate(r));
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };

interface Proc { pid: number | null; alive: boolean; exit: number | null; reused: boolean; missing: boolean; out: Buffer; err: Buffer }

/** One fake connection: what each job's process "is doing" there, scripted by the test. */
class FakeConnection {
  reachable = true;
  launches: CommandJobSpec[] = [];
  cancels: string[] = [];
  launchError: Error | null = null;
  cancelResult: CommandJobCancelResult = "terminated";
  private procs = new Map<string, Proc>();
  private nextPid = 4242;
  proc(id: string): Proc {
    let p = this.procs.get(id);
    if (!p) this.procs.set(id, (p = { pid: null, alive: false, exit: null, reused: false, missing: false, out: Buffer.alloc(0), err: Buffer.alloc(0) }));
    return p;
  }
  set(id: string, patch: Partial<Omit<Proc, "out" | "err">> & { out?: string; err?: string }) {
    const { out, err, ...rest } = patch;
    Object.assign(this.proc(id), rest, out !== undefined ? { out: Buffer.from(out) } : {}, err !== undefined ? { err: Buffer.from(err) } : {});
  }
  private check() { if (!this.reachable) throw new Error("ssh: connect to host box: Connection refused"); }
  driver(): CommandJobDriver {
    const of = (dir: string) => this.proc(dir.split("/").pop()!);
    return {
      dialect: "posix",
      path: (dir, name) => `${dir}/${name}`,
      prepare: async (_r, id) => { this.check(); return `/state/apollo/command-jobs/${id}`; },
      launch: async (_r, dir, spec) => {
        this.check();
        this.launches.push(spec);
        if (this.launchError) throw this.launchError;
        Object.assign(of(dir), { pid: this.nextPid++, alive: true });
        return { launcherPid: 4000 };
      },
      snapshot: async (_r, dir, ranges: readonly CommandJobRange[] = []) => {
        this.check();
        const s = of(dir);
        const observation: CommandJobObservation = { missing: s.missing, pid: s.pid, alive: s.alive && !s.reused, pidReused: s.reused, identityChecked: true, exitCode: s.exit, cancel: null, bytes: { stdout: s.out.length, stderr: s.err.length } };
        const chunks = ranges.map((r) => (r.stream === "stdout" ? s.out : s.err).subarray(r.offset, r.offset + r.length));
        return { observation, chunks };
      },
      cancel: async (_r, dir, reason) => {
        this.check();
        this.cancels.push(reason);
        const s = of(dir);
        if (s.exit !== null) return "already_exited";
        if (s.pid === null) return "no_pid";
        if (!s.alive) return "gone";
        if (this.cancelResult === "terminated" || this.cancelResult === "killed") s.alive = false;
        return this.cancelResult;
      },
    };
  }
}

const fakeRunner = { home: async () => "/home/u" } as unknown as Runner;

function setup(t: TestContext, over: Partial<CommandJobsDeps> = {}, db = new DatabaseSync(":memory:")) {
  const conn = new FakeConnection();
  const settled: { id: string; status: string; text: string; key: string }[] = [];
  let clock = Date.parse("2026-10-24T10:00:00Z");
  const deps: CommandJobsDeps = {
    db,
    runnerFor: (id) => { if (id === "gone") throw new Error("connection gone was removed"); return fakeRunner; },
    driverFor: () => conn.driver(),
    onSettled: (job, text, key) => { settled.push({ id: job.id, status: job.status, text, key }); },
    reservedEnv: ["APOLLO_FAL_KEY"],
    pollMs: 0,
    now: () => clock,
    ...over,
  };
  const jobs = new CommandJobs(deps);
  t.after(() => jobs.close());
  return { jobs, conn, settled, db, deps, advance: (ms: number) => { clock += ms; } };
}

const owner = { threadId: "t1", turnId: "turn1", toolCallId: "call1", connectionId: "box", projectRoot: "/repo" };
const target = { dialect: "posix" as const, shell: "sh" as const, nativePowerShell: false };

test("start persists a running job owned by thread/turn/call and connection; env values are never stored", async (t) => {
  const { jobs, conn, db } = setup(t);
  const job = await jobs.start(owner, target, { command: "npm test\nmore", env: { TOKEN: "canary-secret" }, cwd: "pkg" });
  assert.equal(job.status, "running");
  assert.deepEqual([job.threadId, job.turnId, job.toolCallId, job.connectionId, job.cwd, job.label], ["t1", "turn1", "call1", "box", "/repo/pkg", "npm test"]);
  assert.deepEqual(job.envNames, ["TOKEN"]);
  assert.equal(conn.launches[0]!.env!.TOKEN, "canary-secret", "the value reaches the launch only");
  const raw = (db.prepare("SELECT json FROM command_jobs_v1").all() as { json: string }[]).map((r) => r.json).join("");
  assert.doesNotMatch(raw, /canary-secret/);
  await assert.rejects(jobs.start(owner, target, { command: "x", env: { APOLLO_FAL_KEY: "k" } }), /Apollo credential/);
  await assert.rejects(jobs.start(owner, target, { command: "x", script: { interpreter: "sh", source: "y" } }), /exactly one of command or script/);
});

test("read continues from its cursor, never splits a character, and tail reads the latest bytes", async (t) => {
  const { jobs, conn } = setup(t);
  const job = await jobs.start(owner, target, { command: "build" });
  conn.set(job.id, { out: "aé" }); // 3 bytes; a 2-byte read would split é
  const first = await jobs.read("t1", job.id, { maxBytes: 2 });
  assert.equal(first.stdout, "a");
  assert.equal(first.cursor, "1:0");
  conn.set(job.id, { out: "aébc", err: "warn\n" });
  const next = await jobs.read("t1", job.id, { cursor: first.cursor });
  assert.equal(next.stdout, "ébc");
  assert.equal(next.stderr, "warn\n");
  assert.equal(next.cursor, "5:5");
  assert.equal(next.more, false);
  conn.set(job.id, { out: "x".repeat(100) + "END" });
  const tail = await jobs.read("t1", job.id, { tail: true, maxBytes: 8 });
  assert.match(tail.stdout + tail.stderr, /END/);
  await assert.rejects(jobs.read("t2", job.id), /no command job .* in this chat/, "other threads cannot read it");
  assert.equal(completeUtf8(Buffer.from([0x61, 0xe2, 0x82])).toString(), "a");
});

test("a steer ends the wait, never the job; a later wait returns the outcome and the hook stays quiet", async (t) => {
  const { jobs, conn, settled } = setup(t);
  const job = await jobs.start(owner, target, { command: "sleep" });
  const steer = new AbortController();
  const waiting = jobs.wait("t1", job.id, { timeoutMs: 60_000, signal: steer.signal });
  await tick();
  steer.abort();
  const r = await waiting;
  assert.deepEqual([r.done, r.interrupted, r.job.status], [false, true, "running"]);
  assert.deepEqual(conn.cancels, [], "the steer cancelled nothing");
  assert.ok(COMMAND_JOB_STEER_STOPS.includes("command_wait") && !COMMAND_JOB_STEER_STOPS.includes("command_start"));
  conn.set(job.id, { out: "ok\n", alive: false, exit: 0 });
  const done = await jobs.wait("t1", job.id, { timeoutMs: 5000 });
  assert.equal(done.done, true);
  assert.match(done.result!, /exited with code 0[\s\S]*--- stdout ---\nok\n/);
  await flush();
  await jobs.sweep();
  assert.deepEqual(settled, [], "the wait holds the outcome; no second delivery");
  assert.equal(jobs.get(job.id)!.queuedVia, "tool");
});

test("explicit Stop cancels the thread's jobs by identity; the outcome is delivered exactly once", async (t) => {
  const { jobs, conn, settled } = setup(t);
  const a = await jobs.start(owner, target, { command: "server" });
  const other = await jobs.start({ ...owner, threadId: "t2" }, target, { command: "other" });
  const stopped = await jobs.stopThreads(["t1"]);
  assert.deepEqual(stopped.map((j) => [j.id, j.status]), [[a.id, "cancelled"]]);
  assert.match(jobs.get(a.id)!.reason!, /owner's Stop/);
  assert.equal(conn.cancels.length, 1);
  assert.equal(jobs.get(other.id)!.status, "running", "other threads keep theirs");
  await flush();
  // Duplicate completion paths: more sweeps, another wait, a cancel after the fact.
  await jobs.sweep();
  await jobs.sweep();
  await jobs.cancel(a.id);
  await flush();
  assert.deepEqual(settled.map((s) => [s.id, s.status, s.key]), [[a.id, "cancelled", `command-job:${a.id}`]]);
});

test("a wait aborted as its job ends never takes the outcome: the hook delivers it once, unheld", async (t) => {
  const { jobs, conn, settled } = setup(t);
  const job = await jobs.start(owner, target, { command: "server" });
  const stop = new AbortController();
  const waiting = jobs.wait("t1", job.id, { timeoutMs: 60_000, signal: stop.signal, toolCallId: "wait-call" });
  await flush(); // the wait observed it running and sleeps
  // The job ends and the wait's tool call is stopped together (the owner's Stop): its caller has already released
  // whatever it held, so a hold taken now would keep the outcome from the hook for good.
  conn.set(job.id, { out: "bye\n", alive: false, exit: 0 });
  stop.abort();
  const r = await waiting;
  assert.deepEqual([r.done, r.interrupted, r.result], [false, true, null]);
  assert.equal(r.job.status, "exited");
  await flush();
  assert.deepEqual(settled.map((s) => [s.status, s.key]), [["exited", `command-job:${job.id}`]], "delivered through the hook right away");
  assert.equal(jobs.get(job.id)!.queuedVia, "hook");
  assert.deepEqual(jobs.pendingDeliveries(), []);
  assert.equal(jobs.ackToolDelivery("wait-call"), 0, "nothing was ever held by the stopped call");
  await jobs.sweep();
  await flush();
  assert.equal(settled.length, 1, "exactly once");
  const tool = await runCommandJobTool(jobs, "command_wait", { jobId: job.id, timeoutMs: 1000 }, { threadId: "t1", turnId: "turn1", toolCallId: "late", connectionId: "box", projectRoot: "/repo", target, signal: stop.signal });
  assert.match(tool.output, /The wait was interrupted; the job has ended, and its result is delivered to this chat as a completion notice\./);
});

test("a cancel still in flight is joined, never repeated: retries and observations meanwhile cannot settle a stopped job unknown", async (t) => {
  const { jobs, conn, deps, settled } = setup(t);
  const job = await jobs.start(owner, target, { command: "server" });
  // The connection's cancel takes a while (TERM, then waiting for the tree); the process is gone before it answers.
  const gate = Promise.withResolvers<void>();
  const inner = conn.driver();
  deps.driverFor = () => ({
    ...inner,
    cancel: async (r, dir, reason) => {
      const answer = await inner.cancel(r, dir, reason);
      await gate.promise;
      return answer;
    },
  });
  const stop = jobs.stopThreads(["t1"]);
  await flush();
  assert.deepEqual(conn.cancels, ["stop"]);
  assert.equal(conn.proc(job.id).alive, false, "signalled; its answer is not recorded yet");
  // Meanwhile: the sweep retries the unanswered cancel, a read observes the dead process, command_cancel arrives.
  const sweep = jobs.sweep();
  const read = await jobs.read("t1", job.id);
  assert.equal(read.job.status, "running", "an observation during the cancel does not settle the job");
  const again = jobs.cancel(job.id, "cancel", "t1");
  await flush();
  assert.deepEqual(conn.cancels, ["stop"], "one signal round; the others joined it");
  gate.resolve();
  const [stopped] = await stop;
  await Promise.all([sweep, again]);
  assert.equal(stopped!.status, "cancelled");
  assert.equal(jobs.get(job.id)!.cancelResult, "terminated", "not overwritten by a second round finding it gone");
  assert.match(jobs.get(job.id)!.reason!, /owner's Stop/);
  await jobs.sweep();
  await flush();
  assert.deepEqual(settled.map((s) => s.status), ["cancelled"]);
});

test("restart: a new manager never relaunches; it reconciles survivors and fences unconfirmed launches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-cj-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "core.db");
  const first = setup(t, {}, new DatabaseSync(path));
  const survivor = await first.jobs.start(owner, target, { command: "long build" });
  first.conn.launchError = new Error("ssh: Connection reset"); // launch outcome unknown
  const fenced = await first.jobs.start(owner, target, { command: "deploy" });
  assert.equal(fenced.status, "failed", "a launch error is fenced by the cancel marker, never retried");
  assert.match(fenced.reason!, /fenced the job off and did not relaunch/);
  first.jobs.close();
  first.db.close();

  const second = setup(t, {}, new DatabaseSync(path));
  second.conn.set(survivor.id, { pid: 4242, alive: true });
  await second.jobs.sweep();
  assert.equal(second.jobs.get(survivor.id)!.status, "running");
  assert.deepEqual(second.conn.launches, [], "nothing relaunched");
  second.conn.set(survivor.id, { alive: false, exit: 2 });
  await second.jobs.sweep();
  await flush();
  await second.jobs.sweep();
  assert.equal(second.jobs.get(survivor.id)!.status, "exited");
  assert.deepEqual(second.settled.filter((s) => s.id === survivor.id).map((s) => s.status), ["exited"], "delivered once after restart");
  assert.deepEqual(second.settled.filter((s) => s.id === fenced.id).map((s) => s.status), ["failed"], "an outcome never delivered before the restart is delivered now");
  second.db.close();
});

test("restart mid-start: no directory means nothing ran; a directory without a pid is fenced after the grace period", async (t) => {
  const { jobs, conn, db, advance } = setup(t);
  const base = await jobs.start(owner, target, { command: "x" });
  const raw = JSON.parse((db.prepare("SELECT json FROM command_jobs_v1 WHERE id = ?").get(base.id) as { json: string }).json);
  const put = (id: string, patch: object) => db.prepare("INSERT INTO command_jobs_v1 (id, thread_id, status, queued_at, json) VALUES (?, 't1', 'starting', NULL, ?)").run(id, JSON.stringify({ ...raw, id, status: "starting", pid: null, startedAt: null, ...patch }));
  put("no-dir", { dir: null });
  put("no-pid", { dir: "/state/apollo/command-jobs/no-pid" });
  await jobs.sweep();
  assert.equal(jobs.get("no-pid")!.status, "starting", "within the grace period it may still start");
  advance(START_GRACE_MS + 1);
  await jobs.sweep();
  assert.equal(jobs.get("no-dir")!.status, "failed");
  assert.match(jobs.get("no-dir")!.reason!, /nothing ran, and it is not relaunched/);
  assert.equal(jobs.get("no-pid")!.status, "failed");
  assert.deepEqual(conn.cancels, ["launch"], "fenced with the marker, which keeps a late wrapper from running");
  assert.equal(conn.launches.length, 1, "only the original start ever launched");
});

test("disconnect: an unreachable connection leaves the job unconfirmed, never finished; a cancel is retried, then unknown", async (t) => {
  const { jobs, conn, settled, advance } = setup(t);
  const job = await jobs.start(owner, target, { command: "train" });
  conn.reachable = false;
  const seen = await jobs.read("t1", job.id).then((r) => r.job);
  assert.equal(seen.status, "running");
  assert.match(seen.lastError!, /could not reach the connection/);
  const cancelled = await jobs.cancel(job.id, "cancel", "t1");
  assert.equal(cancelled.status, "running");
  assert.match(cancelled.lastError!, /cancel could not reach/);
  advance(120_000);
  await jobs.sweep();
  assert.equal(conn.cancels.length, 0);
  advance(CANCEL_GIVE_UP_MS);
  await jobs.sweep();
  const end = jobs.get(job.id)!;
  assert.equal(end.status, "unknown");
  assert.match(end.reason!, /may still be running/);
  await flush();
  assert.deepEqual(settled.map((s) => s.status), ["unknown"]);
});

test("disconnect then reconnect: the retried cancel reaches the process by identity", async (t) => {
  const { jobs, conn } = setup(t);
  const job = await jobs.start(owner, target, { command: "train" });
  conn.reachable = false;
  await jobs.cancel(job.id, "cancel", "t1");
  conn.reachable = true;
  await jobs.sweep();
  assert.equal(jobs.get(job.id)!.status, "cancelled");
  assert.deepEqual(conn.cancels, ["cancel"]);
});

test("a process gone without an exit record, or a reused pid, is unknown, never success", async (t) => {
  const { jobs, conn } = setup(t);
  const a = await jobs.start(owner, target, { command: "a" });
  conn.set(a.id, { alive: false });
  await jobs.sweep();
  assert.equal(jobs.get(a.id)!.status, "unknown");
  assert.match(jobs.get(a.id)!.reason!, /ended without recording an exit status/);
  const b = await jobs.start(owner, target, { command: "b" });
  conn.set(b.id, { reused: true });
  await jobs.sweep();
  assert.equal(jobs.get(b.id)!.status, "unknown");
  assert.match(jobs.get(b.id)!.reason!, /belongs to a different process/);
  const c = await jobs.start(owner, target, { command: "c" });
  conn.set(c.id, { missing: true });
  await jobs.sweep();
  assert.equal(jobs.get(c.id)!.status, "unknown");
});

test("a deadline cancels the job as timed_out; a survivor of SIGKILL stays visible", async (t) => {
  const { jobs, conn, advance } = setup(t);
  const job = await jobs.start(owner, target, { command: "hang", timeoutMs: 1000 });
  advance(1001);
  await jobs.sweep();
  assert.equal(jobs.get(job.id)!.status, "timed_out");
  assert.deepEqual(conn.cancels, ["timeout"]);
  conn.cancelResult = "survived";
  const stubborn = await jobs.start(owner, target, { command: "stubborn" });
  const after = await jobs.cancel(stubborn.id, "cancel", "t1");
  assert.equal(after.status, "running");
  assert.equal(after.cancelResult, "survived");
});

test("an unverifiable identity refuses the cancel: no signal, still watched, never reported cancelled", async (t) => {
  const { jobs, conn, advance } = setup(t);
  conn.cancelResult = "unverified";
  const job = await jobs.start(owner, target, { command: "server", timeoutMs: 1000 });
  const ctx: CommandToolContext = { threadId: "t1", turnId: null, toolCallId: "c9", connectionId: "box", projectRoot: "/repo", target, signal: new AbortController().signal };
  const r = await runCommandJobTool(jobs, "command_cancel", { jobId: job.id }, ctx);
  assert.equal(r.isError, true);
  assert.match(r.output, /: running[\s\S]*cancel refused: Apollo could not verify this process[\s\S]*sent no signal/);
  assert.equal(conn.proc(job.id).alive, true, "the fake process was not stopped");
  advance(5000);
  await jobs.sweep();
  await jobs.sweep();
  assert.deepEqual(conn.cancels, ["cancel"], "neither retried nor re-sent by the deadline");
  assert.equal(jobs.get(job.id)!.status, "running");
  conn.set(job.id, { alive: false });
  await jobs.sweep();
  const end = jobs.get(job.id)!;
  assert.equal(end.status, "unknown", "ended without an exit record: unknown, not cancelled");
  const other = await jobs.start(owner, target, { command: "short" });
  await jobs.cancel(other.id, "cancel", "t1");
  conn.set(other.id, { alive: false, exit: 0 });
  await jobs.sweep();
  assert.match(jobs.get(other.id)!.reason!, /cancel was refused because the process identity could not be verified/);
});

test("a removed connection fails the start before anything launches", async (t) => {
  const { jobs, conn } = setup(t);
  const job = await jobs.start({ ...owner, connectionId: "gone" }, target, { command: "x" });
  assert.equal(job.status, "failed");
  assert.match(job.reason!, /connection gone was removed/);
  assert.equal(conn.launches.length, 0);
});

test("a hook that throws or rejects leaves the outbox row pending with its error; the next sweep delivers it once", async (t) => {
  let mode: "throw" | "reject" | "ok" = "throw";
  const got: string[] = [];
  const { jobs, conn } = setup(t, {
    onSettled: (j) => {
      if (mode === "throw") throw new Error("store busy");
      if (mode === "reject") return Promise.reject(new Error("disk full"));
      got.push(j.id);
    },
  });
  const job = await jobs.start(owner, target, { command: "x" });
  conn.set(job.id, { alive: false, exit: 0 });
  // One sweep both queues the outcome and drains it: exactly one attempt (queueing never drains on its own here).
  await jobs.sweep();
  await flush();
  assert.ok(jobs.get(job.id)!.queuedAt, "queued in the outbox");
  assert.deepEqual(jobs.pendingDeliveries().map((p) => [p.key, p.attempts, p.lastError]), [[`command-job:${job.id}`, 1, "store busy"]]);
  mode = "reject";
  await jobs.sweep();
  assert.deepEqual(jobs.pendingDeliveries().map((p) => [p.attempts, p.lastError]), [[2, "disk full"]], "a rejected promise is a failure too");
  mode = "ok";
  await jobs.sweep();
  await jobs.sweep();
  assert.deepEqual(got, [job.id]);
  assert.deepEqual(jobs.pendingDeliveries(), [], "acknowledged only after the hook succeeded");
});

test("a hook that does not settle in time counts as a failed attempt but is never doubled; a late success acknowledges", async (t) => {
  let release = null as (() => void) | null; // assigned in the hook; the cast keeps TS from narrowing it to null
  let calls = 0;
  const { jobs, conn } = setup(t, {
    hookTimeoutMs: 20,
    onSettled: () => {
      calls++;
      return new Promise<void>((resolve) => { release = resolve; });
    },
  });
  const job = await jobs.start(owner, target, { command: "x" });
  conn.set(job.id, { alive: false, exit: 0 });
  await jobs.sweep();
  assert.equal(calls, 1);
  assert.deepEqual(jobs.pendingDeliveries().map((p) => [p.attempts, p.lastError]), [[1, "onSettled did not settle within 20 ms"]]);
  await jobs.sweep();
  assert.equal(calls, 1, "not offered again while the first call is still in flight");
  release!();
  await flush();
  assert.deepEqual(jobs.pendingDeliveries(), [], "the late success acknowledged the row");
  await jobs.sweep();
  assert.equal(calls, 1);
});

test("crash between the claim and the consumer's ack: the next process redelivers with the same key, the consumer keeps one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-cj-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "core.db");
  // The consumer's durable store (e.g. the thread's event log), idempotent on the key.
  const durable = new Map<string, string>();
  const record = (key: string, text: string) => { if (!durable.has(key)) durable.set(key, text); };
  const offered: string[] = [];
  // Process A records the delivery durably, then dies before its hook returns, so A never acknowledges it.
  const a = setup(t, { onSettled: (_j, text, key) => { offered.push(`a:${key}`); record(key, text); return new Promise<void>(() => {}); } }, new DatabaseSync(path));
  const job = await a.jobs.start(owner, target, { command: "build" });
  a.conn.set(job.id, { alive: false, exit: 0, out: "done\n" });
  void a.jobs.sweep();
  for (let i = 0; i < 20 && !offered.length; i++) await flush();
  assert.deepEqual(offered, [`a:command-job:${job.id}`]);
  assert.equal(a.jobs.pendingDeliveries().length, 1, "claimed but not acknowledged");
  a.jobs.close(); // the crash: A's in-flight hook never returns
  a.db.close();

  const b = setup(t, { onSettled: (_j, text, key) => { offered.push(`b:${key}`); record(key, text); } }, new DatabaseSync(path));
  b.conn.set(job.id, { pid: 4242, alive: false, exit: 0, out: "done\n" });
  await b.jobs.sweep();
  assert.deepEqual(offered, [`a:command-job:${job.id}`, `b:command-job:${job.id}`], "offered again with the same key");
  assert.equal(durable.size, 1, "the idempotent consumer keeps one delivery");
  assert.match(durable.get(`command-job:${job.id}`)!, /exited with code 0[\s\S]*done/);
  assert.deepEqual(b.jobs.pendingDeliveries(), []);
  await b.jobs.sweep();
  assert.equal(offered.length, 2, "acknowledged rows are never offered again");
  b.db.close();
});

test("crash after a terminal status but before queueing: the next sweep queues and delivers it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-cj-crash2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "core.db");
  const a = setup(t, {}, new DatabaseSync(path));
  const job = await a.jobs.start(owner, target, { command: "build" });
  a.conn.set(job.id, { alive: false, exit: 1 });
  await a.jobs.read("t1", job.id); // records `exited`; queueing is scheduled for later
  a.jobs.close(); // dies before the scheduled queueing runs
  a.db.close();
  const b = setup(t, {}, new DatabaseSync(path));
  assert.equal(b.jobs.get(job.id)!.status, "exited");
  assert.equal(b.jobs.get(job.id)!.queuedAt, null);
  b.conn.set(job.id, { pid: 4242, alive: false, exit: 1 });
  await b.jobs.sweep();
  assert.deepEqual(b.settled.map((x) => [x.id, x.status]), [[job.id, "exited"]]);
  b.db.close();
});

test("a command_wait result from before a restart: acknowledged when its tool result was stored, delivered when it was not", async (t) => {
  for (const persisted of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "apollo-cj-hold-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "core.db");
    const a = setup(t, {}, new DatabaseSync(path));
    const job = await a.jobs.start(owner, target, { command: "build" });
    a.conn.set(job.id, { alive: false, exit: 0 });
    const r = await a.jobs.wait("t1", job.id, { timeoutMs: 1000, toolCallId: "wait-call-1" });
    assert.equal(r.done, true);
    await a.jobs.sweep();
    assert.deepEqual(a.settled, [], "held for the wait in this process");
    assert.deepEqual(a.jobs.pendingDeliveries().map((p) => p.heldBy), ["wait-call-1"]);
    a.jobs.close();
    a.db.close();
    const asked: string[] = [];
    const b = setup(t, { toolResultPersisted: (thread, call) => { asked.push(`${thread}/${call}`); return persisted; } }, new DatabaseSync(path));
    await b.jobs.sweep();
    assert.deepEqual(asked, ["t1/wait-call-1"]);
    assert.deepEqual(b.settled.map((x) => x.id), persisted ? [] : [job.id], persisted ? "already seen through the tool result" : "never seen: delivered");
    assert.deepEqual(b.jobs.pendingDeliveries(), []);
    b.db.close();
  }
});

test("ackToolDelivery and releaseToolDelivery settle a hold in this process", async (t) => {
  const { jobs, conn, settled } = setup(t);
  const one = await jobs.start(owner, target, { command: "a" });
  const two = await jobs.start(owner, target, { command: "b" });
  conn.set(one.id, { alive: false, exit: 0 });
  conn.set(two.id, { alive: false, exit: 0 });
  await jobs.wait("t1", one.id, { toolCallId: "w1", timeoutMs: 1000 });
  await jobs.wait("t1", two.id, { toolCallId: "w2", timeoutMs: 1000 });
  assert.equal(jobs.ackToolDelivery("w1"), 1);
  assert.equal(await jobs.releaseToolDelivery("w2"), 1, "the tool result was not stored");
  assert.deepEqual(settled.map((x) => x.id), [two.id]);
  assert.deepEqual(jobs.pendingDeliveries(), []);
});

test("artifact retrieval reads only through the job's own connection and never changes connection", async (t) => {
  const reads: string[] = [];
  const runner = { readFile: async (p: string) => (reads.push(p), { text: "aGk=", truncated: false }), home: async () => "/h" } as unknown as Runner;
  const { jobs } = setup(t, { runnerFor: () => runner });
  const job = await jobs.start(owner, target, { command: "make dist" });
  await assert.rejects(jobs.fetchArtifact("t1", job.id, "out.zip", { connectionId: "local" }), /ran on connection box, but this chat now uses local; Apollo does not switch connections/);
  for (const bad of ["../x", "/etc/passwd", "C:/x", "a/../../b"]) await assert.rejects(jobs.fetchArtifact("t1", job.id, bad, { connectionId: "box" }), /relative path inside the job's artifacts folder/);
  const got = await jobs.fetchArtifact("t1", job.id, "dist/out.zip", { connectionId: "box" });
  assert.equal(got.dataBase64, "aGk=");
  assert.deepEqual(reads, [`/state/apollo/command-jobs/${job.id}/artifacts/dist/out.zip`]);
  assert.equal((await jobs.fetchArtifact("t1", job.id, "stderr", { connectionId: "box" })).path, `/state/apollo/command-jobs/${job.id}/stderr`);
});

test("tool handler: start/read/wait/cancel results, errors as isError, and the harness only mentions offered tools", async (t) => {
  const { jobs, conn } = setup(t);
  const ctx: CommandToolContext = { threadId: "t1", turnId: "turn1", toolCallId: "c1", connectionId: "box", projectRoot: "/repo", target, signal: new AbortController().signal };
  assert.deepEqual(COMMAND_JOB_TOOLS.map((d) => [d.name, d.tier]), [["command_start", "exec"], ["command_read", "read"], ["command_wait", "read"], ["command_cancel", "exec"], ["command_artifact", "read"]]);
  const started = await runCommandJobTool(jobs, "command_start", { script: { interpreter: "python", source: "print('hi')", args: ["--x"] } }, ctx);
  assert.equal(started.isError, false);
  assert.match(started.output, /Command job \S+: running[\s\S]*script: python script --x[\s\S]*delivered to this chat when it ends/);
  const id = /Command job (\S+):/.exec(started.output)![1]!;
  conn.set(id, { out: "hi\n" });
  const read = await runCommandJobTool(jobs, "command_read", { jobId: id }, ctx);
  assert.match(read.output, /--- stdout from byte 0 ---\nhi\n[\s\S]*cursor: 3:0/);
  assert.match((await runCommandJobTool(jobs, "command_read", {}, ctx)).output, new RegExp(`${id} · running · python script`));
  conn.set(id, { alive: false, exit: 1 });
  const waited = await runCommandJobTool(jobs, "command_wait", { jobId: id, timeoutMs: 1000 }, ctx);
  assert.equal(waited.isError, true, "non-zero exit is an error result");
  assert.match(waited.output, /exited with code 1/);
  assert.equal((await runCommandJobTool(jobs, "command_start", { command: "a", script: { interpreter: "sh", source: "b" } }, ctx)).isError, true);
  assert.equal((await runCommandJobTool(jobs, "command_cancel", { jobId: "nope" }, ctx)).isError, true);
  assert.match(harnessContext(["command_start", "command_read", "command_wait", "command_cancel"]), /Background commands: command_start/);
  assert.doesNotMatch(harnessContext([]), /command_start/);
  assert.match(harnessContext(["command_artifact"]), /Showing is not saving or exporting: nothing reaches the owner's device or Downloads/);
  assert.match(harnessContext(["command_artifact"]), /not proof a client rendered it/);
  assert.doesNotMatch(harnessContext(["command_start"]), /Job artifacts:/);
  assert.match(harnessContext(["bash"]), /names the complete output files on the same connection/);
});

test("restart recovery note: records only, never a claim that a process was killed", async (t) => {
  const { jobs } = setup(t);
  const job = await jobs.start(owner, target, { command: "deploy" });
  const started = commandRecoveryNote(jobs, { threadId: "t1", toolCallId: "call1", name: "command_start", started: true })!;
  assert.match(started, new RegExp(`Command job ${job.id}: running[\\s\\S]*never relaunches it[\\s\\S]*command_read ${job.id}`));
  assert.equal(commandRecoveryNote(jobs, { threadId: "t1", toolCallId: "never-recorded", name: "command_start", started: true }), "No command job was recorded for this call, so nothing was launched.");
  assert.equal(commandRecoveryNote(jobs, { threadId: "t1", toolCallId: "call1", name: "command_start", started: false }), null, "not run: lifecycle's own text is exact");
  assert.match(commandRecoveryNote(jobs, { threadId: "t1", toolCallId: "x", name: "command_cancel", started: true, input: { jobId: job.id } })!, /may or may not have reached the connection/);
  assert.equal(commandRecoveryNote(jobs, { threadId: "t2", toolCallId: "x", name: "command_cancel", started: true, input: { jobId: job.id } }), null, "another thread's job is not described");
  const bash = commandRecoveryNote(null, { threadId: "t1", toolCallId: "b", name: "bash", started: true })!;
  assert.match(bash, /did not stop this command/);
  for (const note of [started, bash]) assert.doesNotMatch(note, /\b(killed|was stopped|terminated)\b/i);
  assert.equal(commandRecoveryNote(jobs, { threadId: "t1", toolCallId: "r", name: "command_wait", started: true }), null);
});

test("consume: terminal job consumed via command_read never enqueues or delivers a duplicate outbox notice", async (t) => {
  const { jobs, conn, settled } = setup(t);
  const job = await jobs.start(owner, target, { command: "npm test" });
  assert.equal(jobs.consume(job.id), false, "running jobs cannot be consumed early");
  conn.set(job.id, { alive: false, exit: 0, out: "all green\n" });
  const r = await jobs.read("t1", job.id);
  assert.equal(r.job.status, "exited");
  assert.equal(jobs.consume(job.id), true);
  await jobs.sweep();
  assert.deepEqual(jobs.pendingDeliveries(), []);
  assert.deepEqual(settled, [], "consumed terminal job does not wake the chat");

  // Also works when the outbox row was already enqueued before consume() ran.
  const job2 = await jobs.start(owner, target, { command: "npm run build" });
  conn.set(job2.id, { alive: false, exit: 0, out: "built\n" });
  await jobs.sweep();
  assert.equal(settled.length, 1);
  assert.equal(jobs.consume(job2.id), true);
  assert.deepEqual(jobs.pendingDeliveries(), []);
});

// ---------- real processes through the local runner ----------
const POSIX = process.platform !== "win32";

function realSetup(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), "apollo-cj-real-"));
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state; // job directories go to the temp folder, not the user's state
  const settled: string[] = [];
  const runner = createLocalRunner(state);
  const jobs = new CommandJobs({ db: new DatabaseSync(":memory:"), runnerFor: () => runner, onSettled: (j, text) => { settled.push(`${j.status}\n${text}`); }, pollMs: 0 });
  t.after(async () => {
    await jobs.stopThreads(["t1"]);
    jobs.close();
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    rmSync(state, { recursive: true, force: true });
  });
  return { jobs, settled, state, local: { ...owner, connectionId: "local", projectRoot: state } };
}

test("local POSIX: a long log finishes with its head, its tail and the full log on disk", { skip: !POSIX }, async (t) => {
  const { jobs, local } = realSetup(t);
  const job = await jobs.start(local, target, { command: `i=0; while [ $i -lt 4000 ]; do echo "line $i"; i=$((i+1)); done; echo "FAILED at the end" >&2; exit 3` });
  const r = await jobs.wait("t1", job.id, { timeoutMs: 30_000 });
  assert.equal(r.job.status, "exited");
  assert.equal(r.job.exitCode, 3);
  assert.match(r.result!, /^Command job \S+: exited with code 3/);
  assert.match(r.result!, /line 0\n/);
  assert.match(r.result!, /bytes of stdout omitted/);
  assert.match(r.result!, /line 3999\n/);
  assert.match(r.result!, /--- stderr ---\nFAILED at the end/);
  const full = await jobs.read("t1", job.id, { maxBytes: 1024 });
  assert.match(full.stdout, /^line 0\nline 1\n/);
  assert.equal(full.more, true, "the rest stays readable with the cursor");
});

test("local POSIX: cancel stops the process tree; the job reports cancelled, not exited", { skip: !POSIX }, async (t) => {
  const { jobs, local } = realSetup(t);
  const job = await jobs.start(local, target, { command: "sleep 30 & sleep 30; wait" });
  let seen = job;
  for (let i = 0; i < 50 && seen.pid === null; i++) {
    seen = (await jobs.read("t1", job.id)).job;
    if (seen.pid === null) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(seen.pid, "wrapper recorded its pid");
  const end = await jobs.cancel(job.id, "cancel", "t1");
  assert.equal(end.status, "cancelled");
  assert.throws(() => process.kill(seen.pid!, 0), "the recorded process is gone");
});

test("local POSIX: a job survives a manager restart and is delivered once by the new one", { skip: !POSIX }, async (t) => {
  const { state, local } = realSetup(t);
  const runner = createLocalRunner(state);
  const db = new DatabaseSync(join(state, "core.db"));
  const before = new CommandJobs({ db, runnerFor: () => runner, pollMs: 0 });
  const job = await before.start(local, target, { command: "sleep 1; echo finished" });
  before.close(); // Apollo restarts; the job keeps running on its own
  const settled: string[] = [];
  const after = new CommandJobs({ db, runnerFor: () => runner, onSettled: (j) => { settled.push(j.status); }, pollMs: 0 });
  t.after(() => after.close());
  for (let i = 0; i < 60 && after.get(job.id)!.status === "running"; i++) {
    await after.sweep();
    await new Promise((r) => setTimeout(r, 100));
  }
  await flush();
  await after.sweep();
  assert.equal(after.get(job.id)!.status, "exited");
  assert.deepEqual(settled, ["exited"]);
});
