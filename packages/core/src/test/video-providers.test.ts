import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { KeyStore } from "../providers/openrouter/credentials.js";
import { geminiVideoType, streamGemini } from "../providers/openrouter/opencode-gemini.js";
import { OPENCODE_MODELS, createProvider, type Endpoint } from "../providers/openrouter/provider.js";
import { CATALOG_PROVIDERS } from "../providers/openrouter/catalog-providers.js";

const KEY = "sk-test-" + "b".repeat(40);
const dirs: string[] = [];
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function keys(): KeyStore {
  const dir = mkdtempSync(join(tmpdir(), "video-prov-"));
  dirs.push(dir);
  return new KeyStore(join(dir, "k.key"), KEY, "Test");
}
const sse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
async function collect(it: AsyncIterable<ProviderEvent>) {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const VIDEO = { mimeType: "video/mp4", bytes: 3, dataBase64: "AAAA" };

test("OpenRouter: video goes as a video_url data part; other chat servers send none; a video routing refusal is precise", async () => {
  const bodies: any[] = [];
  let status = 200;
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (status !== 200) return new Response(JSON.stringify({ error: { message: "No endpoints found that support video input" } }), { status });
    return new Response(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const openrouter: Endpoint = { id: "openrouter", name: "OpenRouter", baseUrl: "https://or.test/api/v1", keys: keys(), keyRequired: true, verifyPath: "/key" };
  const local: Endpoint = { id: "local", name: "Local", baseUrl: "https://local.test/v1", keys: keys(), keyRequired: false, verifyPath: "" };
  const p = createProvider([openrouter, local], fetchImpl);
  const req = (model: string): ProviderRequest => ({ model, tools: [], messages: [{ role: "user", content: "watch", videos: [VIDEO] }] });
  await collect(p.stream(req("openrouter/google/gemini-x")));
  assert.deepEqual(bodies[0].messages[0].content, [{ type: "text", text: "watch" }, { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } }]);
  await collect(p.stream(req("local/model")));
  assert.equal(bodies[1].messages[0].content, "watch", "a generic chat server gets no video part");
  status = 404;
  const refused = await collect(p.stream(req("openrouter/google/gemini-x")));
  assert.equal(refused[0]?.type === "error" ? refused[0].code : null, "video_input_unsupported");
  const over = await collect(p.stream({ ...req("openrouter/x"), messages: [{ role: "user", content: "x", videos: [{ ...VIDEO, dataBase64: "A".repeat(20 * 1024 * 1024) }] }] }));
  assert.match(over[0]?.type === "error" ? over[0].message : "", /inline limit/);
});

test("model lists: video input only where Apollo can send it (Gemini routes, OpenRouter's live catalog)", async () => {
  const catalog = { data: [
    { id: "google/gemini-x", supported_parameters: ["tools"], architecture: { input_modalities: ["text", "image", "video"], output_modalities: ["text"] } },
  ] };
  const local = { data: [{ id: "omni", input_modalities: ["text", "image", "video"] }] };
  const fetchImpl = (async (url: string) => Response.json(String(url).includes("or.test") ? catalog : local)) as typeof fetch;
  const routes = {
    "gemini-y": { name: "Gemini Y", protocol: "gemini" as const, url: "https://g.test/x:streamGenerateContent?alt=sse", context: 1, inputs: ["text", "image", "video"], thinking: [] },
    "chat-y": { name: "Chat Y", protocol: "chat" as const, url: "https://g.test/chat", context: 1, inputs: ["text", "image", "video"], thinking: [] },
  };
  const p = createProvider([
    { id: "openrouter", name: "OpenRouter", baseUrl: "https://or.test/api/v1", keys: keys(), keyRequired: true, verifyPath: "/key" },
    { id: "local", name: "Local", baseUrl: "https://local.test/v1", keys: keys(), keyRequired: false, verifyPath: "" },
    { id: "cat", name: "Cat", baseUrl: "https://g.test", keys: keys(), keyRequired: true, verifyPath: "", routes, staticModels: true },
  ], fetchImpl);
  const byId = Object.fromEntries((await p.listModels()).map((m) => [m.id, m.inputModalities]));
  assert.deepEqual(byId["openrouter/google/gemini-x"], ["text", "image", "video"]);
  assert.deepEqual(byId["local/omni"], ["text", "image"]);
  assert.deepEqual(byId["cat/gemini-y"], ["text", "image", "video"]);
  assert.deepEqual(byId["cat/chat-y"], ["text", "image"]);
  // The shipped snapshots: video only on Gemini-protocol routes, as models.dev states for them.
  const shipped = [...Object.values(OPENCODE_MODELS), ...CATALOG_PROVIDERS.map((c) => c.routes)].flatMap((r) => Object.values(r));
  assert.ok(shipped.some((r) => r.inputs.includes("video")));
  assert.ok(shipped.every((r) => !r.inputs.includes("video") || r.protocol === "gemini"));
  assert.ok(OPENCODE_MODELS.opencode!["gemini-3.6-flash"]!.inputs.includes("video"));
});

test("Gemini: a video goes as inlineData (QuickTime as video/mov); an unsupported video type maps to the precise code", async () => {
  let body: any;
  const ok = (async (_u: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  await collect(streamGemini({ model: "g", tools: [], messages: [{ role: "user", content: "watch", videos: [{ ...VIDEO, mimeType: "video/quicktime" }] }] }, "https://g.test/x", KEY, ok));
  assert.deepEqual(body.contents[0].parts, [{ inlineData: { mimeType: "video/mov", data: "AAAA" } }, { text: "watch" }]);
  assert.equal(geminiVideoType("video/webm"), "video/webm");

  const routes = { "gemini-z": { name: "Gemini Z", protocol: "gemini" as const, url: "https://g.test/z:streamGenerateContent?alt=sse", context: 1, inputs: ["text", "video"], thinking: [] } };
  const refuse = (async () => new Response(JSON.stringify({ error: { message: "Unsupported MIME type: video/webm" } }), { status: 400 })) as typeof fetch;
  const p = createProvider([{ id: "cat", name: "Cat", baseUrl: "https://g.test", keys: keys(), keyRequired: true, verifyPath: "", routes, staticModels: true }], refuse);
  const events = await collect(p.stream({ model: "cat/gemini-z", tools: [], messages: [{ role: "user", content: "x", videos: [VIDEO] }] }));
  assert.equal(events[0]?.type === "error" ? events[0].code : null, "video_input_unsupported");
  const plain = await collect(p.stream({ model: "cat/gemini-z", tools: [], messages: [{ role: "user", content: "x" }] }));
  assert.equal(plain[0]?.type === "error" ? plain[0].code : "none", undefined, "no video in the request: an ordinary error");
});

test("a request too large for its inline video maps to video_input_unsupported (OpenRouter 413, Gemini 400 payload size); without video it stays an ordinary error", async () => {
  let reply = { status: 413, message: "Request Entity Too Large" };
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { message: reply.message } }), { status: reply.status })) as typeof fetch;
  const routes = { "gemini-z": { name: "Gemini Z", protocol: "gemini" as const, url: "https://g.test/z:streamGenerateContent?alt=sse", context: 1, inputs: ["text", "video"], thinking: [] } };
  const p = createProvider([
    { id: "openrouter", name: "OpenRouter", baseUrl: "https://or.test/api/v1", keys: keys(), keyRequired: true, verifyPath: "/key" },
    { id: "cat", name: "Cat", baseUrl: "https://g.test", keys: keys(), keyRequired: true, verifyPath: "", routes, staticModels: true },
  ], fetchImpl);
  const code = async (model: string, videos = true) => {
    const [e] = await collect(p.stream({ model, tools: [], messages: [{ role: "user", content: "x", ...(videos ? { videos: [VIDEO] } : {}) }] }));
    return e?.type === "error" ? (e.code ?? "none") : "no error";
  };
  assert.equal(await code("openrouter/google/gemini-x"), "video_input_unsupported");
  assert.equal(await code("cat/gemini-z"), "video_input_unsupported");
  assert.equal(await code("openrouter/google/gemini-x", false), "none");
  reply = { status: 400, message: "Request payload size exceeds the limit: 20971520 bytes." };
  assert.equal(await code("cat/gemini-z"), "video_input_unsupported");
  assert.equal(await code("openrouter/google/gemini-x"), "video_input_unsupported");
  reply = { status: 400, message: "Invalid value at 'contents[0]'" };
  assert.equal(await code("cat/gemini-z"), "none", "another 400 is not a size refusal");
});
