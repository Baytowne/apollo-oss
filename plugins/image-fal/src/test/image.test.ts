import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlugin, type PluginHandle, type ToolContext, type ToolResult } from "@apollo/plugin-sdk";
import type { ProviderAuthState } from "@apollo/protocol";
import { KeyStore } from "../credentials.js";
import { createFalTool, falOptions, verifyKey, type FalOptions } from "../image.js";

const KEY = "0e5c3a1b-2222-4c4c-9999-aaaaaaaaaaaa:" + "f".repeat(32);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
const MANIFEST = fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url));
const dirs: string[] = [];
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "image-fal-"));
  dirs.push(d);
  return d;
};

function options(key: string | undefined, over: Record<string, unknown> = {}): FalOptions {
  const home = tmp();
  return falOptions({ homeDir: home, ...over }, new KeyStore(join(home, "secrets", "image-fal", "fal.key"), key, "fal"));
}

const ctx = { signal: new AbortController().signal } as ToolContext; // the tool reads only the signal
interface Call { url: string; init?: RequestInit }
function fake(respond: (url: string, init?: RequestInit) => Response, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
}

test("settings: FLUX schnell by default, presets or pixels, unsafe model ids and http hosts refused", () => {
  const o = options(KEY);
  assert.equal(o.model, "fal-ai/flux/schnell");
  assert.equal(o.size, "square_hd");
  assert.equal(o.runUrl, "https://fal.run");
  assert.ok(o.outputDir.endsWith(join("blobs", "image-fal")));
  assert.equal(options(KEY, { model: "fal-ai/flux-pro/v1.1", size: "768x1344" }).model, "fal-ai/flux-pro/v1.1");
  for (const model of ["fal-ai/../admin", "flux", "fal-ai/flux/schnell?x=1", "/fal-ai/flux"]) assert.throws(() => options(KEY, { model }), /model must be a fal endpoint id/);
  assert.throws(() => options(KEY, { size: "huge" }), /invalid size/);
  assert.throws(() => options(KEY, { runUrl: "http://fal.example" }), /must use https/);
});

test("generates via fal.run with Key auth and sync_mode, saves a private sha256-named PNG", async () => {
  const calls: Call[] = [];
  const o = options(KEY);
  const tool = createFalTool(o, fake(() => Response.json({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}`, content_type: "image/png" }], has_nsfw_concepts: [false] }), calls));
  const r = await tool({ prompt: "a red fox", size: "landscape_16_9" }, ctx);
  assert.equal(r.isError, undefined, r.output);
  assert.equal(calls[0].url, "https://fal.run/fal-ai/flux/schnell");
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, `Key ${KEY}`);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { prompt: "a red fox", image_size: "landscape_16_9", num_images: 1, sync_mode: true });
  const path = r.locations![0];
  assert.match(r.output, /mimeType: image\/png/);
  assert.ok(path.startsWith(o.outputDir) && path.endsWith(".png"));
  assert.deepEqual(readFileSync(path), PNG);
  assert.deepEqual(r.images, [{ name: path.split(/[\\/]/).pop(), mimeType: "image/png", dataBase64: PNG.toString("base64") }]);

  await tool({ prompt: "p", size: "512x768" }, ctx);
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)).image_size, { width: 512, height: 768 });
});

test("hosted https results download with a cap; plain http result URLs are refused", async () => {
  const o = options(KEY);
  const ok = createFalTool(o, fake((url) => (url.startsWith("https://fal.run") ? Response.json({ images: [{ url: "https://v3.fal.media/files/x.png" }] }) : new Response(PNG))));
  assert.equal((await ok({ prompt: "p" }, ctx)).isError, undefined);
  const http = createFalTool(o, fake(() => Response.json({ images: [{ url: "http://evil.test/x.png" }] })));
  assert.match((await http({ prompt: "p" }, ctx)).output, /no image/);
});

test("failures: no key, refused key, validation detail, safety block, non-image bytes; key never echoed", async () => {
  const none = await createFalTool(options(undefined), fake(() => assert.fail("no request")))({ prompt: "p" }, ctx);
  assert.deepEqual(none, { output: "Error: fal is not set up. Ask the owner to add a fal API key in Settings.", isError: true });

  const o = options(KEY);
  const run = (res: () => Response, input: unknown = { prompt: "p" }): Promise<ToolResult> => createFalTool(o, fake(res))(input, ctx);
  const refused = await run(() => Response.json({ detail: `invalid key credentials ${KEY}` }, { status: 401 }));
  assert.match(refused.output, /fal refused the API key \(HTTP 401\)/);
  assert.equal(o.keys.state().phase, "needs_reauth");
  const invalid = await run(() => Response.json({ detail: [{ loc: ["body", "image_size"], msg: `bad size ${KEY}` }] }, { status: 422 }));
  assert.match(invalid.output, /fal HTTP 422: .*image_size/);
  assert.ok(!invalid.output.includes(KEY));
  assert.match((await run(() => Response.json({ images: [{ url: "data:image/png;base64,AAAA" }], has_nsfw_concepts: [true] }))).output, /safety checker/);
  assert.match((await run(() => Response.json({ images: [{ url: "data:text/plain;base64,aGVsbG8=" }] }))).output, /not PNG, JPEG or WebP/);
  assert.match((await run(() => Response.json({}), { prompt: "" })).output, /prompt must be/);
  assert.match((await run(() => Response.json({}), { prompt: "p", size: "big" })).output, /size must be/);
});

test("verifyKey: platform API answers for the configured model; 401 refuses; unknown model explained", async () => {
  const o = options(KEY);
  const calls: Call[] = [];
  await verifyKey(o, KEY, fake(() => Response.json({ models: [{ endpoint_id: "fal-ai/flux/schnell" }] }), calls));
  assert.equal(calls[0].url, "https://api.fal.ai/v1/models?endpoint_id=fal-ai%2Fflux%2Fschnell");
  await assert.rejects(verifyKey(o, KEY, fake(() => Response.json({ error: { message: "Invalid API key" } }, { status: 401 }))), /fal refused this key/);
  await assert.rejects(verifyKey(o, KEY, fake(() => Response.json({ models: [] }))), /fal has no model fal-ai\/flux\/schnell/);
  await assert.rejects(verifyKey(o, KEY, fake(() => { throw new Error("ENOTFOUND"); })), /Couldn't reach fal/);
});

/** The plugin's auth RPCs answer ProviderAuthState; the assertions check each field. */
async function auth(handle: PluginHandle, name: string, params?: unknown): Promise<ProviderAuthState> {
  const state = (await handle.callRpc(name, params)) as ProviderAuthState;
  return state;
}

test("spawned plugin: activates without a key, saves one over RPC, generates over loopback HTTP", async () => {
  const server = createServer(async (rq, res) => {
    for await (const _ of rq);
    const authed = rq.headers.authorization === `Key ${KEY}`;
    if (rq.url?.startsWith("/v1/models")) return void res.writeHead(authed ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(authed ? { models: [{ endpoint_id: "fal-ai/flux/schnell" }] } : { error: { message: "Invalid API key" } }));
    if (rq.url === "/fal-ai/flux/schnell" && authed) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }], has_nsfw_concepts: [false] }));
    res.writeHead(401).end(JSON.stringify({ detail: "invalid key credentials" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const home = tmp();
  const handle = await spawnPlugin({ manifestPath: MANIFEST, settings: { homeDir: home, runUrl: origin, apiUrl: `${origin}/v1` }, env: { ...process.env, APOLLO_FAL_KEY: undefined }, log: () => {}, onExit: () => {} });
  const file = join(home, "secrets", "image-fal", "fal.key");
  const call = (input: unknown) => handle.callTool("fal_image_generate", input, { threadId: "t", toolCallId: "c", projectRoot: null }, {} as never, () => {}, new AbortController().signal);
  try {
    assert.deepEqual(handle.manifest.contributes.tools?.map((t) => t.name), ["fal_image_generate", "fal_video_generate"]);
    assert.match((await handle.callTool("fal_video_generate", {}, { threadId: "t", toolCallId: "video-call", projectRoot: null }, {} as never, () => {}, new AbortController().signal)).output, /fal is not set up/);
    assert.equal((await auth(handle, "auth/status")).phase, "signed_out");
    assert.match((await call({ prompt: "fox" })).output, /fal is not set up/);
    await assert.rejects(handle.callRpc("auth/key", { key: "0e5c3a1b-2222-4c4c-9999-bbbbbbbbbbbb:" + "0".repeat(32) }), /fal refused this key/);
    assert.equal(existsSync(file), false);
    const saved = await auth(handle, "auth/key", { key: KEY });
    assert.deepEqual(saved, { phase: "connected", account: null, flow: null, message: null });
    assert.ok(!JSON.stringify(saved).includes(KEY.slice(-8)));
    assert.equal(readFileSync(file, "utf8"), `${KEY}\n`);
    const r = await call({ prompt: "fox", size: "square" });
    assert.equal(r.isError, undefined, r.output);
    assert.ok(r.locations![0].startsWith(join(home, "blobs", "image-fal")));
    assert.equal((await auth(handle, "auth/logout")).phase, "signed_out");
    assert.equal(existsSync(file), false);
  } finally {
    await handle.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("live: fal refuses a made-up key on both the key check and generation", { skip: process.env.APOLLO_LIVE !== "1" && "set APOLLO_LIVE=1" }, async () => {
  const fakeKey = "0e5c3a1b-2222-4c4c-9999-cccccccccccc:" + "0".repeat(32);
  const o = options(fakeKey);
  await assert.rejects(verifyKey(o, fakeKey), /fal refused this key/);
  const r = await createFalTool(o)({ prompt: "a fox" }, ctx);
  assert.match(r.output, /fal refused the API key \(HTTP 401\)/);
  assert.ok(!r.output.includes(fakeKey));
});

test("live: a real fal key generates an image", { skip: !process.env.APOLLO_FAL_LIVE_KEY && "set APOLLO_FAL_LIVE_KEY" }, async () => {
  const key = process.env.APOLLO_FAL_LIVE_KEY!;
  const o = options(key);
  await verifyKey(o, key);
  const r = await createFalTool(o)({ prompt: "a small red fox, flat illustration", size: "square" }, ctx);
  assert.equal(r.isError, undefined, r.output);
  assert.ok(existsSync(r.locations![0]));
});

test("each sent request is reported for Apollo's usage ledger, failed ones with their error; nothing when none was sent", async () => {
  const o = options(KEY);
  const ok = await createFalTool(o, fake(() => Response.json({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }] })))({ prompt: "p" }, ctx);
  assert.equal(ok.usage?.length, 1);
  assert.equal(ok.usage![0]!.model, "fal/fal-ai/flux/schnell");
  assert.equal(ok.usage![0]!.error, null);
  const failed = await createFalTool(o, fake(() => Response.json({ detail: `bad ${KEY}` }, { status: 422 })))({ prompt: "p" }, ctx);
  assert.match(failed.usage?.[0]?.error ?? "", /fal HTTP 422/);
  assert.ok(!JSON.stringify(failed.usage).includes(KEY));
  const invalid = await createFalTool(o, fake(() => assert.fail("no request")))({ prompt: "" }, ctx);
  assert.equal(invalid.usage, undefined);
});
