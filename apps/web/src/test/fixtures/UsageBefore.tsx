// Frozen pre-redesign Usage surface for synthetic visual comparison.
import { useEffect, useState } from "react";
import type { UsageRedeemResult, UsageReport } from "@apollo/protocol";
import { useApp } from "../../context";
import { useStore } from "../../client/store";
import { PROVIDERS, type ProviderSpec } from "../../views/providerAuth";
import { UsageGlance, WindowRow, blocking, until } from "../../views/UsagePanel";
import { Modal } from "../../views/common";

/** Accounts that can report usage. Order matches Providers & Models. */
const USAGE_PROVIDERS = PROVIDERS.filter((p) => ["claude", "codex", "grok", "antigravity", "opencode-go", "openrouter", "fal"].includes(p.id));

function usageParams(spec: ProviderSpec): Record<string, string> {
  return spec.id === "opencode-go" ? { provider: "opencode-go" } : spec.params ?? {};
}

function Account({ spec, report, now, onRedeem }: { spec: ProviderSpec; report: UsageReport | null; now: number; onRedeem: (id: string) => Promise<string> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const redeem = async (id: string, label: string) => {
    if (!confirm(`Spend 1 saved ${label} on ${spec.name}? This can't be undone.`)) return;
    setBusy(id);
    setNote(null);
    try { setNote({ text: await onRedeem(id) }); }
    catch (e) { setNote({ text: e instanceof Error ? e.message : "Reset failed.", bad: true }); }
    finally { setBusy(null); }
  };
  const account = report ? [report.account, report.plan?.replaceAll("_", " ")].filter(Boolean).join(" · ") : "";
  const blocked = blocking(report);
  return (
    <section className={`settings-group${blocked ? " usage-blocked" : ""}`} aria-label={spec.name}>
      <header className="settings-group-head"><h4>{spec.name}</h4>{account && <span className="usage-account">{account}</span>}</header>
      <div className="settings-group-body">
        {blocked && <p className="usage-out" role="status"><strong>Out of usage</strong><span>{blocked.label}{blocked.resetsAt !== undefined ? ` · back in ${until(blocked.resetsAt, now)}` : ""}</span></p>}
        {report?.windows.filter((w) => w.scope && (w.status === "exhausted" || w.usedFraction >= 1)).map((w) => <p className="usage-out usage-scope-out" role="status" key={`out:${w.id}`}><strong>{w.scope} is out of usage</strong><span>{w.resetsAt !== undefined ? `Back in ${until(w.resetsAt, now)}` : w.label}</span></p>)}
        {!report && <p className="settings-empty">Checking…</p>}
        {report?.error && <p className="settings-empty">{report.error}</p>}
        {report && !report.error && report.windows.length === 0 && !report.balance && report.resets.length === 0 && <p className="settings-empty">No usage reported.</p>}
        {report?.balance && <div className="settings-row"><span>Balance<small>{report.balance.label}</small></span></div>}
        {report && [...report.windows].sort((a, b) => Number(b.status === "exhausted") - Number(a.status === "exhausted") || b.usedFraction - a.usedFraction).map((w) => <WindowRow key={w.id} w={w} now={now} />)}
        {report?.resets.map((r) => (
          <div key={r.id} className="settings-row">
            <span>{r.label}<small>{[r.saved !== undefined && r.saved !== r.usable ? `${r.usable} of ${r.saved} usable` : `${r.usable} usable`, r.note].filter(Boolean).join(" · ")}</small></span>
            <button type="button" disabled={r.usable < 1 || busy !== null} onClick={() => void redeem(r.id, r.label)}>{busy === r.id ? "Spending…" : "Reset"}</button>
          </div>
        ))}
        {note && <p className={note.bad ? "notice error" : "settings-empty"} role={note.bad ? "alert" : undefined}>{note.text}</p>}
      </div>
    </section>
  );
}

/** Settings → Usage. Each signed-in provider reports its own limits; a reset spends one saved credit and nothing else. */
export function UsageSection() {
  const { call, store } = useApp();
  const connection = useStore(store, (s) => s.connState);
  const [reports, setReports] = useState<Record<string, UsageReport | null>>({});
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    if (connection !== "open") return;
    let live = true;
    for (const spec of USAGE_PROVIDERS) {
      call(`plugin/${spec.plugin}/usage`, usageParams(spec)).then((raw) => {
        if (live && raw && typeof raw === "object") setReports((r) => ({ ...r, [spec.id]: raw as UsageReport }));
      }).catch((e: unknown) => {
        if (!live) return;
        const message = e instanceof Error ? e.message : "Could not read usage.";
        setReports((r) => ({ ...r, [spec.id]: { provider: spec.id, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: Date.now(), error: message } }));
      });
    }
    return () => { live = false; };
  }, [call, connection, tick]);

  const redeem = async (spec: ProviderSpec, id: string) => {
    const result = await call(`plugin/${spec.plugin}/usage/redeem`, { ...usageParams(spec), id }) as UsageRedeemResult | null;
    setTick((n) => n + 1);
    if (!result || result.ok !== true) throw new Error(result?.message || "Reset failed. Nothing was spent.");
    return result.message;
  };

  return (
    <>
      <p className="settings-group-note usage-lead">A plan that is used up is marked at the top of its account. Numbers are what the provider reported.</p>
      <div className="usage-toolbar"><button type="button" onClick={() => setTick((n) => n + 1)}>Refresh</button></div>
      {USAGE_PROVIDERS.map((spec) => (
        <Account key={spec.id} spec={spec} report={reports[spec.id] ?? null} now={now} onRedeem={(id) => redeem(spec, id)} />
      ))}
    </>
  );
}


export function UsageDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="Usage" onClose={onClose}>
      <div className="usage-dialog-body">
        <section className="usage-dialog-panel" aria-label="Usage">
          <div className="usage-dialog-page"><UsageSection /></div>
        </section>
      </div>
    </Modal>
  );
}
