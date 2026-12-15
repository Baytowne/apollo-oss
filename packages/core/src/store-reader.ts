// Big reads that clients ask for (a chat's snapshot, a page of the event log) run here on a worker thread with its own
// read-only connection, so a long chat never holds the core's main thread while it is parsed. The database is in WAL
// mode, so this reader and the main connection's writes do not block each other. All writes stay on the main connection.
// The worker also checkpoints the WAL into the database file: done by the main connection at a commit, each checkpoint
// held the main thread 30-85 ms. While the worker runs, the main connection does not checkpoint; if it stops, it does
// again.
//
// Consistency: each answer comes from one read transaction, so it is exactly the log as of its own `seq`, which can be
// a little older than the main connection's head by the time it arrives. Clients already reconcile by seq: the web and
// iPhone clients keep the live events that arrive while a `thread/get` is in flight and fold those newer than the
// snapshot's `seq` on top of it, and an `events/replay` page is followed by the next page from its `nextAfter`.
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { EventEnvelope, RpcErrorCode, ThreadId, ThreadSnapshot } from "@apollo/protocol";
import { readReplay, readSnapshot, RpcError, type SnapshotWindow, type Store } from "./store.js";

/** How often the worker folds the WAL into the file. The WAL grows by about what is written meanwhile. */
const CHECKPOINT_MS = 1_000;
/** SQLite's own default, for when the main connection checkpoints again. */
const AUTO_CHECKPOINT_PAGES = 1000;

type Request =
  | { id: number; op: "snapshot"; threadId: ThreadId; window?: SnapshotWindow }
  | { id: number; op: "replay"; after: number; threadId?: ThreadId; limit?: number; omitItems?: boolean }
  | { id: number; op: "snippets"; next: number; limit: number };
type Ask = { [K in Request["op"]]: Omit<Extract<Request, { op: K }>, "id"> }[Request["op"]];
type Reply = { id: number; result?: unknown; error?: { code: RpcErrorCode | null; message: string } };
type Replay = { events: EventEnvelope[]; nextAfter: number; done: boolean };

/** Most seqs one `snippets` request looks at, so a request on a stretch with few snippets still answers soon. */
const SNIPPET_SCAN_SPAN = 20_000;

if (!isMainThread && (workerData as { apolloStoreReader?: string } | null)?.apolloStoreReader) {
  const db = new DatabaseSync((workerData as { apolloStoreReader: string }).apolloStoreReader, { readOnly: true });
  // A checkpoint can hold the WAL index for a moment; wait for it rather than fail the read.
  db.exec("PRAGMA busy_timeout = 5000");
  // Checkpoints write to the file, which a read-only connection cannot; this one does nothing else.
  const checkpointer = new DatabaseSync((workerData as { apolloStoreReader: string }).apolloStoreReader);
  checkpointer.exec("PRAGMA busy_timeout = 5000");
  // PASSIVE never waits for readers or the writer: it copies what it can and leaves the rest for the next one.
  setInterval(() => {
    try {
      checkpointer.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch (e) {
      console.error(`[apollo:core] store reader checkpoint failed: ${(e as Error).message}`);
    }
  }, CHECKPOINT_MS);
  // The backlog pruner's scan (delta-prune.ts): going down the log, the latest completion of each item seen so far,
  // keyed by thread and item. Kept between requests; rebuilt from the log above the cursor when the cursor is not
  // where this scan left it (a new worker, or a step the main thread did not commit).
  let scan: { next: number; completed: Map<string, number> } | null = null;
  const key = (thread: string | null, item: string) => JSON.stringify([thread, item]);
  const snippets = (next: number, limit: number): { seqs: number[]; next: number } => {
    if (!scan || scan.next !== next) {
      const completed = new Map<string, number>();
      const rows = db.prepare(`SELECT json_extract(json, '$.item.id') AS id, thread_id, MAX(seq) AS seq FROM events
        WHERE seq > ? AND json LIKE '{"type":"item/completed"%' GROUP BY 1, 2`).iterate(next) as Iterable<{ id: string | null; thread_id: string | null; seq: number }>;
      for (const r of rows) if (r.id !== null) completed.set(key(r.thread_id, r.id), Number(r.seq));
      scan = { next, completed };
    }
    const { completed } = scan;
    const page = db.prepare(`SELECT seq, thread_id, json LIKE '{"type":"item/completed"%' AS done,
        CASE WHEN json LIKE '{"type":"item/completed"%' THEN json_extract(json, '$.item.id') WHEN json LIKE '{"type":"item/delta"%' THEN json_extract(json, '$.itemId') END AS id
      FROM events WHERE seq > ? AND seq <= ? ORDER BY seq DESC`);
    const seqs: number[] = [];
    let lo = next;
    while (lo > 0 && seqs.length < limit && next - lo < SNIPPET_SCAN_SPAN) {
      const hi = lo;
      lo = Math.max(0, hi - 1000);
      for (const r of page.iterate(lo, hi) as Iterable<{ seq: number; thread_id: string | null; done: number; id: string | null }>) {
        if (r.id === null) continue;
        const k = key(r.thread_id, r.id);
        // Newest first: the first completion met is the item's latest.
        if (r.done) { if (!completed.has(k)) completed.set(k, Number(r.seq)); }
        else if ((completed.get(k) ?? 0) > Number(r.seq)) seqs.push(Number(r.seq));
      }
    }
    scan.next = lo;
    return { seqs, next: lo };
  };
  parentPort!.on("message", (req: Request) => {
    let reply: Reply;
    try {
      db.exec("BEGIN");
      try {
        reply = { id: req.id, result: req.op === "snapshot" ? readSnapshot(db, req.threadId, req.window) : req.op === "replay" ? readReplay(db, req.after, req.threadId, req.limit, req.omitItems) : snippets(req.next, req.limit) };
      } finally {
        db.exec("COMMIT");
      }
    } catch (e) {
      reply = { id: req.id, error: { code: e instanceof RpcError ? e.code : null, message: (e as Error).message } };
    }
    parentPort!.postMessage(reply);
  });
}

export class StoreReader {
  private worker: Worker | null;
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; fallback: () => unknown }>();

  /** `store` answers on the main thread if the worker cannot start or stops; a read is never lost to it. */
  constructor(path: string, private store: Store, private log: (message: string) => void = () => {}) {
    try {
      this.worker = new Worker(new URL(import.meta.url), { workerData: { apolloStoreReader: path } });
    } catch (e) {
      this.log(`store reader did not start, reading on the main thread: ${(e as Error).message}`);
      this.worker = null;
      return;
    }
    this.worker.unref();
    // Only once the worker runs: until then, and after it stops, the main connection checkpoints as before.
    this.worker.once("online", () => {
      if (this.worker) this.store.db.exec("PRAGMA wal_autocheckpoint = 0");
    });
    this.worker.on("message", (reply: Reply) => {
      const p = this.pending.get(reply.id);
      if (!p) return;
      this.pending.delete(reply.id);
      if (reply.error) p.reject(reply.error.code ? new RpcError(reply.error.code, reply.error.message) : new Error(reply.error.message));
      else p.resolve(reply.result);
    });
    const stopped = (why: string) => {
      if (!this.worker) return;
      this.log(`store reader stopped (${why}), reading and checkpointing on the main thread`);
      this.worker = null;
      this.autoCheckpoint();
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        try {
          p.resolve(p.fallback());
        } catch (e) {
          p.reject(e as Error);
        }
      }
    };
    this.worker.on("error", (e) => stopped(e.message));
    this.worker.on("exit", (code) => stopped(`exit ${code}`));
  }

  snapshot(threadId: ThreadId, window?: SnapshotWindow): Promise<ThreadSnapshot> {
    return this.ask({ op: "snapshot", threadId, window }, () => this.store.snapshot(threadId, window));
  }

  replay(after: number, threadId?: ThreadId, limit?: number, omitItems?: boolean): Promise<Replay> {
    return this.ask({ op: "replay", after, threadId, limit, omitItems }, () => this.store.replay(after, threadId, limit, omitItems));
  }

  /**
   * The backlog pruner's next snippets below `next` (store seqs of `item/delta` rows whose item completed later), found
   * on the worker so the main thread only deletes them by key. Fails when the worker is not running; the pruner then
   * scans on the main thread (`Store.pruneSnippetBacklog`).
   */
  snippets(next: number, limit: number): Promise<{ seqs: number[]; next: number }> {
    return this.ask({ op: "snippets", next, limit }, () => {
      throw new Error("the store reader is not running");
    });
  }

  /** Before the store closes: reads still on their way fail rather than wait for ever. */
  async close(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (w) this.autoCheckpoint();
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(new Error("the store reader closed"));
    }
    await w?.terminate();
  }

  private autoCheckpoint(): void {
    try {
      this.store.db.exec(`PRAGMA wal_autocheckpoint = ${AUTO_CHECKPOINT_PAGES}`);
    } catch {
      // The store is already closed; it checkpointed as it closed.
    }
  }

  private ask<T>(req: Ask, fallback: () => T): Promise<T> {
    if (!this.worker) {
      try {
        return Promise.resolve(fallback());
      } catch (e) {
        return Promise.reject(e as Error);
      }
    }
    const id = this.next++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, fallback });
    this.worker.postMessage({ ...req, id });
    return promise;
  }
}
