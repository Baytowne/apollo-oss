// Which connected accounts Usage lists, and which reader answers for each. A provider only ever reports its own
// account: a catalog provider without a documented balance read answers "unsupported", never OpenRouter's credit.
import type { UsageAccount, UsageReport } from "@apollo/protocol";
import { withUserAgent } from "@apollo/plugin-sdk";
import { abliterationUsage, deepSeekUsage, emptyReport, openRouterUsage } from "./balance-usage.js";
import { CATALOG_PROVIDERS } from "./catalog-providers.js";
import { OPENROUTER_URL, type Endpoint } from "./provider.js";

type Reader = (key: string | null, e: Endpoint | undefined, fetchImpl: typeof fetch) => Promise<UsageReport>;

/**
 * Accounts whose provider documents a balance or quota read implemented here. OpenCode Go has none, so it answers
 * "unsupported" unless a usage add-on serves it (`contributes.usageFor`; the core routes the call and marks it supported).
 */
const READERS: Record<string, Reader> = {
  openrouter: (key, e, f) => openRouterUsage(e?.baseUrl ?? OPENROUTER_URL, key, f),
  deepseek: (key, _e, f) => deepSeekUsage(key, f),
  abliteration: (key, _e, f) => abliterationUsage(key, f),
};

const isPlan = (id: string): boolean => id === "opencode-go" || CATALOG_PROVIDERS.some((c) => c.id === id && c.plan);
const planOf = (id: string) => isPlan(id) ? "subscription" as const : "pay-as-you-go" as const;
const connected = (e: Endpoint): boolean => !e.keyRequired || e.keys.key() !== null;

/** `usage` for one provider: its own reader, or an explicit unsupported or disconnected report. */
export function usageFor(endpoints: readonly Endpoint[], id: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<UsageReport> {
  const e = endpoints.find((x) => x.id === id);
  const reader = READERS[id];
  if (reader) return reader(e?.keys.key() ?? null, e, withUserAgent(fetchImpl));
  if (!e || !connected(e)) return Promise.resolve(emptyReport(id, planOf(id), "disconnected", `${e?.name ?? id} is not connected.`));
  return Promise.resolve(emptyReport(id, planOf(id), "unsupported", null));
}

/** Every connected account in this plugin and whether Usage can read it. Never includes a key. */
export function usageAccounts(endpoints: readonly Endpoint[]): UsageAccount[] {
  return endpoints.filter(connected).map((e) => ({
    id: e.id, name: e.name, params: { provider: e.id }, plan: planOf(e.id),
    usage: READERS[e.id] ? "supported" as const : "unsupported" as const,
    // Same OpenCode key, separate report: the Go plan's quota windows, not a second balance.
    ...(e.id === "opencode-go" ? { sharedWith: "opencode" } : {}),
  }));
}
