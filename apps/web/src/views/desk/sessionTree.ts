import type { Thread, ThreadId } from "@apollo/protocol";

/** A row's dot in the sidebar: running (pulsing accent), unread (accent), failed unseen (red), needs you (amber). */
export type SessionDot = "needs" | "running" | "unread" | "failed" | null;

export const DOT_LABEL: Record<Exclude<SessionDot, null>, string> = {
  needs: "Needs you",
  running: "Running",
  unread: "New activity",
  failed: "Failed, not seen yet",
};

/**
 * The agent sessions each session started (`parentThreadId`, `lineageKind: "subagent"`), newest activity first. Forks
 * are their own sessions and never nest.
 */
export function childSessions(threads: Iterable<Thread>): Map<ThreadId, Thread[]> {
  const out = new Map<ThreadId, Thread[]>();
  for (const t of threads) {
    if (t.lineageKind !== "subagent" || !t.parentThreadId) continue;
    const list = out.get(t.parentThreadId);
    if (list) list.push(t);
    else out.set(t.parentThreadId, [t]);
  }
  for (const list of out.values()) list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

export interface TreeRow {
  thread: Thread;
  /** 0 for a session, 1 for its agents, 2 for theirs, and so on. */
  depth: number;
  /** Whether it has agent sessions under it (a twisty shows). */
  hasChildren: boolean;
  open: boolean;
}

/**
 * A session and, when its twisty is open, its agent sessions at every depth, each level one indent further in. `isOpen`
 * answers for a parent; a cycle in the lineage (never expected) stops instead of looping.
 */
export function flattenTree(root: Thread, children: ReadonlyMap<ThreadId, Thread[]>, isOpen: (t: Thread) => boolean): TreeRow[] {
  const out: TreeRow[] = [];
  const seen = new Set<ThreadId>();
  const walk = (t: Thread, depth: number) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    const kids = children.get(t.id) ?? [];
    const open = kids.length > 0 && isOpen(t);
    out.push({ thread: t, depth, hasChildren: kids.length > 0, open });
    if (open) for (const k of kids) walk(k, depth + 1);
  };
  walk(root, 0);
  return out;
}

/** Every agent session under `id`, at any depth. */
export function descendants(id: ThreadId, children: ReadonlyMap<ThreadId, Thread[]>): Thread[] {
  const out: Thread[] = [];
  const seen = new Set<ThreadId>([id]);
  const stack = [...(children.get(id) ?? [])];
  for (let t = stack.pop(); t; t = stack.pop()) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
    stack.push(...(children.get(t.id) ?? []));
  }
  return out;
}

/** A thread's own dot: waiting on the owner first, then running, then how an unseen run ended. */
export function ownDot(t: Thread, unseen: ReadonlyMap<ThreadId, string>, waiting = false): SessionDot {
  if (t.status === "waiting_approval" || waiting) return "needs";
  if (t.status === "running") return "running";
  const ended = unseen.get(t.id);
  if (t.status === "error" || ended === "error") return ended ? "failed" : null;
  if (ended === "completed") return "unread";
  return null;
}

const RANK: Record<Exclude<SessionDot, null>, number> = { needs: 4, failed: 3, running: 2, unread: 1 };

/** The more urgent of two dots. */
export function strongerDot(a: SessionDot, b: SessionDot): SessionDot {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/** "No folder" for a session without a project; the project's own name otherwise. */
export const NO_FOLDER = "No folder";
