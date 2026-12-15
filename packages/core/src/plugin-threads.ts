// `ctx.threads` (plugin manifest permission `agent`): chat threads a plugin owns and the turns it starts in them.
// The plugin host refuses plugins without `agent`; this class refuses threads the plugin did not create with `ensure`.
import type {
  BackgroundTaskInput,
  PluginThreadsHost,
  ThreadApproval,
  ThreadApprovalDecision,
  ThreadApprovalResolved,
  ThreadEnsureOptions,
  ThreadPromptInput,
  ThreadPromptResult,
  ThreadReply,
} from "@apollo/plugin-sdk";
import type { EventEnvelope, Thread, ThreadId, ToolContent, Turn, TurnId } from "@apollo/protocol";
import { BackgroundJobs } from "./background-jobs.js";
import type { Agent } from "./agent.js";
import type { ClientRegistry } from "./devices.js";
import { isRecord } from "./guards.js";
import { RpcError, type Store } from "./store.js";

const MAX_KEY = 200;
const MAX_SOURCE = 64;
const MAX_INSTRUCTIONS = 32_000;
const kvKey = (pluginId: string) => `plugin-threads:${pluginId}`;
const instructionsKey = (threadId: string) => `plugin-thread-instructions:${threadId}`;
const invalid = (msg: string): never => {
  throw new RpcError("invalid_params", msg);
};

export interface PluginThreadsDeps {
  store: Store;
  agent: Pick<Agent, "prompt" | "steer" | "resolveApproval" | "abort">;
  /** A new thread with the core's defaults (first connection, default model, no project). */
  create(title: string, pinned: boolean): Promise<Thread>;
  /** Stores `input.images`; without it a prompt that brings images is refused. */
  attachments?: { put(name: unknown, mimeType: unknown, dataBase64: unknown): { id: string } };
  /** Which client last messaged each thread (devices.ts): a plugin's message is from none of them. */
  clients?: Pick<ClientRegistry, "forget">;
}

const MAX_PROMPT_IMAGES = 10;

/** The turn's final assistant text: its last non-empty assistant message, or "". */
export function finalText(store: Store, threadId: ThreadId, turnId: TurnId): string {
  const items = store.items(threadId).filter((i) => i.turnId === turnId);
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "assistant_message" && it.text.trim()) return it.text;
  }
  return "";
}

/** The owning plugin's standing instructions for a thread (`ensure` opts.instructions), or null. */
export function threadInstructions(store: Pick<Store, "getKv">, threadId: ThreadId): string | null {
  const text = store.getKv(instructionsKey(threadId));
  return text && text.trim() ? text : null;
}

/** The exact action an approval would allow, as plain text: the command, the change as -/+ lines, or the input. */
export function exactAction(content: readonly ToolContent[]): string {
  const lines = (prefix: string, text: string) => (text === "" ? [] : text.split("\n").map((l) => `${prefix}${l}`));
  return content
    .map((c) => {
      if (c.type === "terminal") return c.command;
      if (c.type === "diff") return [c.oldText === "" ? `write ${c.path}` : `edit ${c.path}`, ...lines("-", c.oldText), ...lines("+", c.newText)].join("\n");
      return c.text;
    })
    .join("\n\n");
}

const APPROVAL_DECISIONS: readonly string[] = ["allow_once", "deny"] satisfies ThreadApprovalDecision[];

export class PluginThreads implements PluginThreadsHost {
  /** In-flight creations per (plugin, key), so concurrent ensures make one thread. */
  private creating = new Map<string, Promise<{ threadId: string }>>();

  readonly jobs: BackgroundJobs;
  constructor(private deps: PluginThreadsDeps) {
    this.jobs = new BackgroundJobs(deps.store, deps.agent);
    this.jobs.recover();
  }

  async background(pluginId: string, threadId: string, input: BackgroundTaskInput) {
    this.requireOwned(pluginId, threadId);
    return this.jobs.start(pluginId, threadId, input);
  }
  async backgroundJobs(pluginId: string, threadId: string) {
    this.requireOwned(pluginId, threadId);
    return this.jobs.list(pluginId, threadId);
  }
  async cancelBackground(pluginId: string, threadId: string, jobId: string) {
    this.requireOwned(pluginId, threadId);
    return this.jobs.cancel(pluginId, threadId, jobId);
  }

  private owned(pluginId: string): Record<string, string> {
    const raw = this.deps.store.getKv(kvKey(pluginId));
    const map: unknown = raw ? JSON.parse(raw) : {};
    return isRecord(map) ? (map as Record<string, string>) : {};
  }

  /** Throws unless the plugin created this (still existing) thread with `ensure`. */
  private requireOwned(pluginId: string, threadId: unknown): Thread {
    if (typeof threadId !== "string" || threadId === "") invalid("threadId must be a non-empty string");
    const thread = Object.values(this.owned(pluginId)).includes(threadId as string) ? this.deps.store.getThread(threadId as string) : null;
    if (!thread) throw new RpcError("unauthorized", `plugin ${pluginId} does not own thread ${String(threadId)}`);
    return thread;
  }

  ensure(pluginId: string, key: string, opts: ThreadEnsureOptions): Promise<{ threadId: string }> {
    if (typeof key !== "string" || key === "" || key.length > MAX_KEY) invalid(`key must be a 1–${MAX_KEY} character string`);
    if (!isRecord(opts) || typeof opts.title !== "string" || opts.title.trim() === "") invalid("opts.title must be a non-empty string");
    if (opts.pinned !== undefined && typeof opts.pinned !== "boolean") invalid("opts.pinned must be a boolean");
    if (opts.instructions !== undefined && (typeof opts.instructions !== "string" || opts.instructions.length > MAX_INSTRUCTIONS))
      invalid(`opts.instructions must be a string of at most ${MAX_INSTRUCTIONS} characters`);
    const id = `${pluginId}\0${key}`;
    const inflight = this.creating.get(id);
    if (inflight) return inflight;
    const p = this.ensureNow(pluginId, key, opts).finally(() => this.creating.delete(id));
    this.creating.set(id, p);
    return p;
  }

  private async ensureNow(pluginId: string, key: string, opts: ThreadEnsureOptions): Promise<{ threadId: string }> {
    const { store } = this.deps;
    const existing = this.owned(pluginId)[key];
    const thread = existing ? store.getThread(existing) : null;
    if (thread) {
      if (opts.pinned !== undefined && (thread.pinned ?? false) !== opts.pinned) store.updateThread(thread.id, { pinned: opts.pinned });
      if (opts.instructions !== undefined) store.setKv(instructionsKey(thread.id), opts.instructions);
      return { threadId: thread.id };
    }
    // New, or the owner deleted the old one.
    const created = await this.deps.create(opts.title.trim(), opts.pinned ?? false);
    if (opts.instructions !== undefined) store.setKv(instructionsKey(created.id), opts.instructions);
    store.setKv(kvKey(pluginId), JSON.stringify({ ...this.owned(pluginId), [key]: created.id }));
    return { threadId: created.id };
  }

  async prompt(pluginId: string, threadId: string, input: ThreadPromptInput): Promise<ThreadPromptResult> {
    const thread = this.requireOwned(pluginId, threadId);
    if (!isRecord(input) || typeof input.text !== "string" || input.text.trim() === "") invalid("input.text must be a non-empty string");
    if (typeof input.source !== "string" || input.source.trim() === "" || input.source.length > MAX_SOURCE) invalid(`input.source must be a 1–${MAX_SOURCE} character string`);
    if (input.modelContext !== undefined && (typeof input.modelContext !== "string" || input.modelContext.length > MAX_INSTRUCTIONS)) invalid(`input.modelContext must be a string of at most ${MAX_INSTRUCTIONS} characters`);
    if (input.attachments !== undefined && (!Array.isArray(input.attachments) || !input.attachments.every((a) => typeof a === "string")))
      invalid("input.attachments must be an array of attachment ids");
    let ids = input.attachments as string[] | undefined;
    if (input.images !== undefined) {
      if (!Array.isArray(input.images) || input.images.length > MAX_PROMPT_IMAGES || !input.images.every(isRecord))
        invalid(`input.images must be an array of at most ${MAX_PROMPT_IMAGES} images`);
      if (input.images.length) {
        if (!this.deps.attachments) invalid("this core can't store images from plugins");
        // put validates name, type, size and content.
        ids = [...(ids ?? []), ...input.images.map((i) => this.deps.attachments!.put(i.name, i.mimeType, i.dataBase64).id)];
      }
    }
    const source = input.source.trim();
    // A plugin's message: the client that typed into this chat last is not who sent this.
    this.deps.clients?.forget(thread.id);

    // Every turn end on this thread from now on, so one that ends before we know its id is not missed.
    const ended = new Map<TurnId, Turn>();
    const waiters = new Map<TurnId, (t: Turn) => void>();
    let gone = false;
    let deleted: (() => void) | null = null;
    const off = this.deps.store.onEvent(({ event }: EventEnvelope) => {
      if (event.type === "turn/ended" && event.turn.threadId === thread.id) {
        ended.set(event.turn.id, event.turn);
        waiters.get(event.turn.id)?.(event.turn);
      } else if (event.type === "thread/deleted" && event.threadId === thread.id) {
        gone = true;
        deleted?.();
      }
    });
    try {
      let turnId: TurnId;
      let steered = false;
      try {
        turnId = this.deps.agent.prompt(thread.id, input.text, ids, undefined, source, input.modelContext);
      } catch (e) {
        if (!(e instanceof RpcError && e.code === "session_busy")) throw e;
        // A turn is running: join it through the existing steer path.
        const itemId = await this.deps.agent.steer(thread.id, input.text, ids, source, input.modelContext);
        const item = this.deps.store.items(thread.id).find((i) => i.id === itemId);
        if (!item) throw new Error("steered message not found");
        turnId = item.turnId;
        steered = item.kind === "user_message" && item.steered === true;
      }
      const turn =
        ended.get(turnId) ??
        (await new Promise<Turn>((resolve, reject) => {
          waiters.set(turnId, resolve);
          deleted = () => reject(new RpcError("not_found", `thread ${thread.id} was deleted`));
          if (gone) deleted();
        }));
      if (turn.status !== "completed") throw new Error(`turn ${turn.status}${turn.error ? `: ${turn.error}` : ""}`);
      return { text: finalText(this.deps.store, thread.id, turnId), turnId, steered };
    } finally {
      off();
    }
  }

  /** "plugin" when a plugin's prompt started or steered the turn. */
  private origin(threadId: ThreadId, turnId: TurnId): "app" | "plugin" {
    return this.deps.store.items(threadId).some((i) => i.turnId === turnId && i.kind === "user_message" && i.source !== undefined) ? "plugin" : "app";
  }

  async subscribe(pluginId: string, threadId: string, onReply: (r: ThreadReply) => void): Promise<() => void> {
    const thread = this.requireOwned(pluginId, threadId);
    return this.deps.store.onEvent(({ event }) => {
      if (event.type !== "turn/ended" || event.turn.threadId !== thread.id || event.turn.status !== "completed") return;
      const turnId = event.turn.id;
      onReply({ text: finalText(this.deps.store, thread.id, turnId), turnId, origin: this.origin(thread.id, turnId) });
    });
  }

  /** Approvals the thread's turns wait on, and their answers. The app keeps showing them as usual. */
  async watchApprovals(
    pluginId: string,
    threadId: string,
    on: { requested(a: ThreadApproval): void; resolved(r: ThreadApprovalResolved): void },
  ): Promise<() => void> {
    const thread = this.requireOwned(pluginId, threadId);
    return this.deps.store.onEvent(({ event }) => {
      if (event.type === "approval/requested" && event.request.threadId === thread.id) {
        const r = event.request;
        on.requested({
          requestId: r.requestId,
          turnId: r.turnId,
          title: r.title,
          tool: r.toolName,
          exactAction: exactAction(r.content),
          expiresAt: r.expiresAt,
          origin: this.origin(thread.id, r.turnId),
        });
      } else if (event.type === "approval/resolved" && event.threadId === thread.id) on.resolved({ requestId: event.requestId, decision: event.decision });
    });
  }

  /** The plugin's answer to a pending approval in a thread it owns; the core's own check means the first answer wins. */
  async resolveApproval(pluginId: string, threadId: string, requestId: string, decision: ThreadApprovalDecision): Promise<void> {
    const thread = this.requireOwned(pluginId, threadId);
    if (typeof requestId !== "string" || requestId === "") invalid("requestId must be a non-empty string");
    if (!APPROVAL_DECISIONS.includes(decision)) invalid(`decision must be one of ${APPROVAL_DECISIONS.join(", ")}`);
    this.deps.agent.resolveApproval(thread.id, requestId, decision);
  }
}
