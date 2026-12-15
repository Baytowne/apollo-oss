import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "@apollo/protocol";
import { publishedPrices, refreshHostPrices } from "../host-prices.js";
import { Store } from "../store.js";

const model = (id: string, provider: string, catalog?: ModelInfo["catalog_v1"]): ModelInfo => ({ id, provider, contextWindow: null, ...(catalog ? { catalog_v1: catalog } : {}) }) as ModelInfo;

test("a custom API's published prices are read per model; a model without both prices is left out", () => {
  const models = [
    model("custom-r/q", "custom-r", { provider: "custom-r", inputPerMTok: 0.05, outputPerMTok: 0.16, cachedInputPerMTok: 0.0075 }),
    model("custom-r/no-cache-price", "custom-r", { provider: "custom-r", inputPerMTok: 1, outputPerMTok: 2 }),
    model("custom-r/no-output", "custom-r", { provider: "custom-r", inputPerMTok: 1 }),
    model("custom-r/bare", "custom-r"),
    model("custom-x/q", "custom-x", { provider: "custom-x", inputPerMTok: 9, outputPerMTok: 9 }),
  ];
  assert.deepEqual(publishedPrices("custom-r", models), { q: { input: 0.05, output: 0.16, cached: 0.0075 }, "no-cache-price": { input: 1, output: 2 } });
});

test("refreshing stores each host's prices and prices the rows they now cover; a failed read still re-prices", async () => {
  const store = new Store(":memory:");
  store.recordUsage({ id: "a", threadId: null, source: "chat", model: "custom-r/q", startedAt: "2026-12-08T02:00:00Z", endedAt: null, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 });
  const sources = {
    connections: async () => [{ id: "custom-r", name: "R", baseUrl: "https://r.example/v1/" }],
    models: async () => [model("custom-r/q", "custom-r", { provider: "custom-r", inputPerMTok: 0.05, outputPerMTok: 0.16, cachedInputPerMTok: 0.0075 })],
  };
  assert.equal(await refreshHostPrices(store, sources), 1);
  assert.deepEqual(store.hostPriceCards().map((c) => [c.provider, c.sources]), [["custom-r", ["https://r.example/v1/models"]]]);
  assert.equal(store.usageAnalytics("all").billedEstimateUsd, 0.05);
  assert.equal(await refreshHostPrices(store, null), 0);
  store.close();
});
