import { useEffect, useState } from "react";
import type { UsageRedeemResult } from "@apollo/protocol";
import type { SettingsSection } from "./Settings";
import { useApp } from "../context";
import { PlanLimitNotice, STALE_AFTER_MS, WindowRow, blocking, existingCredits, until } from "./UsagePanel";
import { Icon, Modal } from "./common";
import { PROVIDER_LOGOS } from "./providerLogos";
import { useUsageAccounts, usageParams, type UsageAccount, type ClientUsageReport } from "./useProviderUsage";
import "./usage.css";

function CheckTime({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>;
}
function Checked({ report, stale }: { report: ClientUsageReport | null; stale: boolean }) {
  if (report?.status === "unsupported") return null;
  if (!report?.fetchedAt) return report?.failedAt ? <span>Check failed <CheckTime at={report.failedAt} /></span> : null;
  return <span>{stale ? "Stale · last checked " : "Checked "}<CheckTime at={report.fetchedAt} />{report.failedAt && <> · failed <CheckTime at={report.failedAt} /></>}</span>;
}

function Account({ entry, report, refreshing, offline, now, onRetry, onRedeem, onConnect }: {
  entry: UsageAccount; report: ClientUsageReport | null; refreshing: boolean; offline: boolean; now: number;
  onRetry: () => void; onConnect: () => void; onRedeem: (id: string) => Promise<string>;
}) {
  const { spec } = entry;
  const paid = spec.apiKey && !spec.subscription;
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const redeem = async (id: string, label: string) => {
    if (!confirm(`Spend 1 saved reset on ${spec.name}?\n\n${label}\n\nThis can't be undone.`)) return;
    setBusy(id); setNote(null);
    try { setNote({ text: await onRedeem(id) }); }
    catch (error) { setNote({ text: error instanceof Error ? error.message : "Reset failed.", bad: true }); }
    finally { setBusy(null); }
  };
  const blocked = blocking(report);
  const credits = existingCredits(report);
  const stale = !!report?.fetchedAt && (!!report.error || offline || now - report.fetchedAt > STALE_AFTER_MS);
  const rawPlan = report?.plan ?? entry.plan;
  const plan = rawPlan?.replaceAll("_", " ").replace(/\b\w/g, c => c.toUpperCase());
  // A combined card reports the plan's own name; "pay-as-you-go" there would only describe the extra billing.
  const showPlan = spec.combined ? !!plan && !/pay.as.you.go/i.test(plan) : true;
  const identity = [report?.account ?? entry.account, showPlan && !(paid && /pay.as.you.go/i.test(rawPlan ?? "")) ? plan : null].filter(Boolean).join(" · ");
  const mark = PROVIDER_LOGOS[spec.id] ? <span className="usage-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: PROVIDER_LOGOS[spec.id]! }} /> : <span className="usage-mark" aria-hidden="true"><Icon name="connections" /></span>;
  const who = (
    <div>
      <h5>{spec.name}</h5>
      <p>{identity || (entry.unsupported ? "Custom API" : paid ? "API key" : "Subscription")}</p>
      {spec.combined?.map((c) => <p className="usage-combined" key={c.id}><strong>{c.name}</strong> · {c.note}</p>)}
    </div>
  );
  const readError = report?.error && (
    <div className="usage-read-error" role="status">
      <p>{report.error}{stale && <span> Showing the last successful report.</span>}</p>
      {report.status === "disconnected"
        ? <button type="button" onClick={onConnect}>Open Providers &amp; Models</button>
        : <button type="button" disabled={refreshing || offline} onClick={onRetry} aria-label={`Retry ${spec.name}`}>{refreshing ? "Retrying…" : "Retry"}</button>}
    </div>
  );
  const checked = <footer className="usage-account-footer" data-stale={stale || undefined}><Checked report={report} stale={stale} />{refreshing && report && <span role="status">Refreshing…</span>}</footer>;
  const result = note && <p className={note.bad ? "usage-read-error" : "usage-unavailable"} role="status">{note.text}</p>;

  if (paid) {
    // One row of the balance table: this account's own figure in its own currency. Nothing here is summed or converted.
    const balance = report?.balance ?? null;
    const currencies = balance?.amounts?.length ? [...new Set(balance.amounts.map(a => a.currency))].join(" and ") : balance?.usd !== undefined ? "USD" : null;
    const source = !report ? null
      : report.status === "unsupported" ? "This connection reports no balance"
      : report.status === "disconnected" ? "Reconnect to read its balance"
      : balance ? [currencies, "account balance"].filter(Boolean).join(" · ")
      : report.error ? "Balance could not be read"
      : "The provider reported no balance";
    return (
      <article className="usage-account-row usage-payg-row" aria-label={spec.name}>
        <div className="usage-account-summary">
          <div className="usage-identity">{mark}{who}</div>
          <div className="usage-balance" data-empty={!balance || undefined}><span className="sr-only">Account balance</span><strong>{!report ? "Checking…" : report.status === "disconnected" ? "Not connected" : balance ? balance.label : report.error ? "Unavailable" : "Not provided"}</strong></div>
          <p className="usage-source">{source}</p>
          {checked}
        </div>
        {!report && <p className="usage-checking" role="status">Checking balance…</p>}
        {readError}
        {result}
      </article>
    );
  }

  const noLimits = !!report && !report.error && !report.windows.length && !report.balance && !report.resets.length;
  return (
    <article className={`usage-account-row usage-plan-card${blocked && credits === null ? " usage-account-blocked" : ""}`} aria-label={spec.name}>
      <div className="usage-account-summary">
        <div className="usage-identity">{mark}{who}</div>
        {noLimits && <p className="usage-unavailable">Limits: Not provided</p>}
      </div>
      {!report && <p className="usage-checking" role="status">Checking limits…</p>}
      {readError}
      {blocked && <PlanLimitNotice window={blocked} credits={credits} now={now} stale={stale} />}
      {report?.windows.filter(w => w.scope && (w.status === "exhausted" || w.usedFraction >= 1)).map(w => <p className="usage-out" role="status" key={w.id}><strong>{w.scope} is out of usage</strong><span>{w.resetsAt !== undefined ? `Back in ${until(w.resetsAt, now)}` : w.label}</span></p>)}
      {report && report.windows.length > 0 && <div className="usage-limits">{[...report.windows].sort((a, b) => b.usedFraction - a.usedFraction).map(w => <WindowRow key={w.id} w={w} now={now} />)}</div>}
      {report && (report.balance || report.resets.length > 0) && (
        <div className="usage-extras">
          {report.balance && <p className="usage-plan-balance"><span>Extra credits</span><strong>{report.balance.label}</strong></p>}
          {report.resets.map(reset => (
            <div key={reset.id} className="usage-reset">
              <span>{reset.label}<small>{[reset.saved !== undefined && reset.saved !== reset.usable ? `${reset.usable} of ${reset.saved} usable` : `${reset.usable} usable`, reset.note].filter(Boolean).join(" · ")}</small></span>
              <button type="button" disabled={reset.usable < 1 || busy !== null || offline || stale} onClick={() => void redeem(reset.id, reset.label)}>{busy === reset.id ? "Spending…" : "Reset"}</button>
            </div>
          ))}
        </div>
      )}
      {checked}
      {result}
    </article>
  );
}

/** Provider account balances and plan allowances, separate from Apollo's request ledger. */
export function UsageSection({ onNavigate }: { onNavigate?: (section: SettingsSection) => void } = {}) {
  const { call, openSettings } = useApp();
  const navigate = onNavigate ?? openSettings;
  const { accounts, reports, pending, discovering, inventoryError, offline, refresh, retry } = useUsageAccounts();
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const clock = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(clock); }, []);
  const loading = discovering || pending.size > 0;
  const redeem = async (entry: UsageAccount, id: string) => {
    const result = await call(`plugin/${entry.spec.plugin}/usage/redeem`, { ...usageParams(entry.spec), id }) as UsageRedeemResult | null;
    void retry(entry);
    if (!result || result.ok !== true) throw new Error(result?.message || "Reset didn’t complete. Check the balance before trying again.");
    return result.message;
  };
  const plans = accounts.filter(a => !a.spec.apiKey || a.spec.subscription);
  const balances = accounts.filter(a => a.spec.apiKey && !a.spec.subscription).sort((a, b) => a.spec.name.localeCompare(b.spec.name));
  const row = (entry: UsageAccount) => <Account key={entry.spec.id} entry={entry} report={reports[entry.spec.id] ?? null} refreshing={pending.has(entry.spec.id)} offline={offline} now={now} onRetry={() => void retry(entry)} onConnect={() => navigate("providers")} onRedeem={id => redeem(entry, id)} />;
  return <div className="usage-overview">
    <div className="usage-intro"><p>Plan allowances, reset times and account balances from your connected providers. Apollo request spend is in <button type="button" className="usage-analytics-link" onClick={() => navigate("analytics")}>Analytics</button>.</p><button type="button" onClick={refresh} disabled={loading || offline}>{loading ? "Refreshing…" : "Refresh all"}</button></div>
    {offline && <p className="usage-page-note" role="status">Disconnected from Apollo. Reconnect to refresh account balances.</p>}
    {inventoryError && <div className="usage-read-error" role="status"><p>{inventoryError}</p><button type="button" disabled={loading || offline} onClick={refresh}>Retry connections</button></div>}
    {discovering && !accounts.length && <div className="usage-loading" role="status"><p>Checking connected accounts…</p><div aria-hidden="true" /><div aria-hidden="true" /></div>}
    {!discovering && !accounts.length && !inventoryError && !offline && <div className="usage-empty"><h4>No connected accounts</h4><p>Connect a provider in Providers &amp; Models to see its balances and limits here.</p><button type="button" onClick={() => navigate("providers")}>Providers &amp; Models</button></div>}
    {plans.length > 0 && (
      <section className="usage-section" aria-label="Subscriptions">
        <header><h4>Subscriptions</h4><p>Plan allowances and provider reset times.</p></header>
        <div className="usage-plan-grid">{plans.map(row)}</div>
      </section>
    )}
    {balances.length > 0 && (
      <section className="usage-section" aria-label="Pay-as-you-go">
        <header><h4>Pay-as-you-go</h4><p>Each balance belongs to its provider account. Amounts are not combined.</p></header>
        <div className="usage-account-list usage-balance-table">
          <div className="usage-balance-head" aria-hidden="true"><span>Account</span><span>Balance</span><span>Currency and source</span><span>Checked</span></div>
          {balances.map(row)}
        </div>
        <p className="usage-page-note">Each balance is that account’s own figure in its own currency. Apollo never adds balances together across accounts or currencies. “Not provided” means this connection has no balance report. It does not mean the balance is zero.</p>
      </section>
    )}
  </div>;
}

export function UsageDialog({ onClose }: { onClose: () => void }) {
  return <Modal title="Usage" onClose={onClose}><div className="usage-dialog-body"><section className="usage-dialog-panel" aria-label="Usage"><div className="usage-dialog-page"><UsageSection /></div></section></div></Modal>;
}
