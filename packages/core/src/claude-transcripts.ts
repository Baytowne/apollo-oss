import { createReadStream, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import type { ModelCallUsage } from "@apollo/plugin-sdk";
import { usageDetail } from "./api-prices.js";

/**
 * Recovers Claude usage the ledger is missing from Claude Code's own session logs (`~/.claude/projects/<cwd>/*.jsonl`),
 * which keep every model call's usage as Claude returned it. Two kinds of ledger rows gain from it: requests recorded
 * before Apollo totalled Claude's own loop (their tokens are only the last call's), and requests whose calls were never
 * priced (a model the rate card did not have yet, such as Claude Fable 5.2). A row is changed only when exactly one
 * session's calls inside the request's time window match it token for token; anything else is left alone and counted.
 */

export const RECOVERED_FROM = "claude-code-transcripts";

export interface TranscriptCall {
  session: string;
  /** Claude's message id; a message logged over several lines is one call. */
  id: string;
  at: number;
  usage: ModelCallUsage;
}

/** One logged line's call, or null when it is not an assistant message with complete usage. */
export function transcriptCall(line: string, session: string): TranscriptCall | null {
  if (!line.includes('"usage"')) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  if (o.type !== "assistant") return null;
  const m = (o.message ?? {}) as Record<string, unknown>;
  const u = (m.usage ?? null) as Record<string, unknown> | null;
  const at = Date.parse(String(o.timestamp ?? ""));
  const id = typeof m.id === "string" && m.id ? m.id : typeof o.requestId === "string" ? o.requestId : "";
  if (!u || !id || !Number.isFinite(at) || typeof m.model !== "string" || !m.model.startsWith("claude-")) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const input = n(u.input_tokens), read = n(u.cache_read_input_tokens ?? 0), write = n(u.cache_creation_input_tokens ?? 0), output = n(u.output_tokens ?? 0);
  if (input === null || read === null || write === null || output === null) return null;
  const split = (u.cache_creation ?? null) as Record<string, unknown> | null;
  const m5 = n(split?.ephemeral_5m_input_tokens), h1 = n(split?.ephemeral_1h_input_tokens);
  const details = (u.output_tokens_details ?? null) as Record<string, unknown> | null;
  const thinking = n(details?.thinking_tokens);
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    session, id, at,
    usage: {
      model: m.model, inputTokens: input + read + write, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: output,
      ...(m5 !== null && h1 !== null && m5 + h1 === write ? { cacheWriteByTtl: { "5m": m5, "1h": h1 } } : {}),
      ...(thinking !== null ? { reasoningTokens: thinking } : {}),
      ...(text(u.service_tier) ? { serviceTier: text(u.service_tier) } : {}),
      ...(text(u.speed) ? { speed: text(u.speed) } : {}),
      ...(text(u.inference_geo) ? { region: text(u.inference_geo) } : {}),
    },
  };
}

/** Adds a call, keeping per message the line with the most output (later lines of a streamed message carry the final count). */
export function addCall(byId: Map<string, TranscriptCall>, c: TranscriptCall): void {
  const seen = byId.get(c.id);
  if (!seen || c.usage.outputTokens > seen.usage.outputTokens) byId.set(c.id, seen ? { ...c, at: Math.min(seen.at, c.at) } : c);
}

/** Every call in the session logs under `dir` (subfolders included) whose file changed at or after `since`. */
export async function readTranscriptCalls(dir: string, since = 0): Promise<TranscriptCall[]> {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl") && statSync(p).mtimeMs >= since) files.push(p);
    }
  };
  walk(dir);
  const byId = new Map<string, TranscriptCall>();
  for (const f of files) {
    const session = f.slice(dir.length + 1).replace(/\.jsonl$/, "");
    const lines = createInterface({ input: createReadStream(f, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      const c = transcriptCall(line, session);
      if (c) addCall(byId, c);
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

export interface LedgerClaudeRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  model_calls: number | null;
}

/** Calls logged this long before a request's start or after its end still belong to it (log writes lag the stream). */
const SLACK_BEFORE_MS = 2_000;
const SLACK_AFTER_MS = 15_000;

/**
 * The one session's calls that make up `row`, or why none can be chosen. A row that kept only its last call matches a
 * session whose last call in the window has the same input and cache reads; a row with its loop's totals matches a
 * session whose calls in the window sum to the same input and cache reads.
 */
export function matchRow(row: LedgerClaudeRow, calls: readonly TranscriptCall[]): { calls: TranscriptCall[] } | { skip: "no_match" | "ambiguous" | "no_window" } {
  const start = Date.parse(row.started_at);
  const end = row.ended_at ? Date.parse(row.ended_at) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || row.input_tokens === null) return { skip: "no_window" };
  const sessions = new Map<string, TranscriptCall[]>();
  for (const c of calls) {
    if (c.at < start - SLACK_BEFORE_MS || c.at > end + SLACK_AFTER_MS) continue;
    const list = sessions.get(c.session) ?? [];
    list.push(c);
    sessions.set(c.session, list);
  }
  const read = row.cache_read_tokens ?? 0;
  const runs: TranscriptCall[][] = [];
  for (const list of sessions.values()) {
    // The slack can take in the previous request's last call or the next one's first, so the request is a run of the
    // session's calls, not the whole window.
    let found: TranscriptCall[] | null = null;
    if (row.model_calls === null) {
      // Only the last call was kept: the run is every call logged from the request's start up to the call it kept
      // (a call is logged after its request starts, so nothing before the start belongs to it).
      for (let j = list.length - 1; j >= 0 && !found; j--) {
        const kept = list[j]!;
        if (kept.usage.inputTokens !== row.input_tokens || kept.usage.cacheReadTokens !== read) continue;
        const run = list.slice(0, j + 1).filter((c) => c.at >= start);
        found = run.length ? run : [kept];
      }
    } else {
      // The loop's totals were kept: a run of exactly that many calls summing to them.
      const n = row.model_calls;
      for (let i = 0; i + n <= list.length && !found; i++) {
        const run = list.slice(i, i + n);
        if (run.reduce((s, c) => s + c.usage.inputTokens, 0) === row.input_tokens && run.reduce((s, c) => s + c.usage.cacheReadTokens, 0) === read) found = run;
      }
    }
    if (found) runs.push(found);
  }
  if (runs.length === 1) return { calls: runs[0]! };
  return { skip: runs.length ? "ambiguous" : "no_match" };
}

export interface RecoveryReport {
  candidates: number;
  recovered: number;
  /** Of `recovered`: rows that had only their last call and now hold every call (their input grew). */
  completed: number;
  /** Of `recovered`: rows that gained an API-equivalent estimate. */
  priced: number;
  skipped: Record<string, number>;
  inputBefore: number;
  inputAfter: number;
  estimateAdded: number;
}

/**
 * Recovers what the logs can prove for the ledger's Claude rows that kept only their last call or have no estimate.
 * With `apply` false nothing is written. A recovered row keeps its id, chat and times; its tokens become the sum of
 * its calls, its detail and estimate are recomputed from them, and `recovered_from` names the logs.
 */
export function recoverClaudeUsage(db: DatabaseSync, calls: readonly TranscriptCall[], apply: boolean): RecoveryReport {
  const rows = db.prepare(`SELECT id, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, model_calls FROM usage_ledger_v1
    WHERE provider = 'claude' AND input_tokens IS NOT NULL AND recovered_from IS NULL AND (model_calls IS NULL OR api_estimate_usd IS NULL)
    ORDER BY started_at`).all() as unknown as LedgerClaudeRow[];
  const report: RecoveryReport = { candidates: rows.length, recovered: 0, completed: 0, priced: 0, skipped: {}, inputBefore: 0, inputAfter: 0, estimateAdded: 0 };
  const update = db.prepare(`UPDATE usage_ledger_v1 SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, model_calls = ?, cache_write_tokens = ?,
    reasoning_tokens = ?, upstream_models = ?, api_estimate_usd = ?, api_estimate_cards = ?, api_estimate_gap = ?, api_estimate_billed = ?, recovered_from = ? WHERE id = ?`);
  // One call can belong to only one request: a call claimed once is not offered to another row.
  const claimed = new Set<string>();
  const write = () => {
    for (const row of rows) {
      const m = matchRow(row, calls.filter((c) => !claimed.has(c.id)));
      if ("skip" in m) { report.skipped[m.skip] = (report.skipped[m.skip] ?? 0) + 1; continue; }
      const usage = m.calls.map((c) => c.usage);
      const sum = (k: "inputTokens" | "outputTokens" | "cacheReadTokens") => usage.reduce((s, u) => s + u[k], 0);
      const detail = usageDetail(usage, true, Date.parse(row.started_at));
      const before = row.input_tokens ?? 0;
      const after = sum("inputTokens");
      report.recovered++;
      if (after !== before) report.completed++;
      if (detail.apiEstimateUsd !== null) { report.priced++; report.estimateAdded += detail.apiEstimateUsd; }
      report.inputBefore += before;
      report.inputAfter += after;
      for (const c of m.calls) claimed.add(c.id);
      if (!apply) continue;
      update.run(after, sum("outputTokens"), sum("cacheReadTokens"), usage.length >= 2 ? usage.length : null, detail.cacheWriteTokens, detail.reasoningTokens,
        detail.upstreamModels.length ? detail.upstreamModels.join(",") : null, detail.apiEstimateUsd, detail.apiEstimateUsd !== null && detail.rateCards.length ? detail.rateCards.join(",") : null,
        detail.apiEstimateUsd !== null ? null : detail.estimateGap, detail.apiEstimateUsd !== null ? 0 : null, RECOVERED_FROM, row.id);
    }
  };
  if (apply) {
    db.exec("BEGIN IMMEDIATE");
    try { write(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  } else write();
  return report;
}
