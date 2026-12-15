// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/vibe/{runtime,lifecycle,state}.ts,
// tools/vibe.ts, prompts/system/vibe-mode-active.md and prompts/tools/vibe-*.md.
//
// Vibe mode: the chat becomes a director with a read-only toolset plus five vibe tools that drive persistent worker
// sessions. In Apollo a worker is an ordinary `subagent` child thread (hidden from the sidebar, shown in the subagent
// panel) carrying `Thread.vibeWorker`; it keeps its whole conversation, so follow-ups continue it instead of
// respawning. Spawns and sends return at once; a finished worker turn is returned by `vibe_wait`, or else delivered to
// the director as a recorded `vibe_wait` result in a turn of its own once the director is idle.
import { randomUUID } from "node:crypto";
import type { ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { AssistantMessageItem, ItemId, Thread, ThreadId, ToolCallItem, Turn, TurnId, VibeWorkerInfo } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import { endedByAgentMessage } from "./queue.js";
import { RpcError, type Store, truncate } from "./store.js";
import { MAX_SUBAGENT_DEPTH } from "./subagents.js";

export type VibeCli = VibeWorkerInfo["cli"];

/** Default `vibe_wait` window (OMP: DEFAULT_WAIT_TIMEOUT_MS). */
export const VIBE_WAIT_DEFAULT_S = 30;
const VIBE_WAIT_MAX_S = 600;
/** Response cap inside a turn result (OMP: RESPONSE_PREVIEW_MAX); the full answer stays on the worker thread. */
const RESPONSE_MAX = 6000;
/** Activity trace lines per turn (OMP: TURN_TRACE_CAP) and per line. */
const TRACE_CAP = 40;
const TRACE_LINE_MAX = 120;
const MAX_NAME = 48;

const tool = (name: string, tier: ToolDefinition["tier"], description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition => ({
  name,
  tier,
  description,
  inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
});

// prompts/tools/vibe-*.md
export const VIBE_TOOLS: ToolDefinition[] = [
  tool(
    "vibe_spawn",
    "exec",
    `Starts persistent conversational coding-agent worker session (edit, bash, grep, everything).

CLI flavor by task:
- \`fast\`: low-latency model; mechanical, well-specified work (renames, boilerplate, running tests, data collection).
- \`good\`: strong model; hard work (design, debugging, multi-file changes, judgment calls).

\`prompt\`: first session instruction. Worker starts with NO context beyond it; include files, constraints, acceptance criteria.
\`name\`: optional session label; otherwise generated.

Returns session id immediately. On worker completion, turn result—activity trace + worker response—delivered automatically. Do not wait unless blocked; direct other sessions.

Session persists after turn; remembers whole conversation. Same-workstream follow-up: \`vibe_send\`; NEVER spawn second session.`,
    {
      cli: { type: "string", enum: ["fast", "good"], description: "worker flavor: fast = low-latency model for mechanical work; good = strong model for hard work" },
      name: { type: "string", maxLength: MAX_NAME, description: "optional session name; generated when omitted" },
      prompt: { type: "string", description: "first instruction; the worker starts with no other context" },
    },
    ["cli", "prompt"],
  ),
  tool(
    "vibe_send",
    "exec",
    `Send a worker session message by id from \`vibe_spawn\`/\`vibe_list\`. Session retains full conversation history; refer naturally ("now do the same for the other module").

Returns immediately with an ack:
- \`turn\`: worker idle → new turn; result self-delivers when done.
- \`steered\`: worker mid-turn → message injected into the running turn as live steering.
- \`queued\`: worker busy and not steerable → message runs automatically as next turn.

Use for follow-ups, corrections, scope changes, review requests. NEVER re-explain prior context; session already has it.`,
    {
      session: { type: "string", description: "session id from vibe_spawn / vibe_list" },
      message: { type: "string", description: "message for the session; steers mid-turn, else runs as its next turn" },
    },
    ["session", "message"],
  ),
  tool(
    "vibe_wait",
    "read",
    `Blocks until ONE watched session finishes its current turn, the timeout elapses, or you are interrupted (an agent message arriving for this chat ends the wait too, and follows its result) — not until all finish. Re-issue to keep waiting.

Turn results normally deliver themselves; you NEVER need this to receive output. Use it only when you are completely blocked and cannot direct any other session.

- \`sessions\` — ids to watch. Omit to watch every session with a turn in flight.
- \`timeout\` — seconds to wait (default ${VIBE_WAIT_DEFAULT_S}).

A finished turn's full result (activity trace + response) is returned here and will not be re-delivered separately.`,
    {
      sessions: { type: "array", items: { type: "string" }, description: "session ids to watch; omit to watch every session with a turn in flight" },
      timeout: { type: "number", description: `max seconds to wait (default ${VIBE_WAIT_DEFAULT_S})` },
    },
  ),
  tool(
    "vibe_kill",
    "read",
    `Terminates worker session: aborts in-flight turn, if any; discards session. Conversation cannot continue; its transcript stays readable as a subagent thread.

Kill stuck, looping, or completed-workstream sessions. Free dead weight → legible roster.`,
    { session: { type: "string", description: "session id to terminate" } },
    ["session"],
  ),
  tool(
    "vibe_list",
    "read",
    `Worker-session roster: id, CLI flavor (\`fast\`/\`good\`), state (\`running\`/\`idle\`), model, turn count, one-line gist of latest activity. Sessions you killed collapse to one trailing line of ids.

Use to reorient: existing sessions, busy workers, idle workers ready for next instruction.`,
    {},
  ),
];
export const VIBE_TOOL_NAMES: ReadonlySet<string> = new Set(VIBE_TOOLS.map((t) => t.name));
export const vibeTool = (name: string): ToolDefinition | undefined => VIBE_TOOLS.find((t) => t.name === name);

// prompts/system/vibe-mode-active.md
export function vibeModePrompt(toolNames: readonly string[]): string {
  const todo = toolNames.includes("todo");
  const base = toolNames.filter((n) => !VIBE_TOOL_NAMES.has(n)).map((n) => `\`${n}\``).join(", ");
  return `<vibe-mode>
Vibe mode ON. You are DIRECTOR: drive two worker CLIs, full coding agents with every normal tool; NEVER edit, run, or build yourself. Verify work by reading files.

Toolset: ${base ? `${base}, ` : ""}\`vibe_spawn\`, \`vibe_send\`, \`vibe_wait\`, \`vibe_kill\`, \`vibe_list\`.

# Workers

- \`fast\`: low-latency model; mechanical, well-specified work — renames, small fixes, boilerplate, data collection, tests and output reports.
- \`good\`: strong model; design, tricky debugging, multi-file refactors, judgment-heavy work.

Sessions: persistent worker conversations; remember instructions and work. One session per workstream; keep it on that workstream. Spawn once, then use the SAME session for follow-ups; NEVER respawn it.

# Direction

1. Split requests into independent workstreams.
2. \`vibe_spawn\` each with a complete self-contained brief: files, constraints, acceptance criteria. Workers start blank; never see this conversation.
3. Sends/spawns return immediately; results arrive when a worker finishes its turn. If the director is busy, the result waits for turn settlement. Stop or a failed director turn never starts a hidden delivery; the result stays pending until the next completed director turn. Direct other sessions meanwhile; call \`vibe_wait\` only when unable to proceed without a result.
4. On each result, read touched files to verify claims before building on them; \`vibe_send\` corrections, next step, or review request.
${todo ? "After reading and verifying a result, use `todo` for the parent session list; workers do not own this bookkeeping.\n" : ""}5. Route by difficulty: draft with \`fast\`; escalate to \`good\` if \`fast\` stalls or judgment is needed. \`good\` designs; \`fast\` executes mechanical parts.
6. \`vibe_kill\` stuck sessions or sessions whose workstream is done; \`vibe_list\` if roster lost.

Run sessions concurrently — normally one \`fast\` and one \`good\` on different workstreams. Final outcome yours: verify by reading; do not take a worker's word for it.
</vibe-mode>`;
}

/** The director's toolset: read-tier tools only (so no `task`), plus the vibe tools. */
export function vibeToolset(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return [...tools.filter((t) => t.tier === "read" && !VIBE_TOOL_NAMES.has(t.name)), ...VIBE_TOOLS];
}

/** `pluginSettings.vibe` → worker models; a missing one runs on the director's model (OMP: sonic/@smol and task/@task). */
export function vibeModels(settings: Record<string, unknown> | undefined): Partial<Record<VibeCli, string>> {
  const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return { fast: pick(settings?.fastModel), good: pick(settings?.goodModel) };
}

/**
 * `thread/update` vibe patch: plan mode and vibe mode exclude each other (OMP blocks vibe in plan mode), and vibe stays
 * off while autoresearch runs, since the director's read-only toolset drops the experiment tools.
 */
export function vibePatch(thread: Thread, vibe: unknown, mode: Thread["mode"] | undefined): Partial<Thread> {
  if (vibe !== undefined && typeof vibe !== "boolean") throw new RpcError("invalid_params", "vibe must be a boolean");
  const on = vibe ?? thread.vibe?.on === true;
  if (on && (mode ?? thread.mode) === "plan") throw new RpcError("invalid_params", vibe ? "exit plan mode before vibe mode" : "exit vibe mode before plan mode");
  if (vibe === true && thread.autoresearch?.status === "active") throw new RpcError("invalid_params", "Turn off /autoresearch first.");
  if (vibe === true && (thread.depth ?? 0) >= MAX_SUBAGENT_DEPTH) throw new RpcError("invalid_params", `vibe workers would pass the subagent depth limit (${MAX_SUBAGENT_DEPTH})`);
  return vibe === undefined ? {} : { vibe: vibe ? { on: true } : null };
}

/** The slice of `Agent` the registry drives. */
export interface VibeHost {
  prompt(threadId: ThreadId, text: string): TurnId;
  steer(threadId: ThreadId, text: string): Promise<ItemId>;
  /** Queues on a busy thread, else starts the turn (`thread/queue/add`). */
  enqueue(threadId: ThreadId, text: string): { turnId: TurnId | null };
  abort(threadId: ThreadId): void;
  busy(threadId: ThreadId): boolean;
  /** Starts a hidden turn on an idle thread, `seed` recording its first items; false when busy. */
  startHidden(threadId: ThreadId, prompt: string, notice: string, seed: (turnId: TurnId) => void): boolean;
}

interface Settled {
  workerId: ThreadId;
  text: string;
}

type WorkerState = "running" | "idle" | "dead";

/**
 * Persistent fast/good worker sessions per director thread (OMP `VibeSessionRegistry`). The store is the roster —
 * workers are the director's `subagent` children with `vibeWorker`, so they survive a core restart; only undelivered
 * turn results live in memory.
 */
export class VibeRegistry {
  /** Settled worker turns per director, not yet returned by `vibe_wait` or delivered. */
  private pending = new Map<ThreadId, Settled[]>();
  /** Blocked `vibe_wait` calls per director. */
  private waiters = new Map<ThreadId, Set<() => void>>();

  constructor(
    private store: Store,
    private host: VibeHost,
    private models: () => Partial<Record<VibeCli, string>> = () => ({}),
  ) {
    store.onEvent(({ event: e }) => {
      if (e.type === "turn/ended") this.onTurnEnded(e.turn);
    });
  }

  /** Workers of a director, oldest first, killed ones included. */
  workers(directorId: ThreadId): Thread[] {
    return this.store
      .listThreads()
      .filter((t) => t.parentThreadId === directorId && t.lineageKind === "subagent" && t.vibeWorker)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private state(w: Thread): WorkerState {
    const t = this.store.getThread(w.id) ?? w;
    if (t.vibeWorker?.killed) return "dead";
    return t.status === "running" || t.status === "waiting_approval" || this.host.busy(t.id) ? "running" : "idle";
  }

  /** Work whose result can still resume the director; independent plugin jobs are not included. */
  hasPendingWork(directorId: ThreadId): boolean {
    return !!this.pending.get(directorId)?.length || this.workers(directorId).some(w => this.state(w) === "running");
  }

  /** By name, or by thread id. */
  private find(directorId: ThreadId, ref: string): Thread {
    const all = this.workers(directorId);
    const w = all.find((t) => t.vibeWorker!.name === ref) ?? all.find((t) => t.id === ref);
    if (!w) throw new RpcError("not_found", `no vibe session "${ref}"; vibe_list shows the roster`);
    return w;
  }

  /** Runs one vibe tool call for the director. */
  async call(director: Thread, name: string, input: unknown, signal: AbortSignal): Promise<ToolResult> {
    if (!director.vibe?.on) return { output: `Error: ${name} is only available in vibe mode.`, isError: true };
    const args = isRecord(input) ? input : {};
    try {
      switch (name) {
        case "vibe_spawn": {
          const cli = args.cli;
          if (cli !== "fast" && cli !== "good") throw new RpcError("invalid_params", 'cli must be "fast" or "good"');
          if (typeof args.prompt !== "string" || !args.prompt.trim()) throw new RpcError("invalid_params", "prompt must be a non-empty string");
          const w = this.spawn(director, cli, args.prompt, typeof args.name === "string" ? args.name : undefined);
          const id = w.vibeWorker!.name;
          return { output: `Spawned ${cli} session \`${id}\` on ${w.model}. The turn result will be delivered when it finishes — keep directing other sessions meanwhile. Continue this one with vibe_send \`${id}\`.` };
        }
        case "vibe_send": {
          if (typeof args.session !== "string" || typeof args.message !== "string") throw new RpcError("invalid_params", "input must be { session: string, message: string }");
          const { id, mode } = await this.send(director.id, args.session, args.message);
          return {
            output:
              mode === "turn"
                ? `Started a new turn on \`${id}\`. Its result will be delivered when the turn finishes.`
                : mode === "steered"
                  ? `Steered \`${id}\` mid-turn — the running turn sees your message at its next step.`
                  : `\`${id}\` is busy; your message is queued and runs automatically as the next turn.`,
          };
        }
        case "vibe_wait": {
          const sessions = Array.isArray(args.sessions) ? args.sessions.filter((s): s is string => typeof s === "string") : undefined;
          const timeout = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, VIBE_WAIT_MAX_S) : VIBE_WAIT_DEFAULT_S;
          return await this.wait(director.id, sessions, timeout * 1000, signal);
        }
        case "vibe_kill": {
          if (typeof args.session !== "string") throw new RpcError("invalid_params", "input must be { session: string }");
          const { id, cancelled } = this.kill(director.id, args.session);
          return { output: `Killed session \`${id}\`.${cancelled ? " Its in-flight turn was cancelled." : ""} Its transcript stays readable as a subagent thread.` };
        }
        case "vibe_list":
          return { output: this.list(director.id) };
        default:
          return { output: `Unknown vibe tool: ${name}`, isError: true };
      }
    } catch (e) {
      return { output: `Error: ${(e as Error).message}`, isError: true };
    }
  }

  /** Creates the worker thread and starts its first turn; returns at once. */
  spawn(director: Thread, cli: VibeCli, prompt: string, requested?: string): Thread {
    const depth = (director.depth ?? 0) + 1;
    if (depth > MAX_SUBAGENT_DEPTH) throw new RpcError("invalid_params", `subagent depth limit (${MAX_SUBAGENT_DEPTH}) reached`);
    const all = this.workers(director.id);
    const taken = new Set(all.map((w) => w.vibeWorker!.name));
    const stem = requested?.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, MAX_NAME);
    let name = stem || `${cli}-1`;
    for (let n = 2; taken.has(name); n++) name = `${stem || cli}-${n}`;
    const model = this.models()[cli] ?? director.model;
    const at = new Date().toISOString();
    const worker: Thread = {
      id: randomUUID(),
      title: `Vibe ${cli}: ${name}`,
      projectRoot: director.projectRoot,
      projectLabel: director.projectLabel,
      connectionId: director.connectionId,
      model,
      // The director's level holds for the director's model; another model keeps its own default.
      thinking: model === director.model ? (director.thinking ?? "auto") : "auto",
      mode: "normal",
      autonomy: director.autonomy,
      status: "idle",
      pinned: false,
      createdAt: at,
      updatedAt: at,
      usage: null,
      parentThreadId: director.id,
      depth,
      lineageKind: "subagent",
      vibeWorker: { cli, name },
      // A Chat director's workers are Chat too, so they work in its scratch folder (chat-surface.ts).
      ...(director.surface_v1 ? { surface_v1: director.surface_v1 } : {}),
    };
    this.store.appendEvent({ type: "thread/created", thread: worker });
    try {
      this.host.prompt(worker.id, prompt.trim());
    } catch (e) {
      this.store.updateThread(worker.id, { status: "error", vibeWorker: { cli, name, killed: true } });
      throw e;
    }
    return this.store.requireThread(worker.id);
  }

  /** Mid-turn → steered; busy otherwise → queued; idle → a new turn. */
  async send(directorId: ThreadId, ref: string, message: string): Promise<{ id: string; mode: "turn" | "steered" | "queued" }> {
    const w = this.find(directorId, ref);
    const id = w.vibeWorker!.name;
    if (w.vibeWorker!.killed) throw new RpcError("invalid_params", `vibe session "${id}" is dead; spawn a new one with vibe_spawn`);
    const text = message.trim();
    if (!text) throw new RpcError("invalid_params", "message must not be empty");
    if (w.status === "running" || w.status === "waiting_approval") {
      await this.host.steer(w.id, text);
      return { id, mode: "steered" };
    }
    return { id, mode: this.host.enqueue(w.id, text).turnId ? "turn" : "queued" };
  }

  /** Blocks until one watched worker settles a turn, the timeout or an abort; returns what settled. */
  async wait(directorId: ThreadId, refs: string[] | undefined, timeoutMs: number, signal?: AbortSignal): Promise<ToolResult> {
    const watched = refs?.length ? refs.map((r) => this.find(directorId, r)) : this.workers(directorId).filter((w) => this.state(w) === "running");
    const ids = new Set(watched.map((w) => w.id));
    const ready = () => (this.pending.get(directorId) ?? []).some((s) => ids.has(s.workerId));
    let timedOut = false;
    if (!ready() && watched.some((w) => this.state(w) === "running")) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => void (ready() && resolve());
      const set = this.waiters.get(directorId) ?? new Set();
      set.add(wake);
      this.waiters.set(directorId, set);
      const timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      const onAbort = () => resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await promise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        set.delete(wake);
        if (set.size === 0) this.waiters.delete(directorId);
      }
    }
    const settled = this.take(directorId, ids);
    const still = watched.filter((w) => this.state(w) === "running").map((w) => `\`${w.vibeWorker!.name}\``);
    if (settled.length === 0 && still.length === 0) return { output: "No turns in flight to wait for." };
    const lines = settled.map((s) => s.text);
    if (still.length) lines.push(`Still running: ${still.join(", ")}.`);
    if (timedOut && settled.length === 0) lines.push("Wait window elapsed before any turn settled — re-issue vibe_wait to keep waiting.");
    if (endedByAgentMessage(signal)) lines.push("The wait ended early because an agent message arrived for this chat; it follows this result, so read it before waiting again. Workers keep running.");
    return { output: lines.join("\n\n") };
  }

  /** Aborts any running turn and retires the worker; its thread stays as a readable transcript. */
  kill(directorId: ThreadId, ref: string): { id: string; cancelled: boolean } {
    const w = this.find(directorId, ref);
    const id = w.vibeWorker!.name;
    if (w.vibeWorker!.killed) return { id, cancelled: false };
    const cancelled = this.state(w) === "running";
    // Marked first, so the aborted turn's end is not reported as a result.
    this.store.updateThread(w.id, { vibeWorker: { ...w.vibeWorker!, killed: true }, queue: [] });
    this.host.abort(w.id);
    this.take(directorId, new Set([w.id]));
    return { id, cancelled };
  }

  /** Vibe mode exit or director deletion: every live worker dies with it (OMP `killAll` on mode exit). */
  killAll(directorId: ThreadId): number {
    let n = 0;
    for (const w of this.workers(directorId))
      if (!w.vibeWorker!.killed) {
        this.kill(directorId, w.id);
        n++;
      }
    this.pending.delete(directorId);
    return n;
  }

  list(directorId: ThreadId): string {
    const all = this.workers(directorId);
    const killed = all.filter((w) => w.vibeWorker!.killed).map((w) => `\`${w.vibeWorker!.name}\``);
    const lines = all
      .filter((w) => !w.vibeWorker!.killed)
      .map((w) => {
        const turns = this.store.countTurns(w.id);
        const gist = this.gist(w.id);
        return [`- \`${w.vibeWorker!.name}\` [${w.vibeWorker!.cli}] ${this.state(w)}`, `${turns} turn${turns === 1 ? "" : "s"}`, w.model, ...(gist ? [`last: ${gist}`] : [])].join(" · ");
      });
    if (lines.length === 0) lines.push(killed.length ? "No live vibe sessions." : "No vibe sessions. Spawn one with vibe_spawn.");
    if (killed.length) lines.push(`Killed (${killed.length}): ${killed.join(", ")}`);
    return lines.join("\n");
  }

  /**
   * On an idle director (after its turn, or when a worker settles): undelivered results start a turn of their own,
   * recorded as a completed `vibe_wait` so they stay in the director's history. True when one started.
   */
  deliver(directorId: ThreadId): boolean {
    const director = this.store.getThread(directorId);
    if (!director?.vibe?.on) {
      this.pending.delete(directorId);
      return false;
    }
    const settled = this.pending.get(directorId) ?? [];
    if (settled.length === 0) return false;
    const names = settled.map((s) => this.store.getThread(s.workerId)?.vibeWorker?.name ?? s.workerId);
    const notice = `Vibe: ${names.join(", ")} finished ${settled.length === 1 ? "a turn" : "turns"}.`;
    const prompt = "Worker turn results arrived (recorded as the vibe_wait result that follows). Verify by reading, then keep directing.";
    return this.host.startHidden(directorId, prompt, notice, (turnId) => {
      const taken = this.take(directorId, new Set(settled.map((s) => s.workerId)));
      const at = new Date().toISOString();
      const item: ToolCallItem = {
        id: randomUUID(),
        threadId: directorId,
        turnId,
        createdAt: at,
        kind: "tool_call",
        toolCallId: `vibe_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        name: "vibe_wait",
        title: `Worker results: ${names.join(", ")}`,
        tier: "read",
        status: "completed",
        input: { sessions: names },
        content: [],
        locations: [],
        output: taken.map((s) => s.text).join("\n\n"),
        error: null,
        startedAt: at,
        endedAt: at,
      };
      this.store.appendEvent({ type: "item/started", item });
      this.store.appendEvent({ type: "item/completed", item });
    });
  }

  private onTurnEnded(turn: Turn): void {
    const w = this.store.getThread(turn.threadId);
    if (!w?.vibeWorker || w.vibeWorker.killed || !w.parentThreadId) return;
    const directorId = w.parentThreadId;
    this.pending.set(directorId, [...(this.pending.get(directorId) ?? []), { workerId: w.id, text: this.result(w, turn) }]);
    for (const wake of [...(this.waiters.get(directorId) ?? [])]) wake();
    // A busy director's completed turn will deliver from Agent.afterTurn. If its turn was stopped or failed,
    // do not turn the worker result into a hidden follow-up; keep it pending for the next completed turn.
    setImmediate(() => {
      const lastTurn = this.store.snapshot(directorId).turns.at(-1);
      const stopped = lastTurn?.status === "aborted" || lastTurn?.status === "error";
      if (!this.host.busy(directorId) && !stopped) this.deliver(directorId);
    });
  }

  private take(directorId: ThreadId, ids: ReadonlySet<ThreadId>): Settled[] {
    const list = this.pending.get(directorId) ?? [];
    const rest = list.filter((s) => !ids.has(s.workerId));
    if (rest.length) this.pending.set(directorId, rest);
    else this.pending.delete(directorId);
    return list.filter((s) => ids.has(s.workerId));
  }

  private gist(workerId: ThreadId): string | null {
    const last = this.store.items(workerId).findLast((it) => it.kind === "tool_call" || (it.kind === "assistant_message" && it.text.trim() !== ""));
    if (last?.kind === "tool_call") return firstLine(last.title, 100);
    if (last?.kind === "assistant_message") return firstLine(last.text, 100);
    return null;
  }

  /** prompts/tools/vibe-turn-result.md: the turn's activity trace and the worker's final answer. */
  private result(w: Thread, turn: Turn): string {
    const items = this.store.items(w.id).filter((it) => it.turnId === turn.id);
    const calls = items.filter((it): it is ToolCallItem => it.kind === "tool_call");
    const trace = calls.slice(-TRACE_CAP).map((c) => `- ${firstLine(`${c.name}: ${c.title}`, TRACE_LINE_MAX)}`);
    const overflow = calls.length - Math.min(calls.length, TRACE_CAP);
    const answer = items.findLast((it): it is AssistantMessageItem => it.kind === "assistant_message" && it.text.trim() !== "");
    let response = answer?.text.trim() || "(no output)";
    const cut = response.length > RESPONSE_MAX;
    if (cut) response = truncate(response, RESPONSE_MAX);
    const { cli, name } = w.vibeWorker!;
    const duration = turn.endedAt ? formatDuration(Date.parse(turn.endedAt) - Date.parse(turn.startedAt)) : "?";
    return [
      `<vibe-turn session="${name}" cli="${cli}" turn="${turn.index + 1}" status="${turn.status}" duration="${duration}" model="${w.model}">`,
      `<activity tool-calls="${calls.length}">`,
      ...(overflow ? [`- … ${overflow} earlier tool call(s) not shown`] : []),
      ...trace,
      "</activity>",
      `<response${cut ? ` truncated="true" full-output="subagent thread ${w.id}"` : ""}>`,
      response,
      "</response>",
      ...(turn.error ? [`<error>${turn.error}</error>`] : []),
      `Session \`${name}\` is idle and retains this conversation — continue it with vibe_send.`,
      "</vibe-turn>",
    ].join("\n");
  }
}

function firstLine(text: string, max: number): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
