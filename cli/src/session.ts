// One terminal session against one core: the open chat, its transcript entries and every action the UI offers.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { batch, computed, signal, type Signal } from "@oh-my-pi/pi-tui";
import type {
  ApprovalDecision,
  ApprovalRequestItem,
  AttachmentInfo,
  CommandJobSummary_v1,
  Connection,
  HarnessSettings,
  Item,
  ModelInfo,
  ModelRequestItem,
  QuestionRequestItem,
  ServerInfo,
  ThinkingLevel,
  Thread,
  ThreadId,
  ThreadMode,
} from "./protocol.ts";
import { type ConnState, RpcClient, RpcError } from "./rpc.ts";
import { Store, type ThreadView } from "./store.ts";
import { clientInfo } from "./core.ts";
import type { BayIdSignIn } from "./auth.ts";

export type ToolMode = "detailed" | "concise" | "hidden";

export type Entry =
  | { key: string; kind: "item"; item: Signal<Item>; final: Signal<boolean> }
  | { key: string; kind: "local"; level: "info" | "warning" | "error" | "muted"; text: string; markdown?: boolean; final: Signal<boolean> }
  | { key: string; kind: "agent"; thread: Signal<Thread>; final: Signal<boolean> }
  | { key: string; kind: "rule"; text: string; final: Signal<boolean> }
  /** A turn that failed: its error, with the retry key under it. */
  | { key: string; kind: "failure"; message: string; turnId: string; final: Signal<boolean> };

/** An image the next prompt carries: uploaded (`id`), its bytes kept for the composer's chip. */
export interface PendingAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  data?: Uint8Array;
}

/** Attachment types the core takes with `attachment/put` (10 MiB at most). */
export const IMAGE_TYPES: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** The workspace facts the status line shows (`thread/workspace`, or git for a chat not created yet). */
export interface WorkspaceInfo {
  branch: string | null;
  staged: number;
  unstaged: number;
  untracked: number;
}

export interface SessionOptions {
  url: string;
  token: string | null;
  /** Shown in the banner and status line ("local", or the remote host). */
  coreLabel: string;
  remote: boolean;
  cwd: string;
  /** Where prompt history lives; null keeps it in memory. */
  stateDir: string | null;
  maxAttempts?: number;
  /** The core's Bay ID sign-in; hello carries its id_token when there is no core token. */
  auth?: BayIdSignIn | null;
  /** Finds the core's sign-in for `/login` when the session started without one (tests inject it). */
  findSignIn?: () => Promise<BayIdSignIn | null>;
  /**
   * `auth` is the release build's own account sign-in (local mode), not the core's: hello never carries it, and
   * /login and /logout only tell `onAccountChange` (which hands its token to a core this CLI started).
   */
  accountOnly?: boolean;
  onAccountChange?: () => void;
  /** The socket connected again (the core may have restarted and forgotten what it was handed). */
  onReconnect?: () => void;
}

/** UI hooks a command may need; print mode leaves them unset. */
export interface SessionUi {
  openResume?: () => void;
  openModelPicker?: (temporary: boolean) => void;
  openHotkeys?: () => void;
  confirm?: (text: string) => Promise<boolean>;
  askSecret?: (label: string) => Promise<string | null>;
  exit?: () => void;
  connect?: (url: string) => Promise<void>;
}

const SUBSCRIPTION_PROVIDERS = new Set(["claude", "codex", "cursor", "grok", "antigravity"]);
export const ACCESS_LABELS: Record<string, string> = {
  off: "Ask before edits",
  low: "Ask before commands",
  medium: "Ask before risky commands",
  high: "Full access",
};

export const modelLabel = (id: string, info?: ModelInfo): string => info?.displayName ?? (!id ? "no model" : id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id);

/** "subscription" or "API" when the model info says; null when it does not. */
export function routeOf(info: ModelInfo | undefined): string | null {
  if (!info) return null;
  if (SUBSCRIPTION_PROVIDERS.has(info.provider)) return "subscription";
  if (info.catalog_v1?.inputPerMTok !== undefined) return "API";
  return null;
}

/** First labels of two hostnames match, case-insensitively (as the core compares them). */
export const sameHost = (a: unknown, b: unknown): boolean =>
  typeof a === "string" && typeof b === "string" && !!a && !!b && a.split(".")[0]!.toLowerCase() === b.split(".")[0]!.toLowerCase();

/** This computer's own network addresses (a connection saved by IP, such as a tailnet address, is this computer too). */
const ownAddresses = (): Set<string> =>
  new Set(Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => !a.internal).map((a) => a.address.toLowerCase())));

/** Does this saved connection lead back to the computer the terminal runs on? By its host name, its label or one of this computer's addresses. */
export function reachesThisComputer(conn: { name: string; settings: Record<string, unknown> }, me: string = hostname(), addresses: Set<string> = ownAddresses()): boolean {
  const host = conn.settings.host;
  return sameHost(host, me) || sameHost(conn.name, me) || (typeof host === "string" && addresses.has(host.trim().toLowerCase()));
}

let localKey = 0;

export class Session {
  readonly rpc: RpcClient;
  readonly store = new Store();
  readonly conn = signal<ConnState>("connecting");
  readonly info = signal<ServerInfo | null>(null);
  readonly models = signal<ModelInfo[]>([]);
  readonly defaultModel = signal<string | null>(null);
  readonly settings = signal<HarnessSettings | null>(null);
  readonly connections = signal<Connection[]>([]);
  readonly threadList = signal<Thread[]>([]);
  readonly thread = signal<Thread | null>(null);
  readonly view = signal<ThreadView | null>(null);
  readonly entries = signal<Entry[]>([]);
  readonly branch = signal<string | null>(null);
  readonly workspace = signal<WorkspaceInfo | null>(null);
  /** Background command jobs this client has heard of (`command_job/updated`), by id. */
  readonly jobs = signal<ReadonlyMap<string, CommandJobSummary_v1>>(new Map());
  /** Model, effort and mode for the chat that the next prompt creates. */
  readonly draftModel = signal<string | null>(null);
  readonly draftThinking = signal<ThinkingLevel>("auto");
  readonly draftMode = signal<ThreadMode>("normal");
  /** `chat`: the next prompt starts a Chat chat (no project, the core's own computer). */
  readonly draftSurface = signal<"work" | "chat">("work");
  readonly showThinking = signal(false);
  readonly toolMode = signal<ToolMode>("detailed");
  readonly toolsExpanded = signal(false);
  readonly projectNote = signal<string | null>(null);
  /** Who is signed in with the core's sign-in (name, else subject); null when signed out or not used. */
  readonly account = signal<string | null>(null);
  readonly history: string[] = [];
  auth: BayIdSignIn | null;
  private authTimer: ReturnType<typeof setTimeout> | undefined;
  ui: SessionUi = {};
  private itemEntries = new Map<string, Extract<Entry, { kind: "item" }>>();
  private agentEntries = new Map<string, Extract<Entry, { kind: "agent" }>>();
  private turnErrors = new Set<string>();
  private workspaceRefresh = 0;

  readonly busy = computed(() => {
    const t = this.thread();
    const v = this.view();
    if (!t) return false;
    return t.status === "running" || t.status === "waiting_approval" || !!v?.turns.some((turn) => turn.status === "running");
  });
  readonly pendingApproval = computed<ApprovalRequestItem | null>(() => this.view()?.pendingApprovals[0] ?? null);
  readonly pendingQuestion = computed<QuestionRequestItem | null>(() => this.view()?.pendingQuestions[0] ?? null);
  readonly currentModel = computed(() => this.thread()?.model || this.draftModel() || this.defaultModel() || null);
  readonly currentThinking = computed<ThinkingLevel>(() => this.thread()?.thinking ?? this.draftThinking());
  readonly currentMode = computed<ThreadMode>(() => this.thread()?.mode ?? this.draftMode());
  readonly modelInfo = computed(() => this.models().find((m) => m.id === this.currentModel()));
  /** Context use of the open chat: tokens of the latest request, the window, and the share (null while unknown). */
  readonly contextInfo = computed<{ tokens: number; window: number; percent: number | null }>(() => {
    const v = this.view();
    const t = this.thread();
    const info = this.modelInfo();
    if (!t) return { tokens: 0, window: info?.contextWindow ?? info?.catalog_v1?.contextWindow ?? 0, percent: null };
    const request = v?.items.findLast((i): i is ModelRequestItem => i.kind === "model_request" && i.inputTokens !== null);
    const model = this.models().find((m) => m.id === (request?.model ?? t.model));
    const input = request?.inputTokens ?? (t.usage && t.usage.modelId === t.model ? t.usage.inputTokens : null);
    const window = request?.contextWindow ?? t.usage?.contextWindow ?? model?.contextWindow ?? model?.catalog_v1?.contextWindow ?? 0;
    return { tokens: input ?? 0, window, percent: input !== null && input !== undefined && window ? Math.min(100, (input / window) * 100) : null };
  });
  /** Subagents of the open chat still working. */
  runningAgents(): number {
    const t = this.thread();
    if (!t) return 0;
    this.threadList();
    return this.store.childrenOf(t.id).filter((c) => c.status === "running" || c.status === "waiting_approval").length;
  }
  /** Background command jobs of the open chat still running. */
  runningJobs(): number {
    const t = this.thread();
    if (!t) return 0;
    let n = 0;
    for (const job of this.jobs().values()) if (job.threadId === t.id && (job.status === "running" || job.status === "starting" || job.status === "cancelling")) n++;
    return n;
  }
  readonly contextPct = computed<number | null>(() => {
    const v = this.view();
    const t = this.thread();
    if (!t) return null;
    const request = v?.items.findLast((i): i is ModelRequestItem => i.kind === "model_request" && i.inputTokens !== null);
    const info = this.models().find((m) => m.id === (request?.model ?? t.model));
    const input = request?.inputTokens ?? (t.usage && t.usage.modelId === t.model ? t.usage.inputTokens : null);
    const window = request?.contextWindow ?? t.usage?.contextWindow ?? info?.contextWindow ?? info?.catalog_v1?.contextWindow ?? null;
    return input !== null && input !== undefined && window ? Math.min(100, (input / window) * 100) : null;
  });

  constructor(readonly opts: SessionOptions) {
    this.loadHistory();
    this.auth = opts.auth ?? null;
    this.rpc = new RpcClient({
      url: opts.url,
      // A core token never expires, so it wins; otherwise the sign-in's id_token, refreshed when near expiry.
      token: opts.accountOnly ? opts.token : (opts.token ?? (async () => (this.auth ? await this.auth.helloToken() : null))),
      client: clientInfo(),
      getAfter: () => this.store.lastSeq,
      onEvent: (env) => {
        // Live-only job updates never reach the store's log: the status line counts them here.
        if (env.event.type === "command_job/updated") {
          const next = new Map(this.jobs.peek());
          next.set(env.event.job.id, env.event.job);
          this.jobs.set(next);
          return;
        }
        this.store.apply(env);
      },
      onState: (s) => this.conn.set(s),
      onResync: (seq) => this.store.resync(seq),
      onReady: (info) => {
        const reconnect = this.info() !== null;
        this.info.set(info);
        if (reconnect) {
          void this.refreshAfterReconnect();
          opts.onReconnect?.();
        }
      },
      maxAttempts: opts.maxAttempts,
    });
    this.store.subscribe((e) => this.onStore(e));
  }

  /** Connect and read what the screen needs: models, settings, connections and the chat list. */
  async start(): Promise<ServerInfo> {
    const info = await this.rpc.whenReady();
    this.info.set(info);
    const [models, settings, connections, threads] = await Promise.all([
      this.rpc.call("models/list", {}).catch(() => ({ models: [] as ModelInfo[], default: null })),
      this.rpc.call("settings/get", {}).catch(() => null),
      this.rpc.call("connections/list", {}).catch(() => ({ connections: [] as Connection[] })),
      this.rpc.call("thread/list", {}).catch(() => ({ threads: [] as Thread[] })),
    ]);
    batch(() => {
      this.models.set(models.models);
      this.defaultModel.set(models.default ?? settings?.settings.defaultModel ?? null);
      this.settings.set(settings?.settings ?? null);
      this.connections.set(connections.connections);
      this.store.setThreads(threads.threads);
    });
    await this.scheduleRenewal();
    return info;
  }

  // ---------- Sign-in ----------

  /** Refresh the sign-in shortly before it expires and say hello again on the open socket, as the desktop does. */
  private async scheduleRenewal(): Promise<void> {
    clearTimeout(this.authTimer);
    const auth = this.auth;
    if (!auth || (this.opts.token && !this.opts.accountOnly)) return;
    this.account.set((await auth.status())?.name ?? null);
    const due = await auth.refreshDueAt();
    if (due === null) return;
    // A refresh that failed in an outage leaves `due` in the past: try again every few seconds until it expires.
    const wait = due > Date.now() ? due - Date.now() : 5_000;
    this.authTimer = setTimeout(() => void this.renew(), Math.min(wait, 2 ** 31 - 1));
    (this.authTimer as { unref?: () => void }).unref?.();
  }

  private async renew(): Promise<void> {
    const auth = this.auth;
    if (!auth) return;
    const token = await auth.helloToken();
    if (!token) {
      this.account.set(null);
      this.local("Your sign-in ended. /login signs in again.", "warning");
      this.opts.onAccountChange?.();
      return;
    }
    if (this.opts.accountOnly) this.opts.onAccountChange?.();
    else await this.rpc.rehello();
    await this.scheduleRenewal();
  }

  /** Browser sign-in with the core's sign-in, then hello again (or reconnect after a refusal). */
  async login(): Promise<void> {
    this.auth ??= (await this.opts.findSignIn?.()) ?? null;
    const auth = this.auth;
    if (!auth) return this.local("This Apollo offers no sign-in.", "muted");
    const session = await auth.signIn((url) => this.local(`Signing in with ${auth.config.name} in your browser. If it did not open, visit:\n${url}`, "muted"));
    this.local(`Signed in as ${session.name ?? session.subject}.`, "info");
    if (this.opts.accountOnly) this.opts.onAccountChange?.();
    else if (this.rpc.state === "unauthorized") this.rpc.reauth();
    else if (!this.opts.token) await this.rpc.rehello();
    await this.scheduleRenewal();
  }

  /** Revokes and forgets the sign-in; a connection that rode on it is refused at the next hello. */
  async logout(): Promise<void> {
    const auth = this.auth;
    const who = auth ? await auth.status() : null;
    if (!auth || !who) return this.local("Not signed in.", "muted");
    clearTimeout(this.authTimer);
    await auth.signOut();
    this.account.set(null);
    this.local(`Signed out of ${auth.config.name} (${who.name}).`, "info");
    if (this.opts.accountOnly) this.opts.onAccountChange?.();
    else if (!this.opts.token) await this.rpc.rehello();
  }

  /** Reads the model list again (models shared with the account appear once the core has its token). */
  async refreshModels(): Promise<void> {
    const models = await this.rpc.call("models/list", {}).catch(() => null);
    if (!models) return;
    batch(() => {
      this.models.set(models.models);
      if (models.default) this.defaultModel.set(models.default);
    });
  }

  private async refreshAfterReconnect(): Promise<void> {
    const t = this.thread();
    const threads = await this.rpc.call("thread/list", {}).catch(() => null);
    if (threads) this.store.setThreads(threads.threads);
    if (t) await this.openThread(t.id, { quiet: true }).catch(() => {});
  }

  close(): void {
    clearTimeout(this.authTimer);
    this.rpc.close();
  }

  // ---------- Store -> signals ----------

  private onStore(e: import("./protocol.ts").ApolloEvent | null): void {
    batch(() => {
      this.threadList.set(Object.values(this.store.threads).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      const t = this.thread();
      if (!t) return;
      const v = this.store.views[t.id];
      if (!v) {
        if (!this.store.threads[t.id]) {
          this.thread.set(null);
          this.view.set(null);
          this.local("This chat was deleted.", "warning");
        }
        return;
      }
      this.thread.set(v.thread);
      this.view.set(v);
      this.syncEntries(v);
      if (e && (e.type === "turn/ended" || e.type === "turn/started")) this.refreshWorkspace();
    });
  }

  private visible(item: Item): boolean {
    switch (item.kind) {
      case "model_request":
        return false;
      case "user_message":
        return true;
      case "notice":
        return !item.context;
      default:
        return true;
    }
  }

  private syncEntries(v: ThreadView): void {
    const ended = new Set(v.turns.filter((t) => t.status !== "running").map((t) => t.id));
    let added = false;
    const next = this.entries().slice();
    for (const item of v.items) {
      if (!this.visible(item)) continue;
      const entry = this.itemEntries.get(item.id);
      if (entry) {
        if (entry.item.peek() !== item) entry.item.set(item);
      } else {
        const created: Extract<Entry, { kind: "item" }> = { key: `item:${item.id}`, kind: "item", item: signal(item), final: signal(false) };
        this.itemEntries.set(item.id, created);
        next.push(created);
        added = true;
      }
    }
    for (const child of this.store.childrenOf(v.thread.id)) {
      const entry = this.agentEntries.get(child.id);
      if (entry) {
        if (entry.thread.peek() !== child) entry.thread.set(child);
      } else {
        const created: Extract<Entry, { kind: "agent" }> = { key: `agent:${child.id}`, kind: "agent", thread: signal(child), final: signal(false) };
        this.agentEntries.set(child.id, created);
        next.push(created);
        added = true;
      }
    }
    // A failed turn's error, right after that turn's last item.
    for (const turn of v.turns) {
      if (turn.status !== "error" || this.turnErrors.has(turn.id)) continue;
      this.turnErrors.add(turn.id);
      // The core usually posts the failure as an error notice already.
      if (v.items.some((i) => i.kind === "notice" && i.turnId === turn.id && i.level === "error")) continue;
      const at = next.findLastIndex((e) => e.kind === "item" && e.item.peek().turnId === turn.id);
      const entry: Entry = { key: `turn:${turn.id}`, kind: "failure", message: turn.error || "The turn failed.", turnId: turn.id, final: signal(true) };
      next.splice(at < 0 ? next.length : at + 1, 0, entry);
      added = true;
    }
    if (added) this.entries.set(next);
    const idle = !v.turns.some((t) => t.status === "running");
    for (const entry of next) {
      if (entry.final.peek()) continue;
      if (entry.kind === "item" && ended.has(entry.item.peek().turnId)) entry.final.set(true);
      else if (entry.kind === "agent" && idle && entry.thread.peek().status === "idle") entry.final.set(true);
    }
  }

  /** A client-side line in the transcript (help, command output, errors). */
  local(text: string, level: "info" | "warning" | "error" | "muted" = "info", markdown = false): void {
    this.entries.set([...this.entries(), { key: `local:${++localKey}`, kind: "local", level, text, markdown, final: signal(true) }]);
  }

  rule(text: string): void {
    this.entries.set([...this.entries(), { key: `rule:${++localKey}`, kind: "rule", text, final: signal(true) }]);
  }

  private resetTranscript(): void {
    this.itemEntries.clear();
    this.agentEntries.clear();
    this.turnErrors.clear();
  }

  // ---------- Chats ----------

  /** This chat (or the chat it came from) was started in a terminal and is not in the Apollo app's list yet. */
  terminalOnly(): boolean {
    for (let t: Thread | null | undefined = this.thread(), hops = 0; t && hops < 64; t = t.parentThreadId ? this.store.threads[t.parentThreadId] : null, hops++) if (t.terminal_v1) return true;
    return false;
  }

  /** Put this chat, with its forks and agents, in the Apollo app's chat list (one-way). Apollo tells the other clients. */
  async sendToApp(): Promise<void> {
    const t = this.thread();
    if (t) await this.rpc.call("thread/update", { threadId: t.id, terminal_v1: false });
  }

  /** The connection and project root a new chat here uses, or null for a chat without a project. */
  workspaceFor(): { connectionId: string; projectRoot: string } | null {
    const conns = this.connections();
    if (!this.opts.remote) {
      const local = conns.find((c) => c.kind === "local");
      return local ? { connectionId: local.id, projectRoot: this.opts.cwd } : null;
    }
    const match = conns.find((c) => c.kind === "ssh" && reachesThisComputer(c as { name: string; settings: Record<string, unknown> }));
    return match ? { connectionId: match.id, projectRoot: this.opts.cwd } : null;
  }

  newChat(note = "New chat"): void {
    batch(() => {
      const t = this.thread();
      if (t) {
        this.draftModel.set(t.model);
        this.draftThinking.set(t.thinking ?? "auto");
        this.draftMode.set(t.mode);
      }
      this.thread.set(null);
      this.view.set(null);
      this.resetTranscript();
      this.entries.set([]);
      this.rule(note);
      this.refreshWorkspace();
    });
  }

  async ensureThread(firstText?: string): Promise<Thread> {
    const t = this.thread();
    if (t) return t;
    const ws = this.draftSurface() === "chat" ? null : this.workspaceFor();
    const model = this.draftModel() ?? undefined;
    const thinking = this.draftThinking();
    const title = firstText ? firstText.replace(/\s+/g, " ").slice(0, 60) : undefined;
    let created: Thread;
    if (ws) {
      created = (await this.rpc.call("thread/create", { connectionId: ws.connectionId, projectRoot: ws.projectRoot, terminal_v1: true, ...(model ? { model } : {}), thinking, ...(title ? { title, autoTitle: true } : {}) })).thread;
    } else {
      if (this.draftSurface() !== "chat") {
        this.projectNote.set(`Apollo has no connection to this computer (${hostname()}): chat has no project`);
        this.local(`Apollo on ${this.opts.coreLabel} has no saved connection to this computer (${hostname()}), so this chat has no project folder. Add this computer in the Apollo app (Connect a computer), then /new.`, "warning");
      }
      created = (await this.rpc.call("thread/create", { surface_v1: "chat", terminal_v1: true, ...(model ? { model } : {}), thinking, ...(title ? { title, autoTitle: true } : {}) })).thread;
    }
    if (this.draftMode() !== "normal") created = (await this.rpc.call("thread/update", { threadId: created.id, mode: this.draftMode() })).thread;
    const view = this.store.openEmpty(created);
    batch(() => {
      this.thread.set(view.thread);
      this.view.set(view);
    });
    this.refreshWorkspace();
    return view.thread;
  }

  async openThread(id: ThreadId, opts: { quiet?: boolean; note?: string } = {}): Promise<Thread> {
    this.store.beginLoad(id);
    const snap = await this.rpc.call("thread/get", { threadId: id, turnLimit_v1: 20 });
    batch(() => {
      if (!opts.quiet || this.thread()?.id !== id) {
        this.resetTranscript();
        this.entries.set([]);
        if (!opts.quiet) this.rule(opts.note ?? `Resumed: ${snap.thread.title || "Untitled"}`);
        if (snap.history_v1 && !snap.history_v1.complete) this.local(`${snap.history_v1.olderTurns} earlier turns not shown`, "muted");
      }
      this.thread.set(snap.thread);
      const view = this.store.applySnapshot(snap);
      this.view.set(view);
      this.syncEntries(view);
    });
    this.refreshWorkspace();
    return snap.thread;
  }

  /** Newest chat whose project is this folder (for --continue). */
  latestForCwd(): Thread | undefined {
    const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
    const cwd = norm(this.opts.cwd);
    return this.threadList().find((t) => !t.parentThreadId && t.projectRoot && norm(t.projectRoot) === cwd);
  }

  /** Thread whose id starts with `prefix` (unique), for --resume. */
  findThread(prefix: string): Thread | undefined {
    const matches = this.threadList().filter((t) => t.id.startsWith(prefix));
    return matches.length === 1 ? matches[0] : matches.find((t) => t.id === prefix);
  }

  refreshWorkspace(): void {
    const n = ++this.workspaceRefresh;
    const t = this.thread();
    const none = () => batch(() => { this.branch.set(null); this.workspace.set(null); });
    if (t) {
      if (!t.projectRoot) return none();
      void this.rpc.call("thread/workspace", { threadId: t.id }).then(
        (ws) => {
          if (n !== this.workspaceRefresh) return;
          batch(() => {
            this.branch.set(ws.branch);
            this.workspace.set({ branch: ws.branch, staged: ws.staged, unstaged: ws.unstaged, untracked: ws.untracked });
          });
        },
        () => {},
      );
      return;
    }
    if (this.opts.remote && !this.workspaceFor()) return none();
    try {
      // symbolic-ref also names a branch with no commits yet.
      const out = Bun.spawnSync(["git", "-C", this.opts.cwd, "symbolic-ref", "--short", "-q", "HEAD"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
      const branch = out.exitCode === 0 ? out.stdout.toString().trim() || null : null;
      batch(() => {
        this.branch.set(branch);
        this.workspace.set(branch ? { branch, staged: 0, unstaged: 0, untracked: 0 } : null);
      });
    } catch {
      none();
    }
  }

  projectLabel(): string {
    const t = this.thread();
    if (t) return t.projectRoot ? basename(t.projectRoot) || t.projectRoot : "no project";
    if (this.opts.remote && !this.workspaceFor()) return "no project";
    return basename(this.opts.cwd) || this.opts.cwd;
  }

  // ---------- Prompts ----------

  /** Attachments (pasted or attached images) the next prompt carries. */
  readonly attachments = signal<PendingAttachment[]>([]);

  /**
   * Upload an image for the next prompt (`attachment/put`, as the web client does). Refuses what the core would:
   * anything but PNG, JPEG, GIF or WebP, and more than 10 MiB.
   */
  async attachImage(data: Uint8Array, mimeType: string, name?: string, size?: { width: number; height: number }): Promise<PendingAttachment> {
    if (!Object.values(IMAGE_TYPES).includes(mimeType)) throw new Error(`${name ?? "that file"} is ${mimeType}: only PNG, JPEG, GIF and WebP images can be attached`);
    if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error(`${name ?? "the image"} is ${(data.byteLength / 1048576).toFixed(1)} MiB: Apollo takes at most 10 MiB`);
    const n = this.attachments().length + 1;
    const ext = mimeType === "image/jpeg" ? "jpg" : (mimeType.split("/")[1] ?? "png");
    const info = await this.rpc.call("attachment/put", { name: name ?? `pasted-${n}.${ext}`, mimeType, dataBase64: Buffer.from(data).toString("base64") });
    const pending: PendingAttachment = { id: info.id, name: info.name, mimeType: info.mimeType, size: info.size, data, ...(size ?? {}) };
    this.attachmentCache.set(info.id, signal<{ dataBase64: string; mimeType: string } | null | undefined>({ dataBase64: Buffer.from(data).toString("base64"), mimeType: info.mimeType }));
    this.attachments.set([...this.attachments(), pending]);
    return pending;
  }

  removeAttachment(id: string): void {
    this.attachments.set(this.attachments().filter((a) => a.id !== id));
  }

  private attachmentCache = new Map<string, Signal<{ dataBase64: string; mimeType: string } | null | undefined>>();

  /**
   * The bytes of a stored attachment (a pasted image, a tool's picture), fetched once from the core with
   * `attachment/get`: undefined while loading, null when the core cannot give them.
   */
  attachmentData(id: string): Signal<{ dataBase64: string; mimeType: string } | null | undefined> {
    let cached = this.attachmentCache.get(id);
    if (cached) return cached;
    const own = this.attachments.peek().find((a) => a.id === id);
    cached = signal<{ dataBase64: string; mimeType: string } | null | undefined>(own?.data ? { dataBase64: Buffer.from(own.data).toString("base64"), mimeType: own.mimeType } : undefined);
    this.attachmentCache.set(id, cached);
    const slot = cached;
    if (slot.peek() === undefined) {
      void this.rpc.call("attachment/get", { id }).then(
        (r) => slot.set({ dataBase64: r.dataBase64, mimeType: r.mimeType }),
        () => slot.set(null),
      );
    }
    return slot;
  }

  private takeAttachments(): string[] | undefined {
    const ids = this.attachments().map((a) => a.id);
    if (ids.length) this.attachments.set([]);
    return ids.length ? ids : undefined;
  }

  /** Send a prompt: starts a turn, or steers the running one. */
  async send(text: string): Promise<void> {
    const body = text.trim();
    if (!body && !this.attachments().length) return;
    if (body) this.remember(body);
    const t = await this.ensureThread(body);
    const attachmentIds = this.takeAttachments();
    const params = { threadId: t.id, text: body, ...(attachmentIds ? { attachmentIds } : {}) };
    if (this.busy()) await this.rpc.call("thread/steer", params);
    else await this.rpc.call("thread/prompt", params);
  }

  /** Queue a follow-up for after the running reply (starts at once when idle). */
  async followUp(text: string): Promise<void> {
    const body = text.trim();
    if (!body) return;
    this.remember(body);
    const t = await this.ensureThread(body);
    const attachmentIds = this.takeAttachments();
    const r = await this.rpc.call("thread/queue/add", { threadId: t.id, text: body, ...(attachmentIds ? { attachmentIds } : {}) });
    if (r.queued) this.local(`Queued: ${body.length > 60 ? `${body.slice(0, 60)}…` : body}`, "muted");
  }

  /** The latest plan proposal still waiting for a decision. */
  readonly pendingPlan = computed(() => {
    const v = this.view();
    if (!v || this.busy()) return null;
    const plan = v.items.findLast((i) => i.kind === "plan_proposal");
    return plan && plan.kind === "plan_proposal" && plan.decision === null ? plan : null;
  });

  async resolvePlan(decision: "approved" | "refine" | "keep_planning", note?: string): Promise<void> {
    const p = this.pendingPlan();
    const t = this.thread();
    if (!p || !t) return;
    await this.rpc.call("plan/resolve", { threadId: t.id, itemId: p.id, decision, ...(note ? { note } : {}) });
  }

  /** Take the newest queued message back; returns its text for the editor. */
  async dequeue(): Promise<string | null> {
    const t = this.thread();
    const last = t?.queue?.at(-1);
    if (!t || !last) return null;
    await this.rpc.call("thread/queue/remove", { threadId: t.id, queuedId: last.id });
    return last.text;
  }

  async abort(): Promise<boolean> {
    const t = this.thread();
    if (!t || !this.busy()) return false;
    await this.rpc.call("thread/abort", { threadId: t.id, pressedAt: new Date().toISOString() });
    return true;
  }

  async resolveApproval(decision: ApprovalDecision): Promise<void> {
    const a = this.pendingApproval();
    if (!a) return;
    await this.rpc.call("approval/resolve", { threadId: a.threadId, requestId: a.requestId, decision });
  }

  async answerQuestion(answer: string | null, answers?: string[]): Promise<void> {
    const q = this.pendingQuestion();
    if (!q) return;
    const own = answer?.trim() ?? "";
    if (q.multiple) await this.rpc.call("question/resolve", { threadId: q.threadId, requestId: q.requestId, answers: answers ?? [], ...(own ? { answer: own } : {}) });
    else await this.rpc.call("question/resolve", { threadId: q.threadId, requestId: q.requestId, answer: own });
  }

  /** Re-send the last prompt when the latest turn failed or was stopped. Apollo has no retry call. */
  async retry(): Promise<void> {
    const v = this.view();
    const t = this.thread();
    const last = v?.turns.reduce<import("./protocol.ts").Turn | null>((a, b) => (!a || b.index > a.index ? b : a), null);
    if (!t || !v || !last) return this.local("Nothing to retry.", "muted");
    if (last.status !== "error" && last.status !== "aborted") return this.local("The last turn did not fail; nothing to retry.", "muted");
    const prompt = v.items.findLast((i) => i.kind === "user_message" && !i.steered);
    if (!prompt || prompt.kind !== "user_message") return this.local("No prompt to retry.", "muted");
    this.local("Retrying the last prompt.", "muted");
    await this.rpc.call("thread/prompt", { threadId: t.id, text: prompt.text });
  }

  // ---------- Model, effort, mode ----------

  private async updateThread(patch: { model?: string; thinking?: ThinkingLevel; mode?: ThreadMode; title?: string; pinned?: boolean }): Promise<void> {
    const t = this.thread();
    if (!t) {
      if (patch.model) this.draftModel.set(patch.model);
      if (patch.thinking) this.draftThinking.set(patch.thinking);
      if (patch.mode) this.draftMode.set(patch.mode);
      return;
    }
    const r = await this.rpc.call("thread/update", { threadId: t.id, ...patch });
    this.thread.set(r.thread);
  }

  effortLevels(): ThinkingLevel[] {
    const info = this.modelInfo();
    return ["auto", ...(info?.thinkingLevels ?? [])];
  }

  async cycleEffort(dir = 1): Promise<void> {
    const levels = this.effortLevels();
    if (levels.length < 2) {
      const model = this.currentModel();
      return this.local(model ? `${modelLabel(model, this.modelInfo())} has no effort setting.` : "No model is set, so there is no effort to change.", "muted");
    }
    const at = levels.indexOf(this.currentThinking());
    await this.updateThread({ thinking: levels[(at + dir + levels.length) % levels.length]! });
  }

  async setEffort(level: string): Promise<void> {
    const levels = this.effortLevels();
    if (!levels.includes(level as ThinkingLevel)) return this.local(`Effort ${level} is not offered here. Choose from: ${levels.join(", ")}.`, "warning");
    await this.updateThread({ thinking: level as ThinkingLevel });
  }

  async setModel(id: string, opts: { asDefault?: boolean } = {}): Promise<void> {
    await this.updateThread({ model: id });
    if (opts.asDefault) {
      const r = await this.rpc.call("settings/update", { patch: { defaultModel: id } });
      this.settings.set(r.settings);
      this.defaultModel.set(id);
    }
    const info = this.models().find((m) => m.id === id);
    const levels = info?.thinkingLevels ?? [];
    if (this.currentThinking() !== "auto" && !levels.includes(this.currentThinking() as never)) await this.updateThread({ thinking: "auto" });
  }

  /** Models of the owner's roles, default model first, each once. */
  roleModels(): Array<{ model: string; role: string; thinking?: ThinkingLevel }> {
    const out: Array<{ model: string; role: string; thinking?: ThinkingLevel }> = [];
    const seen = new Set<string>();
    const def = this.defaultModel();
    if (def) { out.push({ model: def, role: "default" }); seen.add(def); }
    for (const r of this.settings()?.modelRoles_v1 ?? []) {
      if (!r.model || seen.has(r.model)) continue;
      seen.add(r.model);
      out.push({ model: r.model, role: r.name, thinking: r.thinking });
    }
    return out;
  }

  async cycleRoleModel(dir: number): Promise<void> {
    const list = this.roleModels();
    if (list.length === 0) return this.local("No role models are set yet.", "muted");
    const at = list.findIndex((r) => r.model === this.currentModel());
    const next = list[(at + dir + list.length) % list.length]!;
    await this.updateThread({ model: next.model, ...(next.thinking ? { thinking: next.thinking } : {}) });
    this.local(`Model: ${modelLabel(next.model, this.models().find((m) => m.id === next.model))} (${next.role})`, "muted");
  }

  /** Best fuzzy match for `query` among the models. */
  matchModel(query: string): ModelInfo | undefined {
    const q = query.toLowerCase();
    const models = this.models();
    return (
      models.find((m) => m.id.toLowerCase() === q) ??
      models.find((m) => (m.displayName ?? "").toLowerCase() === q) ??
      models.find((m) => m.id.toLowerCase().endsWith(`/${q}`)) ??
      models.find((m) => m.id.toLowerCase().includes(q) || (m.displayName ?? "").toLowerCase().includes(q)) ??
      models.find((m) => fuzzy(q, `${m.id} ${m.displayName ?? ""}`.toLowerCase()))
    );
  }

  async togglePlan(): Promise<void> {
    const next: ThreadMode = this.currentMode() === "plan" ? "normal" : "plan";
    await this.updateThread({ mode: next });
    this.local(next === "plan" ? "Plan mode on." : "Plan mode off.", "muted");
  }

  async rename(title: string): Promise<void> {
    if (!this.thread()) return this.local("No chat yet: send a message first.", "muted");
    await this.updateThread({ title });
  }

  async setPinned(id: ThreadId, pinned: boolean): Promise<void> {
    await this.rpc.call("thread/update", { threadId: id, pinned });
  }

  async deleteThread(id: ThreadId): Promise<void> {
    await this.rpc.call("thread/delete", { threadId: id });
    if (this.thread()?.id === id) this.newChat("Chat deleted · new chat");
  }

  // ---------- History ----------

  private historyPath(): string | null {
    return this.opts.stateDir ? join(this.opts.stateDir, "history.jsonl") : null;
  }

  private loadHistory(): void {
    const path = this.historyPath();
    if (!path || !existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split("\n").slice(-500)) {
      try {
        const v = JSON.parse(line) as { text?: unknown };
        if (typeof v.text === "string") this.history.push(v.text);
      } catch { /* skip */ }
    }
  }

  remember(text: string): void {
    if (this.history.at(-1) === text) return;
    this.history.push(text);
    const path = this.historyPath();
    if (!path) return;
    try {
      mkdirSync(this.opts.stateDir!, { recursive: true });
      appendFileSync(path, `${JSON.stringify({ text, at: new Date().toISOString() })}\n`);
    } catch { /* history is best effort */ }
  }
}

/** Every char of `q` appears in `text` in order. */
export function fuzzy(q: string, text: string): boolean {
  let i = 0;
  for (const ch of text) if (ch === q[i]) i++;
  return i === q.length;
}

export function errorText(e: unknown): string {
  if (e instanceof RpcError) return e.rpcCode ? `${e.message} (${e.rpcCode})` : e.message;
  return e instanceof Error ? e.message : String(e);
}
