/**
 * Provider marks for clients (`providers/logos`), resolved in order: the owner's own upload for a custom API, Apollo's
 * vendored marks, the models.dev snapshot, then — only for a custom API whose host matches nothing — its site's icon,
 * fetched here in the core. A provider with none is left out and the client draws a monogram.
 *
 * Site icons are fetched only for hosts of the owner's configured custom API base URLs (never a URL a client or agent
 * names): https only, public addresses only (checked at connect time, so DNS cannot swap in a private one), redirects
 * only within the same registrable site, a short deadline, 256 KiB, image types only. Results (including failures) are
 * cached under APOLLO_HOME/provider-logos and refreshed after a week (a failure after a day); a failure is logged once.
 */
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { join } from "node:path";
import type { ProviderGlyph, ProviderLogo } from "@apollo/protocol";
import { apolloMark, catalogIdFor, catalogIdForUrl, catalogMark, registrableSite } from "./provider-catalog.js";
import { svgToGlyph, validGlyph } from "./svg-glyph.js";

export const MAX_LOGO_BYTES = 256 * 1024;
const FETCH_DEADLINE_MS = 8_000;
const HOP_TIMEOUT_MS = 4_000;
const MAX_REDIRECTS = 3;
const MAX_REQUESTS = 8;
const FRESH_MS = 7 * 24 * 3600_000;
const RETRY_MS = 24 * 3600_000;
/** Catalog entries whose mark stands for an Apollo provider that is not itself in the catalog. */
const LOGO_ALIASES: Record<string, string> = { ollama: "ollama-cloud" };

const log = (msg: string) => console.error(`[apollo:logos] ${msg}`);

type Mark = { glyph: ProviderGlyph } | { image: { mimeType: string; dataBase64: string } };
export type IconFailure = "not-https" | "no-site" | "private-address" | "off-site-redirect" | "too-large" | "not-image" | "unreachable" | "http-status" | "too-many-redirects";

// ---------- what may be fetched ----------

/** Loopback, private, link-local, CGNAT, multicast, reserved and unspecified addresses, IPv4 and IPv6 (incl. mapped). */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff") || x.startsWith("2001:db8") || x.startsWith("64:ff9b");
  }
  return true;
}

/** Image bytes by their signature; null when they are none of PNG, JPEG, GIF, WebP or ICO. */
export function sniffImage(b: Uint8Array): string | null {
  const s = (i: number, n: number) => Buffer.from(b.subarray(i, i + n)).toString("latin1");
  if (b.length >= 8 && b[0] === 0x89 && s(1, 3) === "PNG") return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (s(0, 4) === "GIF8") return "image/gif";
  if (s(0, 4) === "RIFF" && s(8, 4) === "WEBP") return "image/webp";
  if (b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && b[4]! + b[5]! > 0) return "image/x-icon";
  return null;
}

/** An uploaded or fetched mark as something a client may draw: raster bytes by signature, or SVG reduced to a glyph. */
export function markFromBytes(bytes: Uint8Array): Mark | null {
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) return null;
  const type = sniffImage(bytes);
  if (type) return { image: { mimeType: type, dataBase64: Buffer.from(bytes).toString("base64") } };
  const text = Buffer.from(bytes).toString("utf8");
  if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text)) {
    const glyph = svgToGlyph(text);
    return glyph ? { glyph } : null;
  }
  return null;
}

// ---------- fetching ----------

export interface IconResponse { status: number; location?: string; contentType?: string; contentLength?: number; body: AsyncIterable<Uint8Array>; cancel(): void }
export interface FetchDeps {
  /** Every address a hostname resolves to. */
  lookup(host: string): Promise<string[]>;
  /** One GET of `url`, connected to `address` (already checked), with no redirect following. */
  request(url: URL, address: string, signal: AbortSignal): Promise<IconResponse>;
}

const defaultDeps: FetchDeps = {
  lookup: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
  request: (url, address, signal) => new Promise((resolve, reject) => {
    // The socket goes to the address we checked, while TLS still verifies the certificate for the hostname.
    const pinned = ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => opts?.all ? cb(null, [{ address, family: isIP(address) }]) : cb(null, address, isIP(address))) as unknown as LookupFunction;
    const req = httpsRequest(url, { method: "GET", lookup: pinned, signal, timeout: HOP_TIMEOUT_MS, headers: { accept: "text/html,image/*;q=0.9", "user-agent": "Apollo provider icon (https only)" } }, (res) => {
      resolve({
        status: res.statusCode ?? 0,
        location: typeof res.headers.location === "string" ? res.headers.location : undefined,
        contentType: res.headers["content-type"]?.toLowerCase(),
        contentLength: res.headers["content-length"] ? Number(res.headers["content-length"]) : undefined,
        body: res,
        cancel: () => res.destroy(),
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  }),
};

class IconError extends Error { constructor(readonly reason: IconFailure) { super(reason); } }

/** GET within the rules: https, the base URL's registrable site, public addresses, ≤ 3 same-site redirects, ≤ `max` bytes. */
async function get(start: URL, site: string, deps: FetchDeps, signal: AbortSignal, budget: { left: number }, max: number): Promise<{ url: URL; contentType: string; bytes: Buffer }> {
  let url = start;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "https:") throw new IconError("not-https");
    if (registrableSite(url.hostname) !== site) throw new IconError("off-site-redirect");
    if (budget.left-- <= 0) throw new IconError("unreachable");
    let addresses: string[];
    try { addresses = await deps.lookup(url.hostname); } catch { throw new IconError("unreachable"); }
    if (!addresses.length || addresses.some(isPrivateAddress)) throw new IconError("private-address");
    let res: IconResponse;
    try { res = await deps.request(url, addresses[0]!, signal); } catch { throw new IconError("unreachable"); }
    if (res.status >= 300 && res.status < 400 && res.location) {
      res.cancel();
      if (hop >= MAX_REDIRECTS) throw new IconError("too-many-redirects");
      if (!URL.canParse(res.location, url.href)) throw new IconError("unreachable");
      const next = new URL(res.location, url);
      if (next.protocol !== "https:") throw new IconError("not-https");
      if (registrableSite(next.hostname) !== site) throw new IconError("off-site-redirect");
      url = next;
      continue;
    }
    if (res.status !== 200) { res.cancel(); throw new IconError("http-status"); }
    if (res.contentLength !== undefined && res.contentLength > max) { res.cancel(); throw new IconError("too-large"); }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const c of res.body) {
        size += c.length;
        if (size > max) { res.cancel(); throw new IconError("too-large"); }
        chunks.push(Buffer.from(c));
      }
    } catch (e) {
      if (e instanceof IconError) throw e;
      throw new IconError("unreachable");
    }
    return { url, contentType: res.contentType ?? "", bytes: Buffer.concat(chunks) };
  }
}

/** Icon links a page declares, best first: apple-touch icons, then the largest declared size, PNG/SVG before ICO. */
export function iconLinks(html: string, base: URL): URL[] {
  const found: { url: URL; score: number }[] = [];
  for (const m of html.slice(0, MAX_LOGO_BYTES).matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const attr = (k: string) => new RegExp(`\\b${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find((v) => v !== undefined);
    const rel = attr("rel")?.toLowerCase() ?? "";
    const href = attr("href");
    if (!href || !/(^|\s)(icon|apple-touch-icon|apple-touch-icon-precomposed)(\s|$)/.test(rel) || !URL.canParse(href, base.href)) continue;
    const size = Math.max(0, ...(attr("sizes") ?? "").split(/\s+/).map((s) => Number(s.split("x")[0]) || 0));
    const url = new URL(href, base);
    const type = (attr("type") ?? url.pathname.split(".").pop() ?? "").toLowerCase();
    found.push({ url, score: (rel.includes("apple-touch") ? 1000 : 0) + Math.min(size, 512) + (/svg|png/.test(type) ? 64 : 0) });
  }
  return found.sort((a, b) => b.score - a.score).map((f) => f.url);
}

/** The site icon behind a custom API base URL, or why there is none. */
export async function fetchSiteIcon(baseUrl: string, deps: FetchDeps = defaultDeps): Promise<{ mark: Mark } | { reason: IconFailure }> {
  if (!URL.canParse(baseUrl)) return { reason: "no-site" };
  const base = new URL(baseUrl);
  if (base.protocol !== "https:") return { reason: "not-https" };
  const site = registrableSite(base.hostname);
  if (!site) return { reason: "no-site" };
  const signal = AbortSignal.timeout(FETCH_DEADLINE_MS);
  const budget = { left: MAX_REQUESTS };
  let last: IconFailure = "unreachable";
  const tried = new Set<string>();
  const tryIcon = async (url: URL): Promise<Mark | null> => {
    if (tried.has(url.href)) return null;
    tried.add(url.href);
    try {
      const r = await get(url, site, deps, signal, budget, MAX_LOGO_BYTES);
      // Image types only: the server must say image/*, and the bytes must be one.
      const mark = r.contentType.startsWith("image/") ? markFromBytes(r.bytes) : null;
      if (!mark) last = "not-image";
      return mark;
    } catch (e) {
      last = e instanceof IconError ? e.reason : "unreachable";
      return null;
    }
  };
  for (const origin of [...new Set([`https://${site}`, `https://${base.hostname}`])]) {
    let links: URL[] = [];
    try {
      const page = await get(new URL("/", origin), site, deps, signal, budget, MAX_LOGO_BYTES);
      if (page.contentType.includes("html")) links = iconLinks(page.bytes.toString("utf8"), page.url);
    } catch (e) {
      last = e instanceof IconError ? e.reason : "unreachable";
      if (last === "private-address" || last === "not-https" || last === "off-site-redirect") return { reason: last };
    }
    for (const url of [...links.slice(0, 3), new URL("/apple-touch-icon.png", origin), new URL("/favicon.ico", origin)]) {
      if (signal.aborted || budget.left <= 0) return { reason: last };
      if (url.protocol !== "https:" || registrableSite(url.hostname) !== site) continue;
      const mark = await tryIcon(url);
      if (mark) return { mark };
    }
  }
  return { reason: last };
}

// ---------- storage and resolution ----------

const CUSTOM_ID = /^(?:custom-[0-9a-f-]{36}|openai-compatible)$/;
const version = (m: Mark) => createHash("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 16);
const logo = (provider: string, source: ProviderLogo["source"], m: Mark): ProviderLogo => ({ provider, source, ...m, version: version(m) });

export interface CustomApi { id: string; baseUrl: string }

export class ProviderLogos {
  private readonly dir: string;
  private readonly inflight = new Map<string, Promise<Mark | null>>();
  private readonly logged = new Set<string>();
  constructor(home: string, private readonly deps: FetchDeps = defaultDeps, private readonly now: () => number = Date.now) {
    this.dir = join(home, "provider-logos");
  }

  private write(file: string, value: unknown): void {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, file);
  }
  private read(file: string): Record<string, unknown> | null {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  }
  private checked(m: unknown): Mark | null {
    if (!m || typeof m !== "object") return null;
    const r = m as Record<string, any>;
    if (r.glyph) { const glyph = validGlyph(r.glyph); return glyph ? { glyph } : null; }
    if (r.image && typeof r.image.dataBase64 === "string") return markFromBytes(Buffer.from(r.image.dataBase64, "base64"));
    return null;
  }

  private customFile(provider: string) { return join(this.dir, "custom", `${provider}.json`); }

  /** The owner's mark for a custom API, checked again on every read. */
  custom(provider: string): Mark | null {
    return CUSTOM_ID.test(provider) ? this.checked(this.read(this.customFile(provider))) : null;
  }

  setCustom(provider: string, bytes: Uint8Array): Mark {
    if (!CUSTOM_ID.test(provider)) throw new Error("Only a custom API can have its own logo.");
    if (bytes.length > MAX_LOGO_BYTES) throw new Error("Logos can be at most 256 KB.");
    const mark = markFromBytes(bytes);
    if (!mark) throw new Error("Use a PNG, JPEG, GIF, WebP, ICO or simple SVG image.");
    this.write(this.customFile(provider), mark);
    return mark;
  }

  resetCustom(provider: string): void {
    if (!CUSTOM_ID.test(provider)) throw new Error("Only a custom API can have its own logo.");
    rmSync(this.customFile(provider), { force: true });
  }

  /** The cached site icon for a custom API's base URL, fetching it when missing or stale. */
  async siteIcon(baseUrl: string): Promise<Mark | null> {
    if (!URL.canParse(baseUrl)) return null;
    const host = new URL(baseUrl).hostname.toLowerCase();
    const site = registrableSite(host);
    if (!site || new URL(baseUrl).protocol !== "https:") return null;
    const file = join(this.dir, "sites", `${site.replace(/[^a-z0-9.-]/g, "_")}.json`);
    const cached = this.read(file);
    const at = typeof cached?.fetchedAt === "number" ? cached.fetchedAt : 0;
    const mark = cached ? this.checked(cached.mark) : null;
    if (cached && this.now() - at < (mark ? FRESH_MS : RETRY_MS)) return mark;
    let pending = this.inflight.get(site);
    if (!pending) {
      pending = fetchSiteIcon(baseUrl, this.deps).then((r) => {
        if ("mark" in r) { this.write(file, { fetchedAt: this.now(), mark: r.mark }); return r.mark; }
        if (!this.logged.has(site)) { this.logged.add(site); log(`no icon for ${site} (${r.reason}); using a monogram`); }
        // A refresh that fails keeps the icon we had.
        this.write(file, mark ? { fetchedAt: this.now() - FRESH_MS + RETRY_MS, mark } : { fetchedAt: this.now(), failed: r.reason });
        return mark;
      }, () => mark).finally(() => this.inflight.delete(site));
      this.inflight.set(site, pending);
    }
    return pending;
  }

  /** One provider's mark in resolution order, or null for a monogram. `customs` are the configured custom APIs. */
  async resolve(provider: string, customs: ReadonlyMap<string, string>): Promise<ProviderLogo | null> {
    if (customs.has(provider)) {
      const own = this.custom(provider);
      if (own) return logo(provider, "custom", own);
      const baseUrl = customs.get(provider)!;
      const id = catalogIdForUrl(baseUrl);
      const fromCatalog = id ? catalogMark(id) : null;
      if (fromCatalog) return logo(provider, "models.dev", fromCatalog);
      // No host match, or a catalog entry whose logo is only a wordmark: the API's own site icon.
      const site = await this.siteIcon(baseUrl);
      return site ? logo(provider, "favicon", site) : null;
    }
    const mark = apolloMark(provider);
    if (mark) return logo(provider, "apollo", { glyph: mark });
    const id = catalogIdFor(LOGO_ALIASES[provider] ?? provider);
    const fromCatalog = id ? catalogMark(id) : null;
    return fromCatalog ? logo(provider, "models.dev", fromCatalog) : null;
  }
}
