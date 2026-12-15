import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { streamMessages } from "../providers/openrouter/opencode-messages.js";

const URL = "https://opencode.test/inference/anthropic/v1/messages";
const KEY = "secret-native-messages-key";
const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }], tools: [], ...extra });
const start = { type: "message_start", message: { id: "msg_123", type: "message", role: "assistant", content: [], usage: { input_tokens: 12, cache_creation_input_tokens: 5, cache_read_input_tokens: 3, output_tokens: 0 } } };
const end = (reason = "end_turn") => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 7 } }, { type: "message_stop" }];
const block = (index: number, content_block: unknown) => ({ type: "content_block_start", index, content_block });
const stop = (index: number) => ({ type: "content_block_stop", index });
function fake(events: unknown[], inspect?: (url: string, init: RequestInit) => void): typeof fetch {
  return (async (url, init) => {
    inspect?.(String(url), init!);
    const bytes = new TextEncoder().encode(events.map((v) => `event: ${(v as { type?: string }).type ?? "event"}\r\ndata: ${JSON.stringify(v)}\r\n\r\n`).join(""));
    return new Response(new ReadableStream({
      start(c) { for (let i = 0; i < bytes.length; i += 11) c.enqueue(bytes.slice(i, i + 11)); c.close(); },
    }), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}
async function collect(stream: AsyncIterable<ProviderEvent>, out: ProviderEvent[] = []) {
  for await (const event of stream) out.push(event);
  return out;
}
const callRound = (reason = "tool_use") => [
  start, block(0, { type: "tool_use", id: "toolu_a", name: "read", input: {} }),
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a"}' } }, stop(0), ...end(reason),
];

test("Messages uses the exact route, raw model and native request/replay schema", async () => {
  const image = { mimeType: "image/png", dataBase64: "aGk=" };
  let body: any;
  const result = await collect(streamMessages(req({
    maxTokens: 100, temperature: 0.4, cacheKey: "thread",
    tools: [{ name: "read", description: "Read", tier: "exec", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    messages: [
      { role: "system", content: "system one" }, { role: "system", content: "system two" },
      { role: "user", content: "question", images: [image] },
      { role: "assistant", content: "checking", images: [image], toolCalls: [{ id: "old", name: "read", arguments: '{"path":"a"}' }] },
      { role: "user", content: "extra" }, { role: "tool", toolCallId: "old", content: "result", images: [image] },
      { role: "tool", toolCallId: "second", content: "" },
    ],
  }), URL, KEY, fake([start, ...end()], (url, init) => {
    assert.equal(url, URL);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("x-api-key"), null);
    body = JSON.parse(String(init.body));
  })));
  assert.equal(body.model, "claude-sonnet-4-6");
  assert.equal(body.max_tokens, 100);
  assert.equal(body.temperature, 0.4);
  assert.equal(body.system, "system one\n\nsystem two");
  assert.equal(body.messages[0].content[0].type, "image");
  assert.equal(body.messages[1].content[0].type, "image");
  assert.deepEqual(body.messages[1].content[2], { type: "tool_use", id: "old", name: "read", input: { path: "a" } });
  assert.deepEqual(body.messages[2], { role: "user", content: [
    { type: "tool_result", tool_use_id: "old", content: [{ type: "text", text: "result" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } }] },
    { type: "tool_result", tool_use_id: "second" }, { type: "text", text: "extra" },
  ] });
  assert.deepEqual(body.tools[0], { name: "read", description: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } });
  assert.equal(body.thinking, undefined);
  assert.equal(body.output_config, undefined);
  assert.equal(body.cacheKey, undefined);
  assert.equal(result.at(-1)?.type, "done");
});

test("Messages preserves text, thinking and cumulative cache usage", async () => {
  const events = [start,
    block(0, { type: "thinking", thinking: "" }),
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "consider" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "private" } }, stop(0),
    { type: "ping" }, block(1, { type: "text", text: "H" }),
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "éllo" } }, stop(1),
    { type: "message_delta", delta: {}, usage: { input_tokens: null, output_tokens: 2 } }, ...end(),
  ];
  assert.deepEqual(await collect(streamMessages(req(), URL, KEY, fake(events))), [
    { type: "reasoning", text: "consider" }, { type: "text", text: "H" }, { type: "text", text: "éllo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 3 } },
  ]);
});

test("Messages assembles interleaved argument fragments and commits calls after stream success", async () => {
  const events = [start,
    block(0, { type: "tool_use", id: "toolu_a", name: "read", input: {} }),
    block(1, { type: "tool_use", id: "toolu_b", name: "read", input: {} }),
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"b' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
    stop(0), { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"}' } }, stop(1), ...end("tool_use"),
  ];
  const actual = await collect(streamMessages(req(), URL, KEY, fake(events)));
  assert.deepEqual(actual.slice(0, 2), [
    { type: "tool_call", id: "toolu_a", name: "read", arguments: '{"path":"a"}' },
    { type: "tool_call", id: "toolu_b", name: "read", arguments: '{"path":"b"}' },
  ]);
  assert.equal((actual.at(-1) as any).finishReason, "tool_calls");
});

test("Messages never emits tools before terminal success, even after a closed block", async () => {
  for (const events of [
    callRound().slice(0, -1),
    [...callRound(), { type: "error", error: { type: "overloaded_error", message: KEY } }],
    callRound("refusal"),
    [start, block(0, { type: "tool_use", id: "x", name: "read", input: {} }), ...end("tool_use")],
    [start, ...end("pause_turn")],
  ]) {
    const actual: ProviderEvent[] = [];
    await assert.rejects(collect(streamMessages(req(), URL, KEY, fake(events)), actual));
    assert.deepEqual(actual, []);
  }
});

test("Messages length termination suppresses partial or completed calls", async () => {
  for (const reason of ["max_tokens", "model_context_window_exceeded"]) {
    assert.deepEqual(await collect(streamMessages(req(), URL, KEY, fake(callRound(reason)))), [
      { type: "done", finishReason: "length", usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 3 } },
    ]);
  }
});

test("Messages validates all calls before emitting any of them", async () => {
  const actual: ProviderEvent[] = [];
  await assert.rejects(collect(streamMessages(req(), URL, KEY, fake([
    ...callRound().slice(0, -2),
    block(1, { type: "tool_use", id: "bad", name: "read", input: {} }),
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"broken"' } }, stop(1), ...end("tool_use"),
  ])), actual), /invalid tool arguments/);
  assert.deepEqual(actual, []);
});

test("Messages round trips emitted calls and multiple results through a second request", async () => {
  const first = await collect(streamMessages(req(), URL, KEY, fake(callRound())));
  const call = first.find((e) => e.type === "tool_call")!;
  assert.equal(call.type, "tool_call");
  if (call.type !== "tool_call") return;
  let mapped: any;
  await collect(streamMessages(req({ messages: [
    { role: "user", content: "read a" }, { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, content: "file a" },
  ] }), URL, KEY, fake([start, ...end()], (_, init) => { mapped = JSON.parse(String(init.body)); })));
  assert.deepEqual(mapped.messages[1].content, [{ type: "tool_use", id: call.id, name: "read", input: { path: "a" } }]);
  assert.equal(mapped.messages[2].content[0].tool_use_id, call.id);
});

test("Messages errors are sanitized and retryable stream errors remain errors", async () => {
  const actual: ProviderEvent[] = [];
  await assert.rejects(collect(streamMessages(req(), URL, KEY, fake([
    start, { type: "error", error: { type: "overloaded_error", message: KEY + "A".repeat(400) } },
  ])), actual), (e: any) => {
    assert.equal(e.retryable, true); assert.equal(e.message.includes(KEY), false); assert.equal(e.message.includes("AAA"), false); return true;
  });
  assert.deepEqual(actual, []);
  await assert.rejects(collect(streamMessages(req(), URL, KEY, (async () => Response.json({ error: { message: KEY } }, { status: 401 })) as typeof fetch)), (e: any) => !e.message.includes(KEY) && !e.retryable);
});

test("Messages cancels before fetch and between deltas without successful done", async () => {
  const before = new AbortController(); before.abort(KEY);
  await assert.rejects(collect(streamMessages(req({ signal: before.signal }), URL, KEY, (async () => assert.fail("must not fetch")) as typeof fetch)), (e: any) => e.retryable === false && e.message.includes("aborted") && !e.message.includes(KEY));
  const controller = new AbortController();
  const iterator = streamMessages(req({ signal: controller.signal }), URL, KEY, fake([
    start, block(0, { type: "text", text: "hello" }), stop(0), ...end(),
  ]));
  assert.deepEqual((await iterator.next()).value, { type: "text", text: "hello" });
  controller.abort();
  await assert.rejects(iterator.next());
});

test("Messages defaults do not add effort controls, including inherited unsupported effort", async () => {
  for (const reasoningEffort of [undefined, "high"] as const) {
    await collect(streamMessages(req({ reasoningEffort }), URL, KEY, fake([start, ...end()], (_, init) => {
      const body = JSON.parse(String(init.body));
      assert.equal(body.max_tokens, 8192);
      for (const field of ["thinking", "reasoning", "reasoning_effort", "output_config"]) assert.equal(body[field], undefined);
    })));
  }
});

test("Messages rejects malformed replay JSON before contacting the endpoint", async () => {
  await assert.rejects(collect(streamMessages(req({ messages: [{ role: "assistant", content: "", toolCalls: [{ id: "x", name: "read", arguments: "{bad" }] }] }), URL, KEY,
    (async () => assert.fail("must not fetch")) as typeof fetch)), /invalid tool arguments/);
});

test("Messages rejects conflicting reasons and deltas on the wrong block type", async () => {
  for (const events of [
    [start, block(0, { type: "tool_use", id: "a", name: "read", input: {} }), { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "bad" } }, stop(0), ...end("tool_use")],
    [start, { type: "message_delta", delta: { stop_reason: "refusal" } }, ...end()],
    [start, block(0, { type: "tool_use", id: "", name: "read", input: {} }), stop(0), ...end("tool_use")],
    [start, block(0, { type: "tool_use", id: "a", name: "read", input: {} }), stop(0), ...end()],
    [start, block(0, { type: "tool_use", id: "a", name: "read", input: {} }), stop(0), block(1, { type: "tool_use", id: "a", name: "read", input: {} }), stop(1), ...end("tool_use")],
    [start, block(0, { type: "tool_use", id: "a", name: "read", input: [] }), stop(0), ...end("tool_use")],
  ]) {
    const out: ProviderEvent[] = [];
    await assert.rejects(collect(streamMessages(req(), URL, KEY, fake(events)), out));
    assert.deepEqual(out, []);
  }
});

test("Messages returning from a text stream cancels its response reader", async () => {
  let cancelled = false;
  const fetchImpl = (async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode([start, block(0, { type: "text", text: "hi" })].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""))); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
  const iterator = streamMessages(req(), URL, KEY, fetchImpl);
  assert.deepEqual((await iterator.next()).value, { type: "text", text: "hi" });
  await iterator.return(undefined);
  assert.equal(cancelled, true);
});
