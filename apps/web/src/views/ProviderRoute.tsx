import { useEffect, useState } from "react";
import type { ProviderAuthState } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore } from "../client/store";
import { allProviders, authState, PHASE } from "./providerAuth";

/** The provider's own auth status (account, plan, balance), refreshed on focus and when `refresh` changes. */
export function useProviderAuth(provider: string | undefined, refresh = 0): ProviderAuthState | null {
  const { call, store } = useApp();
  const connection = useStore(store, s => s.connState);
  const [result, setResult] = useState<{ provider: string; auth: ProviderAuthState } | null>(null);
  const [focus, setFocus] = useState(0);
  useEffect(() => {
    const onFocus = () => setFocus(n => n + 1);
    window.addEventListener("focus", onFocus);
    // Credit balances stay current during long requests; no model call is made by this status read.
    const timer = provider === "openrouter" ? window.setInterval(() => {
      if (document.visibilityState !== "hidden") setFocus(n => n + 1);
    }, 60_000) : undefined;
    return () => { window.removeEventListener("focus", onFocus); if (timer !== undefined) window.clearInterval(timer); };
  }, [provider]);
  useEffect(() => {
    const adapter = allProviders().find(p => p.id === provider);
    if (!adapter || connection !== "open") { setResult(null); return; }
    let live = true;
    call(`plugin/${adapter.plugin}/auth/status`, adapter.params ?? {}).then(raw => {
      const auth = authState(raw);
      if (live) setResult({ provider: adapter.id, auth });
    }).catch(() => { if (live) setResult(null); });
    return () => { live = false; };
  }, [call, provider, connection, focus, refresh]);
  return result && result.provider === provider ? result.auth : null;
}

/** Catalog provider identity selects an adapter; only its auth RPC establishes account/plan. */
export function ProviderRoute({ provider }: { provider: string | undefined }) {
  const auth = useProviderAuth(provider);
  const account = auth?.phase === "connected" ? auth.account : null;
  const detail = account ? [account.label, account.plan?.replaceAll("_", " ") || "billing unknown"].filter(Boolean).join(" · ") : "";
  return <span className="seg seg-provider" title="Provider route and account status reported by its authentication adapter">
    {provider ?? "Provider unknown"} · {detail || (auth ? `${PHASE[auth.phase].label} · billing unknown` : "billing unknown")}
  </span>;
}

/**
 * The footer's billing at a glance: subscription plans say so; pay-as-you-go routes show what this chat has cost (only
 * prices the provider reported) and the balance its adapter reports. Nothing is estimated.
 */
export function BillingSeg({ provider, spentUsd, refresh }: { provider: string | undefined; spentUsd: number | null; refresh: number }) {
  const spec = allProviders().find(p => p.id === provider);
  const auth = useProviderAuth(provider, refresh);
  if (!spec) return spentUsd !== null ? <span className="seg seg-billing" title="Prices this chat's provider reported">{money(spentUsd)} spent</span> : null;
  if (!spec.apiKey || spec.subscription) {
    const parts = [auth?.phase === "connected" ? "Subscription" : "", spentUsd !== null ? `${money(spentUsd)} spent` : ""].filter(Boolean);
    return parts.length ? <span className="seg seg-billing" title={[spec.name, auth?.account?.plan?.replaceAll("_", " "), "Provider-reported spend across this chat"].filter(Boolean).join(" · ")}>{parts.join(" · ")}</span> : null;
  }
  const balance = auth?.phase === "connected" ? auth.account?.label ?? null : null;
  const parts = [spentUsd !== null ? `${money(spentUsd)} spent` : "", balance ?? ""].filter(Boolean);
  return <span className="seg seg-billing" title={`${spec.name}: pay-as-you-go. Spend is the sum of prices providers reported across this chat.`}>{parts.length ? parts.join(" · ") : "Pay-as-you-go"}</span>;
}

const money = (usd: number) => `$${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`;
