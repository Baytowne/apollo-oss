import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, type JsonRpcResponse, type ModelInfo } from "@apollo/protocol";
import type { PluginHandle, ProviderEvent } from "@apollo/plugin-sdk";
import { Store } from "../store.js";
import { PluginRegistry } from "../plugins.js";
import { Connections } from "../connections.js";
import { AttachmentStore } from "../attachments.js";
import { Agent } from "../agent.js";
import { loadConfig } from "../config.js";
import { startServer } from "../rpc.js";

function makeProviderHandle(
  id: string,
  providerId: string,
  listModels: () => Promise<ModelInfo[]>,
  extra?: Partial<PluginHandle>,
): PluginHandle {
  return {
    manifest: {
      id,
      version: "0.1.0",
      protocolVersion: 1,
      server: "dist/server.js",
      permissions: ["network"],
      contributes: {
        providers: [providerId],
        ...(extra?.manifest?.contributes ?? {}),
      },
      ...(extra?.manifest ?? {}),
    },
    state: "active",
    error: null,
    provider: {
      listModels,
      stream: async function* (): AsyncIterable<ProviderEvent> {
        yield { type: "status", text: "Loading local model" };
        yield { type: "text", text: "ok" };
        yield { type: "done", finishReason: "stop", usage: null };
      },
      ...(extra?.provider ?? {}),
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "" }),
    callRpc: extra?.callRpc ?? (async () => ({})),
    stop: async () => {},
  };
}

async function createHarness(setupPlugins: (plugins: PluginRegistry) => void) {
  const home = mkdtempSync(join(tmpdir(), "apollo-model-catalog-"));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  setupPlugins(plugins);
  plugins.toolPolicy = config.toolPolicy;
  plugins.memoryEnabled = config.memoryEnabled;
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const connId = store.listConnections()[0]!.id;
  const agent = new Agent({
    store,
    plugins,
    runnerFor: () => ({
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }),
      readFile: async () => ({ text: "", truncated: false }),
      writeFile: async () => {},
      stat: async () => ({ kind: "dir" as const, size: 0, mtimeMs: 0 }),
      listDir: async () => [],
      home: async () => "/home/u",
    }),
    modelRoles: () => config.modelRoles,
    defaultAgentRole: () => config.defaultAgentRole,
  });
  const attachments = new AttachmentStore(home, store.db);
  const server = await startServer({ store, plugins, connections, agent, config, serverVersion: "test", home, attachments }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params: unknown = {}) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const call = async <T = any>(method: string, params: unknown = {}): Promise<T> => {
    const r = await raw(method, params);
    if (r.error) throw Object.assign(new Error(r.error.message), { code: (r.error.data as { code?: unknown } | undefined)?.code ?? r.error.code });
    return r.result as T;
  };
  await call("hello", { protocolVersion: PROTOCOL_VERSION });
  return {
    home,
    store,
    plugins,
    connections,
    connId,
    agent,
    config,
    server,
    call,
    raw,
    async close() {
      ws.close();
      await server.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("ModelCatalog & RPC caching", () => {
  it("serves warm calls immediately without calling providers", async () => {
    let calls = 0;
    const h = await createHarness((plugins) => {
      plugins.add(
        makeProviderHandle("fake-remote", "fake", async () => {
          calls++;
          return [
            { id: "fake/alpha", provider: "fake", displayName: "Alpha", contextWindow: 128_000, thinkingLevels: ["low", "high"] },
          ];
        }),
      );
    });
    try {
      const first = await h.call<{ models: ModelInfo[]; default: string | null }>("models/list");
      assert.equal(calls, 1);
      assert.equal(first.models.length, 1);
      assert.equal(first.models[0]?.id, "fake/alpha");

      const t0 = performance.now();
      const second = await h.call<{ models: ModelInfo[]; default: string | null }>("models/list");
      const warmMs = performance.now() - t0;
      assert.equal(calls, 1, "warm call must not invoke provider.listModels()");
      assert.deepEqual(second, first);
      assert.ok(warmMs < 50, `expected warm models/list < 50ms, got ${warmMs.toFixed(2)}ms`);
    } finally {
      await h.close();
    }
  });

  it("serves stale immediately on TTL expiry and refreshes in the background (stale-while-revalidate)", async () => {
    let clock = 1_000;
    let calls = 0;
    let currentModels: ModelInfo[] = [{ id: "fake/v1", provider: "fake", displayName: "V1", contextWindow: 64_000 }];
    let releaseRefresh: (() => void) | null = null;

    const h = await createHarness((plugins) => {
      plugins.modelCatalog.configure({ ttlMs: 600_000, now: () => clock });
      plugins.add(
        makeProviderHandle("fake-remote", "fake", async () => {
          calls++;
          if (calls === 2) {
            await new Promise<void>((r) => {
              releaseRefresh = r;
            });
          }
          return currentModels;
        }),
      );
    });
    try {
      const initial = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.equal(calls, 1);
      assert.deepEqual(initial.models.map((m) => m.id), ["fake/v1"]);

      // Advance past the 10-minute TTL and change what the provider will return on refresh.
      clock += 600_001;
      currentModels = [{ id: "fake/v2", provider: "fake", displayName: "V2", contextWindow: 64_000 }];

      // Stale-while-revalidate returns the cached v1 immediately while starting the background refresh.
      const stale = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(stale.models.map((m) => m.id), ["fake/v1"]);
      assert.equal(calls, 2);

      const statusDuring = await h.call<{ refreshing: boolean }>("models/status");
      assert.equal(statusDuring.refreshing, true);

      releaseRefresh!();
      await new Promise((r) => setTimeout(r, 20));

      const fresh = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(fresh.models.map((m) => m.id), ["fake/v2"]);
      assert.equal(calls, 2, "subsequent warm call uses refreshed snapshot");
    } finally {
      await h.close();
    }
  });

  it("coalesces concurrent cold and stale callers into a single in-flight refresh", async () => {
    let clock = 1_000;
    let calls = 0;
    const h = await createHarness((plugins) => {
      plugins.modelCatalog.configure({ ttlMs: 600_000, now: () => clock });
      plugins.add(
        makeProviderHandle("fake-remote", "fake", async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 30));
          return [{ id: `fake/m${calls}`, provider: "fake", displayName: "M", contextWindow: 32_000 }];
        }),
      );
    });
    try {
      // 5 concurrent cold calls must share 1 provider sweep.
      const coldResults = await Promise.all(Array.from({ length: 5 }, () => h.call<{ models: ModelInfo[] }>("models/list")));
      assert.equal(calls, 1);
      for (const r of coldResults) assert.deepEqual(r.models.map((m) => m.id), ["fake/m1"]);

      // Advance past TTL: 5 concurrent stale calls must all return m1 immediately and share 1 background sweep.
      clock += 600_005;
      const staleResults = await Promise.all(Array.from({ length: 5 }, () => h.call<{ models: ModelInfo[] }>("models/list")));
      for (const r of staleResults) assert.deepEqual(r.models.map((m) => m.id), ["fake/m1"]);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(calls, 2, "concurrent stale callers must share a single background refresh");

      const afterSwr = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(afterSwr.models.map((m) => m.id), ["fake/m2"]);
    } finally {
      await h.close();
    }
  });

  it("cuts off a hanging provider at the per-provider timeout, preserves last-good models, and answers within the bound", async () => {
    let slowHang = false;
    const h = await createHarness((plugins) => {
      plugins.modelCatalog.configure({ timeoutMs: 80 });
      plugins.add(
        makeProviderHandle("fast-plugin", "fast", async () => [
          { id: "fast/one", provider: "fast", displayName: "Fast One", contextWindow: 100_000 },
        ]),
      );
      plugins.add(
        makeProviderHandle("slow-plugin", "slow", async () => {
          if (slowHang) return new Promise<ModelInfo[]>(() => {});
          return [{ id: "slow/one", provider: "slow", displayName: "Slow One", contextWindow: 100_000 }];
        }),
      );
    });
    try {
      // Cold start where slow-plugin hangs right away: yields fast/one within timeout bound.
      slowHang = true;
      const t0 = performance.now();
      const cold = await h.call<{ models: ModelInfo[] }>("models/list");
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 400, `cold start with hanging provider took ${elapsed.toFixed(1)}ms`);
      assert.deepEqual(cold.models.map((m) => m.id), ["fast/one"]);
      const status1 = await h.call<{ failedProviders: string[] }>("models/status");
      assert.deepEqual(status1.failedProviders, ["slow-plugin"]);

      // Now slow-plugin recovers on models/refresh, populating lastGood.
      slowHang = false;
      const recovered = await h.call<{ models: ModelInfo[] }>("models/refresh");
      assert.deepEqual(recovered.models.map((m) => m.id), ["fast/one", "slow/one"]);
      const status2 = await h.call<{ failedProviders: string[] }>("models/status");
      assert.deepEqual(status2.failedProviders, []);

      // If slow-plugin hangs again on a subsequent refresh, its last-good list is preserved!
      slowHang = true;
      const fallback = await h.call<{ models: ModelInfo[] }>("models/refresh");
      assert.deepEqual(fallback.models.map((m) => m.id), ["fast/one", "slow/one"]);
      const status3 = await h.call<{ failedProviders: string[] }>("models/status");
      assert.deepEqual(status3.failedProviders, ["slow-plugin"]);
    } finally {
      await h.close();
    }
  });

  it("forces refresh on models/refresh and invalidates on auth, custom API, and settings changes while honoring plugins.settled()", async () => {
    let calls = 0;
    let authed = false;
    let customModels: ModelInfo[] = [];
    const h = await createHarness((plugins) => {
      plugins.add(
        makeProviderHandle(
          "model-openrouter",
          "openrouter",
          async () => {
            calls++;
            return authed ? [{ id: "openrouter/gpt-5", provider: "openrouter", displayName: "GPT-5", contextWindow: 128_000 }] : [];
          },
          {
            manifest: {
              id: "model-openrouter",
              version: "0.1.0",
              protocolVersion: 1,
              server: "",
              permissions: ["network"],
              settingsSchema: { type: "object", properties: { region: { type: "string" } } },
              contributes: { providers: ["openrouter"] },
            },
            callRpc: async (method) => {
              if (method === "auth/key") {
                authed = true;
                return { ok: true };
              }
              if (method === "auth/logout") {
                authed = false;
                return { ok: true };
              }
              return {};
            },
          },
        ),
      );
      plugins.add(
        makeProviderHandle(
          "model-litellm",
          "custom-11111111-1111-1111-1111-111111111111",
          async () => customModels,
          {
            manifest: {
              id: "model-litellm",
              version: "0.1.0",
              protocolVersion: 1,
              server: "",
              permissions: ["network"],
              contributes: { providers: ["custom-11111111-1111-1111-1111-111111111111"] },
            },
            callRpc: async (method) => {
              if (method === "connections/save") {
                customModels = [
                  {
                    id: "custom-11111111-1111-1111-1111-111111111111/llama",
                    provider: "custom-11111111-1111-1111-1111-111111111111",
                    displayName: "Llama",
                    contextWindow: 32_000,
                  },
                ];
                return { ok: true };
              }
              if (method === "connections/list") return { connections: [] };
              return {};
            },
          },
        ),
      );
    });
    try {
      const empty = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(empty.models, []);
      assert.equal(calls, 1);

      // Auth key RPC invalidates cache so next models/list sees the new models immediately.
      await h.call("plugin/model-openrouter/auth/key", { key: "sk-test" });
      const afterAuth = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(afterAuth.models.map((m) => m.id), ["openrouter/gpt-5"]);
      assert.equal(calls, 2);

      // Custom API save RPC invalidates model-litellm.
      await h.call("plugin/model-litellm/connections/save", { name: "Test" });
      const afterCustom = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(afterCustom.models.map((m) => m.id), [
        "openrouter/gpt-5",
        "custom-11111111-1111-1111-1111-111111111111/llama",
      ]);

      // Explicit models/refresh forces a fresh query even while warm.
      await h.call("models/refresh");
      assert.equal(calls, 4);

      // Honoring plugins.settled(): holding plugins delays models/list until the hold releases.
      const release = h.plugins.hold();
      let settledResolved = false;
      const listPromise = h.call<{ models: ModelInfo[] }>("models/list").then((r) => {
        settledResolved = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(settledResolved, false, "models/list must wait for plugins.settled()");
      release();
      await listPromise;
      assert.equal(settledResolved, true);
    } finally {
      await h.close();
    }
  });

  it("uses the warm cache for fallback/model validation and does a single bounded refresh on a cold miss before rejecting unknown ids", async () => {
    let calls = 0;
    let offerExtra = false;
    const h = await createHarness((plugins) => {
      plugins.add(
        makeProviderHandle("fake-remote", "fake", async () => {
          calls++;
          const base: ModelInfo[] = [
            { id: "fake/primary", provider: "fake", displayName: "Primary", contextWindow: 128_000, thinkingLevels: ["low", "high"] },
            { id: "fake/fb1", provider: "fake", displayName: "FB1", contextWindow: 128_000, thinkingLevels: ["low", "high"] },
            { id: "fake/fb2", provider: "fake", displayName: "FB2", contextWindow: 128_000, thinkingLevels: ["low", "high"] },
          ];
          if (offerExtra) base.push({ id: "fake/late", provider: "fake", displayName: "Late", contextWindow: 128_000 });
          return base;
        }),
      );
    });
    try {
      // Warm up the cache.
      await h.call("models/list");
      assert.equal(calls, 1);

      const { thread } = await h.call<{ thread: { id: string } }>("thread/create", {
        connectionId: h.connId,
        projectRoot: null,
        model: "fake/primary",
      });

      // Warm validation of a 2-entry fallback chain must not call provider.listModels() at all.
      const t0 = performance.now();
      await h.call("thread/update", {
        threadId: thread.id,
        fallbackChain_v1: [{ model: "fake/fb1", thinking: "low" }, { model: "fake/fb2", thinking: "high" }],
      });
      const updateMs = performance.now() - t0;
      assert.equal(calls, 1, "warm fallback validation must not call provider.listModels()");
      assert.ok(updateMs < 50, `expected warm thread/update < 50ms, got ${updateMs.toFixed(2)}ms`);

      // Unknown model id on a warm cache is rejected immediately without calling providers.
      await assert.rejects(
        () =>
          h.call("thread/update", {
            threadId: thread.id,
            fallbackChain_v1: [{ model: "fake/does-not-exist" }],
          }),
        /model is not in the active provider catalog/,
      );
      assert.equal(calls, 1, "warm rejection of unknown id must not re-query providers");

      // If the cache is invalidated (cold) and a newly available model is validated, it does a single bounded refresh and succeeds.
      offerExtra = true;
      h.plugins.modelCatalog.invalidate();
      await h.call("thread/update", {
        threadId: thread.id,
        fallbackChain_v1: [{ model: "fake/late" }],
      });
      assert.equal(calls, 2, "cold cache miss performs a single bounded refresh");
    } finally {
      await h.close();
    }
  });

  it("splits the local Ollama slice with its own TTL/short timeout and invalidates only the local slice on local model load/unload", async () => {
    let clock = 1_000;
    let remoteCalls = 0;
    let localCalls = 0;
    let localMode: "ok" | "hang" | "dead" = "ok";
    let localModels: ModelInfo[] = [
      { id: "ollama/qwen:7b", provider: "ollama", displayName: "qwen:7b", contextWindow: 32_000 },
    ];

    const h = await createHarness((plugins) => {
      plugins.modelCatalog.configure({
        ttlMs: 600_000,
        timeoutMs: 500,
        localTtlMs: 60_000,
        localTimeoutMs: 50,
        now: () => clock,
      });
      plugins.add(
        makeProviderHandle("remote-plugin", "remote", async () => {
          remoteCalls++;
          return [{ id: "remote/pro", provider: "remote", displayName: "Remote Pro", contextWindow: 200_000 }];
        }),
      );
      plugins.add(
        makeProviderHandle("model-ollama", "ollama", async () => {
          localCalls++;
          if (localMode === "hang") return new Promise<ModelInfo[]>(() => {});
          if (localMode === "dead") throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
          return localModels;
        }),
      );
    });
    try {
      // 1. Cold start with a dead local provider does not fail the call and returns remote models immediately.
      localMode = "dead";
      const deadStart = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(deadStart.models.map((m) => m.id), ["remote/pro"]);
      assert.equal(remoteCalls, 1);
      assert.equal(localCalls, 1);

      // 2. Cold start with a hanging local provider cuts off at the short localTimeoutMs (50ms), well below remoteTimeoutMs (500ms).
      localMode = "hang";
      h.plugins.modelCatalog.invalidate();
      const t0 = performance.now();
      const hangStart = await h.call<{ models: ModelInfo[] }>("models/list");
      const hangElapsed = performance.now() - t0;
      assert.ok(hangElapsed < 250, `hanging local slice must cut off at localTimeoutMs, took ${hangElapsed.toFixed(1)}ms`);
      assert.deepEqual(hangStart.models.map((m) => m.id), ["remote/pro"]);

      // 3. Bring local provider up and refresh.
      localMode = "ok";
      const both = await h.call<{ models: ModelInfo[] }>("models/refresh");
      assert.deepEqual(both.models.map((m) => m.id), ["remote/pro", "ollama/qwen:7b"]);
      const remoteCallsBefore = remoteCalls;
      const localCallsBefore = localCalls;

      // 4. Advance 61s (past the 60s local TTL, well within the 10-min remote TTL):
      // stale-while-revalidate refreshes ONLY the local slice, never calling the remote provider.
      clock += 61_000;
      localModels = [
        { id: "ollama/qwen:7b", provider: "ollama", displayName: "qwen:7b", contextWindow: 32_000 },
        { id: "ollama/flint:12b", provider: "ollama", displayName: "flint:12b", contextWindow: 64_000 },
      ];
      const swr = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(swr.models.map((m) => m.id), ["remote/pro", "ollama/qwen:7b"]);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(remoteCalls, remoteCallsBefore, "60s local SWR must not re-query 10-min remote slice");
      assert.equal(localCalls, localCallsBefore + 1);
      const afterLocalSwr = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.deepEqual(afterLocalSwr.models.map((m) => m.id), ["remote/pro", "ollama/qwen:7b", "ollama/flint:12b"]);

      // 5. Loading/starting a local model turn invalidates the local slice immediately without waiting for the 60s TTL
      // and without invalidating the remote slice.
      localModels = [
        ...localModels,
        { id: "ollama/just-loaded:latest", provider: "ollama", displayName: "just-loaded", contextWindow: 32_000 },
      ];
      const { thread } = await h.call<{ thread: { id: string } }>("thread/create", {
        connectionId: h.connId,
        projectRoot: null,
        model: "ollama/qwen:7b",
      });
      await h.call("thread/prompt", { threadId: thread.id, text: "hello local" });
      await new Promise((r) => setTimeout(r, 30));

      const afterLoad = await h.call<{ models: ModelInfo[] }>("models/list");
      assert.ok(
        afterLoad.models.some((m) => m.id === "ollama/just-loaded:latest"),
        "loading a local model must invalidate the local slice so new models appear without waiting for TTL",
      );
      assert.equal(remoteCalls, remoteCallsBefore, "local model load invalidation must not re-query remote providers");
    } finally {
      await h.close();
    }
  });
});
