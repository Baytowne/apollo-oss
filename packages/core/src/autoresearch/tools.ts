// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/tools/init-experiment.ts,
// run-experiment.ts, log-experiment.ts and update-notes.ts. State lives on `Thread.autoresearch` instead of SQLite, and
// git and the harness run through the chat connection's Runner.
import type { Runner, ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { Autoresearch, ExperimentRun, ExperimentSession, ExperimentStatus } from "@apollo/protocol";
import { isRecord } from "../guards.js";
import { AUTORESEARCH_BRANCH_PREFIX, commitAll, commitFiles, currentBranch, dirtyPaths, headSha, revertExperiment } from "./git.js";
import {
  dedupeStrings,
  ensureNumericMetricMap,
  formatNum,
  inferMetricUnitFromName,
  mergeAsi,
  normalizePathSpec,
  parseAsiLines,
  parseMetricLines,
  pathMatchesSpec,
  sanitizeAsi,
  tail,
  EXPERIMENT_MAX_BYTES,
} from "./helpers.js";
import { computeConfidence, currentResults, findBaselineResult, bestKeptResult, pendingRun } from "./state.js";

export const HARNESS_FILENAME = "autoresearch.sh";
export const HARNESS_COMMAND = `bash ${HARNESS_FILENAME}`;
export const DEFAULT_TIMEOUT_SECONDS = 600;
const RUN_MAX_OUTPUT = 1024 * 1024;
const MAX_NOTES = 20_000;
const MAX_TEXT = 2_000;
const STATUSES: readonly ExperimentStatus[] = ["keep", "discard", "crash", "checks_failed"];
const HARNESS_COMMIT_TITLE = "autoresearch: harness setup";

export const AUTORESEARCH_TOOLS: ToolDefinition[] = [
  {
    name: "init_experiment",
    description:
      "Initialize or reconfigure the autoresearch session. On first call (Phase 1 → Phase 2 transition), requires `./autoresearch.sh` to exist and pending harness changes are auto-committed on an autoresearch branch. Pass `new_segment: true` to start a fresh baseline within an existing session.",
    tier: "exec",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "experiment name" },
        goal: { type: "string", description: "session goal" },
        primary_metric: { type: "string", description: "primary metric name" },
        metric_unit: { type: "string", description: "metric unit (e.g. ms, µs, mb)" },
        direction: { type: "string", enum: ["lower", "higher"], description: "better direction (default lower)" },
        secondary_metrics: { type: "array", items: { type: "string" }, description: "secondary metric names" },
        scope_paths: { type: "array", items: { type: "string" }, description: "expected-to-modify paths" },
        off_limits: { type: "array", items: { type: "string" }, description: "off-limits paths" },
        constraints: { type: "array", items: { type: "string" }, description: "free-form constraints" },
        max_iterations: { type: "number", description: "soft iteration cap per segment" },
        new_segment: { type: "boolean", description: "bump to a new segment in existing session" },
      },
      required: ["name", "primary_metric"],
    },
  },
  {
    name: "run_experiment",
    description: `Run the benchmark (\`${HARNESS_COMMAND}\`). Output is captured; \`METRIC name=value\` and \`ASI key=value\` lines printed by the command are parsed.`,
    tier: "exec",
    inputSchema: { type: "object", properties: { timeout_seconds: { type: "number", description: `timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS})` } } },
  },
  {
    name: "log_experiment",
    description:
      "Log the result of the latest run_experiment. Records the metric, optional ASI metadata, modified paths, and scope deviations. On `keep`, modified files are committed; on `discard`/`crash`/`checks_failed`, the worktree is reverted. Pass `flag_runs` to mark earlier runs as suspect; flagged runs are excluded from baseline and best-metric math.",
    tier: "exec",
    inputSchema: {
      type: "object",
      properties: {
        metric: { type: "number", description: "primary metric value" },
        status: { type: "string", enum: [...STATUSES], description: "run outcome" },
        description: { type: "string", description: "short run description" },
        metrics: { type: "object", additionalProperties: { type: "number" }, description: "secondary metrics" },
        asi: { type: "object", description: "free-form structured metadata" },
        commit: { type: "string", description: "override recorded commit hash" },
        justification: { type: "string", description: "required when keeping a scope-deviating run" },
        flag_runs: {
          type: "array",
          description: "flag earlier runs as suspect",
          items: {
            type: "object",
            properties: { run_id: { type: "integer", description: "run id to flag" }, reason: { type: "string", description: "why this run is suspect" } },
            required: ["run_id", "reason"],
          },
        },
      },
      required: ["metric", "status", "description"],
    },
  },
  {
    name: "update_notes",
    description:
      "Persist the durable autoresearch playbook (goal, scope notes, hypotheses, ideas backlog) on the active session. Pass `body` to replace the entire notes blob, or `append_idea` to append a single bullet under an `## Ideas` section.",
    tier: "write",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "replacement notes body" },
        append_idea: { type: "string", description: "append as bullet under Ideas instead of replacing body" },
      },
    },
  },
];

export const AUTORESEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(AUTORESEARCH_TOOLS.map((t) => t.name));

/** What a tool reaches: the project folder on the chat's connection and the thread's autoresearch state. */
export interface AutoresearchToolContext {
  root: string;
  runner: Runner;
  /** The current state, read fresh. */
  get(): Autoresearch | null;
  /** Applies `fn` to the current state and stores the result; null when the state is gone. */
  update(fn: (a: Autoresearch) => Autoresearch): Autoresearch | null;
  /**
   * The tool call's stop or steer. Runner.exec takes no signal, so a started command runs to its end; the tools check
   * it before the benchmark starts and before any commit or revert.
   */
  signal?: AbortSignal;
}

const fail = (text: string): ToolResult => ({ output: `Error: ${text}`, isError: true });
const stopped = (ctx: AutoresearchToolContext, what: string): ToolResult | null => (ctx.signal?.aborted ? fail(`stopped before ${what}`) : null);
const NO_SESSION = "no active autoresearch session for the current branch. Call init_experiment first.";
const now = () => new Date().toISOString();

function strings(v: unknown, field: string): string[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) return `${field} must be an array of strings`;
  return v;
}

function optString(v: unknown, field: string): string | undefined | { error: string } {
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : { error: `${field} must be a string` };
}

/** Runs one autoresearch tool; never throws for bad input. */
export async function runAutoresearchTool(name: string, input: unknown, ctx: AutoresearchToolContext): Promise<ToolResult> {
  const a = ctx.get();
  if (a?.status !== "active") return fail("autoresearch is not active. The owner starts it with /autoresearch.");
  if (!isRecord(input)) return fail("input must be an object");
  switch (name) {
    case "init_experiment":
      return initExperiment(input, ctx);
    case "run_experiment":
      return runExperiment(input, ctx);
    case "log_experiment":
      return logExperiment(input, ctx);
    case "update_notes":
      return updateNotes(input, ctx);
    default:
      return fail(`unknown autoresearch tool ${name}`);
  }
}

/** The session for the checked-out branch, as OMP's getActiveSessionForBranch. */
async function activeSession(ctx: AutoresearchToolContext): Promise<{ a: Autoresearch; session: ExperimentSession; branch: string | null } | null> {
  const a = ctx.get();
  if (!a?.session) return null;
  const branch = await currentBranch(ctx.runner, ctx.root);
  return a.session.branch === branch ? { a, session: a.session, branch } : null;
}

async function initExperiment(p: Record<string, unknown>, ctx: AutoresearchToolContext): Promise<ToolResult> {
  if (typeof p.name !== "string" || !p.name.trim()) return fail("name must be a non-empty string");
  if (typeof p.primary_metric !== "string" || !p.primary_metric.trim()) return fail("primary_metric must be a non-empty string");
  if (p.direction !== undefined && p.direction !== "lower" && p.direction !== "higher") return fail('direction must be "lower" or "higher"');
  if (p.max_iterations !== undefined && (typeof p.max_iterations !== "number" || !Number.isFinite(p.max_iterations))) return fail("max_iterations must be a number");
  if (p.new_segment !== undefined && typeof p.new_segment !== "boolean") return fail("new_segment must be a boolean");
  const goalIn = optString(p.goal, "goal");
  const unitIn = optString(p.metric_unit, "metric_unit");
  if (typeof goalIn === "object") return fail(goalIn.error);
  if (typeof unitIn === "object") return fail(unitIn.error);
  const lists = { scope_paths: strings(p.scope_paths, "scope_paths"), off_limits: strings(p.off_limits, "off_limits"), constraints: strings(p.constraints, "constraints"), secondary_metrics: strings(p.secondary_metrics, "secondary_metrics") };
  for (const v of Object.values(lists)) if (typeof v === "string") return fail(v);
  const scopePaths = dedupeStrings((lists.scope_paths as string[]).map(normalizePathSpec));
  const offLimits = dedupeStrings((lists.off_limits as string[]).map(normalizePathSpec));
  const constraints = dedupeStrings(lists.constraints as string[]);
  const secondaryMetrics = dedupeStrings(lists.secondary_metrics as string[]);
  const direction = (p.direction ?? "lower") as ExperimentSession["direction"];
  const metricUnit = unitIn ?? "";
  const maxIterations = typeof p.max_iterations === "number" && p.max_iterations > 0 ? Math.floor(p.max_iterations) : null;
  const name = p.name.trim();
  const primaryMetric = p.primary_metric.trim();

  const a = ctx.get()!;
  const goal = goalIn?.trim() || a.goal || null;
  const branch = await currentBranch(ctx.runner, ctx.root);
  const onAutoresearchBranch = branch?.startsWith(AUTORESEARCH_BRANCH_PREFIX) ?? false;
  const existing = a.session && a.session.branch === branch ? a.session : null;
  const newSegment = existing !== null && p.new_segment === true;
  const requiresHarness = !existing || newSegment;

  if (requiresHarness) {
    const harness = await ctx.runner.stat(`${ctx.root}/${HARNESS_FILENAME}`).catch(() => null);
    if (harness?.kind !== "file")
      return fail(
        `./${HARNESS_FILENAME} does not exist. Phase 1 of autoresearch is harness setup: write \`./${HARNESS_FILENAME}\` so it exits 0 and prints \`METRIC <name>=<value>\`, validate it via \`${HARNESS_COMMAND}\`, then call init_experiment again.`,
      );
  }

  let harnessCommitted = false;
  let commitWarning: string | null = null;
  if (requiresHarness && onAutoresearchBranch) {
    const halt = stopped(ctx, "committing the harness");
    if (halt) return halt;
    const message = [HARNESS_COMMIT_TITLE, "", `Benchmark entrypoint: ${HARNESS_COMMAND}`, goal ? `Goal: ${goal}` : `Session: ${name}`].join("\n");
    const r = await commitAll(ctx.runner, ctx.root, message);
    harnessCommitted = r.committed;
    if (r.error) commitWarning = `Failed to auto-commit harness changes: ${r.error}. Recording baseline at current HEAD; discard may not preserve uncommitted harness files.`;
  }
  const baselineCommit = await headSha(ctx.runner, ctx.root);

  const abandoned = existing && pendingRun(a) ? 1 : 0;
  const config = { name, primaryMetric, metricUnit, direction, secondaryMetrics, scopePaths, offLimits, constraints, maxIterations, branch };
  const session: ExperimentSession = existing
    ? { ...existing, ...config, ...(newSegment ? { segment: existing.segment + 1, baselineCommit } : {}) }
    : { ...config, segment: 0, baselineCommit, notes: "", createdAt: now() };
  const saved = ctx.update((cur) => ({
    ...cur,
    goal,
    session,
    // A new session starts a fresh history; reconfiguring abandons only the pending run.
    runs: existing ? cur.runs.filter((r) => r.status !== null) : [],
    running: null,
  }));
  if (!saved) return fail("autoresearch state is gone");

  const lines: string[] = [];
  if (abandoned) lines.push("Abandoned 1 pending run before reconfiguring.");
  if (harnessCommitted && baselineCommit) lines.push(`Committed harness setup at ${baselineCommit.slice(0, 12)}.`);
  if (commitWarning) lines.push(commitWarning);
  if (!existing) lines.push(`Started session: ${session.name}`);
  else if (newSegment) lines.push(`Bumped segment to ${session.segment} for session: ${session.name}`);
  else lines.push(`Updated session (segment ${session.segment}): ${session.name}`);
  lines.push(`Metric: ${session.primaryMetric} (${session.metricUnit || "unitless"}, ${session.direction} is better)`);
  lines.push(`Benchmark entrypoint: ${HARNESS_COMMAND}`);
  if (session.scopePaths.length) lines.push(`Files in scope: ${session.scopePaths.join(", ")}`);
  if (session.offLimits.length) lines.push(`Off limits: ${session.offLimits.join(", ")}`);
  if (session.maxIterations !== null) lines.push(`Max iterations per segment: ${session.maxIterations}`);
  if (session.branch) lines.push(`Active branch: ${session.branch}`);
  if (session.baselineCommit) lines.push(`Baseline commit: ${session.baselineCommit.slice(0, 12)}`);
  if (!existing) lines.push("Phase 2: iteration loop is active. Run the baseline experiment with `run_experiment` and log it.");
  else if (newSegment) lines.push("Run a fresh baseline for the new segment.");
  if (requiresHarness && !onAutoresearchBranch)
    lines.push("Note: not on a dedicated `autoresearch/*` branch: `log_experiment discard` will only revert run-modified files, not reset to baseline.");
  return { output: lines.join("\n") };
}

async function runExperiment(p: Record<string, unknown>, ctx: AutoresearchToolContext): Promise<ToolResult> {
  if (p.timeout_seconds !== undefined && (typeof p.timeout_seconds !== "number" || !Number.isFinite(p.timeout_seconds) || p.timeout_seconds <= 0))
    return fail("timeout_seconds must be a positive number");
  const active = await activeSession(ctx);
  if (!active) return fail(NO_SESSION);
  const { session } = active;
  const abandoned = pendingRun(active.a)?.id ?? null;
  const preRunDirtyPaths = (await dirtyPaths(ctx.runner, ctx.root)).map((d) => d.path);
  const halt = stopped(ctx, "starting the benchmark");
  if (halt) return halt;
  const startedAt = now();
  let runId = 0;
  const started = ctx.update((cur) => {
    runId = cur.nextRunId;
    return { ...cur, runs: cur.runs.filter((r) => r.status !== null), running: { runId, startedAt }, nextRunId: cur.nextRunId + 1 };
  });
  if (!started) return fail("autoresearch state is gone");

  const timeoutMs = Math.floor(((p.timeout_seconds as number | undefined) ?? DEFAULT_TIMEOUT_SECONDS) * 1000);
  const t0 = Date.now();
  let exitCode: number | null = null;
  let timedOut = false;
  let output = "";
  try {
    const r = await ctx.runner.exec("bash", { args: [HARNESS_FILENAME], cwd: ctx.root, timeoutMs, maxOutputBytes: RUN_MAX_OUTPUT });
    exitCode = r.exitCode;
    timedOut = r.timedOut;
    output = [r.stdout, r.stderr].filter(Boolean).join(r.stdout.endsWith("\n") ? "" : "\n");
  } catch (e) {
    output = `Failed to start the benchmark: ${(e as Error).message}`;
  }
  const durationMs = Date.now() - t0;
  const metrics = parseMetricLines(output);
  const parsedMetrics = metrics.size > 0 ? Object.fromEntries(metrics) : null;
  const parsedPrimary = metrics.get(session.primaryMetric) ?? null;
  const parsedAsi = parseAsiLines(output);
  const run: ExperimentRun = {
    id: runId,
    segment: session.segment,
    startedAt,
    durationMs,
    exitCode,
    timedOut,
    parsedPrimary,
    parsedMetrics,
    parsedAsi,
    preRunDirtyPaths,
    status: null,
    description: null,
    metric: null,
    metrics: null,
    asi: null,
    commit: null,
    confidence: null,
    modifiedPaths: [],
    scopeDeviations: [],
    justification: null,
    flagged: false,
    flaggedReason: null,
    loggedAt: null,
  };
  const saved = ctx.update((cur) => ({ ...cur, runs: [...cur.runs.filter((r) => r.status !== null), run], running: cur.running?.runId === runId ? null : cur.running }));
  const baseline = findBaselineResult(saved?.runs ?? [], session.segment)?.metric ?? null;

  const lines: string[] = [];
  if (abandoned !== null) lines.push(`Note: abandoned prior pending run #${abandoned} before starting this run.`, "");
  lines.push(`Run #${runId}`);
  const secs = (durationMs / 1000).toFixed(1);
  if (timedOut) lines.push(`TIMEOUT after ${secs}s`);
  else if (exitCode !== 0) lines.push(`FAILED with exit code ${exitCode} in ${secs}s`);
  else lines.push(`PASSED in ${secs}s`);
  if (baseline !== null) lines.push(`Current baseline ${session.primaryMetric}: ${formatNum(baseline, session.metricUnit)}`);
  if (parsedPrimary !== null) lines.push(`Parsed ${session.primaryMetric}: ${parsedPrimary}`, `Next log_experiment metric: ${parsedPrimary}`);
  const secondary = Object.entries(parsedMetrics ?? {}).filter(([n]) => n !== session.primaryMetric);
  if (secondary.length) lines.push(`Parsed metrics: ${secondary.map(([n, v]) => `${n}=${v}`).join(", ")}`, `Next log_experiment metrics: ${JSON.stringify(Object.fromEntries(secondary))}`);
  if (parsedAsi) lines.push(`Parsed ASI keys: ${Object.keys(parsedAsi).join(", ")}`);
  const preview = tail(output);
  lines.push("", preview.content);
  if (preview.truncated) lines.push("", `Output truncated (${EXPERIMENT_MAX_BYTES / 1024}KB / 10 line limit). Run \`${HARNESS_COMMAND}\` through your shell tool for the full output.`);
  return { output: lines.join("\n").trimEnd() };
}

function computeScopeDeviations(paths: string[], session: ExperimentSession): string[] {
  return paths.filter(
    (f) => session.offLimits.some((spec) => pathMatchesSpec(f, spec)) || (session.scopePaths.length > 0 && !session.scopePaths.some((spec) => pathMatchesSpec(f, spec))),
  );
}

async function logExperiment(p: Record<string, unknown>, ctx: AutoresearchToolContext): Promise<ToolResult> {
  if (typeof p.metric !== "number" || !Number.isFinite(p.metric)) return fail("metric must be a finite number");
  if (!STATUSES.includes(p.status as ExperimentStatus)) return fail(`status must be one of ${STATUSES.join(", ")}`);
  if (typeof p.description !== "string" || !p.description.trim()) return fail("description must be a non-empty string");
  if (p.metrics !== undefined && !isRecord(p.metrics)) return fail("metrics must be an object of numbers");
  if (p.asi !== undefined && !isRecord(p.asi)) return fail("asi must be an object");
  const commitIn = optString(p.commit, "commit");
  const justIn = optString(p.justification, "justification");
  if (typeof commitIn === "object") return fail(commitIn.error);
  if (typeof justIn === "object") return fail(justIn.error);
  const flags: { runId: number; reason: string }[] = [];
  if (p.flag_runs !== undefined) {
    if (!Array.isArray(p.flag_runs)) return fail("flag_runs must be an array of { run_id, reason }");
    for (const f of p.flag_runs) {
      if (!isRecord(f) || !Number.isInteger(f.run_id) || typeof f.reason !== "string") return fail("flag_runs must be an array of { run_id: integer, reason: string }");
      flags.push({ runId: f.run_id as number, reason: f.reason.slice(0, MAX_TEXT) });
    }
  }
  const status = p.status as ExperimentStatus;
  const description = p.description.trim().slice(0, MAX_TEXT);
  const metric = p.metric;

  const active = await activeSession(ctx);
  if (!active) return fail(NO_SESSION);
  const { session, branch } = active;
  const pending = pendingRun(active.a);
  if (!pending) return fail("no pending run available. Run run_experiment first.");

  const onAutoresearchBranch = branch?.startsWith(AUTORESEARCH_BRANCH_PREFIX) ?? false;
  // On a dedicated branch every iteration starts clean, so every dirty path is the iteration's; elsewhere the
  // paths already dirty before the run are left out (lossy, as in OMP).
  const dirty = (await dirtyPaths(ctx.runner, ctx.root)).map((d) => d.path);
  const modifiedPaths = onAutoresearchBranch ? dirty : dirty.filter((d) => !pending.preRunDirtyPaths.includes(d));
  const scopeDeviations = computeScopeDeviations(modifiedPaths, session);
  const justification = justIn?.trim() || null;
  const warnings: string[] = [];
  const secondary: Record<string, number> = {};
  for (const [k, v] of Object.entries(pending.parsedMetrics ?? {})) if (k !== session.primaryMetric) secondary[k] = v;
  Object.assign(secondary, ensureNumericMetricMap(p.metrics));

  const halt = stopped(ctx, status === "keep" ? "committing" : "reverting");
  if (halt) return halt;
  let gitNote: string | null = null;
  if (status === "keep") {
    if (onAutoresearchBranch && modifiedPaths.length > 0) {
      const payload = { status, [session.primaryMetric]: metric, ...secondary };
      const r = await commitFiles(ctx.runner, ctx.root, modifiedPaths, `${description}\n\nResult: ${JSON.stringify(payload)}`);
      if (r.error) return fail(r.error);
      gitNote = r.note ?? null;
    } else if (!onAutoresearchBranch) warnings.push("Auto-commit skipped: not on a dedicated autoresearch branch. Modified files remain in the worktree.");
    else gitNote = "nothing to commit";
    if (scopeDeviations.length > 0)
      warnings.push(
        justification === null
          ? `Kept with unjustified scope deviations: ${scopeDeviations.join(", ")}. Pass \`justification\` next time or \`flag_runs\` this entry on a future log_experiment if it was a mistake.`
          : `Kept with scope deviations (justified): ${scopeDeviations.join(", ")}`,
      );
  } else {
    const r = await revertExperiment(ctx.runner, ctx.root, pending.preRunDirtyPaths, onAutoresearchBranch);
    if (r.error) return fail(r.error);
    gitNote = r.note ?? null;
  }
  const commit = commitIn?.trim() || (await headSha(ctx.runner, ctx.root));
  if (pending.parsedPrimary !== null && metric !== pending.parsedPrimary)
    warnings.push(`Logged metric ${metric} differs from parsed primary ${pending.parsedPrimary}. Both values stored.`);

  const flagged: { runId: number; reason: string }[] = [];
  let capReached = false;
  const saved = ctx.update((cur) => {
    let runs = cur.runs.map((r): ExperimentRun => {
      const flag = flags.find((f) => f.runId === r.id && r.status !== null);
      if (!flag) return r;
      flagged.push(flag);
      return { ...r, flagged: true, flaggedReason: flag.reason };
    });
    runs = runs.map((r): ExperimentRun =>
      r.id === pending.id
        ? {
            ...r,
            status,
            description,
            metric,
            metrics: secondary,
            asi: mergeAsi(pending.parsedAsi, sanitizeAsi(p.asi)),
            commit,
            modifiedPaths,
            scopeDeviations,
            justification,
            loggedAt: now(),
          }
        : r,
    );
    const confidence = computeConfidence(runs, session.segment, session.direction);
    runs = runs.map((r) => (r.id === pending.id ? { ...r, confidence } : r));
    const count = currentResults(runs, session.segment).length;
    capReached = session.maxIterations !== null && count >= session.maxIterations;
    return { ...cur, runs, ...(capReached ? { status: "off" as const, stopReason: `Maximum experiments reached (${session.maxIterations}).` } : {}) };
  });
  if (!saved) return fail("autoresearch state is gone");

  const runs = saved.runs;
  const run = runs.find((r) => r.id === pending.id)!;
  const segmentRunCount = currentResults(runs, session.segment).length;
  const baseline = findBaselineResult(runs, session.segment)?.metric ?? null;
  const unit = session.metricUnit;
  const lines = [`Logged run #${run.id}: ${status} - ${description}`];
  if (pending.durationMs !== null) lines.push(`Wall clock: ${(pending.durationMs / 1000).toFixed(1)}s`);
  if (baseline !== null) lines.push(`Baseline ${session.primaryMetric}: ${formatNum(baseline, unit)}`);
  if (segmentRunCount > 1 && baseline !== null && baseline !== 0 && metric !== baseline) {
    const delta = ((metric - baseline) / baseline) * 100;
    lines.push(`This run: ${formatNum(metric, unit)} (${delta > 0 ? "+" : ""}${delta.toFixed(1)}%)`);
  } else lines.push(`This run: ${formatNum(metric, unit)}`);
  if (Object.keys(secondary).length) lines.push(`Secondary metrics: ${Object.entries(secondary).map(([n, v]) => `${n}: ${formatNum(v, inferMetricUnitFromName(n))}`).join("  ")}`);
  const best = bestKeptResult(runs, session.segment, session.direction);
  if (best && baseline !== null && best.metric !== baseline) lines.push(`Best kept ${session.primaryMetric}: ${formatNum(best.metric, unit)}`);
  if (run.asi) lines.push(`ASI: ${Object.entries(run.asi).map(([k, v]) => { const t = typeof v === "string" ? v : JSON.stringify(v); return `${k}: ${t.length > 120 ? `${t.slice(0, 117)}...` : t}`; }).join(" | ")}`);
  if (run.confidence !== null) lines.push(`Confidence: ${run.confidence.toFixed(1)}x noise floor (${run.confidence >= 2 ? "likely real" : run.confidence >= 1 ? "marginal" : "within noise"})`);
  if (gitNote) lines.push(`Git: ${gitNote}`);
  if (session.maxIterations !== null) {
    lines.push(`Progress: ${segmentRunCount}/${session.maxIterations} runs in current segment`);
    if (capReached) lines.push(`Maximum experiments reached (${session.maxIterations}). Autoresearch mode is now off.`);
  }
  if (flagged.length) lines.push(`Flagged: ${flagged.map((f) => `#${f.runId} (${f.reason})`).join(", ")}`);
  for (const w of warnings) lines.push(`Warning: ${w}`);
  return { output: lines.join("\n") };
}

const IDEAS_HEADING = "## Ideas";

export function appendIdea(currentNotes: string, idea: string): string {
  const trimmed = currentNotes.trimEnd();
  if (!trimmed) return `${IDEAS_HEADING}\n- ${idea}\n`;
  if (!trimmed.includes(IDEAS_HEADING)) return `${trimmed}\n\n${IDEAS_HEADING}\n- ${idea}\n`;
  const lines = trimmed.split("\n");
  const at = lines.findIndex((l) => l.trim() === IDEAS_HEADING);
  let insertAt = lines.length;
  for (let i = at + 1; i < lines.length; i++)
    if (/^#{1,6}\s/.test(lines[i]!)) {
      insertAt = i;
      break;
    }
  lines.splice(insertAt, 0, `- ${idea}`);
  return `${lines.join("\n")}\n`;
}

async function updateNotes(p: Record<string, unknown>, ctx: AutoresearchToolContext): Promise<ToolResult> {
  const idea = typeof p.append_idea === "string" ? p.append_idea.trim() : "";
  if (p.append_idea !== undefined && typeof p.append_idea !== "string") return fail("append_idea must be a string");
  if (!idea && typeof p.body !== "string") return fail("pass body (string) or append_idea (string)");
  const active = await activeSession(ctx);
  if (!active) return fail(NO_SESSION);
  const notes = idea ? appendIdea(active.session.notes, idea) : (p.body as string);
  if (notes.length > MAX_NOTES) return fail(`notes must be at most ${MAX_NOTES} characters`);
  const saved = ctx.update((cur) => (cur.session ? { ...cur, session: { ...cur.session, notes } } : cur));
  if (!saved) return fail("autoresearch state is gone");
  return { output: idea ? `Appended idea (${notes.length} chars total).` : `Notes updated (${notes.length} chars).` };
}
