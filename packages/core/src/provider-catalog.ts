/**
 * The bundled models.dev snapshot (packages/core/catalog, MIT; regenerate with scripts/models-dev/generate.ts): which
 * catalog entry an Apollo provider is, what the catalog knows about a model, and the catalog's provider marks.
 *
 * It only adds: a model's own provider report always wins, so the catalog's numbers sit in `catalog_v1` beside it.
 */
import { readFileSync } from "node:fs";
import type { ModelCatalogInfo, ModelInfo, ProviderGlyph } from "@apollo/protocol";
import { validGlyph } from "./svg-glyph.js";

/** [name, context, output, input $/1M, output $/1M, flags (1 reasoning, 2 vision, 4 tools, 8 open weights), release]. */
type Packed = [string, number?, number?, (number | null)?, (number | null)?, number?, string?];
interface CatalogFile {
  providers: Record<string, { name: string; hosts: string[]; doc?: string; models: Record<string, Packed> }>;
  labs: Record<string, Packed>;
  /** Apollo provider id → models.dev provider id. */
  apollo: Record<string, string>;
  /** OpenRouter-style vendor prefix → models.dev lab id. */
  vendors: Record<string, string>;
}
type CatalogLogo = ProviderGlyph | { mimeType: string; dataBase64: string };
interface LogoFile { apollo: Record<string, ProviderGlyph>; modelsDev: Record<string, CatalogLogo> }

const log = (msg: string) => console.error(`[apollo:catalog] ${msg}`);
const EMPTY: CatalogFile = { providers: {}, labs: {}, apollo: {}, vendors: {} };
let data: CatalogFile | null = null;
let logoData: LogoFile | null = null;
let hostIndex: { host: Map<string, string[]>; site: Map<string, string[]> } | null = null;
const lowerKeys = new Map<string, Map<string, string>>();

function load<T>(name: string, empty: T): T {
  try {
    return JSON.parse(readFileSync(new URL(`../catalog/${name}`, import.meta.url), "utf8")) as T;
  } catch (e) {
    log(`${name} could not be read (${(e as Error).message}); provider details stay as the providers report them`);
    return empty;
  }
}
export function catalog(): CatalogFile { return (data ??= load("models-dev.json", EMPTY)); }
function logos(): LogoFile { return (logoData ??= load("logos.json", { apollo: {}, modelsDev: {} })); }

/** Two-part public suffixes catalog hosts and custom APIs commonly sit under; the rest use the last two labels. */
const MULTI = new Set(["co.uk", "org.uk", "ac.uk", "com.cn", "net.cn", "org.cn", "com.au", "net.au", "co.jp", "ne.jp", "com.br", "co.kr", "com.sg", "co.in", "co.nz", "com.tw", "com.hk", "co.za"]);

/** The registrable site of a hostname (api.uncensoredllm.ai → uncensoredllm.ai); null for IP literals and bare names. */
export function registrableSite(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
  const p = h.split(".");
  return p.length > 2 && MULTI.has(p.slice(-2).join(".")) ? p.slice(-3).join(".") : p.slice(-2).join(".");
}

function index() {
  if (hostIndex) return hostIndex;
  const host = new Map<string, string[]>(), site = new Map<string, string[]>();
  for (const [id, p] of Object.entries(catalog().providers)) for (const h of p.hosts) {
    host.set(h, [...(host.get(h) ?? []), id]);
    const s = registrableSite(h);
    if (s && !site.get(s)?.includes(id)) site.set(s, [...(site.get(s) ?? []), id]);
  }
  return (hostIndex = { host, site });
}

/** Several entries can share a host (a plan beside its pay-as-you-go API): the shortest id is the plain one. */
const plainest = (ids: string[] | undefined) => (ids?.length ? [...ids].sort((a, b) => a.length - b.length || a.localeCompare(b))[0]! : null);

/**
 * The catalog provider a base URL points at: its exact host, else its registrable site; null when nothing matches
 * (api.abliteration.ai → abliteration-ai; api.uncensoredllm.ai → null). Loopback and IP hosts never match.
 */
export function catalogIdForUrl(baseUrl: string): string | null {
  if (!URL.canParse(baseUrl)) return null;
  const host = new URL(baseUrl).hostname.toLowerCase();
  const s = registrableSite(host);
  if (!s) return null;
  const { host: byHost, site } = index();
  return plainest(byHost.get(host)) ?? plainest(site.get(s));
}

/** The catalog provider an Apollo provider id is; a custom API answers by its base URL. */
export function catalogIdFor(provider: string, baseUrl?: string): string | null {
  if (baseUrl) return catalogIdForUrl(baseUrl);
  const c = catalog();
  return Object.hasOwn(c.apollo, provider) ? c.apollo[provider]! : Object.hasOwn(c.providers, provider) ? provider : null;
}

function unpack(provider: string, row: Packed): ModelCatalogInfo {
  const [name, context, output, input$, output$, flags = 0, released] = row;
  const info: ModelCatalogInfo = { provider };
  if (name) info.name = name;
  if (context) info.contextWindow = context;
  if (output) info.maxOutputTokens = output;
  if (typeof input$ === "number") info.inputPerMTok = input$;
  if (typeof output$ === "number") info.outputPerMTok = output$;
  if (flags & 1) info.reasoning = true;
  if (flags & 2) info.vision = true;
  if (flags & 4) info.tools = true;
  if (flags & 8) info.openWeights = true;
  if (released) info.releaseDate = released;
  return info;
}

/** What the catalog says about `key` (the model id after Apollo's provider prefix) at catalog provider `provider`. */
export function lookupModel(provider: string, key: string): ModelCatalogInfo | null {
  const c = catalog();
  const models = c.providers[provider]?.models;
  // Route variants (Cursor's `[context=…]`, OpenRouter's `:free`) are the same model to the catalog.
  const plain = key.replace(/\[[^\]]*\]$/, "");
  const candidates = [key, plain, plain.replace(/:[a-z0-9-]+$/i, "")];
  if (models) {
    for (const k of candidates) if (Object.hasOwn(models, k)) return unpack(provider, models[k]!);
    let lower = lowerKeys.get(provider);
    if (!lower) lowerKeys.set(provider, (lower = new Map(Object.keys(models).map((k) => [k.toLowerCase(), k]))));
    for (const k of candidates) { const hit = lower.get(k.toLowerCase()); if (hit) return unpack(provider, models[hit]!); }
  }
  // A vendor-prefixed id (`openai/gpt-…`) falls back to the lab's own facts, which hold on every host; prices do not carry over.
  for (const k of candidates) {
    const slash = k.indexOf("/");
    if (slash < 0) continue;
    const lab = c.vendors[k.slice(0, slash).toLowerCase()];
    const row = lab && c.labs[`${lab}/${k.slice(slash + 1)}`];
    if (row) { const { inputPerMTok: _i, outputPerMTok: _o, ...facts } = unpack(lab, row); return facts; }
  }
  return null;
}

/** Subscription runtimes; catalog plan providers are marked plans by the clients from `catalog/list`. */
export const PLANS: ReadonlySet<string> = new Set(["claude", "codex", "grok", "antigravity", "cursor", "opencode-go"]);

/**
 * Adds `catalog_v1` to each model the catalog knows, leaving everything the provider reported untouched. `customs` maps
 * a custom API's provider id to its base URL, so its host picks the catalog entry.
 */
export function enrichModels(models: ModelInfo[], customs: ReadonlyMap<string, string> = new Map()): ModelInfo[] {
  const ids = new Map<string, string | null>();
  return models.map((m) => {
    if (m.catalog_v1) return m;
    if (!ids.has(m.provider)) ids.set(m.provider, catalogIdFor(m.provider, customs.get(m.provider)));
    const provider = ids.get(m.provider);
    if (!provider) return m;
    const key = m.id.startsWith(`${m.provider}/`) ? m.id.slice(m.provider.length + 1) : m.id.slice(m.id.indexOf("/") + 1);
    const info = lookupModel(provider, key);
    if (!info) return m;
    // A plan's models are not billed per token: an API list price beside them would mislead.
    if (PLANS.has(m.provider)) { delete info.inputPerMTok; delete info.outputPerMTok; }
    return { ...m, catalog_v1: info };
  });
}

/** Apollo's own vendored mark for a provider id (LobeHub, as a glyph for clients that cannot bundle the SVG). */
export function apolloMark(provider: string): ProviderGlyph | null {
  const g = logos().apollo[provider === "opencode-go" ? "opencode" : provider];
  return g ? validGlyph(g) : null;
}

/** The catalog's mark for a models.dev provider id: a glyph, or the PNG some catalog logos wrap. */
export function catalogMark(id: string): { glyph: ProviderGlyph } | { image: { mimeType: string; dataBase64: string } } | null {
  const l = logos().modelsDev[id];
  if (!l) return null;
  if ("viewBox" in l) { const g = validGlyph(l); return g ? { glyph: g } : null; }
  return /^image\/(png|jpeg|webp)$/.test(l.mimeType) ? { image: l } : null;
}

/** Test seam: forget the loaded files. */
export function resetCatalogForTests(): void { data = null; logoData = null; hostIndex = null; }
