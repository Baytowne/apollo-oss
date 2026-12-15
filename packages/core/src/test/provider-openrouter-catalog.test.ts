import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@apollo/plugin-sdk";
import { KeyStore } from "../providers/openrouter/credentials.js";
import { CATALOG_PROVIDERS } from "../providers/openrouter/catalog-providers.js";
import { createProvider, verifyKey, type Endpoint } from "../providers/openrouter/provider.js";

const KEY = "catalog-fixture-key";
const keys = (key?: string) => new KeyStore(join(mkdtempSync(join(tmpdir(), "catalog-")), "k.key"), key, "Fixture");
const endpoint = (id: string, key?: string): Endpoint => {
  const c = CATALOG_PROVIDERS.find((p) => p.id === id)!;
  return { id: c.id, name: c.name, baseUrl: c.verifyUrl?.replace(/\/models$/, "") ?? "", keys: keys(key), keyRequired: true, verifyPath: c.verifyUrl ?? "", routes: c.routes, staticModels: true, googleKey: c.id === "google" };
};
const sse = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
async function collect(it: AsyncIterable<ProviderEvent>) { const out: ProviderEvent[] = []; for await (const e of it) out.push(e); return out; }

test("catalog has unique, non-clashing ids and https routes only", () => {
  const ids = CATALOG_PROVIDERS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const taken of ["openrouter", "opencode", "opencode-go", "openai-compatible", "claude", "codex", "cursor", "grok", "anthropic", "antigravity", "litellm"]) assert.ok(!ids.includes(taken), taken);
  for (const p of CATALOG_PROVIDERS) for (const r of Object.values(p.routes)) assert.match(r.url, /^https:\/\/[^{<]+$/);
});

test("catalog models appear only once a key is saved, and never fetch /models", async () => {
  let fetched = 0;
  const f = (async () => { fetched++; return new Response("{}"); }) as typeof fetch;
  assert.deepEqual(await createProvider([endpoint("groq")], f).listModels(), []);
  const models = await createProvider([endpoint("groq", KEY)], f).listModels();
  assert.equal(models.length, Object.keys(CATALOG_PROVIDERS.find((p) => p.id === "groq")!.routes).length);
  assert.ok(models.every((m) => m.provider === "groq" && m.id.startsWith("groq/")));
  assert.equal(fetched, 0);
});

test("chat routes post to their own URL with a bearer key", async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const f = (async (url: string, init?: RequestInit) => { seen.push({ url, headers: new Headers(init?.headers) });
    return sse([{ choices: [{ delta: { content: "ok" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]); }) as typeof fetch;
  const id = Object.keys(endpoint("groq").routes!)[0];
  const events = await collect(createProvider([endpoint("groq", KEY)], f).stream({ model: `groq/${id}`, messages: [{ role: "user", content: "hi" }], tools: [] }));
  assert.deepEqual(events.at(-1)?.type, "done");
  assert.equal(seen[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(seen[0].headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(seen[0].headers.get("x-opencode-session"), null);
});

test("Anthropic-compatible routes send the key as bearer and x-api-key", async () => {
  let headers = new Headers(); let url = "";
  const f = (async (u: string, init?: RequestInit) => { url = u; headers = new Headers(init?.headers); return new Response("nope", { status: 500 }); }) as typeof fetch;
  const e = endpoint("minimax", KEY);
  const id = Object.keys(e.routes!)[0];
  await collect(createProvider([e], f).stream({ model: `minimax/${id}`, messages: [{ role: "user", content: "hi" }], tools: [] }));
  assert.equal(url, "https://api.minimax.io/anthropic/v1/messages");
  assert.equal(headers.get("x-api-key"), KEY);
  assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
});

test("Gemini API key goes in x-goog-api-key, never a bearer header", async () => {
  let headers = new Headers(); let url = "";
  const f = (async (u: string, init?: RequestInit) => { url = u; headers = new Headers(init?.headers); return new Response("nope", { status: 500 }); }) as typeof fetch;
  const e = endpoint("google", KEY);
  const id = Object.keys(e.routes!)[0];
  await collect(createProvider([e], f).stream({ model: `google/${id}`, messages: [{ role: "user", content: "hi" }], tools: [] }));
  assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${id}:streamGenerateContent?alt=sse`);
  assert.equal(headers.get("x-goog-api-key"), KEY);
  assert.equal(headers.get("authorization"), null);
});

test("catalog key checks reject only a 401 and skip providers without a check endpoint", async () => {
  const status = (code: number) => (async () => new Response("", { status: code })) as typeof fetch;
  await assert.rejects(verifyKey(endpoint("groq"), KEY, status(401)), /refused/);
  await verifyKey(endpoint("groq"), KEY, status(404));
  let called = false;
  await verifyKey(endpoint("google"), KEY, (async () => { called = true; return new Response(""); }) as typeof fetch);
  assert.equal(called, false);
});
