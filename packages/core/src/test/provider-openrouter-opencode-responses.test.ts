import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { rootObjectSchema, streamResponses } from "../providers/openrouter/opencode-responses.js";

const URL = "https://opencode.ai/inference/openai/v1/responses";
const KEY = "test-responses-key";
const request = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: "muse-spark-1.3-contributor-free", messages: [{ role: "user", content: "hello" }], tools: [], ...extra,
});
const complete = (output: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  type: "response.completed", response: { status: "completed", output, ...extra },
});
const item = (id: string, call_id: string, name: string, args: string) => ({
  type: "function_call", id, call_id, name, arguments: args, status: "completed",
});
function response(events: unknown[], cut = 7): Response {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += cut) controller.enqueue(bytes.slice(i, i + cut));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
function fake(reply: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (url, init) => reply(String(url), init ?? {})) as typeof fetch;
}
async function collect(source: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

test("Muse Contributor uses stateless Responses input, native images and function schemas", async () => {
  const controller = new AbortController();
  const req = request({
    messages: [
      { role: "system", content: "system instructions" },
      // The SDK currently types system only; preserve a developer role supplied by an upstream caller.
      { role: "developer", content: "developer instructions" } as unknown as ProviderRequest["messages"][number],
      { role: "user", content: "look", images: [{ mimeType: "IMAGE/PNG", dataBase64: "iVBORw0KGgo=" }] },
      { role: "assistant", content: "I will look", toolCalls: [{ id: "call_exact", name: "read", arguments: '{"path":"a"}' }] },
      { role: "tool", toolCallId: "call_exact", content: "file contents" },
    ],
    tools: [{ name: "read", description: "read a file", tier: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    maxTokens: 123, temperature: 0.2, reasoningEffort: "high", signal: controller.signal,
  });
  const events = await collect(streamResponses(req, URL, KEY, fake((url, init) => {
    assert.equal(url, URL);
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${KEY}`);
    assert.equal(init.signal, controller.signal);
    assert.deepEqual(JSON.parse(String(init.body)), {
      model: "muse-spark-1.3-contributor-free", stream: true, store: false,
      input: [
        { role: "system", content: [{ type: "input_text", text: "system instructions" }] },
        { role: "developer", content: [{ type: "input_text", text: "developer instructions" }] },
        { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" }] },
        { role: "assistant", content: [{ type: "output_text", text: "I will look" }] },
        { type: "function_call", call_id: "call_exact", name: "read", arguments: '{"path":"a"}' },
        { type: "function_call_output", call_id: "call_exact", output: "file contents" },
      ],
      tools: [{ type: "function", name: "read", description: "read a file", parameters: req.tools[0].inputSchema }],
      max_output_tokens: 123, temperature: 0.2, reasoning: { effort: "high" },
    });
    return response([complete()]);
  })));
  assert.deepEqual(events, [{ type: "done", finishReason: "stop", usage: null }]);
});

test("streams text and reasoning once across byte fragments and reports terminal usage", async () => {
  const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
    { type: "response.reasoning_summary_text.delta", item_id: "r1", summary_index: 0, delta: "Think " },
    { type: "response.reasoning_summary_text.delta", item_id: "r1", summary_index: 0, delta: "first" },
    { type: "response.reasoning_summary_text.done", item_id: "r1", summary_index: 0, text: "Think first" },
    { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "Hé" },
    { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "llo" },
    { type: "response.output_text.done", item_id: "m1", content_index: 0, text: "Héllo" },
    complete([], { usage: { input_tokens: 50, output_tokens: 9, input_tokens_details: { cached_tokens: 30 } } }),
  ], 1))));
  assert.deepEqual(events, [
    { type: "reasoning", text: "Think " }, { type: "reasoning", text: "first" },
    { type: "text", text: "Hé" }, { type: "text", text: "llo" },
    { type: "done", finishReason: "stop", usage: { inputTokens: 50, outputTokens: 9, cacheReadTokens: 30 } },
  ]);
});

test("completed message snapshots recover text without deltas", async () => {
  const message = { type: "message", id: "m1", content: [{ type: "output_text", text: "Hello world", annotations: [] }] };
  for (const snapshots of [
    [complete([message])],
    [{ type: "response.output_item.done", output_index: 0, item: message }, complete([message])],
    [{ type: "response.output_item.done", output_index: 0, item: message }, complete()],
  ]) {
    const events = await collect(streamResponses(request(), URL, KEY, fake(() => response(snapshots))));
    assert.deepEqual(events, [
      { type: "text", text: "Hello world" }, { type: "done", finishReason: "stop", usage: null },
    ]);
  }
});

test("partial deltas and text done events emit only missing snapshot suffixes", async () => {
  const message = { type: "message", id: "m1", content: [{ type: "output_text", text: "Hello world" }] };
  for (const textDone of [false, true]) {
    for (const itemDone of [false, true]) {
      const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
        { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "Hello" },
        ...(textDone ? [{ type: "response.output_text.done", item_id: "m1", content_index: 0, text: "Hello world" }] : []),
        ...(itemDone ? [{ type: "response.output_item.done", output_index: 0, item: message }] : []),
        complete([message]),
      ]))));
      assert.deepEqual(events, [
        { type: "text", text: "Hello" }, { type: "text", text: " world" },
        { type: "done", finishReason: "stop", usage: null },
      ]);
    }
  }
});

test("item and content identities keep interleaved text parts separate across snapshots", async () => {
  const first = { type: "message", id: "m1", content: [
    { type: "output_text", text: "Same" }, { type: "refusal", refusal: "ignored" },
    { type: "output_text", text: " second" },
  ] };
  const second = { type: "message", id: "m2", content: [{ type: "output_text", text: "Same" }] };
  const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Sa" },
    { type: "response.output_item.added", output_index: 0, item: { ...first, content: [] } },
    { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "me" },
    { type: "response.output_item.added", output_index: 1, item: { ...second, content: [] } },
    { type: "response.output_text.delta", item_id: "m2", content_index: 0, delta: "Same" },
    { type: "response.output_text.done", output_index: 1, content_index: 0, text: "Same" },
    { type: "response.output_item.done", output_index: 0, item: first },
    complete([first, second]),
  ]))));
  assert.deepEqual(events, [
    { type: "text", text: "Sa" }, { type: "text", text: "me" },
    { type: "text", text: "Same" }, { type: "text", text: " second" },
    { type: "done", finishReason: "stop", usage: null },
  ]);
});

test("older snapshots cannot roll back the emitted prefix and duplicate final text", async () => {
  const message = (text: string) => ({ type: "message", id: "m1", content: [{ type: "output_text", text }] });
  const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
    { type: "response.output_text.delta", item_id: "m1", delta: "Hello world" },
    { type: "response.output_text.done", item_id: "m1", text: "Hello world" },
    { type: "response.output_item.done", output_index: 0, item: message("Hello") },
    complete([message("Hello world!")]),
  ]))));
  assert.deepEqual(events, [
    { type: "text", text: "Hello world" }, { type: "text", text: "!" },
    { type: "done", finishReason: "stop", usage: null },
  ]);
});

test("reasoning summary snapshots recover missing text once without inventing reasoning", async () => {
  const reasoning = { type: "reasoning", id: "r1", summary: [
    { type: "summary_text", text: "Think first" }, { type: "summary_text", text: " then act" },
  ] };
  for (const prefix of [[], [
    { type: "response.reasoning_summary_text.delta", item_id: "r1", summary_index: 0, delta: "Think" },
    { type: "response.reasoning_summary_text.done", item_id: "r1", summary_index: 0, text: "Think first" },
  ]]) {
    const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
      ...prefix,
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      complete([reasoning, { type: "reasoning", id: "r2", encrypted_content: "opaque", summary: [] }]),
    ]))));
    assert.deepEqual(events, [
      ...(prefix.length ? [{ type: "reasoning", text: "Think" }, { type: "reasoning", text: " first" }] : [{ type: "reasoning", text: "Think first" }]),
      { type: "reasoning", text: " then act" }, { type: "done", finishReason: "stop", usage: null },
    ]);
  }
  assert.deepEqual(await collect(streamResponses(request(), URL, KEY, fake(() => response([complete([reasoning])])))), [
    { type: "reasoning", text: "Think first" }, { type: "reasoning", text: " then act" },
    { type: "done", finishReason: "stop", usage: null },
  ]);
});

test("message snapshots preserve tool withholding on failed and incomplete terminals", async () => {
  const message = { type: "message", id: "m1", content: [{ type: "output_text", text: "Hello world" }] };
  const tool = item("fc1", "c1", "read", "{}");
  for (const status of ["failed", "incomplete"]) {
    const seen: ProviderEvent[] = [];
    const run = async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(() => response([
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.output_item.done", output_index: 1, item: tool },
        { type: `response.${status}`, response: {
          status, output: [message, tool], incomplete_details: { reason: "max_output_tokens" },
        } },
      ])))) seen.push(event);
    };
    if (status === "failed") await assert.rejects(run, /failed/);
    else await run();
    assert.deepEqual(seen, [
      { type: "text", text: "Hello world" },
      ...(status === "incomplete" ? [{ type: "done", finishReason: "length", usage: null }] : []),
    ]);
  }
});

test("interleaved calls preserve call ids separately from item ids without repeating arguments or calls", async () => {
  const a = item("fc_item_a", "call_A-exact", "read", '{"path":"a"}');
  const b = item("fc_item_b", "call_B-exact", "bash", '{"cmd":"ls"}');
  const events = await collect(streamResponses(request(), URL, KEY, fake(() => response([
    { type: "response.output_item.added", output_index: 1, item: { ...a, arguments: "", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 2, item: { ...b, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", item_id: a.id, output_index: 1, delta: '{"path":' },
    { type: "response.function_call_arguments.delta", item_id: b.id, output_index: 2, delta: '{"cmd":' },
    { type: "response.function_call_arguments.delta", item_id: a.id, delta: '"a"}' },
    { type: "response.function_call_arguments.delta", output_index: 2, delta: '"ls"}' },
    { type: "response.function_call_arguments.done", item_id: a.id, arguments: a.arguments },
    { type: "response.output_item.done", output_index: 1, item: a },
    { type: "response.output_item.done", output_index: 2, item: b },
    complete([{ type: "reasoning", id: "r1" }, a, b]),
  ]))));
  assert.deepEqual(events, [
    { type: "tool_call", id: a.call_id, name: a.name, arguments: a.arguments },
    { type: "tool_call", id: b.call_id, name: b.name, arguments: b.arguments },
    { type: "done", finishReason: "tool_calls", usage: null },
  ]);
});

test("terminal output alone recovers complete tools and an entire stateless tool round replays call_id", async () => {
  const tool = item("item_internal", "call_public", "read", '{"path":"a"}');
  let round = 0;
  const fetchImpl = fake((_url, init) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.store, false);
    assert.equal(body.previous_response_id, undefined);
    if (round++ === 0) return response([complete([tool])]);
    assert.deepEqual(body.input, [
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
      { type: "function_call", call_id: "call_public", name: "read", arguments: '{"path":"a"}' },
      { type: "function_call_output", call_id: "call_public", output: "contents" },
    ]);
    return response([
      { type: "response.output_text.delta", item_id: "message", delta: "Read it" }, complete(),
    ]);
  });
  const first = await collect(streamResponses(request(), URL, KEY, fetchImpl));
  assert.deepEqual(first, [
    { type: "tool_call", id: "call_public", name: "read", arguments: '{"path":"a"}' },
    { type: "done", finishReason: "tool_calls", usage: null },
  ]);
  const second = await collect(streamResponses(request({
    messages: [
      ...request().messages,
      { role: "assistant", content: "", toolCalls: [{ id: "call_public", name: "read", arguments: '{"path":"a"}' }] },
      { role: "tool", toolCallId: "call_public", content: "contents" },
    ],
  }), URL, KEY, fetchImpl));
  assert.deepEqual(second, [{ type: "text", text: "Read it" }, { type: "done", finishReason: "stop", usage: null }]);
  assert.equal(round, 2);
});

test("output-item completion is a fallback when argument deltas are absent", async () => {
  const tool = item("fc1", "call1", "read", '{"path":"a"}');
  assert.deepEqual(await collect(streamResponses(request(), URL, KEY, fake(() => response([
    { type: "response.output_item.added", output_index: 0, item: { ...tool, arguments: "", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item: tool },
    complete([tool]),
  ])))), [
    { type: "tool_call", id: "call1", name: "read", arguments: '{"path":"a"}' },
    { type: "done", finishReason: "tool_calls", usage: null },
  ]);
});

test("EOF and DONE sentinel without a successful terminal never release tools or fake done", async () => {
  for (const sentinel of [false, true]) {
    const seen: ProviderEvent[] = [];
    const fetchImpl = fake(() => {
      const prefix = `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: item("fc1", "c1", "read", "{}") })}\n\n`;
      return new Response(prefix + (sentinel ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
    });
    await assert.rejects(async () => {
      for await (const event of streamResponses(request(), URL, KEY, fetchImpl)) seen.push(event);
    }, /terminal|truncat|ended/i);
    assert.deepEqual(seen, []);
  }
});

test("length completion reports usage but withholds partial tools; other incompletes fail", async () => {
  const partial = { type: "response.output_item.added", output_index: 0, item: { ...item("fc1", "c1", "read", '{"x":'), status: "in_progress" } };
  for (const reason of ["max_output_tokens", "content_filter", "unknown"]) {
    const events: ProviderEvent[] = [];
    const run = async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(() => response([
        partial, { type: "response.incomplete", response: {
          status: "incomplete", incomplete_details: { reason }, usage: { input_tokens: 12, output_tokens: 6 },
        } },
      ])))) events.push(event);
    };
    if (reason === "max_output_tokens") {
      await run();
      assert.deepEqual(events, [{ type: "done", finishReason: "length", usage: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 0 } }]);
    } else {
      await assert.rejects(run, /incomplete/);
      assert.deepEqual(events, []);
    }
  }
});

test("stream failure sanitizes secrets and emits no pending tool or success", async () => {
  for (const error of [
    { type: "error", message: `failed ${KEY} ${"A".repeat(256)}` },
    { type: "response.failed", response: { status: "failed", error: { message: `failed ${KEY} ${"A".repeat(256)}` } } },
    { error: { message: `failed ${KEY} ${"A".repeat(256)}` } },
  ]) {
    const seen: ProviderEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(() => response([
        { type: "response.output_item.done", output_index: 0, item: item("fc1", "c1", "read", "{}") }, error,
      ])))) seen.push(event);
    }, (err: Error & { retryable?: boolean }) => {
      assert.equal(err.retryable, false);
      assert.ok(!err.message.includes(KEY));
      assert.ok(!err.message.includes("A".repeat(200)));
      return true;
    });
    assert.deepEqual(seen, []);
  }
});

test("validates all tool calls before releasing any and never invents call ids", async () => {
  for (const bad of [
    { ...item("internal-id", "", "read", "{}") },
    item("fc2", "c2", "", "{}"),
    item("fc2", "c2", "read", '{"unfinished":'),
    item("fc2", "c2", "read", "null"),
    { ...item("fc2", "c2", "read", "{}"), status: "in_progress" },
  ]) {
    const seen: ProviderEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(() => response([
        complete([item("fc1", "c1", "read", "{}"), bad]),
      ])))) seen.push(event);
    }, /incomplete tool|invalid tool/);
    assert.deepEqual(seen, []);
  }
});

test("HTTP, invalid SSE and malformed JSON failures propagate without done", async () => {
  for (const reply of [
    () => Response.json({ error: { message: "limited" } }, { status: 429 }),
    () => Response.json({ error: { message: "denied" } }, { status: 403 }),
    () => Response.json({ output: [] }),
    () => new Response("data: {broken}\n\n", { headers: { "content-type": "text/event-stream" } }),
  ]) {
    const events: ProviderEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(reply))) events.push(event);
    });
    assert.deepEqual(events, []);
  }
});

test("pre-aborted requests never fetch; cancellation after text cannot release pending calls", async () => {
  const before = new AbortController();
  before.abort();
  await assert.rejects(collect(streamResponses(request({ signal: before.signal }), URL, KEY, fake(() => assert.fail("must not fetch")))));

  const during = new AbortController();
  let cancelled = false;
  const fetchImpl = fake((_url, init) => {
    assert.equal(init.signal, during.signal);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode([
          { type: "response.output_text.delta", item_id: "m1", delta: "partial" },
          { type: "response.output_item.done", output_index: 1, item: item("fc1", "c1", "read", "{}") },
          complete([{ type: "message", id: "m1" }, item("fc1", "c1", "read", "{}")]),
        ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
      },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const iterator = streamResponses(request({ signal: during.signal }), URL, KEY, fetchImpl);
  assert.deepEqual((await iterator.next()).value, { type: "text", text: "partial" });
  during.abort();
  await assert.rejects(iterator.next());
  assert.equal(cancelled, true);
});

test("aborting a pending read settles the stream and never releases calls", async () => {
  const controller = new AbortController();
  const fetchImpl = fake((_url, init) => new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","item_id":"m1","delta":"partial"}\n\n'));
      init.signal?.addEventListener("abort", () => stream.error(new DOMException("aborted", "AbortError")), { once: true });
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const iterator = streamResponses(request({ signal: controller.signal }), URL, KEY, fetchImpl);
  assert.equal((await iterator.next()).value?.type, "text");
  const pending = iterator.next();
  controller.abort();
  await assert.rejects(pending);
});

test("raw Muse 1.2, Muse 1.3 and GPT ids pass through without extra controls", async () => {
  for (const model of ["muse-spark-1.2-contributor-free", "muse-spark-1.3-contributor-free", "gpt-6-astra"]) {
    await collect(streamResponses(request({ model }), URL, KEY, fake((_url, init) => {
      assert.deepEqual(JSON.parse(String(init.body)), {
        model, stream: true, store: false,
        input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      });
      return response([complete()]);
    })));
  }
});

test("malformed terminal events and conflicting call identities fail without success", async () => {
  const cases = [
    [{ type: "response.completed" }],
    [{ type: "response.completed", response: { status: "failed", output: [] } }],
    [
      { type: "response.output_item.added", output_index: 0, item: item("fc1", "c1", "read", "{}") },
      { type: "response.output_item.added", output_index: 1, item: item("fc2", "c2", "read", "{}") },
      { type: "response.function_call_arguments.delta", item_id: "fc2", output_index: 0, delta: "{}" },
      complete(),
    ],
  ];
  for (const events of cases) {
    const seen: ProviderEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of streamResponses(request(), URL, KEY, fake(() => response(events)))) seen.push(event);
    }, /complete|identity/);
    assert.deepEqual(seen, []);
  }
});

test("consumer return cancels the SSE body", async () => {
  let cancelled = false;
  const iterator = streamResponses(request(), URL, KEY, fake(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"one"}\n\n'));
    },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })));
  assert.equal((await iterator.next()).value?.type, "text");
  await iterator.return(undefined);
  assert.equal(cancelled, true);
});

test("tool schemas go out without root anyOf/oneOf/allOf, which OpenCode's Grok refuses with invalid_client_tool_schema", () => {
  const schema = { type: "object", properties: { a: { type: "string" }, all: { type: "boolean" } }, oneOf: [{ required: ["a"] }, { required: ["all"] }], additionalProperties: false };
  assert.deepEqual(rootObjectSchema(schema), { type: "object", properties: schema.properties, additionalProperties: false });
  const plain = { type: "object", properties: {} };
  assert.equal(rootObjectSchema(plain), plain);
});
