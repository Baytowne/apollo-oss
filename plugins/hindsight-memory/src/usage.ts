import type { HindsightClient } from "./hindsight.js";
import { isObject, itemsOf, str } from "./hindsight.js";

/**
 * One model request Hindsight made, from its own LLM request trace (`/llm-requests`): every call it makes, through any
 * provider, success or failure, with the token counts the provider reported. Hindsight keeps the trace for a day by
 * default (HINDSIGHT_API_LLM_TRACE_RETENTION_DAYS), so the core reads it more often than that.
 */
export interface HindsightUsageRow {
  /** Hindsight's trace id: stable, so reading a row twice records it once. */
  id: string;
  /** `hindsight/<model as Hindsight called it>`, provider prefix dropped (`hindsight/claude-haiku-4-5`). */
  model: string;
  /** retain, reflect, consolidation, refresh_mental_model… */
  operation: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Unreported counts are null, never 0. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** Null for a success. */
  error: string | null;
}

/** Rows per page: each trace row carries its prompt and output (up to ~50k characters each), so pages stay small. */
export const USAGE_PAGE = 25;
/** Most rows one read returns; the next read continues from the newest it saw. */
export const USAGE_MAX_ROWS = 5_000;

const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

export function usageRow(item: Record<string, unknown>): HindsightUsageRow | null {
  const id = str(item.id);
  const startedAt = str(item.started_at);
  if (!id || !startedAt || !Number.isFinite(Date.parse(startedAt))) return null;
  const model = (str(item.model) ?? "unknown").replace(/^[a-z0-9_-]+\//i, "");
  const failed = str(item.status) !== "success";
  return {
    id,
    model: `hindsight/${model}`,
    operation: str(item.operation) ?? null,
    startedAt,
    endedAt: str(item.ended_at) ?? null,
    inputTokens: count(item.input_tokens),
    outputTokens: count(item.output_tokens),
    cacheReadTokens: count(item.cached_tokens),
    error: failed ? (str(item.error) ?? `Hindsight request ${str(item.status) ?? "failed"}`).slice(0, 500) : null,
  };
}

/**
 * Hindsight's model requests that started at or after `since` (every request it still keeps when null), newest first.
 * Paged by offset over a newest-first list: a request that lands while paging shifts the rest down, so a row may come
 * twice (the core records it once) but none is skipped. `more` says the cap cut the read short.
 */
export async function hindsightUsage(client: HindsightClient, since: string | null, maxRows = USAGE_MAX_ROWS): Promise<{ rows: HindsightUsageRow[]; more: boolean }> {
  const rows: HindsightUsageRow[] = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < maxRows; offset += USAGE_PAGE) {
    const q = new URLSearchParams({ limit: String(USAGE_PAGE), offset: String(offset) });
    if (since) q.set("start_date", since);
    const data = await client.request("usage", `/llm-requests?${q}`);
    const page = itemsOf(data, ["items"]);
    for (const item of page) {
      const row = usageRow(item);
      if (row && !seen.has(row.id)) {
        seen.add(row.id);
        rows.push(row);
      }
    }
    const total = isObject(data) && typeof data.total === "number" ? data.total : null;
    if (page.length < USAGE_PAGE || (total !== null && offset + USAGE_PAGE >= total)) return { rows, more: false };
  }
  return { rows, more: true };
}
