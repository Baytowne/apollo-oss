// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/state.ts and
// packages/tui/src/apps/autoresearch-data.ts (baseline, best kept and confidence math).
import type { Autoresearch, ExperimentRun, MetricDirection } from "@apollo/protocol";

export const isBetter = (current: number, best: number, direction: MetricDirection) => (direction === "lower" ? current < best : current > best);

/** Logged runs (pending excluded) of a segment. */
export function currentResults(runs: readonly ExperimentRun[], segment: number): ExperimentRun[] {
  return runs.filter((r) => r.status !== null && r.segment === segment);
}

/** The first unflagged kept run of the segment. */
export function findBaselineResult(runs: readonly ExperimentRun[], segment: number): ExperimentRun | null {
  return currentResults(runs, segment).find((r) => r.status === "keep" && !r.flagged) ?? null;
}

export function bestKeptResult(runs: readonly ExperimentRun[], segment: number, direction: MetricDirection): ExperimentRun | null {
  let best: ExperimentRun | null = null;
  for (const r of currentResults(runs, segment)) {
    if (r.status !== "keep" || r.flagged || r.metric === null) continue;
    if (!best || isBetter(r.metric, best.metric!, direction)) best = r;
  }
  return best;
}

export function sortedMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
}

/** |best kept − baseline| in multiples of the median absolute deviation; null below three positive runs or with no spread. */
export function computeConfidence(runs: readonly ExperimentRun[], segment: number, direction: MetricDirection): number | null {
  const current = currentResults(runs, segment).filter((r) => !r.flagged && (r.metric ?? 0) > 0);
  if (current.length < 3) return null;
  const values = current.map((r) => r.metric!);
  const median = sortedMedian(values);
  const mad = sortedMedian(values.map((v) => Math.abs(v - median)));
  if (mad === 0) return null;
  const baseline = findBaselineResult(runs, segment)?.metric ?? null;
  if (baseline === null) return null;
  let bestKept: number | null = null;
  for (const r of current) if (r.status === "keep" && (bestKept === null || isBetter(r.metric!, bestKept, direction))) bestKept = r.metric!;
  if (bestKept === null || bestKept === baseline) return null;
  return Math.abs(bestKept - baseline) / mad;
}

/** The run waiting for `log_experiment`: finished, not logged. */
export function pendingRun(a: Autoresearch | null | undefined): ExperimentRun | null {
  const last = a?.runs.at(-1);
  return last && last.status === null ? last : null;
}

/** Display summary for the panel and the prompt. */
export function summary(a: Autoresearch) {
  const s = a.session;
  const segment = s?.segment ?? 0;
  const results = currentResults(a.runs, segment);
  return {
    results,
    baseline: findBaselineResult(a.runs, segment),
    best: s ? bestKeptResult(a.runs, segment, s.direction) : null,
    confidence: s ? computeConfidence(a.runs, segment, s.direction) : null,
  };
}
