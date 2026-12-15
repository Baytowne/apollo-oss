import type { Item, ModelRequestItem, Thread, Turn } from "@apollo/protocol";

// Pure numbers for the status line and the subagent list, all from recorded data: nothing here estimates.

const requests = (items: readonly Item[]): ModelRequestItem[] => items.filter((i): i is ModelRequestItem => i.kind === "model_request");

/** Input plus output tokens of every provider request in the chat; null before any request reports either. */
export function tokenTotal(items: readonly Item[]): number | null {
  let total: number | null = null;
  for (const r of requests(items)) if (r.inputTokens !== null || r.outputTokens !== null) total = (total ?? 0) + (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
  return total;
}

/**
 * Output tokens per second of the latest finished request, timed from its first token; null without the timings.
 * Agent runtimes (Claude, Codex, Cursor) record a whole run, tools included, as one request: a span that contains any
 * tool call is not generation time, so it has no speed.
 */
export function tokenRate(items: readonly Item[]): number | null {
  const r = requests(items).findLast((x) => x.endedAt !== null);
  if (!r?.firstTokenAt || !r.endedAt || !r.outputTokens) return null;
  const from = Date.parse(r.firstTokenAt), to = Date.parse(r.endedAt);
  const toolInside = items.some((i) => i.kind === "tool_call" && i.startedAt !== null && Date.parse(i.startedAt) >= from && Date.parse(i.startedAt) < to);
  if (toolInside) return null;
  const secs = (to - from) / 1000;
  if (!(secs > 0) || !Number.isFinite(secs)) return null;
  const rate = r.outputTokens / secs;
  // A sub-second span can divide a small completion into an absurd figure; it is not a measured speed.
  return rate <= 2_000 ? rate : null;
}

/** Share of the latest reporting request's input served from cache, 0–100; null when it read nothing from cache. */
export function cacheHit(items: readonly Item[]): number | null {
  const r = requests(items).findLast((x) => x.inputTokens !== null && x.cacheReadTokens !== null);
  if (!r?.inputTokens || !r.cacheReadTokens) return null;
  return Math.min(100, (r.cacheReadTokens / r.inputTokens) * 100);
}

/** The request in flight, if the latest one has not ended. */
export function liveRequest(items: readonly Item[]): ModelRequestItem | null {
  const r = requests(items).at(-1);
  return r && r.endedAt === null ? r : null;
}

/** Wall time of every turn, a running one counted up to `now`. */
export function timeSpent(turns: readonly Turn[], now: number): number {
  let ms = 0;
  for (const t of turns) {
    const end = t.endedAt ? Date.parse(t.endedAt) : t.status === "running" ? now : null;
    if (end !== null) ms += Math.max(0, end - Date.parse(t.startedAt));
  }
  return ms;
}

/** Wall time of the latest turn: a running one up to `now`, otherwise the last one that ended; 0 before any. */
export function turnTime(turns: readonly Turn[], now: number): number {
  const t = turns.findLast((x) => x.status === "running") ?? turns.findLast((x) => x.endedAt !== null);
  if (!t) return 0;
  const end = t.endedAt ? Date.parse(t.endedAt) : now;
  return Math.max(0, end - Date.parse(t.startedAt));
}

export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

export const isActive = (t: Pick<Thread, "status">) => t.status === "running" || t.status === "waiting_approval";

/** OMP path segment: home folder as `~`, then the tail kept within `max` characters. */
export function shortPath(path: string, max = 40): string {
  const p = path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/, "~");
  return p.length <= max ? p : `…${p.slice(-(max - 1))}`;
}

/** Sum of the prices providers reported for this chat's requests, in USD; null when none reported a price. */
export function chatSpend(items: readonly Item[]): number | null {
  let total: number | null = null;
  for (const r of requests(items)) if (typeof r.costUsd === "number" && Number.isFinite(r.costUsd) && r.costUsd >= 0) total = (total ?? 0) + r.costUsd;
  return total;
}
