// Autoresearch: an autonomous experiment loop on the chat's project.
// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch (storage.ts, types.ts).

export type ExperimentStatus = "keep" | "discard" | "crash" | "checks_failed";
export type MetricDirection = "lower" | "higher";
/** Opaque structured learnings a run or log carries (OMP's ASI). */
export type AsiValue = string | number | boolean | null | AsiValue[] | { [key: string]: AsiValue };

/** The configured benchmark session, set by `init_experiment`; null on `Autoresearch` while the harness is being set up. */
export interface ExperimentSession {
  name: string;
  primaryMetric: string;
  metricUnit: string;
  direction: MetricDirection;
  secondaryMetrics: string[];
  scopePaths: string[];
  offLimits: string[];
  constraints: string[];
  /** Runs per segment before the loop turns itself off; null: no cap. */
  maxIterations: number | null;
  /** Bumped by `init_experiment new_segment`: a fresh baseline. */
  segment: number;
  branch: string | null;
  baselineCommit: string | null;
  /** Durable playbook from `update_notes`, put in the system prompt every turn. */
  notes: string;
  createdAt: string;
}

/** One `run_experiment`; `status` null while it waits for `log_experiment`. */
export interface ExperimentRun {
  id: number;
  segment: number;
  startedAt: string;
  durationMs: number | null;
  exitCode: number | null;
  timedOut: boolean;
  parsedPrimary: number | null;
  parsedMetrics: Record<string, number> | null;
  parsedAsi: Record<string, AsiValue> | null;
  preRunDirtyPaths: string[];
  status: ExperimentStatus | null;
  description: string | null;
  metric: number | null;
  metrics: Record<string, number> | null;
  asi: Record<string, AsiValue> | null;
  commit: string | null;
  /** Improvement over baseline in multiples of the noise floor; null below three runs. */
  confidence: number | null;
  modifiedPaths: string[];
  scopeDeviations: string[];
  justification: string | null;
  flagged: boolean;
  flaggedReason: string | null;
  loggedAt: string | null;
}

/** `Thread.autoresearch`: the loop's mode, goal, session and run history. */
export interface Autoresearch {
  /** active: tools offered and turns continue; off: kept for `resume`. */
  status: "active" | "off";
  goal: string | null;
  /** Branch the loop started on (an `autoresearch/*` one when the repo allowed); null outside git. */
  branch: string | null;
  session: ExperimentSession | null;
  /** Logged runs, oldest first, plus at most one pending run at the end. */
  runs: ExperimentRun[];
  /** Set while `run_experiment` runs. */
  running: { runId: number; startedAt: string } | null;
  /** Why the loop turned off (owner stop, cap reached, stopped run). */
  stopReason: string | null;
  nextRunId: number;
  createdAt: string;
}
