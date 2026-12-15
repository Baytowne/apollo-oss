// One account's usage, as its own provider reported it. Nothing here is estimated, and no credential crosses RPC.
export interface UsageWindow {
  /** Stable within the account, so a client can tell windows apart. */
  id: string;
  label: string;
  /** Model/scope this limit applies to, when the provider reports a scoped window. */
  scope?: string;
  /** When the provider says this window resets, epoch ms. Absent when it did not say. */
  resetsAt?: number;
  usedFraction: number;
  /** Counted allowance, when the provider reports one (requests, dollars). Percent windows omit it. */
  used?: number;
  limit?: number;
  unit?: "percent" | "requests" | "usd";
  status: "ok" | "exhausted";
}

/** A saved rate-limit reset the owner can spend. Shown only when the provider reports one. */
export interface UsageReset {
  /** What `usage/redeem` spends. Never an account id the owner has to know. */
  id: string;
  label: string;
  /** How many the provider says can be spent now. */
  usable: number;
  /** How many are saved, when that differs from how many can be spent now. */
  saved?: number;
  /** Why it cannot be spent now, when the provider says. */
  note?: string;
}

/** One currency's balance as the provider reported it. Unlike currencies are never summed or converted. */
export interface UsageBalanceAmount {
  /** ISO 4217 code the provider named, e.g. USD or CNY. */
  currency: string;
  /** Spendable amount left in `currency`. */
  available: number;
  /** Granted (promotional, not yet expired) part of `available`, when the provider reports it. */
  granted?: number;
  /** Topped-up (paid) part of `available`, when the provider reports it. */
  toppedUp?: number;
}

export interface UsageBalance {
  /** Dollars left, as the provider reported. Absent when the balance is in another currency or in several. */
  usd?: number;
  /** Credits left, for a provider that reports credits rather than dollars (ChatGPT). */
  credits?: number;
  /** Estimated dollar value of `credits` at the provider's list price; an estimate, never reported. */
  usdEstimate?: number;
  /** Each currency the account holds, as reported. Present for providers that name a currency. */
  amounts?: UsageBalanceAmount[];
  /** The provider's own verdict on whether the balance covers API calls, when it gives one. */
  usable?: boolean;
  /** Dollars the provider says this key has spent in total (Refuseless `key_spent`), when it reports that. */
  spentUsd?: number;
  label: string;
}

/**
 * Why a report has no numbers. Absent on older plugins: read `error` then.
 * ok: the provider answered. unsupported: connected, but this provider offers no balance/usage read Apollo implements.
 * disconnected: no saved key or sign-in. error: the read failed (`error` says why).
 */
export type UsageStatus = "ok" | "unsupported" | "disconnected" | "error";

/** `plugin/<id>/usage`: the signed-in account's limits. `error` is why this read failed; other accounts still show. */
export interface UsageReport {
  provider: string;
  account: string | null;
  plan: string | null;
  windows: UsageWindow[];
  resets: UsageReset[];
  balance: UsageBalance | null;
  /** Epoch ms the provider answered, or the last successful read. */
  fetchedAt: number;
  error: string | null;
  status?: UsageStatus;
}

/**
 * `plugin/<id>/usage/accounts`: the connected accounts a plugin can be asked about, one per saved login.
 * Read each with `plugin/<id>/usage` and `params`. Never includes a key.
 */
export interface UsageAccount {
  /** Provider id, matching `UsageReport.provider`. */
  id: string;
  name: string;
  /** Params for `plugin/<id>/usage`. */
  params: Record<string, string>;
  plan: "pay-as-you-go" | "subscription";
  /** supported: `usage` reads a balance or quota from the provider. unsupported: it answers status "unsupported". */
  usage: "supported" | "unsupported";
  /** Another account id that uses the same login (OpenCode Go shares the OpenCode key); reported separately, never summed. */
  sharedWith?: string;
}

/** `plugin/<id>/usage/redeem` spends one saved reset. It never spends anything on a plain usage read. */
export interface UsageRedeemResult {
  ok: boolean;
  message: string;
}

export function clampFraction(used: number): number {
  if (!Number.isFinite(used)) return 0;
  return Math.min(1, Math.max(0, used));
}

/** A percent window (0–100 used) as a fraction, or null when the provider did not give a number. */
export function percentUsed(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? clampFraction(n / 100) : null;
}
