// One-time cleanup of the streaming snippets (`item/delta`) the log kept before completions dropped them (store.ts
// appendEvent). They were most of the log's rows; every reader already ignores them once their item completes. The
// reader worker finds them, going down the log (store-reader.ts `snippets`); the main thread only deletes those rows by
// key, a small transaction at a time with a pause between, so it never holds the core for long. Without the worker the
// main thread scans in small steps itself (`Store.pruneSnippetBacklog`). The next start continues where it stopped.
// Rows are deleted only: the file keeps its size until it is compacted with the core stopped
// (infra/apollo/deploy/apollo-db-compact.mjs).
import type { Store } from "./store.js";
import type { StoreReader } from "./store-reader.js";

/** Snippets deleted per step when the worker finds them: deleting by key costs a few milliseconds. */
const BATCH = 500;
const STEP_PAUSE_MS = 30;
/**
 * Without the worker: each step aims to hold the main thread about this long, and the span of seqs it reads grows or
 * shrinks to fit. Reading rows on the main thread waits on the disk whenever the page cache is short, so it is the
 * slower path.
 */
const STEP_BUDGET_MS = 8;
const FIRST_SPAN = 64;
const MAX_SPAN = 512;

export function startDeltaPruner(store: Store, log: (message: string) => void, opts: { reader?: StoreReader; delayMs?: number; pauseMs?: number } = {}): () => void {
  let reader = opts.reader ?? null;
  let span = FIRST_SPAN;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deleted = 0;
  let steps = 0;
  let slowest = 0;
  let reported = -1;
  const started = Date.now();
  const step = async () => {
    timer = null;
    if (stopped) return;
    const state = store.snippetBacklog();
    let r: { done: boolean; next: number; from: number; deleted: number } | null = null;
    let ms = 0;
    try {
      if (reader && state) {
        try {
          const found = await reader.snippets(state.next, BATCH);
          if (stopped) return;
          const t0 = performance.now();
          const n = store.deleteSnippets(found.seqs, found.next, state.from);
          ms = performance.now() - t0;
          r = { done: found.next <= 0, next: found.next, from: state.from, deleted: n };
        } catch (e) {
          if (stopped) return;
          log(`snippet cleanup continues on the main thread: ${(e as Error).message}`);
          reader = null;
        }
      }
      if (!r) {
        const t0 = performance.now();
        r = store.pruneSnippetBacklog(span);
        ms = performance.now() - t0;
        if (ms > STEP_BUDGET_MS) span = Math.max(16, Math.floor(span / 2));
        else if (ms < STEP_BUDGET_MS / 2) span = Math.min(MAX_SPAN, span * 2);
      }
    } catch (e) {
      // Nothing is lost by stopping: the next start resumes from the last finished step.
      log(`snippet cleanup paused until the next start: ${(e as Error).message}`);
      return;
    }
    steps++;
    deleted += r.deleted;
    slowest = Math.max(slowest, ms);
    if (r.done) {
      if (steps > 1 || r.deleted) log(`snippet cleanup done: ${deleted} rows deleted in ${steps} steps over ${Math.round((Date.now() - started) / 1000)} s (slowest step on the main thread ${Math.round(slowest)} ms)`);
      return;
    }
    // A few progress lines, by how much of the log is behind it.
    const quarter = r.from > 0 ? Math.floor((4 * (r.from - r.next)) / r.from) : 0;
    if (quarter !== reported) {
      if (reported >= 0 || steps === 1) log(`snippet cleanup: ${quarter * 25}% of the log done, ${deleted} rows deleted so far (seq ${r.next} of ${r.from}, slowest step ${Math.round(slowest)} ms)`);
      reported = quarter;
    }
    timer = setTimeout(() => void step(), opts.pauseMs ?? STEP_PAUSE_MS);
    timer.unref?.();
  };
  // Started after the core has settled in, so it never competes with start-up work.
  timer = setTimeout(() => void step(), opts.delayMs ?? 60_000);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/**
 * One-time gentle background cleanup of historical DB bloat (completed non-model_request duplicate rows in `items` and
 * pre-compaction oversized `diff` blocks in `events`). Each step holds the main thread for a few milliseconds and
 * pauses between steps; resumes cleanly after a restart.
 */
export function startBloatPruner(
  store: Store,
  log: (message: string) => void,
  opts: { delayMs?: number; pauseMs?: number; itemBatch?: number; diffSpan?: number; maxDiffs?: number } = {},
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let steps = 0;
  let slowest = 0;
  const started = Date.now();
  const step = () => {
    timer = null;
    if (stopped) return;
    if (!store.bloatBacklog()) return;
    let r: ReturnType<Store["pruneBloatStep"]>;
    let ms = 0;
    try {
      const t0 = performance.now();
      r = store.pruneBloatStep({ itemBatch: opts.itemBatch, diffSpan: opts.diffSpan, maxDiffs: opts.maxDiffs });
      ms = performance.now() - t0;
    } catch (e) {
      log(`db bloat cleanup paused until the next start: ${(e as Error).message}`);
      return;
    }
    steps++;
    slowest = Math.max(slowest, ms);
    if (r.done) {
      if (r.totalItemsDeleted || r.totalDiffsCompacted) {
        log(
          `db bloat cleanup done: ${r.totalItemsDeleted} duplicate item rows deleted, ${r.totalDiffsCompacted} oversized diffs compacted in ${steps} steps over ${Math.round((Date.now() - started) / 1000)} s (slowest step ${Math.round(slowest)} ms)`,
        );
      }
      return;
    }
    timer = setTimeout(step, opts.pauseMs ?? STEP_PAUSE_MS);
    timer.unref?.();
  };
  timer = setTimeout(step, opts.delayMs ?? 90_000);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
