import { createHash, randomBytes } from "node:crypto";
import type { ToolDefinition } from "@apollo/plugin-sdk";
import type { FallbackChain, ModelInfo, TaskChildInfo, TaskIsolationInfo_v1, ToolTier } from "@apollo/protocol";
import { validateFallbackChain } from "./fallbacks.js";

/**
 * How a `task` child runs: its tool profile and its model-request budget. The configured limit (OMP's soft request
 * budget, task/executor.ts: scout 100, everything else 200, or the call's maxRequests) is one tranche: when it is
 * spent, an agent that made progress during it gets another tranche, up to REQUEST_CEILING per turn; an agent that
 * stalled, or reached the ceiling, writes a checkpoint and is paused (resumable) instead of ended. Only children
 * started by the task tool get these; owner chats and vibe workers keep their own limits.
 */
export const SCOUT_ROLE = "fast_scout";
export const SCOUT_REQUEST_BUDGET = 100;
export const DEFAULT_REQUEST_BUDGET = 200;
export const MAX_REQUEST_BUDGET = 500;
/** Requests one turn may use across all its tranches, counted from the turn's start or its last resume. */
export const REQUEST_CEILING = 2000;
/** Tool calls refused after the budget paused the agent before a provider-run loop is cut off. */
export const BUDGET_GRACE_CALLS = 5;

/**
 * Progress thresholds, judged deterministically (no model call) over the tool calls of one tranche. A call's identity
 * is its tool name plus a hash of its normalised input. Progress (any one): a successful file write or edit, a todo
 * item newly done, at least PROGRESS_DISTINCT_SHARE of the calls (and PROGRESS_MIN_DISTINCT or more) being distinct
 * successful calls, or a successful command whose input was not seen earlier in the tranche. Stall (any one, from STALL_MIN_CALLS calls up): one call
 * repeated at least STALL_REPEAT_MIN times and making up STALL_REPEAT_SHARE of the calls, more than
 * STALL_FAILURE_SHARE of the calls failing, or fewer than STALL_DISTINCT_SHARE of them distinct. A write or a finished
 * todo counts even in a stalled tranche; the weaker signals (distinct share, new command) only when no stall fired.
 */
export const PROGRESS_DISTINCT_SHARE = 0.5;
export const PROGRESS_MIN_DISTINCT = 2;
export const STALL_MIN_CALLS = 5;
export const STALL_REPEAT_MIN = 5;
export const STALL_REPEAT_SHARE = 0.3;
export const STALL_FAILURE_SHARE = 0.5;
export const STALL_DISTINCT_SHARE = 0.25;
/** A stop warning comes at this share of the current tranche, and only when that stop is certain (budgetWarning). */
export const BUDGET_WARN_SHARE = 0.9;
/** Tranches smaller than this get no warning (as before: a budget of 10 or more). */
const WARN_MIN_TRANCHE = 10;
/** Tool names (after any `mcp__<server>__` prefix, lower case) that change files, and those that run commands. */
const WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "write", "edit", "multiedit", "notebookedit", "notebook_edit"]);
const COMMAND_TOOLS = new Set(["bash", "command_start", "shell", "exec", "exec_command"]);

/** The child's request limit: `maxRequests` from the call (1..500), else 100 for fast_scout and 200 for anything else. */
export function requestLimit(role: string | null, maxRequests: unknown): number | string {
  if (maxRequests === undefined) return role === SCOUT_ROLE ? SCOUT_REQUEST_BUDGET : DEFAULT_REQUEST_BUDGET;
  if (!Number.isInteger(maxRequests) || (maxRequests as number) < 1 || (maxRequests as number) > MAX_REQUEST_BUDGET)
    return `maxRequests must be an integer from 1 to ${MAX_REQUEST_BUDGET}`;
  return maxRequests as number;
}

export const toolProfile = (role: string | null): TaskChildInfo["tools"] => role === SCOUT_ROLE ? "read_only" : "all";

/**
 * The read-only profile is the read tool tier (read_file, grep, glob, list_dir, git_status, git_diff, view_image,
 * browser_extract, chat_read, chats_list, subagents, runtime_status, mcp_list, ...). browser_open and
 * browser_screenshot are exec tier only because they load pages; they change no files, so a scout keeps them.
 * bash, edits, spawning, sends and MCP calls stay out: no read-only shell mode exists.
 */
// chat_send so a read-only scout can still message its parent at any time.
const READ_ONLY_EXTRA = new Set(["browser_open", "browser_screenshot", "chat_send"]);
export const readOnlyAllowed = (name: string, tier: ToolTier): boolean => tier === "read" || READ_ONLY_EXTRA.has(name);
export const readOnlyTools = (tools: ToolDefinition[]): ToolDefinition[] => tools.filter(t => readOnlyAllowed(t.name, t.tier));
export const READ_ONLY_DENIAL = "Denied: this fast_scout agent has read-only tools. Report what needs changing to the parent instead.";

/** A role's fallbacks that can run now; each unavailable one is dropped for this task only and named. */
export function runnableFallbacks(chain: FallbackChain | undefined, primary: string, models: readonly ModelInfo[]): { chain: FallbackChain; skipped: string[] } {
  const kept: FallbackChain = [];
  const skipped: string[] = [];
  for (const entry of chain ?? []) {
    try {
      validateFallbackChain([...kept, entry], primary, models);
      kept.push({ ...entry });
    } catch (e) {
      const missing = !models.some(m => m.id === entry.model);
      skipped.push(`fallback ${entry.model} skipped: ${missing ? "not available now" : (e as Error).message}`);
    }
  }
  return { chain: kept, skipped };
}

/** One finished tool call of the current tranche: its identity (tool + normalised input hash), tool and outcome. */
export interface BudgetCall { key: string; tool: string; ok: boolean }

/** Why the budget paused an agent: no progress in the tranche, or the per-turn ceiling. */
export interface BudgetPause { reason: "stalled" | "ceiling"; detail: string }

/** Live per-turn count of a task child's model requests (provider requests plus tool calls inside a provider's own loop). */
export interface RequestBudget {
  /** The current allowance: where the current tranche ends. Grows by `tranche` with each extension. */
  limit: number;
  /** One tranche: the configured limit (default, role or maxRequests). */
  tranche: number;
  /** The most `limit` may reach before a resume: REQUEST_CEILING past the turn's start or its last resume. */
  ceiling: number;
  used: number;
  /** `used` when the current tranche began. */
  trancheStart: number;
  /** Tranches granted after the first, this turn. */
  extensions: number;
  /** The current tranche's one stop warning was sent. */
  warned: boolean;
  /** The budget paused the agent: one checkpoint is asked for, then the agent parks until resumed. */
  wrapUp: boolean;
  refused: number;
  /** The current tranche's finished tool calls, for the progress check. */
  calls: BudgetCall[];
  /** Done todo items now, and when the tranche began. */
  doneTodos: () => number;
  todosAtStart: number;
  pause: BudgetPause | null;
  /** Owner-visible notices waiting to be shown (extensions), drained by the agent loop. */
  notices: string[];
}

export function newBudget(limit: number, doneTodos: () => number = () => 0): RequestBudget {
  return {
    limit, tranche: limit, ceiling: Math.max(REQUEST_CEILING, limit), used: 0, trancheStart: 0, extensions: 0,
    warned: false, wrapUp: false, refused: 0, calls: [], doneTodos, todosAtStart: doneTodos(), pause: null, notices: [],
  };
}

/** A tool name without its MCP prefix (`mcp__apollo__edit_file` → `edit_file`), lower case. */
const bareTool = (name: string): string => name.replace(/^mcp__.+?__/, "").toLowerCase();

/** Inputs that differ only in key order or whitespace are the same call. */
function normalised(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (Array.isArray(value)) return value.map(normalised);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, normalised((value as Record<string, unknown>)[k])]));
  return value;
}

export const callKey = (name: string, input: unknown): string =>
  `${bareTool(name)}:${createHash("sha256").update(JSON.stringify(normalised(input)) ?? "").digest("hex").slice(0, 16)}`;

/** Records one finished tool call for the current tranche's progress check. */
export function recordBudgetCall(b: RequestBudget, name: string, input: unknown, ok: boolean): void {
  b.calls.push({ key: callKey(name, input), tool: bareTool(name), ok });
}

export interface TrancheProgress {
  progressing: boolean;
  /** The first progress signal found, e.g. "2 file edits". */
  signal: string | null;
  /** The first stall signal found, e.g. "the same bash call 40 times". */
  stall: string | null;
}

/** Whether the current tranche made progress: deterministic, from its recorded calls and the todo list. */
export function trancheProgress(b: RequestBudget): TrancheProgress {
  const calls = b.calls;
  const n = calls.length;
  const writes = calls.filter((c) => c.ok && WRITE_TOOLS.has(c.tool)).length;
  const todos = b.doneTodos() - b.todosAtStart;
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.key, (counts.get(c.key) ?? 0) + 1);
  const distinct = counts.size;
  const distinctOk = new Set(calls.filter((c) => c.ok).map((c) => c.key)).size;
  const failed = calls.filter((c) => !c.ok).length;
  let top: [string, number] = ["", 0];
  for (const entry of counts) if (entry[1] > top[1]) top = entry;
  const topTool = top[0].split(":", 1)[0];
  const seen = new Set<string>();
  let newCommand = false;
  for (const c of calls) {
    if (c.ok && COMMAND_TOOLS.has(c.tool) && !seen.has(c.key)) newCommand = true;
    seen.add(c.key);
  }
  let stall: string | null = null;
  if (n >= STALL_MIN_CALLS) {
    if (top[1] >= STALL_REPEAT_MIN && top[1] >= n * STALL_REPEAT_SHARE) stall = `the same ${topTool} call ${top[1]} times`;
    else if (failed > n * STALL_FAILURE_SHARE) stall = `${failed} of ${n} calls failed`;
    else if (distinct < n * STALL_DISTINCT_SHARE) stall = `only ${distinct} distinct calls out of ${n}`;
  }
  const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
  const signal = writes ? plural(writes, "file edit")
    : todos > 0 ? plural(todos, "todo item") + " done"
    : stall ? null
    : distinctOk >= PROGRESS_MIN_DISTINCT && distinctOk >= n * PROGRESS_DISTINCT_SHARE ? `${distinctOk} distinct successful calls out of ${n}`
    : newCommand ? "a new command succeeded"
    : null;
  return { progressing: signal !== null, signal, stall: signal ? stall : stall ?? (n ? "no file edits, finished todos or new distinct calls" : "no tool calls") };
}

function startTranche(b: RequestBudget): void {
  b.trancheStart = b.used;
  b.calls = [];
  b.todosAtStart = b.doneTodos();
  b.warned = false;
}

/**
 * The current tranche is spent (`used >= limit`): another tranche when it made progress and the ceiling allows,
 * with an owner notice queued and nothing said to the agent; otherwise the agent is to be paused (`wrapUp`).
 */
export function spendTranche(b: RequestBudget): "extended" | "paused" {
  const p = trancheProgress(b);
  if (p.progressing && b.limit < b.ceiling) {
    b.limit = Math.min(b.limit + b.tranche, b.ceiling);
    b.extensions++;
    startTranche(b);
    b.notices.push(`Budget extended to ${b.limit} (agent is making progress: ${p.signal}).`);
    return "extended";
  }
  b.wrapUp = true;
  b.pause = p.progressing ? { reason: "ceiling", detail: `the ceiling of ${b.ceiling} requests per turn` } : { reason: "stalled", detail: p.stall ?? "no tool calls" };
  return "paused";
}

/** After a budget pause is resumed: a fresh tranche, and a fresh ceiling counted from here. */
export function resumeBudget(b: RequestBudget): void {
  b.limit = b.used + b.tranche;
  b.ceiling = b.used + Math.max(REQUEST_CEILING, b.tranche);
  b.wrapUp = false;
  b.refused = 0;
  b.pause = null;
  startTranche(b);
}

/** "stalled: <why>" or "ceiling reached", as the pause line and TaskChildInfo.budgetPauseReason carry it. */
export const budgetPauseReason = (b: RequestBudget): string =>
  b.pause?.reason === "ceiling" ? "ceiling reached" : `stalled: ${b.pause?.detail ?? "no progress signals"}`;

/**
 * At most one warning per tranche, at BUDGET_WARN_SHARE of it, and only when the coming stop is certain: the tranche
 * is the last one the ceiling allows, or it shows no progress so far. A tranche that is progressing gets none, since
 * it will be extended.
 */
export function budgetWarning(b: RequestBudget): string | null {
  if (b.warned || b.wrapUp || b.tranche < WARN_MIN_TRANCHE) return null;
  if (b.used < b.trancheStart + Math.ceil((b.limit - b.trancheStart) * BUDGET_WARN_SHARE)) return null;
  if (b.limit >= b.ceiling) {
    b.warned = true;
    return `[budget notice] This agent has used ${b.used} of the ${b.ceiling} model requests one turn may use. At ${b.ceiling} it will be paused and asked for a checkpoint (what is done, what is next, the exact next step); the parent can resume it with its context. Keep working, and keep track of where you are.`;
  }
  const p = trancheProgress(b);
  if (p.progressing) return null;
  b.warned = true;
  return `[budget notice] This agent has used ${b.used} model requests and this stretch of work shows no progress (${p.stall}). At ${b.limit} it will be paused and asked for a checkpoint unless that changes: stop repeating calls that fail or return the same thing, and change approach.`;
}

/** The request that asks a budget-paused agent for its checkpoint. */
export const budgetWrapUp = (b: RequestBudget): string =>
  `[budget notice] This agent is being paused at ${b.used} model requests (${b.pause?.reason === "ceiling" ? `it reached ${b.pause.detail}` : `no progress: ${b.pause?.detail ?? "no progress signals"}`}). Do not call more tools; they will not run. Write a checkpoint now: what is done, what is next, and the exact next step. The parent can resume you with your full context.`;

export const BUDGET_REFUSAL = "Not run: this agent is being paused at its request budget. Stop calling tools and write a checkpoint now: what is done, what is next, and the exact next step.";

/** The pause line for task results, relays and notices. */
export const budgetPausedLine = (used: number, reason: string): string =>
  `Paused at budget (${used} requests; ${reason}). Resume with resume_subagent or inject_subagent 'continue'.`;

export const budgetStopped = (b: RequestBudget): string => budgetPausedLine(b.used, budgetPauseReason(b));

/** What a resumed agent is told: nothing of the pause's wording, only that it has a fresh tranche. */
export const budgetResumed = (b: RequestBudget): string =>
  `[budget notice] Resumed after a budget pause with a fresh tranche of ${b.tranche} model requests. Continue from your checkpoint's exact next step; do not redo finished work.`;

/** The hidden prompt of a new turn that resumes a budget-paused agent whose parked turn was ended (restart, Stop). */
export const BUDGET_CONTINUE = "[budget notice] You were paused at your request budget and are now resumed in a new turn with a fresh tranche. Continue from your checkpoint's exact next step; do not redo finished work.";

/** Counts one tool call inside a provider's own loop; false once the budget paused the agent and the call must be refused. */
export function countInStreamCall(b: RequestBudget): boolean {
  if (b.wrapUp) return false;
  if (b.used >= b.limit && spendTranche(b) === "paused") return false;
  b.used++;
  return true;
}

const SOURCE: Record<TaskChildInfo["roleSource"], string> = {
  call: "named in the task call",
  default: "the owner's default agent role",
  inherited: "no role; this chat's model",
  model: "model named in the task call",
};

/** One plain line for task results: which role ran and why, its tools, its requests, skipped fallbacks. */
export function taskInfoLine(role: string | null | undefined, info: TaskChildInfo | undefined): string {
  if (!info) return "";
  const allowance = info.requestAllowance ?? info.requestLimit;
  const extended = allowance > info.requestLimit ? ` (extended from ${info.requestLimit}${info.requestCeiling ? `; ceiling ${info.requestCeiling}` : ""})` : "";
  const state = info.budgetPaused ? " (paused at budget)" : info.budgetStopped ? " (budget used up)" : "";
  const parts = [
    `Role: ${role ?? "none"} (${SOURCE[info.roleSource]})`,
    info.tools === "read_only" ? "read-only tools" : "all tools",
    `requests ${info.requestsUsed}/${allowance}${extended}${state}`,
    ...(info.skippedFallbacks ?? []),
  ];
  return `${parts.join("; ")}.`;
}

/**
 * Optional worktree isolation for a task child (`isolation: "worktree"` on the task call). The git-workspaces plugin
 * owns the Git work (RPC `task_isolation/prepare` before launch, `task_isolation/preview` after the child's turn);
 * these helpers validate the call and shape what the task result and thread record carry. Nothing is applied to the
 * parent checkout automatically: the parent reviews the preview and calls git_task_apply.
 */
export type TaskIsolationMode = "none" | "worktree";

export function taskIsolation(role: string | null, value: unknown): TaskIsolationMode | string {
  if (value === undefined || value === "none") return "none";
  if (value !== "worktree") return `isolation must be "none" or "worktree"`;
  if (role === SCOUT_ROLE) return "a fast_scout child has read-only tools and changes no files; launch it without isolation";
  return "worktree";
}

/** A fresh id for the task's branch `apollo/task-<id>`, worktree and refs; matches the plugin's task id rule. */
export const isolationTaskId = (): string => `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

/** The prepared worktree, as `task_isolation/prepare` returns it (the plugin's TaskIsolationManifest_v1, read loosely). */
export interface IsolationManifestLike {
  taskId: string; branch: string; worktree: string; repoRoot: string; baseHead: string; baseTree: string;
  carried: unknown[]; excluded: { path: string; reason: string }[]; ignored: string[];
}

/** The plugin's Preview, read loosely. */
export interface IsolationPreviewLike {
  resultTree: string; files: { path: string; change: string; parent: string }[]; conflicts: string[];
  blocked: string[]; notes?: string[]; childCommits: boolean; excluded: { path: string; reason: string }[];
}

/** Stored on the child as TaskChildInfo.isolation_v1 and summarised in the task result; defined in @apollo/protocol. */
export type { TaskIsolationInfo_v1 };

export function isolationInfo(m: IsolationManifestLike): TaskIsolationInfo_v1 {
  return {
    mode: "worktree", taskId: m.taskId, branch: m.branch, worktree: m.worktree, repoRoot: m.repoRoot, baseHead: m.baseHead,
    baseTree: m.baseTree, carried: m.carried.length, excluded: m.excluded.slice(0, 50), excludedCount: m.excluded.length,
    ignoredCount: m.ignored.length,
  };
}

export function withPreview(info: TaskIsolationInfo_v1, preview: IsolationPreviewLike | Error): TaskIsolationInfo_v1 {
  if (preview instanceof Error) return { ...info, preview: { error: preview.message.slice(0, 2000) } };
  const count = (c: string) => preview.files.filter((f) => f.change === c).length;
  return {
    ...info,
    preview: {
      resultTree: preview.resultTree, files: preview.files.length, added: count("added"), modified: count("modified"), deleted: count("deleted"),
      conflicts: preview.conflicts.slice(0, 50), blocked: preview.blocked, notes: preview.notes ?? [], childCommits: preview.childCommits,
      childExcluded: preview.excluded.length,
    },
  };
}

const short = (oid: string) => oid.slice(0, 12);

/** Plain lines for the task result: where the child worked, what it started from, and how to integrate. */
export function isolationLines(info: TaskIsolationInfo_v1 | undefined): string {
  if (!info) return "";
  const base = `Isolated worktree ${info.worktree} on branch ${info.branch}, base ${short(info.baseHead)} plus ${info.carried} carried owner change${info.carried === 1 ? "" : "s"} (tree ${short(info.baseTree)})` +
    (info.excludedCount ? `; not carried: ${info.excluded.slice(0, 5).map((e) => `${e.path} (${e.reason})`).join(", ")}${info.excludedCount > 5 ? ` and ${info.excludedCount - 5} more` : ""}` : "") +
    (info.ignoredCount ? `; ${info.ignoredCount} ignored path${info.ignoredCount === 1 ? "" : "s"} not carried (dependencies are not installed there)` : "") + ".";
  const p = info.preview;
  if (!p) return base;
  if ("error" in p) return `${base}\nIntegration preview failed: ${p.error}. Nothing was applied; run git_task_preview with taskId ${info.taskId}.`;
  if (!p.files) return `${base}\nThe child changed no files${p.childExcluded ? ` (${p.childExcluded} excluded untracked file${p.childExcluded === 1 ? "" : "s"} left in the worktree)` : ""}. Remove the worktree with git_task_cleanup taskId ${info.taskId}.`;
  const summary = `${p.files} file${p.files === 1 ? "" : "s"} (${p.added} added, ${p.modified} modified, ${p.deleted} deleted)`;
  const next = p.blocked.length
    ? `Not applicable as is: ${p.blocked.join("; ")}.`
    : `Nothing is applied yet: review with git_task_preview, then git_task_apply taskId ${info.taskId} resultTree ${p.resultTree}.`;
  return `${base}\nChild changes: ${summary}${p.childCommits ? "; the child also committed on its branch (apply uses its working tree, not the commits)" : ""}.${p.notes.length ? ` Note: ${p.notes.join("; ")}.` : ""} ${next}`;
}
