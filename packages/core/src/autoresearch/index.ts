// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/index.ts
// The `/autoresearch` command and the loop that continues it across turns (OMP's agent_end auto-resume).
import type { Runner } from "@apollo/plugin-sdk";
import type { Autoresearch, Thread, TurnStatus } from "@apollo/protocol";
import { RpcError } from "../store.js";
import { ensureAutoresearchBranch } from "./git.js";
import { commandResumeMessage, resumeMessage } from "./prompts.js";
import { pendingRun } from "./state.js";

export { autoresearchPrompt } from "./prompts.js";
export { AUTORESEARCH_TOOL_NAMES, AUTORESEARCH_TOOLS, runAutoresearchTool, type AutoresearchToolContext } from "./tools.js";

/** Continuation turns in a row without the owner before the loop turns off; the owner's prompt and resume reset it. */
export const MAX_AUTORESEARCH_CONTINUATIONS = 50;
const MAX_GOAL = 20_000;

export function newAutoresearch(goal: string | null, branch: string | null): Autoresearch {
  return { status: "active", goal, branch, session: null, runs: [], running: null, stopReason: null, nextRunId: 1, createdAt: new Date().toISOString() };
}

/** Per-thread loop bookkeeping the agent keeps in memory. */
export interface LoopState {
  /** An experiment tool (init, run, log) succeeded since the last continuation: the loop made progress. */
  armed: boolean;
  continuations: number;
  /** The pending run a continuation was already started for, so an unlogged run resumes once. */
  resumedPendingRun: number | null;
}

export type AutoresearchStep = { kind: "continue"; prompt: string; notice: string; pendingRun: number | null } | { kind: "stop"; notice: string } | null;

/**
 * What follows a completed turn for the thread's autoresearch (after the queue and goal mode had their say): nothing
 * (off, queue waiting, or no progress this turn, so the owner is needed), a continuation turn, or the loop turning off.
 */
export function autoresearchStep(thread: Thread, turnStatus: TurnStatus, loop: LoopState): AutoresearchStep {
  const a = thread.autoresearch;
  if (a?.status !== "active") return null;
  if (turnStatus === "aborted") return { kind: "stop", notice: "Autoresearch paused: the run was stopped. /autoresearch resume picks it up again." };
  if (turnStatus === "error") return { kind: "stop", notice: "Autoresearch paused after an error. /autoresearch resume picks it up again." };
  if (thread.queue?.length) return null;
  const pending = pendingRun(a);
  const resumePending = pending !== null && pending.durationMs !== null && pending.id !== loop.resumedPendingRun;
  if (!resumePending && !loop.armed) return null;
  if (loop.continuations >= MAX_AUTORESEARCH_CONTINUATIONS)
    return { kind: "stop", notice: `Autoresearch paused after ${MAX_AUTORESEARCH_CONTINUATIONS} turns in a row without you. /autoresearch resume keeps going.` };
  return {
    kind: "continue",
    prompt: resumeMessage(a),
    notice: `Continuing autoresearch (${loop.continuations + 1} of ${MAX_AUTORESEARCH_CONTINUATIONS}).`,
    pendingRun: pending?.id ?? null,
  };
}

/** What `/autoresearch` asks of the agent: the state to store, a turn to start (visible text or a hidden prompt), and a notice for the owner. */
export interface CommandOutcome {
  state: Autoresearch;
  turn: { text: string; hidden?: string } | null;
  notice: string | null;
}

/**
 * `/autoresearch [idea]`: puts the project on an `autoresearch/*` branch when the repo allows, then resumes the session
 * recorded for that branch (with the idea as extra context) or starts fresh, sending the idea as the owner's message.
 */
export async function startCommand(thread: Thread, runner: Runner, text: string | undefined): Promise<CommandOutcome> {
  if (!thread.projectRoot) throw new RpcError("invalid_params", "autoresearch needs a project folder; open this chat on a project first");
  const idea = text?.trim() ?? "";
  if (idea.length > MAX_GOAL) throw new RpcError("invalid_params", `the idea must be at most ${MAX_GOAL} characters`);
  const existing = thread.autoresearch ?? null;
  const branch = await ensureAutoresearchBranch(runner, thread.projectRoot, idea || existing?.goal || null);
  if (!branch.ok) throw new RpcError("invalid_params", branch.error);
  const statusLine = branch.branchName
    ? branch.created
      ? `Created and checked out dedicated git branch \`${branch.branchName}\` before resuming.`
      : `Using dedicated git branch \`${branch.branchName}\`.`
    : "Continuing on the current branch: no autoresearch branch was created.";
  const notices = [branch.warning, branch.created ? `On new branch ${branch.branchName}.` : null];
  if (existing?.session && existing.session.branch === branch.branchName) {
    const state: Autoresearch = { ...existing, status: "active", stopReason: null, goal: idea || existing.goal, branch: branch.branchName };
    return { state, turn: { text: commandResumeMessage(statusLine, idea), hidden: "Resuming autoresearch." }, notice: join(notices) };
  }
  const state = newAutoresearch(idea || null, branch.branchName);
  if (idea) return { state, turn: { text: idea }, notice: join(notices) };
  return { state, turn: null, notice: join([...notices, "Autoresearch is on. Describe what to optimize in your next message."]) };
}

/** `/autoresearch resume`: turns the recorded loop back on and continues it in a hidden turn. */
export function resumeCommand(thread: Thread): CommandOutcome {
  const a = thread.autoresearch;
  if (!a) throw new RpcError("invalid_params", "no autoresearch to resume; start one with /autoresearch <idea>");
  const statusLine = a.branch ? `Using dedicated git branch \`${a.branch}\`.` : "Continuing on the current branch: no autoresearch branch was created.";
  return { state: { ...a, status: "active", stopReason: null }, turn: { text: commandResumeMessage(statusLine, ""), hidden: "Resuming autoresearch." }, notice: null };
}

/** `/autoresearch stop`: the loop stops continuing; session and runs stay for `resume`. A running turn finishes. */
export function stopCommand(thread: Thread): CommandOutcome {
  const a = thread.autoresearch;
  if (!a) throw new RpcError("invalid_params", "autoresearch is not running in this chat");
  return { state: { ...a, status: "off", stopReason: "Stopped by the owner." }, turn: null, notice: "Autoresearch stopped." };
}

const join = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" ") || null;
