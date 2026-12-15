import { randomUUID } from "node:crypto";
import type { Store } from "./store.js";

export interface OwnerJob {
  id: string; ownerId: string; turnId: string; generation: number;
  status: "running" | "ready" | "acknowledged" | "cancelled" | "interrupted";
  output: string;
  /** Child thread metadata, recorded synchronously on launch so restart recovery names the interrupted agent. */
  childThreadId?: string;
  title?: string;
  model?: string;
  role?: string;
  /** When the job started; a job running past `STALE_AFTER_MS` no longer holds back its siblings' delivery. */
  startedAt?: string;
  /** When its result became ready. */
  readyAt?: string;
}

/** Whether a detached job's output reports a failure, abort, or restart interruption rather than a clean completion. */
export function isFailedOwnerJobOutput(output: string): boolean {
  const head = output.trimStart();
  return /^(?:Detached (?:agent|task) [^\n]*failed|Agent thread \S+ (?:error|aborted)\b|Error:|Apollo restarted while\b)/i.test(head)
    || /\bfailed\.\s*$/m.test(head.split("\n", 1)[0] ?? "");
}

const INTERRUPTED = "Apollo restarted while this agent was running, so it was stopped partway.";
function interruptedChildDetail(store: Store, job: OwnerJob): string {
  const base = INTERRUPTED;
  if (!job.childThreadId) return `${base} Inspect the agent thread (subagents) before starting it again; work it already did stays done.`;
  const id = job.childThreadId;
  try {
    const child = store.getThread(id);
    const label = child?.title ?? job.title ?? job.role ?? id;
    const model = child?.model ?? job.model;
    const items = store.items(id);
    const completedTools = items.filter(it => it.kind === "tool_call" && it.status === "completed").length;
    const lastMsg = items.findLast(it => it.kind === "assistant_message" && it.text.trim());
    const snippet = lastMsg?.kind === "assistant_message" ? lastMsg.text.trim().replace(/\s+/g, " ").slice(0, 300) : "";
    const meta = [model ? `model ${model}` : "", completedTools ? `${completedTools} completed tool call${completedTools === 1 ? "" : "s"}` : "no completed tool calls"].filter(Boolean).join(", ");
    return `${base} Agent "${label}" (${id}; ${meta}). Inspect with subagents threadId ${id} or resume via inject_subagent before restarting from scratch; work it already did stays done.${snippet ? `\nLast update before restart: ${snippet}` : ""}`;
  } catch {
    return `${base} Agent ${job.title ? `"${job.title}" ` : ""}(${id}). Inspect with subagents threadId ${id} before starting it again; work it already did stays done.`;
  }
}
/**
 * What the parent is told when a detached producer rejects. The reason used to be thrown away, so every failure reached
 * the main agent as one generic sentence even when the child had a saved error, such as a provider's quota. The child's
 * own last turn is the record; the thrown message adds anything it left out.
 */
function failedChildDetail(store: Store, thrown: unknown): string {
  const id = (thrown as { childThreadId?: unknown })?.childThreadId;
  const parts: string[] = [];
  const why = thrown instanceof Error ? thrown.message : typeof thrown === "string" ? thrown : "";
  if (typeof id !== "string") return `Detached task failed${why ? `: ${why}` : ""}; inspect the child transcript before retrying.`;
  try {
    const turns = store.snapshot(id).turns;
    const last = turns.at(-1);
    const child = store.getThread(id);
    const label = child?.title ?? child?.role ?? id;
    if (last?.error && !last.error.includes(why)) parts.push(last.error);
    parts.push(`${last ? `its last turn ${last.status}` : "no turn ran"}${last?.error ? "" : why ? `: ${why}` : ""}`);
    return `Detached agent ${label} (${id}) failed. ${parts.join("; ")}. Inspect it with subagents threadId ${id} before retrying.`;
  } catch {
    return `Detached task failed${why ? `: ${why}` : ""}; inspect the child transcript before retrying.`;
  }
}

/**
 * Delivery bounds for detached agents. Siblings started in one turn are delivered together, but a producer that never
 * settles must not hold back the finished ones. After `DELIVER_WITHIN_MS` of quiet since the latest ready result,
 * `MAX_DELIVER_WAIT_MS` since the oldest ready result (so trickle arrivals cannot starve early results), or once a
 * sibling has been running `STALE_DETACHED_MS`, finished results are delivered and laggards are reported as not yet back.
 */
export const DELIVER_WITHIN_MS = 45_000;
export const MAX_DELIVER_WAIT_MS = 120_000;
export const STALE_DETACHED_MS = 15 * 60_000;
/** How long `settle` waits for producers before letting its caller go on. */
export const SETTLE_LIMIT_MS = 10_000;

export interface DeliveryPlan {
  /** Finished jobs to deliver now. */
  ready: OwnerJob[];
  /** Siblings from the same turn that are still running and are being waited on. */
  holding: OwnerJob[];
  /** Siblings given up on: their work is explicitly not part of this delivery. */
  lagging: OwnerJob[];
}

/**
 * Whether a turn's finished detached results go to the parent now, or wait for siblings started beside them.
 * A job with no `readyAt` (written before this bound existed) counts as having waited far too long.
 */
export function planDelivery(jobs: OwnerJob[], now: number): DeliveryPlan {
  const ready = jobs.filter(j => j.status === "ready");
  const running = jobs.filter(j => j.status === "running");
  const waited = (j: OwnerJob) => (j.readyAt ? now - Date.parse(j.readyAt) : Number.POSITIVE_INFINITY);
  const waits = ready.map(waited);
  const quietExceeded = waits.length > 0 && Math.min(...waits) > DELIVER_WITHIN_MS;
  const maxWaitExceeded = waits.length > 0 && Math.max(...waits) > MAX_DELIVER_WAIT_MS;
  const overdue = quietExceeded || maxWaitExceeded;
  const stale = running.filter(r => !r.startedAt || now - Date.parse(r.startedAt) > STALE_DETACHED_MS);
  const holding = running.filter(r => ready.some(d => d.turnId === r.turnId));
  const lagging = overdue ? holding : holding.filter(r => stale.includes(r));
  return { ready, holding: holding.filter(r => !lagging.includes(r)), lagging };
}

/** Milliseconds until the next coalescing deadline passes for `ready` jobs (clamped to >= 1000 ms). */
export function nextDeliveryDelayMs(ready: readonly OwnerJob[], now: number): number {
  if (!ready.length) return DELIVER_WITHIN_MS;
  const waits = ready.map(j => (j.readyAt ? now - Date.parse(j.readyAt) : Number.POSITIVE_INFINITY));
  const quietLeft = DELIVER_WITHIN_MS - Math.min(...waits);
  const maxLeft = MAX_DELIVER_WAIT_MS - Math.max(...waits);
  return Math.max(1_000, Math.min(quietLeft, maxLeft));
}

/** Detached work is opt-in. Independent plugin jobs never enter this ledger. */
export class OwnerJobs {
  private active = new Map<string, { ctrl: AbortController; done: Promise<void> }>();
  constructor(private store: Store, private ready: (ownerId: string) => void) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS owner_generations_v1 (owner_id TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_jobs_v1 (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS owner_jobs_v1_owner ON owner_jobs_v1(owner_id)`);
    // The process cannot prove whether an interrupted producer had side effects. Never replay it.
    // Still delivered, so the parent hears its agent was stopped and can decide whether to start it again.
    const at = new Date().toISOString();
    for (const job of this.all()) if (job.status === "running") this.save({ ...job, status: "ready", readyAt: job.readyAt ?? at, output: interruptedChildDetail(store, job) });
  }
  private all(): OwnerJob[] {
    return (this.store.db.prepare("SELECT json FROM owner_jobs_v1").all() as { json: string }[]).map(r => JSON.parse(r.json));
  }
  // One chat's rows only: parsing the whole table for each chat (start-up asks every chat) held the core for seconds.
  list(ownerId: string): OwnerJob[] {
    return (this.store.db.prepare("SELECT json FROM owner_jobs_v1 WHERE owner_id = ? ORDER BY rowid").all(ownerId) as { json: string }[]).map(r => JSON.parse(r.json));
  }
  private generation(ownerId: string): number {
    return (this.store.db.prepare("SELECT generation FROM owner_generations_v1 WHERE owner_id=?").get(ownerId) as { generation: number } | undefined)?.generation ?? 0;
  }
  private save(job: OwnerJob): void {
    this.store.db.prepare("INSERT INTO owner_jobs_v1 VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json").run(job.id, job.ownerId, JSON.stringify(job));
  }
  start(ownerId: string, turnId: string, producer: (signal: AbortSignal) => Promise<string>): string {
    this.store.requireThread(ownerId);
    const job: OwnerJob = { id: randomUUID(), ownerId, turnId, generation: this.generation(ownerId), status: "running", output: "", startedAt: new Date().toISOString() };
    this.save(job);
    const ctrl = new AbortController();
    const done = Promise.withResolvers<void>();
    this.active.set(job.id, { ctrl, done: done.promise });
    const finish = (output: string) => this.complete(job.id, output);
    try {
      // Run synchronously through the producer's first await so a detached child thread exists before returning its id.
      ctrl.signal.throwIfAborted();
      Promise.resolve(producer(ctrl.signal))
        .then(output => finish(output), (e: unknown) => finish(failedChildDetail(this.store, e)))
        .finally(() => { this.active.delete(job.id); done.resolve(); });
    } catch {
      finish("Detached task failed before it started; inspect the child transcript before retrying.");
      this.active.delete(job.id);
      done.resolve();
    }
    return job.id;
  }
  /**
   * After an update restart resumed these cut-off agents: their parents' undelivered "stopped partway" notes say so
   * instead, so a parent waits for the result (relayed when the agent finishes) rather than resuming it again.
   */
  markResumed(childIds: readonly string[]): number {
    const ids = new Set(childIds);
    let n = 0;
    for (const job of this.all())
      if (job.status === "ready" && job.childThreadId && ids.has(job.childThreadId) && job.output?.startsWith(INTERRUPTED)) {
        const label = this.store.getThread(job.childThreadId)?.title ?? job.title ?? job.childThreadId;
        this.save({ ...job, output: `Apollo restarted to install an update while agent "${label}" (${job.childThreadId}) was running, and resumed it automatically; it reports here when it finishes. Do not resume or start it again; check it with subagents threadId ${job.childThreadId} if you need its progress.` });
        n++;
      }
    return n;
  }
  /** Records launched child metadata so restart recovery and status inspection name the exact agent. */
  setMeta(id: string, meta: Pick<OwnerJob, "childThreadId" | "title" | "model" | "role">): void {
    const row = this.store.db.prepare("SELECT json FROM owner_jobs_v1 WHERE id = ?").get(id) as { json: string } | undefined;
    const job = row ? (JSON.parse(row.json) as OwnerJob) : undefined;
    if (!job) return;
    this.save({
      ...job,
      ...(meta.childThreadId ? { childThreadId: meta.childThreadId } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.role ? { role: meta.role } : {}),
    });
  }
  /** First completion wins. Stale producers cannot revive a stopped owner. */
  complete(id: string, output: string): boolean {
    const row = this.store.db.prepare("SELECT json FROM owner_jobs_v1 WHERE id = ?").get(id) as { json: string } | undefined;
    const job = row ? (JSON.parse(row.json) as OwnerJob) : undefined;
    if (!job || job.status !== "running" || job.generation !== this.generation(job.ownerId) || !this.store.getThread(job.ownerId)) return false;
    this.save({ ...job, status: "ready", output: output.slice(0, 16000), readyAt: job.readyAt ?? new Date().toISOString() });
    this.ready(job.ownerId);
    return true;
  }
  /** Caller inserts the result event with ack as appendEvent's transactional mutation. */
  acknowledge(ownerId: string, insert: (job: OwnerJob, ack: () => void) => void): number {
    const jobs = this.list(ownerId).filter(j => j.status === "ready" && j.generation === this.generation(ownerId));
    for (const job of jobs) insert(job, () => this.save({ ...job, status: "acknowledged" }));
    return jobs.length;
  }
  cancel(ownerId: string): void {
    this.store.db.prepare("INSERT INTO owner_generations_v1 VALUES(?,1) ON CONFLICT(owner_id) DO UPDATE SET generation=generation+1").run(ownerId);
    for (const job of this.list(ownerId)) if (job.status === "running" || job.status === "ready") {
      this.save({ ...job, status: "cancelled" });
      this.active.get(job.id)?.ctrl.abort();
    }
  }
  /**
   * Waits for this chat's detached producers, but never forever: a producer that never returns (a provider call that
   * hangs, a child parked with no end) used to wedge every caller of `whenIdle`. Delivery does not depend on this.
   */
  async settle(ownerId: string): Promise<void> {
    const waits = this.list(ownerId).map(j => this.active.get(j.id)?.done).filter((d): d is Promise<void> => !!d);
    if (!waits.length) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, SETTLE_LIMIT_MS); timer.unref?.(); });
    try {
      await Promise.race([Promise.all(waits).then(() => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  pending(ownerId: string): boolean { return this.list(ownerId).some(j => j.status === "running" || j.status === "ready"); }
}
