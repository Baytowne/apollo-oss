import { test } from "node:test";
import assert from "node:assert/strict";
import { fitOf, kvCacheBytes, largestApps, localBudget, localServerEnv, serveProcessEnv, memoryAdvice, memoryNow, parseMemory, refusalText } from "../providers/ollama/fit.js";
import { parseShow } from "../providers/ollama/ollama.js";

const GB = 1024 ** 3;

test("budget: iogpu.wired_limit_mb when set, else two thirds of RAM", async () => {
  assert.deepEqual(await localBudget(async () => "24576", 32 * GB, "darwin"), { budgetBytes: 24 * GB, budgetSource: "iogpu.wired_limit_mb", totalRamBytes: 32 * GB });
  assert.deepEqual(await localBudget(async () => "0", 30 * GB, "darwin"), { budgetBytes: 20 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 30 * GB });
  assert.deepEqual(await localBudget(async () => "", 30 * GB, "darwin"), { budgetBytes: 20 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 30 * GB });
});

test("server settings come from the running ollama serve process first, then launchd, then the environment", async () => {
  const calls: string[] = [];
  const exec = async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "pgrep") return "7379\n";
    if (cmd === "ps") return "/Applications/Ollama.app/Contents/Resources/ollama serve OLLAMA_CONTEXT_LENGTH=65536 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_MODELS=/Volumes/Samsung SSD/x";
    if (cmd === "launchctl" && args[1] === "OLLAMA_MAX_LOADED_MODELS") return "1";
    return "";
  };
  assert.deepEqual(await serveProcessEnv(exec), { OLLAMA_CONTEXT_LENGTH: "65536", OLLAMA_KV_CACHE_TYPE: "q8_0", OLLAMA_MODELS: "/Volumes/Samsung" });
  assert.deepEqual(await localServerEnv(exec, {}, "darwin"), { kvCacheType: "q8_0", maxLoaded: 1, contextLength: 65536 });
  assert.ok(calls.includes("ps eww -o command= -p 7379"));
  assert.deepEqual(await localServerEnv(async () => "", { OLLAMA_KV_CACHE_TYPE: "bogus", OLLAMA_MAX_LOADED_MODELS: "2" }, "linux"), { kvCacheType: "f16", maxLoaded: 2, contextLength: null });
});

test("KV estimate: per-layer head counts, sliding-window layers, MLA latents and cache types", () => {
  // Hybrid model: head_count_kv lists 0 for layers without attention cache.
  const hybrid = parseShow({ model_info: { "general.architecture": "q", "q.block_count": 4, "q.attention.head_count_kv": [0, 0, 0, 4], "q.attention.key_length": 256, "q.attention.value_length": 256, "q.context_length": 262144 }, parameters: "num_ctx 4096" });
  assert.deepEqual(hybrid, { capabilities: null, numCtx: 4096, maxContext: 262144, kv: { full: 4 * 512, swa: 0, window: null } });
  // Gemma-style: sliding layers keep 1024 tokens with their own (smaller) head size; global layers keep everything.
  const gemma = parseShow({ model_info: { "general.architecture": "g", "g.block_count": 3, "g.attention.head_count_kv": [8, 8, 2], "g.attention.key_length": 512, "g.attention.value_length": 512, "g.attention.key_length_swa": 256, "g.attention.value_length_swa": 256, "g.attention.sliding_window": 1024, "g.attention.sliding_window_pattern": [true, true, false] } });
  assert.deepEqual(gemma.kv, { full: 2 * 1024, swa: 16 * 512, window: 1024 });
  assert.equal(kvCacheBytes(gemma.kv, 65536, "f16"), (2048 * 65536 + 8192 * 1024) * 2);
  // A sliding window without a per-layer pattern counts every layer as full: an upper bound.
  assert.deepEqual(parseShow({ model_info: { "general.architecture": "f", "f.block_count": 2, "f.attention.head_count_kv": 4, "f.attention.key_length": 128, "f.attention.value_length": 128, "f.attention.sliding_window": 513 } }).kv, { full: 2 * 4 * 256, swa: 0, window: null });
  // MLA caches one compressed latent per layer.
  assert.deepEqual(parseShow({ model_info: { "general.architecture": "m", "m.block_count": 47, "m.attention.head_count_kv": 20, "m.attention.key_length": 256, "m.attention.kv_lora_rank": 512, "m.attention.key_length_mla": 576 } }).kv, { full: 47 * 576, swa: 0, window: null });
  assert.equal(kvCacheBytes({ full: 2048, swa: 0, window: null }, 65536, "q8_0"), 2048 * 65536 * (34 / 32));
  assert.equal(kvCacheBytes(null, 65536, "f16"), null);
  // key_length falls back to embedding / heads.
  assert.deepEqual(parseShow({ model_info: { "general.architecture": "a", "a.block_count": 2, "a.attention.head_count_kv": 8, "a.attention.head_count": 32, "a.embedding_length": 4096 } }).kv, { full: 2 * 8 * 256, swa: 0, window: null });
});

test("fit: fits, fits after unloading least recently used, too big", () => {
  const loaded = [
    { name: "b", sizeBytes: 6 * GB, expiresAt: "2026-11-05T05:10:00Z" },
    { name: "a", sizeBytes: 6 * GB, expiresAt: "2026-11-05T05:00:00Z" },
  ];
  const base = { budgetBytes: 21 * GB, maxLoaded: null, measured: true };
  assert.deepEqual(fitOf({ ...base, name: "x", needBytes: 8 * GB, loaded }), { state: "fits", needBytes: 8 * GB, budgetBytes: 21 * GB, measured: true, unloads: [] });
  assert.deepEqual(fitOf({ ...base, name: "x", needBytes: 12 * GB, loaded }).unloads, ["a"]);
  assert.deepEqual(fitOf({ ...base, name: "x", needBytes: 20 * GB, loaded }).unloads, ["a", "b"]);
  assert.equal(fitOf({ ...base, name: "x", needBytes: 22 * GB, loaded }).state, "too_big");
  assert.deepEqual(fitOf({ ...base, name: "x", needBytes: 1 * GB, loaded, maxLoaded: 2 }).unloads, ["a"]);
  assert.deepEqual(fitOf({ ...base, name: "a", needBytes: 6 * GB, loaded, maxLoaded: 1 }), { state: "fits", needBytes: 6 * GB, budgetBytes: 21 * GB, measured: true, unloads: [] });
});

test("reads this Mac's real vm_stat and swap output, and an unreadable reading gives no advice", async () => {
  const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               23784.\nPages active:                             738414.\nPages inactive:                           690218.\nPages speculative:                         47181.\nPages tag-storage free:                     4167.\n";
  const memory = parseMemory(vm, "total = 11264.00M  used = 10118.62M  free = 1145.38M  (encrypted)");
  assert.equal(memory?.availableBytes, (23784 + 690218 + 47181) * 16384);
  assert.equal(memory?.swapUsedBytes, 10118.62 * 1024 * 1024);
  assert.equal(parseMemory("", ""), null);
  assert.equal(await memoryNow(async () => "", "darwin"), null);
  assert.equal(await memoryNow(async () => { throw new Error("must not run"); }, "linux"), null);
});

test("advice counts the model's real size, and only a model not yet loaded is refused", () => {
  const GiB = 1024 ** 3;
  const ollamaSaid = 12.8 * GiB;
  assert.deepEqual(pick(memoryAdvice({ availableBytes: 12 * GiB, swapUsedBytes: 0 }, ollamaSaid, false)), { refuse: true, unloadSoon: false });
  assert.deepEqual(pick(memoryAdvice({ availableBytes: 16 * GiB, swapUsedBytes: 0 }, ollamaSaid, false)), { refuse: true, unloadSoon: false }, "fits by Ollama's count, not by its real size");
  assert.deepEqual(pick(memoryAdvice({ availableBytes: 20 * GiB, swapUsedBytes: 0 }, ollamaSaid, false)), { refuse: false, unloadSoon: false });
  assert.deepEqual(pick(memoryAdvice({ availableBytes: 2 * GiB, swapUsedBytes: 0 }, ollamaSaid, true)), { refuse: false, unloadSoon: false });
  assert.deepEqual(pick(memoryAdvice({ availableBytes: 2 * GiB, swapUsedBytes: 7 * GiB }, ollamaSaid, true)), { refuse: false, unloadSoon: true });
});
// Reported: Inkling 2 Mini on Ollama's MLX runner (22 GB, measured real footprint) was refused with 24 GB free.
test("the MLX runner's size is its real footprint; GGUF models still count compute buffers", () => {
  const GiB = 1024 ** 3;
  const free = { availableBytes: 24 * GiB, swapUsedBytes: 0 };
  assert.equal(memoryAdvice(free, 22 * GiB, false, "mlx").refuse, false);
  assert.equal(memoryAdvice(free, 22 * GiB, false, "ggml").refuse, true);
  assert.equal(memoryAdvice(free, 22 * GiB, false, null).refuse, true, "an unknown runner keeps the factor");
});
const pick = ({ refuse, unloadSoon }: { refuse: boolean; unloadSoon: boolean }) => ({ refuse, unloadSoon });

test("a refusal says what the model needs, what is free and what holds the memory", async () => {
  const GiB = 1024 ** 3;
  const ps = "20971520 /opt/llama/bin/llama-server\n3145728 /Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio\n3145728 /Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio\n1048576 /usr/bin/node\nbad line\n";
  const apps = await largestApps(async () => ps, "darwin", 2);
  assert.deepEqual(apps, [{ name: "llama-server", bytes: 20 * GiB }, { name: "RobloxStudio", bytes: 6 * GiB }]);
  assert.deepEqual(await largestApps(async () => { throw new Error("must not run"); }, "linux"), []);
  const text = refusalText("flint", 18 * GiB, { availableBytes: 12 * GiB, swapUsedBytes: 0 }, apps);
  assert.match(text, /^Not loading flint: it needs about 18 GB and this Mac has about 12 GB free/);
  assert.match(text, /free about 6 GB/);
  assert.match(text, /The largest now: llama-server \(20 GB\), RobloxStudio \(6 GB\)\.$/);
});

