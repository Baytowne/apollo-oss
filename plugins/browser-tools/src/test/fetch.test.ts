import { test } from "node:test";
import assert from "node:assert/strict";
import type { Runner, ToolContext } from "@apollo/plugin-sdk";
import { createFetchTool, extractHtml } from "../fetch.js";
import { createSearchTool, searchOptions } from "../search.js";

const ctx = (signal = new AbortController().signal): ToolContext => ({
  threadId: "t", toolCallId: "c", projectRoot: null, runner: {} as Runner, signal, progress: () => {},
});

test("web_fetch extracts readable HTML text, prefers main/article, strips scripts, and paginates with offset", async () => {
  const longBody = "Verified finding paragraph. ".repeat(30);
  const html = `<!doctype html><html><head><title>ATSB &amp; MH370 Report</title><style>.x{color:red}</style></head>
    <body><nav>Home About Contact</nav>
    <main><h1>Key Findings</h1><p>${longBody}</p><ul><li>Arc at 35&#176;S</li><li><a href="/data.csv">Raw CSV</a></li></ul></main>
    <script>console.log("ignore me")</script></body></html>`;
  const fakeFetch = (async () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as typeof fetch;
  const tool = createFetchTool(fakeFetch);

  const page1 = await tool({ url: "https://example.org/report", maxChars: 120 }, ctx());
  assert.equal(page1.isError, undefined);
  assert.match(page1.output, /title: ATSB & MH370 Report/);
  assert.match(page1.output, /# Key Findings/);
  assert.doesNotMatch(page1.output, /ignore me|color:red|Home About/);
  assert.match(page1.output, /call web_fetch with offset=120/);

  const page2 = await tool({ url: "https://example.org/report", offset: 120, maxChars: 2000 }, ctx());
  assert.equal(page2.isError, undefined);
  assert.match(page2.output, /Arc at 35°S/);

  const links = await tool({ url: "https://example.org/report", format: "links" }, ctx());
  assert.equal(links.isError, undefined);
  assert.match(links.output, /Raw CSV -> https:\/\/example\.org\/data\.csv/);
});

test("web_fetch flags JS-only SPA shells and handles PDFs, JSON, HTTP errors and bad URLs", async () => {
  const spa = `<html><head><title>App</title></head><body><div id="root"></div><script>${"x".repeat(2000)}</script></body></html>`;
  assert.equal(extractHtml(spa, "https://app.test/", "text").likelyJsOnly, true);

  const pdfFetch = (async () => new Response(Buffer.from("%PDF-1.4 fake"), { status: 200, headers: { "content-type": "application/pdf" } })) as typeof fetch;
  const pdfTool = createFetchTool(pdfFetch, async () => "--- Page 1 ---\nSatellite BTO log: 699 bursts.");
  const pdfRes = await pdfTool({ url: "https://example.org/log.pdf" }, ctx());
  assert.equal(pdfRes.isError, undefined);
  assert.match(pdfRes.output, /contentType: application\/pdf/);
  assert.match(pdfRes.output, /--- Page 1 ---\nSatellite BTO log: 699 bursts\./);

  const rateLimited = createFetchTool((async () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } })) as typeof fetch);
  const r429 = await rateLimited({ url: "https://example.org/api" }, ctx());
  assert.equal(r429.isError, true);
  assert.match(r429.output, /HTTP 429.*Retry-After: 60/);

  const binary = createFetchTool((async () => new Response(Buffer.from([0, 1, 2, 3]), { status: 200, headers: { "content-type": "application/octet-stream" } })) as typeof fetch);
  assert.equal((await binary({ url: "https://example.org/data.bin" }, ctx())).isError, true);

  const badScheme = await pdfTool({ url: "file:///etc/passwd" }, ctx());
  assert.equal(badScheme.isError, true);
  assert.match(badScheme.output, /not allowed/);
});

test("web_search supports categories, pagination, and rescues a timed-out pinned engine using SearXNG default engines", async () => {
  const urls: string[] = [];
  const fakeFetch = (async (url: string) => {
    urls.push(String(url));
    const u = new URL(String(url));
    if (u.searchParams.get("engines") === "yandex") {
      return new Response(JSON.stringify({ results: [], unresponsive_engines: [["yandex", "timeout"]] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [{ url: "https://arxiv.org/abs/2601.00001", title: "Paper", content: "Abstract text", engines: ["google cse"] }],
      unresponsive_engines: [],
    }), { status: 200 });
  }) as typeof fetch;

  const tool = createSearchTool(searchOptions({ searchUrl: "http://127.0.0.1:8888", searchEngines: "yandex" }), fakeFetch);
  const rescued = await tool({ query: "MH370 Inmarsat" }, ctx());
  assert.equal(rescued.isError, undefined);
  assert.equal(urls.length, 2, "retried without pinned engine after yandex timed out");
  assert.equal(new URL(urls[1]!).searchParams.has("engines"), false);
  assert.match(rescued.output, /https:\/\/arxiv\.org\/abs\/2601\.00001/);

  urls.length = 0;
  const paged = await tool({ query: "bathymetry", categories: "science", page: 2 }, ctx());
  assert.equal(paged.isError, undefined);
  assert.equal(urls.length, 1);
  const params = new URL(urls[0]!).searchParams;
  assert.equal(params.get("categories"), "science");
  assert.equal(params.get("pageno"), "2");
  assert.equal(params.has("engines"), false, "explicit category lets SearXNG choose category engines");
});
