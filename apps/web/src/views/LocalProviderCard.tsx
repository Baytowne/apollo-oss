// Settings → Providers & Models: the Local card. Ollama on this computer has no account or key; the card says whether
// its server answers, how many models it offers and how much GPU memory they share.
import { useEffect, useState } from "react";
import type { PluginSummary } from "@apollo/protocol";
import type { ConnState } from "../client/rpc";
import { useApp } from "../context";
import { Icon, StatusDot } from "./common";
import { gb, type LocalReport } from "./localModels";
import { failure, readable } from "./providerFlow";

/** What a provider search matches for this card. */
export const LOCAL_SEARCH = "Ollama local models this Mac computer";

export function LocalProviderCard({ plugin, models, connState, enabled, onEnable, onChanged }: {
  plugin: PluginSummary | null;
  /** How many of its models models/list offers. */
  models: number;
  connState: ConnState;
  enabled: boolean;
  onEnable: (() => Promise<boolean>) | null;
  onChanged: () => void;
}) {
  const { call } = useApp();
  const [report, setReport] = useState<LocalReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [revision, setRevision] = useState(0);
  const active = plugin?.state === "active";
  useEffect(() => {
    if (connState !== "open" || !active) return;
    let live = true;
    setChecking(true);
    call("plugin/model-ollama/local/models", {}).then(
      (raw) => { if (live) { setReport(raw as LocalReport); setError(null); } },
      (e: unknown) => { if (live) setError(failure(e)); },
    ).finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [call, connState, active, revision]);

  const host = report?.host ?? null;
  const [label, dot] = !plugin ? ["Not installed", "unknown"]
    : plugin.state === "disabled" ? [enabled ? "Starting…" : "Turned off", enabled ? "pending" : "unknown"]
    : plugin.state === "error" ? ["Didn't start", "error"]
    : checking && !host ? ["Checking…", "connecting"]
    : error ? ["Not checked", "error"]
    : host && !host.reachable ? ["Not running", "pending"]
    : host ? ["Running", "ok"]
    : ["Waiting for Apollo…", "unknown"];
  const note = !plugin ? "The Ollama plugin is not installed on this Apollo host. Update Apollo on that computer to add it."
    : plugin.state === "disabled" && !enabled ? "Local models are turned off on this Apollo host."
    : plugin.state === "error" ? `The Ollama plugin did not start${readable(plugin.error) ? `: ${readable(plugin.error)}` : "."}`
    : host && !host.reachable ? host.error
    : error;
  const facts = host?.reachable
    ? [`${models} model${models === 1 ? "" : "s"}`, host.budgetBytes ? `GPU budget ${gb(host.budgetBytes)}` : "", host.loadedBytes ? `${gb(host.loadedBytes)} loaded` : "nothing loaded"].filter(Boolean).join(" · ")
    : null;
  return (
    <section className="provider-card" data-phase={dot === "ok" ? "connected" : dot === "connecting" ? "checking" : "local"} aria-labelledby="provider-ollama" aria-busy={checking}>
      <header className="provider-head">
        <div className="provider-title">
          <span className="provider-logo" aria-hidden="true"><Icon name="connections" /></span>
          <div className="provider-name"><h4 id="provider-ollama">Ollama</h4><small>{host?.name ?? "This Mac"} · local models, no account</small></div>
        </div>
        <span className="provider-state" role="status"><StatusDot status={dot} /> {label}</span>
      </header>
      {facts && <div className="provider-facts"><p className="provider-models">{facts}</p></div>}
      {note && <p className="provider-note">{note}</p>}
      <div className="provider-actions">
        {plugin?.state === "disabled" && !enabled
          ? <button type="button" className="primary" disabled={!onEnable} onClick={() => void onEnable?.().then((ok) => ok && onChanged())}>Turn on Ollama</button>
          : active && <button type="button" disabled={checking} onClick={() => { setRevision((n) => n + 1); onChanged(); }}>{checking ? "Checking…" : "Check again"}</button>}
      </div>
    </section>
  );
}
