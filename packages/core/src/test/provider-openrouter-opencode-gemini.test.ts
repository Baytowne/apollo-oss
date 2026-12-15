import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { streamGemini } from "../providers/openrouter/opencode-gemini.js";

const URL = "https://opencode.test/inference/google/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse";
const KEY = "secret-native-gemini-key";
const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({ model: "gemini-3-flash", messages: [{ role: "user", content: "hi" }], tools: [], ...extra });
const chunk = (parts: unknown[], finishReason?: string) => ({ candidates: [{ index: 0, content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }] });
const usage = { usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 4, thoughtsTokenCount: 3, cachedContentTokenCount: 8, totalTokenCount: 22 } };
function fake(events: unknown[], inspect?: (url: string, init: RequestInit) => void): typeof fetch {
  return (async (url, init) => {
    inspect?.(String(url), init!);
    const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
    return new Response(new ReadableStream({
      start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); },
    }), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}
async function collect(stream: AsyncIterable<ProviderEvent>, out: ProviderEvent[] = []) {
  for await (const event of stream) out.push(event);
  return out;
}
const signed = [
  chunk([{ text: "consider", thought: true, thoughtSignature: "thought-signature" }]),
  chunk([{ functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "call-signature" }], "STOP"), usage,
];
function emitted(events: ProviderEvent[]) {
  return events.filter((e): e is Extract<ProviderEvent, { type: "tool_call" }> => e.type === "tool_call");
}
async function requestBody(request: ProviderRequest, url = URL, key = KEY): Promise<any> {
  let body: any;
  await collect(streamGemini(request, url, key, fake([chunk([{ text: "ok" }], "STOP")], (_, init) => { body = JSON.parse(String(init.body)); })));
  return body;
}

async function unavailableReplay(request: ProviderRequest, url = URL, key = KEY, stream = streamGemini) {
  let fetches = 0;
  const out: ProviderEvent[] = [];
  await assert.rejects(collect(stream(request, url, key, (async () => {
    fetches++;
    return assert.fail("unavailable current replay must not fetch");
  }) as typeof fetch), out), (e: any) => {
    assert.equal(e.retryable, false);
    assert.match(e.message, /original native parts unavailable for the current tool round/);
    assert.equal(e.message.includes(key), false);
    return true;
  });
  assert.equal(fetches, 0);
  assert.deepEqual(out, []);
}

test("Gemini sends native contents, system, images, function schemas and exact caller URL", async () => {
  const image = { mimeType: "image/png", dataBase64: "aGk=" };
  let body: any;
  const events = await collect(streamGemini(req({
    maxTokens: 123, temperature: 0.7,
    tools: [{ name: "read", description: "Read", tier: "exec", inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false } }],
    messages: [
      { role: "system", content: "one" }, { role: "system", content: "two" },
      { role: "user", content: "question", images: [image] },
      { role: "assistant", content: "checking", images: [image], toolCalls: [{ id: "old", name: "read", arguments: '{"path":"a"}' }] },
      { role: "tool", toolCallId: "old", content: "result" }, { role: "user", content: "next", images: [image] },
    ],
  }), URL, KEY, fake([chunk([{ text: "hello" }], "STOP")], (url, init) => {
    assert.equal(url, URL);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${KEY}`);
    body = JSON.parse(String(init.body));
  })));
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "one" }, { text: "two" }] });
  assert.deepEqual(body.contents.map((c: any) => c.role), ["user", "model", "user"]);
  assert.deepEqual(body.contents[0].parts[0], { inlineData: { mimeType: "image/png", data: "aGk=" } });
  assert.deepEqual(body.contents[1].parts[2], { functionCall: { id: "old", name: "read", args: { path: "a" } } });
  assert.deepEqual(body.contents[2].parts[0], { functionResponse: { id: "old", name: "read", response: { output: "result" } } });
  assert.deepEqual(body.tools, [{ functionDeclarations: [{ name: "read", description: "Read", parametersJsonSchema: {
    type: "object", properties: { path: { type: "string" } }, additionalProperties: false,
  } }] }]);
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 123, temperature: 0.7 });
  assert.equal(body.model, undefined);
  assert.equal(body.stream, undefined);
  assert.deepEqual(events, [{ type: "text", text: "hello" }, { type: "done", finishReason: "stop", usage: null }]);
});

test("Gemini streams text and reasoning, counts thoughts and merges final usage metadata", async () => {
  assert.deepEqual(await collect(streamGemini(req(), URL, KEY, fake([
    chunk([{ thought: true, text: "think" }]), { usageMetadata: { promptTokenCount: 15, cachedContentTokenCount: 8 } },
    chunk([{ text: "hé" }]), chunk([{ text: "llo" }], "STOP"),
    { usageMetadata: { candidatesTokenCount: 4, thoughtsTokenCount: 3 } },
  ]))), [
    { type: "reasoning", text: "think" }, { type: "text", text: "hé" }, { type: "text", text: "llo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 15, outputTokens: 7, cacheReadTokens: 8 } },
  ]);
  assert.deepEqual((await collect(streamGemini(req(), URL, KEY, fake([
    chunk([], "STOP"), { usageMetadata: { totalTokenCount: 12, candidatesTokenCount: 2, thoughtsTokenCount: 3 } },
  ])))).at(-1), { type: "done", finishReason: "stop", usage: { inputTokens: 7, outputTokens: 5, cacheReadTokens: 0 } });
});

test("Gemini preserves original signed native parts and function responses on a tool round", async () => {
  const cacheKey = randomUUID();
  const first = await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(signed)));
  const calls = emitted(first);
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(first).includes("signature"), false);
  const body = await requestBody(req({ cacheKey, messages: [
    { role: "user", content: "read" }, { role: "assistant", content: "", toolCalls: calls },
    { role: "tool", toolCallId: calls[0].id, content: "file a" },
  ] }));
  assert.deepEqual(body.contents[1], { role: "model", parts: [
    { text: "consider", thought: true, thoughtSignature: "thought-signature" },
    { functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "call-signature" },
  ] });
  assert.deepEqual(body.contents[2].parts[0], { functionResponse: { name: "read", response: { output: "file a" } } });
});

test("Gemini isolates current replay by thread, model, endpoint and account and requires a cache key", async () => {
  const cacheKey = randomUUID();
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(signed))));
  const history: ProviderRequest["messages"] = [{ role: "assistant", content: "", toolCalls: calls }, { role: "tool", toolCallId: calls[0].id, content: "a" }];
  for (const [request, url, key] of [
    [req({ messages: history, cacheKey: "another" }), URL, KEY],
    [req({ messages: history, cacheKey, model: "other" }), URL, KEY],
    [req({ messages: history, cacheKey }), URL + "&other=true", KEY],
    [req({ messages: history, cacheKey }), URL, "another-account"],
    [req({ messages: history }), URL, KEY],
  ] as const) await unavailableReplay(request, url, key);
  // Failed lookups in other scopes must not disturb the original account's cache.
  const body = await requestBody(req({ cacheKey, messages: history }));
  assert.deepEqual(body.contents[0].parts, [
    { text: "consider", thought: true, thoughtSignature: "thought-signature" },
    { functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "call-signature" },
  ]);
  assert.equal(JSON.stringify(body).includes(KEY), false);
  await unavailableReplay(req({ cacheKey, messages: [{ role: "assistant", content: "", toolCalls: [{ ...calls[0], arguments: '{"path":"changed"}' }] }] }));
});

test("Gemini permits historical cache misses only across a real user boundary", async () => {
  const cacheKey = randomUUID();
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(signed))));
  const history: ProviderRequest["messages"] = [
    { role: "user", content: "old question" },
    { role: "assistant", content: "", toolCalls: calls },
    { role: "tool", toolCallId: calls[0].id, content: "old result" },
    { role: "user", content: "new question" },
  ];
  const retained = await requestBody(req({ cacheKey, messages: history }));
  assert.equal(retained.contents[1].parts[1].thoughtSignature, "call-signature");
  for (const key of [KEY, "another-account"]) {
    const body = await requestBody(req({ messages: history }), URL, key);
    assert.equal(JSON.stringify(body).includes("thoughtSignature"), false);
    assert.equal(body.contents[1].parts[0].functionCall.name, "read");
    assert.equal(body.contents[2].parts[0].functionResponse.response.output, "old result");
    assert.equal(body.contents[2].parts[1].text, "new question");
  }
  // A tool result is encoded as native user content, but is not a new user turn.
  await unavailableReplay(req({ messages: history.slice(0, -1) }));
  const current = [{ id: "missing-current", name: "read", arguments: "{}" }];
  await unavailableReplay(req({ cacheKey, messages: [...history,
    { role: "assistant", content: "", toolCalls: current },
    { role: "tool", toolCallId: current[0].id, content: "current result" },
  ] }));
});

test("Gemini retains historical context while replaying every step of the active tool turn", async () => {
  const cacheKey = randomUUID();
  const history: ProviderRequest["messages"] = [
    { role: "user", content: "old question" },
    { role: "assistant", content: "old answer", toolCalls: [{ id: "uncached-old", name: "read", arguments: "{}" }] },
    { role: "tool", toolCallId: "uncached-old", content: "old result" },
    { role: "user", content: "new question" },
  ];
  const first = emitted(await collect(streamGemini(req({ cacheKey, messages: history }), URL, KEY, fake(signed))));
  const step: ProviderRequest["messages"] = [
    ...history, { role: "assistant", content: "", toolCalls: first },
    { role: "tool", toolCallId: first[0].id, content: "first result" },
  ];
  const secondParts = [{ functionCall: { name: "read", args: { path: "b" } }, thoughtSignature: "second-step-sig" }];
  const second = emitted(await collect(streamGemini(req({ cacheKey, messages: step }), URL, KEY, fake([chunk(secondParts, "STOP")]))));
  const complete: ProviderRequest["messages"] = [
    ...step, { role: "assistant", content: "", toolCalls: second },
    { role: "tool", toolCallId: second[0].id, content: "second result" },
  ];
  const body = await requestBody(req({ cacheKey, messages: complete }));
  assert.deepEqual(body.contents.map((c: any) => c.role), ["user", "model", "user", "model", "user", "model", "user"]);
  assert.equal(body.contents[1].parts[0].text, "old answer");
  assert.equal(body.contents[2].parts[0].functionResponse.response.output, "old result");
  assert.equal(body.contents[2].parts[1].text, "new question");
  assert.equal(body.contents[3].parts[1].thoughtSignature, "call-signature");
  assert.deepEqual(body.contents[5].parts, secondParts);
  const missingFirst = structuredClone(complete);
  missingFirst[4].toolCalls![0].id = "uncached-active-step";
  missingFirst[5].toolCallId = "uncached-active-step";
  await unavailableReplay(req({ cacheKey, messages: missingFirst }));
});

test("Gemini rejects a current signed tool round after a process-local cache restart", async () => {
  const cacheKey = randomUUID();
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(signed))));
  const restarted = await import(`../providers/openrouter/opencode-gemini.js?restart=${randomUUID()}`);
  await unavailableReplay(req({ cacheKey, messages: [
    { role: "user", content: "read" }, { role: "assistant", content: "", toolCalls: calls },
    { role: "tool", toolCallId: calls[0].id, content: "result" },
  ] }), URL, KEY, restarted.streamGemini);
});

test("Gemini assembles updates by native function id and parallel calls retain separate identities", async () => {
  const events = await collect(streamGemini(req(), URL, KEY, fake([
    chunk([{ functionCall: { id: "a", name: "read", args: { path: "" } } }, { functionCall: { id: "b", name: "read", args: { path: "b" } } }]),
    chunk([{ functionCall: { id: "a", name: "read", args: { path: "a", line: 2 } } }], "STOP"),
  ])));
  assert.deepEqual(emitted(events), [
    { type: "tool_call", id: "a", name: "read", arguments: '{"path":"a","line":2}' },
    { type: "tool_call", id: "b", name: "read", arguments: '{"path":"b"}' },
  ]);
  const anonymous = emitted(await collect(streamGemini(req(), URL, KEY, fake([chunk([
    { functionCall: { name: "read", args: { path: "a" } } }, { functionCall: { name: "read", args: { path: "b" } } },
  ], "STOP")]))));
  assert.equal(anonymous.length, 2);
  assert.notEqual(anonymous[0].id, anonymous[1].id);
});

test("Gemini withholds all calls on truncated, blocked or errored streams", async () => {
  for (const events of [
    [chunk([{ functionCall: { name: "read", args: {} } }])],
    [chunk([{ functionCall: { name: "read", args: {} } }], "SAFETY")],
    [chunk([{ functionCall: { name: "read", args: {} } }], "STOP"), { error: { code: 503, message: KEY } }],
    [{ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: KEY } }],
    [chunk([{ functionCall: { name: "read", args: {} } }, { functionCall: { name: "read", args: "bad" } }], "STOP")],
  ]) {
    const out: ProviderEvent[] = [];
    await assert.rejects(collect(streamGemini(req(), URL, KEY, fake(events)), out));
    assert.deepEqual(out, []);
  }
});

test("Gemini MAX_TOKENS is length and does not commit tool calls or signatures", async () => {
  const cacheKey = randomUUID();
  const events = await collect(streamGemini(req({ cacheKey }), URL, KEY, fake([
    chunk([{ functionCall: { id: "incomplete", name: "read", args: {} }, thoughtSignature: "never-save" }], "MAX_TOKENS"), usage,
  ])));
  assert.deepEqual(events, [{ type: "done", finishReason: "length", usage: { inputTokens: 15, outputTokens: 7, cacheReadTokens: 8 } }]);
  await unavailableReplay(req({ cacheKey, messages: [{ role: "assistant", content: "", toolCalls: [{ id: "incomplete", name: "read", arguments: "{}" }] }] }));
});

test("Gemini sanitizes upstream and HTTP errors, preserving retryability", async () => {
  await assert.rejects(collect(streamGemini(req(), URL, KEY, fake([{ error: { code: 429, message: KEY + "A".repeat(500) } }]))), (e: any) => {
    assert.equal(e.retryable, true); assert.equal(e.message.includes(KEY), false); assert.equal(e.message.includes("AAA"), false); return true;
  });
  await assert.rejects(collect(streamGemini(req(), URL, KEY, (async () => Response.json({ error: { message: KEY } }, { status: 403 })) as typeof fetch)), (e: any) => !e.retryable && !e.message.includes(KEY));
});

test("Gemini cancels before fetching, between chunks and between tool commit and done", async () => {
  const before = new AbortController(); before.abort(KEY);
  await assert.rejects(collect(streamGemini(req({ signal: before.signal }), URL, KEY, (async () => assert.fail("must not fetch")) as typeof fetch)), (e: any) => e.retryable === false && e.message.includes("aborted") && !e.message.includes(KEY));
  for (const events of [[chunk([{ text: "hi" }]), chunk([], "STOP")], [chunk([{ functionCall: { name: "read", args: {} } }], "STOP")]]) {
    const controller = new AbortController();
    const iterator = streamGemini(req({ signal: controller.signal }), URL, KEY, fake(events));
    assert.equal((await iterator.next()).done, false);
    controller.abort();
    await assert.rejects(iterator.next());
  }
});

test("Gemini leaves default and unadvertised effort settings out of native config", async () => {
  for (const reasoningEffort of [undefined, "high"] as const) {
    const body = await requestBody(req({ reasoningEffort }));
    assert.equal(body.generationConfig, undefined);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.thinkingConfig, undefined);
  }
});

test("Gemini replays every incoming Part boundary without merging or overwriting signatures", async () => {
  const cacheKey = randomUUID();
  const original = [
    { thoughtSignature: "leading-sig" }, {}, { text: "", thought: true },
    { text: "unsigned prefix" }, { text: "signed text", thoughtSignature: "sig-text" },
    { functionCall: { id: "native-id", name: "read", args: {} }, thoughtSignature: "sig-call" },
    { thoughtSignature: "sig-tail" }, { text: "" },
  ];
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(
    original.map((part, i) => chunk([part], i === original.length - 1 ? "STOP" : undefined)),
  ))));
  const history: ProviderRequest["messages"] = [
    { role: "assistant", content: "unsigned prefixsigned text", toolCalls: calls }, { role: "assistant", content: "another" },
    { role: "tool", toolCallId: calls[0].id, content: "a" },
  ];
  const body = await requestBody(req({ cacheKey, messages: history }));
  assert.deepEqual(body.contents[0].parts, [...original, { text: "another" }]);
  assert.equal(body.contents[1].parts[0].functionResponse.id, "native-id");
  const again = await requestBody(req({ cacheKey, messages: [history[0]] }));
  assert.deepEqual(again.contents[0].parts, original, "building a request must not mutate cached signed parts");
});

test("Gemini keeps repeated function Parts exact while assembling native call argument updates", async () => {
  const cacheKey = randomUUID();
  const original = [
    { functionCall: { id: "repeat", name: "read" }, thoughtSignature: "first-signature" },
    { functionCall: { id: "repeat", name: "read", args: { path: "a" } }, thoughtSignature: "second-signature" },
    { functionCall: { id: "repeat", name: "read", args: { line: 2 } } },
    { thoughtSignature: "tail-signature" },
  ];
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(original.map((p, i) => chunk([p], i === original.length - 1 ? "STOP" : undefined))))));
  assert.deepEqual(calls, [{ type: "tool_call", id: "repeat", name: "read", arguments: '{"path":"a","line":2}' }]);
  const body = await requestBody(req({ cacheKey, messages: [
    { role: "assistant", content: "", toolCalls: calls }, { role: "tool", toolCallId: calls[0].id, content: "result" },
  ] }));
  assert.deepEqual(body.contents[0].parts, original);
});

test("Gemini fails before fetching an active round evicted from its bounded replay cache", async () => {
  const cacheKey = randomUUID();
  const first = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake(signed))));
  for (let i = 0; i < 129; i++) await collect(streamGemini(req({ cacheKey: randomUUID() }), URL, KEY, fake(signed)));
  const history: ProviderRequest["messages"] = [
    { role: "assistant", content: "", toolCalls: first }, { role: "tool", toolCallId: first[0].id, content: "result" },
  ];
  await unavailableReplay(req({ cacheKey, messages: history }));
  const body = await requestBody(req({ cacheKey, messages: [...history, { role: "user", content: "next question" }] }));
  assert.equal(JSON.stringify(body).includes("thoughtSignature"), false);
});

test("Gemini rejects orphan results and malformed replay arguments before fetching", async () => {
  for (const messages of [
    [{ role: "tool", toolCallId: "missing", content: "result" }],
    [{ role: "assistant", content: "", toolCalls: [{ id: "x", name: "read", arguments: "{bad" }] }],
  ] as ProviderRequest["messages"][]) {
    await assert.rejects(collect(streamGemini(req({ messages }), URL, KEY, (async () => assert.fail("must not fetch")) as typeof fetch)));
  }
});

test("Gemini ignores unspecified interim reasons and rejects streams without a real finish", async () => {
  assert.deepEqual(await collect(streamGemini(req(), URL, KEY, fake([
    chunk([{ text: "hello" }], "FINISH_REASON_UNSPECIFIED"), chunk([], "STOP"),
  ]))), [{ type: "text", text: "hello" }, { type: "done", finishReason: "stop", usage: null }]);
  await assert.rejects(collect(streamGemini(req(), URL, KEY, fake([chunk([], "FINISH_REASON_UNSPECIFIED")]))), (e: any) => e.retryable === true);
});

test("Gemini only replays signed native text when the assistant history still matches", async () => {
  const cacheKey = randomUUID();
  const calls = emitted(await collect(streamGemini(req({ cacheKey }), URL, KEY, fake([
    chunk([{ text: "original", thoughtSignature: "text-sig" }, { functionCall: { name: "read", args: {} }, thoughtSignature: "fn-sig" }], "STOP"),
  ]))));
  const edited: ProviderRequest["messages"] = [{ role: "assistant", content: "edited", toolCalls: calls }];
  await unavailableReplay(req({ cacheKey, messages: edited }));
  const body = await requestBody(req({ cacheKey, messages: [...edited, { role: "user", content: "new turn" }] }));
  assert.equal(JSON.stringify(body).includes("thoughtSignature"), false);
  assert.equal(body.contents[0].parts[0].text, "edited");
});

test("Gemini returning from a text stream cancels its response reader", async () => {
  let cancelled = false;
  const fetchImpl = (async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk([{ text: "hi" }]))}\n\n`)); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
  const iterator = streamGemini(req(), URL, KEY, fetchImpl);
  assert.deepEqual((await iterator.next()).value, { type: "text", text: "hi" });
  await iterator.return(undefined);
  assert.equal(cancelled, true);
});
