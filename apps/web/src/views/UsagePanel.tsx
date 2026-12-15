import type { UsageReport, UsageWindow } from "@apollo/protocol";

export function until(ms: number, now: number): string {
  const s = Math.max(0, (ms - now) / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s - d * 86400) / 3600);
  const m = Math.floor((s - d * 86400 - h * 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/** A successful report older than this reads as stale: its numbers are the last check, not now. */
export const STALE_AFTER_MS = 300_000;

export const tone = (used: number) => (used >= 1 ? "bad" : used >= 0.9 ? "bad" : used >= 0.7 ? "warm" : "ok");

export function windowValue(w: UsageWindow): string {
  if (w.status === "exhausted" || w.usedFraction >= 1) return "Used up";
  if (w.unit && w.unit !== "percent" && w.limit !== undefined && w.used !== undefined) {
    const used = w.unit === "usd" ? `$${w.used.toFixed(2)}` : String(Math.round(w.used));
    const limit = w.unit === "usd" ? `$${w.limit.toFixed(2)}` : String(w.limit);
    return `${used} / ${limit}`;
  }
  return `${Math.round(Math.max(0, Math.min(1, 1 - w.usedFraction)) * 100)}% left`;
}

/** The window that actually blocks the plan, if one is used up. Model-specific windows do not hide a plan that is still open. */
export function blocking(report: UsageReport | null): UsageWindow | null {
  if (!report) return null;
  return report.windows.find((w) => !w.scope && (w.status === "exhausted" || w.usedFraction >= 1)) ?? null;
}

function exhaustedScope(report: UsageReport): UsageWindow | null {
  return report.windows.find((w) => !!w.scope && (w.status === "exhausted" || w.usedFraction >= 1)) ?? null;
}

/**
 * Credits the account already holds, exactly as the provider reported them: a finite count above zero that the provider
 * did not call unusable. Zero, unlimited, missing or unreadable credits return null; nothing is estimated or spent here.
 */
export function existingCredits(report: UsageReport | null): number | null {
  const credits = report?.balance?.usable === false ? undefined : report?.balance?.credits;
  return typeof credits === "number" && Number.isFinite(credits) && credits > 0 ? credits : null;
}

export const creditCount = (credits: number) => `${credits.toLocaleString("en-US", { maximumFractionDigits: credits < 1 ? 2 : 0 })} existing credits`;

/** A used-up plan window: with credits the account already holds it is past its plan allowance, not out of usage. */
export function PlanLimitNotice({ window: w, credits, now, stale = false }: { window: UsageWindow; credits: number | null; now: number; stale?: boolean }) {
  const back = w.resetsAt !== undefined ? ` · back in ${until(w.resetsAt, now)}` : "";
  if (credits === null) return <p className="usage-out" role="status"><strong>Out of usage</strong><span>{w.label}{back}</span></p>;
  return <p className="usage-out" data-credits="" role="status"><strong>Plan allowance used up</strong><span>{w.label}{back} · {creditCount(credits)} {stale ? "at last check" : "left"}</span></p>;
}

export function WindowRow({ w, now }: { w: UsageWindow; now: number }) {
  const out = w.status === "exhausted" || w.usedFraction >= 1;
  const left = Math.max(0, Math.min(1, 1 - w.usedFraction));
  return (
    <div className={`usage-window${out ? " out" : ""}`}>
      <div className="usage-window-top">
        <span>{w.label}</span>
        <strong data-tone={tone(w.usedFraction)}>{windowValue(w)}</strong>
      </div>
      <div className="usage-bar" role="meter" aria-label={`${w.label} remaining`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(left * 100)}><i data-tone={tone(w.usedFraction)} style={{ width: `${Math.round(left * 100)}%` }} /></div>
      {w.resetsAt !== undefined && <small>{out ? "Back" : "Resets"} {w.resetsAt - now > 86_400_000 ? "" : "in "}<time dateTime={new Date(w.resetsAt).toISOString()} title={new Date(w.resetsAt).toLocaleString()}>{w.resetsAt - now > 86_400_000 ? new Date(w.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : until(w.resetsAt, now)}</time></small>}
    </div>
  );
}

/** One line for the model picker: out first, otherwise the tightest window. */
export function UsageGlance({ report, now }: { report: UsageReport | null; now: number }) {
  if (!report) return <p className="usage-glance">Checking usage…</p>;
  if (report.error) return <p className="usage-glance">{report.balance ? `${report.balance.label} · Stale. ` : ""}{report.error}</p>;
  const blocked = blocking(report);
  if (blocked) return <PlanLimitNotice window={blocked} credits={existingCredits(report)} now={now} stale={!!report.fetchedAt && now - report.fetchedAt > STALE_AFTER_MS} />;
  const scopedOut = exhaustedScope(report);
  if (scopedOut) {
    return <p className="usage-out" role="status"><strong>{scopedOut.scope} is out of usage</strong>{scopedOut.resetsAt !== undefined && <span>Back in {until(scopedOut.resetsAt, now)}</span>}</p>;
  }
  if (report.balance && report.windows.length === 0) return <p className="usage-glance">{report.balance.label}</p>;
  const tight = [...report.windows].sort((a, b) => b.usedFraction - a.usedFraction)[0];
  if (!tight) return <p className="usage-glance">Usage: Not provided</p>;
  return <p className="usage-glance">{tight.label} · {windowValue(tight)}{tight.resetsAt !== undefined ? ` · resets in ${until(tight.resetsAt, now)}` : ""}</p>;
}
