import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelCallUsage } from "@apollo/plugin-sdk";
import { deepseekPeak, priceCall, priceTotals, RATE_CARDS, usageDetail } from "../api-prices.js";

const AT = Date.parse("2026-10-24T12:00:00.000Z");
const near = (actual: unknown, expected: number) => {
  assert.equal(typeof actual, "number");
  assert.ok(Math.abs((actual as number) - expected) < 1e-12, `${String(actual)} ≈ ${expected}`);
};
const usd = (c: ModelCallUsage, at = AT) => {
  const p = priceCall(c, at);
  return "usd" in p ? p.usd : p.gap;
};

const opus = (over: Partial<ModelCallUsage> = {}): ModelCallUsage => ({
  model: "claude-opus-5-5", inputTokens: 10_040, cacheReadTokens: 9_000, cacheWriteTokens: 1_000, cacheWriteByTtl: { "5m": 400, "1h": 600 },
  outputTokens: 2_000, serviceTier: "standard", region: "global", ...over,
});

test("Claude calls are priced per token class at the published list rates, with US-only routing at 1.1x", () => {
  // 40 ordinary x $4 + 400 5m-write x $5 + 600 1h-write x $8 + 9,000 hits x $0.20 + 2,000 output x $20, per million.
  near(usd(opus()), 48_760 / 1e6);
  near(usd(opus({ region: "us" })), (48_760 / 1e6) * 1.1);
  // Haiku 5.5 prices a call by its whole prompt: over 100,000 tokens pays the higher rates.
  near(usd({ model: "claude-haiku-5-5", inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000 }), 10_500 / 1e6);
  near(usd({ model: "claude-haiku-5-5", inputTokens: 150_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000 }), 77_500 / 1e6);
  // Pre-4.6 models are matched by alias or dated id.
  near(usd({ model: "claude-haiku-4-5-20251001", inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }), 1_000 / 1e6);
});

test("a Claude call is left unpriced, with its reason, whenever one input to its price is unknown", () => {
  assert.equal(usd(opus({ cacheWriteByTtl: undefined })), "cache_write_lifetime");
  assert.equal(usd(opus({ cacheWriteByTtl: { "5m": 1, "1h": 1 } })), "cache_write_lifetime", "a split that does not add up");
  assert.equal(usd(opus({ speed: "fast" })), "pricing_condition", "fast mode is not in the card");
  assert.equal(usd(opus({ serviceTier: "priority" })), "pricing_condition");
  assert.equal(usd(opus({ region: "eu" })), "pricing_condition");
  assert.equal(usd({ model: "claude-haiku-4-5", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, region: "us" }), "pricing_condition", "US-only routing is 4.6+ only");
  assert.equal(usd(opus({ model: "claude-opus-9" })), "model");
  assert.equal(usd(opus({ cacheReadTokens: 20_000 })), "incomplete", "parts larger than the prompt");
  assert.equal(usd(opus({ outputTokens: Number.NaN })), "incomplete");
});

const sol = (over: Partial<ModelCallUsage> = {}): ModelCallUsage => ({
  model: "gpt-6.1-sol", inputTokens: 100_000, cacheReadTokens: 90_000, cacheWriteTokens: 0, outputTokens: 5_000, reasoningTokens: 3_000, serviceTier: "default", ...over,
});

test("OpenAI calls are priced at standard rates, long context over 272K input, cache writes by lifetime", () => {
  // 10,000 ordinary x $2 + 90,000 cached x $0.10 + 5,000 output x $10 (reasoning is part of output, not added again).
  near(usd(sol()), 79_000 / 1e6);
  near(usd(sol({ inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 1_000 })), 1_215_000 / 1e6);
  near(usd(sol({ inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 500, cacheWriteByTtl: { "30m": 300, "12h": 200 }, outputTokens: 0 })), 2_750 / 1e6);
  // gpt-5.5 has no separate cache-write rate: writes cost ordinary input.
  near(usd({ model: "gpt-5.5", inputTokens: 1_000, cacheReadTokens: 500, cacheWriteTokens: 100, outputTokens: 100, serviceTier: "default" }), 5_750 / 1e6);
});

test("an OpenAI call without a known tier, write lifetime or still-valid rate is not priced", () => {
  assert.equal(usd(sol({ cacheWriteTokens: 500 })), "cache_write_lifetime", "Codex reports writes without their lifetime");
  assert.equal(usd(sol({ serviceTier: undefined })), "pricing_condition");
  assert.equal(usd(sol({ serviceTier: "priority" })), "pricing_condition");
  assert.equal(usd(sol({ cacheWriteTokens: undefined })), "incomplete");
  near(usd({ model: "gpt-5.4-mini", inputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, serviceTier: "default" }), 225_000 / 1e6);
  const promo = sol({ model: "gpt-5.6-sol" });
  near(usd(promo, Date.parse("2026-11-21T23:59:59.000Z")), (10_000 * 4 + 90_000 * 0.4 + 5_000 * 20) / 1e6);
  assert.equal(usd(promo, Date.parse("2026-11-22T00:00:00.000Z")), "rate_expired");
});

test("a request is estimated only when every call is priced, and says why not otherwise", () => {
  const both = usageDetail([opus(), opus({ cacheWriteTokens: 0, cacheWriteByTtl: { "5m": 0, "1h": 0 }, inputTokens: 9_040, reasoningTokens: 10 })], true, AT);
  near(both.apiEstimateUsd, 48_760 / 1e6 + (40 * 4 + 9_000 * 0.2 + 2_000 * 20) / 1e6);
  assert.deepEqual([both.cacheWriteTokens, both.reasoningTokens, both.upstreamModels, both.rateCards, both.estimateGap], [1_000, null, ["claude-opus-5-5"], ["anthropic-api-2026-12-10"], null]);
  const mixed = usageDetail([opus(), opus({ speed: "fast" })], true, AT);
  assert.deepEqual([mixed.apiEstimateUsd, mixed.rateCards, mixed.estimateGap], [null, [], "pricing_condition"], "never a partial sum");
  assert.equal(usageDetail(undefined, true, AT).estimateGap, "provider");
  assert.equal(usageDetail([], true, AT).estimateGap, "incomplete");
  assert.equal(usageDetail(undefined, false, AT).estimateGap, "no_usage");
  assert.deepEqual(RATE_CARDS.map((c) => [c.id, c.retrieved]), [
    ["anthropic-api-2026-12-10", "2026-12-10"], ["openai-api-2026-10-24", "2026-10-24"], ["deepseek-api-2026-12-10", "2026-12-10"],
    ["xai-api-2026-12-10", "2026-12-10"], ["gemini-api-2026-12-10", "2026-12-10"], ["anthropic-api-2026-10-24", "2026-10-24"],
  ], "earlier reads stay listed so older rows still name a card");
});

test("Claude Fable 5.2 and Mythos 5.2 are priced at their own list rates", () => {
  const fable = { model: "claude-fable-5-2", inputTokens: 101_000, cacheReadTokens: 90_000, cacheWriteTokens: 10_000, cacheWriteByTtl: { "5m": 0, "1h": 10_000 }, outputTokens: 2_000 };
  near(usd(fable), (1_000 * 8 + 10_000 * 16 + 90_000 * 0.2 + 2_000 * 40) / 1e6);
  near(usd({ ...fable, model: "claude-mythos-5-2" }), (1_000 * 8 + 10_000 * 16 + 90_000 * 0.2 + 2_000 * 40) / 1e6);
});

test("Gemini calls from Antigravity are priced at the Gemini API's flat rates", () => {
  near(usd({ model: "gemini-4-neon", inputTokens: 56_848, cacheReadTokens: 53_951, cacheWriteTokens: 0, outputTokens: 7_878 }), (2_897 * 3 + 53_951 * 0.15 + 7_878 * 15) / 1e6);
  near(usd({ model: "gemini-4-hydrogen", inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 }), 1.5);
});

test("request totals are priced where the price is linear; thresholds and peak hours only on a single call", () => {
  const t = (inputTokens: number | null, cacheReadTokens: number | null, outputTokens: number | null, modelCalls: number | null = null) => ({ inputTokens, cacheReadTokens, outputTokens, modelCalls });
  const tuesdayPeak = Date.parse("2026-12-08T02:30:00Z"), tuesdayOff = Date.parse("2026-12-08T05:00:00Z"), saturday = Date.parse("2026-12-05T02:30:00Z");
  const flash = (at: number) => priceTotals("deepseek/deepseek-flash", at, t(1_000_000, 900_000, 10_000));
  const peakUsd = (100_000 * 0.3 + 900_000 * 0.006 + 10_000 * 1.2) / 1e6;
  assert.deepEqual(flash(tuesdayPeak), { usd: peakUsd, card: "deepseek-api-2026-12-10", billed: true });
  near((flash(tuesdayOff) as { usd: number }).usd, peakUsd / 2);
  near((flash(saturday) as { usd: number }).usd, peakUsd / 2);
  assert.equal(deepseekPeak(Date.parse("2027-01-01T02:00:00Z")), false, "New Year's Day is a Chinese public holiday");
  assert.deepEqual(priceTotals("deepseek/deepseek-flash", Date.parse("2027-02-03T02:00:00Z"), t(10, 0, 1)), { gap: "rate_expired" }, "past the known holidays");
  assert.deepEqual(priceTotals("deepseek/deepseek-flash", tuesdayPeak, t(10, 0, 1, 3)), { gap: "pricing_condition" }, "peak hours need one call");
  const viaPlan = priceTotals("opencode-go/deepseek-v4.1-flash", tuesdayPeak, t(1_000_000, 900_000, 10_000));
  assert.equal("billed" in viaPlan && viaPlan.billed, false, "the same model on a subscription is an API equivalent, not a charge");
  const grok = (input: number) => priceTotals("grok/grok-4.7", tuesdayPeak, t(input, 0, 1_000));
  near((grok(199_999) as { usd: number }).usd, (199_999 * 2 + 1_000 * 6) / 1e6);
  near((grok(200_000) as { usd: number }).usd, (200_000 * 4 + 1_000 * 12) / 1e6);
  near((priceTotals("antigravity/gemini-4-neon-xhigh", tuesdayPeak, t(56_848, 53_951, 7_878, 5)) as { usd: number }).usd, (2_897 * 3 + 53_951 * 0.15 + 7_878 * 15) / 1e6);
  const host = [{ id: "custom-r-published-2026-12-10", provider: "custom-r", label: "R published prices", sources: [], retrieved: "2026-12-10", scope: "", models: { q: { input: 0.05, cached: 0.0075, output: 0.16 }, nocache: { input: 1, output: 2 } } }];
  assert.deepEqual(priceTotals("custom-r/q", tuesdayPeak, t(1_000_000, 0, 0), host), { usd: 0.05, card: "custom-r-published-2026-12-10", billed: true });
  assert.deepEqual(priceTotals("custom-r/nocache", tuesdayPeak, t(10, 5, 1), host), { gap: "incomplete" }, "a cache hit with no published cache price is not guessed");
  assert.deepEqual(priceTotals("custom-r/other", tuesdayPeak, t(10, 0, 1), host), { gap: "model" });
  assert.deepEqual(priceTotals("deepseek/deepseek-flash", tuesdayPeak, t(null, null, null)), { gap: "no_usage" });
  assert.deepEqual(priceTotals("deepseek/deepseek-flash", tuesdayPeak, t(10, 0, null)), { gap: "incomplete" });
  assert.deepEqual(priceTotals("claude/opus", tuesdayPeak, t(10, 0, 1)), { gap: "model" }, "cache-write lifetimes make Claude's price depend on each call");
});
