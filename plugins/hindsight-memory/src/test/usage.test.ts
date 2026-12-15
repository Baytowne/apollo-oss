import assert from "node:assert/strict";
import { test } from "node:test";
import { createHindsightClient, type FetchLike } from "../hindsight.js";
import { hindsightUsage, USAGE_PAGE, usageRow } from "../usage.js";

const trace = (i: number, extra: Record<string, unknown> = {}) => ({
  id: `r${i}`, bank_id: "alex", operation: "retain", scope: "retain_extract_facts", provider: i % 2 ? "litellm" : "openai",
  model: i % 2 ? "anthropic/claude-haiku-4-5" : "claude-haiku", status: "success",
  started_at: new Date(Date.UTC(2026, 10, 5, 9, 0, i)).toISOString(), ended_at: new Date(Date.UTC(2026, 10, 5, 9, 0, i + 1)).toISOString(),
  input_tokens: 1000 + i, output_tokens: 10, cached_tokens: null, total_tokens: 1010 + i, input: "x".repeat(100), output: "y", error: null, llm_info: {}, metadata: {}, ...extra,
});

test("a trace row becomes a ledger row: model without its provider prefix, unreported counts null, failures carry their error", () => {
  assert.deepEqual(usageRow(trace(1)), {
    id: "r1", model: "hindsight/claude-haiku-4-5", operation: "retain", startedAt: "2026-11-05T09:00:01.000Z", endedAt: "2026-11-05T09:00:02.000Z",
    inputTokens: 1001, outputTokens: 10, cacheReadTokens: null, error: null,
  });
  assert.equal(usageRow(trace(2))!.model, "hindsight/claude-haiku");
  const failed = usageRow(trace(3, { status: "error", error: "HTTP 529", input_tokens: null, output_tokens: null }))!;
  assert.deepEqual([failed.error, failed.inputTokens, failed.outputTokens], ["HTTP 529", null, null]);
  assert.equal(usageRow(trace(4, { status: "error", error: null }))!.error, "Hindsight request error");
  assert.equal(usageRow(trace(5, { started_at: "not a date" })), null);
});

test("reads every page of the bank's trace since the cursor, with the API token, and reports a cut-short read", async () => {
  const all = Array.from({ length: USAGE_PAGE * 2 + 3 }, (_, i) => trace(i)).reverse();
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    urls.push(url);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer tok");
    const q = new URL(url).searchParams;
    const off = Number(q.get("offset"));
    const lim = Number(q.get("limit"));
    return new Response(JSON.stringify({ bank_id: "alex", total: all.length, limit: lim, offset: off, items: all.slice(off, off + lim) }), { status: 200 });
  };
  const client = createHindsightClient({ apiUrl: "http://127.0.0.1:8890", bankId: "alex" }, { HINDSIGHT_API_TOKEN: "tok" }, fetchImpl);
  const { rows, more } = await hindsightUsage(client, "2026-11-05T08:00:00.000Z");
  assert.equal(rows.length, all.length);
  assert.equal(more, false);
  assert.equal(urls.length, 3);
  assert.match(urls[0]!, /^http:\/\/127\.0\.0\.1:8890\/v1\/default\/banks\/alex\/llm-requests\?limit=25&offset=0&start_date=2026-11-05T08%3A00%3A00\.000Z$/);
  const cut = await hindsightUsage(client, null, USAGE_PAGE);
  assert.deepEqual([cut.rows.length, cut.more], [USAGE_PAGE, true]);
  assert.ok(!urls.at(-1)!.includes("start_date"), "no cursor reads everything Hindsight keeps");
});
