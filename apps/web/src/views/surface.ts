import { threadSurface, type Thread, type ThreadId, type ThreadSurface } from "@apollo/protocol";

/** The sidebar's Chat | Work switch, persisted per client. */
export const RAIL_SURFACE_KEY = "apollo.railSurface";

export const isSurface = (v: unknown): v is ThreadSurface => v === "chat" || v === "work";

/**
 * Which rail side a thread lists on: an agent thread follows the chat at the top of its lineage;
 * anything else by its own `surface_v1` (omitted: Work).
 */
export function railSurfaceOf(thread: Thread, threads: Record<ThreadId, { thread: Thread } | undefined>): ThreadSurface {
  let t = thread;
  const seen = new Set<ThreadId>([t.id]);
  while (t.parentThreadId) {
    const parent = threads[t.parentThreadId]?.thread;
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    t = parent;
  }
  return threadSurface(t);
}
