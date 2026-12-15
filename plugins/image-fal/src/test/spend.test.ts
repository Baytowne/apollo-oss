import { test } from "node:test";
import assert from "node:assert/strict";
import { readFalSpend } from "../spend.js";

test("fal's own usage records are summed by UTC day across pages, sent with the key and read-only", async () => {
  const calls: { url: string; auth: string | undefined; method: string | undefined }[] = [];
  const pages = [
    { time_series: [{ bucket: "2026-11-18T00:00:00+00:00", results: [{ endpoint_id: "a", cost: 0.28, currency: "USD" }, { endpoint_id: "b", cost: 0.15, currency: "USD" }] }, { bucket: "2026-11-19T00:00:00+00:00", results: [] }], has_more: true, next_cursor: "p2" },
    { time_series: [{ bucket: "2026-11-19T00:00:00+00:00", results: [{ endpoint_id: "c", cost: 51.2 }, { endpoint_id: "d", cost: 3, currency: "EUR" }] }], has_more: false, next_cursor: null },
  ];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), auth: (init?.headers as Record<string, string>).authorization, method: init?.method });
    return Response.json(pages[calls.length - 1]);
  }) as typeof fetch;
  const r = await readFalSpend("https://api.fal.ai/v1", "k", 30, fetchImpl, Date.parse("2026-12-10T12:00:00Z"));
  assert.deepEqual(Object.keys(r.days).sort(), ["2026-11-18", "2026-11-19"]);
  assert.ok(Math.abs(r.days["2026-11-18"]! - 0.43) < 1e-12);
  assert.equal(r.days["2026-11-19"], 51.2, "another currency is not added as dollars");
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.url, /^https:\/\/api\.fal\.ai\/v1\/models\/usage\?start=2026-11-10T00%3A00%3A00Z&end=2026-12-11T00%3A00%3A00Z&timeframe=day&expand=time_series$/);
  assert.match(calls[1]!.url, /cursor=p2/);
  assert.deepEqual([calls[0]!.auth, calls[0]!.method], ["Key k", undefined]);
  await assert.rejects(readFalSpend("https://api.fal.ai/v1", "k", 30, (async () => new Response("no", { status: 403 })) as typeof fetch), /HTTP 403/);
});
