// A scripted in-process core for tests: Bun.serve WebSocket speaking Apollo's JSON-RPC and event stream.
import type { Server, ServerWebSocket } from "bun";
import type {
  ApolloEvent,
  ApprovalDecision,
  AssistantMessageItem,
  ApprovalRequestItem,
  Connection,
  EventEnvelope,
  Item,
  ModelInfo,
  QuestionRequestItem,
  Thread,
  Turn,
} from "../src/protocol.ts";

export const MODELS: ModelInfo[] = [
  { id: "claude/opus", provider: "claude", displayName: "Opus 5.5", contextWindow: 200_000, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], adaptiveThinking: true },
  { id: "openrouter/kimi", provider: "openrouter", displayName: "Kimi K3", contextWindow: 128_000, thinkingLevels: ["low", "high"], catalog_v1: { provider: "moonshot", inputPerMTok: 0.6, outputPerMTok: 2.5 } },
];

export const CONNECTIONS: Connection[] = [
  { id: "conn-local", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
];

type Script = (core: FakeCore, thread: Thread, turn: Turn, text: string) => Promise<void> | void;

let ids = 0;
const id = (p: string) => `${p}_${(++ids).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const iso = () => new Date().toISOString();

export class FakeCore {
  server!: Server<unknown>;
  token = "test-token";
  seq = 0;
  log: EventEnvelope[] = [];
  threads = new Map<string, Thread>();
  turns = new Map<string, Turn[]>();
  items = new Map<string, Item[]>();
  calls: Array<{ method: string; params: any }> = [];
  sockets = new Set<ServerWebSocket<unknown>>();
  /**
   * Behaves like a core reached remotely with an owner sign-in: hello needs the core token or a token `verify`
   * accepts (a token-less hello is refused), and `/auth/provider` names the sign-in.
   */
  signIn: { provider: Record<string, unknown>; verify: (token: string) => Promise<boolean> } | null = null;
  /** Every hello: which socket said it, with what token. */
  hellos: Array<{ socket: number; token: string | undefined; ok: boolean; client: unknown }> = [];
  private socketIds = 0;
  script: Script = async (core, thread, turn) => {
    const reply = core.item<AssistantMessageItem>(thread, turn, { kind: "assistant_message", text: "", complete: false });
    for (const part of ["Hello", " from", " the fake core."]) core.delta(thread, reply, part);
    core.complete(thread, { ...reply, text: "Hello from the fake core.", complete: true });
    core.endTurn(thread, turn, "completed");
  };
  private promptWaiters: Array<() => void> = [];
  /** Resolves at the next steer (a prompt sent while a turn runs): scripted demos wait on it between steps. */
  waitForPrompt(): Promise<void> {
    return new Promise((resolve) => this.promptWaiters.push(resolve));
  }
  private approvals = new Map<string, (d: ApprovalDecision) => void>();
  /** Stored attachments (`attachment/put`), by id. */
  attachments = new Map<string, { id: string; name: string; mimeType: string; size: number; dataBase64: string }>();
  private questions = new Map<string, (a: { answer?: string; answers?: string[] }) => void>();

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}/rpc`;
  }

  start(): this {
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) => {
        if (new URL(req.url).pathname === "/auth/provider") return this.signIn ? Response.json(this.signIn.provider) : new Response("not found", { status: 404 });
        return server.upgrade(req, { data: { id: ++this.socketIds } }) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open: (ws) => { this.sockets.add(ws); },
        close: (ws) => { this.sockets.delete(ws); },
        message: (ws, raw) => void this.onMessage(ws, String(raw)),
      },
    });
    return this;
  }

  stop(): void {
    this.server.stop(true);
  }

  emit(event: ApolloEvent, threadId: string | null): void {
    const env: EventEnvelope = { seq: ++this.seq, threadId, at: iso(), event };
    this.log.push(env);
    for (const ws of this.sockets) if ((ws.data as { subscribed?: boolean } | undefined)?.subscribed) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: env }));
  }

  private setThread(t: Thread): Thread {
    this.threads.set(t.id, t);
    return t;
  }

  update(threadId: string, patch: Partial<Thread>): Thread {
    const t = this.setThread({ ...this.threads.get(threadId)!, ...patch, updatedAt: iso() });
    this.emit({ type: "thread/updated", thread: t }, t.id);
    return t;
  }

  /** A finished chat with its messages (user, assistant, user, ...), last active `agoMs` back (screenshots' demo data). */
  seedChat(fields: Partial<Thread>, messages: readonly string[], agoMs = 0): Thread {
    const t = this.addThread(fields);
    const turn = this.startTurn(t);
    messages.forEach((text, i) => this.item(t, turn, i % 2 === 0 ? { kind: "user_message", text } : { kind: "assistant_message", text, complete: true }));
    this.endTurn(t, turn, "completed");
    const when = new Date(Date.now() - agoMs).toISOString();
    return this.setThread({ ...this.threads.get(t.id)!, createdAt: when, updatedAt: when, ...(fields.status ? { status: fields.status } : {}) });
  }

  /** Roles settings/get reports. */
  roles: Array<{ name: string; description: string; model: string; thinking?: string }> = [{ name: "fast_scout", description: "", model: "openrouter/kimi", thinking: "low" }];

  startTurn(thread: Thread): Turn {
    const list = this.turns.get(thread.id) ?? [];
    const turn: Turn = { id: id("turn"), threadId: thread.id, index: list.length, status: "running", startedAt: iso(), endedAt: null, error: null };
    list.push(turn);
    this.turns.set(thread.id, list);
    this.update(thread.id, { status: "running" });
    this.emit({ type: "turn/started", turn }, thread.id);
    return turn;
  }

  endTurn(thread: Thread, turn: Turn, status: Turn["status"], error: string | null = null): void {
    const ended = { ...turn, status, endedAt: iso(), error };
    const list = this.turns.get(thread.id)!;
    list[list.findIndex((t) => t.id === turn.id)] = ended;
    this.emit({ type: "turn/ended", turn: ended }, thread.id);
    this.update(thread.id, { status: "idle" });
    this.emit({ type: "run/settled", turn: ended, needsInput: false }, thread.id);
  }

  item<T extends Item>(thread: Thread, turn: Turn, fields: Omit<T, "id" | "threadId" | "turnId" | "createdAt"> | Record<string, unknown>): T {
    const item = { id: id("item"), threadId: thread.id, turnId: turn.id, createdAt: iso(), ...fields } as T;
    this.push(thread, item);
    this.emit({ type: "item/started", item }, thread.id);
    return item;
  }

  private push(thread: Thread, item: Item): void {
    const list = this.items.get(thread.id) ?? [];
    const at = list.findIndex((i) => i.id === item.id);
    if (at >= 0) list[at] = item;
    else list.push(item);
    this.items.set(thread.id, list);
  }

  delta(thread: Thread, item: Item, text: string): void {
    this.emit({ type: "item/delta", threadId: thread.id, itemId: item.id, delta: { type: "text", text } }, thread.id);
  }

  complete(thread: Thread, item: Item): void {
    this.push(thread, item);
    this.emit({ type: "item/completed", item }, thread.id);
  }

  /** Ask for an approval; resolves with the client's decision. */
  approval(thread: Thread, turn: Turn, fields: Partial<ApprovalRequestItem>): Promise<ApprovalDecision> {
    const request: ApprovalRequestItem = {
      id: id("item"), threadId: thread.id, turnId: turn.id, createdAt: iso(), kind: "approval_request", requestId: id("req"),
      toolCallId: "tc", toolName: "bash", tier: "exec", title: "Run bun test", content: [], decision: null,
      expiresAt: new Date(Date.now() + 600_000).toISOString(), ...fields,
    };
    this.push(thread, request);
    this.update(thread.id, { status: "waiting_approval" });
    this.emit({ type: "approval/requested", request }, thread.id);
    return new Promise((resolve) => this.approvals.set(request.requestId, (d) => {
      this.push(thread, { ...request, decision: d });
      this.emit({ type: "approval/resolved", threadId: thread.id, requestId: request.requestId, decision: d }, thread.id);
      this.update(thread.id, { status: "running" });
      resolve(d);
    }));
  }

  question(thread: Thread, turn: Turn, fields: Partial<QuestionRequestItem>): Promise<{ answer?: string; answers?: string[] }> {
    const request: QuestionRequestItem = {
      id: id("item"), threadId: thread.id, turnId: turn.id, createdAt: iso(), kind: "question_request", requestId: id("req"),
      question: "Which branch?", options: ["main", "dev"], answer: null, expiresAt: new Date(Date.now() + 600_000).toISOString(), ...fields,
    };
    this.push(thread, request);
    this.emit({ type: "question/requested", request }, thread.id);
    return new Promise((resolve) => this.questions.set(request.requestId, (a) => {
      const answer = request.multiple ? [...(a.answers ?? []), ...(a.answer ? [a.answer] : [])].join("; ") : a.answer ?? "";
      this.emit({ type: "question/answered", threadId: thread.id, requestId: request.requestId, answer, ...(request.multiple ? { answers: a.answers ?? [] } : {}) }, thread.id);
      resolve(a);
    }));
  }

  /** Create a thread directly (as another client would). */
  addThread(fields: Partial<Thread> = {}): Thread {
    const t = this.setThread(this.newThread(fields));
    this.emit({ type: "thread/created", thread: t }, t.id);
    return t;
  }

  private newThread(fields: Partial<Thread>): Thread {
    return {
      id: id("thr"), title: "", projectRoot: null, projectLabel: null, connectionId: "conn-local", model: "claude/opus", thinking: "auto",
      mode: "normal", autonomy: "medium", status: "idle", createdAt: iso(), updatedAt: iso(), usage: null, ...fields,
    };
  }

  private async onMessage(ws: ServerWebSocket<unknown>, raw: string): Promise<void> {
    const msg = JSON.parse(raw) as { id: number; method: string; params: any };
    this.calls.push({ method: msg.method, params: msg.params });
    const reply = (result: unknown): void => { ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })); };
    const error = (message: string, code: string): void => { ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message, data: { code } } })); };
    const p = msg.params ?? {};
    switch (msg.method) {
      case "hello": {
        const ok = p.token === this.token || (!!this.signIn && typeof p.token === "string" && (await this.signIn.verify(p.token)));
        this.hellos.push({ socket: (ws.data as { id: number }).id, token: p.token, ok, client: p.client });
        if (!ok) return error("unauthorized", "unauthorized");
        return reply({ serverVersion: "0.0.0-fake", protocolVersion: 1, plugins: [], seq: this.seq });
      }
      case "subscribe":
        (ws as { data: unknown }).data = { ...(ws.data as object), subscribed: true };
        for (const env of this.log) if (env.seq > p.after && (!p.omitItemReplay_v1 || !env.event.type.startsWith("item/"))) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: env }));
        return reply({ seq: this.seq });
      case "models/list":
        return reply({ models: MODELS, default: "claude/opus" });
      case "settings/get":
        return reply({ settings: { defaultModel: "claude/opus", modelRoles_v1: this.roles, defaultMode: "normal", defaultAutonomy: "medium", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true }, plugins: [], skills: [], rules: [], tools: [], mcpServers: [] });
      case "connections/list":
        return reply({ connections: CONNECTIONS });
      case "thread/list":
        return reply({ threads: [...this.threads.values()] });
      case "client/list":
        return reply({ clients: [...this.sockets].map((s, i) => ({ sessionId: String(i), app: "web", os: null, hostname: null, version: null, loopback: true, connected: true, connectedAt: iso(), lastActiveAt: null, lastThreadId: null, ...(s === ws ? { self: true } : {}) })) });
      case "thread/create": {
        const t = this.setThread(this.newThread({ connectionId: p.connectionId ?? "conn-local", projectRoot: p.projectRoot ?? null, projectLabel: p.projectRoot ? p.projectRoot.split(/[\\/]/).pop() : null, model: p.model ?? "claude/opus", thinking: p.thinking ?? "auto", ...(p.terminal_v1 ? { terminal_v1: true } : {}), title: p.title ?? "", ...(p.surface_v1 ? { surface_v1: p.surface_v1 } : {}) }));
        this.emit({ type: "thread/created", thread: t }, t.id);
        return reply({ thread: t });
      }
      case "thread/get": {
        const t = this.threads.get(p.threadId);
        if (!t) return error("no such thread", "not_found");
        const items = this.items.get(t.id) ?? [];
        return reply({ thread: t, turns: this.turns.get(t.id) ?? [], items, pendingApprovals: items.filter((i) => i.kind === "approval_request" && !i.decision), pendingQuestions: items.filter((i) => i.kind === "question_request" && i.answer === null), seq: this.seq });
      }
      case "thread/update": {
        const { threadId, ...patch } = p;
        return reply({ thread: this.update(threadId, patch) });
      }
      case "thread/workspace":
        return reply({ branch: "dev", staged: 0, unstaged: 0, untracked: 0, pr: null });
      case "thread/prompt":
      case "thread/queue/add": {
        const t = this.threads.get(p.threadId)!;
        const turn = this.startTurn(t);
        this.item(t, turn, { kind: "user_message", text: p.text, ...(p.attachmentIds ? { attachments: p.attachmentIds.map((a: string) => ({ id: a, name: a, mimeType: "image/png", size: 1 })) } : {}) });
        reply(msg.method === "thread/prompt" ? { turnId: turn.id } : { queued: null, turnId: turn.id });
        await this.script(this, this.threads.get(t.id)!, turn, p.text);
        return;
      }
      case "thread/steer": {
        const t = this.threads.get(p.threadId)!;
        const turn = (this.turns.get(t.id) ?? []).findLast((x) => x.status === "running")!;
        const item = this.item(t, turn, { kind: "user_message", text: p.text, steered: true });
        for (const wake of this.promptWaiters.splice(0)) wake();
        return reply({ itemId: item.id });
      }
      case "thread/abort": {
        const t = this.threads.get(p.threadId)!;
        const turn = (this.turns.get(t.id) ?? []).findLast((x) => x.status === "running");
        if (turn) this.endTurn(t, turn, "aborted");
        return reply({ ok: true });
      }
      case "approval/resolve":
        this.approvals.get(p.requestId)?.(p.decision);
        return reply({ ok: true });
      case "question/resolve":
        this.questions.get(p.requestId)?.({ answer: p.answer, answers: p.answers });
        return reply({ ok: true });
      case "thread/delete":
        this.threads.delete(p.threadId);
        this.emit({ type: "thread/deleted", threadId: p.threadId }, p.threadId);
        return reply({ ok: true });
      case "thread/btw":
        return reply({ answer: `btw answer to: ${p.text}` });
      case "attachment/put": {
        const att = { id: id("att"), name: p.name, mimeType: p.mimeType, size: Math.floor((p.dataBase64.length * 3) / 4) };
        this.attachments.set(att.id, { ...att, dataBase64: p.dataBase64 });
        return reply(att);
      }
      case "attachment/get": {
        const att = this.attachments.get(p.id);
        return att ? reply(att) : error("no such attachment", "not_found");
      }
      case "bayid/token/set":
        return reply({ ok: true });
      default:
        return error(`unknown rpc ${msg.method}`, "invalid_params");
    }
  }
}

/** Wait until `check` holds (polling), or fail after `ms`. */
export async function until(check: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}
