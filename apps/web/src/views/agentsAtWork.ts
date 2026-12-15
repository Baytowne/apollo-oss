import type { Thread, ThreadId } from "@apollo/protocol";
import { commandCountLabel } from "../client/commandJobs";

/** What a chat's own agents are doing, as one sidebar state. */
export type AgentsState = "agents_waiting" | "agents_running" | "agents_paused";
export interface AgentsSummary { state: AgentsState; count: number; label: string }

const ORDER = ["agents_waiting", "agents_running", "agents_paused"] as const;
const LABELS: Record<AgentsState, readonly [string, string]> = {
  agents_waiting: ["Agent needs input", "Agents need input"],
  agents_running: ["Agent working", "Agents working"],
  agents_paused: ["Agent paused", "Agents paused"],
};

/**
 * Per chat, what its agents at any depth (task subagents, background jobs, vibe workers) are doing, folded from each
 * agent thread's own live status, so a chat whose turn has ended still shows the work it started. Forks are separate
 * chats and never count; a killed vibe worker is finished. Chats with nothing waiting, working or paused are absent.
 */
export function agentsAtWork(threads: Iterable<Thread>, commands?: ReadonlyMap<ThreadId, number>): ReadonlyMap<ThreadId, AgentsSummary> {
  const out = agentStates(threads);
  if (!commands?.size) return out;
  // Background command jobs (commandJobCounts) are work in flight too: a chat whose turn ended with one running
  // shows the working marker, "1 command running", unless an agent wants the owner or is itself working.
  const merged = new Map(out);
  for (const [id, n] of commands) {
    const agents = out.get(id);
    if (n > 0 && (!agents || agents.state === "agents_paused")) merged.set(id, { state: "agents_running", count: n, label: commandCountLabel(n) });
  }
  return merged;
}

function agentStates(threads: Iterable<Thread>): ReadonlyMap<ThreadId, AgentsSummary> {
  const children = new Map<ThreadId, Thread[]>();
  for (const t of threads)
    if (t.lineageKind === "subagent" && t.parentThreadId) children.set(t.parentThreadId, [...(children.get(t.parentThreadId) ?? []), t]);
  const out = new Map<ThreadId, AgentsSummary>();
  for (const [parent, direct] of children) {
    const n: Record<AgentsState, number> = { agents_waiting: 0, agents_running: 0, agents_paused: 0 };
    const seen = new Set<ThreadId>([parent]);
    const stack = [...direct];
    for (let t = stack.pop(); t; t = stack.pop()) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      stack.push(...(children.get(t.id) ?? []));
      if (t.vibeWorker?.killed) continue;
      // An owner card outranks a pause: the card is still waiting either way.
      if (t.status === "waiting_approval") n.agents_waiting++;
      else if (t.agentPaused) n.agents_paused++;
      else if (t.status === "running") n.agents_running++;
    }
    const state = ORDER.find((s) => n[s] > 0);
    if (state) out.set(parent, { state, count: n[state], label: LABELS[state][n[state] === 1 ? 0 : 1] });
  }
  return out;
}
