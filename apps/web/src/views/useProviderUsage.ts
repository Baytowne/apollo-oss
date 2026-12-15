import { useCallback, useEffect, useRef, useState } from "react";
import type { UsageReport } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore } from "../client/store";
import { allProviders, authState, setCatalog, useCatalogProviders, type ProviderSpec } from "./providerAuth";

export const usageParams = (spec: ProviderSpec) => spec.id === "opencode-go" ? { provider: "opencode-go" } : spec.params ?? {};
export const usageError = (error: unknown) => error instanceof Error ? error.message : "Could not read usage.";

/** A failed refresh preserves the last successful answer and its original check time. */
export type ClientUsageReport = UsageReport & { failedAt?: number };
export function failedUsage(provider: string, error: string, previous?: UsageReport | null): ClientUsageReport {
  const failedAt = Date.now();
  return previous && previous.fetchedAt > 0 ? { ...previous, error, failedAt } : { provider, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: 0, error, failedAt };
}

export interface UsageAccount {
  spec: ProviderSpec;
  account: string | null;
  plan: string | null;
  unsupported?: boolean;
}

const NO_USAGE = new Set(["cursor", "antigravity"]);
export async function readUsage(call: ReturnType<typeof useApp>["call"], spec: ProviderSpec, unsupported = false): Promise<UsageReport> {
  const notProvided = (): UsageReport => ({ provider: spec.id, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: 0, error: null, status: "unsupported" });
  if (unsupported || NO_USAGE.has(spec.id)) return notProvided();
  let raw: unknown;
  try {
    raw = await call(`plugin/${spec.plugin}/usage`, usageParams(spec));
  } catch (error) {
    if (usageError(error).startsWith("unknown rpc:")) return notProvided();
    throw error;
  }
  if (!raw || typeof raw !== "object" || !("provider" in raw) || raw.provider !== spec.id || !("windows" in raw) || !Array.isArray(raw.windows) || !("resets" in raw) || !Array.isArray(raw.resets) || !("fetchedAt" in raw) || typeof raw.fetchedAt !== "number") throw new Error("The provider returned usage Apollo could not read.");
  const report = raw as UsageReport;
  if (report.status === "unsupported") return { ...report, balance: null, windows: [], resets: [], fetchedAt: 0, error: null };
  if (report.status === "disconnected") return { ...report, balance: null, windows: [], resets: [], fetchedAt: 0, error: report.error || "Not connected. Reconnect this provider in Providers & Models." };
  if (report.status === "error" && !report.error) throw new Error("Could not read usage. Try again.");
  return report;
}

/** Inventory uses saved connection status; an absent balance never decides whether an account exists. */
export function useUsageAccounts() {
  const { call, store } = useApp();
  const connection = useStore(store, s => s.connState);
  const [accounts, setAccounts] = useState<UsageAccount[]>([]);
  const [reports, setReports] = useState<Record<string, ClientUsageReport>>({});
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [discovering, setDiscovering] = useState(true);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);

  const read = useCallback(async (account: UsageAccount, run: number) => {
    const id = account.spec.id;
    setPending(p => new Set(p).add(id));
    try {
      const report = await readUsage(call, account.spec, account.unsupported);
      if (generation.current === run) setReports(previous => ({ ...previous, [id]: report.status === "disconnected" ? { ...report, failedAt: Date.now() } : report.error ? failedUsage(id, report.error, previous[id]) : report }));
    } catch (error) {
      if (generation.current === run) setReports(previous => ({ ...previous, [id]: failedUsage(id, usageError(error), previous[id]) }));
    } finally {
      if (generation.current === run) setPending(p => { const next = new Set(p); next.delete(id); return next; });
    }
  }, [call]);

  useEffect(() => {
    const run = ++generation.current;
    setPending(new Set());
    if (connection !== "open") { setDiscovering(false); setPending(new Set()); return; }
    setDiscovering(true);
    setInventoryError(null);
    void (async () => {
      const errors: string[] = [];
      const [catalog, custom, customUsage] = await Promise.allSettled([
        call("plugin/model-openrouter/catalog/list", {}),
        call("plugin/model-litellm/connections/list", {}),
        call("plugin/model-litellm/usage/accounts", {}),
      ]);
      if (generation.current !== run) return;
      if (catalog.status === "fulfilled") setCatalog(catalog.value);
      else errors.push("Could not check the provider catalog.");
      if (custom.status === "rejected") errors.push("Could not check custom API connections.");
      const statuses = await Promise.allSettled(allProviders().map(async spec => {
        const state = authState(await call(`plugin/${spec.plugin}/auth/status`, spec.params ?? {}));
        // One card can cover several sign-ins (the X Subscription's Grok and Cursor): it is connected when any of them is.
        // A folded-in sign-in whose plugin is off or failing does not sink the card's own (e.g. Cursor switched off under Grok).
        const parts = spec.combined
          ? (await Promise.allSettled(spec.combined.map(async (c) => authState(await call(`plugin/${c.plugin}/auth/status`, {})))))
              .flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
          : [];
        const live = [state, ...parts].find((s) => s.phase === "connected" || ((s.phase === "error" || s.phase === "needs_reauth") && s.account)) ?? null;
        return live ? { spec, account: spec.id === "openrouter" ? null : live.account?.label ?? null, plan: live.account?.plan ?? null } satisfies UsageAccount : null;
      }));
      if (generation.current !== run) return;
      const connected: UsageAccount[] = statuses.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
      const failures = statuses.filter(result => result.status === "rejected").length;
      if (failures) errors.push(`Could not check ${failures} provider connection${failures === 1 ? "" : "s"}.`);
      // These are saved endpoints, which may intentionally run without an API key. The plugin says which of them have a
      // balance read (a host with a documented credits endpoint); an older plugin, or a failed answer, means none.
      const raw = custom.status === "fulfilled" ? custom.value : null;
      const readable = new Set<string>();
      const accountsRaw = customUsage.status === "fulfilled" ? customUsage.value : null;
      if (accountsRaw && typeof accountsRaw === "object" && "accounts" in accountsRaw && Array.isArray(accountsRaw.accounts)) {
        for (const a of accountsRaw.accounts) if (a && typeof a === "object" && typeof a.id === "string" && a.usage === "supported") readable.add(a.id);
      }
      if (raw && typeof raw === "object" && "connections" in raw && Array.isArray(raw.connections)) {
        for (const item of raw.connections) {
          if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.name !== "string") continue;
          connected.push({ spec: { id: item.id, name: item.name, plugin: "model-litellm", params: { provider: item.id }, apiKey: true, account: "Custom API", site: item.name, hosts: [], signOut: { title: "", body: "" } }, account: "Custom API", plan: null, unsupported: !readable.has(item.id) });
        }
      }
      const failedIds = allProviders().filter((_, i) => statuses[i]?.status === "rejected").map(s => s.id);
      setReports(previous => {
        const next = { ...previous };
        for (const id of failedIds) next[id] = failedUsage(id, "Could not recheck this account connection. Refresh to try again.", previous[id]);
        return next;
      });
      setReports(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => connected.some(a => a.spec.id === id) || failedIds.includes(id) || custom.status === "rejected")));
      setAccounts(previous => {
        // A failed status read must not silently remove an account already on screen.
        const retained = previous.filter(a => failedIds.includes(a.spec.id) || (a.unsupported && custom.status === "rejected"));
        return [...connected, ...retained.filter(a => !connected.some(c => c.spec.id === a.spec.id))];
      });
      setInventoryError(errors.length ? `${errors.join(" ")} Refresh to try again.` : null);
      setDiscovering(false);
      await Promise.all(connected.map(account => read(account, run)));
    })().catch(error => {
      if (generation.current === run) { setInventoryError(usageError(error)); setDiscovering(false); }
    });
    return () => { generation.current++; };
  }, [call, connection, revision, read]);

  return { accounts, reports, pending, discovering, inventoryError, offline: connection !== "open", refresh: () => setRevision(n => n + 1), retry: (account: UsageAccount) => read(account, generation.current) };
}

/** Reads only the selected provider while the model sheet is open. */
export function useProviderUsage(provider: string, enabled: boolean): UsageReport | null {
  const { call, store } = useApp();
  const connection = useStore(store, s => s.connState);
  const catalog = useCatalogProviders();
  const [result, setResult] = useState<{ provider: string; report: UsageReport } | null>(null);
  const spec = allProviders().find(p => p.id === provider);
  useEffect(() => {
    if (!enabled || !spec || connection !== "open") return;
    let live = true;
    void readUsage(call, spec).then(report => {
      if (live) setResult(previous => ({ provider, report: report.status === "disconnected" ? report : report.error ? failedUsage(provider, report.error, previous?.provider === provider ? previous.report : null) : report }));
    }).catch(error => {
      if (live) setResult(previous => ({ provider, report: failedUsage(provider, usageError(error), previous?.provider === provider ? previous.report : null) }));
    });
    return () => { live = false; };
  }, [call, connection, enabled, provider, catalog]);
  return enabled && spec && result?.provider === provider ? result.report : null;
}
