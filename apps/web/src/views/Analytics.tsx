import { useEffect, useState } from "react";
import type { AnalyticsDay, AnalyticsRange, EstimateGap, UsageAnalytics, UsageSource, UsageTotals } from "@apollo/protocol";
import { RpcError } from "../client/rpc";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { modelLabel, tokenCount } from "./common";
import { providerLabel } from "./Composer";

const RANGES: { id: AnalyticsRange; label: string }[] = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All" },
];

const SOURCE_LABEL: Record<UsageSource, string> = {
  chat: "Chat replies",
  compaction: "Compaction",
  advisor: "Advisor",
  btw: "Side questions",
  title: "Chat titles",
  stop_check: "Stop checks",
  image_description: "Image descriptions",
  memory: "Memory (Hindsight)",
  tool: "Image and video tools",
  omp: "Before Apollo (OMP)",
};

/** The most recent days listed; older ones still count in every total above. */
export const DAYS_SHOWN = 31;

/** Reported USD. Rounds once so 99.996 never reads "$100.00", and a real price too small for 4 places is not "$0.0000". */
export function money(value: number): string {
  if (value > 0 && value < 0.00005) return "<$0.0001";
  const digits = value >= 1 ? 2 : 4;
  const rounded = Number(value.toFixed(digits));
  return rounded >= 100 ? `$${Math.round(value).toLocaleString()}` : `$${rounded.toFixed(rounded >= 1 ? 2 : 4)}`;
}

/** Share as a percentage, capped at 100, with one decimal under 10%. */
export function share(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const pct = Math.min(100, (part / total) * 100);
  const one = Number(pct.toFixed(1));
  return one >= 10 ? `${Math.round(pct)}%` : `${one}%`;
}

export const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** A reported price, and how many of the requests reported one when not all did. */
function price(t: UsageTotals): string {
  if (t.costUsd === null) return "";
  return t.requestsWithoutCost > 0 ? `${money(t.costUsd)} from ${t.requestsWithCost} of ${t.requests} priced` : `${money(t.costUsd)} reported`;
}

/** Under the total price: how much of the range it covers. An unpriced request is unknown, never $0. */
export function priceCoverage(t: UsageTotals): string | undefined {
  if (t.requestsWithoutCost === 0) return undefined;
  if (t.requestsWithCost === 0) return "No request reported a price";
  return `${t.requestsWithCost.toLocaleString()} of ${plural(t.requests, "request")} priced · ${t.requestsWithoutCost.toLocaleString()} unpriced, not $0`;
}

/** Why requests have no API-equivalent estimate, as the owner reads it. */
export const GAP_LABEL: Record<EstimateGap, string> = {
  not_recorded: "Recorded before Apollo kept per-call detail",
  no_usage: "Provider reported no tokens",
  provider: "Provider gives no per-call detail to price",
  model: "No published rate for the model",
  cache_write_lifetime: "Cache-write lifetime not reported",
  pricing_condition: "Tier, speed or region outside the rate cards",
  incomplete: "Not every model call could be read",
  rate_expired: "Published rate no longer valid",
};

/**
 * An estimate, named for what it is: the likely charge when every priced request was pay-per-use on the owner's key, an
 * API equivalent when none was, and both parts when mixed. With how many requests it covers when not all; empty when none
 * was estimated. Older cores send none.
 */
export function estimate(t: UsageTotals): string {
  if (t.apiEstimateUsd === null || t.apiEstimateUsd === undefined) return "";
  const n = t.requestsEstimated ?? 0;
  const billed = t.billedEstimateUsd ?? null;
  const equivalent = t.apiEstimateUsd - (billed ?? 0);
  const what = billed === null || (t.requestsBilledEstimated ?? 0) === 0
    ? `${money(t.apiEstimateUsd)} API-equivalent`
    : (t.requestsBilledEstimated ?? 0) === n ? `${money(billed)} likely charge` : `${money(billed)} likely charge + ${money(equivalent)} API-equivalent`;
  return n < t.requests ? `${what} from ${n} of ${t.requests}` : what;
}

/** The estimate's parts: what pay-per-use keys were likely charged, and subscriptions' API equivalent. Null from older cores. */
export function estimateParts(t: UsageTotals): { billed: number | null; billedRequests: number; equivalent: number | null; equivalentRequests: number } | null {
  if (t.billedEstimateUsd === undefined || t.requestsBilledEstimated === undefined) return null;
  const billedRequests = t.requestsBilledEstimated;
  const equivalentRequests = (t.requestsEstimated ?? 0) - billedRequests;
  const equivalent = t.apiEstimateUsd == null || equivalentRequests === 0 ? null : t.apiEstimateUsd - (t.billedEstimateUsd ?? 0);
  return { billed: billedRequests ? t.billedEstimateUsd : null, billedRequests, equivalent, equivalentRequests };
}

/**
 * Money spent on pay-per-use keys in the range: requests priced at their provider's own rates or with a price the
 * provider reported, plus what providers' own records say (fal, which also counts requests made outside Apollo).
 */
export function spendTile(t: UsageAnalytics, name: (provider: string) => string): { value: string; note: string } {
  const ledger = t.payPerUseUsd ?? t.billedEstimateUsd ?? null;
  const requests = t.requestsPayPerUse ?? t.requestsBilledEstimated ?? 0;
  const external = (t.externalSpend ?? []).filter((e) => e.usd > 0);
  if (ledger === null && !external.length) return { value: "—", note: "No pay-per-use spending in this range" };
  const total = (ledger ?? 0) + external.reduce((s, e) => s + e.usd, 0);
  const parts = [
    requests ? `${money(ledger ?? 0)} from ${plural(requests, "request")} on your keys` : null,
    ...external.map((e) => `${money(e.usd)} ${name(e.provider)} by its own records`),
  ].filter(Boolean);
  return { value: money(total), note: `${parts.join(" + ")} · subscriptions not included` };
}

/** How much of the range has a price: over the requests that used tokens, as requests without tokens cost nothing to price. */
export function pricedShare(t: UsageTotals): { value: string; note: string } | null {
  if (t.requestsEstimated === undefined) return null;
  const priced = t.requestsEstimated;
  const used = t.requestsWithUsage;
  const none = t.requestsWithoutUsage;
  return {
    value: used ? share(priced, used) : "—",
    note: `${priced.toLocaleString()} of ${plural(used, "request")} that used tokens${none ? ` · ${none.toLocaleString()} used none` : ""}${t.requestsRecovered ? ` · ${t.requestsRecovered.toLocaleString()} recovered from logs` : ""}`,
  };
}

/**
 * A provider's own figure for what its key has spent, beside what Apollo priced for it at the same provider's rates over
 * every recorded request. The gap is usage Apollo never saw (another app on the key, requests before Apollo recorded) or
 * price changes; it is shown, never hidden.
 */
export function reconcile(spentUsd: number, recordedUsd: number): string {
  return `${money(recordedUsd)} of ${money(spentUsd)} (${spentUsd > 0 ? share(recordedUsd, spentUsd) : "0%"})`;
}

/** Under the estimate: its coverage. A request without one is not $0. */
export function estimateCoverage(t: UsageTotals): string | undefined {
  if (t.requestsEstimated === undefined) return "Not available from this core";
  if (t.requestsEstimated === 0) return "No request could be priced exactly";
  const missing = t.requests - t.requestsEstimated;
  return missing > 0 ? `${t.requestsEstimated.toLocaleString()} of ${plural(t.requests, "request")} priced · ${missing.toLocaleString()} not estimated, not $0` : `All ${plural(t.requests, "request")} priced`;
}

/**
 * Requests with no tokens, split where the core says why: stopped or steered before the provider reported any, and
 * failed or refused (a usage limit, usually before reaching the model). The rest finished without reporting.
 */
export function withoutTokens(t: UsageTotals): string {
  const cut = t.requestsWithoutUsageCutOff ?? 0;
  const failed = t.requestsWithoutUsageFailed ?? 0;
  const rest = t.requestsWithoutUsage - cut - failed;
  const why = [cut ? `${cut.toLocaleString()} cut off` : null, failed ? `${failed.toLocaleString()} failed or refused` : null, rest > 0 && (cut || failed) ? `${rest.toLocaleString()} not reported` : null].filter(Boolean);
  return `${t.requestsWithoutUsage.toLocaleString()} without tokens${why.length ? ` (${why.join(", ")})` : ""}`;
}

/** Under the request count: requests without tokens, and model calls made inside requests that ran their own loop. */
export function requestNote(t: UsageTotals): string | undefined {
  const parts = [
    t.requestsWithoutUsage ? withoutTokens(t) : null,
    t.requestsWithModelCalls ? `${plural(t.requestsWithModelCalls, "request")} made ${(t.modelCalls ?? 0).toLocaleString()} model calls` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

function Stat({ label, value, note, className }: { label: string; value: string; note?: string; className?: string }) {
  return (
    <div className={`analytics-stat${className ? ` ${className}` : ""}`}>
      <dt>{label}</dt>
      <dd><strong>{value}</strong>{note && <small>{note}</small>}</dd>
    </div>
  );
}

/**
 * Reported tokens per UTC day, oldest on the left: cache reads, the rest of the input, then output, stacked to scale.
 * Only days the ledger returned are drawn; the table beside it carries the same numbers for reading.
 */
function DayChart({ days }: { days: AnalyticsDay[] }) {
  const max = Math.max(0, ...days.map((d) => d.inputTokens + d.outputTokens));
  if (max <= 0) return <p className="settings-empty">No tokens reported on these days.</p>;
  const pct = (n: number) => `${Math.max(0, (n / max) * 100)}%`;
  return (
    <div className="analytics-chart" aria-hidden="true">
      {days.map((d) => (
        <div className="analytics-chart-day" key={d.day} title={`${d.day}: ${tokenCount(d.inputTokens)} input (${tokenCount(d.cacheReadTokens)} cache read) · ${tokenCount(d.outputTokens)} output`}>
          <i className="analytics-k-output" style={{ height: pct(d.outputTokens) }} />
          <i className="analytics-k-input" style={{ height: pct(d.inputTokens - Math.min(d.cacheReadTokens, d.inputTokens)) }} />
          <i className="analytics-k-cache" style={{ height: pct(Math.min(d.cacheReadTokens, d.inputTokens)) }} />
        </div>
      ))}
    </div>
  );
}

/** Settings → Analytics. Every figure comes from the core's usage ledger; a provider that reported no number is left out. */
export function AnalyticsSection() {
  const { call, store } = useApp();
  const models = useStore(store, (s) => s.models);
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [report, setReport] = useState<UsageAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // What pay-per-use providers say their keys have spent, read beside the ledger and never waited for.
  const [spent, setSpent] = useState<{ provider: string; spentUsd: number }[]>([]);

  useEffect(() => {
    let live = true;
    call("usage/status", {}).then((status) => {
      if (!live) return;
      setSpent((status?.providers ?? []).flatMap((p) => (typeof p.balance?.spentUsd === "number" ? [{ provider: p.provider, spentUsd: p.balance.spentUsd }] : [])));
    }).catch(() => { /* an older core, or a provider that did not answer: no check to show */ });
    return () => { live = false; };
  }, [call, tick]);

  useEffect(() => {
    let live = true;
    setError(null);
    call("usage/analytics", { range }).then((next) => {
      if (live) setReport(next);
    }).catch((e: unknown) => {
      if (!live) return;
      setReport(null);
      setError(e instanceof RpcError ? e.message : "Could not read analytics.");
    });
    return () => { live = false; };
  }, [call, range, tick]);

  // Numbers for another range never sit under the selected one.
  const shown = report?.range === range ? report : null;
  const loading = !shown && !error;
  const days = shown ? [...shown.days].reverse().slice(0, DAYS_SHOWN) : [];
  const chartDays = shown ? shown.days.slice(-DAYS_SHOWN) : [];
  const estimated = shown ? shown.models.filter((m) => m.apiEstimateUsd !== null && m.apiEstimateUsd !== undefined) : [];
  const parts = shown ? estimateParts(shown) : null;
  const priced = shown ? pricedShare(shown) : null;
  const providerName = (id: string) => providerLabel(id, models);
  const checks = shown ? (shown.billedByProvider ?? []).flatMap((b) => {
    const s = spent.find((x) => x.provider === b.provider);
    return s ? [{ ...b, spentUsd: s.spentUsd }] : [];
  }) : [];

  return (
    <div className="analytics" aria-busy={loading}>
      <p className="settings-group-note usage-lead">Tokens providers reported for every model request Apollo made, including compaction, advisor, side questions and chat titles, plus OMP's sessions from before Apollo (their own request kind). Clearing or deleting a chat keeps its usage. A number the provider did not report is left out, not estimated. A Claude Code or Codex request counts once with all its model calls; older records kept only the last call. Reported price is only what a provider said it charged, not your bill; subscriptions report none. The API-equivalent estimate is separate and labeled below.</p>
      <div className="analytics-toolbar">
        <div className="analytics-ranges" role="group" aria-label="Time range">
          {RANGES.map((item) => (
            <button key={item.id} type="button" aria-pressed={range === item.id} onClick={() => setRange(item.id)}>{item.label}</button>
          ))}
        </div>
        <button type="button" className="analytics-refresh" onClick={() => { setReport(null); setTick((n) => n + 1); }}>Refresh</button>
      </div>
      {loading && <p className="settings-empty" role="status">Checking…</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {shown && shown.requests === 0 && <p className="settings-empty">No model requests recorded in this range.</p>}
      {shown && shown.requests > 0 && (
        <>
          <dl className="analytics-stats">
            <Stat label="Requests" value={shown.requests.toLocaleString()} note={requestNote(shown)} />
            <Stat label="Input processed" value={tokenCount(shown.inputTokens)} note="Every call's whole prompt, so context re-sent on each call counts again" />
            <Stat label="Cache read" value={tokenCount(shown.cacheReadTokens)} note={shown.inputTokens > 0 ? `${share(shown.cacheReadTokens, shown.inputTokens)} of input` : undefined} />
            <Stat label="Output" value={tokenCount(shown.outputTokens)} note={shown.requestsWithReasoning ? `${tokenCount(shown.reasoningTokens ?? 0)} reasoning in ${plural(shown.requestsWithReasoning, "request")}` : undefined} />
            {shown.requestsWithCacheWrite ? <Stat label="Cache write" value={tokenCount(shown.cacheWriteTokens ?? 0)} note={`Reported by ${shown.requestsWithCacheWrite.toLocaleString()} of ${plural(shown.requests, "request")}`} /> : null}
            {/* A reported price only where a provider gave one; every provider here may report none. */}
            {(shown.costUsd !== null || !parts) && <Stat label="Reported price" value={shown.costUsd === null ? "—" : money(shown.costUsd)} note={priceCoverage(shown) ?? "In USD, as providers reported it"} />}
            {parts ? (
              <>
                {(() => { const s = spendTile(shown, providerName); return <Stat label="Likely spend" value={s.value} note={s.note} />; })()}
                <Stat className="analytics-stat-estimate" label="API-equivalent" value={parts.equivalent === null ? "—" : money(parts.equivalent)} note={parts.equivalentRequests ? `Subscriptions at API list prices, not a bill · ${plural(parts.equivalentRequests, "request")}` : "No subscription request priced"} />
                {priced && <Stat label="Priced" value={priced.value} note={priced.note} />}
              </>
            ) : (
              <Stat className="analytics-stat-estimate" label="API-equivalent estimate" value={shown.apiEstimateUsd == null ? "—" : money(shown.apiEstimateUsd)} note={estimateCoverage(shown)} />
            )}
          </dl>

          <section className="settings-group analytics-days" aria-label="Days">
            <header className="settings-group-head"><h4>Days</h4><span className="usage-account">UTC{shown.days.length > DAYS_SHOWN ? ` · latest ${DAYS_SHOWN} of ${shown.days.length}` : ""}{chartDays.length > 1 ? ` · ${chartDays[0]!.day} to ${chartDays.at(-1)!.day}` : ""}</span></header>
            <div className="settings-group-body">
              <div className="analytics-chart-card">
                <div className="analytics-legend" aria-hidden="true"><span><i className="analytics-k-input" />Uncached input</span><span><i className="analytics-k-cache" />Cache read</span><span><i className="analytics-k-output" />Output</span></div>
                <DayChart days={chartDays} />
              </div>
              <details className="analytics-day-list">
                <summary>Each day</summary>
                {days.map((day) => (
                  <div className="settings-row analytics-day" key={day.day}>
                    <span>{day.day}<small>{plural(day.requests, "request")} · {tokenCount(day.cacheReadTokens)} cache read{day.costUsd === null ? "" : ` · ${price(day)}`}{estimate(day) ? ` · ${estimate(day)}` : ""}</small></span>
                    <strong>{tokenCount(day.inputTokens + day.outputTokens)}</strong>
                  </div>
                ))}
              </details>
            </div>
          </section>

          <div className="analytics-breakdowns">
            <section className="settings-group" aria-label="Models">
              <div className="settings-group-body">
                <table className="analytics-table">
                  <thead><tr><th scope="col">Models</th><th scope="col" className="num">Tokens</th><th scope="col" className="num">Input</th><th scope="col" className="num">Output</th><th scope="col" className="num">Price</th></tr></thead>
                  <tbody>
                    {shown.models.map((model) => {
                      const est = estimate(model);
                      return (
                        <tr className="analytics-model" key={model.model}>
                          <th scope="row">{modelLabel(model.model)}<small>{providerName(model.provider)} · {plural(model.requests, "request")}{model.requestsWithoutUsage ? ` · ${model.requestsWithoutUsage} without tokens` : ""} · {tokenCount(model.cacheReadTokens)} cache read</small></th>
                          <td className="num"><strong>{tokenCount(model.inputTokens + model.outputTokens)}</strong></td>
                          <td className="num">{tokenCount(model.inputTokens)}</td>
                          <td className="num">{tokenCount(model.outputTokens)}</td>
                          <td className="num analytics-price" data-none={(model.costUsd === null && !est) || undefined}>{model.costUsd !== null ? price(model) : est || "no price reported"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            {shown.sources.length > 0 && (
              <section className="settings-group" aria-label="Request kinds">
                <div className="settings-group-body">
                  <table className="analytics-table">
                    <thead><tr><th scope="col">Request kinds</th><th scope="col" className="num">Requests</th><th scope="col" className="num">Tokens</th></tr></thead>
                    <tbody>
                      {shown.sources.map((s) => (
                        <tr className="analytics-kind" key={s.source}>
                          <th scope="row">{SOURCE_LABEL[s.source] ?? s.source}{s.costUsd !== null && <small>{price(s)}</small>}</th>
                          <td className="num">{s.requests.toLocaleString()}</td>
                          <td className="num"><strong>{tokenCount(s.inputTokens + s.outputTokens)}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>

          <section className="settings-group analytics-estimate" aria-label="API-equivalent estimate">
            <header className="settings-group-head"><h4>{parts ? "Prices and estimates" : "API-equivalent estimate"}</h4><span className="analytics-estimate-tag">Estimate · not a bill</span></header>
            <div className="settings-group-body">
              <p className="settings-row analytics-note">What the calls Apollo could price exactly would cost at the providers' published API list rates. It is not a bill and not what a subscription costs: OpenAI says API prices do not estimate included Codex usage. Reported price above is separate.{parts ? " Likely spend is the part priced at a pay-per-use provider's own rates on your key (DeepSeek's API, a custom API that publishes its prices); earlier requests are priced at the rates read on the date shown." : ""}</p>
              {checks.map((c) => (
                <div className="settings-row analytics-day analytics-check" key={`check-${c.provider}`}>
                  <span>{providerName(c.provider)} says this key has spent {money(c.spentUsd)}<small>Apollo priced {reconcile(c.spentUsd, c.usd)} from {plural(c.requestsWithUsage, "request")} it recorded with tokens, at {providerName(c.provider)}'s rates. The rest is usage Apollo never saw or earlier prices.</small></span>
                  <strong>{c.spentUsd > 0 ? share(c.usd, c.spentUsd) : "—"}</strong>
                </div>
              ))}
              {estimated.map((m) => (
                <div className="settings-row analytics-day" key={m.model}>
                  <span>{modelLabel(m.model)}<small>{providerName(m.provider)} · {estimateCoverage(m)}</small></span>
                  <strong>{estimate(m)}</strong>
                </div>
              ))}
              {(shown.estimateGaps ?? []).map((g) => (
                <div className="settings-row analytics-day" key={g.gap}>
                  <span>{GAP_LABEL[g.gap] ?? g.gap}<small>not estimated</small></span>
                  <strong>{plural(g.requests, "request")}</strong>
                </div>
              ))}
              {(shown.rateCards ?? []).map((card) => (
                <div className="settings-row analytics-day" key={card.id}>
                  <span>{card.label}<small>Read {card.retrieved} from {card.sources.map((url, i) => <span key={url}>{i ? ", " : ""}<a href={url} target="_blank" rel="noreferrer">{new URL(url).hostname}</a></span>)} · {card.scope}</small></span>
                </div>
              ))}
            </div>
          </section>

          {(shown.chats ?? []).length > 0 && (
            <section className="settings-group" aria-label="Chats">
              <header className="settings-group-head"><h4>Chats</h4><span className="usage-account">Heaviest {shown.chats!.length}</span></header>
              <div className="settings-group-body">
                {shown.chats!.map((c) => (
                  <div className="settings-row analytics-day" key={c.threadId}>
                    <span>{c.title ?? "Deleted chat"}<small>{c.parentThreadId ? "Agent · " : ""}{plural(c.requests, "request")}{c.costUsd === null ? "" : ` · ${price(c)}`}{estimate(c) ? ` · ${estimate(c)}` : ""}</small></span>
                    <strong>{tokenCount(c.inputTokens + c.outputTokens)}</strong>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
