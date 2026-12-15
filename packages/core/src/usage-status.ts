import type {
  UsageAccount,
  UsageReport,
  UsageStatus_v1,
  UsageStatusProvider_v1,
  UsageStatusReset_v1,
  UsageStatusWindow_v1,
} from "@apollo/protocol";
import type { PluginHandle } from "@apollo/plugin-sdk";
import type { PluginRegistry } from "./plugins.js";
import type { Store } from "./store.js";
import { sanitiseProviderError } from "./usage-meter.js";
import { defaultUsageProvider, routedUsage, routedUsageAccounts } from "./usage-routing.js";

export const USAGE_STATUS_CACHE_TTL_MS = 60_000;
export const PLUGIN_USAGE_TIMEOUT_MS = 8_000;

type CachedProviders = {
  fetchedAt: number;
  expiresAt: number;
  providers: UsageStatusProvider_v1[];
};

type CacheState = {
  cached: CachedProviders | null;
  inflight: Promise<CachedProviders> | null;
};

const cacheByRegistry = new WeakMap<PluginRegistry, CacheState>();

function isUnknownRpc(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unknown rpc/i.test(msg);
}

async function withTimeout<T>(fn: () => Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function mapUsageReport(report: unknown, fallbackProvider: string): UsageStatusProvider_v1 | null {
  if (!report || typeof report !== "object") {
    return {
      provider: fallbackProvider,
      plan: null,
      windows: [],
      resets: [],
      balance: null,
      error: "Provider returned invalid usage data.",
    };
  }
  const r = report as UsageReport;
  if (r.status === "unsupported") return null;
  const windows: UsageStatusWindow_v1[] = Array.isArray(r.windows)
    ? r.windows.map((w) => ({
        id: w.id,
        label: w.label,
        ...(w.scope !== undefined ? { scope: w.scope } : {}),
        usedFraction: w.usedFraction,
        status: w.status,
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      }))
    : [];
  const resets: UsageStatusReset_v1[] = Array.isArray(r.resets)
    ? r.resets
        .filter((item) => typeof item.usable === "number" && Number.isFinite(item.usable) && item.usable > 0)
        .map((item) => ({ id: item.id, label: item.label, usable: item.usable }))
    : [];
  const balance = r.balance
    ? {
        ...(typeof r.balance.usd === "number" && Number.isFinite(r.balance.usd) ? { usd: r.balance.usd } : {}),
        ...(typeof r.balance.spentUsd === "number" && Number.isFinite(r.balance.spentUsd) && r.balance.spentUsd >= 0 ? { spentUsd: r.balance.spentUsd } : {}),
        label: r.balance.label,
      }
    : null;
  return {
    provider: typeof r.provider === "string" && r.provider ? r.provider : fallbackProvider,
    plan: r.plan ?? null,
    windows,
    resets,
    balance,
    error: r.error ? sanitiseProviderError(r.error) : null,
  };
}

function isUsageCandidate(handle: PluginHandle): boolean {
  return (handle.manifest.contributes.providers?.length ?? 0) > 0 || handle.manifest.id === "image-fal";
}

async function readPluginUsage(plugins: PluginRegistry, handle: PluginHandle, timeoutMs: number): Promise<UsageStatusProvider_v1[]> {
  const fallbackId = defaultUsageProvider(handle);
  let accountsRaw: unknown;
  try {
    // The same routing clients get: a usage add-on (contributes.usageFor) answers the accounts it serves.
    accountsRaw = await withTimeout(() => routedUsageAccounts(plugins, handle, {}), timeoutMs, `${handle.manifest.id} usage/accounts`);
  } catch (err) {
    if (!isUnknownRpc(err)) {
      return [
        {
          provider: fallbackId,
          plan: null,
          windows: [],
          resets: [],
          balance: null,
          error: sanitiseProviderError(err),
        },
      ];
    }
    try {
      const report = await withTimeout(() => routedUsage(plugins, handle, {}), timeoutMs, `${handle.manifest.id} usage`);
      const mapped = mapUsageReport(report, fallbackId);
      return mapped ? [mapped] : [];
    } catch (usageErr) {
      if (isUnknownRpc(usageErr)) return [];
      return [
        {
          provider: fallbackId,
          plan: null,
          windows: [],
          resets: [],
          balance: null,
          error: sanitiseProviderError(usageErr),
        },
      ];
    }
  }

  const accounts = Array.isArray((accountsRaw as { accounts?: unknown })?.accounts)
    ? ((accountsRaw as { accounts: UsageAccount[] }).accounts)
    : Array.isArray(accountsRaw)
      ? (accountsRaw as UsageAccount[])
      : [];
  const supported = accounts.filter((a) => a && a.usage !== "unsupported");
  if (!supported.length) return [];

  const results = await Promise.all(
    supported.map(async (account): Promise<UsageStatusProvider_v1 | null> => {
      try {
        const report = await withTimeout(
          () => routedUsage(plugins, handle, account.params ?? { provider: account.id }),
          timeoutMs,
          `${account.id} usage`,
        );
        return mapUsageReport(report, account.id);
      } catch (err) {
        if (isUnknownRpc(err)) return null;
        return {
          provider: account.id,
          plan: account.plan === "subscription" ? "subscription" : "pay-as-you-go",
          windows: [],
          resets: [],
          balance: null,
          error: sanitiseProviderError(err),
        };
      }
    }),
  );
  return results.filter((item): item is UsageStatusProvider_v1 => item !== null);
}

async function fetchAllPluginUsage(
  plugins: PluginRegistry,
  opts?: { timeoutMs?: number; now?: () => number },
): Promise<CachedProviders> {
  const timeoutMs = opts?.timeoutMs ?? PLUGIN_USAGE_TIMEOUT_MS;
  const nowFn = opts?.now ?? Date.now;
  const candidates = plugins.activeHandles().filter(isUsageCandidate);
  const batches = await Promise.all(candidates.map((handle) => readPluginUsage(plugins, handle, timeoutMs)));
  const providers = batches.flat();
  const fetchedAt = nowFn();
  return {
    fetchedAt,
    expiresAt: fetchedAt + USAGE_STATUS_CACHE_TTL_MS,
    providers,
  };
}

/**
 * Reads live provider usage (cached 60 s per PluginRegistry with concurrent request deduplication unless `refresh` is true)
 * and combines it with fresh 24 h ledger limits and 24 h / 7 d spend totals from `store`.
 */
export async function readUsageStatus(
  plugins: PluginRegistry,
  store: Store,
  opts?: { refresh?: boolean; timeoutMs?: number; now?: () => number },
): Promise<UsageStatus_v1> {
  const nowFn = opts?.now ?? Date.now;
  const refresh = opts?.refresh === true;
  let state = cacheByRegistry.get(plugins);
  if (!state) {
    state = { cached: null, inflight: null };
    cacheByRegistry.set(plugins, state);
  }

  let providerSnapshot: CachedProviders;
  const nowMs = nowFn();
  if (!refresh && state.cached && nowMs < state.cached.expiresAt) {
    providerSnapshot = state.cached;
  } else if (!refresh && state.inflight) {
    providerSnapshot = await state.inflight;
  } else {
    const req = fetchAllPluginUsage(plugins, { timeoutMs: opts?.timeoutMs, now: nowFn }).then(
      (res) => {
        state!.cached = res;
        if (state!.inflight === req) state!.inflight = null;
        return res;
      },
      (err) => {
        if (state!.inflight === req) state!.inflight = null;
        throw err;
      },
    );
    state.inflight = req;
    providerSnapshot = await req;
  }

  const ledger = store.usageStatus(nowFn());
  return {
    fetchedAt: providerSnapshot.fetchedAt,
    providers: providerSnapshot.providers,
    limits: ledger.limits,
    spend: ledger.spend,
  };
}
