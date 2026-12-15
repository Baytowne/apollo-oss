import { useEffect, useMemo, useState } from "react";
import type { Item } from "@apollo/protocol";
import { useStore, type ThreadView } from "../../client/store";
import { useApp } from "../../context";

/** When this device last showed each session, so the "New" rule can sit where unread starts. */
export const LAST_SEEN_KEY = "apollo.lastSeen";

function readSeen(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LAST_SEEN_KEY) ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, string>;
  } catch { /* ignore */ }
  return {};
}

function markSeen(threadId: string): void {
  try {
    const all = readSeen();
    all[threadId] = new Date().toISOString();
    // Keep the newest 500 so the record never grows without end.
    const kept = Object.entries(all).sort((a, b) => b[1].localeCompare(a[1])).slice(0, 500);
    localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch { /* storage unavailable: the rule falls back to the latest turn */ }
}

/** Items the chat shows that the owner did not write: where a "New" rule can stand. */
const fresh = (i: Item) => (i.kind === "user_message" ? !!i.source : i.kind !== "model_request" && i.kind !== "reasoning");

/**
 * Where unread starts, as an item id: only when the session had an unseen reply as it opened. With a record of when
 * this device last showed it, the first item after that; otherwise the start of the latest finished turn's reply.
 * The owner's own messages are never "new". Frozen for as long as the session stays open.
 */
export function unreadStart(items: readonly Item[], turns: readonly { id: string; endedAt: string | null }[], seenAt: string | null): string | null {
  if (seenAt) {
    const first = items.find((i) => fresh(i) && i.createdAt > seenAt);
    if (first) return first.id;
  }
  const turn = turns.findLast((t) => t.endedAt !== null);
  if (!turn) return null;
  return items.find((i) => i.turnId === turn.id && fresh(i))?.id ?? null;
}

export function useUnreadFrom(view: ThreadView | undefined, items: readonly Item[]): string | null {
  const { store } = useApp();
  const threadId = view?.thread.id ?? null;
  const activity = useStore(store, (s) => (threadId ? s.activity[threadId] : undefined));
  // Frozen as the session opens: reading it marks it read at once, and the rule must not jump away.
  const [opened] = useState(() => ({ unread: !!activity && activity.status !== null && activity.replySeq > activity.readSeq, seenAt: threadId ? readSeen()[threadId] ?? null : null }));
  useEffect(() => {
    if (!threadId) return;
    markSeen(threadId);
    return () => markSeen(threadId);
  }, [threadId]);
  const turns = view?.turns;
  return useMemo(() => (opened.unread && turns ? unreadStart(items, turns, opened.seenAt) : null), [opened, items, turns]);
}
