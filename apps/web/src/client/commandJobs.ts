import type { CommandJobSummary_v1, Thread, ThreadId } from "@apollo/protocol";
import type { Call } from "./rpc";
import { activeCommandJob, type Store } from "./store";

const STATUSES = ["starting", "running", "cancelling", "exited", "cancelled", "timed_out", "failed", "unknown"];
const nullable = (v: unknown, type: "string" | "number") => v === null || typeof v === type;

/** A summary from the core, checked: a malformed one is dropped rather than drawn. */
export function readCommandJob(raw: unknown): CommandJobSummary_v1 | null {
  const j = raw as CommandJobSummary_v1 | null;
  if (!j || typeof j !== "object" || [j.id, j.threadId, j.label, j.connectionId, j.createdAt, j.updatedAt].some(v => typeof v !== "string") ||
    !STATUSES.includes(j.status) || !nullable(j.startedAt, "string") || !nullable(j.endedAt, "string")) return null;
  return j;
}

/**
 * Loads every chat's unfinished jobs; called on each (re)connect, so a job that ended while the socket was down loses its
 * row. A core without `command_jobs/list` leaves the list empty (it has no live events either).
 */
export function refreshCommandJobs(call: Call, store: Store, log: (e: unknown) => void = () => {}): void {
  const read = store.commandJobsRead();
  void call("command_jobs/list", {}).then(
    r => store.setCommandJobs(read, (Array.isArray(r?.jobs) ? r.jobs : []).flatMap(j => readCommandJob(j) ?? [])),
    e => { store.setCommandJobs(read, []); log(e); },
  );
}

/**
 * A chat's own jobs and its subagents' (any depth), oldest first: an agent's command keeps running after its turn, and
 * the chat that launched the agent is where the owner looks. An agent's own view shows its jobs and its children's.
 */
export function threadCommandJobs(jobs: Record<string, CommandJobSummary_v1>, threads: Record<ThreadId, { thread: Thread }>, rootId: ThreadId): CommandJobSummary_v1[] {
  return Object.values(jobs)
    .filter(j => activeCommandJob(j) && commandChain(threads, j.threadId).includes(rootId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The job's thread and each subagent parent up to the chat that shows it. */
function commandChain(threads: Record<ThreadId, { thread: Thread }>, id: ThreadId): ThreadId[] {
  const chain: ThreadId[] = [];
  for (let at: ThreadId | undefined = id; at && !chain.includes(at); ) {
    chain.push(at);
    const t: Thread | undefined = threads[at]?.thread;
    at = t?.lineageKind === "subagent" ? t.parentThreadId ?? undefined : undefined;
  }
  return chain;
}

/**
 * Running jobs per chat that shows them, for the sidebar and tabs: a job counts for the chat that started it, or for
 * the root chat of the subagent that did. Also each subagent chat on the way, so its own row (where shown) agrees.
 */
export function commandJobCounts(jobs: Record<string, CommandJobSummary_v1>, threads: Record<ThreadId, { thread: Thread }>): ReadonlyMap<ThreadId, number> {
  const out = new Map<ThreadId, number>();
  for (const j of Object.values(jobs))
    if (activeCommandJob(j)) for (const id of commandChain(threads, j.threadId)) out.set(id, (out.get(id) ?? 0) + 1);
  return out;
}

export const commandCountLabel = (n: number) => `${n} ${n === 1 ? "command" : "commands"} running`;
