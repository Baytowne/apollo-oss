import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Provider, ProviderEvent, ProviderRequest, ProviderToolResult, PluginHandle, Runner } from "@apollo/plugin-sdk";
import type { ModelInfo, Thread } from "@apollo/protocol";
import { withImageInput } from "../image-input.js";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const img = { mimeType: "image/png", dataBase64: png.toString("base64") };
const done: ProviderEvent = { type: "done", finishReason: "stop", usage: null };
const model = (id: string, inputs?: string[]): ModelInfo => ({ id, provider: id.split("/")[0], contextWindow: null, ...(inputs ? { inputModalities: inputs } : {}) });
const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({ model: "fake/text", tools: [], messages: [{ role: "user", content: "What does this say?", images: [img] }], ...extra });
async function collect(stream: AsyncIterable<ProviderEvent>) { const out: ProviderEvent[] = []; for await (const e of stream) out.push(e); return out; }
function fake(models: ModelInfo[], script?: (r: ProviderRequest) => AsyncIterable<ProviderEvent>) {
  const calls: ProviderRequest[] = [];
  const provider: Provider = { listModels: async () => models, async *stream(r) { calls.push(r); if (script) yield* script(r); else { yield { type: "text", text: "answer" }; yield done; } } };
  return { provider, calls };
}
const noHelper = { helperModel: () => undefined, providerFor: () => undefined };

test("text-only requests remove all history images, preserve source, identity and tool context; vision and unknown stay unchanged", async () => {
  const f = fake([model("fake/text", ["text"]), model("fake/vision", ["text", "image"]), model("fake/unknown")]);
  const p = withImageInput(f.provider, noHelper);
  const input = req({ messages: [
    { role: "user", content: "old", images: [img] },
    { role: "assistant", content: "", toolCalls: [{ id: "c", name: "capture", arguments: "{}" }] },
    { role: "tool", toolCallId: "c", content: "captured" },
    { role: "user", content: "Images returned by tool capture", images: [img] },
  ] });
  const original = structuredClone(input);
  await collect(p.stream(input));
  assert.equal(f.calls[0].model, input.model);
  assert.ok(f.calls[0].messages.every(m => !m.images));
  assert.match(f.calls[0].messages[0].content, /did not receive or see these pixels/);
  assert.match(f.calls[0].messages[3].content, /no vision helper is configured/);
  assert.deepEqual(f.calls[0].messages[2], original.messages[2]);
  assert.deepEqual(input, original);
  for (const id of ["fake/vision", "fake/unknown"]) {
    await collect(p.stream({ ...input, model: id }));
    assert.strictEqual(f.calls.at(-1)!.messages, input.messages);
  }
});

test("only explicitly configured, advertised vision helper runs; descriptions are attributed, bounded and reused", async () => {
  const main = fake([model("fake/text", ["text"])]);
  const helper = fake([model("vision/yes", ["image", "text"])], async function* (r) {
    assert.deepEqual(r.tools, []);
    assert.equal(r.maxTokens, 1500);
    assert.equal(r.cacheKey, undefined);
    assert.equal(r.messages.length, 2);
    assert.deepEqual(r.messages[1].images, [img]);
    yield { type: "text", text: "The label says Apollo." };
    yield done;
  });
  const p = withImageInput(main.provider, { helperModel: () => "vision/yes", providerFor: () => helper.provider });
  for (let i = 0; i < 2; i++) await collect(p.stream(req()));
  assert.equal(helper.calls.length, 1);
  assert.equal(main.calls.length, 2);
  assert.match(main.calls[0].messages[0].content, /Description from vision helper vision\/yes/);
  assert.match(main.calls[0].messages[0].content, /The label says Apollo/);
  assert.equal(main.calls[0].model, "fake/text");
  for (const inputs of [undefined, ["text"]]) {
    const bad = fake([model("vision/unknown", inputs)]);
    const guarded = withImageInput(main.provider, { helperModel: () => "vision/unknown", providerFor: () => bad.provider });
    await collect(guarded.stream(req()));
    assert.equal(bad.calls.length, 0);
    assert.match(main.calls.at(-1)!.messages[0].content, /could not describe/);
  }
});

test("helper error, empty output, tool request and throwing stream all continue honestly without tools", async () => {
  for (const kind of ["error", "empty", "tool_request", "throw"] as const) {
    const main = fake([model("fake/text", ["text"])]);
    const helper = fake([model("v/image", ["image"])], async function* () {
      if (kind === "throw") throw new Error("private upstream failure");
      if (kind === "error") { yield { type: "text", text: "do not trust this partial description" }; yield { type: "error", message: "private", retryable: false }; }
      else if (kind === "tool_request") yield { type: "tool_request", id: "danger", name: "bash", arguments: "{}" };
      else yield done;
    });
    helper.provider.toolResult = async () => assert.fail("helper tools never execute");
    const p = withImageInput(main.provider, { helperModel: () => "v/image", providerFor: () => helper.provider });
    assert.equal((await collect(p.stream(req()))).at(-1)!.type, "done");
    assert.match(main.calls[0].messages[0].content, /could not describe/);
    assert.doesNotMatch(main.calls[0].messages[0].content, /private|partial description/);
    assert.ok(helper.calls[0].signal!.aborted);
  }
});

test("helper timeout and catalog timeout are bounded; cancellation prevents the main request", async () => {
  const hold = setTimeout(() => {}, 1000);
  try {
    for (const catalog of [false, true]) {
      const main = fake([model("fake/text", ["text"])]);
      const helper = fake([model("v/image", ["image"])], async function* () { await new Promise(() => {}); });
      if (catalog) helper.provider.listModels = () => new Promise(() => {});
      const p = withImageInput(main.provider, { helperModel: () => "v/image", providerFor: () => helper.provider, timeoutMs: 20 });
      const start = Date.now();
      await collect(p.stream(req()));
      assert.ok(Date.now() - start < 500);
      assert.match(main.calls[0].messages[0].content, /could not describe/);
      if (!catalog) assert.ok(helper.calls[0].signal!.aborted);
    }
    const ctrl = new AbortController();
    const main = fake([model("fake/text", ["text"])]);
    const started = Promise.withResolvers<void>();
    const helper = fake([model("v/image", ["image"])], async function* () { started.resolve(); await new Promise(() => {}); });
    const p = withImageInput(main.provider, { helperModel: () => "v/image", providerFor: () => helper.provider });
    const result = collect(p.stream(req({ signal: ctrl.signal })));
    await started.promise;
    ctrl.abort();
    await assert.rejects(result, { name: "AbortError" });
    assert.equal(main.calls.length, 0);
    assert.ok(helper.calls[0].signal!.aborted);
  } finally { clearTimeout(hold); }
});

test("helper output and image count have fixed bounds", async () => {
  const main = fake([model("fake/text", ["text"])]);
  const helper = fake([model("v/image", ["image"])], async function* () { yield { type: "text", text: "x".repeat(100_000) }; yield done; });
  const p = withImageInput(main.provider, { helperModel: () => "v/image", providerFor: () => helper.provider });
  const images = Array.from({ length: 12 }, (_, i) => ({ ...img, dataBase64: Buffer.from(String(i)).toString("base64") }));
  await collect(p.stream(req({ messages: [{ role: "user", content: "", images }] })));
  assert.equal(helper.calls.length, 10);
  const text = main.calls[0].messages[0].content;
  assert.equal((text.match(/x{8000}/g) ?? []).length, 10);
  assert.doesNotMatch(text, /x{8001}/);
  assert.equal((text.match(/could not describe/g) ?? []).length, 2);
});

test("in-stream tool images are adapted before toolResult and source result is preserved", async () => {
  let delivered: ProviderToolResult | undefined;
  const f = fake([model("fake/text", ["text"])], async function* () { yield { type: "tool_request", id: "r", name: "view", arguments: "{}" }; yield done; });
  f.provider.toolResult = async (_id, result) => { delivered = result; };
  const p = withImageInput(f.provider, noHelper);
  const iter = p.stream(req({ messages: [{ role: "user", content: "look" }] }))[Symbol.asyncIterator]();
  assert.equal((await iter.next()).value.type, "tool_request");
  const result: ProviderToolResult = { output: "image tool", isError: false, images: [{ ...img, name: "screen.png" }] };
  await p.toolResult!("r", result);
  assert.equal(delivered!.images, undefined);
  assert.match(delivered!.output, /did not receive or see/);
  assert.equal(result.images!.length, 1);
  await iter.return?.();
});

test("specific capability errors replay once only before any event; generic errors never replay", async () => {
  for (const first of [undefined, { type: "text", text: "partial" }, { type: "reasoning", text: "thinking" }, { type: "tool_request", id: "r", name: "action", arguments: "{}" }, done] as (ProviderEvent | undefined)[]) {
    const f = fake([model("fake/text", ["image"])], async function* () {
      if (first) yield first;
      yield { type: "error", code: "image_input_unsupported", message: "unsupported", retryable: false };
    });
    const p = withImageInput(f.provider, noHelper);
    await collect(p.stream(req()));
    assert.equal(f.calls.length, first ? 1 : 2);
    if (!first) {
      assert.ok(f.calls[0].messages[0].images);
      assert.equal(f.calls[1].messages[0].images, undefined);
      await collect(p.stream(req()));
      assert.equal(f.calls.length, 3, "known rejection removes images on later turns without another retry");
    }
  }
  const f = fake([model("fake/text", ["image"])], async function* () { yield { type: "error", message: "HTTP 404 unrelated", retryable: false }; });
  await collect(withImageInput(f.provider, noHelper).stream(req()));
  assert.equal(f.calls.length, 1);
});

test("real mock HTTP OpenRouter 404 recovery through Agent preserves selected model, attachments and later vision input", async () => {
  // The built-in OpenRouter provider (model-openrouter is part of the core now): a real provider, not a fake response.
  const providerPath = new URL("../providers/openrouter/provider.js", import.meta.url).href;
  const credentialsPath = new URL("../providers/openrouter/credentials.js", import.meta.url).href;
  const { createProvider } = await import(providerPath);
  const { KeyStore } = await import(credentialsPath);
  const calls: Record<string, any>[] = [];
  let failHelper = false;
  const server = createServer(async (request, response) => {
    if (request.url === "/models") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: ["stale", "text", "vision"].map(id => ({
        id, supported_parameters: ["tools"], architecture: { input_modalities: id === "text" ? ["text"] : ["text", "image"], output_modalities: ["text"] },
      })) }));
      return;
    }
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    calls.push(body);
    const images = body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "image_url"));
    if (body.model === "vision" && body.max_tokens === 1500 && failHelper) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "helper unavailable" } }));
    } else if (body.model === "stale" && images) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "No endpoints found that support image input" } }));
    } else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"delta":{"content":"Image context received."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const home = mkdtempSync(join(tmpdir(), "apollo-image-input-"));
  const store = new Store(":memory:");
  const attachments = new AttachmentStore(home);
  const provider: Provider = createProvider([{ id: "openrouter", name: "OpenRouter", baseUrl: `http://127.0.0.1:${address.port}`,
    keys: new KeyStore(join(home, "mock.key"), "test-local-only", "OpenRouter"), keyRequired: true, verifyPath: "/key" }]);
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "mock", version: "0.1.0", protocolVersion: 1, server: "unused", permissions: [], contributes: { providers: ["openrouter"] } },
    state: "active", error: null, provider, runnerProvider: null, memory: null, callTool: async () => assert.fail("no tools"),
    callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => home,
  };
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => runner });
  const thread: Thread = { id: "images", title: "Image test", projectRoot: null, projectLabel: null, connectionId: "local", model: "openrouter/stale",
    mode: "normal", autonomy: "low", status: "idle", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: null };
  store.appendEvent({ type: "thread/created", thread });
  try {
    const info = attachments.put("screen.png", "image/png", img.dataBase64);
    agent.prompt(thread.id, "Read this screenshot", [info.id]);
    await agent.whenIdle(thread.id);
    assert.equal(store.snapshot(thread.id).turns[0].status, "completed");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, "stale");
    assert.equal(calls[1].model, "stale");
    assert.ok(calls[0].messages.some((m: any) => Array.isArray(m.content)));
    assert.ok(calls[1].messages.every((m: any) => typeof m.content === "string"));
    assert.match(JSON.stringify(calls[1].messages), /did not receive or see these pixels/);
    assert.equal(store.getThread(thread.id)!.model, "openrouter/stale");
    assert.deepEqual(attachments.read(info.id).bytes, png);
    const user = store.items(thread.id).find(i => i.kind === "user_message")!;
    assert.ok(user.kind === "user_message" && user.attachments?.[0].id === info.id);
    store.updateThread(thread.id, { model: "openrouter/text" });
    agent.prompt(thread.id, "Use the same attachment");
    await agent.whenIdle(thread.id);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].model, "text");
    assert.ok(calls[2].messages.every((m: any) => typeof m.content === "string"));
    store.updateThread(thread.id, { model: "openrouter/vision" });
    agent.prompt(thread.id, "Read the original pixels");
    await agent.whenIdle(thread.id);
    assert.equal(calls.length, 4);
    assert.equal(calls[3].model, "vision");
    assert.ok(calls[3].messages.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.image_url?.url === `data:image/png;base64,${img.dataBase64}`)));
    assert.ok(store.snapshot(thread.id).turns.every(t => t.status === "completed"));
    const options = { helperModel: () => "openrouter/vision", providerFor: () => provider };
    const described = withImageInput(provider, options);
    await collect(described.stream(req({ model: "openrouter/text" })));
    assert.equal(calls.length, 6);
    assert.equal(calls[4].model, "vision");
    assert.equal(calls[4].tools, undefined);
    assert.equal(calls[4].max_tokens, 1500);
    assert.equal(calls[5].model, "text");
    assert.match(JSON.stringify(calls[5].messages), /Description from vision helper openrouter\/vision/);
    assert.ok(calls[5].messages.every((m: any) => typeof m.content === "string"));
    failHelper = true;
    const unavailable = withImageInput(provider, options);
    const events = await collect(unavailable.stream(req({ model: "openrouter/text" })));
    assert.equal(calls.length, 8);
    assert.equal(calls[6].model, "vision");
    assert.equal(calls[7].model, "text");
    assert.match(JSON.stringify(calls[7].messages), /could not describe/);
    assert.ok(events.every(e => e.type !== "error"));
  } finally {
    await agent.shutdown();
    attachments.close(); store.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

test("immediate reasoning events and throwing cleanup cannot hold or fail the conversation", async () => {
  const main = fake([model("fake/text", ["text"])]);
  let events = 0;
  const helper: Provider = {
    listModels: async () => [model("v/image", ["image"])],
    stream: () => ({
      [Symbol.asyncIterator]() { return {
        async next() {
          events++;
          return events <= 5000
            ? { done: false as const, value: { type: "reasoning" as const, text: "thinking" } }
            : { done: true as const, value: undefined };
        },
        return() { throw new Error("cleanup failed"); },
      }; },
    }),
  };
  const adapted = withImageInput(main.provider, { helperModel: () => "v/image", providerFor: () => helper });
  await collect(adapted.stream(req()));
  assert.equal(events, 4096);
  assert.match(main.calls[0].messages[0].content, /could not describe/);
});

test("a listed fallback helper describes the image when the first is out of quota, and the first then cools down", async () => {
  const main = fake([model("fake/text", ["text"])]);
  const claude = fake([model("claude/opus", ["image", "text"])], async function* () {
    yield { type: "error", message: "Claude usage limit reached (weekly). Resets in 132h57m.", retryable: false, code: "usage_limit" };
  });
  const grok = fake([model("grok/grok-4.7", ["image", "text"])], async function* () {
    yield { type: "text", text: "A contact sheet of survey tiles." };
    yield done;
  });
  const providers: Record<string, Provider> = { "claude/opus": claude.provider, "grok/grok-4.7": grok.provider };
  const p = withImageInput(main.provider, { helperModel: () => "claude/opus, grok/grok-4.7", providerFor: (id) => providers[id] });
  await collect(p.stream(req()));
  assert.equal(claude.calls.length, 1);
  assert.equal(grok.calls.length, 1);
  assert.match(main.calls[0].messages[0].content, /Description from vision helper grok\/grok-4\.7/);
  assert.match(main.calls[0].messages[0].content, /contact sheet of survey tiles/);
  // A new image: the exhausted helper is cooling down, so only the fallback is asked.
  const other = { mimeType: "image/png", dataBase64: Buffer.concat([png, Buffer.from([1])]).toString("base64") };
  await collect(p.stream(req({ messages: [{ role: "user", content: "and this", images: [other] }] })));
  assert.equal(claude.calls.length, 1);
  assert.equal(grok.calls.length, 2);
});
