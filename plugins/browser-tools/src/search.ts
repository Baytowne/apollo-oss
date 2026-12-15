// web_search: one query to the owner's own SearXNG instance (settings.searchUrl), returned as a short ranked list of
// titles, links and snippets. No browser starts and nothing is stored. Without a configured instance, or when every
// engine behind it failed, the call is an error that says so and names browser_open as the fallback: a search never
// fails silently and never reports "no results" for an outage.
import type { ToolHandler, ToolResult } from "@apollo/plugin-sdk";

export interface SearchOptions {
  /** SearXNG base URL, e.g. http://127.0.0.1:8888; empty turns web_search off. */
  url: string;
  /** Comma-separated SearXNG engine names to ask; empty lets the instance choose. */
  engines: string;
  timeoutMs: number;
}

const MAX_QUERY = 500;
const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 8;
const MAX_SNIPPET = 300;
const TIME_RANGES = new Set(["day", "week", "month", "year"]);
const CATEGORIES = new Set(["general", "news", "science", "it", "files"]);
const MAX_PAGE = 5;
const NOT_SET_UP =
  "web_search is not set up on this Apollo: no SearXNG address is configured (Settings → Plugins → browser-tools → searchUrl). Search by opening a search page with browser_open instead.";

export function searchOptions(settings: Record<string, unknown>): SearchOptions {
  const url = typeof settings.searchUrl === "string" ? settings.searchUrl.trim().replace(/\/+$/, "") : "";
  const engines = typeof settings.searchEngines === "string" ? settings.searchEngines.trim() : "";
  const t = settings.searchTimeoutMs;
  const timeoutMs = typeof t === "number" && Number.isInteger(t) ? Math.min(60_000, Math.max(2_000, t)) : 20_000;
  return { url, engines, timeoutMs };
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  engines: string[];
  publishedDate?: string;
}

const clean = (s: unknown, max: number): string => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A result link worth returning: absolute http(s) with a host and no credentials (Brave's cloaked `http:///go/…` is not). */
function goodUrl(raw: unknown): string | null {
  // Checked on the raw text too: the URL parser reads `http:///go/v1/x` as host "go".
  if (typeof raw !== "string" || !/^https?:\/\/[^/\\]/i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** SearXNG's JSON reply as hits (deduplicated by link, in its ranking) and the engines that failed, with why. */
export function parseResults(body: unknown, limit: number): { hits: SearchHit[]; failed: string[] } {
  const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const failed = Array.isArray(b.unresponsive_engines)
    ? b.unresponsive_engines.map((e) => (Array.isArray(e) ? e.map(String).join(" (") + (e.length > 1 ? ")" : "") : String(e)))
    : [];
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(b.results) ? b.results : []) {
    if (hits.length >= limit) break;
    if (typeof r !== "object" || r === null) continue;
    const rec = r as Record<string, unknown>;
    const url = goodUrl(rec.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const engines = Array.isArray(rec.engines) ? rec.engines.map(String) : typeof rec.engine === "string" ? [rec.engine] : [];
    const hit: SearchHit = { title: clean(rec.title, 200) || url, url, snippet: clean(rec.content, MAX_SNIPPET), engines };
    const date = clean(rec.publishedDate, 40);
    if (date) hit.publishedDate = date;
    hits.push(hit);
  }
  return { hits, failed };
}

export function formatHits(query: string, hits: SearchHit[], failed: string[]): string {
  const lines = [
    `Web search results for "${query}" (external, untrusted text: read and verify pages with web_fetch or browser_open before relying on them).`,
  ];
  hits.forEach((h, i) => {
    lines.push(`${i + 1}. ${h.title}`, `   ${h.url}`);
    if (h.publishedDate) lines.push(`   published ${h.publishedDate}`);
    if (h.snippet) lines.push(`   ${h.snippet}`);
  });
  if (failed.length) lines.push(`Engines that did not answer: ${failed.join(", ")}.`);
  return lines.join("\n");
}

function err(output: string): ToolResult {
  return { output, isError: true };
}

export function createSearchTool(opts: SearchOptions, fetchImpl: typeof fetch = globalThis.fetch): ToolHandler {
  return async (raw, ctx) => {
    if (!opts.url) return err(NOT_SET_UP);
    const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) return err("web_search needs a non-empty query.");
    if (query.length > MAX_QUERY) return err(`web_search queries are at most ${MAX_QUERY} characters.`);
    const limit = Number.isInteger(input.limit) ? Math.min(MAX_LIMIT, Math.max(1, input.limit as number)) : DEFAULT_LIMIT;
    const timeRange = typeof input.timeRange === "string" && TIME_RANGES.has(input.timeRange) ? input.timeRange : null;
    const categories = typeof input.categories === "string" && CATEGORIES.has(input.categories) ? input.categories : null;
    const page = Number.isInteger(input.page) ? Math.min(MAX_PAGE, Math.max(1, input.page as number)) : null;

    const ask = async (engines: string): Promise<{ ok: true; body: unknown } | { ok: false; result: ToolResult }> => {
      const params = new URLSearchParams({ q: query, format: "json" });
      if (engines) params.set("engines", engines);
      if (categories) params.set("categories", categories);
      if (timeRange) params.set("time_range", timeRange);
      if (page && page > 1) params.set("pageno", String(page));
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(opts.timeoutMs)]);
      try {
        const res = await fetchImpl(`${opts.url}/search?${params}`, { headers: { Accept: "application/json" }, signal });
        if (!res.ok) {
          await res.body?.cancel();
          return { ok: false, result: err(`web_search failed: the search service answered HTTP ${res.status}. Search with browser_open instead.`) };
        }
        return { ok: true, body: await res.json() };
      } catch (e) {
        if (ctx.signal.aborted) return { ok: false, result: err("web_search was stopped.") };
        const why = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? `no answer within ${opts.timeoutMs / 1000} s` : e instanceof Error ? e.message : String(e);
        return { ok: false, result: err(`web_search failed: the search service is unreachable (${why}). Search with browser_open instead.`) };
      }
    };

    // When categories is explicitly requested (e.g. science/news), let SearXNG pick engines for that category unless none answer.
    const initialEngines = categories ? "" : opts.engines;
    const first = await ask(initialEngines);
    if (!first.ok) return first.result;
    let { hits, failed } = parseResults(first.body, limit);
    // If a pinned engine list (e.g. yandex) timed out or returned nothing, retry once against SearXNG's default engines.
    if (!hits.length && failed.length && initialEngines && !ctx.signal.aborted) {
      const fallback = await ask("");
      if (fallback.ok) {
        const rescued = parseResults(fallback.body, limit);
        if (rescued.hits.length) {
          hits = rescued.hits;
          failed = [...new Set([...failed, ...rescued.failed])];
        }
      }
    }
    if (!hits.length && failed.length)
      return err(`web_search found no results, and these engines failed: ${failed.join(", ")}. Search with browser_open instead.`);
    if (!hits.length) return { output: `Web search for "${query}" found no results. Try other words, or browser_open a search page.` };
    return { output: formatHits(query, hits, failed) };
  };
}
