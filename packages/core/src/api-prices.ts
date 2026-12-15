import type { ModelCallUsage } from "@apollo/plugin-sdk";
import type { EstimateGap, RateCard, UsageDetail } from "@apollo/protocol";

/**
 * API-equivalent estimates: each model call priced at its provider's published API list rates, copied from the official
 * pricing pages on the date in its rate card. This is what the same calls would cost on the pay-as-you-go API, not what
 * a subscription bills: OpenAI states that API prices do not estimate included Codex usage, and Claude Code calls its own
 * session cost figure an estimate for API users. A call is priced only when every input to its price is known; anything
 * else leaves the whole request unestimated with a reason, never a guessed rate and never $0.
 *
 * To update: re-read the sources, change the rates and `retrieved`, and give the card a new id so rows estimated
 * earlier keep naming the card they used.
 */

/** USD per million tokens. */
interface AnthropicRates {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
}

interface AnthropicModel extends AnthropicRates {
  /** Claude 4.6 and later: `inference_geo: "us"` multiplies every rate by 1.1. Earlier models reject the parameter. */
  usRegion: boolean;
  /** Claude Haiku 5.5: a call whose whole prompt is over this many tokens pays `over` instead. */
  longPrompt?: { over: number; rates: AnthropicRates };
}

/** USD per million tokens; cache writes are total write rates, not surcharges. */
interface OpenAiRates {
  input: number;
  cached: number;
  output: number;
  /** By minimum cache lifetime. Absent: the model charges no separate cache-write rate (writes cost ordinary input). */
  write?: { "30m": number; "12h": number };
}

interface OpenAiModel extends OpenAiRates {
  /** Over 272K input tokens in one call. Absent: the page lists one price for every prompt length. */
  long?: OpenAiRates;
  /** The published price's stated validity ends here (ISO time, exclusive). */
  until?: string;
}

/** The Oct 24 read, kept so rows estimated with it still name a card the client can show. */
const ANTHROPIC_CARD_2026_10_24: RateCard = {
  id: "anthropic-api-2026-10-24",
  label: "Claude API list prices",
  sources: ["https://platform.claude.com/docs/en/about-claude/pricing", "https://platform.claude.com/docs/en/about-claude/models/overview"],
  retrieved: "2026-10-24",
  scope: "Standard speed and service tier, global routing (US-only inference x1.1 on Claude 4.6 and later); 5-minute and 1-hour cache writes; Haiku 5.5's over-100K-prompt prices. Not priced: fast mode, batch, Priority Tier, server tools.",
};

export const ANTHROPIC_CARD: RateCard = {
  ...ANTHROPIC_CARD_2026_10_24,
  id: "anthropic-api-2026-12-10",
  retrieved: "2026-12-10",
  scope: `${ANTHROPIC_CARD_2026_10_24.scope} Adds Claude Fable 5.2 and Mythos 5.2.`,
};

export const OPENAI_CARD: RateCard = {
  id: "openai-api-2026-10-24",
  label: "OpenAI API standard prices",
  sources: ["https://developers.openai.com/api/docs/pricing", "https://developers.openai.com/api/docs/guides/prompt-caching"],
  retrieved: "2026-10-24",
  scope: "Standard processing; short (up to 272K input tokens) and long context; 30-minute and 12-hour cache writes. Not priced: Fast, Ultrafast, Flex, Batch, data-residency uplift. OpenAI says API prices do not estimate included Codex usage.",
};

export const DEEPSEEK_CARD: RateCard = {
  id: "deepseek-api-2026-12-10",
  label: "DeepSeek API prices",
  sources: ["https://api-docs.deepseek.com/quick_start/pricing"],
  retrieved: "2026-12-10",
  scope: "deepseek-flash (DeepSeek-V4.1-Flash; the retired deepseek-v4-flash names bill at its price) and deepseek-v4-pro: cache-hit and cache-miss input and output, peak (01:00-04:00 and 06:00-10:00 UTC on weekdays that are not Chinese public holidays) and half-price off-peak by the request's start time. Applied to earlier requests at these rates. Not priced: Search, Fetch, OCR and speech APIs.",
};

export const XAI_CARD: RateCard = {
  id: "xai-api-2026-12-10",
  label: "xAI API prices",
  sources: ["https://docs.x.ai/developers/models/grok-4.7"],
  retrieved: "2026-12-10",
  scope: "grok-4.7 standard input, cached input and output; a request whose prompt reaches 200K tokens at the long-context rates for all its tokens. Not priced: Batch, tool fees. Grok in Apollo runs on a subscription, so this is an API equivalent.",
};

export const GEMINI_CARD: RateCard = {
  id: "gemini-api-2026-12-10",
  label: "Gemini API paid-tier prices",
  sources: ["https://ai.google.dev/gemini-api/docs/pricing"],
  retrieved: "2026-12-10",
  scope: "Gemini 4 Carbon, Neon, Hydrogen and Argon: standard paid-tier input, implicit-cache hits and output (thinking billed as output). Not priced: Batch, Flex, Priority, grounding fees. Antigravity runs on a subscription, so this is an API equivalent.",
};

/** Every card an estimate may name, current and earlier reads. Host-published cards are added by the store. */
export const RATE_CARDS: RateCard[] = [ANTHROPIC_CARD, OPENAI_CARD, DEEPSEEK_CARD, XAI_CARD, GEMINI_CARD, ANTHROPIC_CARD_2026_10_24];

const claude = (input: number, write5m: number, write1h: number, read: number, output: number, usRegion = true): AnthropicModel => ({ input, write5m, write1h, read, output, usRegion });

/** By exact Claude API model id; pre-4.6 models also by their alias, which resolves to the dated id listed. */
const ANTHROPIC: Record<string, AnthropicModel> = {
  "claude-fable-5-2": claude(8, 10, 16, 0.2, 40),
  "claude-mythos-5-2": claude(8, 10, 16, 0.2, 40),
  "claude-fable-5-1": claude(10, 12.5, 20, 0.25, 50),
  "claude-mythos-5-1": claude(10, 12.5, 20, 0.25, 50),
  "claude-fable-5": claude(10, 12.5, 20, 1, 50),
  "claude-mythos-5": claude(10, 12.5, 20, 1, 50),
  "claude-opus-5-5": claude(4, 5, 8, 0.2, 20),
  "claude-opus-5": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-8": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-7": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-6": claude(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-5-20251101": claude(5, 6.25, 10, 0.5, 25, false),
  "claude-opus-4-5": claude(5, 6.25, 10, 0.5, 25, false),
  "claude-sonnet-5-5": claude(2, 2.5, 4, 0.1, 10),
  "claude-sonnet-5": claude(2, 2.5, 4, 0.2, 10),
  "claude-sonnet-4-6": claude(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4-5-20250929": claude(3, 3.75, 6, 0.3, 15, false),
  "claude-sonnet-4-5": claude(3, 3.75, 6, 0.3, 15, false),
  "claude-haiku-5-5": { ...claude(0.1, 0.125, 0.2, 0.01, 0.5), longPrompt: { over: 100_000, rates: { input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 } } },
  "claude-haiku-4-5-20251001": claude(1, 1.25, 2, 0.1, 5, false),
  "claude-haiku-4-5": claude(1, 1.25, 2, 0.1, 5, false),
};

const gpt = (short: [number, number, number, number?, number?], long?: [number, number, number, number?, number?], until?: string): OpenAiModel => {
  const rates = ([input, output, cached, w30, w12]: [number, number, number, number?, number?]): OpenAiRates => ({ input, output, cached, ...(w30 !== undefined && w12 !== undefined ? { write: { "30m": w30, "12h": w12 } } : {}) });
  return { ...rates(short), ...(long ? { long: rates(long) } : {}), ...(until ? { until } : {}) };
};

/** Standard processing, by API model id: [input, output, cached input, 30m write, 12h write] short, then long context. */
const OPENAI: Record<string, OpenAiModel> = {
  "gpt-6-astra": gpt([10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50]),
  "gpt-6.1-sol": gpt([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10]),
  "gpt-6-luna": gpt([0.1, 0.5, 0.01, 0.125, 0.25], [0.2, 0.75, 0.02, 0.25, 0.5]),
  "gpt-6-sol": gpt([2, 10, 0.2, 2.5, 5], [4, 15, 0.4, 5, 10]),
  // Promotional pricing, published as available at least through November 21, 2026.
  "gpt-5.6-sol": gpt([4, 20, 0.4, 5, 10], [8, 30, 0.8, 10, 20], "2026-11-22T00:00:00.000Z"),
  "gpt-5.6-terra": gpt([2, 12, 0.2, 2.5, 5], [4, 18, 0.4, 5, 10]),
  "gpt-5.6-luna": gpt([0.2, 1.2, 0.02, 0.25, 0.5], [0.4, 1.8, 0.04, 0.5, 1]),
  "gpt-5.5": gpt([5, 30, 0.5], [10, 45, 1]),
  "gpt-5.4": gpt([2.5, 15, 0.25], [5, 22.5, 0.5]),
  "gpt-5.4-mini": gpt([0.75, 4.5, 0.075]),
  "gpt-5.4-nano": gpt([0.2, 1.25, 0.02]),
};

const OPENAI_LONG_OVER = 272_000;

/**
 * USD per million tokens for models with one per-token price whatever a call's shape: cache hits at their own rate,
 * cache writes at the ordinary input rate, reasoning billed as output. Such a price is linear, so a request's totals
 * price it exactly however many calls it made (thresholds and time-of-day rates excepted, see `priceTotals`).
 */
export interface FlatRates { input: number; cached?: number; output: number }

/** Gemini API standard paid tier, by API model id (implicit caching only: no cache-write charge). */
const GEMINI: Record<string, FlatRates> = {
  "gemini-4-carbon": { input: 4, cached: 0.2, output: 20 },
  "gemini-4-argon": { input: 4, cached: 0.2, output: 20 },
  "gemini-4-neon": { input: 3, cached: 0.15, output: 15 },
  "gemini-4-hydrogen": { input: 1.5, cached: 0.075, output: 7.5 },
};

/** DeepSeek's peak rates; off-peak is half. */
const DEEPSEEK: Record<string, FlatRates> = {
  flash: { input: 0.3, cached: 0.006, output: 1.2 },
  pro: { input: 1.32, cached: 0.044, output: 3.96 },
};
const DEEPSEEK_MODELS: Record<string, keyof typeof DEEPSEEK> = {
  "deepseek-flash": "flash", "deepseek-v4-flash": "flash", "deepseek-v4-flash-vision-exp": "flash", "deepseek-v4.1-flash": "flash", "deepseek-v4-pro": "pro",
};
/**
 * The span whose Chinese public holidays are listed below (no holiday falls between National Day and New Year, and the
 * next after New Year's Day is the Spring Festival in February). Outside it a weekday's peak hours cannot be told from a
 * holiday, so the request is left unestimated as `rate_expired` until the list is extended.
 */
const DEEPSEEK_KNOWN = { from: Date.parse("2026-10-08T00:00:00Z"), until: Date.parse("2027-02-01T00:00:00Z") };
const CN_HOLIDAYS = new Set(["2027-01-01"]);

/** Whether DeepSeek bills `at` at peak rates; null outside the span whose holidays are known. */
export function deepseekPeak(at: number): boolean | null {
  if (!(at >= DEEPSEEK_KNOWN.from && at < DEEPSEEK_KNOWN.until)) return null;
  const d = new Date(at);
  const weekday = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
  const h = d.getUTCHours();
  return weekday && !CN_HOLIDAYS.has(d.toISOString().slice(0, 10)) && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

/** xAI by API model id: rates below the prompt threshold, and the rates for every token of a request that reaches it. */
const XAI: Record<string, { short: FlatRates; long: FlatRates; over: number }> = {
  "grok-4.7": { short: { input: 2, cached: 0.5, output: 6 }, long: { input: 4, cached: 1, output: 12 }, over: 200_000 },
};

function flatUsd(r: FlatRates, input: number, cacheRead: number, output: number, factor = 1): number | null {
  const ordinary = input - cacheRead;
  if (ordinary < 0 || (cacheRead > 0 && r.cached === undefined)) return null;
  return ((ordinary * r.input + cacheRead * (r.cached ?? 0) + output * r.output) / 1e6) * factor;
}

/** A price list a pay-per-use host published itself (Refuseless's `/v1/models` pricing), read by Apollo with the saved key. */
export interface HostPriceCard extends RateCard {
  /** Apollo's provider id for the custom API, e.g. `custom-<uuid>`. */
  provider: string;
  /** By the host's model id (the part after `<provider>/`). */
  models: Record<string, FlatRates>;
}

/** A ledger row's totals: input includes cache reads and writes; null where the provider did not report the number. */
export interface LedgerTotals {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** Calls in a provider's own loop (null: one, or not counted). */
  modelCalls: number | null;
}

export type TotalsPrice = { usd: number; card: string; billed: boolean } | { gap: EstimateGap };

const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/;

/**
 * Prices a whole request from its ledger totals, for providers that report no per-call detail. Only models whose price
 * is linear in tokens qualify; a threshold (xAI's 200K prompt) or a time-of-day rate (DeepSeek's peak hours) is applied
 * only to a single-call request, where the totals are the call. `billed` marks the provider's own pay-per-use rate on
 * the owner's key (the likely charge) as against an API equivalent of a subscription.
 */
export function priceTotals(ledgerModel: string, at: number, t: LedgerTotals, hostCards: readonly HostPriceCard[] = []): TotalsPrice {
  const slash = ledgerModel.indexOf("/");
  if (slash <= 0) return { gap: "model" };
  const provider = ledgerModel.slice(0, slash);
  const key = ledgerModel.slice(slash + 1);
  if (t.inputTokens === null && t.outputTokens === null) return { gap: "no_usage" };
  if (t.inputTokens === null || t.outputTokens === null) return { gap: "incomplete" };
  const input = t.inputTokens, output = t.outputTokens, cacheRead = t.cacheReadTokens ?? 0;
  const single = t.modelCalls === null || t.modelCalls <= 1;
  const done = (usd: number | null, card: string, billed: boolean): TotalsPrice => (usd === null ? { gap: "incomplete" } : { usd, card, billed });

  if (provider.startsWith("custom-") || provider === "openai-compatible") {
    const card = [...hostCards].reverse().find((c) => c.provider === provider && Object.hasOwn(c.models, key));
    return card ? done(flatUsd(card.models[key]!, input, cacheRead, output), card.id, true) : { gap: "model" };
  }
  const ds = (provider === "deepseek" || provider === "opencode-go") && Object.hasOwn(DEEPSEEK_MODELS, key) ? DEEPSEEK[DEEPSEEK_MODELS[key]!] : undefined;
  if (ds) {
    if (!single) return { gap: "pricing_condition" };
    const peak = deepseekPeak(at);
    if (peak === null) return { gap: "rate_expired" };
    return done(flatUsd(ds, input, cacheRead, output, peak ? 1 : 0.5), DEEPSEEK_CARD.id, provider === "deepseek");
  }
  if (provider === "grok" && Object.hasOwn(XAI, key)) {
    if (!single) return { gap: "pricing_condition" };
    const m = XAI[key]!;
    return done(flatUsd(input >= m.over ? m.long : m.short, input, cacheRead, output), XAI_CARD.id, false);
  }
  if (provider === "antigravity") {
    const id = key.replace(EFFORT_SUFFIX, "");
    if (Object.hasOwn(GEMINI, id)) return done(flatUsd(GEMINI[id]!, input, cacheRead, output), GEMINI_CARD.id, false);
  }
  return { gap: "model" };
}

type Priced = { usd: number; card: string } | { gap: EstimateGap };

/** A Claude model's list rates for ordinary input and each cache-write lifetime, USD per million; null when not listed. */
export function anthropicRates(model: string): { input: number; write5m: number; write1h: number } | null {
  const m = Object.hasOwn(ANTHROPIC, model) ? ANTHROPIC[model]! : null;
  return m ? { input: m.input, write5m: m.write5m, write1h: m.write1h } : null;
}

function anthropicCall(c: ModelCallUsage, m: AnthropicModel): Priced {
  const write = c.cacheWriteTokens ?? 0;
  const ordinary = c.inputTokens - c.cacheReadTokens - write;
  if (ordinary < 0) return { gap: "incomplete" };
  const w5 = c.cacheWriteByTtl?.["5m"] ?? (write === 0 ? 0 : null);
  const w1 = c.cacheWriteByTtl?.["1h"] ?? (write === 0 ? 0 : null);
  if (w5 === null || w1 === null || w5 + w1 !== write) return { gap: "cache_write_lifetime" };
  if ((c.speed ?? "standard") !== "standard" || (c.serviceTier ?? "standard") !== "standard") return { gap: "pricing_condition" };
  const region = c.region ?? "global";
  const factor = region === "global" || region === "not_available" ? 1 : region === "us" && m.usRegion ? 1.1 : null;
  if (factor === null) return { gap: "pricing_condition" };
  const r = m.longPrompt && c.inputTokens > m.longPrompt.over ? m.longPrompt.rates : m;
  const usd = ((ordinary * r.input + w5 * r.write5m + w1 * r.write1h + c.cacheReadTokens * r.read + c.outputTokens * r.output) / 1e6) * factor;
  return { usd, card: ANTHROPIC_CARD.id };
}

function openAiCall(c: ModelCallUsage, m: OpenAiModel, at: number): Priced {
  if (m.until && at >= Date.parse(m.until)) return { gap: "rate_expired" };
  // Codex reports the thread's tier; without one the call's processing tier, and so its price, is unknown.
  if (c.serviceTier !== "default" && c.serviceTier !== "standard") return { gap: "pricing_condition" };
  // Models listed with one price have no long-context rate; their price applies at any prompt length.
  const r = c.inputTokens > OPENAI_LONG_OVER && m.long ? m.long : m;
  if (c.cacheWriteTokens === undefined) return { gap: "incomplete" };
  const write = c.cacheWriteTokens;
  const ordinary = c.inputTokens - c.cacheReadTokens - write;
  if (ordinary < 0) return { gap: "incomplete" };
  let writeUsd = write * r.input;
  if (r.write && write > 0) {
    const w30 = c.cacheWriteByTtl?.["30m"], w12 = c.cacheWriteByTtl?.["12h"];
    if (w30 === undefined || w12 === undefined || w30 + w12 !== write) return { gap: "cache_write_lifetime" };
    writeUsd = w30 * r.write["30m"] + w12 * r.write["12h"];
  }
  return { usd: (ordinary * r.input + c.cacheReadTokens * r.cached + writeUsd + c.outputTokens * r.output) / 1e6, card: OPENAI_CARD.id };
}

/** One call at the rates for its model, or why it cannot be priced. */
export function priceCall(c: ModelCallUsage, at: number): Priced {
  const nums = [c.inputTokens, c.cacheReadTokens, c.outputTokens, c.cacheWriteTokens ?? 0, ...Object.values(c.cacheWriteByTtl ?? {})];
  if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0)) return { gap: "incomplete" };
  const claudeModel = Object.hasOwn(ANTHROPIC, c.model) ? ANTHROPIC[c.model] : undefined;
  if (claudeModel) return anthropicCall(c, claudeModel);
  const openAiModel = Object.hasOwn(OPENAI, c.model) ? OPENAI[c.model] : undefined;
  if (openAiModel) return openAiCall(c, openAiModel, at);
  // Antigravity's calls name the Gemini API model (gemini-4-neon); cache writes have no separate Gemini price.
  const gemini = Object.hasOwn(GEMINI, c.model) ? GEMINI[c.model] : undefined;
  if (gemini) {
    const usd = flatUsd(gemini, c.inputTokens, c.cacheReadTokens, c.outputTokens);
    return usd === null ? { gap: "incomplete" } : { usd, card: GEMINI_CARD.id };
  }
  return { gap: "model" };
}

const total = (calls: ModelCallUsage[], key: "cacheWriteTokens" | "reasoningTokens") =>
  calls.every((c) => typeof c[key] === "number") ? calls.reduce((n, c) => n + (c[key] as number), 0) : null;

/**
 * A request's detail from its provider's per-call usage: cache writes and reasoning where every call reported them, the
 * models named, and the estimate when every call could be priced. `hadUsage` is whether the provider reported tokens.
 */
export function usageDetail(calls: ModelCallUsage[] | undefined, hadUsage: boolean, at: number): UsageDetail {
  if (!calls?.length) {
    const estimateGap = !hadUsage ? "no_usage" : calls ? "incomplete" : "provider";
    return { cacheWriteTokens: null, reasoningTokens: null, upstreamModels: [], apiEstimateUsd: null, rateCards: [], estimateGap };
  }
  const base = { cacheWriteTokens: total(calls, "cacheWriteTokens"), reasoningTokens: total(calls, "reasoningTokens"), upstreamModels: [...new Set(calls.map((c) => c.model))] };
  let usd = 0;
  const cards = new Set<string>();
  for (const c of calls) {
    const p = priceCall(c, at);
    if ("gap" in p) return { ...base, apiEstimateUsd: null, rateCards: [], estimateGap: p.gap };
    usd += p.usd;
    cards.add(p.card);
  }
  return { ...base, apiEstimateUsd: usd, rateCards: [...cards], estimateGap: null };
}
