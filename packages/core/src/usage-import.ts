import type { PluginHandle } from "@apollo/plugin-sdk";
import type { Store } from "./store.js";

/** Plugin RPC that reports model requests a plugin's own service made outside Apollo's providers (hindsight-memory). */
export const MEMORY_USAGE_RPC = "usage/requests";
/** Rows are read again from this long before the newest one seen, so a request that finished late is not missed. */
export const IMPORT_OVERLAP_MS = 15 * 60_000;

interface ImportedRow {
  id: string;
  model: string;
  startedAt: string;
  endedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  error: string | null;
}

const cursorKey = (pluginId: string) => `usageImport_v1:${pluginId}`;

function rowsOf(value: unknown): { rows: ImportedRow[]; more: boolean } | null {
  if (typeof value !== "object" || value === null || !Array.isArray((value as { rows?: unknown }).rows)) return null;
  const rows = ((value as { rows: unknown[] }).rows).filter((r): r is ImportedRow => {
    const o = r as Partial<ImportedRow> | null;
    return !!o && typeof o.id === "string" && !!o.id && typeof o.model === "string" && !!o.model && typeof o.startedAt === "string";
  });
  return { rows, more: (value as { more?: unknown }).more === true };
}

/**
 * Copies the memory plugin's own model requests (Hindsight's retain, reflect and consolidation calls) into the usage
 * ledger as source `memory`, so analytics counts them with everything Apollo sent. Each row keeps the plugin's id, so a
 * row read twice is recorded once. Returns how many rows were read; 0 when no memory plugin reports usage.
 */
export async function importMemoryUsage(store: Store, memory: PluginHandle | null): Promise<number> {
  if (!memory) return 0;
  const key = cursorKey(memory.manifest.id);
  const last = store.getKv(key);
  const since = last && Number.isFinite(Date.parse(last)) ? new Date(Date.parse(last) - IMPORT_OVERLAP_MS).toISOString() : null;
  let result: unknown;
  try {
    result = await memory.callRpc(MEMORY_USAGE_RPC, { since });
  } catch (e) {
    // An older build without the RPC reports nothing; anything else is a real failure for the caller to log.
    if (/unknown rpc/.test((e as Error).message)) return 0;
    throw e;
  }
  const read = rowsOf(result);
  if (!read) throw new Error(`${memory.manifest.id} returned no usage rows`);
  let newest = last && Number.isFinite(Date.parse(last)) ? Date.parse(last) : null;
  for (const r of read.rows) {
    store.recordUsage({
      id: `${memory.manifest.id}:${r.id}`, threadId: null, source: "memory", model: r.model, startedAt: r.startedAt, endedAt: r.endedAt,
      inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, error: r.error,
      // No per-call price detail comes with these: the reason analytics gives for no estimate, not "recorded before".
      detail: { cacheWriteTokens: null, reasoningTokens: null, upstreamModels: [], apiEstimateUsd: null, rateCards: [], estimateGap: r.inputTokens === null && r.outputTokens === null ? "no_usage" : "provider" },
    });
    const at = Date.parse(r.startedAt);
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
  }
  if (newest !== null) store.setKv(key, new Date(newest).toISOString());
  // Newest first, so a read the plugin cut short missed only its oldest rows: say so rather than pass it off as complete.
  if (read.more) throw new Error(`${memory.manifest.id} reported more requests than one read takes; ${read.rows.length} newest recorded, older ones skipped`);
  return read.rows.length;
}
