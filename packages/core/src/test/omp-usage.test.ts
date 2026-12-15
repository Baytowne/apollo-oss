import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { callsFile, importOmpFiles, ompRows, readOmpCalls, writeLifetime, type OmpCall } from "../omp-usage.js";
import { Store } from "../store.js";

const msg = (id: string, at: string, message: Record<string, unknown>) => JSON.stringify({ type: "message", id, timestamp: at, message });
const user = (id: string, at: string) => msg(id, at, { role: "user", content: [{ type: "text", text: "secret prompt" }] });
const assistant = (id: string, at: string, provider: string, model: string, usage: Record<string, unknown>) =>
  msg(id, at, { role: "assistant", provider, model, content: [{ type: "text", text: "secret answer" }], usage });

test("OMP sessions become requests per user turn and provider, priced with Apollo's cards, never reading content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-omp-"));
  try {
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "s1.jsonl"), [
      JSON.stringify({ type: "session", id: "s1" }),
      user("u1", "2026-09-10T10:00:00Z"),
      // Failed before the model: no tokens, skipped.
      assistant("e1", "2026-09-10T10:00:01Z", "opencode-go", "kimi-k2.7-code", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      // Claude writes priced by OMP at 2x input: a one-hour cache write.
      assistant("c1", "2026-09-10T10:00:05Z", "anthropic", "claude-opus-5-5", { input: 100, output: 50, cacheRead: 0, cacheWrite: 1000, cost: { input: 0.0004, cacheWrite: 0.008, output: 0.001 } }),
      assistant("c2", "2026-09-10T10:00:09Z", "anthropic", "claude-opus-5-5", { input: 10, output: 20, cacheRead: 1000, cacheWrite: 0, cost: { input: 0.00004 } }),
      // Same turn, another provider: its own request.
      assistant("x1", "2026-09-10T10:00:12Z", "openai-codex", "gpt-6-luna", { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoningTokens: 40 }),
      user("u2", "2026-09-10T10:05:00Z"),
      assistant("g1", "2026-09-10T10:05:03Z", "google-antigravity", "gemini-3.8-flash", { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }),
    ].join("\n"));
    // A fork (made at a user message) repeats the parent's whole first turn.
    writeFileSync(join(dir, "proj", "s1-fork.jsonl"), [user("u1", "2026-09-10T10:00:00Z"),
      assistant("c1", "2026-09-10T10:00:05Z", "anthropic", "claude-opus-5-5", { input: 100, output: 50, cacheRead: 0, cacheWrite: 1000, cost: { input: 0.0004, cacheWrite: 0.008, output: 0.001 } }),
      assistant("c2", "2026-09-10T10:00:09Z", "anthropic", "claude-opus-5-5", { input: 10, output: 20, cacheRead: 1000, cacheWrite: 0, cost: { input: 0.00004 } }),
      assistant("x1", "2026-09-10T10:00:12Z", "openai-codex", "gpt-6-luna", { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoningTokens: 40 })].join("\n"));
    const calls = await readOmpCalls(dir);
    assert.equal(calls.length, 7);
    assert.ok(!callsFile(calls).includes("secret"), "only counts leave the session files");
    assert.equal(writeLifetime(calls.find((c) => c.id === "c1")!), "1h");

    const rows = ompRows(calls, "pc");
    assert.equal(rows.length, 3, "the fork's copy of the first turn is counted once");
    const [claude, codex, gemini] = rows.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    assert.deepEqual([claude!.provider, claude!.source, claude!.model, claude!.modelCalls, claude!.inputTokens, claude!.cacheReadTokens, claude!.cacheWriteTokens, claude!.outputTokens],
      ["claude", "omp", "claude/claude-opus-5-5", 2, 2110, 1000, 1000, 70]);
    assert.ok(Math.abs(claude!.apiEstimateUsd! - (110 * 4 + 1000 * 8 + 1000 * 0.2 + 70 * 20) / 1e6) < 1e-12);
    assert.deepEqual([codex!.provider, codex!.reasoningTokens, codex!.apiEstimateGap, codex!.apiEstimateBilled], ["codex", 40, null, 0]);
    assert.deepEqual([gemini!.provider, gemini!.apiEstimateUsd, gemini!.apiEstimateGap], ["antigravity", null, "model"]);
    assert.ok(rows.every((r) => r.recoveredFrom === "omp-sessions-pc" && r.id.startsWith("omp-pc-")));
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  }
});

test("a Claude write OMP priced at neither lifetime's rate stays unpriced; DeepSeek on its own key is pay-per-use", () => {
  const base: OmpCall = { file: "f", turn: 1, id: "a", at: Date.parse("2026-12-08T02:30:00Z"), provider: "anthropic", model: "claude-opus-5-5", input: 0, cacheRead: 0, cacheWrite: 10, output: 1, reasoning: null, inputRate: null, writeRate: 7 };
  assert.equal(writeLifetime(base), null);
  assert.equal(writeLifetime({ ...base, writeRate: 5 }), "5m", "against the card when OMP priced no ordinary input");
  assert.equal(ompRows([base], "pc")[0]!.apiEstimateGap, "cache_write_lifetime");
  const ds = ompRows([{ ...base, provider: "deepseek", model: "deepseek-v4-flash", cacheWrite: 0, input: 1000, writeRate: null }], "pc")[0]!;
  assert.deepEqual([ds.provider, ds.apiEstimateBilled, ds.apiEstimateCards], ["deepseek", 1, "deepseek-api-2026-12-10"]);
});

test("the core imports waiting call files once, and a second import adds nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-omp-import-"));
  try {
    const call: OmpCall = { file: "p/s.jsonl", turn: 1, id: "c1", at: Date.parse("2026-09-10T10:00:05Z"), provider: "openai-codex", model: "gpt-6-luna", input: 1000, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: null, inputRate: null, writeRate: null };
    writeFileSync(join(dir, "pc.omp-calls.jsonl"), callsFile([call]));
    const store = new Store(":memory:");
    assert.deepEqual(importOmpFiles(store, dir), { files: 1, added: 1 });
    assert.ok(existsSync(join(dir, "pc.omp-calls.jsonl.imported")));
    writeFileSync(join(dir, "pc.omp-calls.jsonl"), callsFile([call]));
    assert.deepEqual(importOmpFiles(store, dir), { files: 1, added: 0 });
    const r = store.usageAnalytics("all");
    assert.deepEqual([r.requests, r.requestsRecovered, r.sources.map((s) => s.source), r.chats], [1, 1, ["omp"], []]);
    assert.deepEqual(importOmpFiles(store, join(dir, "missing")), { files: 0, added: 0 });
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  }
});
