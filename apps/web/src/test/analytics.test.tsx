// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { AnalyticsRange, UsageAnalytics, UsageTotals } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { estimate, estimateCoverage, estimateParts, spendTile, money, plural, priceCoverage, pricedShare, reconcile, requestNote, share } from "../views/Analytics";
import { tokenCount } from "../views/common";
import { Settings } from "../views/Settings";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.replaceChildren(); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const totals = (over: Partial<UsageTotals> = {}): UsageTotals => ({
  requests: 1, requestsWithUsage: 1, requestsWithoutUsage: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
  costUsd: null, requestsWithCost: 0, requestsWithoutCost: 1, ...over,
});

const report = (range: AnalyticsRange, over: Partial<UsageAnalytics> = {}): UsageAnalytics => ({
  range, since: null, generatedAt: Date.now(),
  ...totals({ requests: 3, requestsWithUsage: 2, requestsWithoutUsage: 1, inputTokens: 1_500, outputTokens: 250, cacheReadTokens: 600, costUsd: 0.25, requestsWithCost: 1, requestsWithoutCost: 2 }),
  models: [
    { model: "claude/opus", provider: "claude", ...totals({ requests: 2, requestsWithUsage: 2, inputTokens: 1_500, outputTokens: 250, cacheReadTokens: 600, costUsd: 0.25, requestsWithCost: 1, requestsWithoutCost: 1 }) },
    { model: "codex/gpt", provider: "codex", ...totals({ requests: 1, requestsWithUsage: 0, requestsWithoutUsage: 1 }) },
  ],
  days: [{ day: "2026-10-18", ...totals({ requests: 3, inputTokens: 1_500, outputTokens: 250, cacheReadTokens: 600, costUsd: 0.25, requestsWithCost: 1, requestsWithoutCost: 2 }) }],
  sources: [
    { source: "chat", ...totals({ requests: 2, inputTokens: 1_400, outputTokens: 240 }) },
    { source: "compaction", ...totals({ requests: 1, inputTokens: 100, outputTokens: 10 }) },
  ],
  ...over,
});

async function open(handler: (range: AnalyticsRange) => Promise<UsageAnalytics>, status: unknown = {}) {
  const ranges: string[] = [];
  const call = (async (method: string, params: unknown) => {
    if (method === "usage/status") return status;
    if (method === "settings/get") return { settings: { disabledPlugins: [], defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], pluginSettings: {}, notificationsEnabled: true }, plugins: [], skills: [], rules: [], tools: [], mcpServers: [] };
    if (method === "claude/key/status") return { configured: false };
    if (method === "usage/analytics") {
      const { range } = params as { range: AnalyticsRange };
      ranges.push(range);
      return handler(range);
    }
    return {};
  }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><Settings current={{ coreUrl: "ws://127.0.0.1:7345/rpc", token: "secret-token" }} onSaved={() => {}} onClose={() => {}} /></AppContext>));
  await flush();
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Analytics")!.click());
  await flush();
  await flush();
  return { el, ranges, pick: async (label: string) => { await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".analytics-ranges button")].find((b) => b.textContent === label)!.click()); await flush(); } };
}

it("shows ledger totals by model, request kind and day, with partial prices marked", async () => {
  const { el, ranges } = await open(async (range) => report(range));
  expect(ranges).toEqual(["7d"]);
  const opus = [...el.querySelectorAll(".analytics-model")].find((m) => m.textContent!.includes("Claude Opus"))!;
  expect(opus.querySelector("strong")!.textContent).toBe("2K");
  expect(opus.textContent).toContain("2 requests");
  expect(opus.textContent).toContain("$0.2500 from 1 of 2 priced");
  const codex = [...el.querySelectorAll(".analytics-model")].find((m) => m.textContent!.includes("1 request"))!;
  expect(codex.textContent).toContain("1 without tokens");
  expect(codex.textContent).not.toContain("$");
  expect(el.textContent).toContain("Compaction");
  expect(el.textContent).toContain("40% of input");
  expect(el.querySelector('[aria-label="Days"]')!.textContent).toContain("$0.2500 from 1 of 3 priced");
  expect(el.textContent).not.toContain("secret-token");
});

it("never shows the previous range's numbers under a newly selected range", async () => {
  let release!: (r: UsageAnalytics) => void;
  const { el, pick } = await open((range) => range === "7d" ? Promise.resolve(report(range)) : new Promise((r) => { release = r; }));
  expect(el.querySelector(".analytics-stats")).not.toBeNull();
  await pick("30 days");
  expect(el.querySelector(".analytics-stats")).toBeNull();
  expect(el.textContent).toContain("Checking…");
  expect(el.querySelector(".analytics")!.getAttribute("aria-busy")).toBe("true");
  await act(async () => release(report("30d", { requests: 0, models: [], days: [], sources: [] })));
  await flush();
  expect(el.textContent).toContain("No model requests recorded in this range.");
});

it("shows the core's error and recovers on refresh", async () => {
  let fail = true;
  const { el } = await open(async (range) => { if (fail) throw new RpcError("owner authentication required", "unauthorized"); return report(range); });
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("owner authentication required");
  fail = false;
  await act(async () => el.querySelector<HTMLButtonElement>(".analytics-refresh")!.click());
  await flush();
  expect(el.querySelector('[role="alert"]')).toBeNull();
  expect(el.querySelector(".analytics-stats")).not.toBeNull();
});

it("formats prices, shares and counts without misleading rounding", () => {
  expect(money(99.996)).toBe("$100");
  expect(money(100)).toBe("$100");
  expect(money(12.345)).toBe("$12.35");
  expect(money(0.00001)).toBe("<$0.0001");
  expect(money(0)).toBe("$0.0000");
  expect(share(996, 10_000)).toBe("10%");
  expect(share(5, 100)).toBe("5%");
  expect(share(150, 100)).toBe("100%");
  expect(share(1, 0)).toBe("0%");
  expect(plural(1, "request")).toBe("1 request");
  expect(plural(2, "request")).toBe("2 requests");
});

it("labels a partial price as reported coverage, never as a bill or as $0 for unpriced requests", async () => {
  const { el } = await open(async (range) => report(range, { requests: 3_439, requestsWithoutUsage: 370, requestsWithCost: 318, requestsWithoutCost: 3_121, costUsd: 2.79, modelCalls: 1_450, requestsWithModelCalls: 120 }));
  const stats = el.querySelector(".analytics-stats")!;
  expect(stats.textContent).not.toContain("Reported cost");
  expect(stats.textContent).toContain("Reported price$2.79318 of 3,439 requests priced · 3,121 unpriced, not $0");
  expect(stats.textContent).toContain("370 without tokens · 120 requests made 1,450 model calls");
  expect(el.querySelector(".usage-lead")!.textContent).toContain("not your bill");
  const codex = [...el.querySelectorAll(".analytics-model")].find((m) => m.textContent!.includes("1 request"))!;
  expect(codex.textContent).toContain("no price reported");
});

it("states price coverage and model calls only from what was reported", () => {
  expect(priceCoverage(totals({ requests: 2, requestsWithCost: 2, requestsWithoutCost: 0, costUsd: 0.5 }))).toBeUndefined();
  expect(priceCoverage(totals({ requests: 2, requestsWithCost: 0, requestsWithoutCost: 2 }))).toBe("No request reported a price");
  expect(requestNote(totals())).toBeUndefined();
  // An older core sends no model-call counts.
  expect(requestNote(totals({ requestsWithoutUsage: 1 }))).toBe("1 without tokens");
  // Why they have none, when the core says.
  expect(requestNote(totals({ requests: 9, requestsWithoutUsage: 6, requestsWithoutUsageCutOff: 2, requestsWithoutUsageFailed: 3 }))).toBe("6 without tokens (2 cut off, 3 failed or refused, 1 not reported)");
  expect(requestNote(totals({ requests: 4, requestsWithoutUsage: 4, requestsWithoutUsageCutOff: 0, requestsWithoutUsageFailed: 4 }))).toBe("4 without tokens (4 failed or refused)");
  expect(requestNote(totals({ modelCalls: 3, requestsWithModelCalls: 1 }))).toBe("1 request made 3 model calls");
});

it("shows the API-equivalent estimate apart from reported price, with its gaps, rate cards and chats", async () => {
  const { el } = await open(async (range) => report(range, {
    apiEstimateUsd: 812.4, requestsEstimated: 1, cacheWriteTokens: 2_000_000, requestsWithCacheWrite: 1,
    estimateGaps: [{ gap: "not_recorded", requests: 2_900 }, { gap: "cache_write_lifetime", requests: 139 }],
    rateCards: [{ id: "anthropic-api-2026-10-24", label: "Claude API list prices", sources: ["https://platform.claude.com/docs/en/about-claude/pricing"], retrieved: "2026-10-24", scope: "Standard speed." }],
    chats: [
      { threadId: "c1", title: "Harness edits", parentThreadId: null, ...totals({ requests: 2, inputTokens: 1_000, outputTokens: 10, apiEstimateUsd: 1.5, requestsEstimated: 2 }) },
      { threadId: "a1", title: "Scan", parentThreadId: "c1", ...totals({ requests: 1, inputTokens: 500 }) },
      { threadId: "gone", title: null, parentThreadId: null, ...totals({ requests: 1, inputTokens: 100 }) },
    ],
  }));
  const stats = el.querySelector(".analytics-stats")!.textContent!;
  expect(stats).toContain("API-equivalent estimate$8121 of 3 requests priced · 2 not estimated, not $0");
  expect(stats).toContain("Reported by 1 of 3 requests");
  expect(stats).toContain("Reported price$0.2500");
  const section = el.querySelector('[aria-label="API-equivalent estimate"]')!.textContent!;
  expect(section).toContain("not a bill and not what a subscription costs");
  expect(section).toContain("Recorded before Apollo kept per-call detail");
  expect(section).toContain("Cache-write lifetime not reported");
  expect(section).toContain("Read 2026-10-24 from platform.claude.com");
  const chats = el.querySelector('[aria-label="Chats"]')!.textContent!;
  expect(chats).toContain("Harness edits");
  expect(chats).toContain("$1.50 API-equivalent");
  expect(chats).toContain("Agent · 1 request");
  expect(chats).toContain("Deleted chat");
});

it("states estimate coverage without implying $0, and says when a core sends no estimates", () => {
  expect(estimateCoverage(totals({ requests: 3 }))).toBe("Not available from this core");
  expect(estimateCoverage(totals({ requests: 3, requestsEstimated: 0, apiEstimateUsd: null }))).toBe("No request could be priced exactly");
  expect(estimateCoverage(totals({ requests: 3, requestsEstimated: 1, apiEstimateUsd: 0.1 }))).toBe("1 of 3 requests priced · 2 not estimated, not $0");
  expect(estimate(totals({ requests: 3, requestsEstimated: 1, apiEstimateUsd: 0.1 }))).toBe("$0.1000 API-equivalent from 1 of 3");
  expect(estimate(totals())).toBe("");
});

it("reads billions as billions, never thousands of millions", () => {
  expect(tokenCount(4_127_500_000)).toBe("4.13B");
  expect(tokenCount(2_182_200_000)).toBe("2.18B");
  expect(tokenCount(16_487_500_000)).toBe("16.5B");
  expect(tokenCount(123_400_000_000)).toBe("123B");
  expect(tokenCount(945_200_000)).toBe("945.2M");
  expect(tokenCount(999_960_000)).toBe("1B");
  expect(tokenCount(999_600)).toBe("1M");
  expect(tokenCount(1_048_576)).toBe("1M");
  expect(tokenCount(14_900_000)).toBe("14.9M");
  expect(tokenCount(200_000)).toBe("200K");
  expect(tokenCount(512)).toBe("512");
});

it("splits the estimate into likely spend on pay-per-use keys and subscriptions' API equivalent, with coverage over requests that used tokens", () => {
  const mixed = totals({ requests: 10, requestsWithUsage: 8, requestsWithoutUsage: 2, apiEstimateUsd: 12, requestsEstimated: 7, billedEstimateUsd: 2, requestsBilledEstimated: 4, requestsRecovered: 3 });
  expect(estimateParts(mixed)).toEqual({ billed: 2, billedRequests: 4, equivalent: 10, equivalentRequests: 3 });
  expect(estimate(mixed)).toBe("$2.00 likely charge + $10.00 API-equivalent from 7 of 10");
  expect(estimate(totals({ apiEstimateUsd: 0.5, requestsEstimated: 1, billedEstimateUsd: 0.5, requestsBilledEstimated: 1 }))).toBe("$0.5000 likely charge");
  expect(estimate(totals({ apiEstimateUsd: 0.5, requestsEstimated: 1, billedEstimateUsd: null, requestsBilledEstimated: 0 }))).toBe("$0.5000 API-equivalent");
  expect(estimateParts(totals({ apiEstimateUsd: 1, requestsEstimated: 1 }))).toBeNull();
  expect(pricedShare(mixed)).toEqual({ value: "88%", note: "7 of 8 requests that used tokens · 2 used none · 3 recovered from logs" });
  expect(pricedShare(totals())).toBeNull();
  expect(reconcile(40.02, 36.57)).toBe("$36.57 of $40.02 (91%)");
});

it("shows likely spend, the API equivalent and coverage, and checks a provider's own spent figure", async () => {
  const { el } = await open(async (range) => report(range, {
    costUsd: null, requestsWithCost: 0, requestsWithoutCost: 3, inputTokens: 4_127_500_000,
    apiEstimateUsd: 1274.47, requestsEstimated: 2, billedEstimateUsd: 19.77, requestsBilledEstimated: 1, requestsRecovered: 0,
    models: [{ model: "custom-r/qwen4-35b-abliterated", provider: "custom-r", ...totals({ requests: 1, inputTokens: 945_200_000, apiEstimateUsd: 7.81, requestsEstimated: 1, billedEstimateUsd: 7.81, requestsBilledEstimated: 1 }) }],
    billedByProvider: [{ provider: "custom-r", usd: 36.57, requests: 7831, requestsWithUsage: 7776 }],
  }), { providers: [{ provider: "custom-r", plan: "pay-as-you-go", windows: [], resets: [], balance: { usd: 0.02, spentUsd: 40.02, label: "x" }, error: null }] });
  await flush();
  const stats = el.querySelector(".analytics-stats")!.textContent!;
  expect(stats).toContain("Input processed4.13B");
  expect(stats).toContain("Likely spend$19.77$19.77 from 1 request on your keys · subscriptions not included");
  expect(stats).toContain("API-equivalent$1,255Subscriptions at API list prices, not a bill · 1 request");
  expect(stats).toContain("Priced100%2 of 2 requests that used tokens · 1 used none");
  expect(stats).not.toContain("Reported price");
  expect(el.querySelector(".analytics-model")!.textContent).toContain("$7.81 likely charge");
  const check = el.querySelector(".analytics-check")!.textContent!;
  expect(check).toContain("says this key has spent $40.02");
  expect(check).toContain("Apollo priced $36.57 of $40.02 (91%) from 7,776 requests");
});

it("adds pay-per-use requests, reported prices and providers' own records into likely spend, and says subscriptions are left out", () => {
  const base = report("all", { payPerUseUsd: 67.23, requestsPayPerUse: 19_719, billedEstimateUsd: 62.03, requestsBilledEstimated: 19_147 });
  expect(spendTile({ ...base, externalSpend: [{ provider: "fal", usd: 64.98, through: 0 }] }, (p) => p)).toEqual({ value: "$132", note: "$67.23 from 19,719 requests on your keys + $64.98 fal by its own records · subscriptions not included" });
  expect(spendTile({ ...base, externalSpend: [] }, (p) => p).value).toBe("$67.23");
  expect(spendTile(report("7d", { payPerUseUsd: null, requestsPayPerUse: 0, externalSpend: [] }), (p) => p)).toEqual({ value: "—", note: "No pay-per-use spending in this range" });
});
