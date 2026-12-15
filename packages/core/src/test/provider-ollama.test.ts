import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { capToolText, MAX_OUTPUT_TOKENS, MAX_RETRY_TOKENS, MAX_THINKING_CHARS, Ollama, toOllamaMessages } from "../providers/ollama/provider.js";
import { parseModelId, hostsFrom } from "../providers/ollama/hosts.js";
import { quantLabel } from "../providers/ollama/ollama.js";
import type { AppMemory, MemoryNow } from "../providers/ollama/fit.js";
import { closedUrl, fakeOllama, type FakeModel } from "./fake-ollama.js";

const GB = 1024 ** 3;
const MODELS: FakeModel[] = [
  // 4 KV heads x (128 + 128) x 48 layers = 49152 elements per token.
  { name: "flint:12g", digest: "sha-flint", size: 12 * GB, capabilities: ["tools", "thinking", "completion"], numCtx: 65536, arch: { context_length: 262144, block_count: 48, "attention.head_count_kv": 4, "attention.key_length": 128, "attention.value_length": 128 } },
  { name: "vision:2b", digest: "sha-vision", size: 2 * GB, capabilities: ["completion", "vision", "tools"], arch: { context_length: 131072 } },
  { name: "plain:latest", digest: "sha-plain", size: 4 * GB, capabilities: ["completion"], numCtx: 8192 },
  { name: "embed:latest", digest: "sha-embed", size: 1 * GB, capabilities: ["embedding"] },
];
const ENV = { kvCacheType: "f16", maxLoaded: null as number | null, contextLength: 32768 as number | null };

async function setup(opts: { env?: Partial<typeof ENV>; budget?: number; statePath?: string | null; settings?: Record<string, unknown>; memory?: MemoryNow | null; largestApps?: AppMemory[] } = {}) {
  const fake = await fakeOllama(structuredClone(MODELS));
  const ollama = new Ollama({ baseUrl: fake.url, ...opts.settings }, {
    statePath: opts.statePath ?? null,
    budget: async () => ({ budgetBytes: opts.budget ?? 21 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 32 * GB }),
    serverEnv: async () => ({ ...ENV, ...opts.env }),
    memory: async () => opts.memory ?? null,
    largestApps: async () => opts.largestApps ?? [],
  });
  return { fake, ollama };
}

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const req = (extra: Partial<ProviderRequest> = {}): ProviderRequest => ({ model: "ollama/flint:12g", messages: [{ role: "user", content: "hi" }], tools: [], ...extra });
const done = (extra: Record<string, unknown> = {}) => ({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 30, eval_count: 100, eval_duration: 2e9, ...extra });

test("discovers chat models with honest capabilities, skips embedding-only ones and caches /api/show per digest", async () => {
  const { fake, ollama } = await setup();
  try {
    const models = await ollama.listModels();
    assert.deepEqual(models, [
      { id: "ollama/flint:12g", provider: "ollama", displayName: "flint:12g", contextWindow: 65536, inputModalities: ["text"], thinkingLevels: ["none"] },
      { id: "ollama/plain:latest", provider: "ollama", displayName: "plain", contextWindow: 8192, inputModalities: ["text"] },
      // No num_ctx: the server's OLLAMA_CONTEXT_LENGTH is what Ollama loads it with.
      { id: "ollama/vision:2b", provider: "ollama", displayName: "vision:2b", contextWindow: 32768, inputModalities: ["text", "image"] },
    ]);
    await ollama.listModels();
    assert.equal(fake.showCalls.length, 4, "second listing reuses /api/show answers");
  } finally {
    await fake.close();
  }
});

test("falls back to the trained context when the server's context setting is unknown", async () => {
  const { fake, ollama } = await setup({ env: { contextLength: null } });
  try {
    const vision = (await ollama.listModels()).find((m) => m.id === "ollama/vision:2b");
    assert.equal(vision?.contextWindow, 131072);
  } finally {
    await fake.close();
  }
});

test("listModels explains when Ollama is not running", async () => {
  const url = await closedUrl();
  const ollama = new Ollama({ baseUrl: url }, { statePath: null, memory: async () => null, serverEnv: async () => ENV });
  await assert.rejects(ollama.listModels(), { message: `Ollama is not reachable at ${url} (ECONNREFUSED). Start the Ollama app on this computer and try again.` });
  const events = await collect(ollama.stream(req()));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "error");
  assert.match((events[0] as { message: string }).message, /not reachable/);
  assert.equal((events[0] as { retryable: boolean }).retryable, true);
});

test("streams thinking, text and tool calls, then usage, from native /api/chat", async () => {
  const { fake, ollama } = await setup();
  try {
    fake.chat.push([
      { message: { role: "assistant", content: "", thinking: "Need the " } },
      { message: { role: "assistant", content: "", thinking: "time." } },
      { message: { role: "assistant", content: "Checking", tool_calls: [{ function: { name: "get_time", arguments: { zone: "America/Chicago" } } }] } },
      done({ done_reason: "stop" }),
    ]);
    const events = await collect(ollama.stream(req({
      tools: [{ name: "get_time", description: "Current time", tier: "read", inputSchema: { type: "object", properties: { zone: { type: "string" } } } }],
      maxTokens: 500,
      temperature: 0.2,
    })));
    const call = events.find((e) => e.type === "tool_call") as Extract<ProviderEvent, { type: "tool_call" }>;
    assert.deepEqual(events.filter((e) => e.type === "reasoning"), [{ type: "reasoning", text: "Need the " }, { type: "reasoning", text: "time." }]);
    assert.deepEqual(events.filter((e) => e.type === "text"), [{ type: "text", text: "Checking" }]);
    assert.equal(call.name, "get_time");
    assert.deepEqual(JSON.parse(call.arguments), { zone: "America/Chicago" });
    assert.match(call.id, /^call_[0-9a-f-]{36}$/);
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "tool_calls", usage: { inputTokens: 30, outputTokens: 100, cacheReadTokens: 0, contextWindow: 65536 } });
    const sent = fake.chatBodies[0]!;
    assert.equal(sent.model, "flint:12g");
    assert.equal(sent.stream, true);
    assert.equal(sent.think, true);
    assert.deepEqual(sent.options, { num_predict: 500, temperature: 0.2 });
    assert.deepEqual(sent.tools, [{ type: "function", function: { name: "get_time", description: "Current time", parameters: { type: "object", properties: { zone: { type: "string" } } } } }]);
    // Discovery (/api/tags, /api/show), loading and /api/chat: every request on the wire names Apollo.
    assert.ok(fake.agents.length >= 3, `${fake.agents.length} requests`);
    assert.ok(fake.agents.every((a) => a === APOLLO_USER_AGENT), JSON.stringify(fake.agents));
  } finally {
    await fake.close();
  }
});

test("Off turns thinking off; models without thinking or tools get neither field", async () => {
  const { fake, ollama } = await setup();
  try {
    const tools = [{ name: "t", description: "d", tier: "read" as const, inputSchema: { type: "object" } }];
    fake.chat.push([done()], [done()]);
    await collect(ollama.stream(req({ reasoningEffort: "none" })));
    await collect(ollama.stream(req({ model: "ollama/plain:latest", tools })));
    assert.equal(fake.chatBodies[0]!.think, false);
    assert.equal("think" in fake.chatBodies[1]!, false);
    assert.equal("tools" in fake.chatBodies[1]!, false);
  } finally {
    await fake.close();
  }
});

test("maps Apollo history to Ollama messages: images, assistant tool calls with object arguments, named tool results", () => {
  const out = toOllamaMessages([
    { role: "system", content: "Be brief." },
    { role: "user", content: "What is this?", images: [{ mimeType: "image/png", dataBase64: "iVBORw0K" }] },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "get_time", arguments: "{\"zone\":\"UTC\"}" }] },
    { role: "tool", content: "12:00", toolCallId: "c1" },
  ]);
  assert.deepEqual(out, [
    { role: "system", content: "Be brief." },
    { role: "user", content: "What is this?", images: ["iVBORw0K"] },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "get_time", arguments: { zone: "UTC" } } }] },
    { role: "tool", content: "12:00", tool_name: "get_time" },
  ]);
});

test("images to a text-only model ask the core for its image fallback", async () => {
  const { fake, ollama } = await setup();
  try {
    const events = await collect(ollama.stream(req({ messages: [{ role: "user", content: "see", images: [{ mimeType: "image/png", dataBase64: "AAAA" }] }] })));
    assert.deepEqual(events, [{ type: "error", message: "flint:12g on Ollama does not accept images.", retryable: false, code: "image_input_unsupported" }]);
    assert.equal(fake.chatBodies.length, 0);
  } finally {
    await fake.close();
  }
});

test("a missing model and a mid-stream error become error events", async () => {
  const { fake, ollama } = await setup();
  try {
    const missing = await collect(ollama.stream(req({ model: "ollama/gone:1b" })));
    assert.equal(missing.length, 1);
    assert.match((missing[0] as { message: string }).message, /Ollama has no model gone:1b .*ollama pull gone:1b/);
    fake.chat.push([{ message: { content: "par" } }, { error: "model runner has unexpectedly stopped" }]);
    const events = await collect(ollama.stream(req()));
    assert.deepEqual(events, [{ type: "text", text: "par" }, { type: "error", message: "Ollama: model runner has unexpectedly stopped", retryable: false }]);
  } finally {
    await fake.close();
  }
});

test("aborting stops the request mid-stream", async () => {
  const { fake, ollama } = await setup();
  try {
    fake.chat.push([{ message: { content: "one" } }, 5000, { message: { content: "never" } }, done()]);
    const ctrl = new AbortController();
    const events: ProviderEvent[] = [];
    for await (const e of ollama.stream(req({ signal: ctrl.signal }))) {
      events.push(e);
      if (e.type === "text") ctrl.abort();
    }
    assert.deepEqual(events, [{ type: "text", text: "one" }, { type: "error", message: "aborted", retryable: false }]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fake.aborted, true, "the HTTP request was closed");
  } finally {
    await fake.close();
  }
});

test("records tok/s from each final chunk, persists last, rolling average and samples", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ollama-stats-"));
  const statePath = join(dir, "model-ollama", "state.json");
  const { fake, ollama } = await setup({ statePath });
  try {
    fake.chat.push([done({ eval_count: 100, eval_duration: 2e9 })], [done({ eval_count: 120, eval_duration: 2e9 })]);
    await collect(ollama.stream(req()));
    await collect(ollama.stream(req()));
    assert.deepEqual(ollama.stats.speed("local", "flint:12g"), { last: 60, avg: 55, samples: 2 });
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(saved.speed["local/flint:12g"].samples, 2);
    const again = new Ollama({ baseUrl: fake.url, homeDir: dir }, { memory: async () => null, serverEnv: async () => ENV, budget: async () => ({ budgetBytes: 21 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 32 * GB }) });
    assert.deepEqual(again.stats.speed("local", "flint:12g"), { last: 60, avg: 55, samples: 2 }, "homeDir resolves to <home>/model-ollama/state.json");
    const report = await again.localModels();
    assert.deepEqual(report.models.find((m) => m.name === "flint:12g")!.speed, { last: 60, avg: 55, samples: 2 });
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local/models reports sizes, loaded state and fit: estimate, measured, unloads and too big", async () => {
  const { fake, ollama } = await setup({ budget: 16 * GB });
  try {
    // Nothing loaded: flint needs 12 GB weights + 49152 x 65536 x 2 B (6 GB) of estimated f16 KV cache = 18 GB > 16 GB.
    let r = await ollama.localModels();
    assert.deepEqual(r.host, { id: "local", name: process.platform === "darwin" ? "This Mac" : "This computer", baseUrl: fake.url, reachable: true, error: null, budgetBytes: 16 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 32 * GB, loadedBytes: 0, kvCacheType: "f16", maxLoaded: null });
    assert.deepEqual(r.models.map((m) => m.name), ["flint:12g", "vision:2b", "plain:latest"]);
    const flint = r.models[0]!;
    assert.deepEqual({ ...flint, fit: undefined }, {
      id: "ollama/flint:12g", host: "local", name: "flint:12g", family: "test", parameterSize: "8B", quantization: "Q4_K_M", sizeBytes: 12 * GB,
      contextLength: 65536, maxContextLength: 262144, capabilities: ["tools", "thinking", "completion"], loaded: null, speed: null, fit: undefined,
    });
    assert.deepEqual(flint.fit, { state: "too_big", needBytes: 18 * GB, budgetBytes: 16 * GB, measured: false, unloads: [] });

    // Flint loads at 64K and Ollama reports 13 GB resident: measured, and remembered once it unloads.
    fake.ps = [{ name: "flint:12g", digest: "sha-flint", size: 13 * GB, size_vram: 13 * GB, context_length: 65536, expires_at: "2026-11-05T05:00:00-06:00" }];
    r = await ollama.localModels();
    assert.equal(r.host.loadedBytes, 13 * GB);
    assert.deepEqual(r.models[0]!.loaded, { sizeBytes: 13 * GB, vramBytes: 13 * GB, contextLength: 65536, expiresAt: "2026-11-05T05:00:00-06:00" });
    assert.deepEqual(r.models[0]!.fit, { state: "fits", needBytes: 13 * GB, budgetBytes: 16 * GB, measured: true, unloads: [] });
    // plain: 4 GB + 2^13 x 0 KV (no arch) next to 13 GB loaded = 17 GB > 16 GB, so flint must unload.
    assert.deepEqual(r.models[2]!.fit, { state: "fits_unloads", needBytes: 4 * GB, budgetBytes: 16 * GB, measured: false, unloads: ["flint:12g"] });

    fake.ps = [];
    r = await ollama.localModels();
    assert.deepEqual(r.models[0]!.fit, { state: "fits", needBytes: 13 * GB, budgetBytes: 16 * GB, measured: true, unloads: [] }, "remembered resident size");
  } finally {
    await fake.close();
  }
});

test("the loaded-model limit forces unloads even when memory would fit; another context reloads", async () => {
  const { fake, ollama } = await setup({ env: { maxLoaded: 1 } });
  try {
    fake.ps = [{ name: "vision:2b", digest: "sha-vision", size: 3 * GB, size_vram: 3 * GB, context_length: 16384, expires_at: "2026-11-05T05:00:00-06:00" }];
    const r = await ollama.localModels();
    assert.deepEqual(r.models.find((m) => m.name === "plain:latest")!.fit, { state: "fits_unloads", needBytes: 4 * GB, budgetBytes: 21 * GB, measured: false, unloads: ["vision:2b"] });
    // vision is loaded at 16K by another client; Apollo uses 32K, so it would reload: not the resident size.
    const vision = r.models.find((m) => m.name === "vision:2b")!;
    assert.equal(vision.fit!.measured, false);
    assert.equal(vision.fit!.state, "fits");
    assert.deepEqual(vision.loaded, { sizeBytes: 3 * GB, vramBytes: 3 * GB, contextLength: 16384, expiresAt: "2026-11-05T05:00:00-06:00" });
  } finally {
    await fake.close();
  }
});

test("an unreachable host reports itself instead of failing the RPC", async () => {
  const ollama = new Ollama({ baseUrl: await closedUrl() }, { statePath: null, memory: async () => null, serverEnv: async () => ENV, budget: async () => ({ budgetBytes: GB, budgetSource: "iogpu.wired_limit_mb", totalRamBytes: 2 * GB }) });
  const r = await ollama.localModels();
  assert.equal(r.host.reachable, false);
  assert.match(r.host.error!, /not reachable/);
  assert.deepEqual(r.models, []);
});

test("an extra host lists its models under ollama/@<id>/ and streams to its own server", async () => {
  const local = await fakeOllama([MODELS[2]!]);
  const pc = await fakeOllama([MODELS[0]!]);
  try {
    const ollama = new Ollama({ baseUrl: local.url, hosts: [{ id: "pc", name: "Gaming PC", baseUrl: pc.url, budgetMb: 12288 }] }, { statePath: null, memory: async () => null, serverEnv: async () => ENV, budget: async () => ({ budgetBytes: 21 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 32 * GB }) });
    assert.deepEqual((await ollama.listModels()).map((m) => [m.id, m.displayName]), [["ollama/@pc/flint:12g", "flint:12g on Gaming PC"], ["ollama/plain:latest", "plain"]]);
    pc.chat.push([{ message: { content: "hi from pc" } }, done()]);
    const events = await collect(ollama.stream(req({ model: "ollama/@pc/flint:12g" })));
    assert.deepEqual(events[0], { type: "text", text: "hi from pc" });
    assert.equal(pc.chatBodies[0]!.model, "flint:12g");
    const r = await ollama.localModels();
    assert.equal(r.hosts[1]!.budgetBytes, 12288 * 1024 * 1024);
    assert.equal(r.hosts[1]!.budgetSource, "settings");
    // Remote server settings are unknown: f16 KV cache, its model's own num_ctx (65536): 12 GB + 6 GB > 12 GB.
    assert.equal(r.models.find((m) => m.host === "pc")!.fit!.state, "too_big");
  } finally {
    await local.close();
    await pc.close();
  }
});

test("model ids round-trip, including names with slashes", () => {
  const hosts = hostsFrom({ hosts: [{ id: "pc", baseUrl: "http://192.0.2.5:11434" }] });
  assert.deepEqual(parseModelId(hosts, "ollama/hf.co/org/model:Q4_K_M"), { host: hosts[0], name: "hf.co/org/model:Q4_K_M" });
  assert.deepEqual(parseModelId(hosts, "ollama/@pc/qwen3:8b"), { host: hosts[1], name: "qwen3:8b" });
  assert.equal(parseModelId(hosts, "ollama/@nope/qwen3:8b"), null);
  assert.equal(parseModelId(hosts, "litellm/x"), null);
  assert.throws(() => hostsFrom({ baseUrl: "ftp://x" }), /http\(s\) URL/);
});

test("a mixed-quant file is labelled Mixed, not the one tensor type Ollama reports; real levels stay", () => {
  assert.equal(quantLabel("BF16", 11_991_611_084, "39.8B"), "Mixed");
  assert.equal(quantLabel("F16", 8e9, "4B"), "F16", "a true 16-bit file");
  assert.equal(quantLabel("Q4_K_M", 21e9, "34.7B"), "Q4_K_M");
  assert.equal(quantLabel("BF16", 12e9, null), "BF16", "no parameter count: as reported");
  assert.equal(quantLabel(null, 12e9, "39.8B"), null);
});

test("a chat's request says what it waits on before the first token; side requests stay silent", async () => {
  const { fake, ollama } = await setup();
  try {
    const big = req({ messages: [{ role: "user", content: "x".repeat(9_000) }] });
    const statuses = async (r: ProviderRequest) => {
      fake.chat.push([done()]);
      return (await collect(ollama.stream(r))).flatMap((e) => (e.type === "status" ? [e.text] : []));
    };
    assert.deepEqual(await statuses({ ...big, cacheKey: "t" }), ["Loading flint, then reading ~2K tokens"].map((s) => s.replace("flint", "flint:12g")));
    fake.ps.push({ name: "flint:12g", model: "flint:12g", size: GB, size_vram: GB, digest: "sha-flint", context_length: 65536 });
    assert.deepEqual(await statuses({ ...big, cacheKey: "t" }), ["Reading prompt (~2K tokens)"]);
    assert.deepEqual(await statuses(big), [], "no cacheKey: a side request");
  } finally {
    await fake.close();
  }
});

test("local/unload asks Ollama to drop the model now", async () => {
  const { fake, ollama } = await setup();
  try {
    assert.deepEqual(await ollama.unload("ollama/flint:12g"), { ok: true });
    await assert.rejects(ollama.unload("cloud/x"), /not an Ollama model/);
  } finally {
    await fake.close();
  }
});

test("runaway reasoning is dropped and the request sent again with an empty think block; tool calls still work", async () => {
  const { fake, ollama } = await setup();
  try {
    fake.models[0]!.template = "{{ if .Thinking }}<think>{{ .Thinking }}</think>{{ end }}";
    const spiral = () => [{ message: { role: "assistant", content: "", thinking: "x".repeat(MAX_THINKING_CHARS + 1) } }, { message: { role: "assistant", content: "", thinking: "never read" } }];
    fake.chat.push(spiral(), [{ message: { role: "assistant", content: "Answer." } }, done({ eval_count: 7 })]);
    const events = await collect(ollama.stream(req({ cacheKey: "t" })));
    assert.deepEqual(events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text).slice(-1), ["Thinking ran long, answering now"]);
    assert.deepEqual(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text), ["Answer."]);
    assert.equal(fake.chatBodies.length, 2);
    assert.equal(fake.chatBodies[1]!.think, false);
    assert.deepEqual(fake.chatBodies[1]!.messages.at(-1), { role: "assistant", content: "<think>\n\n</think>\n\n" });
    const last = events.at(-1) as Extract<ProviderEvent, { type: "done" }>;
    assert.ok((last.usage?.outputTokens ?? 0) > 7, "the dropped try's output counts too");

    // Template noise around a retried tool call is not shown; the call is.
    fake.chat.push(spiral(), [{ message: { role: "assistant", content: "tool: get_time</think>", tool_calls: [{ function: { name: "get_time", arguments: { zone: "UTC" } } }] } }, done()]);
    const call = await collect(ollama.stream(req()));
    assert.ok(!call.some((e) => e.type === "text"));
    assert.ok(call.some((e) => e.type === "tool_call"));
    assert.equal((call.at(-1) as Extract<ProviderEvent, { type: "done" }>).finishReason, "tool_calls");

    // Long reasoning that ends in an answer inside one chunk run is left alone once text has started.
    fake.chatBodies.length = 0;
    fake.chat.push([{ message: { role: "assistant", content: "Started." } }, { message: { role: "assistant", content: "", thinking: "y".repeat(MAX_THINKING_CHARS + 1) } }, done()]);
    await collect(ollama.stream(req()));
    assert.equal(fake.chatBodies.length, 1, "an answer already under way is not retried");
  } finally {
    await fake.close();
  }
});

test("a model without think tags gets a plain instruction on the retry", async () => {
  const { fake, ollama } = await setup();
  try {
    fake.chat.push([{ message: { role: "assistant", content: "", thinking: "x".repeat(MAX_THINKING_CHARS + 1) } }], [{ message: { role: "assistant", content: "Fine." } }, done()]);
    await collect(ollama.stream(req()));
    assert.equal(fake.chatBodies[1]!.messages.at(-1).role, "user");
    assert.match(fake.chatBodies[1]!.messages.at(-1).content, /Stop deliberating/);
  } finally {
    await fake.close();
  }
});

test("every request is bounded, the forced answer far more tightly, and one that hits the limit says so", async () => {
  const { fake, ollama } = await setup();
  try {
    fake.models[0]!.template = "<think>{{ .Thinking }}</think>";
    fake.chat.push([{ message: { role: "assistant", content: "Hi." } }, done()]);
    await collect(ollama.stream(req()));
    assert.equal(fake.chatBodies[0]!.options.num_predict, MAX_OUTPUT_TOKENS);
    fake.chat.push([{ message: { role: "assistant", content: "Hi." } }, done()]);
    await collect(ollama.stream(req({ maxTokens: 100 })));
    assert.equal(fake.chatBodies[1]!.options.num_predict, 100, "a caller's smaller limit stands");
    fake.chat.push(
      [{ message: { role: "assistant", content: "", thinking: "x".repeat(MAX_THINKING_CHARS + 1) } }],
      [{ message: { role: "assistant", content: "loop loop" } }, done({ done_reason: "length" })],
    );
    const events = await collect(ollama.stream(req()));
    assert.equal(fake.chatBodies[3]!.options.num_predict, MAX_RETRY_TOKENS);
    const last = events.at(-1) as Extract<ProviderEvent, { type: "error" }>;
    assert.equal(last.type, "error");
    assert.match(last.message, /forced answer hit the 4,096-token limit/);
    assert.ok(events.some((e) => e.type === "usage"), "what it used is still recorded");
  } finally {
    await fake.close();
  }
});

test("a load that will not fit is refused before Ollama loads it; once loaded it runs; a roomy Mac changes nothing", async () => {
  const warnings = (events: ProviderEvent[]) => events.flatMap((e) => (e.type === "warning" ? [e.text] : []));
  const tight = await setup({ memory: { availableBytes: 12 * GB, swapUsedBytes: 0 }, largestApps: [{ name: "llama-server", bytes: 20 * GB }] });
  try {
    for (const extra of [{ cacheKey: "t" }, {}]) {
      const events = await collect(tight.ollama.stream(req(extra)));
      const last = events.at(-1) as Extract<ProviderEvent, { type: "error" }>;
      assert.equal(last.type, "error", "a side request is refused too: it would load the model just the same");
      assert.equal(last.retryable, false);
      assert.match(last.message, /^Not loading flint:12g: it needs about \d+ GB and this Mac has about 12 GB free.*The largest now: llama-server \(20 GB\)\.$/s);
    }
    assert.equal(tight.fake.chatBodies.length, 0, "nothing reached Ollama's /api/chat");
    // Already loaded: its memory is spent, so it runs, without a warning.
    tight.fake.ps.push({ name: "flint:12g", model: "flint:12g", size: GB, size_vram: GB, digest: "sha-flint", context_length: 65536 });
    tight.fake.chat.push([done()]);
    const events = await collect(tight.ollama.stream(req({ cacheKey: "t" })));
    assert.deepEqual(warnings(events), []);
    assert.equal(events.some((e) => e.type === "error"), false);
    assert.equal(tight.fake.chatBodies.at(-1)?.keep_alive, undefined);
  } finally {
    await tight.fake.close();
  }
  const roomy = await setup({ memory: { availableBytes: 28 * GB, swapUsedBytes: GB } });
  try {
    roomy.fake.chat.push([done()]);
    assert.deepEqual(warnings(await collect(roomy.ollama.stream(req({ cacheKey: "t" })))), []);
    assert.equal(roomy.fake.chatBodies.at(-1)?.keep_alive, undefined);
  } finally {
    await roomy.fake.close();
  }
});

test("heavy swap lets an already loaded model go soon, without a warning", async () => {
  const { fake, ollama } = await setup({ memory: { availableBytes: 28 * GB, swapUsedBytes: 10 * GB } });
  try {
    fake.ps.push({ name: "flint:12g", model: "flint:12g", size: GB, size_vram: GB, digest: "sha-flint", context_length: 65536 });
    fake.chat.push([done()]);
    const events = await collect(ollama.stream(req({ cacheKey: "t" })));
    assert.equal(events.some((e) => e.type === "warning"), false);
    assert.equal(fake.chatBodies.at(-1)?.keep_alive, "1m");
  } finally {
    await fake.close();
  }
});

test("a model on another computer is not judged by this Mac's memory", async () => {
  const local = await fakeOllama([]);
  const pc = await fakeOllama(structuredClone(MODELS));
  const ollama = new Ollama({ baseUrl: local.url, hosts: [{ id: "pc", name: "Gaming PC", baseUrl: pc.url, budgetMb: 12288 }] }, { statePath: null, serverEnv: async () => ENV, budget: async () => ({ budgetBytes: GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 32 * GB }), memory: async () => ({ availableBytes: GB, swapUsedBytes: 20 * GB }) });
  try {
    pc.chat.push([done()]);
    const events = await collect(ollama.stream(req({ model: "ollama/@pc/flint:12g", cacheKey: "t" })));
    assert.equal(events.some((e) => e.type === "warning" || e.type === "error"), false);
    assert.equal(pc.chatBodies.at(-1)?.keep_alive, undefined);
  } finally {
    await local.close();
    await pc.close();
  }
});


test("tool results are capped to a share of the model's context, so Ollama never cuts the user's message off the prompt", () => {
  const big = "a".repeat(30_000) + "MIDDLE" + "z".repeat(35_000);
  const msgs = toOllamaMessages([
    { role: "user", content: "read it" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
    { role: "tool", content: big, toolCallId: "c1" },
  ], 16_384);
  const tool = msgs[2] as { content: string; tool_name: string };
  assert.equal(tool.tool_name, "read_file");
  assert.ok(tool.content.length <= Math.floor(16_384 * 0.35 * 3.5) + 200, `capped: ${tool.content.length}`);
  assert.ok(tool.content.startsWith("aaaa") && tool.content.endsWith("zzzz"), "start and end kept");
  assert.match(tool.content, /characters of this tool result left out to fit the local model's context/);
  assert.equal((toOllamaMessages([{ role: "tool", content: big }])[0] as { content: string }).content, big, "unknown context: unchanged");
  assert.equal(capToolText("short", 10), "short");
});
