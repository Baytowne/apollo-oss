// Pay-as-you-go balances the provider itself reports. A failed read shows no balance, never a guessed zero,
// and nothing here is inferred from token spend. Keys go only to each provider's documented balance URL.
import type { UsageBalanceAmount, UsageReport, UsageStatus } from "@apollo/protocol";
import { withUserAgent } from "@apollo/plugin-sdk";

type Fetch = typeof fetch;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function num(v: unknown): number | null {
  // A blank string is not a zero balance.
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** `key` false marks a report for an account with no saved key (status "disconnected"). */
export function balanceReport(provider: string, usd: number | null, error: string | null, key = true): UsageReport {
  return {
    provider,
    account: null,
    plan: "pay-as-you-go",
    windows: [],
    resets: [],
    balance: usd === null ? null : { usd, label: `$${usd.toFixed(2)} left` },
    fetchedAt: Date.now(),
    error: usd === null ? error : null,
    status: usd !== null ? "ok" : key === false ? "disconnected" : "error",
  };
}

/** OpenRouter `GET /credits`: total minus used. */
export async function openRouterUsage(baseUrl: string, key: string | null, fetchImpl: Fetch = globalThis.fetch): Promise<UsageReport> {
  if (!key) return balanceReport("openrouter", null, "OpenRouter key is not saved.", false);
  try {
    const res = await withUserAgent(fetchImpl)(`${baseUrl.replace(/\/$/, "")}/credits`, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) { await res.body?.cancel(); return balanceReport("openrouter", null, `OpenRouter credits HTTP ${res.status}`); }
    const body: unknown = await res.json();
    const data = isRecord(body) && isRecord(body.data) ? body.data : {};
    const total = num(data.total_credits);
    const used = num(data.total_usage);
    if (total === null || used === null) return balanceReport("openrouter", null, "OpenRouter did not return a credit balance.");
    return balanceReport("openrouter", Math.max(0, total - used), null);
  } catch (e) {
    return balanceReport("openrouter", null, e instanceof Error ? e.message : "OpenRouter credits could not be read.");
  }
}

/** A report with no numbers: `status` says whether that is unsupported, disconnected or a failed read. */
export function emptyReport(provider: string, plan: string | null, status: Exclude<UsageStatus, "ok">, error: string | null): UsageReport {
  return { provider, account: null, plan, windows: [], resets: [], balance: null, fetchedAt: Date.now(), error: status === "unsupported" ? null : error, status };
}

/** A decimal the provider sent as a string ("110.00") or number; null for blanks, NaN and anything else. */
function decimal(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !/^\s*-?\d+(\.\d+)?\s*$/.test(v)) return null;
  return Number(v);
}

const SYMBOL: Record<string, string> = { USD: "$", CNY: "¥" };
/** An amount in its own currency, keeping the provider's own digits when it sent a decimal string. */
function money(currency: string, value: number, raw?: unknown): string {
  const digits = typeof raw === "string" && decimal(raw) !== null ? raw.trim() : value.toFixed(2);
  const neg = digits.startsWith("-");
  const abs = neg ? digits.slice(1) : digits;
  const sym = SYMBOL[currency];
  return `${neg ? "-" : ""}${sym ? `${sym}${abs}` : `${abs} ${currency}`}`;
}

/** Why a balance GET failed, in words that never repeat the key or the response body. */
function httpError(name: string, status: number): string {
  if (status === 401 || status === 403) return `${name} rejected the saved key.`;
  if (status === 429) return `${name} is rate limiting balance reads. Try again in a minute.`;
  if (status === 503) return `${name} says its balance is temporarily unavailable.`;
  return `${name} balance HTTP ${status}`;
}
function thrownError(name: string, e: unknown): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return `${name} did not answer the balance read in time.`;
  return e instanceof Error && e.message ? `${name} balance could not be read: ${e.message}` : `${name} balance could not be read.`;
}

/** GET a documented balance URL with the saved key. Returns the JSON body, or the reason it could not be read. */
async function getBalance(name: string, url: string, key: string, fetchImpl: Fetch): Promise<{ body: unknown } | { error: string }> {
  try {
    const res = await withUserAgent(fetchImpl)(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) { await res.body?.cancel(); return { error: httpError(name, res.status) }; }
    return { body: await res.json() };
  } catch (e) {
    return { error: thrownError(name, e) };
  }
}

export const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";

/**
 * DeepSeek `GET /user/balance` (api-docs.deepseek.com/api/get-user-balance): one entry per currency (CNY or USD),
 * each with decimal-string total, granted and topped-up parts. Currencies stay separate; CNY is never shown as dollars.
 */
export async function deepSeekUsage(key: string | null, fetchImpl: Fetch = globalThis.fetch): Promise<UsageReport> {
  const plan = "pay-as-you-go";
  if (!key) return emptyReport("deepseek", plan, "disconnected", "DeepSeek key is not saved.");
  const got = await getBalance("DeepSeek", DEEPSEEK_BALANCE_URL, key, fetchImpl);
  if ("error" in got) return emptyReport("deepseek", plan, "error", got.error);
  const body = isRecord(got.body) ? got.body : {};
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const amounts: UsageBalanceAmount[] = [];
  const labels: string[] = [];
  for (const info of infos) {
    if (!isRecord(info) || typeof info.currency !== "string" || !/^[A-Z]{3}$/.test(info.currency)) continue;
    const available = decimal(info.total_balance);
    if (available === null) continue;
    const granted = decimal(info.granted_balance);
    const toppedUp = decimal(info.topped_up_balance);
    const c = info.currency;
    amounts.push({ currency: c, available, ...(granted === null ? {} : { granted }), ...(toppedUp === null ? {} : { toppedUp }) });
    const parts = [toppedUp === null ? null : `${money(c, toppedUp, info.topped_up_balance)} topped up`, granted === null ? null : `${money(c, granted, info.granted_balance)} granted`].filter(Boolean);
    labels.push(`${money(c, available, info.total_balance)} left${parts.length ? ` (${parts.join(", ")})` : ""}`);
  }
  if (!amounts.length) return emptyReport("deepseek", plan, "error", "DeepSeek did not return a balance.");
  const usable = typeof body.is_available === "boolean" ? body.is_available : undefined;
  const only = amounts.length === 1 ? amounts[0]! : null;
  return {
    provider: "deepseek", account: null, plan, windows: [], resets: [],
    balance: {
      ...(only?.currency === "USD" ? { usd: only.available } : {}),
      amounts,
      ...(usable === undefined ? {} : { usable }),
      label: labels.join(" · ") + (usable === false ? " · not enough for API calls" : ""),
    },
    fetchedAt: Date.now(), error: null, status: "ok",
  };
}

export const ABLITERATION_CREDITS_URL = "https://api.abliteration.ai/v1/credits";

/** Dollars as reported: cents when that is exact, otherwise up to six decimals so a small amount never reads as $0.00. */
function usdText(n: number): string {
  const cents = Math.round(n * 100);
  const exact = Math.abs(n * 100 - cents) < 1e-9;
  const text = exact ? (Math.abs(cents) / 100).toFixed(2) : String(Number(Math.abs(n).toFixed(6)));
  return `${n < 0 ? "-" : ""}$${text}`;
}

/**
 * abliteration.ai `GET /v1/credits` (api.abliteration.ai/openapi.json, getCredits) with the project key.
 * Its schema says only "total credits available to the organization" and "total credits consumed by finalized usage"
 * (both USD); it does not say whether usage is already deducted from the credits. Both are shown as reported and
 * nothing is subtracted, so neither `usd` nor `amounts` is set: no spendable balance is claimed that the API does not state.
 */
export async function abliterationUsage(key: string | null, fetchImpl: Fetch = globalThis.fetch): Promise<UsageReport> {
  const plan = "pay-as-you-go";
  if (!key) return emptyReport("abliteration", plan, "disconnected", "Abliteration key is not saved.");
  const got = await getBalance("Abliteration", ABLITERATION_CREDITS_URL, key, fetchImpl);
  if ("error" in got) return emptyReport("abliteration", plan, "error", got.error);
  const data = isRecord(got.body) && isRecord(got.body.data) ? got.body.data : {};
  const total = decimal(data.total_credits);
  const used = decimal(data.total_usage);
  if (total === null || used === null) return emptyReport("abliteration", plan, "error", "Abliteration did not return a credit balance.");
  return {
    provider: "abliteration", account: null, plan, windows: [], resets: [],
    balance: { label: `${usdText(total)} credits · ${usdText(used)} used` },
    fetchedAt: Date.now(), error: null, status: "ok",
  };
}
