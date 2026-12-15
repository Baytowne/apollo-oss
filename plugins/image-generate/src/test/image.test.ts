import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner, ToolContext } from "@apollo/plugin-sdk";
import { createImageTool, imageOptions, sniffImage, verifyModel } from "../image.js";

// 1x1 transparent PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const KEY = "sk-test-secret";
const ctx: ToolContext = { threadId: "t", toolCallId: "c", projectRoot: null, runner: {} as Runner, signal: new AbortController().signal, progress: () => {} };

let server: Server;
let base = "";
let mode: "b64" | "url" | "fail" | "echo" | "junk" = "b64";
const seen: { auth?: string; body?: Record<string, unknown> }[] = [];
const edits: { auth?: string; form: FormData }[] = [];
const outputDir = mkdtempSync(join(tmpdir(), "apollo-img-"));

const readBody = async (req: IncomingMessage) => {
  let s = "";
  for await (const c of req) s += c;
  return s;
};

before(async () => {
  server = createServer(async (req, res) => {
    const json = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (req.url === "/v1/models") return json(200, { data: [{ id: "img-model" }, { id: "chat" }] });
    if (req.url === "/files/a.png") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    if (req.url === "/v1/images/generations" && req.method === "POST") {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(await readBody(req)) });
      if (mode === "fail") return json(429, { error: { message: "rate limited" } });
      if (mode === "echo") return json(401, { error: { message: `Bearer ${KEY} rejected` } });
      if (mode === "junk") return json(200, { data: [{ b64_json: Buffer.from("not an image").toString("base64") }] });
      if (mode === "url") return json(200, { data: [{ url: `${base}/files/a.png` }] });
      return json(200, { data: [{ b64_json: PNG.toString("base64"), revised_prompt: "a red dot" }] });
    }
    if (req.url === "/v1/images/edits" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"]! } }).formData();
      edits.push({ auth: req.headers.authorization, form });
      return json(200, { data: [{ b64_json: PNG.toString("base64") }] });
    }
    json(404, { error: "nope" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(outputDir, { recursive: true, force: true });
});

const opts = () => imageOptions({ baseUrl: `${base}/v1/`, model: "img-model", outputDir }, { APOLLO_LITELLM_KEY: KEY });

test("activation config errors are explicit", () => {
  // A fresh install has no image route: activation fails with setup instructions and image_generate is not offered.
  assert.throws(() => imageOptions({}, {}), /no image provider configured/);
  assert.throws(() => imageOptions({ model: "  " }, {}), /no image provider configured/);
  assert.equal(imageOptions({ provider: "chatgpt" }, {}).provider, "chatgpt", "ChatGPT only when chosen");
  assert.equal(imageOptions({ model: "m" }, { APOLLO_LITELLM_KEY: KEY }).provider, "litellm", "an older setup with a model keeps LiteLLM");
  assert.throws(() => imageOptions({ provider: "litellm" }, { APOLLO_LITELLM_KEY: KEY }), /no image model configured/);
  assert.throws(() => imageOptions({ provider: "litellm", model: "  " }, { APOLLO_LITELLM_KEY: KEY }), /no image model configured/);
  assert.throws(() => imageOptions({ model: "m" }, {}), /APOLLO_LITELLM_KEY is not set/);
  assert.throws(() => imageOptions({ model: "m", baseUrl: "file:///x" }, { APOLLO_LITELLM_KEY: KEY }), /baseUrl must be http/);
  assert.throws(() => imageOptions({ model: "m", size: "huge" }, { APOLLO_LITELLM_KEY: KEY }), /invalid size/);
  const o = imageOptions({ model: "m" }, { APOLLO_LITELLM_KEY: KEY }, { APOLLO_HOME: "/h" });
  assert.equal(o.baseUrl, "http://127.0.0.1:4100/v1");
  assert.equal(o.outputDir, join("/h", "blobs", "image-generate"));
});

test("direct provider-key mode selects its own secret, requires HTTPS and stores actual provider bytes", async () => {
  assert.throws(() => imageOptions({ provider: "apiKey", model: "gpt-image-2" }, { APOLLO_LITELLM_KEY: KEY }), /APOLLO_IMAGE_API_KEY/);
  assert.throws(() => imageOptions({ provider: "apiKey", model: "gpt-image-2", baseUrl: "http://example.com/v1" }, { APOLLO_IMAGE_API_KEY: KEY }), /require HTTPS/);
  assert.throws(() => imageOptions({ provider: "apiKey", model: "gpt-image-2", baseUrl: `https://${KEY}@example.com/v1` }, { APOLLO_IMAGE_API_KEY: KEY }), /must not contain credentials/);
  assert.throws(() => imageOptions({ provider: "unknown", model: "gpt-image-2" }, { APOLLO_IMAGE_API_KEY: KEY }), /provider must be/);
  const options = imageOptions({ provider: "apiKey", model: "gpt-image-2", outputDir }, { APOLLO_IMAGE_API_KEY: KEY, APOLLO_LITELLM_KEY: "wrong-key" });
  assert.equal(options.baseUrl, "https://api.openai.com/v1");
  const requests: { url: string; auth: string | null; body?: unknown }[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, auth: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return Response.json(url.endsWith("/models") ? { data: [{ id: "gpt-image-2" }] } : { data: [{ b64_json: PNG.toString("base64") }] });
  }) as typeof fetch;
  await verifyModel(options, fake);
  const result = await createImageTool(options, fake)({ prompt: "blue circle" }, ctx);
  assert.ok(!result.isError, result.output);
  assert.deepEqual(requests.map((r) => r.url), ["https://api.openai.com/v1/models", "https://api.openai.com/v1/images/generations"]);
  assert.ok(requests.every((r) => r.auth === `Bearer ${KEY}`));
  assert.deepEqual(requests[1]!.body, { model: "gpt-image-2", prompt: "blue circle", n: 1, size: "1024x1024" });
  assert.deepEqual(readFileSync(result.locations![0]!), PNG);
  assert.ok(!result.output.includes(KEY));
});


test("verifyModel requires the proxy to list the model", async () => {
  await verifyModel(opts());
  await assert.rejects(verifyModel({ ...opts(), model: "missing" }), /model missing is not served/);
  await assert.rejects(verifyModel({ ...opts(), baseUrl: "http://127.0.0.1:1" }), /unreachable/);
});

test("sniffImage recognises PNG, JPEG and WebP only", () => {
  assert.equal(sniffImage(PNG)?.mimeType, "image/png");
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.mimeType, "image/jpeg");
  assert.equal(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))?.mimeType, "image/webp");
  assert.equal(sniffImage(Buffer.from("<html>")), null);
});

test("image_generate saves b64 and url responses as files without inline bytes", async () => {
  const tool = createImageTool(opts());
  mode = "b64";
  const r = await tool({ prompt: "a red dot" }, ctx);
  assert.ok(!r.isError, r.output);
  assert.deepEqual(seen.at(-1), { auth: `Bearer ${KEY}`, body: { model: "img-model", prompt: "a red dot", n: 1, size: "1024x1024" } });
  const path = /image: (.+)/.exec(r.output)![1]!;
  assert.deepEqual(r.locations, [path]);
  assert.ok(path.startsWith(outputDir) && path.endsWith(".png"));
  assert.deepEqual(readFileSync(path), PNG);
  assert.match(r.output, /mimeType: image\/png/);
  assert.match(r.output, /revisedPrompt: a red dot/);
  assert.ok(!r.output.includes("iVBOR") && !r.output.includes(KEY));

  mode = "url";
  const u = await tool({ prompt: "again", size: "512x512" }, ctx);
  assert.ok(!u.isError, u.output);
  assert.equal(seen.at(-1)!.body!.size, "512x512");
  assert.equal(/image: (.+)/.exec(u.output)![1], path, "content-addressed");
});

test("image_generate reports upstream errors and rejects bad input", async () => {
  const tool = createImageTool(opts());
  mode = "fail";
  const f = await tool({ prompt: "x" }, ctx);
  assert.ok(f.isError);
  assert.match(f.output, /HTTP 429/);
  assert.ok(!f.output.includes(KEY));
  mode = "echo";
  const echoed = await tool({ prompt: "x" }, ctx);
  assert.ok(echoed.isError);
  assert.ok(!echoed.output.includes(KEY));
  mode = "junk";
  assert.match((await tool({ prompt: "x" }, ctx)).output, /not PNG, JPEG or WebP/);
  assert.match((await tool({ prompt: "" }, ctx)).output, /prompt must be a non-empty string/);
  assert.match((await tool({ prompt: "x".repeat(16_001) }, ctx)).output, /exceeds 16000/);
  assert.match((await tool({ prompt: "x", quality: "ultra" }, ctx)).output, /quality must be one of/);
  assert.match((await tool({ prompt: "x", size: "big" }, ctx)).output, /size must be/);
  assert.match((await tool("x", ctx)).output, /input must be an object/);
});

// Live smoke: runs only when a real proxy model is configured in the environment.
const liveModel = process.env.APOLLO_IMAGE_SMOKE_MODEL;
const liveKey = process.env.APOLLO_LITELLM_KEY;
test("live LiteLLM image smoke", { skip: liveModel && liveKey ? false : "set APOLLO_IMAGE_SMOKE_MODEL and APOLLO_LITELLM_KEY", timeout: 300_000 }, async () => {
  const live = imageOptions(
    { model: liveModel, baseUrl: process.env.APOLLO_IMAGE_SMOKE_BASE_URL ?? "http://127.0.0.1:4100/v1", outputDir, timeoutMs: 280_000 },
    { APOLLO_LITELLM_KEY: liveKey! },
  );
  await verifyModel(live);
  const r = await createImageTool(live)({ prompt: "a small blue circle on white", size: process.env.APOLLO_IMAGE_SMOKE_SIZE }, ctx);
  assert.ok(!r.isError, r.output);
  assert.match(r.output, /mimeType: image\/(png|jpeg|webp)/);
});

/** A runner serving a fixed set of files, the way the file tools read them. */
const filesRunner = (files: Record<string, Buffer>): Runner =>
  ({
    readFile: async (path: string, o?: { maxBytes?: number; encoding?: string }) => {
      const b = files[path];
      if (!b) throw new Error(`ENOENT ${path}`);
      const max = o?.maxBytes ?? Infinity;
      return { text: b.subarray(0, max).toString(o?.encoding === "base64" ? "base64" : "utf8"), truncated: b.length > max };
    },
  }) as unknown as Runner;

test("image_generate sends reference images to ChatGPT in order, resolved against the project root", async () => {
  const calls: { plugin: string; method: string; params: Record<string, unknown> }[] = [];
  const plugins = {
    call: async (plugin: string, method: string, params: Record<string, unknown>) => {
      calls.push({ plugin, method, params });
      return { images: [{ mimeType: "image/png", dataBase64: PNG.toString("base64") }], model: "gpt-image-x", carrier: "gpt-chat" };
    },
  };
  const tool = createImageTool(imageOptions({ provider: "chatgpt", outputDir }, {}), fetch, plugins as never);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0xff, 0xd9]);
  const runner = filesRunner({ "/proj/a.png": PNG, "/abs/b.jpg": JPEG, "/proj/note.txt": Buffer.from("hello") });
  const rctx = { ...ctx, projectRoot: "/proj", runner };
  const r = await tool({ prompt: "keep image 1", images: ["a.png", "/abs/b.jpg"], quality: "high", size: "1024x1536" }, rctx);
  assert.ok(!r.isError, r.output);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "image/generate");
  assert.deepEqual(calls[0]!.params, {
    prompt: "keep image 1",
    size: "1024x1536",
    quality: "high",
    references: [
      { mimeType: "image/png", dataBase64: PNG.toString("base64") },
      { mimeType: "image/jpeg", dataBase64: JPEG.toString("base64") },
    ],
  });
  assert.match(r.output, /references: image 1 = \/proj\/a\.png; image 2 = \/abs\/b\.jpg/);
  assert.ok(!r.output.includes(PNG.toString("base64")));

  const plain = await tool({ prompt: "no refs" }, rctx);
  assert.ok(!plain.isError, plain.output);
  assert.deepEqual(calls.at(-1)!.params, { prompt: "no refs", size: "1024x1024" }, "no references key without images");

  assert.match((await tool({ prompt: "x", images: ["note.txt"] }, rctx)).output, /not a PNG, JPEG or WebP/);
  assert.match((await tool({ prompt: "x", images: ["missing.png"] }, rctx)).output, /ENOENT/);
  assert.match((await tool({ prompt: "x", images: "a.png" }, rctx)).output, /array of file paths/);
  assert.match((await tool({ prompt: "x", images: Array(9).fill("a.png") }, rctx)).output, /at most 8/);
  const big = filesRunner({ "/proj/big.png": Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]) });
  assert.match((await tool({ prompt: "x", images: ["big.png"] }, { ...rctx, runner: big })).output, /over the 10 MiB/);
  assert.equal(calls.length, 2, "rejected input never reaches the provider");
});

test("image_generate with references uses multipart /images/edits on an API provider", async () => {
  const tool = createImageTool(opts());
  const rctx = { ...ctx, projectRoot: "/proj", runner: filesRunner({ "/proj/a.png": PNG }) };
  const r = await tool({ prompt: "edit it", images: ["a.png"], quality: "low" }, rctx);
  assert.ok(!r.isError, r.output);
  const e = edits.at(-1)!;
  assert.equal(e.auth, `Bearer ${KEY}`);
  assert.equal(e.form.get("model"), "img-model");
  assert.equal(e.form.get("prompt"), "edit it");
  assert.equal(e.form.get("quality"), "low");
  const files = e.form.getAll("image[]") as File[];
  assert.equal(files.length, 1);
  assert.equal(files[0]!.type, "image/png");
  assert.deepEqual(Buffer.from(await files[0]!.arrayBuffer()), PNG);
});

test("image_generate reports the model request it made for Apollo's usage ledger: tokens when the API gives them, failures too", async () => {
  const PNG64 = PNG.toString("base64");
  const api = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const ok = await createImageTool(opts(), api(200, { data: [{ b64_json: PNG64 }], usage: { input_tokens: 40, output_tokens: 4160, input_tokens_details: { cached_tokens: 0 } } }))({ prompt: "a red dot" }, ctx);
  assert.ok(!ok.isError, ok.output);
  assert.equal(ok.usage?.length, 1);
  assert.deepEqual({ ...ok.usage![0], startedAt: undefined, endedAt: undefined }, { model: "litellm/img-model", startedAt: undefined, endedAt: undefined, inputTokens: 40, outputTokens: 4160, cacheReadTokens: 0, error: null });
  assert.ok(Date.parse(ok.usage![0]!.startedAt!) <= Date.parse(ok.usage![0]!.endedAt!));
  const none = await createImageTool(opts(), api(200, { data: [{ b64_json: PNG64 }] }))({ prompt: "x" }, ctx);
  assert.deepEqual([none.usage?.[0]?.inputTokens, none.usage?.[0]?.outputTokens], [undefined, undefined], "no usage reported: no tokens, never 0");
  const failed = await createImageTool(opts(), api(429, { error: { message: "rate limited" } }))({ prompt: "x" }, ctx);
  assert.ok(failed.isError);
  assert.match(failed.usage?.[0]?.error ?? "", /HTTP 429/);
  assert.ok(!JSON.stringify(failed.usage).includes(KEY));
  const invalid = await createImageTool(opts(), api(200, {}))({ prompt: "" }, ctx);
  assert.equal(invalid.usage, undefined, "nothing was sent");
  const plugins = { call: async () => ({ images: [{ mimeType: "image/png", dataBase64: PNG64 }], model: "gpt-image-x", carrier: "gpt-chat", usage: { inputTokens: 812, outputTokens: 31, cacheReadTokens: 600 } }) };
  const chat = await createImageTool(imageOptions({ provider: "chatgpt", outputDir }, {}), fetch, plugins as never)({ prompt: "x" }, ctx);
  assert.deepEqual([chat.usage?.[0]?.model, chat.usage?.[0]?.inputTokens, chat.usage?.[0]?.cacheReadTokens], ["chatgpt/gpt-image-x", 812, 600]);
  const refused = await createImageTool(imageOptions({ provider: "chatgpt", outputDir }, {}), fetch, { call: async () => { throw new Error("plan limit"); } } as never)({ prompt: "x" }, ctx);
  assert.deepEqual([refused.usage?.[0]?.model, refused.usage?.[0]?.error], ["chatgpt/image", "ChatGPT image generation failed: plan limit"]);
});
