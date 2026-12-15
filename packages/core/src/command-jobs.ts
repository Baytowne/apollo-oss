// Background command jobs: start, read with a cursor, wait, cancel, and one completion delivery per job.
//
// The process runs on the job's own connection under the protocol in @apollo/plugin-sdk command-jobs.ts. This module
// keeps the durable record (`command_jobs_v1`), reconciles it with what the connection reports, enforces deadlines,
// and queues each terminal outcome once in a durable outbox (`command_job_outbox_v1`), written in the same transaction
// that marks the outcome queued. A row is acknowledged only after `onSettled` resolves (the consumer's durable record) or
// a `command_wait` result is known to be persisted, so a crash at any point leaves it pending and it is retried with
// the same key. It never relaunches a job: after an Apollo restart, a job that is still running is watched again; one
// whose launch cannot be confirmed is fenced off by its cancel marker.
//
// Lifecycle contract for the owner of the tools (agent.ts):
// - A steer interrupts `command_wait` only; the job keeps running. (Add "command_wait" to STEER_STOPS, never "command_start".)
//   An agent message queued for the thread ends it too (MESSAGE_STOPS, abort reason `WAIT_ENDED_BY_MESSAGE`).
// - The owner's explicit Stop cancels the thread's jobs: call `stopThreads` from `abort` when not shutting down.
// - Shutdown/restart does not cancel jobs; `close()` only stops the watcher.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  checkImage,
  imageName,
  MAX_IMAGE_BYTES,
  COMMAND_JOB_TERMINAL,
  commandJobDriver,
  decodeCursor,
  encodeCursor,
  excerpt,
  allocate,
  type CommandDialect,
  type CommandJobCancelResult,
  type CommandJobDriver,
  type CommandJobObservation,
  type CommandJobRange,
  type CommandJobStatus,
  type CommandScript,
  type CommandShell,
  type Runner,
  type ToolDefinition,
  type ToolImage,
  type ToolResult,
} from "@apollo/plugin-sdk";
import type { CommandJobSummary_v1 } from "@apollo/protocol";
import { endedByAgentMessage } from "./queue.js";

export const COMMAND_JOB_TOOL_NAMES = ["command_start", "command_read", "command_wait", "command_cancel", "command_artifact"] as const;
/** At most this many images per `show`, and together at most MAX_IMAGE_BYTES (the core's per-call tool image cap). */
export const MAX_SHOW_IMAGES = 8;

/** Where a shown image came from: enough to find the original again and to check the stored copy byte for byte. */
export interface ArtifactProvenance {
  jobId: string;
  connectionId: string;
  /** Absolute path on that connection; the original stays there untouched. */
  path: string;
  name: string;
  mimeType: string;
  bytes: number;
  /** SHA-256 hex of the bytes; the core attachment blob that holds the preview is addressed by this same hash. */
  sha256: string;
}
/** Of these, the only one a steer interrupts. The job itself keeps running. */
export const COMMAND_JOB_STEER_STOPS: readonly string[] = ["command_wait"];

export const MAX_ACTIVE_PER_THREAD = 8;
export const MAX_ACTIVE = 32;
export const DEFAULT_JOB_TIMEOUT_MS = 6 * 60 * 60 * 1000;
export const MAX_JOB_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_MS = 120_000;
export const MAX_WAIT_MS = 600_000;
export const DEFAULT_READ_BYTES = 16 * 1024;
/** Under the core's 64 KiB tool-output bound, with room for headers. */
export const MAX_READ_BYTES = 48 * 1024;
/** Combined bytes of the head+tail excerpt in a final result. */
export const RESULT_EXCERPT_BYTES = 24 * 1024;
/** How long a launched job may go without its wrapper recording a pid before Apollo fences it off. */
export const START_GRACE_MS = 60_000;
/** A cancel that cannot reach the connection for this long settles as `unknown`. */
export const CANCEL_GIVE_UP_MS = 10 * 60_000;

const MAX_COMMAND_CHARS = 256 * 1024;
const MAX_SCRIPT_CHARS = 1024 * 1024;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INTERPRETERS: readonly CommandScript["interpreter"][] = ["sh", "bash", "node", "python", "powershell"];

export type CancelCause = "cancel" | "stop" | "timeout" | "launch";

export interface CommandJobRecord {
  id: string;
  /** Owner: the thread (and the turn/tool call) that started it. */
  threadId: string;
  turnId: string | null;
  toolCallId: string | null;
  /** The connection it runs on. Reads, cancels and artifact retrieval use this connection only. */
  connectionId: string;
  projectRoot: string | null;
  dialect: CommandDialect;
  nativePowerShell: boolean;
  shell: CommandShell;
  kind: "command" | "script";
  interpreter: CommandScript["interpreter"] | null;
  /** First line of the command, or `<interpreter> script`, bounded; for display only. */
  label: string;
  cwd: string | null;
  /** Names only: values are never stored. */
  envNames: string[];
  timeoutMs: number;
  status: CommandJobStatus;
  /** Job directory on the connection. */
  dir: string | null;
  launcherPid: number | null;
  pid: number | null;
  identityChecked: boolean | null;
  exitCode: number | null;
  /** Why it failed, was cancelled, or has an unknown outcome. */
  reason: string | null;
  cancelRequest: { by: CancelCause; at: string } | null;
  cancelResult: CommandJobCancelResult | null;
  bytes: { stdout: number; stderr: number };
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
  lastObservedAt: string | null;
  /** Last failure to reach the connection; the status is then unconfirmed. */
  lastError: string | null;
  /** The launch exec's error, when it reported one (the job was then fenced off, never relaunched). */
  launchError: string | null;
  /** When the outcome was queued in the outbox, and for whom first: the completion hook or a `command_wait` result. */
  queuedAt: string | null;
  queuedVia: "hook" | "tool" | null;
}

export interface CommandTarget { dialect: CommandDialect; shell: CommandShell; nativePowerShell: boolean }

export interface CommandJobOwner {
  threadId: string;
  turnId?: string | null;
  toolCallId?: string | null;
  connectionId: string;
  projectRoot: string | null;
}

export interface CommandJobInput {
  command?: string;
  script?: CommandScript;
  /** Absolute, or relative to the project root. */
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface CommandJobsDeps {
  db: DatabaseSync;
  /** Runner on that connection. Throws when the connection is gone; never substitute another connection. */
  runnerFor(connectionId: string, projectRoot: string | null): Runner;
  /** Default: the SDK driver for the dialect. Tests inject fakes. */
  driverFor?(target: CommandTarget): CommandJobDriver;
  /**
   * Completion delivery for each pending outbox row. Resolve (or return) only once the delivery is durably recorded,
   * and treat `key` (stable per job: `command-job:<id>`) as an idempotency key: after a crash, or when this throws or
   * rejects, the same row is offered again with the same key. The row is acknowledged only after this succeeds.
   */
  onSettled?(job: CommandJobRecord, text: string, key: string): void | Promise<void>;
  /**
   * The client-visible summary (`commandJobSummary`) of a job changed: it was created, started, asked to cancel or
   * ended, including when a sweep after a restart settles a survivor. Not called for observations that change nothing a
   * client shows. Must not throw (a throw is swallowed).
   */
  onChange?(job: CommandJobSummary_v1): void;
  /**
   * After a restart: was the result of tool call `toolCallId` in `threadId` durably recorded as completed? Used for
   * outcomes a previous process returned through `command_wait`: true acknowledges the row, false (or no answer)
   * delivers it through `onSettled`. Without this hook such outcomes are delivered again: a duplicate, never a loss.
   */
  toolResultPersisted?(threadId: string, toolCallId: string): boolean;
  /** Env names commands may not set (Apollo credentials). */
  reservedEnv?: readonly string[];
  /**
   * Where a job whose owner has no project root starts, and what a relative `cwd` resolves against: a Chat thread's
   * scratch folder. Null or absent: the runner's home, as before. Read once per launch; a throw fails the launch.
   */
  defaultRoot?(owner: CommandJobOwner): string | null;
  /** May `threadId` read/cancel `job`? Default: only the thread that started it. */
  canAccess?(threadId: string, job: CommandJobRecord): boolean;
  /**
   * How long one `onSettled` call may take before the row counts as a failed attempt (default 60 s). The call is not
   * abandoned: its row stays pending, and is offered again only after that call settles, with the same key.
   */
  hookTimeoutMs?: number;
  /** Watcher interval; 0 disables it (tests drive `sweep`). Default 2000. */
  pollMs?: number;
  now?(): number;
}

const terminal = (s: CommandJobStatus) => COMMAND_JOB_TERMINAL.includes(s);

/**
 * What clients may see of a job (`command_job/updated`, `command_jobs/list`): display fields only. No env names or
 * values, cwd, job directory, pids, log bytes or connection errors.
 */
export function commandJobSummary(j: CommandJobRecord): CommandJobSummary_v1 {
  return {
    id: j.id,
    threadId: j.threadId,
    label: j.label.slice(0, 200),
    kind: j.kind,
    // Not after `unverified` (nothing was signalled) or `survived` (still running after the kill): it is running.
    status: !terminal(j.status) && j.cancelRequest && j.cancelResult !== "unverified" && j.cancelResult !== "survived" ? "cancelling" : j.status,
    connectionId: j.connectionId,
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    endedAt: j.endedAt,
    updatedAt: j.updatedAt,
    timeoutMs: j.timeoutMs,
    exitCode: j.exitCode,
    cancelResult: j.cancelResult,
    reason: j.reason === null ? null : j.reason.slice(0, 300),
  };
}
/** The summary without its clock, to tell whether anything a client shows changed. */
const visible = (j: CommandJobRecord) => JSON.stringify({ ...commandJobSummary(j), updatedAt: null });
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** Cuts an incomplete trailing UTF-8 sequence so a cursor never splits a character. */
export function completeUtf8(buf: Buffer): Buffer {
  for (let back = 1; back <= Math.min(4, buf.length); back++) {
    const b = buf[buf.length - back]!;
    if ((b & 0xc0) === 0x80) continue;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

/** Resolves `cwd` like the file tools: absolute POSIX, drive, UNC and `~` pass through; others join the project root. */
export function resolveJobCwd(cwd: string | undefined, projectRoot: string | null): string | null {
  if (cwd === undefined) return projectRoot;
  if (/^(?:[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$))/.test(cwd) || projectRoot === null) return cwd;
  const rel = cwd.replace(/^(?:\.[\\/])+/, "");
  if (rel === "" || rel === ".") return projectRoot;
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return projectRoot.replace(/[\\/]+$/, "") + sep + rel;
}

export class CommandJobs {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight = new Map<string, Promise<CommandJobRecord>>();
  /** Outbox keys whose `onSettled` is in flight in this process. */
  private delivering = new Set<string>();
  /** Jobs whose outcome text is being prepared for the outbox. */
  private queueing = new Set<string>();
  /** The running drain pass, shared by concurrent callers; `drainAgain` asks it for one more pass for new rows. */
  private draining: Promise<void> | null = null;
  private drainAgain = false;
  /** Identifies this process's holds on outbox rows; a hold from another instance is from before a restart. */
  private readonly instance = randomUUID();
  /** Jobs whose `start` is still running in this process; the sweep leaves them alone. */
  private starting = new Set<string>();
  /**
   * Cancels in flight in this process, by job id. A second cancel of the same job (the sweep or a wait retrying one
   * whose answer is not recorded yet, or Stop racing command_cancel) joins it instead of signalling again: a second
   * signal round would find the process already gone and record `gone` over `terminated`, and an observation in
   * between would settle the job `unknown` although Apollo stopped it.
   */
  private cancelling = new Map<string, Promise<CommandJobRecord>>();
  /** Open waits per job: the hook holds back while a wait is about to return the outcome itself. */
  private waiters = new Map<string, number>();
  private backoff = new Map<string, { failures: number; nextAt: number }>();
  private sweeping = false;
  private closed = false;
  private readonly now: () => number;

  constructor(private deps: CommandJobsDeps) {
    this.now = deps.now ?? Date.now;
    deps.db.exec(
      "CREATE TABLE IF NOT EXISTS command_jobs_v1 (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, queued_at TEXT, json TEXT NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS command_jobs_v1_thread ON command_jobs_v1(thread_id);" +
        // One row per job outcome. held_by: the command_wait tool call that returned it; acked_at: delivery confirmed.
        "CREATE TABLE IF NOT EXISTS command_job_outbox_v1 (key TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, held_by TEXT, held_instance TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, acked_at TEXT);" +
        "CREATE INDEX IF NOT EXISTS command_job_outbox_v1_pending ON command_job_outbox_v1(acked_at);",
    );
    const poll = deps.pollMs ?? 2000;
    if (poll > 0) {
      this.timer = setInterval(() => void this.sweep().catch(() => {}), poll);
      this.timer.unref?.();
      // After a restart: watch surviving jobs again and hand over outcomes that were never delivered. No relaunch.
      setImmediate(() => void this.sweep().catch(() => {}));
    }
  }

  /** Stops the watcher and pending deliveries. Jobs keep running on their connections. */
  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------- records ----------
  get(id: string): CommandJobRecord | null {
    const row = this.deps.db.prepare("SELECT json FROM command_jobs_v1 WHERE id = ?").get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as CommandJobRecord) : null;
  }

  list(threadId: string, limit = 20): CommandJobRecord[] {
    return (this.deps.db.prepare("SELECT json FROM command_jobs_v1 WHERE thread_id = ?").all(threadId) as { json: string }[])
      .map((r) => JSON.parse(r.json) as CommandJobRecord)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(0, limit);
  }

  /** The job a tool call started (owner thread + its ToolCallItem.toolCallId), for restart recovery. */
  findByToolCall(threadId: string, toolCallId: string): CommandJobRecord | null {
    const row = this.deps.db.prepare("SELECT json FROM command_jobs_v1 WHERE thread_id = ? AND json_extract(json, '$.toolCallId') = ?").get(threadId, toolCallId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as CommandJobRecord) : null;
  }

  private active(): CommandJobRecord[] {
    const placeholders = COMMAND_JOB_TERMINAL.map(() => "?").join(",");
    return (this.deps.db.prepare(`SELECT json FROM command_jobs_v1 WHERE status NOT IN (${placeholders})`).all(...COMMAND_JOB_TERMINAL) as { json: string }[]).map((r) => JSON.parse(r.json) as CommandJobRecord);
  }

  /** Client view of unfinished jobs: one thread's, or all of them; oldest first. */
  activeSummaries(threadId?: string): CommandJobSummary_v1[] {
    return this.active()
      .filter((j) => threadId === undefined || j.threadId === threadId)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
      .map(commandJobSummary);
  }

  private changed(job: CommandJobRecord): void {
    try {
      this.deps.onChange?.(commandJobSummary(job));
    } catch {
      // A display hook never affects the job.
    }
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * The only write path. `fn` sees the latest stored record (synchronously, so concurrent observers cannot lose each
   * other's changes) and returns a patch or null. A terminal record is final: the first outcome wins.
   */
  private update(id: string, fn: (cur: CommandJobRecord) => Partial<CommandJobRecord> | null): CommandJobRecord {
    const cur = this.get(id);
    if (!cur) throw new Error(`no command job ${id}`);
    if (terminal(cur.status)) return cur;
    const patch = fn(cur);
    if (!patch) return cur;
    const next: CommandJobRecord = { ...cur, ...patch, updatedAt: this.iso() };
    if (terminal(next.status) && !next.endedAt) next.endedAt = next.updatedAt;
    this.deps.db.prepare("UPDATE command_jobs_v1 SET status = ?, json = ? WHERE id = ?").run(next.status, JSON.stringify(next), id);
    if (terminal(next.status)) setImmediate(() => void this.queue(id).catch(() => {}));
    if (visible(cur) !== visible(next)) this.changed(next);
    return next;
  }

  private driver(j: Pick<CommandJobRecord, "dialect" | "shell" | "nativePowerShell">): CommandJobDriver {
    const target = { dialect: j.dialect, shell: j.shell, nativePowerShell: j.nativePowerShell };
    return this.deps.driverFor?.(target) ?? commandJobDriver(target.dialect, { nativePowerShell: target.nativePowerShell });
  }

  private runner(j: CommandJobRecord): Runner {
    return this.deps.runnerFor(j.connectionId, j.projectRoot);
  }

  // ---------- start ----------
  private validate(input: CommandJobInput): void {
    const bad = (m: string): never => { throw new Error(m); };
    if ((input.command === undefined) === (input.script === undefined)) bad("give exactly one of command or script");
    if (input.command !== undefined && (typeof input.command !== "string" || !input.command.trim() || input.command.length > MAX_COMMAND_CHARS)) bad(`command must be 1–${MAX_COMMAND_CHARS} characters`);
    if (input.script !== undefined) {
      const s = input.script;
      if (typeof s !== "object" || s === null || !INTERPRETERS.includes(s.interpreter)) bad(`script.interpreter must be one of ${INTERPRETERS.join(", ")}`);
      if (typeof s.source !== "string" || !s.source.trim() || s.source.length > MAX_SCRIPT_CHARS) bad(`script.source must be 1–${MAX_SCRIPT_CHARS} characters`);
      if (s.args !== undefined && (!Array.isArray(s.args) || s.args.length > 64 || s.args.some((a) => typeof a !== "string" || a.length > 4096 || a.includes("\0")))) bad("script.args must be at most 64 strings of up to 4096 characters");
    }
    if (input.cwd !== undefined && (typeof input.cwd !== "string" || !input.cwd || input.cwd.includes("\0"))) bad("cwd must be a path");
    if (input.env !== undefined) {
      if (typeof input.env !== "object" || input.env === null || Array.isArray(input.env)) bad("env must be an object of strings");
      const entries = Object.entries(input.env);
      if (entries.length > 64) bad("env may set at most 64 variables");
      const reserved = new Set((this.deps.reservedEnv ?? []).map((k) => k.toUpperCase()));
      for (const [k, v] of entries) {
        if (!ENV_RE.test(k)) bad(`invalid environment variable name: ${k}`);
        if (reserved.has(k.toUpperCase())) bad(`${k} is an Apollo credential; commands cannot set it`);
        if (typeof v !== "string" || v.length > 32 * 1024 || v.includes("\0")) bad(`env ${k} must be a string up to 32768 characters`);
      }
    }
    if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_JOB_TIMEOUT_MS)) bad(`timeoutMs must be 1–${MAX_JOB_TIMEOUT_MS}`);
  }

  async start(owner: CommandJobOwner, target: CommandTarget, input: CommandJobInput): Promise<CommandJobRecord> {
    this.validate(input);
    const active = this.active();
    if (active.filter((j) => j.threadId === owner.threadId).length >= MAX_ACTIVE_PER_THREAD) throw new Error(`this chat already has ${MAX_ACTIVE_PER_THREAD} running command jobs; wait for or cancel one first`);
    if (active.length >= MAX_ACTIVE) throw new Error(`Apollo already has ${MAX_ACTIVE} running command jobs`);
    const at = this.iso();
    const script = input.script;
    const firstLine = (input.command ?? "").split("\n").find((l) => l.trim()) ?? "";
    const job: CommandJobRecord = {
      id: randomUUID(), threadId: owner.threadId, turnId: owner.turnId ?? null, toolCallId: owner.toolCallId ?? null,
      connectionId: owner.connectionId, projectRoot: owner.projectRoot, dialect: target.dialect, nativePowerShell: target.nativePowerShell, shell: target.shell,
      kind: script ? "script" : "command", interpreter: script?.interpreter ?? null,
      label: (script ? `${script.interpreter} script${script.args?.length ? ` ${script.args.join(" ")}` : ""}` : firstLine).slice(0, 200),
      cwd: null, envNames: Object.keys(input.env ?? {}), timeoutMs: input.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
      status: "starting", dir: null, launcherPid: null, pid: null, identityChecked: null, exitCode: null, reason: null,
      cancelRequest: null, cancelResult: null, bytes: { stdout: 0, stderr: 0 },
      createdAt: at, startedAt: null, endedAt: null, updatedAt: at, lastObservedAt: null, lastError: null, launchError: null, queuedAt: null, queuedVia: null,
    };
    // Intent first, so a crash from here on leaves a record to reconcile rather than an untracked process.
    this.deps.db.prepare("INSERT INTO command_jobs_v1 (id, thread_id, status, queued_at, json) VALUES (?, ?, ?, NULL, ?)").run(job.id, job.threadId, job.status, JSON.stringify(job));
    this.changed(job);
    this.starting.add(job.id);
    try {
      return await this.launch(job, owner, target, input);
    } finally {
      this.starting.delete(job.id);
    }
  }

  private async launch(job: CommandJobRecord, owner: CommandJobOwner, target: CommandTarget, input: CommandJobInput): Promise<CommandJobRecord> {
    const script = input.script;
    let runner: Runner;
    let cwd: string;
    let dir: string;
    try {
      runner = this.runner(job);
      cwd = resolveJobCwd(input.cwd, owner.projectRoot ?? this.deps.defaultRoot?.(owner) ?? null) ?? (await runner.home());
      dir = await this.driver(job).prepare(runner, job.id);
    } catch (e) {
      // Nothing was launched.
      return this.update(job.id, () => ({ status: "failed", reason: `could not prepare the job: ${message(e)}` }));
    }
    const prepared = this.update(job.id, () => ({ dir, cwd }));
    // Settled meanwhile (never launch under a final record), or cancelled while preparing.
    if (terminal(prepared.status)) return prepared;
    if (prepared.cancelRequest) return this.cancel(job.id, prepared.cancelRequest.by);
    try {
      const { launcherPid } = await this.driver(job).launch(runner, dir, { command: input.command, script, cwd, env: input.env, shell: target.shell });
      this.update(job.id, (cur) => ({ status: "running", launcherPid, startedAt: cur.startedAt ?? this.iso() }));
    } catch (e) {
      // The wrapper may or may not have started. Fence it: the cancel marker stops a late start, and a started one is
      // stopped by identity. The outcome then comes from what the connection reports, never from a relaunch.
      this.update(job.id, () => ({ launchError: message(e), startedAt: this.iso() }));
      return this.cancel(job.id, "launch");
    }
    const after = this.get(job.id)!;
    return after.cancelRequest ? this.cancel(job.id, after.cancelRequest.by) : after;
  }

  // ---------- observe ----------
  /** Applies one observation to the stored record. */
  private derive(cur: CommandJobRecord, obs: CommandJobObservation): Partial<CommandJobRecord> {
    const base: Partial<CommandJobRecord> = {
      bytes: obs.bytes,
      pid: obs.pid ?? cur.pid,
      identityChecked: obs.pid !== null ? obs.identityChecked : cur.identityChecked,
      lastObservedAt: this.iso(),
      lastError: null,
    };
    const stopped: CommandJobStatus = cur.cancelRequest?.by === "timeout" ? "timed_out" : cur.cancelRequest?.by === "launch" ? "failed" : "cancelled";
    const stoppedReason = cur.cancelRequest?.by === "timeout" ? `stopped after its ${cur.timeoutMs} ms timeout`
      : cur.cancelRequest?.by === "launch" ? (cur.launchError ? `the launch reported an error (${cur.launchError}); Apollo fenced the job off and did not relaunch it` : "its launch could not be confirmed; Apollo fenced the job off and did not relaunch it")
      : cur.cancelRequest?.by === "stop" ? "stopped by the owner's Stop" : "cancelled";
    if (obs.missing) return { ...base, status: "unknown", reason: "the job directory is missing on the connection; its outcome cannot be confirmed" };
    if (obs.exitCode !== null)
      return {
        ...base,
        status: "exited",
        exitCode: obs.exitCode,
        reason: !cur.cancelRequest ? null : cur.cancelResult === "unverified" ? "the cancel was refused because the process identity could not be verified; it ran until it exited" : "it finished before the cancel took effect",
      };
    if (obs.alive) return { ...base, status: "running" };
    if (obs.pid === null) {
      if (cur.cancelRequest && cur.cancelResult === "no_pid") return { ...base, status: stopped, reason: `${stoppedReason}; it had not started, and the cancel marker keeps it from running` };
      return base; // still starting; the sweep fences it off after START_GRACE_MS
    }
    // The process is gone while this process's cancel has not answered yet: its answer decides how the job ended.
    if (cur.cancelRequest && cur.cancelResult === null && this.cancelling.has(cur.id)) return base;
    // Attributed to the cancel only when Apollo's signal (or its marker) is what ended it.
    if (cur.cancelResult === "terminated" || cur.cancelResult === "killed" || cur.cancelResult === "survived" || cur.cancelResult === "no_pid") return { ...base, status: stopped, reason: stoppedReason };
    return {
      ...base,
      status: "unknown",
      reason: obs.pidReused
        ? "its process id now belongs to a different process; the job ended without recording an exit status"
        : "the process ended without recording an exit status (killed outside Apollo, a machine restart, or out of memory)",
    };
  }

  /** One reconciling observation (shared by concurrent callers), plus optional log ranges. */
  private async observe(id: string, ranges?: readonly CommandJobRange[]): Promise<{ job: CommandJobRecord; chunks: Buffer[] }> {
    if (!ranges?.length) {
      const pending = this.inflight.get(id);
      if (pending) return { job: await pending, chunks: [] };
    }
    const run = (async () => {
      const job = this.get(id);
      if (!job) throw new Error(`no command job ${id}`);
      if (!job.dir) return { job, chunks: [] as Buffer[] };
      try {
        const snap = await this.driver(job).snapshot(this.runner(job), job.dir, ranges);
        this.backoff.delete(id);
        return { job: this.update(id, (cur) => this.derive(cur, snap.observation)), chunks: snap.chunks };
      } catch (e) {
        const b = this.backoff.get(id) ?? { failures: 0, nextAt: 0 };
        b.failures++;
        b.nextAt = this.now() + Math.min(60_000, 1000 * 2 ** Math.min(b.failures, 6));
        this.backoff.set(id, b);
        return { job: this.update(id, () => ({ lastError: `could not reach the connection: ${message(e)}` })), chunks: [] as Buffer[] };
      }
    })();
    if (ranges?.length) return run;
    const shared = run.then((r) => r.job);
    this.inflight.set(id, shared);
    try {
      return await run;
    } finally {
      this.inflight.delete(id);
    }
  }

  // ---------- read / wait / cancel ----------
  private access(threadId: string, id: string): CommandJobRecord {
    const job = this.get(id);
    if (!job || !(this.deps.canAccess?.(threadId, job) ?? job.threadId === threadId)) throw new Error(`no command job ${id} in this chat`);
    return job;
  }

  async read(threadId: string, id: string, opts: { cursor?: string; tail?: boolean; maxBytes?: number } = {}): Promise<{ job: CommandJobRecord; stdout: string; stderr: string; cursor: string; more: boolean; from: { stdout: number; stderr: number } }> {
    const known = this.access(threadId, id);
    const max = Math.min(Math.max(1, opts.maxBytes ?? DEFAULT_READ_BYTES), MAX_READ_BYTES);
    let from = decodeCursor(opts.cursor);
    if (opts.tail) {
      const { job } = await this.observe(id);
      const [ob, eb] = allocate(job.bytes.stdout, job.bytes.stderr, max);
      from = { stdout: Math.max(0, job.bytes.stdout - ob), stderr: Math.max(0, job.bytes.stderr - eb) };
    }
    if (!known.dir) return { job: known, stdout: "", stderr: "", cursor: encodeCursor(from), more: false, from };
    const { job, chunks } = await this.observe(id, [{ stream: "stdout", offset: from.stdout, length: max }, { stream: "stderr", offset: from.stderr, length: max }]);
    const [rawOut = Buffer.alloc(0), rawErr = Buffer.alloc(0)] = chunks;
    const [ob, eb] = allocate(rawOut.length, rawErr.length, max);
    // A tail read may start inside a character: skip its continuation bytes.
    const skip = (b: Buffer) => { let s = 0; while (opts.tail && s < b.length && s < 3 && (b[s]! & 0xc0) === 0x80) s++; return s; };
    const so = skip(rawOut), se = skip(rawErr);
    const out = completeUtf8(rawOut.subarray(so, Math.max(so, ob)));
    const err = completeUtf8(rawErr.subarray(se, Math.max(se, eb)));
    const next = { stdout: from.stdout + so + out.length, stderr: from.stderr + se + err.length };
    return {
      job,
      stdout: out.toString("utf8"),
      stderr: err.toString("utf8"),
      cursor: encodeCursor(next),
      more: next.stdout < job.bytes.stdout || next.stderr < job.bytes.stderr,
      from,
    };
  }

  /** Waits for a terminal status. A steer (signal) or the timeout ends the wait, never the job. */
  /**
   * `toolCallId`: the command_wait call that will return the outcome. Its outbox row is held for that call, so the hook
   * does not deliver it a second time; the agent acknowledges it with `ackToolDelivery` once the tool result is stored,
   * or `releaseToolDelivery` when it is not. `alsoDelivered`: the hook had already taken the outcome.
   */
  async wait(threadId: string, id: string, opts: { timeoutMs?: number; signal?: AbortSignal; toolCallId?: string | null } = {}): Promise<{ job: CommandJobRecord; done: boolean; interrupted: boolean; result: string | null; alsoDelivered?: boolean }> {
    this.access(threadId, id);
    const deadline = this.now() + Math.min(Math.max(1, opts.timeoutMs ?? DEFAULT_WAIT_MS), MAX_WAIT_MS);
    this.waiters.set(id, (this.waiters.get(id) ?? 0) + 1);
    try {
      return await this.waitLoop(id, deadline, opts.signal, opts.toolCallId ?? `wait:${randomUUID()}`);
    } finally {
      const n = (this.waiters.get(id) ?? 1) - 1;
      if (n > 0) this.waiters.set(id, n);
      else {
        this.waiters.delete(id);
        // The last wait left without taking an ended job's outcome (an aborted wait): the hook delivers it now rather
        // than at the next sweep. `queue` does nothing for a running or already queued job.
        if (!this.closed) void this.queue(id).catch(() => {});
      }
    }
  }

  private async waitLoop(id: string, deadline: number, signal: AbortSignal | undefined, holder: string): Promise<{ job: CommandJobRecord; done: boolean; interrupted: boolean; result: string | null; alsoDelivered?: boolean }> {
    let delay = 250;
    for (;;) {
      let job = (await this.observe(id)).job;
      if (!terminal(job.status)) job = await this.enforce(job);
      // Checked before taking the outcome: an aborted wait (Stop, a steer) has no tool result that will be stored, so it
      // must never hold the row. Its caller may already have released whatever it held; a hold taken after that would
      // keep the outcome from the hook for the life of this process. The job's outcome goes through the hook instead.
      if (signal?.aborted) return { job, done: false, interrupted: true, result: null };
      if (terminal(job.status)) {
        if (!job.queuedAt) this.enqueue(id, await this.resultText(job), holder);
        const held = this.hold(id, holder);
        return { job: this.get(id)!, done: true, interrupted: false, result: held.text, ...(held.ok ? {} : { alsoDelivered: true }) };
      }
      const left = deadline - this.now();
      if (left <= 0) return { job, done: false, interrupted: false, result: null };
      await sleep(Math.min(delay, left), signal);
      delay = Math.min(Math.round(delay * 1.6), 2000);
    }
  }

  /** Explicit cancel (also Stop, timeout and launch fencing). Never kills anything whose identity does not match. */
  async cancel(id: string, by: CancelCause = "cancel", threadId?: string): Promise<CommandJobRecord> {
    if (threadId !== undefined) this.access(threadId, id);
    const pending = this.cancelling.get(id);
    if (pending) return pending;
    const run = this.cancelOnce(id, by).finally(() => this.cancelling.delete(id));
    this.cancelling.set(id, run);
    return run;
  }

  private async cancelOnce(id: string, by: CancelCause): Promise<CommandJobRecord> {
    let job = this.update(id, (cur) => (cur.cancelRequest ? null : { cancelRequest: { by, at: this.iso() } }));
    if (terminal(job.status) || !job.dir) return job; // a start still preparing sees the request before it launches
    try {
      const result = await this.driver(job).cancel(this.runner(job), job.dir, job.cancelRequest!.by);
      // `unverified`: no start identity, so nothing was signalled. The job stays watched and its outcome unconfirmed;
      // it is never relabelled cancelled, and the cancel is not retried.
      job = this.update(id, () => ({ cancelResult: result, lastError: result === "survived" ? "the process is still running after SIGKILL/taskkill" : null }));
      if (result === "missing") return this.update(id, () => ({ status: "unknown", reason: "the job directory is missing on the connection; Apollo could not confirm the process stopped" }));
    } catch (e) {
      // Retried by the sweep; settles as unknown after CANCEL_GIVE_UP_MS.
      return this.update(id, () => ({ lastError: `cancel could not reach the connection: ${message(e)}` }));
    }
    return (await this.observe(id)).job;
  }

  /** The owner's explicit Stop for these threads: cancels their unfinished jobs. Not for shutdown or restart. */
  async stopThreads(threadIds: readonly string[]): Promise<CommandJobRecord[]> {
    const ids = new Set(threadIds);
    return Promise.all(this.active().filter((j) => ids.has(j.threadId)).map((j) => this.cancel(j.id, "stop")));
  }

  /** Deadline and launch-fence rules, applied by waits and the sweep. */
  private async enforce(job: CommandJobRecord): Promise<CommandJobRecord> {
    const now = this.now();
    if (this.starting.has(job.id)) return job;
    const started = Date.parse(job.startedAt ?? job.createdAt);
    // No directory means nothing was ever launched (launch needs it): Apollo stopped while preparing.
    if (!job.dir) {
      if (!job.cancelRequest && now - started <= START_GRACE_MS) return job;
      const cancelled = job.cancelRequest !== null && job.cancelRequest.by !== "launch";
      return this.update(job.id, () => ({ status: cancelled ? (job.cancelRequest!.by === "timeout" ? "timed_out" : "cancelled") : "failed", reason: `${cancelled ? "cancelled" : "Apollo stopped"} before the job was launched; nothing ran, and it is not relaunched` }));
    }
    if (job.cancelRequest) {
      // A cancel that never got its answer (unreachable connection, or a restart mid-cancel) is retried; it is
      // idempotent. Past the give-up age without reaching the connection, the outcome is unknown.
      if (job.cancelResult === null) {
        // In flight here: wait for its answer rather than give up on it or signal a second time.
        const pending = this.cancelling.get(job.id);
        if (pending) return pending;
        if (job.lastError && now - Date.parse(job.cancelRequest.at) > CANCEL_GIVE_UP_MS)
          return this.update(job.id, () => ({ status: "unknown", reason: `cancel could not reach the connection for ${Math.round(CANCEL_GIVE_UP_MS / 60_000)} minutes; the process may still be running (${job.lastError})` }));
        // Re-read: `job` may predate a cancel that has answered since (the sweep reads its list once).
        const cur = this.get(job.id)!;
        return cur.cancelResult === null ? this.cancel(job.id, job.cancelRequest.by) : cur;
      }
      return job;
    }
    if (job.pid === null && now - started > START_GRACE_MS) return this.cancel(job.id, "launch");
    if (job.status === "running" && now - started > job.timeoutMs) return this.cancel(job.id, "timeout");
    return job;
  }

  /** One pass over unfinished jobs and undelivered outcomes. Safe to call concurrently with tools. */
  async sweep(): Promise<void> {
    if (this.sweeping || this.closed) return;
    this.sweeping = true;
    try {
      for (const job of this.active()) {
        const b = this.backoff.get(job.id);
        if (b && b.nextAt > this.now()) continue;
        try {
          const seen = job.cancelRequest && job.cancelResult === null ? job : (await this.observe(job.id)).job;
          if (!terminal(seen.status)) await this.enforce(seen);
        } catch {
          // Recorded on the job; the next sweep tries again.
        }
      }
      const placeholders = COMMAND_JOB_TERMINAL.map(() => "?").join(",");
      const unqueued = this.deps.db.prepare(`SELECT id FROM command_jobs_v1 WHERE queued_at IS NULL AND status IN (${placeholders})`).all(...COMMAND_JOB_TERMINAL) as { id: string }[];
      // Queue first without draining, then one drain: each pending row gets one attempt per sweep.
      for (const { id } of unqueued) await this.queue(id, false);
      await this.drain();
    } finally {
      this.sweeping = false;
    }
  }

  // ---------- completion (durable outbox) ----------
  /**
   * Queues the outcome: marks the job queued and inserts its outbox row in one transaction, so a crash leaves either
   * neither (the sweep queues it again) or both (the row is delivered). True only for the call that queued it.
   */
  private enqueue(id: string, text: string, holder: string | null): boolean {
    const db = this.deps.db;
    const at = this.iso();
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = db.prepare("UPDATE command_jobs_v1 SET queued_at = ? WHERE id = ? AND queued_at IS NULL").run(at, id);
      if (Number(r.changes) !== 1) {
        db.exec("COMMIT");
        return false;
      }
      const job = this.get(id)!;
      db.prepare("UPDATE command_jobs_v1 SET json = ? WHERE id = ?").run(JSON.stringify({ ...job, queuedAt: at, queuedVia: holder ? "tool" : "hook" }), id);
      db.prepare("INSERT INTO command_job_outbox_v1 (key, job_id, thread_id, text, created_at, held_by, held_instance) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(outboxKey(id), id, job.threadId, text, at, holder, holder ? this.instance : null);
      db.exec("COMMIT");
      return true;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Holds the job's unacknowledged row for `holder` unless the hook is already delivering it. Returns its text. */
  private hold(id: string, holder: string): { ok: boolean; text: string } {
    const key = outboxKey(id);
    const row = this.deps.db.prepare("SELECT text, held_by, held_instance, acked_at FROM command_job_outbox_v1 WHERE key = ?").get(key) as { text: string; held_by: string | null; held_instance: string | null; acked_at: string | null } | undefined;
    if (!row) throw new Error(`internal: job ${id} is marked queued but has no outbox row`);
    // Held by a wait in this process (this one or a concurrent one): neither goes through the hook.
    if (row.held_instance === this.instance) return { ok: true, text: row.text };
    if (row.acked_at || this.delivering.has(key)) return { ok: false, text: row.text };
    const r = this.deps.db.prepare("UPDATE command_job_outbox_v1 SET held_by = ?, held_instance = ? WHERE key = ? AND acked_at IS NULL").run(holder, this.instance, key);
    return { ok: Number(r.changes) === 1, text: row.text };
  }

  /** Prepares the outcome text and queues it, unless a wait in this process is about to queue it for its tool call. */
  private async queue(id: string, drain = true): Promise<void> {
    if (this.closed || this.waiters.has(id) || this.queueing.has(id)) return;
    const job = this.get(id);
    if (!job || !terminal(job.status) || job.queuedAt) return;
    this.queueing.add(id);
    try {
      const text = await this.resultText(job);
      if (this.closed || this.waiters.has(id)) return;
      if (this.enqueue(id, text, null) && drain) await this.drain();
    } finally {
      this.queueing.delete(id);
    }
  }

  /**
   * Offers every unacknowledged row that no live wait in this process holds to `onSettled`, and acknowledges it only
   * when that succeeds. A row held by a previous process (a command_wait before a restart) is acknowledged when its
   * tool result was persisted, otherwise delivered.
   */
  private drain(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.draining) {
      // Joins the running pass; rows queued meanwhile get one more pass, rows it already tried do not.
      this.drainAgain = true;
      return this.draining;
    }
    const tried = new Set<string>();
    this.draining = (async () => {
      do {
        this.drainAgain = false;
        await this.drainPass(tried);
      } while (this.drainAgain && !this.closed);
    })().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  /** One attempt for each pending row not yet tried in this drain. */
  private async drainPass(tried: Set<string>): Promise<void> {
    if (this.closed) return;
    const rows = this.deps.db
      .prepare("SELECT key, job_id, thread_id, text, held_by, held_instance FROM command_job_outbox_v1 WHERE acked_at IS NULL AND (held_instance IS NULL OR held_instance != ?) ORDER BY created_at")
      .all(this.instance) as { key: string; job_id: string; thread_id: string; text: string; held_by: string | null; held_instance: string | null }[];
    for (const row of rows) {
      if (this.closed) return;
      if (tried.has(row.key)) continue;
      tried.add(row.key);
      if (row.held_by && row.held_instance && this.deps.toolResultPersisted?.(row.thread_id, row.held_by) === true) {
        this.ack(row.key);
        continue;
      }
      // A call still in flight (possibly past its timeout) is never doubled: the row waits for it to settle.
      if (!this.deps.onSettled || this.delivering.has(row.key)) continue;
      const job = this.get(row.job_id);
      if (!job) continue;
      this.delivering.add(row.key);
      const call = (async () => this.deps.onSettled!(job, row.text, row.key))();
      const settled = call.then(
        () => ({ ok: true as const }),
        (e: unknown) => ({ ok: false as const, error: message(e) }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutMs = this.deps.hookTimeoutMs ?? 60_000;
      const timedOut = new Promise<{ ok: false; error: string }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: `onSettled did not settle within ${timeoutMs} ms` }), timeoutMs);
        timer.unref?.();
      });
      const first = await Promise.race([settled, timedOut]);
      clearTimeout(timer);
      if (first.ok) {
        if (!this.closed) this.ack(row.key);
        this.delivering.delete(row.key);
      } else {
        if (!this.closed) this.deps.db.prepare("UPDATE command_job_outbox_v1 SET attempts = attempts + 1, last_error = ? WHERE key = ?").run(first.error, row.key);
        // Released only when the call itself ends; a late success still acknowledges the row.
        void settled.then((late) => {
          this.delivering.delete(row.key);
          if (late.ok && !this.closed) this.ack(row.key);
        });
      }
    }
  }

  private ack(key: string): void {
    this.deps.db.prepare("UPDATE command_job_outbox_v1 SET acked_at = ?, attempts = attempts + 1, last_error = NULL WHERE key = ? AND acked_at IS NULL").run(this.iso(), key);
  }

  /** Outcomes not yet confirmed delivered (for consumers that pull instead of using `onSettled`, and for tests). */
  pendingDeliveries(): { key: string; jobId: string; threadId: string; text: string; heldBy: string | null; attempts: number; lastError: string | null }[] {
    return (this.deps.db.prepare("SELECT key, job_id, thread_id, text, held_by, attempts, last_error FROM command_job_outbox_v1 WHERE acked_at IS NULL ORDER BY created_at").all() as { key: string; job_id: string; thread_id: string; text: string; held_by: string | null; attempts: number; last_error: string | null }[])
      .map((r) => ({ key: r.key, jobId: r.job_id, threadId: r.thread_id, text: r.text, heldBy: r.held_by, attempts: Number(r.attempts), lastError: r.last_error }));
  }

  /** Confirms a pulled delivery. True only when this call acknowledged it. */
  ackDelivery(key: string): boolean {
    const r = this.deps.db.prepare("UPDATE command_job_outbox_v1 SET acked_at = ? WHERE key = ? AND acked_at IS NULL").run(this.iso(), key);
    return Number(r.changes) === 1;
  }

  /**
   * Marks a terminal job's outcome as already consumed by the agent (e.g. via `command_read` or `command_cancel`) so
   * neither a future sweep nor a core restart queues or delivers a redundant completion notice.
   */
  consume(id: string): boolean {
    const db = this.deps.db;
    const job = this.get(id);
    if (!job || !terminal(job.status)) return false;
    const at = this.iso();
    const key = outboxKey(id);
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.get(id);
      if (!current || !terminal(current.status)) {
        db.exec("COMMIT");
        return false;
      }
      if (!current.queuedAt) {
        db.prepare("UPDATE command_jobs_v1 SET queued_at = ?, json = ? WHERE id = ? AND queued_at IS NULL")
          .run(at, JSON.stringify({ ...current, queuedAt: at, queuedVia: "tool" }), id);
      }
      db.prepare("UPDATE command_job_outbox_v1 SET acked_at = ? WHERE key = ? AND acked_at IS NULL").run(at, key);
      db.exec("COMMIT");
      return true;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** The command_wait result of `toolCallId` is stored: its held outcome needs no completion notice. */
  ackToolDelivery(toolCallId: string): number {
    return Number(this.deps.db.prepare("UPDATE command_job_outbox_v1 SET acked_at = ? WHERE held_by = ? AND acked_at IS NULL").run(this.iso(), toolCallId).changes);
  }

  /** The command_wait result of `toolCallId` was not stored (aborted, failed to persist): deliver its outcome instead. */
  async releaseToolDelivery(toolCallId: string): Promise<number> {
    const n = Number(this.deps.db.prepare("UPDATE command_job_outbox_v1 SET held_by = NULL, held_instance = NULL WHERE held_by = ? AND acked_at IS NULL").run(toolCallId).changes);
    if (n) await this.drain();
    return n;
  }

  /** Final result text: outcome plus a head+tail excerpt of each stream and where the full logs are. */
  async resultText(job: CommandJobRecord): Promise<string> {
    const head = describeJob(job);
    if (!job.dir || job.bytes.stdout + job.bytes.stderr === 0) return head;
    const [ob, eb] = allocate(job.bytes.stdout, job.bytes.stderr, RESULT_EXCERPT_BYTES);
    const ranges: CommandJobRange[] = [];
    const plan = (stream: "stdout" | "stderr", total: number, budget: number) => {
      if (total <= budget) ranges.push({ stream, offset: 0, length: total }, { stream, offset: 0, length: 0 });
      else {
        const h = Math.floor(budget / 4);
        ranges.push({ stream, offset: 0, length: h + 4 }, { stream, offset: total - (budget - h), length: budget - h });
      }
    };
    plan("stdout", job.bytes.stdout, ob);
    plan("stderr", job.bytes.stderr, eb);
    let chunks: Buffer[];
    try {
      chunks = (await this.driver(job).snapshot(this.runner(job), job.dir, ranges)).chunks;
    } catch (e) {
      return `${head}\n(output could not be read: ${message(e)})`;
    }
    const z = Buffer.alloc(0);
    const o = excerpt(chunks[0] ?? z, chunks[1]?.length ? chunks[1] : (chunks[0] ?? z), job.bytes.stdout, ob, "stdout");
    const e = excerpt(chunks[2] ?? z, chunks[3]?.length ? chunks[3] : (chunks[2] ?? z), job.bytes.stderr, eb, "stderr");
    const parts = [head];
    if (job.bytes.stdout) parts.push(`--- stdout ---\n${o.text}`);
    if (job.bytes.stderr) parts.push(`--- stderr ---\n${e.text}`);
    return parts.join("\n");
  }

  // ---------- artifacts ----------
  /**
   * The connection path of `name` (stdout, stderr, or a relative path under the job's artifacts folder), checked: only
   * the job's own connection, and only while it is the caller's current connection. Apollo never switches connections.
   */
  private artifactPath(threadId: string, id: string, name: string, connectionId: string, opts: { logs: boolean }): { job: CommandJobRecord; path: string } {
    const job = this.access(threadId, id);
    if (job.connectionId !== connectionId)
      throw new Error(`job ${id} ran on connection ${job.connectionId}, but this chat now uses ${connectionId}; Apollo does not switch connections to retrieve it`);
    if (!job.dir) throw new Error(`job ${id} has no directory on its connection`);
    const log = opts.logs && (name === "stdout" || name === "stderr") ? name : null;
    if (!log && (typeof name !== "string" || !name || name.length > 1024 || /^[\\/]|^[A-Za-z]:|(^|[\\/])\.\.([\\/]|$)|\0/.test(name)))
      throw new Error(`artifact must be ${opts.logs ? "stdout, stderr, or " : ""}a relative path inside the job's artifacts folder`);
    return { job, path: this.driver(job).path(job.dir, log ?? `artifacts/${name}`) };
  }

  /**
   * Retrieval hook: the raw bytes of a job's log or artifact, read through the job's own connection. It writes nothing
   * anywhere; what the caller does with the bytes (show, save, export) is its own, separately authorized step.
   */
  async fetchArtifact(threadId: string, id: string, name: string, opts: { connectionId: string; maxBytes?: number }): Promise<{ path: string; dataBase64: string; truncated: boolean }> {
    const { job, path } = this.artifactPath(threadId, id, name, opts.connectionId, { logs: true });
    const r = await this.runner(job).readFile(path, { encoding: "base64", maxBytes: Math.min(Math.max(1, opts.maxBytes ?? 16 * 1024 * 1024), 16 * 1024 * 1024) });
    return { path, dataBase64: r.text, truncated: r.truncated };
  }

  /** One level of the job's artifacts folder (or a relative subfolder), so a caller can pick names without a bulk copy. */
  async listArtifacts(threadId: string, id: string, opts: { connectionId: string; dir?: string }): Promise<{ path: string; entries: { name: string; kind: string; size: number | null }[] }> {
    const { job, path } = this.artifactPath(threadId, id, opts.dir ?? ".", opts.connectionId, { logs: false });
    const root = path.replace(/[\\/]\.$/, "");
    const entries = await this.runner(job).listDir(root);
    return { path: root, entries: entries.map((e) => ({ name: e.name, kind: e.kind, size: e.size })) };
  }

  /**
   * Show (preview), never save: reads exactly the named images through the job's own connection, checks they are
   * complete PNG/JPEG/GIF/WebP, and returns them as tool images with provenance. The core stores tool images as
   * content-addressed chat attachments (blob hash = `sha256` here), which clients render inline. Nothing is written on
   * the connection or the owner's device, and originals are only read. Names that fail are reported, not skipped silently.
   */
  async showArtifacts(threadId: string, id: string, names: readonly string[], opts: { connectionId: string }): Promise<{ images: ToolImage[]; shown: ArtifactProvenance[]; failed: { name: string; error: string }[] }> {
    if (!Array.isArray(names) || names.length === 0 || names.length > MAX_SHOW_IMAGES) throw new Error(`names must list 1–${MAX_SHOW_IMAGES} image paths inside the job's artifacts folder`);
    if (new Set(names).size !== names.length) throw new Error("names must not repeat");
    // Every name is checked before anything is read.
    const targets = names.map((name) => ({ name, ...this.artifactPath(threadId, id, name, opts.connectionId, { logs: false }) }));
    const images: ToolImage[] = [];
    const shown: ArtifactProvenance[] = [];
    const failed: { name: string; error: string }[] = [];
    let total = 0;
    for (const t of targets) {
      try {
        const img = checkImage(await this.runner(t.job).readFile(t.path, { encoding: "base64", maxBytes: MAX_IMAGE_BYTES }), t.path);
        if (total + img.bytes.length > MAX_IMAGE_BYTES) throw new Error(`showing it would pass ${MAX_IMAGE_BYTES / 1024 / 1024} MiB for this call; show it in a separate call`);
        total += img.bytes.length;
        images.push({ name: imageName(t.name), mimeType: img.mimeType, dataBase64: img.dataBase64 });
        shown.push({ jobId: t.job.id, connectionId: t.job.connectionId, path: t.path, name: imageName(t.name), mimeType: img.mimeType, bytes: img.bytes.length, sha256: img.sha256 });
      } catch (e) {
        failed.push({ name: t.name, error: message(e) });
      }
    }
    return { images, shown, failed };
  }
}

export const outboxKey = (jobId: string) => `command-job:${jobId}`;

/**
 * Restart-recovery addendum for a tool call that lifecycle's `reconcileInterruptedTools` closed as interrupted
 * (`TOOL_INTERRUPTED_ERROR`, `started: true`) or not run (`TOOL_NOT_RUN_ERROR`). Only what the records establish: it
 * never says a process was killed, because a restart kills nothing. Null when there is nothing to add.
 * A job's record is written before anything launches, so a started `command_start` without one launched nothing.
 */
export function commandRecoveryNote(jobs: CommandJobs | null, item: { threadId: string; toolCallId: string; name: string; started: boolean; input?: unknown }): string | null {
  if (item.name === "bash" && item.started)
    return "Apollo did not stop this command when it restarted, and does not know whether it finished or is still running on the connection. Check for its process and its effects before running it again.";
  if (!jobs || !item.started) return null;
  if (item.name === "command_start") {
    const job = jobs.findByToolCall(item.threadId, item.toolCallId);
    if (!job) return "No command job was recorded for this call, so nothing was launched.";
    return `${describeJob(job)}
This call's job was recorded before the restart. Apollo never relaunches it; it keeps reconciling it with its connection and delivers its outcome once. Use command_read ${job.id} instead of starting it again.`;
  }
  if (item.name === "command_cancel") {
    const id = (item.input as { jobId?: unknown } | null)?.jobId;
    const job = typeof id === "string" ? jobs.get(id) : null;
    if (!job || job.threadId !== item.threadId) return null;
    return `${describeJob(job)}
The cancel may or may not have reached the connection before the restart; the record above is what Apollo knows now.`;
  }
  return null;
}

/** Status header shared by every tool result and the completion text. */
export function describeJob(j: CommandJobRecord): string {
  const outcome = j.status === "exited" ? `exited with code ${j.exitCode}` : j.status;
  const lines = [`Command job ${j.id}: ${outcome}${j.lastError && !COMMAND_JOB_TERMINAL.includes(j.status) ? ` (unconfirmed: ${j.lastError})` : ""}`];
  lines.push(`${j.kind === "script" ? "script" : "command"}: ${j.label}`);
  lines.push(`connection: ${j.connectionId}${j.cwd ? ` · cwd: ${j.cwd}` : ""}${j.pid !== null ? ` · pid ${j.pid}${j.identityChecked === false ? " (no start identity on this platform)" : ""}` : ""}`);
  if (j.reason) lines.push(`reason: ${j.reason}`);
  if (j.cancelResult === "survived") lines.push("warning: the process survived SIGKILL/taskkill");
  if (j.cancelResult === "unverified")
    lines.push("cancel refused: Apollo could not verify this process is the one it started (no start identity was recorded), so it sent no signal. It may still be running; its outcome stays unconfirmed until it ends.");
  const sep = j.dialect === "windows" ? "\\" : "/";
  if (j.dir) lines.push(`output: stdout ${j.bytes.stdout} bytes, stderr ${j.bytes.stderr} bytes; full logs on that connection: ${j.dir}${sep}stdout and ${j.dir}${sep}stderr`);
  return lines.join("\n");
}

// ---------- tools (registered by the core agent; see the lifecycle contract at the top) ----------
export const COMMAND_JOB_TOOLS: ToolDefinition[] = [
  {
    name: "command_start",
    tier: "exec",
    description:
      "Start a long-running command in the background on this chat's connection and return its job id at once. Use it for builds, test suites, servers and anything that may outlive a bash timeout. The job keeps running across steers and Apollo restarts (never relaunched); the owner's Stop or command_cancel stops it. Output is kept in full on the connection; read it with command_read, block with command_wait, and do not poll with sleep: when the job ends its result is delivered to this chat. Give exactly one of command (the connection's shell) or script ({interpreter, source, args}: the source is written to a file and run directly, so no shell quoting is needed). One fresh process per job; there is no persistent interpreter session.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command text for the connection's shell (sh, cmd.exe or PowerShell, as bash uses)." },
        script: {
          type: "object",
          properties: {
            interpreter: { type: "string", enum: [...INTERPRETERS] },
            source: { type: "string", description: "Full script source, passed verbatim as a file." },
            args: { type: "array", items: { type: "string" }, maxItems: 64, description: "Literal arguments; no shell expansion." },
          },
          required: ["interpreter", "source"],
          additionalProperties: false,
        },
        cwd: { type: "string", description: "Working directory, relative to the project root or absolute. Default: project root." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Extra environment variables (names are recorded, values are not)." },
        timeoutMs: { type: "integer", minimum: 1, maximum: MAX_JOB_TIMEOUT_MS, description: `Stop the job after this long. Default ${DEFAULT_JOB_TIMEOUT_MS} (6 h).` },
      },
      additionalProperties: false,
    },
  },
  {
    name: "command_read",
    tier: "read",
    description:
      "Read a command job's status and new output. Pass the cursor from the previous read to get only what was written since; tail:true reads the latest output instead. Without jobId, lists this chat's recent jobs.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        cursor: { type: "string", description: 'Opaque "<stdout>:<stderr>" byte cursor from an earlier read. Default: from the start.' },
        tail: { type: "boolean", description: "Read the last maxBytes instead of continuing from a cursor." },
        maxBytes: { type: "integer", minimum: 1, maximum: MAX_READ_BYTES, description: `Default ${DEFAULT_READ_BYTES}.` },
      },
      additionalProperties: false,
    },
  },
  {
    name: "command_wait",
    tier: "read",
    description: `Wait for a command job to finish, up to timeoutMs (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS}). Returns its outcome with the start and end of its output, or its current status when the wait ends first. A steer, or an agent message arriving for this chat (which then follows the result), ends the wait, not the job.`,
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" }, timeoutMs: { type: "integer", minimum: 1, maximum: MAX_WAIT_MS } },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "command_cancel",
    tier: "exec",
    description: "Stop a command job: its recorded process tree on its connection, after checking the process is still the one Apollo started. Reports unknown when that cannot be confirmed.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"], additionalProperties: false },
  },
  {
    name: "command_artifact",
    tier: "read",
    description:
      `Preview files a command job left in its artifacts folder ($APOLLO_ARTIFACT_DIR) on its own connection. action "list" lists one level of that folder. action "show" displays the named images (PNG, JPEG, GIF or WebP; up to ${MAX_SHOW_IMAGES} per call, ${MAX_IMAGE_BYTES / 1024 / 1024} MiB together) inline in this chat: Apollo stores each as a chat attachment and reports its connection path and SHA-256. Showing is not saving or exporting: it writes nothing to the owner's device or the connection, and the originals stay where they are. Show only what the owner should see; there is no bulk copy. Works only while this chat still uses the job's connection.`,
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        action: { type: "string", enum: ["list", "show"], description: "list: names in the artifacts folder. show: inline preview of the named images." },
        names: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_SHOW_IMAGES, description: "show: image paths relative to the job's artifacts folder." },
        dir: { type: "string", description: "list: a subfolder, relative to the artifacts folder." },
      },
      required: ["jobId", "action"],
      additionalProperties: false,
    },
  },
];

export interface CommandToolContext {
  threadId: string;
  turnId: string | null;
  toolCallId: string | null;
  /** The thread's current connection and project. */
  connectionId: string;
  projectRoot: string | null;
  target: CommandTarget;
  /** The round's signal: a steer or Stop ends a wait. */
  signal: AbortSignal;
}

/** Runs one of COMMAND_JOB_TOOLS. Errors come back as `isError` results. */
export async function runCommandJobTool(jobs: CommandJobs, name: string, input: unknown, ctx: CommandToolContext): Promise<ToolResult> {
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
    const i = input as Record<string, unknown>;
    const jobId = () => {
      if (typeof i.jobId !== "string" || !i.jobId) throw new Error("jobId must be a string");
      return i.jobId;
    };
    const posInt = (k: string) => {
      const v = i[k];
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${k} must be a positive integer`);
      return v;
    };
    switch (name) {
      case "command_start": {
        const job = await jobs.start(
          { threadId: ctx.threadId, turnId: ctx.turnId, toolCallId: ctx.toolCallId, connectionId: ctx.connectionId, projectRoot: ctx.projectRoot },
          ctx.target,
          { command: i.command as string | undefined, script: i.script as CommandScript | undefined, cwd: i.cwd as string | undefined, env: i.env as Record<string, string> | undefined, timeoutMs: posInt("timeoutMs") },
        );
        const ended = COMMAND_JOB_TERMINAL.includes(job.status);
        return { output: `${describeJob(job)}${ended ? "" : "\nIts result will be delivered to this chat when it ends; use command_read or command_wait meanwhile."}`, isError: ended && job.status !== "exited" };
      }
      case "command_read": {
        if (i.jobId === undefined) {
          const list = jobs.list(ctx.threadId);
          return { output: list.length ? list.map((j) => `${j.id} · ${j.status}${j.status === "exited" ? ` ${j.exitCode}` : ""} · ${j.label}`).join("\n") : "No command jobs in this chat." };
        }
        if (i.tail !== undefined && typeof i.tail !== "boolean") throw new Error("tail must be a boolean");
        if (i.cursor !== undefined && typeof i.cursor !== "string") throw new Error("cursor must be a string");
        const r = await jobs.read(ctx.threadId, jobId(), { cursor: i.cursor as string | undefined, tail: i.tail as boolean | undefined, maxBytes: posInt("maxBytes") });
        const parts = [describeJob(r.job)];
        if (r.stdout) parts.push(`--- stdout from byte ${r.from.stdout} ---\n${r.stdout}`);
        if (r.stderr) parts.push(`--- stderr from byte ${r.from.stderr} ---\n${r.stderr}`);
        parts.push(`cursor: ${r.cursor}${r.more ? " (more output is available)" : ""}`);
        return { output: parts.join("\n") };
      }
      case "command_wait": {
        const r = await jobs.wait(ctx.threadId, jobId(), { timeoutMs: posInt("timeoutMs"), signal: ctx.signal, toolCallId: ctx.toolCallId });
        if (r.done) return { output: `${r.result ?? describeJob(r.job)}${r.alsoDelivered ? "\n(This outcome was also delivered to this chat as a completion notice.)" : ""}`, isError: r.job.status !== "exited" || r.job.exitCode !== 0 };
        const why = !r.interrupted ? "Still running when the wait ended."
          : endedByAgentMessage(ctx.signal)
            ? `The wait ended early because an agent message arrived for this chat; it follows this result, so read it before waiting again. ${terminal(r.job.status) ? "The job has ended, and its result is delivered to this chat as a completion notice." : "The job is still running."}`
          : terminal(r.job.status) ? "The wait was interrupted; the job has ended, and its result is delivered to this chat as a completion notice."
          : "The wait was interrupted; the job is still running.";
        return { output: `${describeJob(r.job)}\n${why}` };
      }
      case "command_cancel": {
        const job = await jobs.cancel(jobId(), "cancel", ctx.threadId);
        return { output: describeJob(job), isError: job.status === "running" || job.status === "starting" };
      }
      case "command_artifact": {
        if (i.action === "list") {
          if (i.dir !== undefined && typeof i.dir !== "string") throw new Error("dir must be a string");
          const r = await jobs.listArtifacts(ctx.threadId, jobId(), { connectionId: ctx.connectionId, dir: i.dir as string | undefined });
          const rows = r.entries.map((e) => `${e.name}${e.kind === "dir" ? "/" : ""}${e.size !== null && e.kind !== "dir" ? ` (${e.size} bytes)` : ""}`);
          return { output: `${r.path}\n${rows.length ? rows.join("\n") : "(empty)"}` };
        }
        if (i.action !== "show") throw new Error('action must be "list" or "show"');
        if (!Array.isArray(i.names) || i.names.some((n) => typeof n !== "string")) throw new Error("names must be an array of strings");
        const r = await jobs.showArtifacts(ctx.threadId, jobId(), i.names as string[], { connectionId: ctx.connectionId });
        const lines = r.shown.map((p) => `stored for inline display: ${p.name} · ${p.mimeType} · ${p.bytes} bytes · sha256 ${p.sha256} · ${p.connectionId}:${p.path}`);
        for (const f of r.failed) lines.push(`not shown: ${f.name}: ${f.error}`);
        lines.push(r.shown.length
          ? "Stored as chat attachments for inline display; Apollo cannot confirm a client has rendered them. Nothing was saved to the owner's device or written on the connection."
          : "Nothing was stored for display.");
        return { output: lines.join("\n"), ...(r.images.length ? { images: r.images } : {}), isError: r.shown.length === 0 };
      }
    }
    throw new Error(`unknown command job tool: ${name}`);
  } catch (e) {
    return { output: `Error: ${message(e)}`, isError: true };
  }
}
