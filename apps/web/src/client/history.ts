import type { ThreadId } from "@apollo/protocol";
import type { Call } from "./rpc";
import { hasOlder, type Store } from "./store";

/**
 * Turns a chat opens on, and each "Show earlier messages" page. The iPhone client uses the same 20: for the largest
 * live chats the latest 20 turns are 0.4–0.8 MB against 5–11 MB for the whole fold, and 20 turns still fill a tall
 * window, so a reader rarely needs a second page just to see the conversation's context.
 */
export const HISTORY_PAGE = 20;
/** Page size when a feature needs the whole chat (/dump, Trajectory totals): fewer, bounded requests. */
export const WHOLE_CHAT_PAGE = 200;

const flights = new WeakMap<Store, Map<ThreadId, Promise<boolean>>>();

function inFlight(store: Store): Map<ThreadId, Promise<boolean>> {
  let map = flights.get(store);
  if (!map) flights.set(store, (map = new Map()));
  return map;
}

const reason = (e: unknown) => (e instanceof Error && e.message ? e.message : "Could not load earlier messages.");

/**
 * Loads the page of turns before the oldest one held and puts it in front. One request at a time per chat: a second
 * ask joins the one on its way. Resolves true when a page was added; a failure is recorded on the view (`olderError`)
 * for the transcript to show with Retry. Nothing retries on its own.
 */
export function loadOlder(call: Call, store: Store, threadId: ThreadId, turns = HISTORY_PAGE): Promise<boolean> {
  const flying = inFlight(store);
  const running = flying.get(threadId);
  if (running) return running;
  const begun = store.beginOlder(threadId);
  if (!begun) return Promise.resolve(false);
  const p = call("thread/get", { threadId, turnLimit_v1: turns, beforeTurnIndex_v1: begun.before }).then(
    (page) => store.applyOlder(page, begun.token),
    (e: unknown) => {
      store.failOlder(threadId, reason(e), begun.token);
      return false;
    },
  ).finally(() => {
    if (flying.get(threadId) === p) flying.delete(threadId);
  });
  flying.set(threadId, p);
  return p;
}

/**
 * Pages back to the start of the chat, for what needs all of it. Each step is one bounded request; it stops at the
 * start, on a failure, when the view is replaced (resync, deleted chat) or on a page that brings nothing older.
 * True once the whole chat is held.
 */
export async function loadAllHistory(call: Call, store: Store, threadId: ThreadId): Promise<boolean> {
  for (;;) {
    const view = store.getState().threads[threadId];
    if (!view?.loaded) return false;
    if (!hasOlder(view)) return true;
    const before = view.history?.beforeTurnIndex;
    await loadOlder(call, store, threadId, WHOLE_CHAT_PAGE);
    const after = store.getState().threads[threadId];
    if (!after?.loaded || after.olderError) return false;
    if (hasOlder(after) && after.history?.beforeTurnIndex === before) return false;
  }
}

/** The core's page parameters for opening a chat; agent chats load whole, as their cards and stats total every turn. */
export function openParams(store: Store, threadId: ThreadId, whole: boolean) {
  if (whole) return { threadId };
  const from = store.reachBack(threadId);
  return { threadId, turnLimit_v1: HISTORY_PAGE, ...(from !== undefined ? { fromTurnIndex_v1: from } : {}) };
}
