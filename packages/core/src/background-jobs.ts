import { randomUUID } from "node:crypto";
import type { BackgroundJob, Thread, Turn } from "@apollo/protocol";
import type { BackgroundTaskInput } from "@apollo/plugin-sdk";
import { RpcError, Store, truncate } from "./store.js";
import { UPDATE_RESTART_ERROR } from "./core-update.js";

type Runner = { prompt(threadId: string, text: string): string; abort(threadId: string): void; whenIdle?(threadId: string): Promise<void> };
type RecordJob = BackgroundJob & { task: string; title?: string };
const terminal = (j: BackgroundJob) => ["done", "failed", "cancelled"].includes(j.status);

/** One coordinator per Store. Jobs and their public events commit in the same SQLite transaction. */
export class BackgroundJobs {
  private off: () => void;
  private closed = false;
  private settling = new Map<string, Turn>();
  private scheduled = new Set<ReturnType<typeof setImmediate>>();
  constructor(private store: Store, private runner: Runner) {
    store.db.exec("CREATE TABLE IF NOT EXISTS background_jobs_v1 (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, home_id TEXT NOT NULL, job_key TEXT NOT NULL, json TEXT NOT NULL, UNIQUE(plugin_id, home_id, job_key))");
    this.off = store.onEvent(({ event: e }) => {
      if (e.type === "turn/ended") {
        for (const j of this.all()) if (!terminal(j) && j.childThreadId === e.turn.threadId) this.settle(j, e.turn);
      } else if (e.type === "thread/deleted") {
        for (const j of this.all()) if (!terminal(j) && [j.homeThreadId, j.childThreadId].includes(e.threadId)) {
          this.save({ ...j, status: "cancelled", error: "job thread deleted", endedAt: new Date().toISOString() });
          this.runner.abort(j.childThreadId);
        }
      } else if (e.type === "approval/requested" || e.type === "question/requested" || e.type === "approval/resolved" || e.type === "question/answered") {
        const id = "request" in e ? e.request.threadId : e.threadId;
        for (const j of this.all()) if (!terminal(j) && j.childThreadId === id) {
          const snap = store.snapshot(id);
          this.save({ ...j, status: snap.pendingApprovals.length || snap.pendingQuestions?.length ? "waiting" : "running" });
        }
      }
    });
  }

  private all(): RecordJob[] {
    return (this.store.db.prepare("SELECT json FROM background_jobs_v1").all() as { json: string }[]).map(r => JSON.parse(r.json));
  }
  private public(j: RecordJob): BackgroundJob { const { task: _task, title: _title, ...job } = j; return job; }
  list(pluginId: string, homeId: string): BackgroundJob[] {
    return this.all().filter(j => j.pluginId === pluginId && j.homeThreadId === homeId).map(j => this.public(j));
  }
  private save(j: RecordJob): RecordJob {
    const next = { ...j, updatedAt: new Date().toISOString() };
    this.store.appendEvent({ type: "background/updated", job: this.public(next) }, () =>
      this.store.db.prepare("INSERT INTO background_jobs_v1 VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json=excluded.json")
        .run(next.id, next.pluginId, next.homeThreadId, next.key, JSON.stringify(next)));
    return next;
  }
  private schedule(id: string): void {
    const timer = setImmediate(() => { this.scheduled.delete(timer); this.run(id); });
    this.scheduled.add(timer);
  }
  start(pluginId: string, homeId: string, input: BackgroundTaskInput): BackgroundJob {
    if (!input || typeof input.key !== "string" || !input.key.trim() || input.key.length > 200 ||
        typeof input.task !== "string" || !input.task.trim() || input.task.length > 32000 ||
        (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200)))
      throw new RpcError("invalid_params", "background task needs key (1–200), task (1–32000), and optional title (1–200)");
    const parent = this.store.requireThread(homeId);
    const existing = this.all().find(j => j.pluginId === pluginId && j.homeThreadId === homeId && j.key === input.key);
    if (existing) return this.public(existing);
    if ((parent.depth ?? 0) >= 2) throw new RpcError("invalid_params", "background depth limit reached");
    const at = new Date().toISOString();
    const j: RecordJob = { id: randomUUID(), pluginId, key: input.key, task: input.task, title: input.title, homeThreadId: homeId,
      childThreadId: randomUUID(), turnId: null, status: "queued", summary: "", error: null, createdAt: at, updatedAt: at, endedAt: null };
    // Persist intent first. Recovery can create the deterministic child if the process stops between these writes.
    this.save(j);
    this.schedule(j.id);
    return this.public(j);
  }
  private run(id: string): void {
    const j = this.all().find(j => j.id === id);
    if (!j || j.status !== "queued") return;
    try {
      const parent = this.store.requireThread(j.homeThreadId);
      if (!this.store.getThread(j.childThreadId)) {
        const child: Thread = { projectRoot: parent.projectRoot, projectLabel: parent.projectLabel, connectionId: parent.connectionId,
          model: parent.model, thinking: parent.thinking ?? "auto", autonomy: parent.autonomy, id: j.childThreadId, title: j.title ?? "Background: " + j.task.split("\n")[0].slice(0, 60),
          status: "idle", pinned: false, usage: null, mode: "normal", createdAt: j.createdAt, updatedAt: j.createdAt,
          parentThreadId: parent.id, depth: (parent.depth ?? 0) + 1, lineageKind: "subagent",
          // A Chat home's background work is Chat too, so it works in that chat's scratch folder (chat-surface.ts).
          ...(parent.surface_v1 ? { surface_v1: parent.surface_v1 } : {}) };
        this.store.appendEvent({ type: "thread/created", thread: child });
      }
      // Claim before executing: a restart in the ambiguous interval fails honestly instead of replaying side effects.
      this.save({ ...j, status: "running" });
      const turnId = this.runner.prompt(j.childThreadId, j.task);
      const latest = this.all().find(x => x.id === id)!;
      if (!terminal(latest)) this.save({ ...latest, turnId });
    } catch (e) {
      const latest = this.all().find(x => x.id === id)!;
      if (!terminal(latest)) this.save({ ...latest, status: "failed", error: e instanceof Error ? e.message : String(e), endedAt: new Date().toISOString() });
    }
  }
  private settle(j: RecordJob, turn: Turn): void {
    if (!this.runner.whenIdle) { this.finish(j, turn); return; }
    const previous = this.settling.get(j.id);
    if (!previous || turn.index >= previous.index) this.settling.set(j.id, turn);
    if (previous) return;
    // Defer until prompt/afterTurn has registered any synchronous follow-up.
    void Promise.resolve().then(() => this.runner.whenIdle!(j.childThreadId)).then(() => {
      if (this.closed) return;
      const latest = this.all().find(x => x.id === j.id);
      const ended = this.settling.get(j.id);
      if (latest && !terminal(latest) && ended) this.finish(latest, ended);
    }, error => {
      if (this.closed) return;
      const latest = this.all().find(x => x.id === j.id);
      if (latest && !terminal(latest)) this.save({ ...latest, status: "failed",
        error: error instanceof Error ? error.message : String(error), endedAt: new Date().toISOString() });
    }).finally(() => this.settling.delete(j.id));
  }
  private finish(j: RecordJob, turn: Turn): void {
    const items = this.store.items(j.childThreadId);
    const last = items.findLast(i => i.turnId === turn.id && i.kind === "assistant_message" && i.text.trim());
    this.save({ ...j, turnId: turn.id, status: turn.status === "completed" ? "done" : turn.status === "aborted" ? "cancelled" : "failed",
      summary: last?.kind === "assistant_message" ? truncate(last.text, 16000) : "",
      error: turn.error ?? (turn.status === "completed" ? null : "turn " + turn.status), endedAt: turn.endedAt ?? new Date().toISOString() });
  }
  /** Called once after core turn recovery and provider startup. Never automatically repeats an interrupted action. */
  recover(): void {
    for (const j of this.all()) {
      if (terminal(j)) continue;
      if (j.status === "queued") { this.schedule(j.id); continue; }
      const thread = this.store.getThread(j.childThreadId);
      const turn = thread ? this.store.snapshot(thread.id).turns.reduce<Turn | undefined>((latest, t) => !latest || t.index > latest.index ? t : latest, undefined) : undefined;
      if (turn && turn.status !== "running" && turn.error !== "core restarted" && turn.error !== UPDATE_RESTART_ERROR) this.finish(j, turn);
      else this.save({ ...j, status: "failed", error: "core restarted during work; inspect child before starting a new job to avoid repeating side effects", endedAt: new Date().toISOString() });
    }
  }
  cancel(pluginId: string, homeId: string, id: string): BackgroundJob {
    const j = this.all().find(j => j.id === id && j.pluginId === pluginId && j.homeThreadId === homeId);
    if (!j) throw new RpcError("not_found", "background job not found");
    if (terminal(j)) return this.public(j);
    // Abort first: failure is reported and never mislabeled as cancellation.
    this.runner.abort(j.childThreadId);
    const latest = this.all().find(x => x.id === id)!;
    if (terminal(latest)) return this.public(latest);
    return this.public(this.save({ ...latest, status: "cancelled", error: "cancelled by owner; earlier side effects may remain", endedAt: new Date().toISOString() }));
  }
  close(): void { this.closed = true; this.off(); for (const timer of this.scheduled) clearImmediate(timer); this.scheduled.clear(); }
}
