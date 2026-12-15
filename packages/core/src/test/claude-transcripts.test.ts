import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { addCall, matchRow, readTranscriptCalls, recoverClaudeUsage, transcriptCall, type TranscriptCall } from "../claude-transcripts.js";
import { Store } from "../store.js";

const line = (id: string, at: string, u: { input: number; read: number; write: number; output: number; thinking?: number }, model = "claude-fable-5-2") => JSON.stringify({
  type: "assistant", timestamp: at, requestId: `req_${id}`,
  message: { id, model, usage: { input_tokens: u.input, cache_read_input_tokens: u.read, cache_creation_input_tokens: u.write, output_tokens: u.output,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: u.write }, service_tier: "standard", inference_geo: "global", speed: "standard",
    ...(u.thinking !== undefined ? { output_tokens_details: { thinking_tokens: u.thinking } } : {}) } },
});

test("a logged assistant line becomes one call with Apollo's input convention; other lines are ignored", () => {
  const c = transcriptCall(line("m1", "2026-10-20T10:00:01Z", { input: 2, read: 900, write: 100, output: 50, thinking: 20 }), "s1")!;
  assert.deepEqual(c.usage, { model: "claude-fable-5-2", inputTokens: 1002, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 50, cacheWriteByTtl: { "5m": 0, "1h": 100 }, reasoningTokens: 20, serviceTier: "standard", speed: "standard", region: "global" });
  assert.equal(transcriptCall(JSON.stringify({ type: "user", message: { usage: {} } }), "s1"), null);
  assert.equal(transcriptCall("not json \"usage\"", "s1"), null);
  assert.equal(transcriptCall(line("m2", "2026-10-20T10:00:01Z", { input: 1, read: 0, write: 0, output: 1 }, "gpt-6"), "s1"), null, "only Claude calls");
  // A streamed message logged twice keeps its final output count.
  const byId = new Map<string, TranscriptCall>();
  addCall(byId, transcriptCall(line("m1", "2026-10-20T10:00:01Z", { input: 2, read: 900, write: 100, output: 1 }), "s1")!);
  addCall(byId, transcriptCall(line("m1", "2026-10-20T10:00:03Z", { input: 2, read: 900, write: 100, output: 50 }), "s1")!);
  assert.deepEqual([byId.size, byId.get("m1")!.usage.outputTokens, byId.get("m1")!.at], [1, 50, Date.parse("2026-10-20T10:00:01Z")]);
});

const call = (session: string, id: string, at: string, input: number, read: number): TranscriptCall => ({ session, id, at: Date.parse(at), usage: { model: "claude-opus-5-5", inputTokens: input, cacheReadTokens: read, cacheWriteTokens: 0, cacheWriteByTtl: { "5m": 0, "1h": 0 }, outputTokens: 10 } });

test("a row matches the one session whose calls in its window fit it exactly; otherwise it is skipped", () => {
  const calls = [
    call("a", "a1", "2026-10-20T10:00:05Z", 1000, 0), call("a", "a2", "2026-10-20T10:00:20Z", 2000, 1000),
    call("b", "b1", "2026-10-20T10:00:10Z", 2000, 1000),
    call("a", "a0", "2026-10-20T09:00:00Z", 500, 0),
  ];
  const row = { id: "r", started_at: "2026-10-20T10:00:00Z", ended_at: "2026-10-20T10:00:30Z", input_tokens: 2000, output_tokens: 10, cache_read_tokens: 1000, model_calls: null };
  assert.deepEqual(matchRow(row, calls), { skip: "ambiguous" }, "two sessions end on the same last call");
  const one = matchRow(row, calls.filter((c) => c.session === "a"));
  assert.deepEqual("calls" in one && one.calls.map((c) => c.id), ["a1", "a2"], "the whole loop in the window, not the earlier request");
  assert.deepEqual(matchRow({ ...row, input_tokens: 3000, model_calls: 2 }, calls), { calls: calls.slice(0, 2) }, "totals match by sum and count");
  assert.deepEqual(matchRow({ ...row, input_tokens: 9 }, calls), { skip: "no_match" });
  // The next request's first call, logged within the slack after this one ended, is not this request's.
  const next = [call("a", "a1", "2026-10-20T10:00:05Z", 1000, 0), call("a", "a2", "2026-10-20T10:00:20Z", 2000, 1000), call("a", "n1", "2026-10-20T10:00:33Z", 7000, 0)];
  const kept = matchRow(row, next);
  assert.deepEqual("calls" in kept && kept.calls.map((c) => c.id), ["a1", "a2"]);
  const totals = matchRow({ ...row, input_tokens: 3000, model_calls: 2 }, [call("a", "p0", "2026-10-20T09:59:59Z", 50, 0), ...next]);
  assert.deepEqual("calls" in totals && totals.calls.map((c) => c.id), ["a1", "a2"], "a run of exactly the counted calls, not the previous request's last");
  assert.deepEqual(matchRow({ ...row, ended_at: null }, calls), { skip: "no_window" });
});

test("recovery completes last-call rows and prices unpriced ones from the logs, writes only with apply, and never reuses a call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ct-"));
  try {
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "s1.jsonl"), [
      line("m1", "2026-10-20T10:00:05Z", { input: 2, read: 0, write: 1000, output: 30 }, "claude-opus-5-5"),
      line("m2", "2026-10-20T10:00:15Z", { input: 3, read: 1000, write: 200, output: 40 }, "claude-opus-5-5"),
      line("f1", "2026-11-20T10:00:05Z", { input: 5, read: 5000, write: 100, output: 60 }),
    ].join("\n"));
    const calls = await readTranscriptCalls(dir);
    assert.equal(calls.length, 3);
    const path = join(dir, "apollo.db");
    const store = new Store(path);
    store.recordUsage({ id: "old", threadId: null, source: "chat", model: "claude/opus", startedAt: "2026-10-20T10:00:00Z", endedAt: "2026-10-20T10:00:20Z", inputTokens: 1203, outputTokens: 40, cacheReadTokens: 1000 });
    store.recordUsage({ id: "fable", threadId: null, source: "chat", model: "claude/fable", startedAt: "2026-11-20T10:00:00Z", endedAt: "2026-11-20T10:00:10Z", inputTokens: 5105, outputTokens: 60, cacheReadTokens: 5000, detail: { cacheWriteTokens: 100, reasoningTokens: null, upstreamModels: ["claude-fable-5-2"], apiEstimateUsd: null, rateCards: [], estimateGap: "model" } });
    store.recordUsage({ id: "other", threadId: null, source: "chat", model: "claude/opus", startedAt: "2026-10-20T10:00:00Z", endedAt: "2026-10-20T10:00:20Z", inputTokens: 1203, outputTokens: 40, cacheReadTokens: 1000 });
    store.close();
    const db = new DatabaseSync(path);
    const dry = recoverClaudeUsage(db, calls, false);
    assert.deepEqual([dry.candidates, dry.recovered, dry.completed, dry.priced, dry.skipped], [3, 2, 1, 2, { no_match: 1 }], "the second identical row finds its calls already claimed");
    assert.equal((db.prepare("SELECT COUNT(recovered_from) AS n FROM usage_ledger_v1").get() as { n: number }).n, 0, "a dry run writes nothing");
    recoverClaudeUsage(db, calls, true);
    const old = db.prepare("SELECT input_tokens, output_tokens, model_calls, cache_write_tokens, recovered_from, api_estimate_usd FROM usage_ledger_v1 WHERE id = 'old'").get() as Record<string, number | string>;
    assert.deepEqual([old.input_tokens, old.output_tokens, old.model_calls, old.cache_write_tokens, old.recovered_from], [2205, 70, 2, 1200, "claude-code-transcripts"]);
    assert.ok(Math.abs((old.api_estimate_usd as number) - (5 * 4 + 1200 * 8 + 1000 * 0.2 + 70 * 20) / 1e6) < 1e-12);
    const fable = db.prepare("SELECT input_tokens, api_estimate_usd, api_estimate_gap FROM usage_ledger_v1 WHERE id = 'fable'").get() as Record<string, number | string | null>;
    assert.equal(fable.api_estimate_gap, null);
    assert.ok(Math.abs((fable.api_estimate_usd as number) - (5 * 8 + 100 * 16 + 5000 * 0.2 + 60 * 40) / 1e6) < 1e-12);
    db.close();
    const after = new Store(path);
    assert.equal(after.usageAnalytics("all").requestsRecovered, 2);
    after.close();
  } finally {
    // Windows holds a file an assertion left open; the failure, not the cleanup, is what should show.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ }
  }
});
