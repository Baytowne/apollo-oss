import { randomUUID } from "node:crypto";
import type { Provider, ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import type { ModelRunUsage, UsageSource } from "@apollo/protocol";
import type { Store } from "./store.js";
import { usageDetail } from "./api-prices.js";

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const MAX_PROVIDER_ERROR_LEN = 200;

/**
 * Sanitise a provider error message for storage/status: collapse whitespace, strip anything after "Bearer"
 * and any 20+ char base64/hex or token-like runs, cap at 200 chars, and fall back to `fallback` when empty.
 */
export function sanitiseProviderError(raw: unknown, fallback = "provider error"): string {
  const text = raw == null ? "" : typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw);
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;
  const cleaned = collapsed
    .replace(/\bBearer\b[\s:=]*.*/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk|gh[pousr]|xox[baprs]|ya29|AIza|eyJ)[A-Za-z0-9_.+/=-]{12,}/g, "[redacted]")
    .replace(/[0-9a-fA-F]{20,}/g, "[redacted]")
    .replace(/[A-Za-z0-9+]{20,}={0,2}/g, "[redacted]")
    .replace(/(?=[A-Za-z0-9+/]*[0-9+])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])[A-Za-z0-9+/]{20,}={0,2}/g, "[redacted]")
    .replace(/(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_PROVIDER_ERROR_LEN ? cleaned.slice(0, MAX_PROVIDER_ERROR_LEN).trimEnd() : cleaned;
}

function tzParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour) % 24,
      minute: Number(parts.minute),
      second: Number(parts.second),
    };
  } catch {
    return null;
  }
}

function zonedWallToUtcMs(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number | null {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const p1 = tzParts(utcGuess, timeZone);
  if (!p1) return null;
  const off1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second) - utcGuess;
  const candidate = utcGuess - off1;
  const p2 = tzParts(candidate, timeZone);
  if (!p2) return null;
  const off2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second) - candidate;
  return utcGuess - off2;
}

/**
 * Parse a reset timestamp from either ISO ("resets 2026-11-16T09:00:00.000Z") or prose ("resets 3am (America/Chicago)")
 * into a UTC ISO-8601 string, or null when the message does not name a parseable reset time.
 */
export function parseLimitResetAt(message: string | null | undefined, now = Date.now()): string | null {
  if (!message) return null;
  const iso = message.match(/\bresets(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (iso) {
    const parsed = Date.parse(iso[1]);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  // Relative reset window, e.g. "resets in 1h 41m" (OpenCode Go) or "Resets in 39m48s" (quota errors).
  const rel = message.match(/\bresets\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])\s*)+)/i);
  if (rel) {
    let deltaMs = 0;
    for (const part of rel[1].matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])/gi)) {
      const n = Number(part[1]);
      const u = part[2].toLowerCase()[0];
      if (!Number.isFinite(n)) continue;
      if (u === "d") deltaMs += n * 86_400_000;
      else if (u === "h") deltaMs += n * 3_600_000;
      else if (u === "m") deltaMs += n * 60_000;
      else if (u === "s") deltaMs += n * 1_000;
    }
    if (deltaMs > 0) return new Date(now + deltaMs).toISOString();
  }
  const prose = message.match(/\bresets(?:\s+at)?\s+(?:([A-Za-z]{3,9}\s+\d{1,2})(?:,?\s+at|,)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i);
  if (!prose) return null;
  const [, datePart, hourStr, minStr, ampm, tzRaw] = prose;
  const hour12 = Number(hourStr);
  const minute = minStr ? Number(minStr) : 0;
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const hour24 = ampm.toLowerCase() === "am" ? (hour12 === 12 ? 0 : hour12) : (hour12 === 12 ? 12 : hour12 + 12);
  const timeZone = (tzRaw?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC").trim();
  const cur = tzParts(now, timeZone);
  if (!cur) return null;

  let targetYear = cur.year;
  let targetMonth = cur.month;
  let targetDay = cur.day;
  if (datePart) {
    const dm = datePart.trim().match(/^([A-Za-z]+)\s+(\d{1,2})$/);
    if (!dm) return null;
    const m = MONTHS[dm[1].toLowerCase()];
    const d = Number(dm[2]);
    if (!m || !Number.isInteger(d) || d < 1 || d > 31) return null;
    targetMonth = m;
    targetDay = d;
    const candidateMs = zonedWallToUtcMs(targetYear, targetMonth, targetDay, hour24, minute, timeZone);
    if (candidateMs !== null && candidateMs < now - 180 * 86_400_000) targetYear += 1;
  } else if (hour24 * 60 + minute <= cur.hour * 60 + cur.minute) {
    const next = new Date(Date.UTC(cur.year, cur.month - 1, cur.day + 1));
    targetYear = next.getUTCFullYear();
    targetMonth = next.getUTCMonth() + 1;
    targetDay = next.getUTCDate();
  }
  const utcMs = zonedWallToUtcMs(targetYear, targetMonth, targetDay, hour24, minute, timeZone);
  return utcMs !== null && Number.isFinite(utcMs) ? new Date(utcMs).toISOString() : null;
}

const QUOTA_MESSAGE_RE = /\b(?:usage[- ]limit|plan[- ]limit|hit (?:your|the) limit|out of (?:usage|extra) (?:credits|usage)|quota(?: exceeded| exhausted| reached)?|insufficient_quota|spend guard|plan allowance|exhausted your capacity)\b/i;
const LIMIT_CONTEXT_RE = /\b(?:limit|quota|credits?|capacity|allowance)\b/i;

/**
 * Extract structured quota state (`limitKind` and `limitResetAt`) from a failure message and optional provider code.
 */
export function parseQuotaLimit(
  message: string | null | undefined,
  opts?: { code?: string | null; now?: number },
): { limitKind: "quota" | null; limitResetAt: string | null } {
  if (!message && opts?.code !== "usage_limit") return { limitKind: null, limitResetAt: null };
  const resetAt = parseLimitResetAt(message, opts?.now);
  const isQuota =
    opts?.code === "usage_limit" ||
    Boolean(message && (QUOTA_MESSAGE_RE.test(message) || (resetAt !== null && LIMIT_CONTEXT_RE.test(message))));
  if (!isQuota) return { limitKind: null, limitResetAt: null };
  return { limitKind: "quota", limitResetAt: resetAt };
}

/**
 * A provider's total over its own loop of model calls, when it is one: at least two calls and every count a finite,
 * non-negative number. Anything else is dropped, so the request keeps only what its fields reported.
 */
export function runUsage(v: unknown): ModelRunUsage | null {
  if (!v || typeof v !== "object") return null;
  const { modelCalls, inputTokens, outputTokens, cacheReadTokens } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!(typeof modelCalls === "number" && Number.isSafeInteger(modelCalls) && modelCalls >= 2) || !ok(inputTokens) || !ok(outputTokens) || !ok(cacheReadTokens)) return null;
  return { modelCalls, inputTokens, outputTokens, cacheReadTokens };
}

function containedThread(store: Store, threadId: string): boolean {
  try {
    return store.getThread(threadId)?.contained_v1?.on === true;
  } catch {
    return false; // a closed store (shutdown): the request is not sent anyway
  }
}

/**
 * A provider whose every request is written to the usage ledger when it ends, for the core's side requests
 * (compaction, advisor, /btw, titles) that leave no `model_request` item. Events pass through unchanged; usage is only
 * what the provider's `done` event reported.
 */
export function meteredProvider(provider: Provider, store: Store, ctx: { threadId: string | null; source: UsageSource }): Provider {
  return {
    listModels: () => provider.listModels(),
    ...(provider.toolResult ? { toolResult: provider.toolResult.bind(provider) } : {}),
    async *stream(original: ProviderRequest): AsyncGenerator<ProviderEvent> {
      // A contained chat's side requests (compaction, titles, /btw, advisor, stop checks, image descriptions) are
      // contained too: the provider offers none of its own tools for them either.
      const req = !original.contained && ctx.threadId && containedThread(store, ctx.threadId) ? { ...original, contained: true } : original;
      const startedAt = new Date().toISOString();
      let usage: Extract<ProviderEvent, { type: "done" }>["usage"] | undefined;
      let rawError: string | null = null;
      let errorCode: string | null = null;
      try {
        for await (const ev of provider.stream(req)) {
          // A running total (`usage`) counts until `done` reports the whole request.
          if ((ev.type === "done" || ev.type === "usage") && ev.usage) usage = ev.usage;
          if (ev.type === "error") {
            rawError = ev.message || "provider error";
            errorCode = ev.code ?? null;
          }
          yield ev;
        }
      } catch (e) {
        rawError = (e instanceof Error ? e.message : String(e)) || "provider error";
        throw e;
      } finally {
        if (req.signal?.aborted && !rawError) rawError = "aborted";
        try {
          const loop = runUsage(usage?.run);
          const detail = usageDetail(usage?.calls, usage !== undefined, Date.parse(startedAt));
          const error = rawError ? sanitiseProviderError(rawError) : null;
          const quota = rawError ? parseQuotaLimit(rawError, { code: errorCode, now: Date.parse(startedAt) }) : { limitKind: null, limitResetAt: null };
          store.recordUsage({
            id: randomUUID(), threadId: ctx.threadId, source: ctx.source, model: req.model, startedAt, endedAt: new Date().toISOString(),
            inputTokens: loop?.inputTokens ?? usage?.inputTokens ?? null, outputTokens: loop?.outputTokens ?? usage?.outputTokens ?? null,
            cacheReadTokens: loop?.cacheReadTokens ?? usage?.cacheReadTokens ?? null, modelCalls: loop?.modelCalls ?? null,
            costUsd: usage?.costUsd ?? null,
            error, errorCode, limitKind: quota.limitKind, limitResetAt: quota.limitResetAt, detail,
          });
        } catch {
          // A closed store (shutdown) must not turn a finished side request into a failure.
        }
      }
    },
  };
}
