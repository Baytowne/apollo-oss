import type { ApprovalRequestItem, EventEnvelope, QuestionRequestItem } from "@apollo/protocol";
import type { PluginHandle } from "@apollo/plugin-sdk";
import { fold, type Store } from "./store.js";
import { terminalOnly } from "./terminal-chats.js";

const PUSH_EVENTS = new Set(["turn/started", "approval/requested", "approval/resolved", "question/requested", "question/answered", "turn/ended", "run/settled"]);
/** The phone shows the newest; the rest is context, never an unbounded list. */
const MAX_PENDING = 5;

/** Approvals and questions still waiting in the thread as of `seq`, oldest first; requests stranded by an ended turn never count. */
function pendingRequests(store: Store, threadId: string, seq: number): { requestId: string; title: string }[] {
  const { turns, items, pendingApprovals, pendingQuestions } = fold(store.threadEvents(threadId).filter((e) => e.seq <= seq));
  const running = new Set(turns.filter((t) => t.status === "running").map((t) => t.id));
  const waiting = new Set([...pendingApprovals, ...pendingQuestions].map((r) => r.id));
  return items
    .filter((it): it is ApprovalRequestItem | QuestionRequestItem => waiting.has(it.id) && running.has(it.turnId))
    .slice(-MAX_PENDING)
    .map((r) => ({ requestId: r.requestId, title: r.kind === "question_request" ? r.question : r.title }));
}

/**
 * Deliver committed lifecycle events to the `event-sink` plugin in sequence order; the backend deduplicates retries.
 * The cursor is kept per sink as `<plugin id>:lastSeq` (`event-sink:lastSeq` for a sink with no manifest).
 */
export function startPushDelivery(
  store: Store,
  sink: Pick<PluginHandle, "callRpc"> & { manifest?: { id: string } },
  log: (message: string) => void = console.error,
  retryMs = 5_000,
): () => void {
  const name = sink.manifest?.id ?? "event-sink";
  const KEY = `${name}:lastSeq`;
  const stored = store.getKv(KEY);
  // First activation starts at the current head: never spam a newly registered phone with old work.
  const cursor = stored === null ? store.seq() : Number(stored);
  if (stored === null) store.setKv(KEY, String(cursor));
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > store.seq()) throw new Error(`${name} checkpoint invalid`);
  let stopped = false;
  let pending = Promise.resolve();
  // ponytail: one promise per pending event while the endpoint is offline; move to a bounded worker if volume grows.
  const enqueue = (envelope: EventEnvelope) => {
    if (envelope.seq <= cursor || !PUSH_EVENTS.has(envelope.event.type)) return;
    // A terminal chat is not on the phone: an alert for it would open nothing.
    if (terminalOnly((id) => store.getThread(id), envelope.threadId)) return;
    const thread = envelope.threadId ? store.getThread(envelope.threadId) : null;
    const threadTitle = thread?.title;
    const mainThread = !!thread && thread.lineageKind !== "subagent" && !thread.vibeWorker;
    const threadId = envelope.event.type === "approval/resolved" || envelope.event.type === "question/answered" ? envelope.event.threadId : null;
    pending = pending.then(async () => {
      let params: Record<string, unknown> | null = null;
      while (!stopped) {
        try {
          // Folded once, off the append path, and only where work may resume.
          params ??= threadId ? { envelope, threadTitle, mainThread, pendingRequests: pendingRequests(store, threadId, envelope.seq) } : { envelope, threadTitle, mainThread };
          await sink.callRpc("event", params);
          if (!stopped) store.setKv(KEY, String(envelope.seq));
          return;
        } catch (err) {
          log(`${name} seq ${envelope.seq}: ${err instanceof Error ? err.message : String(err)}`);
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, retryMs);
          await promise;
        }
      }
    });
  };
  for (let after = cursor; ; ) {
    const page = store.replay(after, undefined, 1000);
    for (const envelope of page.events) enqueue(envelope);
    after = page.nextAfter;
    if (page.done) break;
  }
  const off = store.onEvent(enqueue);
  return () => { stopped = true; off(); };
}
