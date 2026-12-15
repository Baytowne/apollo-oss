// The autoresearch loop above the composer: metric, best result, attempts and the latest logged experiments.
// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/tui/src/apps/autoresearch-dashboard.ts.
import type { Autoresearch, ExperimentRun, Thread } from "@apollo/protocol";
import { usePanelOpen } from "./RunPanels";
import "./experiment.css";

const RECENT = 5;

/** OMP's formatNum: integers as is, others to two decimals, unit appended. */
export function formatMetric(value: number | null, unit: string): string {
  if (value === null) return "-";
  return `${Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${unit}`;
}

/** Logged runs of the current segment, the baseline (first unflagged keep) and the best unflagged keep. */
export function experimentSummary(a: Autoresearch) {
  const s = a.session;
  const segment = s?.segment ?? 0;
  const logged = a.runs.filter((r) => r.status !== null && r.segment === segment);
  const kept = logged.filter((r) => r.status === "keep" && !r.flagged && r.metric !== null);
  const better = (x: number, y: number) => (s?.direction === "higher" ? x > y : x < y);
  const best = kept.reduce<ExperimentRun | null>((b, r) => (!b || better(r.metric!, b.metric!) ? r : b), null);
  const pending = a.runs.at(-1)?.status === null ? a.runs.at(-1)! : null;
  return { logged, baseline: kept[0] ?? null, best, pending };
}

const STATUS_LABEL: Record<NonNullable<ExperimentRun["status"]>, string> = { keep: "kept", discard: "discarded", crash: "crashed", checks_failed: "checks failed" };

export function ExperimentPanel({ thread }: { thread: Thread }) {
  const [open, toggle] = usePanelOpen("autoresearch", true);
  const a = thread.autoresearch;
  if (!a) return null;
  const s = a.session;
  const unit = s?.metricUnit ?? "";
  const { logged, baseline, best, pending } = experimentSummary(a);
  const running = a.running && thread.status !== "idle" ? a.running : null;
  const delta = best && baseline && baseline.metric ? ((best.metric! - baseline.metric) / baseline.metric) * 100 : null;
  const state = running ? `running #${running.runId}` : a.status === "active" ? (s ? "on" : "setting up") : "off";
  return (
    <section className={`experiment-panel experiment-${a.status}`} aria-label="Autoresearch">
      <button type="button" className="run-panel-head" aria-expanded={open} onClick={toggle}>
        <span className="caret" aria-hidden="true" />
        <span className="experiment-title">Autoresearch</span>
        <span className="experiment-state">{state}</span>
        {s && <span className="experiment-metric">{s.primaryMetric} ({s.direction} is better)</span>}
        {best && (
          <span className="experiment-best">
            best {formatMetric(best.metric, unit)}
            {delta !== null && delta !== 0 && ` (${delta > 0 ? "+" : ""}${delta.toFixed(1)}%)`}
          </span>
        )}
        <span className="experiment-count">
          {logged.length}
          {s?.maxIterations ? `/${s.maxIterations}` : ""} {logged.length === 1 && !s?.maxIterations ? "run" : "runs"}
        </span>
      </button>
      {open && (
        <div className="experiment-body">
          {!s && <p className="experiment-note">{a.goal ? `Building the benchmark for: ${a.goal}` : "Describe what to optimize."}</p>}
          {a.status === "off" && a.stopReason && <p className="experiment-note">{a.stopReason}</p>}
          {(logged.length > 0 || pending) && (
            <ol className="experiment-list">
              {logged.slice(-RECENT).map((r) => (
                <li key={r.id} className={`experiment-run run-${r.status}${r.flagged ? " run-flagged" : ""}${best?.id === r.id ? " run-best" : ""}`}>
                  <span className="run-id">#{r.id}</span>
                  <span className="run-status">{STATUS_LABEL[r.status!]}</span>
                  <span className="run-metric">{formatMetric(r.metric, unit)}</span>
                  <span className="run-desc" title={r.flaggedReason ?? undefined}>{r.description}{r.flagged ? " (flagged)" : ""}</span>
                </li>
              ))}
              {pending && !running && (
                <li key={pending.id} className="experiment-run run-pending">
                  <span className="run-id">#{pending.id}</span>
                  <span className="run-status">not logged</span>
                  <span className="run-metric">{formatMetric(pending.parsedPrimary, unit)}</span>
                  <span className="run-desc">{pending.exitCode === 0 && !pending.timedOut ? "passed" : "failed"}</span>
                </li>
              )}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
