import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { KeyStore, checkKey, endpointUrl } from "../providers/openrouter/credentials.js";
import { OPENCODE_MODELS, OPENCODE_GO_MODELS_URL, OPENCODE_CHAT_MODELS, OPENCODE_MODELS_URL, OPENCODE_URL, createProvider, jsonValuesInARow, openRouterBalance, redactSecrets, verifyKey, type Endpoint } from "../providers/openrouter/provider.js";

const KEY = "sk-or-v1-" + "a".repeat(64);
const dirs: string[] = [];
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function store(env?: string): KeyStore {
  const dir = mkdtempSync(join(tmpdir(), "openrouter-"));
  dirs.push(dir);
  return new KeyStore(join(dir, "secrets", "model-openrouter", "openrouter.key"), env, "OpenRouter");
}

function openrouter(keys = store(KEY)): Endpoint {
  return { id: "openrouter", name: "OpenRouter", baseUrl: "https://or.test/api/v1", keys, keyRequired: true, verifyPath: "/key" };
}

const sse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const stream = (text: string, cut = 23) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += cut) c.enqueue(bytes.slice(i, i + cut));
      c.close();
    },
  });

interface Call { url: string; init?: RequestInit }
function fake(respond: (url: string, init?: RequestInit) => Response, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
}

const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({ model: "openrouter/anthropic/claude-sonnet-4.5", messages: [{ role: "user", content: "hi" }], tools: [], ...extra });
async function collect(it: AsyncIterable<ProviderEvent>) {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const CATALOG = {
  data: [
    { id: "anthropic/claude-sonnet-4.5", context_length: 1_000_000, supported_parameters: ["tools", "reasoning", "max_tokens"], architecture: { output_modalities: ["text"] } },
    { id: "meta/plain-chat", context_length: 8192, supported_parameters: ["max_tokens"], architecture: { output_modalities: ["text"] } },
    { id: "google/image-out", context_length: 32768, supported_parameters: ["tools"], architecture: { output_modalities: ["image"] } },
    { id: "qwen/coder", supported_parameters: ["tools"] },
    "junk",
  ],
};

test("lists only tool-capable text models, with context and proven thinking levels; caches per key", async () => {
  const calls: Call[] = [];
  const e = openrouter();
  const p = createProvider([e], fake(() => Response.json(CATALOG), calls));
  const want = [
    { id: "openrouter/anthropic/claude-sonnet-4.5", provider: "openrouter", contextWindow: 1_000_000, thinkingLevels: ["low", "medium", "high"] },
    { id: "openrouter/qwen/coder", provider: "openrouter", contextWindow: null },
  ];
  assert.deepEqual(await p.listModels(), want);
  assert.deepEqual(await p.listModels(), want);
  assert.equal(calls.length, 1, "second list served from cache");
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
  e.keys.save("sk-or-v1-" + "b".repeat(64));
  await p.listModels();
  assert.equal(calls.length, 2, "a new key refetches");
});

test("no key: empty catalog, no request, and inference explains the setup", async () => {
  const calls: Call[] = [];
  const p = createProvider([openrouter(store())], fake(() => assert.fail("no request"), calls));
  assert.deepEqual(await p.listModels(), []);
  const events = await collect(p.stream(req()));
  assert.deepEqual(events, [{ type: "error", message: "Add your OpenRouter API key in Settings to use this model.", retryable: false }]);
  assert.equal(calls.length, 0);
});

test("streams text, reasoning once, keep-alive comments and usage; maps the request", async () => {
  const calls: Call[] = [];
  const text =
    ": OPENROUTER PROCESSING\n\n" +
    sse([
      { choices: [{ index: 0, delta: { reasoning: "think", reasoning_details: [{ type: "reasoning.text", text: "think" }] } }] },
      { choices: [{ index: 0, delta: { reasoning: null, reasoning_details: [{ type: "reasoning.summary", summary: "sum" }] } }] },
      { choices: [{ index: 0, delta: { content: "Hel" } }] },
      { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } },
    ]);
  const p = createProvider([openrouter()], fake(() => new Response(stream(text)), calls));
  const events = await collect(p.stream(req({ maxTokens: 50, reasoningEffort: "high", tools: [{ name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } }] })));
  assert.deepEqual(events, [
    { type: "reasoning", text: "think" },
    { type: "reasoning", text: "sum" },
    { type: "text", text: "Hel" },
    { type: "text", text: "lo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 8 } },
  ]);
  assert.equal(calls[0].url, "https://or.test/api/v1/chat/completions");
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.model, "anthropic/claude-sonnet-4.5");
  assert.deepEqual(body.reasoning, { effort: "high" });
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.max_tokens, 50);
  assert.deepEqual(body.tools, [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object" } } }]);
});

test("parallel tool calls: interleaved indexed deltas and index-less upstreams both assemble", async () => {
  const indexed = sse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "bash", arguments: '{"cmd"' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a"}' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: ':"ls"}' } }] }, finish_reason: "tool_calls" }] },
  ]);
  const noIndex = sse([
    { choices: [{ delta: { tool_calls: [{ id: "x1", function: { name: "read", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '"a"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: "x2", function: { name: "bash", arguments: '{"cmd":"ls"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ]);
  for (const [text, ids] of [[indexed, ["call_a", "call_b"]], [noIndex, ["x1", "x2"]]] as const) {
    const p = createProvider([openrouter()], fake(() => new Response(stream(text, 7))));
    assert.deepEqual(await collect(p.stream(req())), [
      { type: "tool_call", id: ids[0], name: "read", arguments: '{"path":"a"}' },
      { type: "tool_call", id: ids[1], name: "bash", arguments: '{"cmd":"ls"}' },
      { type: "done", finishReason: "tool_calls", usage: null },
    ]);
  }
});

test("tool results and images map to the OpenAI message shapes", async () => {
  const calls: Call[] = [];
  const p = createProvider([openrouter()], fake(() => new Response(stream(sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]))), calls));
  await collect(
    p.stream(
      req({
        messages: [
          { role: "user", content: "look", images: [{ mimeType: "IMAGE/PNG", dataBase64: "iVBORw0KGgo=" }] },
          { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: "{}" }] },
          { role: "tool", toolCallId: "c1", content: "file" },
        ],
      }),
    ),
  );
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)).messages, [
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "file" },
  ]);
  const bad = await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: [{ mimeType: "image/bmp", dataBase64: "AAAA" }] }] })));
  assert.equal(bad.length, 1);
  assert.match(bad[0].type === "error" ? bad[0].message : "", /unsupported image type/);
});

test("errors: 401 marks the key refused without echoing it; mid-stream error chunks are redacted; 429 retries", async () => {
  const e = openrouter();
  let status = 401;
  const echo = () => Response.json({ error: { message: `bad key ${KEY}`, code: status } }, { status });
  const p = createProvider([e], fake(echo));
  const [refused] = await collect(p.stream(req()));
  assert.deepEqual(refused, { type: "error", message: "OpenRouter refused the API key (HTTP 401). Enter a new key in Settings.", retryable: false });
  assert.equal(e.keys.state().phase, "needs_reauth");
  status = 429;
  const [limited] = await collect(p.stream(req()));
  assert.deepEqual(limited, { type: "error", message: "OpenRouter HTTP 429: bad key [redacted]", retryable: true });
  await assert.rejects(p.listModels(), (err: Error) => !err.message.includes(KEY));

  const mid = sse([{ choices: [{ delta: { content: "par" } }] }, { error: { code: 502, message: `upstream died ${KEY}` }, choices: [{ delta: { content: "" }, finish_reason: "error" }] }]);
  const q = createProvider([openrouter()], fake(() => new Response(stream(mid))));
  assert.deepEqual(await collect(q.stream(req())), [
    { type: "text", text: "par" },
    { type: "error", message: "OpenRouter stream error: upstream died [redacted]", retryable: false },
  ]);
});

test("openai-compatible endpoint: keyless server lists every model and gets standard reasoning_effort", async () => {
  const calls: Call[] = [];
  const compat: Endpoint = { id: "openai-compatible", name: "Local", baseUrl: "http://localhost:11434/v1", keys: store(), keyRequired: false, verifyPath: "/models" };
  const p = createProvider([openrouter(store()), compat], fake((url) => (url.endsWith("/models") ? Response.json({ data: [{ id: "llama3.3" }, { id: "qwen", max_model_len: 32768 }] }) : new Response(stream(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }])))), calls));
  assert.deepEqual(await p.listModels(), [
    { id: "openai-compatible/llama3.3", provider: "openai-compatible", contextWindow: null },
    { id: "openai-compatible/qwen", provider: "openai-compatible", contextWindow: 32768 },
  ]);
  await collect(p.stream(req({ model: "openai-compatible/llama3.3", reasoningEffort: "low" })));
  const chat = calls.find((c) => c.url.endsWith("/chat/completions"))!;
  assert.equal((chat.init?.headers as Record<string, string>).authorization, undefined);
  const body = JSON.parse(String(chat.init?.body));
  assert.equal(body.model, "llama3.3");
  assert.equal(body.reasoning_effort, "low");
  const [unknown] = await collect(p.stream(req({ model: "litellm/x" })));
  assert.equal(unknown.type, "error");
});

test("one endpoint failing keeps the other's models; all failing throws", async () => {
  const compat: Endpoint = { id: "openai-compatible", name: "Local", baseUrl: "http://localhost:1/v1", keys: store(), keyRequired: false, verifyPath: "/models" };
  const p = createProvider([openrouter(), compat], fake((url) => (url.startsWith("https://or.test") ? Response.json(CATALOG) : new Response("down", { status: 503 }))));
  assert.equal((await p.listModels()).length, 2);
  const q = createProvider([openrouter(), compat], fake(() => new Response("down", { status: 503 })));
  await assert.rejects(q.listModels(), /HTTP 503/);
});

test("verifyKey: 200 accepts, 401 refuses, other statuses and network errors never pass", async () => {
  const e = openrouter();
  await verifyKey(e, KEY, fake(() => Response.json({ data: {} })));
  await assert.rejects(verifyKey(e, KEY, fake(() => new Response("{}", { status: 401 }))), /refused this key/);
  await assert.rejects(verifyKey(e, KEY, fake(() => new Response("oops", { status: 500 }))), /Couldn't check the key: OpenRouter HTTP 500: oops/);
  await assert.rejects(verifyKey(e, KEY, fake(() => { throw new Error("ECONNREFUSED"); })), /Couldn't reach OpenRouter/);
});

test("key store: private atomic file, app key beats env, logout falls back to env, bad input never echoed", () => {
  const keys = store("sk-or-v1-" + "e".repeat(64));
  assert.deepEqual(keys.state(), { phase: "connected", account: null, flow: null, message: "Using the key from the server's environment." });
  keys.save(KEY);
  assert.equal(keys.key(), KEY);
  assert.equal(readFileSync(keys.path, "utf8"), `${KEY}\n`);
  if (process.platform !== "win32") assert.equal(statSync(keys.path).mode & 0o777, 0o600);
  assert.equal(keys.state().message, null);
  keys.refuse(KEY);
  assert.equal(keys.state().phase, "needs_reauth");
  keys.save(KEY);
  assert.equal(keys.state().phase, "connected", "revalidating the same key clears an earlier provider rejection");
  keys.clear();
  assert.equal(keys.key(), "sk-or-v1-" + "e".repeat(64));
  const none = store();
  none.clear();
  assert.equal(none.state().phase, "signed_out");

  assert.equal(checkKey(`  ${KEY}\n`), KEY);
  assert.equal(checkKey("0e5c3a1b-2222-4c4c-9999-aaaaaaaaaaaa:0123456789abcdef"), "0e5c3a1b-2222-4c4c-9999-aaaaaaaaaaaa:0123456789abcdef");
  for (const bad of [undefined, "", "short", `${KEY} x`, `${KEY}\nAPOLLO_X=1`, "k".repeat(1025)]) assert.throws(() => checkKey(bad), /^Error: That doesn't look like an API key\./);
});

test("endpoint URLs: https anywhere, http only on loopback, no credentials or query", () => {
  assert.equal(endpointUrl("https://openrouter.ai/api/v1/", "baseUrl"), "https://openrouter.ai/api/v1");
  assert.equal(endpointUrl("http://127.0.0.1:11434/v1", "x"), "http://127.0.0.1:11434/v1");
  assert.equal(endpointUrl("http://localhost:8000/v1", "x"), "http://localhost:8000/v1");
  for (const bad of ["http://example.com/v1", "ftp://x", "https://u:p@x.test", "https://x.test/v1?k=1", "nope"]) assert.throws(() => endpointUrl(bad, "x"));
});

test("image metadata uses advertised modalities, never model names; exact HTTP image rejection is typed", async () => {
  const p = createProvider([openrouter()], fake(() => Response.json({ data: [
    { id: "looks-like-vision", supported_parameters: ["tools"], architecture: { input_modalities: ["text"] } },
    { id: "plain-name", supported_parameters: ["tools"], architecture: { input_modalities: ["text", "image"] } },
    { id: "unknown", supported_parameters: ["tools"] },
  ] })));
  assert.deepEqual((await p.listModels()).map(m => m.inputModalities), [["text"], ["text", "image"], undefined]);
  for (const [status, message, code] of [
    [404, "No endpoints found that support image input", "image_input_unsupported"],
    [404, "No endpoints found", undefined],
    [500, "No endpoints found that support image input", undefined],
  ] as const) {
    const bad = createProvider([openrouter()], fake(() => Response.json({ error: { message } }, { status })));
    const events = await collect(bad.stream(req()));
    assert.equal(events.length, 1);
    assert.ok(events[0].type === "error");
    assert.equal(events[0].code, code);
  }
});


test("OpenCode lists only its documented chat-completions models from its own model list, and streams there", async () => {
  const calls: Call[] = [];
  const opencode: Endpoint = { id: "opencode", name: "OpenCode", baseUrl: OPENCODE_URL, keys: store(KEY), keyRequired: true, verifyPath: OPENCODE_MODELS_URL, modelsUrl: OPENCODE_MODELS_URL, allowModels: OPENCODE_CHAT_MODELS };
  const p = createProvider([opencode], fake((url) => url === OPENCODE_MODELS_URL
    ? Response.json({ data: [{ id: "kimi-k3" }, { id: "gpt-6-sol" }, { id: "claude-opus-5-5" }, { id: "glm-5.3" }] })
    : new Response(stream(sse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]))), calls));
  assert.deepEqual((await p.listModels()).map((m) => m.id), ["opencode/kimi-k3", "opencode/glm-5.3"]);
  await collect(p.stream(req({ model: "opencode/kimi-k3" })));
  assert.equal(calls.at(-1)!.url, "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(JSON.parse(String(calls.at(-1)!.init?.body)).model, "kimi-k3");
  assert.equal(JSON.parse(String(calls.at(-1)!.init?.body)).usage, undefined, "OpenRouter-only usage flag");
  const before = calls.length;
  const refused = await collect(p.stream(req({ model: "opencode/gpt-6-sol" })));
  assert.equal(refused[0]?.type, "error");
  assert.equal(calls.length, before, "unsupported protocols cannot reach inference via an explicit model ID");
});

test("OpenRouter reports each request's price and the account's remaining credit; failures report nothing", async () => {
  const p = createProvider([openrouter()], fake(() => new Response(stream(sse([
    { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.0042 } },
  ])))));
  const done = (await collect(p.stream(req()))).at(-1);
  assert.deepEqual(done, { type: "done", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, costUsd: 0.0042 } });
  const e = openrouter();
  assert.equal(await openRouterBalance(e, fake((url) => url.endsWith("/credits") ? Response.json({ data: { total_credits: 25, total_usage: 7.5 } }) : new Response("", { status: 404 }))), 17.5);
  assert.equal(await openRouterBalance(e, fake(() => new Response("no", { status: 403 }))), null);
  assert.equal(await openRouterBalance(openrouter(store()), fake(() => { throw new Error("no request without a key"); })), null);
});


test("403 preserves the provider explanation and a working key instead of demanding replacement", async () => {
  const keys = store(KEY);
  const endpoint: Endpoint = { id: "opencode", name: "OpenCode", baseUrl: "https://opencode.test/v1", keys, keyRequired: true, verifyPath: "/models" };
  let denied = true;
  const provider = createProvider([endpoint], fake(() => denied
    ? Response.json({ error: { message: `Model is not available for this account ${KEY}` } }, { status: 403 })
    : new Response(stream(sse([{ choices: [{ delta: { content: "Still works" }, finish_reason: "stop" }] }])))));
  const [error] = await collect(provider.stream(req({ model: "opencode/glm-free" })));
  assert.equal(error.type, "error");
  if (error.type !== "error") throw new Error("Expected provider error");
  assert.match(error.message, /OpenCode HTTP 403 Forbidden: Model is not available for this account \[redacted\]/);
  assert.doesNotMatch(error.message, /Enter a new key/);
  assert.ok(!error.message.includes(KEY));
  assert.equal(keys.state().phase, "connected");
  denied = false;
  assert.equal((await collect(provider.stream(req({ model: "opencode/deepseek" }))))[0].type, "text");
  await assert.rejects(verifyKey(endpoint, KEY, fake(() => Response.json({ error: { message: "Restricted endpoint" } }, { status: 403 }))), /403 Forbidden: Restricted endpoint/);
  assert.equal(keys.state().phase, "connected");
});


test("OpenCode exposes native protocol models, Muse Contributor and separate Go catalog with exact route/session identity", async () => {
  const calls: Call[] = [];
  const endpoints: Endpoint[] = [
    { id: "opencode", name: "OpenCode", baseUrl: OPENCODE_URL, keys: store(KEY), keyRequired: true, verifyPath: OPENCODE_MODELS_URL, modelsUrl: OPENCODE_MODELS_URL, routes: OPENCODE_MODELS.opencode },
    { id: "opencode-go", name: "OpenCode Go", baseUrl: "https://opencode.ai/inference/go/openai/v1", keys: store("opencode-go-independent-fixture-key"), keyRequired: true, verifyPath: OPENCODE_GO_MODELS_URL, modelsUrl: OPENCODE_GO_MODELS_URL, routes: OPENCODE_MODELS["opencode-go"] },
  ];
  const models = ["muse-spark-1.3-contributor-free", "muse-spark-1.2-contributor-free", "claude-opus-5-5", "gemini-4-argon", "gpt-6-sol", "test", "jev-1.13"];
  const provider = createProvider(endpoints, fake((url) => {
    if(url === OPENCODE_MODELS_URL) return Response.json({data:models.map(id=>({id}))});
    if(url === OPENCODE_GO_MODELS_URL) return Response.json({data:["muse-spark-1.3-contributor", "muse-spark-1.2-contributor"].map(id=>({id}))});
    return new Response(stream(sse([
      {type:"response.output_text.delta",item_id:"reply",delta:"Muse is here"},
      {type:"response.completed",response:{status:"completed",output:[],usage:{input_tokens:20,output_tokens:4}}},
    ])),{headers:{"content-type":"text/event-stream"}});
  }, calls));
  const available = await provider.listModels();
  assert.equal(available.length,7);
  assert.ok(available.some(m=>m.id === "opencode/muse-spark-1.3-contributor-free" && m.thinkingLevels?.includes("xhigh")));
  assert.ok(available.some(m=>m.id === "opencode-go/muse-spark-1.3-contributor"));
  assert.ok(!available.some(m=>m.id.endsWith("/test")||m.id.includes("jev")));
  await collect(provider.stream(req({model:"opencode/muse-spark-1.3-contributor-free",cacheKey:"chat-one",reasoningEffort:"high"})));
  assert.equal(calls.at(-1)!.url, "https://opencode.ai/inference/openai/v1/responses");
  assert.equal(JSON.parse(String(calls.at(-1)!.init?.body)).model,"muse-spark-1.3-contributor-free");
  await collect(provider.stream(req({model:"opencode-go/muse-spark-1.3-contributor",cacheKey:"chat-two"})));
  assert.equal(calls.at(-1)!.url,"https://opencode.ai/inference/go/openai/v1/responses");
  const headers = new Headers(calls.at(-1)!.init?.headers);
  assert.equal(headers.get("authorization"),"Bearer opencode-go-independent-fixture-key");
  assert.equal(headers.get("x-opencode-session"),"chat-two");
  assert.equal(headers.get("user-agent"),APOLLO_USER_AGENT);
  const before = calls.length;
  const rejected=await collect(provider.stream(req({model:"opencode/jev-1.13"})));
  assert.equal(rejected[0].type,"error");assert.equal(calls.length,before);
  const another = createProvider([endpoints[0],{...endpoints[1],keys:store()}],fake(()=>Response.json({data:models.map(id=>({id}))})));
  assert.ok(!(await another.listModels()).some(m=>m.provider === "opencode-go"),"no Go key is copied from pay-as-you-go");
});


test("chat tool calls never execute on EOF, error, blocked or token-limit completion", async () => {
  for (const finish_reason of [null, "error", "content_filter", "length"]) {
    const chunks: unknown[] = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "write", function: { name: "write_file", arguments: '{"path":"x"}' } }] } }] }];
    if (finish_reason) chunks.push({choices:[{delta:{},finish_reason}]});
    const p = createProvider([openrouter()], fake(() => new Response(stream(sse(chunks)))));
    const events = await collect(p.stream(req()));
    assert.ok(!events.some(e=>e.type === "tool_call"));
    assert.equal(events.at(-1)?.type, finish_reason === "length" ? "done" : "error");
    if (finish_reason === "length") assert.equal((events.at(-1) as Extract<ProviderEvent,{type:"done"}>).finishReason,"length");
  }
});

test("a broken tool call no longer ends the turn: every call goes to the core, and the log says how it arrived without secrets", async () => {
  const logged: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const run = async (chunks: unknown[]) => {
      const p = createProvider([openrouter()], fake(() => new Response(stream(sse(chunks)))));
      return collect(p.stream(req()));
    };
    // One good call, one with JSON that stops early, one holding a secret, one with no name.
    const events = await run([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "good", function: { name: "read", arguments: '{"path":"a"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "cut", function: { name: "bash", arguments: '{"command":"echo \\"hi' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 2, id: "secret", function: { name: "write_file", arguments: '{"path":"t","content":"token=FAKE0SECRET0VALUE0TH6MKAY73VHM' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 3, id: "noname", function: { arguments: '{}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]);
    assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => e.type === "tool_call" && [e.id, e.name]), [["good", "read"], ["cut", "bash"], ["secret", "write_file"], ["noname", "unnamed_tool_call"]]);
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "tool_calls", usage: null });
    assert.equal(events.some((e) => e.type === "error"), false);
    assert.equal(logged.length, 3);
    assert.match(logged[0]!, /broken tool call from OpenRouter .* \(call 2 of 4\): invalid JSON .*name "bash", 1 id\(s\), index sent/);
    assert.match(logged[2]!, /call 4 of 4\): no tool name/);
    assert.ok(!logged.join("\n").includes("FAKE0SECRET0VALUE0TH6MKAY73VHM"), logged[1]);
    assert.match(logged[1]!, /token=\[redacted\]/);
  } finally {
    console.error = real;
  }
});

test("two parallel calls merged by an upstream that numbers nothing are logged as merged, and still reach the core", async () => {
  const logged: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const p = createProvider([openrouter()], fake(() => new Response(stream(sse([
      { choices: [{ delta: { tool_calls: [{ id: "x1", function: { name: "command_start", arguments: '{"command":"swap"}' } }] } }] },
      // The second call arrives with no index and no id: today's assembly can only treat it as more of the first.
      { choices: [{ delta: { tool_calls: [{ function: { arguments: '{"path":"/tmp/t","content":"x"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ])))));
    const events = await collect(p.stream(req()));
    const calls = events.filter((e) => e.type === "tool_call");
    assert.equal(calls.length, 1);
    assert.equal(events.some((e) => e.type === "error"), false);
    assert.match(logged[0]!, /invalid JSON .*index missing, 2 deltas, .*2 JSON values in a row \(calls merged\?\)/);
  } finally {
    console.error = real;
  }
});

test("redaction keeps a call's shape and hides keys, tokens and long secret-looking runs", () => {
  assert.equal(redactSecrets('{"password": "hunter22", "path": "/etc/x"}'), '{"password": "[redacted]", "path": "/etc/x"}');
  assert.equal(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"), "Authorization: [redacted] [redacted]");
  assert.equal(redactSecrets("key sk-or-v1-thekey here", "sk-or-v1-thekey"), "key [redacted] here");
  assert.equal(jsonValuesInARow('{"a":"}{"}'), 1);
  assert.equal(jsonValuesInARow('{"a":1}{"b":2}'), 2);
});

