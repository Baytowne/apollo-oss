#!/usr/bin/env node
/**
 * Regenerates Apollo's bundled models.dev snapshot (packages/core/catalog). Nothing is fetched at build or stage time;
 * run this by hand to refresh it, then review the diff:
 *
 *   node scripts/models-dev/generate.ts --checkout /path/to/models.dev     # a local clone of github.com/sst/models.dev
 *   node scripts/models-dev/generate.ts --api-json /path/to/api.json        # or the public https://models.dev/api.json
 *
 * With --api-json there are no logo files, so the logos already vendored are kept unless --logos <dir> names a folder
 * of <provider>.svg files. Every logo goes through packages/core/src/svg-glyph.ts, which keeps only plain shapes.
 * Requires Node 24 (type stripping). models.dev is MIT licensed; catalog/NOTICE.md records it.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseToml } from "./toml.ts";
import { svgToGlyph } from "../../packages/core/src/svg-glyph.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "packages/core/catalog");
const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const checkout = arg("--checkout");
const apiJson = arg("--api-json");
const logoDir = arg("--logos");
if (!checkout === !apiJson) {
  console.error("usage: generate.ts --checkout <models.dev clone> | --api-json <api.json> [--logos <dir>]");
  process.exit(2);
}

type Rec = Record<string, any>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
function mergeDeep(base: Rec, over: Rec): Rec {
  const out: Rec = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isRec(v) && isRec(out[k]) ? mergeDeep(out[k], v) : v;
  return out;
}

/** Hosts an SDK provider talks to when its provider.toml names no base URL. */
const DEFAULT_HOSTS: Record<string, string[]> = {
  openai: ["api.openai.com"], anthropic: ["api.anthropic.com"], google: ["generativelanguage.googleapis.com"], groq: ["api.groq.com"],
  mistral: ["api.mistral.ai"], xai: ["api.x.ai"], perplexity: ["api.perplexity.ai"], togetherai: ["api.together.xyz"],
  deepinfra: ["api.deepinfra.com"], cerebras: ["api.cerebras.ai"], aihubmix: ["aihubmix.com"], cohere: ["api.cohere.ai", "api.cohere.com"],
};
/** Model types Apollo never offers in a chat picker; left out to keep the snapshot small. */
const SKIP_TYPES = new Set(["embedding", "image", "video", "speech", "transcription", "reranking", "audio", "realtime"]);

interface Model { name: string; context?: number; output?: number; input$?: number; output$?: number; reasoning?: boolean; vision?: boolean; tools?: boolean; open?: boolean; released?: string }
interface Provider { id: string; name: string; hosts: string[]; doc?: string; models: Record<string, Model> }

const hostOf = (u: unknown): string | null => {
  if (typeof u !== "string" || u.includes("${") || !URL.canParse(u)) return null;
  return new URL(u).hostname.toLowerCase();
};

/** A merged v2 (or v1) model record as Apollo's compact model, or null for a non-chat model. */
function model(raw: Rec): Model | null {
  if (typeof raw.type === "string" && SKIP_TYPES.has(raw.type)) return null;
  if (typeof raw.name !== "string") return null;
  const inputs: unknown[] = Array.isArray(raw.modalities?.input) ? raw.modalities.input : [];
  const cap = (v: unknown) => (isRec(v) ? v.supported === true : v === true);
  const price = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : isRec(v) && typeof v.price === "number" ? v.price : undefined);
  const m: Model = { name: raw.name };
  const ctx = raw.limit?.context, out = raw.limit?.output;
  if (typeof ctx === "number" && ctx > 0) m.context = ctx;
  if (typeof out === "number" && out > 0) m.output = out;
  const i$ = price(raw.cost?.text?.input) ?? price(raw.cost?.input), o$ = price(raw.cost?.text?.output) ?? price(raw.cost?.output);
  if (i$ !== undefined) m.input$ = i$;
  if (o$ !== undefined) m.output$ = o$;
  if (cap(raw.capabilities?.reasoning) || raw.reasoning === true) m.reasoning = true;
  if (inputs.some((v) => typeof v === "string" && v.startsWith("image"))) m.vision = true;
  if (cap(raw.capabilities?.tools) || raw.tool_call === true) m.tools = true;
  if (raw.open_weights === true) m.open = true;
  if (typeof raw.release_date === "string") m.released = raw.release_date;
  return m;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (e.endsWith(".toml")) out.push(p);
  }
  return out;
}

const providers: Record<string, Provider> = {};
const labs: Record<string, Model> = {};
const svgs: Record<string, string> = {};

if (checkout) {
  const labRaw: Record<string, Rec> = {};
  for (const f of walk(join(checkout, "models"))) {
    const id = relative(join(checkout, "models"), f).slice(0, -5).split("\\").join("/");
    labRaw[id] = parseToml(readFileSync(f, "utf8"));
    const m = model(labRaw[id]!);
    if (m) labs[id] = m;
  }
  const aliases: [string, Rec][] = [];
  for (const id of readdirSync(join(checkout, "providers")).sort()) {
    const pt = join(checkout, "providers", id, "provider.toml");
    if (!existsSync(pt)) continue;
    const p = parseToml(readFileSync(pt, "utf8"));
    const logo = join(checkout, "providers", id, "logo.svg");
    if (existsSync(logo)) svgs[id] = readFileSync(logo, "utf8");
    const hosts = new Set<string>([hostOf(p.api), ...(DEFAULT_HOSTS[id] ?? [])].filter((h): h is string => !!h));
    const prov: Provider = { id, name: String(p.name ?? id), hosts: [], ...(typeof p.doc === "string" ? { doc: p.doc } : {}), models: {} };
    if (isRec(p.alias)) { aliases.push([id, p.alias]); providers[id] = prov; prov.hosts = [...hosts]; continue; }
    const dir = join(checkout, "providers", id, "models");
    for (const f of existsSync(dir) ? walk(dir) : []) {
      const mid = relative(dir, f).slice(0, -5).split("\\").join("/");
      let raw = parseToml(readFileSync(f, "utf8"));
      for (const api of Object.values(isRec(raw.api) ? raw.api : {})) { const h = isRec(api) ? hostOf(api.base_url) : null; if (h) hosts.add(h); }
      if (typeof raw.base_model === "string") {
        const base = labRaw[raw.base_model];
        if (!base) continue;
        const { base_model: _b, base_model_omit: omit, ...over } = raw;
        const { benchmarks: _x, weights: _w, links: _l, license: _li, ...inherit } = base;
        raw = mergeDeep(inherit, over);
        for (const path of Array.isArray(omit) ? omit : []) {
          const keys = String(path).split(".");
          let at: Rec | undefined = raw;
          for (const k of keys.slice(0, -1)) at = isRec(at?.[k]) ? at![k] : undefined;
          if (at) delete at[keys.at(-1)!];
        }
      }
      const m = model(raw);
      if (m) prov.models[mid] = m;
    }
    prov.hosts = [...hosts].sort();
    providers[id] = prov;
  }
  for (const [id, alias] of aliases) {
    const target = providers[String(alias.provider)];
    if (target) { providers[id]!.models = target.models; if (!providers[id]!.hosts.length) providers[id]!.hosts = target.hosts; }
  }
} else {
  const data = JSON.parse(readFileSync(apiJson!, "utf8")) as Record<string, Rec>;
  for (const [id, p] of Object.entries(data)) {
    const hosts = new Set<string>([hostOf(p.api), ...(DEFAULT_HOSTS[id] ?? [])].filter((h): h is string => !!h));
    const prov: Provider = { id, name: String(p.name ?? id), hosts: [], ...(typeof p.doc === "string" ? { doc: p.doc } : {}), models: {} };
    for (const [mid, raw] of Object.entries(isRec(p.models) ? p.models : {})) {
      const m = model(raw as Rec);
      if (m) prov.models[mid] = m;
      if (typeof (raw as Rec).provider?.api === "string") { const h = hostOf((raw as Rec).provider.api); if (h) hosts.add(h); }
    }
    prov.hosts = [...hosts].sort();
    providers[id] = prov;
  }
}
if (logoDir) for (const f of readdirSync(logoDir)) if (f.endsWith(".svg")) svgs[basename(f, ".svg")] = readFileSync(join(logoDir, f), "utf8");

// ---------- how Apollo's own providers map onto the catalog ----------

/** Registrable site of a host, by the common two-label rule plus the multi-part suffixes catalog hosts use. */
const MULTI = new Set(["co.uk", "com.cn", "com.au", "co.jp", "com.br", "co.kr", "com.sg", "net.cn", "org.cn", "ac.cn"]);
const site = (h: string) => { const p = h.split("."); return p.length > 2 && MULTI.has(p.slice(-2).join(".")) ? p.slice(-3).join(".") : p.slice(-2).join("."); };
const byHost = new Map<string, string[]>(), bySite = new Map<string, string[]>();
for (const p of Object.values(providers)) for (const h of p.hosts) {
  byHost.set(h, [...(byHost.get(h) ?? []), p.id]);
  bySite.set(site(h), [...new Set([...(bySite.get(site(h)) ?? []), p.id])]);
}
/** Several catalog entries can share a site (plans, regions): prefer the one whose id the site name starts. */
const pick = (ids: string[] | undefined, hint: string) => !ids?.length ? undefined : ids.length === 1 ? ids[0] : (ids.find((i) => i === hint) ?? ids.find((i) => hint.startsWith(i) || i.startsWith(hint)) ?? [...ids].sort((a, b) => a.length - b.length || a.localeCompare(b))[0]);

const apollo: Record<string, string> = {
  claude: "anthropic", anthropic: "anthropic", codex: "openai", grok: "xai", antigravity: "google",
  openrouter: "openrouter", opencode: "opencode", "opencode-go": "opencode-go",
};
const catalogFile = join(ROOT, "packages/core/src/providers/openrouter/catalog-providers.ts");
for (const line of readFileSync(catalogFile, "utf8").split("\n")) {
  const t = line.trim();
  if (!t.startsWith('{"id":')) continue;
  const c = JSON.parse(t.replace(/,$/, "")) as { id: string; routes: Record<string, { url: string }>; verifyUrl: string | null };
  if (providers[c.id]) { apollo[c.id] = c.id; continue; }
  const hosts = [...new Set([c.verifyUrl, ...Object.values(c.routes).map((r) => r.url)].map(hostOf).filter((h): h is string => !!h))];
  const hit = hosts.map((h) => pick(byHost.get(h), c.id)).find(Boolean) ?? hosts.map((h) => pick(bySite.get(site(h)), c.id)).find(Boolean);
  if (hit) apollo[c.id] = hit;
}

/** OpenRouter-style vendor prefixes onto models.dev labs. */
const vendors: Record<string, string> = {};
for (const v of new Set(Object.keys(labs).map((k) => k.split("/")[0]!))) vendors[v] = v;
Object.assign(vendors, { "x-ai": "xai", "meta-llama": "meta", mistralai: "mistral", qwen: "alibaba", "z-ai": "zhipuai", zai: "zhipuai", "zai-org": "zhipuai", "deepseek-ai": "deepseek", "moonshot": "moonshotai", "google-deepmind": "google" });

// ---------- compact output ----------

/** [name, context, output, input $/1M, output $/1M, flags (1 reasoning, 2 vision, 4 tools, 8 open weights), release]; trailing empties dropped. */
const pack = (m: Model) => {
  const row: (string | number | null)[] = [m.name, m.context ?? 0, m.output ?? 0, m.input$ ?? null, m.output$ ?? null, (m.reasoning ? 1 : 0) | (m.vision ? 2 : 0) | (m.tools ? 4 : 0) | (m.open ? 8 : 0), m.released ?? ""];
  while (row.length > 1 && (row.at(-1) === "" || row.at(-1) === null || row.at(-1) === 0)) row.pop();
  return row;
};
const sorted = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const catalog = {
  source: "models.dev (https://github.com/sst/models.dev), MIT License",
  generated: new Date().toISOString().slice(0, 10),
  providers: sorted(Object.fromEntries(Object.values(providers).map((p) => [p.id, { name: p.name, hosts: p.hosts, ...(p.doc ? { doc: p.doc } : {}), models: sorted(Object.fromEntries(Object.entries(p.models).map(([k, m]) => [k, pack(m)]))) }]))),
  labs: sorted(Object.fromEntries(Object.entries(labs).map(([k, m]) => [k, pack(m)]))),
  apollo: sorted(apollo),
  vendors: sorted(vendors),
};

// Logos: Apollo's own vendored marks (LobeHub, see apps/web/src/assets/providers/NOTICE.md) for clients that cannot
// bundle them (iOS), then every catalog logo that reduces to a glyph.
const previous = existsSync(join(OUT, "logos.json")) ? JSON.parse(readFileSync(join(OUT, "logos.json"), "utf8")) : { apollo: {}, modelsDev: {} };
const apolloMarks: Record<string, unknown> = {};
const markDir = join(ROOT, "apps/web/src/assets/providers");
for (const f of readdirSync(markDir).filter((f) => f.endsWith(".svg")).sort()) {
  const g = svgToGlyph(readFileSync(join(markDir, f), "utf8"));
  if (g) apolloMarks[basename(f, ".svg")] = g;
}
const logos: Record<string, unknown> = checkout || logoDir ? {} : previous.modelsDev;
const refused: string[] = [];
for (const [id, svg] of Object.entries(svgs).sort()) {
  const g = svgToGlyph(svg) ?? embeddedRaster(svg);
  if (g) logos[id] = g; else refused.push(id);
}

/**
 * Some catalog logos are only a PNG wrapped in an SVG <image>. The picture itself is kept (after its signature is
 * checked) as plain image bytes; the wrapper is not.
 */
function embeddedRaster(svg: string): { mimeType: string; dataBase64: string } | null {
  const hits = [...svg.matchAll(/<image\b[^>]*?href\s*=\s*["']data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)["']/g)];
  if (hits.length !== 1) return null;
  const bytes = Buffer.from(hits[0]![2]!.replace(/\s+/g, ""), "base64");
  const type = hits[0]![1]!;
  const ok = type === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : type === "image/jpeg" ? bytes[0] === 0xff && bytes[1] === 0xd8
    : bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  return ok && bytes.length <= 64 * 1024 ? { mimeType: type, dataBase64: bytes.toString("base64") } : null;
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "models-dev.json"), JSON.stringify(catalog) + "\n");
writeFileSync(join(OUT, "logos.json"), JSON.stringify({ apollo: apolloMarks, modelsDev: sorted(logos) }) + "\n");
if (checkout && existsSync(join(checkout, "LICENSE"))) copyFileSync(join(checkout, "LICENSE"), join(OUT, "LICENSE-models.dev"));
const size = (f: string) => `${(statSync(join(OUT, f)).size / 1024).toFixed(0)} KiB`;
const count = Object.values(providers).reduce((n, p) => n + Object.keys(p.models).length, 0);
console.log(`providers ${Object.keys(providers).length}, provider models ${count}, labs ${Object.keys(labs).length}, logos ${Object.keys(logos).length} (+${Object.keys(apolloMarks).length} Apollo marks), refused ${refused.length}: ${refused.join(", ")}`);
console.log(`mapped Apollo providers ${Object.keys(apollo).length}; models-dev.json ${size("models-dev.json")}, logos.json ${size("logos.json")}`);
