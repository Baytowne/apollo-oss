/** Closed ranges the Analytics page can ask for. */
export const ANALYTICS_RANGES = ["24h", "7d", "30d", "all"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

/**
 * What a recorded model request was for. `chat` is a turn's own request; the others are the core's side requests:
 * compaction summaries, advisor reviews, `/btw` side questions, chat-title generation and unexpected-stop checks.
 */
export const USAGE_SOURCES = ["chat", "compaction", "advisor", "btw", "title", "stop_check", "image_description", "memory", "tool", "omp"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** Totals over a set of recorded requests. Tokens sum only what providers reported; a missing number is never 0-filled. */
export interface UsageTotals {
  requests: number;
  /** Requests that reported input or output tokens. */
  requestsWithUsage: number;
  requestsWithoutUsage: number;
  /**
   * Of `requestsWithoutUsage`: stopped, steered or paused before the provider reported tokens (`cutOff`), and failed or
   * refused, usually before reaching the model, such as a usage limit (`failed`). Absent from older cores.
   */
  requestsWithoutUsageCutOff?: number;
  requestsWithoutUsageFailed?: number;
  /**
   * Every model call's tokens where the provider totalled a request's own loop (`modelCalls`); otherwise what it reported
   * for the request. Claude Code and Codex requests recorded before Apollo totalled their loops count only the last call.
   */
  inputTokens: number;
  outputTokens: number;
  /** Cache reads are part of `inputTokens` for every provider that reports them. */
  cacheReadTokens: number;
  /**
   * Sum of prices providers reported, in USD: only what a provider said it charged (today OpenRouter's credits), never
   * an estimate. Not a bill: subscription requests and providers that report no price are left out, not counted as $0.
   * Null when none of these requests reported one.
   */
  costUsd: number | null;
  requestsWithCost: number;
  requestsWithoutCost: number;
  /**
   * Model calls inside the `requestsWithModelCalls` requests whose provider ran its own loop of several calls and
   * counted them. Every other request is one call, or a count the provider did not report. Absent from older cores.
   */
  modelCalls?: number;
  requestsWithModelCalls?: number;
  /** Cache writes, part of `inputTokens`, summed over the `requestsWithCacheWrite` requests that reported them. Absent from older cores. */
  cacheWriteTokens?: number;
  requestsWithCacheWrite?: number;
  /** Reasoning, part of `outputTokens`, over the requests that reported it. */
  reasoningTokens?: number;
  requestsWithReasoning?: number;
  /**
   * API-equivalent estimate in USD: each model call priced at its provider's published API list rates (see
   * `UsageAnalytics.rateCards`), over the `requestsEstimated` requests whose every call could be priced exactly. It is
   * not a bill and not what a subscription costs; requests without one are counted in `estimateGaps`, never as $0.
   * Null when no request here was estimated.
   */
  apiEstimateUsd?: number | null;
  requestsEstimated?: number;
  /**
   * Of `apiEstimateUsd`: requests priced at their own provider's pay-per-use rate on the owner's key (DeepSeek's API, a
   * custom API that publishes its prices), so the estimate is the likely charge rather than an API equivalent of a
   * subscription. Null when none was. Absent from older cores.
   */
  billedEstimateUsd?: number | null;
  requestsBilledEstimated?: number;
  /** Requests whose usage was recovered afterwards from logs (Claude Code session logs, an earlier harness's sessions). Absent from older cores. */
  requestsRecovered?: number;
  /**
   * Money spent on pay-per-use keys: `billedEstimateUsd` plus the prices providers reported themselves (OpenRouter) on
   * requests without such an estimate, over `requestsPayPerUse` requests. Null when none. Absent from older cores.
   */
  payPerUseUsd?: number | null;
  requestsPayPerUse?: number;
}

/**
 * Why a request has no API-equivalent estimate. not_recorded: recorded before Apollo kept per-call detail. no_usage: the
 * provider reported no tokens. provider: the provider does not report per-call detail Apollo can price. model: no
 * published rate for the model the response named. cache_write_lifetime: cache writes were reported without the
 * lifetime their price depends on. pricing_condition: a service tier, speed or region the rate cards do not cover.
 * incomplete: not every model call of the request could be read. rate_expired: the published rate's stated validity ended.
 */
export const ESTIMATE_GAPS = ["not_recorded", "no_usage", "provider", "model", "cache_write_lifetime", "pricing_condition", "incomplete", "rate_expired"] as const;
export type EstimateGap = (typeof ESTIMATE_GAPS)[number];

/** A published price list the estimates use, with where and when it was read. */
export interface RateCard {
  id: string;
  label: string;
  /** Official pricing pages the rates were copied from. */
  sources: string[];
  /** Day the rates were read from those pages, YYYY-MM-DD. */
  retrieved: string;
  /** What the card prices and what it leaves out. */
  scope: string;
}

/**
 * A request's usage beyond its token fields, from the per-call detail its provider reported (claude-agent, codex-agent).
 * Recorded on the `model_request` item and copied to the ledger.
 */
export interface UsageDetail {
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  /** The models the responses named, in call order without repeats. */
  upstreamModels: string[];
  apiEstimateUsd: number | null;
  /** Rate cards the estimate used; empty without one. */
  rateCards: string[];
  /** Why there is no estimate; null with one. */
  estimateGap: EstimateGap | null;
}

export interface AnalyticsModel extends UsageTotals {
  model: string;
  provider: string;
}

export interface AnalyticsDay extends UsageTotals {
  /** UTC day, YYYY-MM-DD, from the request's start time. */
  day: string;
}

export interface AnalyticsSource extends UsageTotals {
  source: UsageSource;
}

/** Chats listed in `UsageAnalytics.chats`. */
export const ANALYTICS_CHATS = 20;

/** One chat's or agent thread's requests. A deleted chat keeps its usage with a null title. */
export interface AnalyticsChat extends UsageTotals {
  threadId: string;
  title: string | null;
  /** Set for an agent (subagent) thread: the chat that started it. */
  parentThreadId: string | null;
}

/**
 * `usage/analytics`: totals from the core's usage ledger. The ledger keeps one row per provider request the core made
 * (chat turns and side requests), written when the request ends. Clearing or deleting a chat does not remove its rows,
 * and a fork's copied history is not counted again. Requests from before the ledger existed are included only where
 * their chat still existed when it was first built.
 */
export interface UsageAnalytics extends UsageTotals {
  range: AnalyticsRange;
  /** Inclusive start, epoch ms. Null means every recorded request. */
  since: number | null;
  generatedAt: number;
  /** Heaviest first by reported tokens. */
  models: AnalyticsModel[];
  /** The heaviest chats and agent threads by reported tokens (at most `ANALYTICS_CHATS`). Absent from older cores. */
  chats?: AnalyticsChat[];
  /** Requests without an API-equivalent estimate, by reason, most first. Absent from older cores. */
  estimateGaps?: { gap: EstimateGap; requests: number }[];
  /** The price lists `apiEstimateUsd` uses. */
  rateCards?: RateCard[];
  /**
   * Every recorded request of each pay-per-use provider, whatever the range: what Apollo priced at that provider's own
   * rates, to set beside what the provider says the key has spent (`UsageBalance.spentUsd` in `usage/status`). Absent
   * from older cores.
   */
  billedByProvider?: { provider: string; usd: number; requests: number; requestsWithUsage: number }[];
  /**
   * What pay-per-use providers report the key spent in this range by their own records, by UTC day (fal's usage API),
   * whether or not Apollo made the request. Kept apart from the ledger: none of it is in `payPerUseUsd`. `through` is
   * when it was last read. Absent from older cores.
   */
  externalSpend?: { provider: string; usd: number; through: number }[];
  /** Oldest first. */
  days: AnalyticsDay[];
  sources: AnalyticsSource[];
}

const RANGE_MS: Record<Exclude<AnalyticsRange, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

export function analyticsSince(range: AnalyticsRange, now: number): number | null {
  return range === "all" ? null : now - RANGE_MS[range];
}
