import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderEvent } from "@apollo/plugin-sdk";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { API_ORIGIN, CATALOG_RETRY_MS, KEY_ENV, MAX_IMAGES, MAX_IMAGE_BASE64_CHARS, createProvider } from "../providers/anthropic/provider.js";
import { CATALOG, REFUSAL, TOOL_ROUND, TOOL_ROUND_EVENTS, answer, collect, req, sse } from "./anthropic-fixtures.js";

const KEY = { [KEY_ENV]: "sk-ant-api03-test-key" };
const MODELS_URL = `${API_ORIGIN}/v1/models?limit=1000`;
const MESSAGES_URL = `${API_ORIGIN}/v1/messages`;
const ABORTED: ProviderEvent = { type: "error", message: "aborted", retryable: false };

interface Call {
  url: string;
  init: RequestInit | undefined;
}
type Handler = (init?: RequestInit) => Response | Promise<Response>;

function bodyOf(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

/** Serves the catalog fixture (or `catalog`) and answers Messages calls with `messages`. */
function fakeApi(messages: Handler, calls: Call[] = [], catalog: Handler = () => Response.json(CATALOG)): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return url === MODELS_URL ? catalog(init) : messages(init);
  }) as typeof fetch;
}

const streamOf = (events: unknown[]) => () => new Response(bodyOf([sse(events)]));
const sent = (calls: Call[]) => calls.filter((c) => c.url === MESSAGES_URL).map((c) => JSON.parse(String(c.init?.body)));

test("every catalog and Messages request names Apollo in its User-Agent", async () => {
  const calls: Call[] = [];
  const provider = createProvider(KEY, fakeApi(streamOf([]), calls));
  await provider.listModels();
  await collect(provider.stream(req()));
  assert.ok(calls.some((c) => c.url === MODELS_URL) && calls.some((c) => c.url === MESSAGES_URL));
  for (const c of calls) {
    const h = new Headers(c.init?.headers);
    assert.equal(h.get("user-agent"), APOLLO_USER_AGENT, c.url);
    assert.equal(h.get("x-api-key"), KEY[KEY_ENV], "the key header is kept");
  }
});

test("without a key there is no catalog and inference is blocked before any request", async () => {
  const noKey: Record<string, string>[] = [{}, { [KEY_ENV]: "  " }];
  for (const secrets of noKey) {
    const calls: Call[] = [];
    const p = createProvider(secrets, fakeApi(streamOf(answer("x")), calls));
    assert.deepEqual(await p.listModels(), []);
    const events = await collect(p.stream(req()));
    assert.equal(events.length, 1);
    assert.ok(events[0].type === "error" && !events[0].retryable && events[0].message.includes(KEY_ENV), JSON.stringify(events));
    assert.equal(calls.length, 0);
  }
});

test("a Claude subscription OAuth token is refused without any request", async () => {
  const calls: Call[] = [];
  const p = createProvider({ [KEY_ENV]: "sk-ant-oat01-subscription" }, fakeApi(streamOf(answer("x")), calls));
  await assert.rejects(p.listModels(), /OAuth token/);
  const events = await collect(p.stream(req()));
  assert.ok(events.length === 1 && events[0].type === "error" && /OAuth token/.test(events[0].message) && !events[0].retryable);
  assert.equal(calls.length, 0);
});

test("listModels maps the live catalog: prefixed ids, input windows and API-proven thinking levels", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf([]), calls));
  assert.deepEqual(await p.listModels(), [
    { id: "anthropic/claude-opus-5-5", provider: "anthropic", inputModalities: ["text", "image"], contextWindow: 1_000_000, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "anthropic/claude-haiku-5-5", provider: "anthropic", inputModalities: ["text", "image"], contextWindow: 1_000_000, thinkingLevels: ["none", "low", "medium", "high", "xhigh", "max"] },
    { id: "anthropic/claude-opus-4-5-20251101", provider: "anthropic", inputModalities: ["text", "image"], contextWindow: 200_000, thinkingLevels: ["low", "medium", "high"] },
    { id: "anthropic/claude-haiku-4-5-20251001", provider: "anthropic", inputModalities: ["text", "image"], contextWindow: 200_000 },
    { id: "anthropic/claude-unreported", provider: "anthropic", contextWindow: null },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, MODELS_URL);
  assert.equal(calls[0].init?.redirect, "error", "a redirect never carries the key elsewhere");
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get("x-api-key"), KEY[KEY_ENV]);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("authorization"), null);
});

test("listModels surfaces API failures instead of inventing models", async () => {
  const denied = createProvider(KEY, fakeApi(streamOf([]), [], () => Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 })));
  await assert.rejects(denied.listModels(), /^Error: Claude API HTTP 401: authentication_error: invalid x-api-key$/);
  const malformed = createProvider(KEY, fakeApi(streamOf([]), [], () => Response.json({ models: [] })));
  await assert.rejects(malformed.listModels(), /missing data array/);
});

test("streams thinking, text and tool calls with whole-prompt usage across arbitrary chunk boundaries", async () => {
  const calls: Call[] = [];
  const text = sse(TOOL_ROUND);
  const parts = [text.slice(0, 7), text.slice(7, 333), text.slice(333, 334), text.slice(334)];
  const p = createProvider(KEY, fakeApi(() => new Response(bodyOf(parts)), calls));
  assert.deepEqual(await collect(p.stream(req())), TOOL_ROUND_EVENTS);
  // The first request after start reads the catalog once for the model's limits.
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL, MESSAGES_URL]);
  const call = calls[1];
  assert.equal(call.init?.method, "POST");
  assert.equal(call.init?.redirect, "error", "a redirect never carries the key elsewhere");
  const headers = new Headers(call.init?.headers);
  assert.equal(headers.get("x-api-key"), KEY[KEY_ENV]);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("content-type"), "application/json");
  assert.deepEqual(sent(calls)[0], { model: "claude-opus-5-5", max_tokens: 128_000, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], stream: true });
});

test("maps the conversation into Anthropic turns, tools and one automatic cache breakpoint", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls));
  await collect(
    p.stream(
      req({
        cacheKey: "thread-1",
        messages: [
          { role: "system", content: "sys A" },
          { role: "system", content: "sys B" },
          { role: "user", content: "<conversation_summary>\nearlier\n</conversation_summary>" },
          { role: "user", content: "look", images: [{ mimeType: "IMAGE/PNG", dataBase64: "iVBORw0KGgo=" }] },
          {
            role: "assistant",
            content: "\n\n",
            toolCalls: [
              { id: "toolu_01", name: "read_file", arguments: '{"path":"a.ts"}' },
              { id: "toolu_02", name: "glob", arguments: "not json" },
            ],
          },
          { role: "tool", toolCallId: "toolu_01", content: "file text" },
          { role: "tool", toolCallId: "toolu_02", content: " \n" },
          { role: "user", content: "also check b.ts" },
          { role: "assistant", content: "" },
          { role: "user", content: "next" },
        ],
        tools: [{ name: "read_file", description: "Read", tier: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      }),
    ),
  );
  const body = sent(calls)[0];
  assert.equal(body.system, "sys A\n\nsys B");
  assert.deepEqual(body.messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "<conversation_summary>\nearlier\n</conversation_summary>" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
        { type: "text", text: "look" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_01", name: "read_file", input: { path: "a.ts" } },
        { type: "tool_use", id: "toolu_02", name: "glob", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_01", content: "file text" },
        { type: "tool_result", tool_use_id: "toolu_02" },
        { type: "text", text: "also check b.ts" },
        { type: "text", text: "next" },
      ],
    },
  ]);
  assert.deepEqual(body.tools, [{ name: "read_file", description: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } }]);
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
});

test("tool results open their user turn even when user content arrives before them", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls));
  const steer = '<imported_context source="omp" speaker="user">\nsteer\n</imported_context>';
  await collect(
    p.stream(
      req({
        messages: [
          { role: "user", content: "check both" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "toolu_01", name: "read_file", arguments: "{}" },
              { id: "toolu_02", name: "list_dir", arguments: "{}" },
            ],
          },
          { role: "user", content: steer },
          { role: "tool", toolCallId: "toolu_01", content: "a" },
          { role: "user", content: "also b", images: [{ mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }] },
          { role: "tool", toolCallId: "toolu_02", content: "b" },
        ],
      }),
    ),
  );
  assert.deepEqual(sent(calls)[0].messages.at(-1), {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_01", content: "a" },
      { type: "tool_result", tool_use_id: "toolu_02", content: "b" },
      { type: "text", text: steer },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
      { type: "text", text: "also b" },
    ],
  });
});

test("effort: a manual level sends output_config plus summarized adaptive thinking only where proven; none disables; automatic sends neither", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls));
  await p.listModels();
  const run = async (model: string, extra: Parameters<typeof req>[0] = {}) => {
    await collect(p.stream(req({ model: `anthropic/${model}`, ...extra })));
    const { thinking, output_config, max_tokens } = sent(calls).at(-1);
    return { thinking, output_config, max_tokens };
  };
  assert.deepEqual(await run("claude-opus-5-5", { reasoningEffort: "xhigh" }), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "xhigh" },
    max_tokens: 128_000,
  });
  assert.deepEqual(await run("claude-haiku-5-5", { reasoningEffort: "none" }), { thinking: { type: "disabled" }, output_config: undefined, max_tokens: 128_000 });
  assert.deepEqual(await run("claude-opus-4-5-20251101", { reasoningEffort: "medium" }), { thinking: undefined, output_config: { effort: "medium" }, max_tokens: 64_000 });
  assert.deepEqual(await run("claude-opus-5-5"), { thinking: undefined, output_config: undefined, max_tokens: 128_000 });
  // A listed model whose entry reports no output ceiling gets the safe one; an explicit request limit always wins.
  assert.equal((await run("claude-unreported")).max_tokens, 64_000);
  assert.equal((await run("claude-opus-5-5", { maxTokens: 1234 })).max_tokens, 1234);
  assert.equal(calls.filter((c) => c.url === MODELS_URL).length, 1, "listed models need no catalog refresh");
  assert.ok(!("cache_control" in sent(calls).at(-1)), "no cacheKey, no cache write premium");
});

test("a thinking level the model's catalog entry does not offer fails before sending", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls));
  assert.deepEqual(await collect(p.stream(req({ reasoningEffort: "none" }))), [
    { type: "error", message: '"anthropic/claude-opus-5-5" does not offer thinking level "none"; it offers low, medium, high, xhigh, max.', retryable: false },
  ]);
  assert.deepEqual(await collect(p.stream(req({ model: "anthropic/claude-haiku-4-5-20251001", reasoningEffort: "low" }))), [
    { type: "error", message: '"anthropic/claude-haiku-4-5-20251001" does not offer thinking level "low"; it offers only Automatic.', retryable: false },
  ]);
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL]);
});

test("a model outside the organization's catalog fails clearly, with at most one catalog read per minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls));
  const notListed: ProviderEvent[] = [
    { type: "error", message: '"anthropic/claude-next" is not in this organization\'s Claude API model list; choose a listed model.', retryable: false },
  ];
  assert.deepEqual(await collect(p.stream(req({ model: "anthropic/claude-next" }))), notListed);
  assert.deepEqual(await collect(p.stream(req({ model: "anthropic/claude-next" }))), notListed);
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL], "a fresh catalog answers the repeat");
  t.mock.timers.tick(CATALOG_RETRY_MS);
  assert.deepEqual(await collect(p.stream(req({ model: "anthropic/claude-next" }))), notListed);
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL, MODELS_URL], "a minute later the catalog is read again");
});

test("without its model's catalog entry nothing is sent: a failed read fails the request, and an abort ends the read", async () => {
  const calls: Call[] = [];
  let catalog: Handler = () => new Response("upstream down", { status: 503 });
  const p = createProvider(KEY, fakeApi(streamOf(answer("ok")), calls, (init) => catalog(init)));
  // A manual level never goes out degraded for want of the model's thinking support.
  assert.deepEqual(await collect(p.stream(req({ reasoningEffort: "high" }))), [
    { type: "error", message: "Claude API model list unavailable, so nothing was sent: Claude API HTTP 503: upstream down", retryable: true },
  ]);
  catalog = () => Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
  assert.deepEqual(await collect(p.stream(req({ reasoningEffort: "high" }))), [
    { type: "error", message: "Claude API model list unavailable, so nothing was sent: Claude API HTTP 401: authentication_error: invalid x-api-key", retryable: false },
  ]);
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL, MODELS_URL], "a failed read is not a fresh catalog");

  let asked!: () => void;
  const reached = new Promise<void>((resolve) => (asked = resolve));
  catalog = (init) =>
    new Promise<Response>((_, reject) => {
      asked();
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const ac = new AbortController();
  const pending = collect(p.stream(req({ signal: ac.signal })));
  await reached;
  ac.abort();
  assert.deepEqual(await pending, [ABORTED]);
  assert.equal(calls.filter((c) => c.url === MESSAGES_URL).length, 0);
});

test("a two-round tool loop with an effort level never sends manual thinking, so history without signed thinking stays valid", async () => {
  const calls: Call[] = [];
  let round = 0;
  const p = createProvider(KEY, fakeApi(() => new Response(bodyOf([sse(round++ === 0 ? TOOL_ROUND : answer("done"))])), calls));
  await p.listModels();
  for (const model of ["anthropic/claude-opus-5-5", "anthropic/claude-opus-4-5-20251101"]) {
    round = 0;
    const first = await collect(p.stream(req({ model, reasoningEffort: "high" })));
    const toolCalls = first.flatMap((e) => (e.type === "tool_call" ? [{ id: e.id, name: e.name, arguments: e.arguments }] : []));
    const second = await collect(
      p.stream(
        req({
          model,
          reasoningEffort: "high",
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "Reading it.", toolCalls },
            ...toolCalls.map((c) => ({ role: "tool" as const, toolCallId: c.id, content: "ok" })),
          ],
        }),
      ),
    );
    assert.deepEqual(second.at(-1), { type: "done", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 0 } });
  }
  const bodies = sent(calls);
  // Adaptive thinking accepts assistant turns without thinking blocks. Manual budget thinking ("enabled"), whose final
  // tool-use turn must start with a signed thinking block Apollo does not keep, is never sent.
  assert.deepEqual(bodies.map((b) => b.thinking?.type ?? null), ["adaptive", "adaptive", null, null]);
  assert.ok(bodies.every((b) => b.output_config?.effort === "high"));
  assert.deepEqual(bodies[1].messages.at(-2), {
    role: "assistant",
    content: [
      { type: "text", text: "Reading it." },
      { type: "tool_use", id: "toolu_01", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_use", id: "toolu_02", name: "list_dir", input: {} },
    ],
  });
  assert.deepEqual(bodies[1].messages.at(-1), {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_01", content: "ok" },
      { type: "tool_result", tool_use_id: "toolu_02", content: "ok" },
    ],
  });
});

test("HTTP errors are bounded, parsed, base64-free and retryable only when transient", async () => {
  const cases: [Response, ProviderEvent][] = [
    [
      Response.json({ type: "error", error: { type: "rate_limit_error", message: "Number of requests has exceeded your rate limit" } }, { status: 429 }),
      { type: "error", message: "Claude API HTTP 429: rate_limit_error: Number of requests has exceeded your rate limit", retryable: true },
    ],
    [
      Response.json({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, { status: 400 }),
      { type: "error", message: "Claude API HTTP 400: invalid_request_error: Your credit balance is too low to access the Anthropic API.", retryable: false },
    ],
    [new Response(null, { status: 529 }), { type: "error", message: "Claude API HTTP 529", retryable: true }],
    [new Response(`bad image data:image/png;base64,${"QUJD".repeat(100)}`, { status: 400 }), { type: "error", message: "Claude API HTTP 400: bad image [base64 omitted]", retryable: false }],
    [new Response("-".repeat(10_000), { status: 500 }), { type: "error", message: `Claude API HTTP 500: ${"-".repeat(2000)}`, retryable: true }],
  ];
  for (const [res, expected] of cases) {
    const p = createProvider(KEY, fakeApi(() => res));
    assert.deepEqual(await collect(p.stream(req())), [expected]);
  }
});

test("stream failures never pass for an answer, and the usage the API reported still follows them", async () => {
  const run = (body: string) => collect(createProvider(KEY, fakeApi(() => new Response(bodyOf([body])))).stream(req()));
  const head = answer("partial").slice(0, 3);
  const partial: ProviderEvent = { type: "done", finishReason: "error", usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0 } };
  assert.deepEqual(await run(sse([...head, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }])), [
    { type: "text", text: "partial" },
    { type: "error", message: "Claude API stream error: overloaded_error: Overloaded", retryable: true },
    partial,
  ]);
  assert.deepEqual(await run("event: message_start\ndata: {not json\n\n"), [{ type: "error", message: "Claude API sent a malformed stream event", retryable: false }]);
  assert.deepEqual(await run(sse(head)), [{ type: "text", text: "partial" }, { type: "error", message: "Claude API stream ended before message_stop", retryable: true }, partial]);
  assert.deepEqual(await run(sse(REFUSAL)), [
    { type: "error", message: "Claude declined this request (refusal, category cyber): This request was declined because it could enable cyber harm.", retryable: false },
    { type: "done", finishReason: "error", usage: { inputTokens: 412, outputTokens: 0, cacheReadTokens: 0 } },
  ]);
  assert.deepEqual(await run(sse(answer("I can", "refusal"))), [
    { type: "text", text: "I can" },
    { type: "error", message: "Claude declined this request (refusal).", retryable: false },
    { type: "done", finishReason: "error", usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 0 } },
  ]);
  assert.deepEqual((await run(sse(answer("cut", "max_tokens")))).at(-1), { type: "done", finishReason: "length", usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 0 } });
  assert.deepEqual((await run(sse(answer("done")))).at(-1), { type: "done", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 0 } });
});

test("unsupported, oversized or malformed images are rejected before the network without echoing data", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("x")), calls));
  const bad = [
    { mimeType: "image/svg+xml", dataBase64: "PHN2Zz48L3N2Zz4=" },
    { mimeType: "image/png", dataBase64: "A".repeat(MAX_IMAGE_BASE64_CHARS + 4) },
    { mimeType: "image/jpeg", dataBase64: "not base64!" },
  ];
  for (const img of bad) {
    const events = await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: [img] }] })));
    assert.equal(events.length, 1);
    const e = events[0];
    assert.ok(e.type === "error" && !e.retryable && e.message.startsWith("Claude API request rejected:"), JSON.stringify(e).slice(0, 200));
    assert.ok(!e.message.includes(img.dataBase64.slice(0, 16)));
  }
  assert.equal(calls.length, 0);
});

test("over 600 images or 32 MB a request is refused before sending, never trimmed; under the caps every image goes", async () => {
  const calls: Call[] = [];
  const p = createProvider(KEY, fakeApi(streamOf(answer("x")), calls));
  const tiny = { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" };
  assert.deepEqual(await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: Array(MAX_IMAGES + 1).fill(tiny) }] }))), [
    { type: "error", message: "Claude API request rejected: this chat carries 601 images; the Claude API accepts at most 600 per request, so continue in a new chat", retryable: false },
  ]);
  assert.equal(calls.length, 0);

  // Each image is within its own cap; four together are over the request's.
  const big = { mimeType: "image/jpeg", dataBase64: "A".repeat(MAX_IMAGE_BASE64_CHARS - 4) };
  const over = await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: [big, big, big, big] }] })));
  assert.equal(over.length, 1);
  assert.ok(over[0].type === "error" && !over[0].retryable, JSON.stringify(over[0]).slice(0, 200));
  assert.equal(over[0].message, "Claude API request rejected: this chat's request is 40.0 MB with 4 images, over the API's 32 MB request limit; continue in a new chat.");
  assert.deepEqual(calls.map((c) => c.url), [MODELS_URL], "only the catalog was read");

  await collect(p.stream(req({ messages: [{ role: "user", content: "x", images: [big, big, big] }] })));
  assert.equal(sent(calls)[0].messages[0].content.filter((b: { type: string }) => b.type === "image").length, 3);
});

test("abort mid-stream ends with an aborted error", async () => {
  const enc = new TextEncoder();
  const fetchImpl = fakeApi(
    (init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(sse(answer("a").slice(0, 3))));
            init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
          },
        }),
      ),
  );
  const ac = new AbortController();
  const events: ProviderEvent[] = [];
  for await (const e of createProvider(KEY, fetchImpl).stream(req({ signal: ac.signal }))) {
    events.push(e);
    if (e.type === "text") ac.abort();
  }
  assert.deepEqual(events, [{ type: "text", text: "a" }, ABORTED]);
});

test("a pre-aborted request yields aborted without any request", async () => {
  const ac = new AbortController();
  ac.abort();
  const calls: Call[] = [];
  assert.deepEqual(await collect(createProvider(KEY, fakeApi(streamOf(answer("x")), calls)).stream(req({ signal: ac.signal }))), [ABORTED]);
  assert.equal(calls.length, 0);
});

test("an oversized stream line is rejected", async () => {
  const p = createProvider(KEY, fakeApi(() => new Response(bodyOf(["data: " + "x".repeat(1024 * 1024 + 10)]))));
  assert.deepEqual(await collect(p.stream(req())), [{ type: "error", message: "Claude API stream line exceeds 1 MiB", retryable: false }]);
});
