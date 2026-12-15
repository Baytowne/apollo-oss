import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { createProvider, MAX_IMAGE_BYTES } from "../providers/litellm/provider.js";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function sse(chunks: unknown[], done = true): string[] {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
  if (done) lines.push("data: [DONE]\n\n");
  return lines;
}

function bodyOf(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

function fakeFetch(respond: (url: string, init?: RequestInit) => Response, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
}

function req(extra: Partial<ProviderRequest> = {}): ProviderRequest {
  return { model: "litellm/gpt-sol", messages: [{ role: "user", content: "hi" }], tools: [], ...extra };
}

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

test("streams text deltas and reports usage", async () => {
  const calls: Call[] = [];
  const parts = sse([
    { choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }] },
    { choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] },
    { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
    {
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
    },
  ]);
  // Split one line across two network chunks to exercise buffering.
  const joined = parts.join("");
  const fetchImpl = fakeFetch(() => new Response(bodyOf([joined.slice(0, 30), joined.slice(30)])), calls);
  const p = createProvider({ baseUrl: "http://proxy/v1/" }, { APOLLO_LITELLM_KEY: "sk-test" }, fetchImpl);
  const events = await collect(p.stream(req({ maxTokens: 50 })));

  assert.deepEqual(events, [
    { type: "text", text: "Hel" },
    { type: "reasoning", text: "thinking" },
    { type: "text", text: "lo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 8 } },
  ]);
  assert.equal(calls[0].url, "http://proxy/v1/chat/completions");
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer sk-test");
  assert.equal(headers["user-agent"], APOLLO_USER_AGENT);
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.model, "gpt-sol");
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.max_tokens, 50);
  assert.equal(body.tools, undefined);
});

test("maps messages and tools into the request", async () => {
  const calls: Call[] = [];
  const fetchImpl = fakeFetch(() => new Response(bodyOf(sse([]))), calls);
  const p = createProvider({}, {}, fetchImpl);
  await collect(
    p.stream(
      req({
        messages: [
          { role: "system", content: "sys" },
          { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a"}' }] },
          { role: "tool", content: "file text", toolCallId: "c1" },
        ],
        tools: [{ name: "read_file", description: "Read", tier: "read", inputSchema: { type: "object" } }],
      }),
    ),
  );
  assert.equal(calls[0].url, "http://127.0.0.1:4100/v1/chat/completions");
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, undefined);
  const body = JSON.parse(String(calls[0].init?.body));
  assert.deepEqual(body.messages, [
    { role: "system", content: "sys" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "file text" },
  ]);
  assert.deepEqual(body.tools, [
    { type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object" } } },
  ]);
});

test("user images become text plus image_url content parts", async () => {
  const calls: Call[] = [];
  const p = createProvider({}, {}, fakeFetch(() => new Response(bodyOf(sse([]))), calls));
  await collect(
    p.stream(
      req({
        messages: [
          { role: "user", content: "plain" },
          { role: "user", content: "what is this?", images: [{ mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }] },
        ],
      }),
    ),
  );
  const body = JSON.parse(String(calls[0].init?.body));
  assert.deepEqual(body.messages, [
    { role: "user", content: "plain" },
    {
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ],
    },
  ]);
});

test("unsupported or oversized images are rejected before the network without echoing data", async () => {
  const calls: Call[] = [];
  const p = createProvider({}, {}, fakeFetch(() => new Response(bodyOf(sse([]))), calls));
  const bad = [
    { mimeType: "image/svg+xml", dataBase64: "PHN2Zz48L3N2Zz4=" },
    { mimeType: "image/png", dataBase64: "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 1) / 3) * 4) },
  ];
  for (const img of bad) {
    const events = await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: [img] }] })));
    assert.equal(events.length, 1);
    const e = events[0];
    assert.ok(e.type === "error" && e.retryable === false && e.message.startsWith("LiteLLM request rejected:"));
    assert.ok(!e.message.includes(img.dataBase64.slice(0, 16)));
  }
  assert.equal(calls.length, 0);
});

test("base64 echoed in an upstream error body is omitted", async () => {
  const data = "QUJD".repeat(100);
  const p = createProvider({}, {}, fakeFetch(() => new Response(`bad image data:image/png;base64,${data}`, { status: 400 })));
  const events = await collect(p.stream(req()));
  assert.deepEqual(events, [{ type: "error", message: "LiteLLM HTTP 400: bad image [base64 omitted]", retryable: false }]);
});

test("accumulates tool-call arguments split across chunks", async () => {
  const parts = sse([
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"pa' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: 'th":"x.ts"}' } },
              { index: 1, id: "call_b", function: { name: "list_dir", arguments: "{}" } },
            ],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } },
  ]);
  const p = createProvider({}, {}, fakeFetch(() => new Response(bodyOf(parts))));
  const events = await collect(p.stream(req()));
  assert.deepEqual(events, [
    { type: "tool_call", id: "call_a", name: "read_file", arguments: '{"path":"x.ts"}' },
    { type: "tool_call", id: "call_b", name: "list_dir", arguments: "{}" },
    { type: "done", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 0 } },
  ]);
});

test("flushes tool calls when the stream ends without finish_reason", async () => {
  const parts = sse(
    [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "glob", arguments: "{}" } }] } }] }],
    false,
  );
  const p = createProvider({}, {}, fakeFetch(() => new Response(bodyOf(parts))));
  const events = await collect(p.stream(req()));
  assert.deepEqual(events, [
    { type: "tool_call", id: "call_0", name: "glob", arguments: "{}" },
    { type: "done", finishReason: "tool_calls", usage: null },
  ]);
});

test("429 is a retryable error, 400 is not", async () => {
  const p429 = createProvider({}, {}, fakeFetch(() => new Response("rate limited", { status: 429 })));
  const e429 = await collect(p429.stream(req()));
  assert.equal(e429.length, 1);
  assert.deepEqual(e429[0], { type: "error", message: "LiteLLM HTTP 429: rate limited", retryable: true });

  const p400 = createProvider({}, {}, fakeFetch(() => new Response("bad", { status: 400 })));
  const e400 = await collect(p400.stream(req()));
  assert.deepEqual(e400, [{ type: "error", message: "LiteLLM HTTP 400: bad", retryable: false }]);

  const p503 = createProvider({}, {}, fakeFetch(() => new Response(null, { status: 503 })));
  assert.deepEqual(await collect(p503.stream(req())), [{ type: "error", message: "LiteLLM HTTP 503", retryable: true }]);
});

test("listModels prefixes ids, reads context window, and applies the exclude filter", async () => {
  const calls: Call[] = [];
  const data = {
    data: [
      { id: "gpt-sol", max_input_tokens: 128000 },
      { id: "claude-sonnet", context_window: 200000 },
      { id: "local-fast" },
      { id: "OMP-router" },
      { id: "gemini-flash" },
      { id: "auto" },
      { id: "google-antigravity/gpt-image-1.5" },
    ],
  };
  const fetchImpl = fakeFetch(() => Response.json(data), calls);

  const def = createProvider({ baseUrl: "http://proxy/v1" }, {}, fetchImpl);
  assert.deepEqual(await def.listModels(), [
    { id: "litellm/gpt-sol", provider: "litellm", contextWindow: 128000 },
    { id: "litellm/local-fast", provider: "litellm", contextWindow: null },
  ]);
  assert.equal(calls[0].url, "http://proxy/v1/models");

  const custom = createProvider({ exclude: "^(claude|local)" }, {}, fetchImpl);
  assert.deepEqual(
    (await custom.listModels()).map((m) => m.id),
    ["litellm/gpt-sol"],
  );

  const none = createProvider({ exclude: "" }, {}, fetchImpl);
  assert.equal((await none.listModels()).length, 2);

  const failing = createProvider({}, {}, fakeFetch(() => new Response("nope", { status: 401 })));
  await assert.rejects(failing.listModels(), /LiteLLM HTTP 401: nope/);
});

test("listModels offers only the thinking levels /model/info proves, and only a manual level sends reasoning_effort", async () => {
  const models = { data: ["deepseek-pro", "gpt-sol", "deepseek-flash", "local-fast", "or-sol", "or-gpt"].map((id) => ({ id, max_input_tokens: 1000 })) };
  const info = {
    data: [
      { model_name: "deepseek-pro", model_info: { supports_reasoning: true, supports_xhigh_reasoning_effort: true, supports_max_reasoning_effort: true } },
      {
        model_name: "gpt-sol",
        model_info: { supports_reasoning: true, supports_none_reasoning_effort: true, supports_minimal_reasoning_effort: false, supports_xhigh_reasoning_effort: true },
      },
      { model_name: "deepseek-flash", model_info: { supports_reasoning: true, supports_xhigh_reasoning_effort: null } },
      // A default effort in the route's params is not a knob the model is known to take.
      { model_name: "local-fast", litellm_params: { reasoning_effort: "none" }, model_info: { supports_reasoning: null } },
      { model_name: "or-sol", model_info: { supports_reasoning: true, reasoning_effort_levels: ["none", "minimal", "low", "high", "max"] } },
      // Two deployments behind one route: only what both take.
      { model_name: "or-gpt", model_info: { supports_reasoning: true, supports_xhigh_reasoning_effort: true } },
      { model_name: "or-gpt", model_info: { supports_reasoning: true, supports_low_reasoning_effort: false } },
    ],
  };
  const calls: Call[] = [];
  const route = (url: string) => (url.endsWith("/model/info") ? Response.json(info) : url.endsWith("/models") ? Response.json(models) : new Response(bodyOf(sse([]))));
  const p = createProvider({}, { APOLLO_LITELLM_KEY: "sk-test" }, fakeFetch(route, calls));
  assert.deepEqual(Object.fromEntries((await p.listModels()).map((m) => [m.id, m.thinkingLevels])), {
    "litellm/deepseek-pro": ["low", "medium", "high", "xhigh", "max"],
    "litellm/gpt-sol": ["none", "low", "medium", "high", "xhigh"],
    "litellm/deepseek-flash": ["low", "medium", "high"],
    "litellm/local-fast": undefined,
    "litellm/or-sol": ["none", "low", "high", "max"],
    "litellm/or-gpt": ["medium", "high"],
  });
  assert.equal((calls.find((c) => c.url.endsWith("/model/info"))?.init?.headers as Record<string, string>).authorization, "Bearer sk-test");

  // Unreachable metadata proves nothing: the models still list, with no thinking levels.
  const blind = createProvider({}, {}, fakeFetch((url) => (url.endsWith("/models") ? Response.json(models) : new Response("down", { status: 503 }))));
  assert.ok((await blind.listModels()).every((m) => m.thinkingLevels === undefined));

  await collect(p.stream(req({ model: "litellm/deepseek-pro", reasoningEffort: "max" })));
  await collect(p.stream(req({ model: "litellm/deepseek-pro" })));
  const [manual, auto] = calls.filter((c) => c.url.endsWith("/chat/completions")).map((c) => JSON.parse(String(c.init?.body)));
  assert.equal(manual.reasoning_effort, "max");
  assert.ok(!("reasoning_effort" in auto), "automatic leaves the route's own default");
});

test("OMP-backed and legacy Claude OAuth routes stay blocked even if exclude is disabled", async () => {
  const calls: Call[] = [];
  const provider = createProvider({ exclude: "" }, {}, fakeFetch(() => new Response(bodyOf(sse([]))), calls));
  for (const model of ["claude-sonnet", "claude-sonnet-5", "claude-opus", "claude-fable", "claude-haiku", "gemini-flash", "grok", "kimi", "auto", "google-antigravity/claude", "github-copilot/gpt-4.1"]) {
    const events = await collect(provider.stream(req({ model: `litellm/${model}` })));
    assert.equal(events[0]?.type, "error", model);
    assert.equal(events.length, 1);
  }
  assert.equal(calls.length, 0);
});

test("excluded credit-metered routes cannot be called from an older chat", async () => {
  const calls: Call[] = [];
  const provider = createProvider({ exclude: "^(or-|deepseek-|gpt-)" }, {}, fakeFetch(() => new Response(bodyOf(sse([]))), calls));
  const events = await collect(provider.stream(req({ model: "litellm/or-opus" })));
  assert.equal(events[0]?.type, "error");
  assert.equal(calls.length, 0);
});
test("invalid exclude regex fails at creation", () => {
  assert.throws(() => createProvider({ exclude: "(" }, {}, fakeFetch(() => new Response(""))));
});

test("abort mid-stream ends with an aborted error", async () => {
  const enc = new TextEncoder();
  const fetchImpl = fakeFetch(
    (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "a" } }] })}\n`));
            init?.signal?.addEventListener("abort", () => c.error(init?.signal?.reason));
          },
        }),
      ),
  );
  const ac = new AbortController();
  const p = createProvider({}, {}, fetchImpl);
  const events: ProviderEvent[] = [];
  for await (const e of p.stream(req({ signal: ac.signal }))) {
    events.push(e);
    if (e.type === "text") ac.abort();
  }
  assert.deepEqual(events, [
    { type: "text", text: "a" },
    { type: "error", message: "aborted", retryable: false },
  ]);
});

test("pre-aborted signal yields aborted without streaming", async () => {
  const ac = new AbortController();
  ac.abort();
  const fetchImpl = fakeFetch((_url, init) => {
    init?.signal?.throwIfAborted();
    return new Response(bodyOf(sse([])));
  });
  const p = createProvider({}, {}, fetchImpl);
  assert.deepEqual(await collect(p.stream(req({ signal: ac.signal }))), [
    { type: "error", message: "aborted", retryable: false },
  ]);
});

test("oversized line is rejected", async () => {
  const big = "data: " + "x".repeat(1024 * 1024 + 10);
  const p = createProvider({}, {}, fakeFetch(() => new Response(bodyOf([big]))));
  assert.deepEqual(await collect(p.stream(req())), [
    { type: "error", message: "LiteLLM stream line exceeds 1 MiB", retryable: false },
  ]);
});

test("image capability is proved across every deployment behind a LiteLLM route", async () => {
  const routes = [
    ["or-yes", true], ["or-yes", true], ["or-no", false],
    ["or-mixed", true], ["or-mixed", false], ["or-unknown", undefined],
    ["or-partial", true], ["or-partial", undefined],
  ] as const;
  const p = createProvider({}, {}, fakeFetch(url => Response.json({
    data: url.endsWith("/model/info")
      ? routes.map(([model_name, supports_vision]) => ({ model_name, model_info: { supports_vision } }))
      : [...new Set(routes.map(([id]) => id))].map(id => ({ id })),
  })));
  assert.deepEqual(Object.fromEntries((await p.listModels()).map(m => [m.id, m.inputModalities])), {
    "litellm/or-yes": ["text", "image"], "litellm/or-no": ["text"], "litellm/or-mixed": ["text"], "litellm/or-unknown": undefined, "litellm/or-partial": undefined,
  });
});

test("a custom API's own model rows give thinking levels, context and dollar prices; a known host's catalog fills the rest", async () => {
  // Rows as api.refuseless.com/v1/models answered on 2026-11-10 ("off" is Apollo's "none"; a level it does not list is never offered).
  const refuseless = { data: [
    { id: "deepseek-v4.1-flash-abliterated", object: "model", owned_by: "refuseless", abliterated: true, vision: false, context_length: 1048576, reasoning_efforts: ["off", "low", "high", "max"], reasoning_default: "low", pricing: { currency: "USD", input_per_m: 0.28, cached_input_per_m: 0.04, output_per_m: 0.84 } },
    { id: "glm-5.3-abliterated", context_length: 1048576, reasoning_efforts: ["low", "high", "max", "silly"], pricing: { currency: "EUR", input_per_m: 1, output_per_m: 2 } },
    { id: "plain" },
  ] };
  const calls: Call[] = [];
  const r = createProvider({ baseUrl: "https://api.refuseless.com/v1", exclude: "" }, { APOLLO_LITELLM_KEY: "sk-r" }, fakeFetch((url) => (url.endsWith("/models") ? Response.json(refuseless) : new Response("no", { status: 404 })), calls), { prefix: "custom-r" });
  const models = await r.listModels();
  assert.deepEqual(models[0], { id: "custom-r/deepseek-v4.1-flash-abliterated", provider: "custom-r", contextWindow: 1048576, thinkingLevels: ["none", "low", "high", "max"], catalog_v1: { provider: "custom-r", contextWindow: 1048576, inputPerMTok: 0.28, outputPerMTok: 0.84, cachedInputPerMTok: 0.04, reasoning: true, vision: false } });
  assert.deepEqual(models[1]!.thinkingLevels, ["low", "high", "max"]);
  assert.equal(models[1]!.catalog_v1?.inputPerMTok, undefined, "a price in another currency is not shown as dollars");
  assert.deepEqual(models[2], { id: "custom-r/plain", provider: "custom-r", contextWindow: null });
  assert.deepEqual(calls.map((c) => c.url), ["https://api.refuseless.com/v1/models"], "a host with no catalog gets no extra request");
  await collect(r.stream(req({ model: "custom-r/deepseek-v4.1-flash-abliterated", reasoningEffort: "none" })));
  assert.equal(JSON.parse(String(calls.at(-1)!.init?.body)).reasoning_effort, "none");

  // UncensoredLLM: bare /models rows, and /catalog as it answered on 2026-11-10. "reasoning" there is a flag, not a level list: no selector.
  const ullm = { data: [{ id: "kimi-k2.6-thinking", object: "model", owned_by: "Moonshot" }, { id: "gone", object: "model" }] };
  const cat = { data: [
    { id: "kimi-k2.6-thinking", display_name: "Kimi K2.6 Thinking", context_window: 262144, max_output_tokens: null, pricing: { unit: "usd_per_million_tokens", input: 0.975, cache_read: null, output: 4.5 }, supported_parameters: ["tools", "reasoning"] },
    { id: "not-listed", context_window: 5 },
  ] };
  const calls2: Call[] = [];
  const u = createProvider({ baseUrl: "https://api.uncensoredllm.ai/v1", exclude: "" }, { APOLLO_LITELLM_KEY: "sk-u" }, fakeFetch((url) => (url.endsWith("/catalog") ? Response.json(cat) : url.endsWith("/models") ? Response.json(ullm) : new Response("no", { status: 404 })), calls2), { prefix: "custom-u" });
  assert.deepEqual(await u.listModels(), [
    { id: "custom-u/kimi-k2.6-thinking", provider: "custom-u", contextWindow: 262144, catalog_v1: { provider: "custom-u", name: "Kimi K2.6 Thinking", contextWindow: 262144, inputPerMTok: 0.975, outputPerMTok: 4.5, reasoning: true, tools: true } },
    { id: "custom-u/gone", provider: "custom-u", contextWindow: null },
  ]);
  assert.equal((calls2.find((c) => c.url.endsWith("/catalog"))?.init?.headers as Record<string, string>).authorization, "Bearer sk-u");
  const down = createProvider({ baseUrl: "https://api.uncensoredllm.ai/v1", exclude: "" }, {}, fakeFetch((url) => (url.endsWith("/models") ? Response.json(ullm) : new Response("down", { status: 503 }))), { prefix: "custom-u" });
  assert.deepEqual((await down.listModels()).map((m) => m.catalog_v1), [undefined, undefined], "an unreachable catalog still lists the models");
  // An unknown server, or a plain http one, is never probed for a catalog.
  const calls3: Call[] = [];
  await createProvider({ baseUrl: "http://api.uncensoredllm.ai/v1", exclude: "" }, {}, fakeFetch(() => Response.json({ data: [] }), calls3), { prefix: "custom-x" }).listModels();
  assert.deepEqual(calls3.map((c) => c.url), ["http://api.uncensoredllm.ai/v1/models"]);
});

