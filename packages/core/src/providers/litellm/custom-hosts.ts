// What a custom API says about itself beyond the bare OpenAI model list. Fields some OpenAI-compatible servers put on
// their /models rows (effort levels, context, prices, supported parameters) are read from the row itself; two hosts
// have a documented extra of their own: UncensoredLLM's /catalog beside /models, and Refuseless's /credits balance.
// Nothing is probed on an unknown host, and a level is offered only when the server itself lists it.
import type { ModelCatalogInfo, UsageReport } from "@apollo/protocol";
import type { ProviderRequest } from "@apollo/plugin-sdk";
import { withUserAgent } from "@apollo/plugin-sdk";

type Effort = NonNullable<ProviderRequest["reasoningEffort"]>;
const EFFORTS: readonly Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];

export interface HostRecipe {
  /** A catalog beside /models with context, prices and parameters per model id (UncensoredLLM: GET /v1/catalog). */
  catalogPath?: string;
  /** A balance read with the same key (Refuseless: GET /v1/credits). */
  creditsPath?: string;
}
const HOSTS: Record<string, HostRecipe> = {
  "api.refuseless.com": { creditsPath: "/credits" },
  "api.uncensoredllm.ai": { catalogPath: "/catalog" },
};

/** The documented extras of a custom API's host, over HTTPS only; null for every other server. */
export function hostRecipe(baseUrl: string): HostRecipe | null {
  if (!URL.canParse(baseUrl)) return null;
  const u = new URL(baseUrl);
  return u.protocol === "https:" ? HOSTS[u.hostname.toLowerCase()] ?? null : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export interface ModelExtras {
  /** Effort values the server lists for the model (`reasoning_efforts`), in Apollo's order; "off" is Apollo's "none". */
  thinkingLevels?: Effort[];
  contextWindow?: number;
  /** Name, context, USD prices and capability flags the server states, for the picker. */
  catalog?: Omit<ModelCatalogInfo, "provider">;
}

/** Reads one model row (a /models entry, merged over its catalog entry when the host has one). */
export function modelExtras(row: Record<string, unknown>): ModelExtras {
  const out: ModelExtras = {};
  const listed = strings(row.reasoning_efforts).map((e) => (e === "off" ? "none" : e));
  const levels = EFFORTS.filter((e) => listed.includes(e));
  if (levels.length) out.thinkingLevels = levels;
  const ctx = [row.context_length, row.context_window, row.max_model_len, row.max_input_tokens].map(num).find((n) => n !== null);
  if (ctx !== undefined && ctx !== null) out.contextWindow = ctx;
  const catalog: Omit<ModelCatalogInfo, "provider"> = {};
  if (typeof row.display_name === "string" && row.display_name.trim()) catalog.name = row.display_name.trim();
  if (out.contextWindow !== undefined) catalog.contextWindow = out.contextWindow;
  const maxOut = num(row.max_output_tokens);
  if (maxOut !== null) catalog.maxOutputTokens = maxOut;
  const p = isRecord(row.pricing) ? row.pricing : null;
  if (p) {
    // Refuseless: per-million amounts with a currency. UncensoredLLM: per-million amounts with a unit. Only dollars are shown.
    const perM = p.currency === undefined || p.currency === "USD" ? [num(p.input_per_m), num(p.output_per_m)] : [null, null];
    const unit = p.unit === "usd_per_million_tokens" ? [num(p.input), num(p.output)] : [null, null];
    const [input, output] = perM[0] !== null && perM[1] !== null ? perM : unit;
    if (input !== null && output !== null) {
      catalog.inputPerMTok = input;
      catalog.outputPerMTok = output;
      const cached = perM[0] !== null ? num(p.cached_input_per_m) : num(p.cached_input);
      if (cached !== null && cached >= 0) catalog.cachedInputPerMTok = cached;
    }
  }
  const params = strings(row.supported_parameters);
  if (levels.length || params.includes("reasoning") || params.includes("reasoning_effort")) catalog.reasoning = true;
  if (params.includes("tools")) catalog.tools = true;
  if (typeof row.vision === "boolean") catalog.vision = row.vision;
  if (Object.keys(catalog).length) out.catalog = catalog;
  return out;
}

/** Dollars as reported: cents, or up to four decimals when cents would read as $0.00 for a real amount. */
function usd(n: number): string {
  const cents = n.toFixed(2);
  return `$${cents === "0.00" && n !== 0 ? String(Number(n.toFixed(4))) : cents}`;
}

function report(provider: string, status: NonNullable<UsageReport["status"]>, error: string | null, balance: UsageReport["balance"] = null): UsageReport {
  return { provider, account: null, plan: "pay-as-you-go", windows: [], resets: [], balance, fetchedAt: Date.now(), error, status };
}

/**
 * A custom API's balance, read from its documented credits endpoint with the saved key: Refuseless `GET /v1/credits`
 * answers `available`, `balance`, `reserved`, `key_spent`, `key_limit` and `unit`. A host with no such endpoint reports
 * "unsupported"; a failed read reports why and never a guessed zero. The key goes only to that host.
 */
export async function customUsage(e: { id: string; name: string; baseUrl: string; apiKey: string }, fetchImpl: typeof fetch): Promise<UsageReport> {
  const path = hostRecipe(e.baseUrl)?.creditsPath;
  if (!path) return report(e.id, "unsupported", null);
  if (!e.apiKey) return report(e.id, "disconnected", `${e.name} has no saved API key.`);
  let body: unknown;
  try {
    const res = await withUserAgent(fetchImpl)(e.baseUrl.replace(/\/+$/, "") + path, { headers: { Authorization: `Bearer ${e.apiKey}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(8_000) });
    if (!res.ok) {
      await res.body?.cancel();
      return report(e.id, "error", res.status === 401 || res.status === 403 ? `${e.name} rejected the saved key.` : res.status === 429 ? `${e.name} is rate limiting balance reads. Try again in a minute.` : `${e.name} balance HTTP ${res.status}`);
    }
    body = await res.json();
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return report(e.id, "error", timeout ? `${e.name} did not answer the balance read in time.` : `${e.name} balance could not be read.`);
  }
  const d = isRecord(body) ? body : {};
  const available = num(d.available) ?? num(d.balance);
  if (available === null) return report(e.id, "error", `${e.name} did not return a balance.`);
  const dollars = d.unit === undefined || d.unit === "usd" || d.unit === "USD";
  const reserved = num(d.reserved);
  const spent = num(d.key_spent);
  const limit = num(d.key_limit);
  const show = dollars ? usd : (n: number) => `${n} ${String(d.unit)}`;
  const label = [
    `${show(available)} available`,
    reserved !== null && reserved > 0 ? `${show(reserved)} reserved` : null,
    spent !== null ? `${show(spent)} spent on this key` : null,
    limit !== null ? `${show(limit)} key limit` : null,
  ].filter(Boolean).join(" · ");
  return report(e.id, "ok", null, { ...(dollars ? { usd: available, amounts: [{ currency: "USD", available }], ...(spent !== null && spent >= 0 ? { spentUsd: spent } : {}) } : {}), label });
}
