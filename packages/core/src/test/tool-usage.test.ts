// Model requests a tool made itself (image and video generation) reach the usage ledger under the calling chat.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const runner = {
  exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => "/home/u",
};

test("a tool's reported model requests are recorded once each as source tool, malformed ones skipped", async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const requests: ProviderRequest[] = [];
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "s.js", permissions: [], contributes: { providers: ["fake"], tools: [{ name: "fal_image_generate", description: "draw", tier: "read", inputSchema: { type: "object" } }] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
        requests.push(req);
        if (requests.length === 1) { yield { type: "tool_call", id: "c1", name: "fal_image_generate", arguments: "{}" }; yield { type: "done", finishReason: "tool_calls", usage: null }; return; }
        yield { type: "text", text: "Drawn." };
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 } };
      },
    },
    callTool: async () => ({
      output: "image: /x.png",
      usage: [
        { model: "fal/fal-ai/flux/schnell", startedAt: "2026-11-05T10:00:00.000Z", endedAt: "2026-11-05T10:00:04.000Z", error: null },
        { model: "openai/gpt-image-1", inputTokens: 40, outputTokens: 4160, costUsd: 0.17, error: "HTTP 500" },
        { model: "" }, "junk", null,
      ],
    }),
    callRpc: async () => null, stop: async () => {},
  } as unknown as PluginHandle);
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "th", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } });
  agent.prompt("th", "draw a fox");
  await agent.whenIdle("th");
  const rows = (store as unknown as { db: { prepare(sql: string): { all(): Record<string, unknown>[] } } }).db
    .prepare("SELECT source, model, provider, thread_id AS thread, input_tokens AS input, output_tokens AS output, cost_usd AS cost, error, started_at AS started FROM usage_ledger_v1 WHERE source = 'tool' ORDER BY model").all().map((r) => ({ ...r }));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { source: "tool", model: "fal/fal-ai/flux/schnell", provider: "fal", thread: "th", input: null, output: null, cost: null, error: null, started: "2026-11-05T10:00:00.000Z" });
  assert.deepEqual({ ...rows[1], started: undefined }, { source: "tool", model: "openai/gpt-image-1", provider: "openai", thread: "th", input: 40, output: 4160, cost: 0.17, error: "HTTP 500", started: undefined });
  const a = store.usageAnalytics("all");
  assert.equal(a.sources.find((s) => s.source === "tool")?.requests, 2);
  assert.equal(a.sources.find((s) => s.source === "chat")?.requests, 2);
  await agent.shutdown();
});
