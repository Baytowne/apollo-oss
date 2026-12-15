import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ModelInfo } from "@apollo/protocol";
import { svgToGlyph, validGlyph, glyphToSvg } from "../svg-glyph.js";
import { catalogIdFor, catalogIdForUrl, enrichModels, registrableSite } from "../provider-catalog.js";
import { ProviderLogos, fetchSiteIcon, iconLinks, isPrivateAddress, markFromBytes, type FetchDeps } from "../provider-logos.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);

test("sanitizer keeps only shapes and colours from a hostile SVG", () => {
  const hostile = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" onload="alert(1)">
      <script>alert(document.cookie)</script><style>path{fill:url(http://evil.test/x)}</style>
      <a xlink:href="javascript:alert(1)"><path d="M2 2h20v20H2z" fill="url(http://evil.test/p.svg#g)" onclick="steal()"/></a>
      <defs><path id="hidden" d="M0 0L9 9"/></defs>
      <path d="M0 0 L5 5 javascript:alert(1)"/>
      <circle cx="12" cy="12" r="4" style="fill:#ff0000;background:url(https://evil.test)" transform="translate(1 1)"/>
    </svg>`;
  const g = svgToGlyph(hostile)!;
  assert.ok(g && validGlyph(g));
  assert.deepEqual(g.viewBox, [0, 0, 24, 24]);
  assert.equal(g.paths.length, 2, "the rect-like path and the circle; the defs and the bad path are dropped");
  assert.equal(g.paths[0]!.d, "M2 2L22 2L22 22L2 22Z");
  assert.equal(g.paths[0]!.fill, "currentColor", "a url() paint is never kept");
  assert.equal(g.paths[1]!.fill, "#ff0000");
  const out = JSON.stringify(g) + glyphToSvg(g);
  for (const bad of ["script", "alert", "onload", "onclick", "javascript", "evil", "url(", "passwd", "href"]) assert.ok(!out.includes(bad), bad);
  // Content a glyph cannot carry refuses the whole mark instead of drawing it wrong.
  assert.equal(svgToGlyph(`<svg viewBox="0 0 1 1"><foreignObject><iframe src="https://evil.test"/></foreignObject><path d="M0 0L1 1"/></svg>`), null);
  assert.equal(svgToGlyph(`<svg viewBox="0 0 1 1"><g mask="url(#m)"><path d="M0 0L1 1Z"/></g></svg>`), null);
  assert.equal(svgToGlyph(`<svg viewBox="0 0 9 9"><text>Hi</text></svg>`), null);
  assert.equal(svgToGlyph(`<svg><path d="M0 0L1 1Z"/></svg>`), null, "no viewBox or size");
  assert.equal(svgToGlyph(`<html><svg viewBox="0 0 1 1"><path d="M0 0L1 1Z"/></svg></html>`), null, "not an SVG document");
  // A one-colour black mark follows the theme; arcs and relative commands come out as absolute cubics.
  const arc = svgToGlyph(`<svg viewBox="0 0 10 10"><path fill="#000" d="m1 5a4 4 0 1 0 8 0a4 4 0 1 0-8 0z"/></svg>`)!;
  assert.equal(arc.paths[0]!.fill, "currentColor");
  assert.match(arc.paths[0]!.d, /^M1 5(C[\d. -]+)+Z$/);
  assert.equal(validGlyph({ viewBox: [0, 0, 1, 1], paths: [{ d: "M0 0<script>" }] }), null);
});

test("custom API hosts map onto the catalog by host, then by site", () => {
  assert.equal(registrableSite("api.uncensoredllm.ai"), "uncensoredllm.ai");
  assert.equal(registrableSite("foo.bar.co.uk"), "bar.co.uk");
  assert.equal(registrableSite("127.0.0.1"), null);
  assert.equal(catalogIdForUrl("https://api.abliteration.ai/v1"), "abliteration-ai");
  assert.equal(catalogIdForUrl("https://api.uncensoredllm.ai/v1"), null);
  assert.equal(catalogIdForUrl("http://127.0.0.1:1234/v1"), null);
  assert.equal(catalogIdForUrl("https://api.groq.com/openai/v1"), "groq");
  assert.equal(catalogIdFor("abliteration"), "abliteration-ai", "Apollo's catalog provider id");
  assert.equal(catalogIdFor("claude"), "anthropic");
});

test("catalog stats sit beside provider data and never replace it", () => {
  const models: ModelInfo[] = [
    { id: "custom-1/abliterated-model", provider: "custom-1", contextWindow: null, providerName: "Abliteration" },
    { id: "custom-2/some-model", provider: "custom-2", contextWindow: null },
    { id: "groq/llama-3.3-70b-versatile", provider: "groq", contextWindow: 999, displayName: "Live name" },
    { id: "openrouter/openai/gpt-4o:free", provider: "openrouter", contextWindow: 128_000 },
  ];
  const out = enrichModels(models, new Map([["custom-1", "https://api.abliteration.ai/v1"], ["custom-2", "https://api.uncensoredllm.ai/v1"]]));
  assert.equal(out[0]!.catalog_v1?.provider, "abliteration-ai");
  assert.ok(out[0]!.catalog_v1?.contextWindow);
  assert.equal(out[0]!.contextWindow, null, "the provider's own field is untouched");
  assert.equal(out[1]!.catalog_v1, undefined);
  assert.equal(out[2]!.contextWindow, 999);
  assert.equal(out[2]!.displayName, "Live name");
  assert.equal(out[2]!.catalog_v1?.name, "Llama 3.3 70B");
  assert.equal(typeof out[2]!.catalog_v1?.inputPerMTok, "number");
  assert.equal(out[3]!.catalog_v1?.provider, "openrouter", "a route suffix still finds the model");
});

// ---------- site icons against a local fake server ----------

let server: ReturnType<typeof createServer>;
let port = 0;
let hits: string[] = [];
const PUBLIC: Record<string, string> = { "good.example": "93.184.216.34", "www.good.example": "93.184.216.34", "big.example": "93.184.216.35", "html.example": "93.184.216.36", "hop.example": "93.184.216.37", "evil.example": "10.0.0.5", "attacker.test": "93.184.216.38", "v6.example": "::ffff:127.0.0.1" };
const routes: Record<string, (res: ServerResponse) => void> = {
  "good.example/": (r) => { r.writeHead(301, { location: "https://www.good.example/" }); r.end(); },
  "www.good.example/": (r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(`<html><head><link rel="icon" href="/small.ico"><link rel="apple-touch-icon" sizes="180x180" href="/touch.png"></head></html>`); },
  "www.good.example/touch.png": (r) => { r.writeHead(200, { "content-type": "image/png" }); r.end(PNG); },
  "big.example/apple-touch-icon.png": (r) => { r.writeHead(200, { "content-type": "image/png" }); r.end(Buffer.concat([PNG, Buffer.alloc(300 * 1024)])); },
  "big.example/favicon.ico": (r) => { r.writeHead(200, { "content-type": "image/x-icon", "content-length": String(400 * 1024) }); r.end(); },
  "html.example/favicon.ico": (r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<html>not an icon</html>"); },
  "html.example/apple-touch-icon.png": (r) => { r.writeHead(200, { "content-type": "image/png" }); r.end("<svg onload=alert(1)>"); },
  "hop.example/": (r) => { r.writeHead(302, { location: "https://attacker.test/favicon.ico" }); r.end(); },
  "hop.example/favicon.ico": (r) => { r.writeHead(302, { location: "http://hop.example/plain.ico" }); r.end(); },
  "hop.example/apple-touch-icon.png": (r) => { r.writeHead(302, { location: "https://attacker.test/x.png" }); r.end(); },
};
const deps: FetchDeps = {
  lookup: async (host) => (PUBLIC[host] ? [PUBLIC[host]!] : Promise.reject(new Error("ENOTFOUND"))),
  // Every "https" request goes to the local fake server, routed by its Host header.
  request: (url, _address, signal) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: url.pathname, headers: { host: url.hostname }, signal }, (res: IncomingMessage) => resolve({
      status: res.statusCode ?? 0, location: res.headers.location, contentType: res.headers["content-type"],
      contentLength: res.headers["content-length"] ? Number(res.headers["content-length"]) : undefined, body: res, cancel: () => res.destroy(),
    }));
    req.on("error", reject);
    req.end();
  }),
};

before(async () => {
  server = createServer((req, res) => {
    const key = `${req.headers.host}${req.url}`;
    hits.push(key);
    (routes[key] ?? ((r: ServerResponse) => { r.writeHead(404); r.end(); }))(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
after(() => server.close());

test("site icons follow the fetch rules", async () => {
  const good = await fetchSiteIcon("https://api.good.example/v1", deps);
  assert.ok("mark" in good && "image" in good.mark && good.mark.image.mimeType === "image/png", "apple-touch icon through a same-site redirect");
  assert.ok(hits.includes("www.good.example/touch.png") && !hits.includes("www.good.example/small.ico"));
  assert.deepEqual(await fetchSiteIcon("http://good.example/v1", deps), { reason: "not-https" });
  assert.deepEqual(await fetchSiteIcon("https://api.evil.example/v1", deps), { reason: "private-address" });
  assert.deepEqual(await fetchSiteIcon("https://v6.example/v1", deps), { reason: "private-address" });
  assert.deepEqual(await fetchSiteIcon("https://127.0.0.1/v1", deps), { reason: "no-site" });
  assert.deepEqual(await fetchSiteIcon("https://big.example/v1", deps), { reason: "too-large" });
  assert.deepEqual(await fetchSiteIcon("https://html.example/v1", deps), { reason: "not-image" });
  hits = [];
  const hop = await fetchSiteIcon("https://hop.example/v1", deps);
  assert.ok("reason" in hop && (hop.reason === "off-site-redirect" || hop.reason === "not-https"));
  assert.ok(!hits.some((h) => h.startsWith("attacker.test")), "never requested off-site");
  assert.ok(isPrivateAddress("192.0.2.2") && isPrivateAddress("fe80::1") && isPrivateAddress("::1") && !isPrivateAddress("8.8.8.8"));
  assert.deepEqual(iconLinks(`<link rel="shortcut icon" href="https://x.example/a.ico"><link rel=icon sizes="32x32" href="/b.png">`, new URL("https://x.example/")).map(String), ["https://x.example/b.png", "https://x.example/a.ico"]);
});

test("logos resolve custom, catalog, site icon, else nothing; site icons are cached and uploads checked", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-logos-"));
  try {
    const logos = new ProviderLogos(home, deps);
    const uncensored = "custom-00000000-0000-0000-0000-000000000001", abl = "custom-00000000-0000-0000-0000-000000000002", local = "custom-00000000-0000-0000-0000-000000000003";
    const customs = new Map([[uncensored, "https://api.good.example/v1"], [abl, "https://api.groq.com/openai/v1"], [local, "http://127.0.0.1:1234/v1"]]);
    hits = [];
    const site = await logos.resolve(uncensored, customs);
    assert.equal(site?.source, "favicon");
    const fetched = hits.length;
    assert.equal((await logos.resolve(uncensored, customs))?.version, site!.version);
    assert.equal(hits.length, fetched, "the second read comes from the cache");
    assert.equal((await logos.resolve(abl, customs))?.source, "models.dev");
    assert.equal(await logos.resolve(local, customs), null, "monogram for a local http server");
    assert.equal((await logos.resolve("claude", customs))?.source, "apollo");
    assert.equal((await logos.resolve("groq", customs))?.source, "models.dev");
    assert.equal(await logos.resolve("no-such-provider", customs), null);
    // The owner's own mark wins, is checked like a fetched one, and resets to automatic.
    assert.throws(() => logos.setCustom(local, Buffer.from("<html>")), /PNG/);
    assert.throws(() => logos.setCustom("groq", PNG), /custom API/);
    logos.setCustom(local, Buffer.from(`<svg viewBox="0 0 2 2"><script>x()</script><rect width="2" height="2" fill="#3366cc"/></svg>`));
    const own = await logos.resolve(local, customs);
    assert.equal(own?.source, "custom");
    assert.equal(own?.glyph?.paths[0]?.fill, "#3366cc");
    logos.resetCustom(local);
    assert.equal(await logos.resolve(local, customs), null);
    assert.equal(markFromBytes(Buffer.alloc(300 * 1024)), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
