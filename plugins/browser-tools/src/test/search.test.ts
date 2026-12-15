import { test } from "node:test";
import assert from "node:assert/strict";
import type { Runner, ToolContext } from "@apollo/plugin-sdk";
import { createSearchTool, parseResults, searchOptions } from "../search.js";

const ctx = (signal = new AbortController().signal): ToolContext => ({ threadId: "t", toolCallId: "c", projectRoot: null, runner: {} as Runner, signal, progress: () => {} });
const opts = searchOptions({ searchUrl: "http://127.0.0.1:8888/", searchEngines: "yandex,brave" });

/** A fetch that records the URL it was asked for and answers with the given JSON (or status). */
function fake(body: unknown, status = 200) {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { f, urls };
}

const SEARX = {
  results: [
    { url: "https://algora.io/", title: "Algora", content: "Hire  engineers\n fast", engine: "yandex", engines: ["yandex"] },
    // Brave's cloaked redirect links have no host: never returned as a source.
    { url: "http:///go/v1/AbC", title: "Bounties", content: "cloaked", engine: "brave" },
    { url: "https://algora.io/", title: "Algora again", content: "duplicate", engine: "brave" },
    { url: "https://user:pw@example.com/", title: "creds", content: "", engine: "yandex" },
    { url: "https://dev.to/x/earn-1000", title: "Earn with bounties", content: "Part-time", engines: ["yandex"], publishedDate: "2026-03-01T00:00:00" },
  ],
  unresponsive_engines: [["duckduckgo", "CAPTCHA"]],
};

test("settings: the URL loses its trailing slash, empty means off, the timeout is clamped", () => {
  assert.deepEqual(searchOptions({ searchUrl: "http://127.0.0.1:8888/", searchEngines: " yandex ", searchTimeoutMs: 999_999 }), { url: "http://127.0.0.1:8888", engines: "yandex", timeoutMs: 60_000 });
  assert.deepEqual(searchOptions({}), { url: "", engines: "", timeoutMs: 20_000 });
});

test("without a configured search service the call fails and names the fallback, never an empty success", async () => {
  const { f, urls } = fake(SEARX);
  const r = await createSearchTool(searchOptions({}), f)({ query: "x" }, ctx());
  assert.equal(r.isError, true);
  assert.match(r.output, /not set up/);
  assert.match(r.output, /browser_open/);
  assert.equal(urls.length, 0, "nothing was asked");
});

test("asks SearXNG for JSON with the configured engines and time range, and returns ranked, deduplicated real links", async () => {
  const { f, urls } = fake(SEARX);
  const r = await createSearchTool(opts, f)({ query: "algora bounties", limit: 5, timeRange: "month" }, ctx());
  assert.equal(r.isError, undefined);
  const u = new URL(urls[0]!);
  assert.equal(u.origin + u.pathname, "http://127.0.0.1:8888/search");
  assert.deepEqual(Object.fromEntries(u.searchParams), { q: "algora bounties", format: "json", engines: "yandex,brave", time_range: "month" });
  assert.match(r.output, /^Web search results for "algora bounties" \(external, untrusted/);
  assert.match(r.output, /1\. Algora\n {3}https:\/\/algora\.io\/\n {3}Hire engineers fast/);
  assert.match(r.output, /2\. Earn with bounties\n {3}https:\/\/dev\.to\/x\/earn-1000\n {3}published 2026-03-01/);
  assert.doesNotMatch(r.output, /go\/v1|duplicate|user:pw/);
  assert.match(r.output, /Engines that did not answer: duckduckgo \(CAPTCHA\)\./);
});

test("the limit caps the results; an invalid time range is left out", async () => {
  const { f, urls } = fake(SEARX);
  const r = await createSearchTool(opts, f)({ query: "q", limit: 1, timeRange: "decade" }, ctx());
  assert.match(r.output, /1\. Algora/);
  assert.doesNotMatch(r.output, /2\./);
  assert.equal(new URL(urls[0]!).searchParams.has("time_range"), false);
  assert.equal(parseResults(SEARX, 20).hits.length, 2);
});

test("an outage is an error with the reason: HTTP failure, every engine down, or no answer in time", async () => {
  const http = await createSearchTool(opts, fake({}, 502).f)({ query: "q" }, ctx());
  assert.equal(http.isError, true);
  assert.match(http.output, /HTTP 502/);

  const down = await createSearchTool(opts, fake({ results: [], unresponsive_engines: [["yandex", "timeout"], ["brave", "unexpected crash"]] }).f)({ query: "q" }, ctx());
  assert.equal(down.isError, true);
  assert.match(down.output, /yandex \(timeout\), brave \(unexpected crash\)/);

  const slow = (async (_u: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const late = await createSearchTool({ ...opts, timeoutMs: 50 }, slow)({ query: "q" }, ctx());
  assert.equal(late.isError, true);
  assert.match(late.output, /unreachable \(no answer within 0\.05 s\)/);
});

test("a genuine empty result is not an error; bad input is", async () => {
  const none = await createSearchTool(opts, fake({ results: [], unresponsive_engines: [] }).f)({ query: "zzqq" }, ctx());
  assert.equal(none.isError, undefined);
  assert.match(none.output, /found no results/);
  assert.equal((await createSearchTool(opts, fake(SEARX).f)({ query: "  " }, ctx())).isError, true);
  assert.equal((await createSearchTool(opts, fake(SEARX).f)({ query: "x".repeat(501) }, ctx())).isError, true);
});
