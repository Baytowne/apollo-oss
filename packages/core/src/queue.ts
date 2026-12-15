import { randomUUID } from "node:crypto";
import type { ItemId, QueuedMessage, SentCommand_v1, Thread, ThreadId, TurnId, TurnStatus } from "@apollo/protocol";
import { RpcError, type Store } from "./store.js";

const log = (msg: string) => console.error(`[apollo:core] ${msg}`);
const AGENT = "chat_send";

/**
 * Abort reason of a pure wait (command_wait, wait_subagent, vibe_wait) that ended because an agent message was queued
 * for its thread (OMP's interruptible tools). Only the wait ends; the job or agent keeps running.
 */
export const WAIT_ENDED_BY_MESSAGE = "agent_message_arrived";
/** True when this wait signal was ended by an arriving agent message, not by a steer, Stop or timeout. */
export const endedByAgentMessage = (signal: AbortSignal | undefined): boolean => signal?.aborted === true && signal.reason === WAIT_ENDED_BY_MESSAGE;

/** The slice of `Agent` the queue drives. */
export interface QueueHost {
  /** A turn is running, waiting on the owner, or still winding down. */
  busy(thread: Thread): boolean;
  /** Throws like `thread/prompt` on attachments it would reject. */
  checkAttachments(ids: readonly string[] | undefined): void;
  /** `itemId` records the message under that id (a queued agent message keeps its queued id). */
  prompt(threadId: ThreadId, text: string, attachmentIds?: readonly string[], source?: string, itemId?: ItemId, command?: SentCommand_v1): TurnId;
  /** Whether the thread's transcript already holds this item, i.e. a queued message was delivered before a crash. */
  recorded(threadId: ThreadId, itemId: string): boolean;
  steer(threadId: ThreadId, text: string, attachmentIds?: readonly string[], source?: string, command?: SentCommand_v1): Promise<ItemId>;
}

/**
 * Messages sent while a run is busy (`Thread.queue`, oldest first). A completed turn starts the next one; an aborted
 * or failed turn leaves the owner's for the owner, who can steer one into a run or remove it. An agent message
 * (`source: "chat_send"`) at the front also starts after a failed turn, never after a Stop.
 */
export class MessageQueue {
  constructor(
    private store: Store,
    private host: QueueHost,
  ) {}

  /** `thread/queue/add` (and `thread/command/run` with `command`): queues on a busy thread; on an idle one starts the turn at once. */
  add(threadId: ThreadId, text: string, attachmentIds?: readonly string[], source?: string, command?: SentCommand_v1): { queued: QueuedMessage | null; turnId: TurnId | null } {
    const thread = this.store.requireThread(threadId);
    if (!this.host.busy(thread)) return { queued: null, turnId: this.host.prompt(threadId, text, attachmentIds, source, undefined, command) };
    this.host.checkAttachments(attachmentIds);
    const queued: QueuedMessage = { id: randomUUID(), text, ...(attachmentIds?.length ? { attachmentIds: [...attachmentIds] } : {}), ...(source ? { source } : {}), ...(command ? { command_v1: command } : {}), createdAt: new Date().toISOString() };
    this.store.updateThread(threadId, { queue: [...(thread.queue ?? []), queued] });
    return { queued, turnId: null };
  }

  /**
   * An agent message with a stable id (a command job's outcome, keyed by its outbox key), recorded at most once: nothing
   * happens when the transcript or the queue already holds that id. Durable when this returns: either the user message
   * is recorded under `id` (a turn started on an idle thread) or the message is in `Thread.queue`, where the next model
   * request of a running turn (`deliverAgentMessages`) or the next drain records it under the same id.
   * `start: false` only queues, for deliveries that must not start a turn yet (core startup).
   */
  addOnce(threadId: ThreadId, id: string, text: string, opts: { start: boolean }): "duplicate" | "started" | "queued" {
    const thread = this.store.requireThread(threadId);
    if (this.host.recorded(threadId, id) || (thread.queue ?? []).some((q) => q.id === id)) return "duplicate";
    if (opts.start && !this.host.busy(thread)) {
      try {
        this.host.prompt(threadId, text, undefined, AGENT, id);
        return "started";
      } catch (e) {
        // Recorded before the failure: delivered. Otherwise it waits in the queue like any agent message.
        if (this.host.recorded(threadId, id)) return "started";
        log(`agent message did not start, queued instead: ${(e as Error).message}`);
      }
    }
    const queued: QueuedMessage = { id, text, source: AGENT, createdAt: new Date().toISOString() };
    this.store.updateThread(threadId, { queue: [...(this.store.requireThread(threadId).queue ?? []), queued] });
    return "queued";
  }

  /**
   * Drops a queued agent message (by its stable id) that has not been delivered yet, e.g. a command job's outcome the
   * agent already read through command_wait or command_cancel (OMP marks such results consumed). False when absent.
   */
  withdraw(threadId: ThreadId, id: string): boolean {
    const thread = this.store.getThread(threadId);
    const queue = thread?.queue ?? [];
    if (!queue.some((q) => q.id === id && q.source === AGENT)) return false;
    this.store.updateThread(threadId, { queue: queue.filter((q) => q.id !== id) });
    return true;
  }

  /** `thread/queue/remove`. */
  remove(threadId: ThreadId, queuedId: string): QueuedMessage {
    const thread = this.store.requireThread(threadId);
    const queue = thread.queue ?? [];
    const found = queue.find((q) => q.id === queuedId);
    if (!found) throw new RpcError("not_found", `queued message not found: ${queuedId}`);
    this.store.updateThread(threadId, { queue: queue.filter((q) => q.id !== queuedId) });
    return found;
  }

  /** `thread/queue/steer`: moves the message into the running turn, or starts the next turn when none runs. */
  async steer(threadId: ThreadId, queuedId: string): Promise<ItemId> {
    const index = (this.store.requireThread(threadId).queue ?? []).findIndex((q) => q.id === queuedId);
    // Removed first, so a turn completing meanwhile cannot also start it.
    const msg = this.remove(threadId, queuedId);
    try {
      return await this.host.steer(threadId, msg.text, msg.attachmentIds, msg.source, msg.command_v1);
    } catch (e) {
      this.restore(threadId, msg, index);
      throw e;
    }
  }

  /** After a turn ends: a completed turn on a live thread starts the first queued message. True when one started. */
  drain(threadId: ThreadId, status: TurnStatus): boolean {
    if (status !== "completed" && status !== "error") return false;
    let thread = this.store.getThread(threadId);
    let next = thread?.queue?.[0];
    // An agent message recorded before a crash took it off the queue: drop it, never deliver it twice.
    while (thread && next?.source === AGENT && this.host.recorded(threadId, next.id)) {
      thread = this.store.updateThread(threadId, { queue: thread.queue!.slice(1) });
      next = thread.queue?.[0];
    }
    if (!thread || !next || this.host.busy(thread)) return false;
    if (status !== "completed" && next.source !== AGENT) return false;
    if (next.source === AGENT) {
      // Recorded first, then taken off the queue: a crash between the two leaves it for the dedupe above.
      try {
        this.host.prompt(threadId, next.text, next.attachmentIds, next.source, next.id);
      } catch (e) {
        log(`queued agent message did not start: ${(e as Error).message}`);
        return false;
      }
      this.store.updateThread(threadId, { queue: (this.store.getThread(threadId)?.queue ?? []).filter((q) => q.id !== next!.id) });
      return true;
    }
    this.store.updateThread(threadId, { queue: thread.queue!.slice(1) });
    try {
      this.host.prompt(threadId, next.text, next.attachmentIds, next.source, undefined, next.command_v1);
      return true;
    } catch (e) {
      // Left for the owner, e.g. an attachment that has since gone.
      log(`queued message did not start: ${(e as Error).message}`);
      this.restore(threadId, next, 0);
      return false;
    }
  }

  private restore(threadId: ThreadId, msg: QueuedMessage, index: number): void {
    const thread = this.store.getThread(threadId);
    if (!thread) return;
    const queue = [...(thread.queue ?? [])];
    queue.splice(Math.max(0, Math.min(index, queue.length)), 0, msg);
    this.store.updateThread(threadId, { queue });
  }
}
