// Apollo plugin contract v1.
// A plugin is an npm package with a `apollo.plugin.json` manifest. The core
// forks the plugin's `server` entry as a separate Node process and talks to it
// over `process.send` IPC (see ./wire.ts for frames). Plugins never share a
// process with the core or with each other; a crashed plugin is isolated.

import type {
  ProviderArtifact,
  BackgroundJob,
  Connection,
  ConnectionKind,
  ConnectionTestResult,
  ModelInfo,
  PanelContribution,
  ThinkingLevel,
  ToolContent,
  ToolTier,
} from "@apollo/protocol";

export const PLUGIN_PROTOCOL_VERSION = 1 as const;

// ---------- Manifest (apollo.plugin.json) ----------
export type PluginPermission =
  | "fs"            // read/write files through the runner
  | "shell"         // execute commands through the runner
  | "network"       // outbound HTTP from the plugin process
  | "memory"        // act as, or call, the memory backend
  | "secrets"       // receive secret references resolved from the core env
  | "connections"   // manage connection profiles (runner plugins)
  | "agent"         // own chat threads and start turns in them (ctx.threads)
  | "plugins"       // call RPCs other plugins export (ctx.plugins.call)
  | "models";       // tool-less text completions on the owner's models (ctx.models); never for an in-app install

export interface PluginManifest {
  id: string;                       // ^[a-z0-9][a-z0-9-]*$
  version: string;
  protocolVersion: typeof PLUGIN_PROTOCOL_VERSION;
  /** Path to the server entry, relative to the manifest. */
  server: string;
  permissions: PluginPermission[];
  /** Name shown in Settings; absent, clients show the id. */
  title?: string;
  /** It needs a service or server set up first: a home the desktop app creates starts with it disabled. The core ignores it. */
  offByDefault?: boolean;
  contributes: {
    /**
     * Well-known roles the core asks for by capability, never by plugin id, so a plugin can be absent without leaving
     * dead wiring behind. The first active plugin with a capability serves it.
     */
    capabilities?: PluginCapability[];
    /** The owner sign-in this plugin verifies (with `owner-auth`); clients learn it from the core's `/auth/provider`. */
    signIn?: SignInContribution;
    /** Default settings for other plugins, keyed by plugin id; the owner's own settings for that plugin override them. */
    settingsFor?: Record<string, Record<string, unknown>>;
    /**
     * Extra secret names another plugin receives (it needs the `secrets` permission), keyed by plugin id. Honoured only
     * from plugins shipped in the repo or hand-listed (no in-app install grant), and checked against the target's grant.
     */
    secretRefsFor?: Record<string, string[]>;
    /**
     * Usage readings this plugin answers for another plugin's accounts, keyed by that plugin's id: the provider ids whose
     * `plugin/<id>/usage` the core routes to this plugin's own `usage` RPC (params `{provider, plugin}`), and which that
     * plugin's `usage/accounts` then lists as supported. Clients keep calling the target plugin. Honoured only from enabled
     * plugins shipped in the repo or hand-listed (no in-app install grant). The reader also starts with the core's
     * `homeDir` and the target plugins' app-saved secrets that its own `secretRefs` name.
     */
    usageFor?: Record<string, string[]>;
    tools?: ToolDefinition[];
    /** Provider id(s) this plugin serves, e.g. ["litellm"]. */
    providers?: string[];
    /**
     * Its providers' models take no tools: the agent offers them none (no Apollo tools, no core tools) and its harness
     * guide says so, so a chat on one of them just chats. Absent: the provider takes the turn's tools as usual.
     */
    textOnly?: boolean;
    /** Connection kinds this plugin can run, e.g. ["ssh"]. */
    runners?: ConnectionKind[];
    panels?: PanelContribution[];
    /** True if this plugin implements the memory backend. */
    memory?: boolean;
    /** RPC names other plugins may call through `ctx.plugins.call`; anything not listed is refused. */
    exports?: string[];
  };
  /** JSON Schema for `settings` passed at activation. */
  settingsSchema?: Record<string, unknown>;
  /** Names of env vars the plugin needs; the core passes them only if `secrets` is permitted. */
  secretRefs?: string[];
}

/**
 * - `owner-auth`: exports the `verify({token})` RPC, resolving `{expiresAt}` (epoch seconds) only for the owner; hello
 *   accepts a token it verifies.
 * - `event-sink`: receives the core's event stream through `event` (core/push.ts); internal only, clients cannot call it.
 * - `restart-guard`: exports `activity`, resolving `{blockers: string[]}` (plain reasons, e.g. "a phone call is in
 *   progress"); an automatic update waits while any are listed.
 */
export type PluginCapability = "owner-auth" | "event-sink" | "restart-guard";

/** An OpenID Connect issuer the owner signs in with. Clients add their own registered client id. */
export interface SignInContribution {
  /** Shown on sign-in buttons, e.g. "Sign in with <name>". */
  name: string;
  issuer: string;
  /** Space-separated scopes requested by every client. Default "openid email profile offline_access". */
  scope?: string;
  /** Registered public client ids by client kind, e.g. {"desktop": "apollo-desktop", "web": "apollo-web"}. */
  clients?: Record<string, string>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  tier: ToolTier;
  /** JSON Schema object for the tool input. */
  inputSchema: Record<string, unknown>;
  /**
   * The owner approves every call, at every access level, and "Allow for this chat" never covers it (an action in the
   * owner's own accounts: a purchase, a post, a sent message). Agent threads are refused and report to the parent.
   */
  askFirst?: boolean;
}

// ---------- Runner (host-provided to tools; implemented by core for `local`, by runner plugins for others) ----------
export interface ExecOptions {
  /** Execute a program with literal arguments instead of interpreting a shell command. */
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Max bytes of combined output kept; the rest is truncated with a marker. */
  maxOutputBytes?: number;
  /** Stops the command (its whole process tree) when aborted; the result then has `interrupted: true`. Never sent over the wire. */
  signal?: AbortSignal;
  /**
   * What survives truncation. "head" (default, the original behaviour): the first `maxOutputBytes`.
   * "head_tail": the start and the end of each stream with an omission marker between them (see `boundOutput`).
   * Runners that predate it ignore it and keep the head.
   */
  keep?: "head" | "head_tail";
  /**
   * Also write the complete stdout/stderr to log files on the connection; `ExecResult.logFiles` names them when the
   * output was truncated (an untruncated run keeps no files). Runners that cannot write one leave `logFiles` unset.
   */
  fullLog?: boolean;
  /**
   * Live output as it arrives (UTF-8 chunks, possibly split mid-line). Never sent over the wire as a function: the SDK
   * bridge forwards it as `exec_output` frames when the serving runner streams. The local runner pushes every chunk; the
   * SSH runner delivers a bounded, polled view of its captured remote log (best effort, may skip backlog with a marker).
   * Runners that cannot stream never call it.
   */
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Set when `signal` stopped the command before it finished. */
  interrupted?: boolean;
  /** Bytes the command actually wrote to each stream, when the runner counted them (head_tail runners do). */
  totalBytes?: { stdout: number; stderr: number };
  /** Complete output on the connection's filesystem, set only for a truncated `fullLog` run. Paths are the connection's. */
  logFiles?: { stdout: string; stderr: string };
}

// ---------- Command jobs (background commands; see ./command-jobs.ts for the on-connection protocol) ----------
/** How a job's `command` text is interpreted: the connection's own shell semantics, as `Runner.exec` uses them. */
export type CommandShell = "sh" | "cmd" | "powershell";
/** Which job protocol a connection speaks: POSIX `sh` scripts or Windows PowerShell scripts. */
export type CommandDialect = "posix" | "windows";

/**
 * A structured script: the source is written to a file on the connection and run by `interpreter` with literal
 * `args`, so no shell quoting is involved. No persistent interpreter/kernel: each job is one fresh process.
 */
export interface CommandScript {
  interpreter: "sh" | "bash" | "node" | "python" | "powershell";
  source: string;
  args?: string[];
}

export interface CommandJobSpec {
  /** Exactly one of `command` and `script`. */
  command?: string;
  script?: CommandScript;
  /** Absolute working directory on the connection. */
  cwd: string;
  /** Values reach the process environment only; job records keep the names. */
  env?: Record<string, string>;
  /** Interpretation of `command`; ignored for scripts. */
  shell: CommandShell;
}

/**
 * `starting`: launch not yet confirmed. `running`: process alive (or not yet reconciled after a restart).
 * Terminal: `exited` (exit code recorded, zero or not), `cancelled` (stopped by `cancel`/Stop), `timed_out`,
 * `failed` (could not launch), `unknown` (the process is gone without an exit record, or its identity no longer
 * matches: killed outside Apollo, machine restarted, job directory removed). `unknown` is never reported as success.
 */
export type CommandJobStatus = "starting" | "running" | "exited" | "cancelled" | "timed_out" | "failed" | "unknown";
export const COMMAND_JOB_TERMINAL: readonly CommandJobStatus[] = ["exited", "cancelled", "timed_out", "failed", "unknown"];

/** One observation of a job on its connection, from `CommandJobDriver.snapshot`. */
export interface CommandJobObservation {
  /** The job directory is missing or unreadable. */
  missing: boolean;
  /** Process id recorded by the job wrapper itself, or null before it started. */
  pid: number | null;
  /** True when that pid is alive AND its recorded start identity still matches (never a reused pid). */
  alive: boolean;
  /** The pid is alive but its start identity differs: another process reused it. Never signalled. */
  pidReused: boolean;
  /** False when the platform gave no start identity, so `alive` rests on the pid alone. */
  identityChecked: boolean;
  exitCode: number | null;
  /** Reason text of a recorded cancel request. */
  cancel: string | null;
  bytes: { stdout: number; stderr: number };
}

/** Bytes per stream already read; opaque to models as `"<stdout>:<stderr>"`. */
export interface CommandJobCursor { stdout: number; stderr: number }

/**
 * Optional precondition for `Runner.writeFile`: refuse (an error whose message starts with `STALE_WRITE_PREFIX`) unless
 * the file holds exactly the bytes with this SHA-256 (hex), or, for null, does not exist. Runners check it before
 * writing and again just before the replace. It narrows a lost update to that last instant; it is not a lock or a
 * compare-and-swap. Runners that predate it ignore it, so callers keep their own re-read check as well.
 */
export interface WriteFileOptions {
  expectSha256?: string | null;
}

export interface DirEntry {
  name: string;
  kind: "dir" | "file" | "other";
  size: number | null;
}

/** Bounded, allowlisted operations on a connection's filesystem/shell. */
export interface Runner {
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(path: string, opts?: { maxBytes?: number; encoding?: "utf8" | "base64" }): Promise<{ text: string; truncated: boolean }>;
  /** Replaces the file atomically where the runner can (see each runner), creating parent directories. */
  writeFile(path: string, text: string, opts?: WriteFileOptions): Promise<void>;
  stat(path: string): Promise<{ kind: "dir" | "file" | "other"; size: number } | null>;
  listDir(path: string): Promise<DirEntry[]>;
  /** Home directory of the connection's user. */
  home(): Promise<string>;
}

/** Implemented by runner plugins for the connection kinds they contribute. */
export interface RunnerProvider {
  /** Validate non-secret settings; throw with a user-facing message on error. */
  validateSettings(kind: ConnectionKind, settings: Record<string, unknown>): Promise<void>;
  test(connection: Connection): Promise<ConnectionTestResult>;
  createRunner(connection: Connection): Runner;
}

// ---------- Provider (model streaming) ----------
export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Inline image parts only at provider request time; never persisted in the event log. */
  images?: { mimeType: string; dataBase64: string }[];
  /**
   * Video attachments (user messages). The core's video wrapper resolves them before any provider sees the request:
   * a model whose `inputModalities` include "video" gets the bytes in `dataBase64` (within the inline size limit);
   * any other gets the `fallback` still frames as `images` and its note in `content`, and no `videos`. A provider
   * that cannot send video never reports "video" and may ignore this field.
   */
  videos?: ProviderVideo[];
  /** For assistant messages that invoked tools. */
  toolCalls?: { id: string; name: string; arguments: string }[];
  /** For role "tool". */
  toolCallId?: string;
}

/** One video for `ProviderMessage.videos`. */
export interface ProviderVideo {
  mimeType: string;
  /** Size of the original file in bytes. */
  bytes: number;
  /** The whole video, base64, once it is going to the model natively. */
  dataBase64?: string;
  /** Core-only: the stored original on the core's computer, read when the video goes natively. Never sent to plugins. */
  path?: string;
  /** Core-only: appended to the message text when the video goes natively. */
  note?: string;
  /** Core-only: what a model that cannot take the video gets instead (still frames and the text that explains them). */
  fallback?: { images: { mimeType: string; dataBase64: string }[]; note: string };
}

export interface ProviderRequest {
  model: string;
  messages: ProviderMessage[];
  tools: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /** Native provider thinking control, absent when the thread uses the provider default. */
  reasoningEffort?: Exclude<ThinkingLevel, "auto">;
  /** Opaque, stable per thread; providers may use it as a prompt-cache key. */
  cacheKey?: string;
  /**
   * The request belongs to a contained chat (Thread.contained_v1 on): offer no provider-native tools (web search or
   * fetch, code execution, built-ins the provider's runtime runs itself). A provider that cannot remove them must
   * refuse the request with an error event instead. Older providers ignore it.
   */
  contained?: boolean;
  signal?: AbortSignal;
}

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  /**
   * From a provider that runs its own tool loop (claude-agent): the core runs this call now, with the same policy,
   * approval and runner as a `tool_call`, and answers through `Provider.toolResult` while the stream stays open.
   */
  | { type: "tool_request"; id: string; name: string; arguments: string }
  /**
   * A tool the provider's own runtime already ran (claude-agent: Claude Code's built-in `ClaudeDesign` and `Artifact`),
   * reported once its result arrived. The core records it as a finished tool card only: nothing runs, no approval is
   * asked, and no answer goes back to the provider. `artifact` (optional, `Artifact` calls only) is the claude.ai
   * artifact the call published, updated or read, parsed from the runtime's structured result; it belongs on the
   * card's `ToolCallItem.artifact`.
   */
  | { type: "provider_tool"; id: string; name: string; arguments: string; status: "completed" | "failed"; output: string | null; error: string | null; artifact?: ProviderArtifact }
  | {
      type: "done";
      finishReason: "stop" | "tool_calls" | "length" | "error";
      /**
       * `inputTokens` is the whole prompt, cache reads and writes included; `cacheReadTokens` is the part read from cache.
       * `costUsd` is only an amount the provider itself says it charged for this request (OpenRouter: the credits charged
       * to the account; a bring-your-own-key upstream bill is not in it), never a list-price estimate or a subscription's
       * API-equivalent value.
       */
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; /** Usable input window reported for this request. */ contextWindow?: number; /** Price the provider reported for this request, in USD. */ costUsd?: number; run?: RunUsage; calls?: ModelCallUsage[] } | null;
    }
  /**
   * `usage_limit`: this account is out of quota for now. Never retried on the same model, but the owner's next fallback
   * (another account or provider) is tried.
   */
  | { type: "error"; message: string; retryable: boolean; code?: "image_input_unsupported" | "video_input_unsupported" | "usage_limit" }
  /**
   * The request's usage so far, in the same shape as `done.usage`, from a provider whose request runs long (its own
   * loop of model calls). Each one replaces the last; `done.usage` replaces them all. It keeps a request that is stopped,
   * steered or fails before `done` from reaching the usage ledger with no tokens. Older cores ignore it.
   */
  | { type: "usage"; usage: NonNullable<Extract<ProviderEvent, { type: "done" }>["usage"]> }
  /** What a slow request is doing before its first token ("Loading the model"), shown above the composer. Older cores ignore it. */
  | { type: "status"; text: string }
  /** Something the owner should know about this request; stays in the chat as a warning. Older cores ignore it. */
  | { type: "warning"; text: string };

/**
 * A request in which the provider ran its own loop of several model calls (claude-agent, codex-agent): their summed
 * tokens and how many calls. The `done` usage fields beside it stay the last call's, the context the next call starts
 * from. Absent: one model call, or a provider that could not total its calls; the fields beside it are then all it has.
 */
export interface RunUsage {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/**
 * One model call as the provider's own response reported it, for API-equivalent estimates. `done.usage.calls` lists
 * every call of the request in order. An empty list means the provider itemizes calls but could not account for all of
 * this request's (no estimate is made); absent means it does not itemize them. Unreported counts are absent, never 0.
 */
export interface ModelCallUsage {
  /** The model the response named (`claude-opus-5-5`, `gpt-6.1-sol`), not Apollo's alias for it. */
  model: string;
  /** The whole prompt: ordinary input, cache reads and cache writes. */
  inputTokens: number;
  cacheReadTokens: number;
  /** Prompt tokens written to the cache, all lifetimes together. */
  cacheWriteTokens?: number;
  /** Cache writes by lifetime, where the response splits them (Anthropic: `5m`, `1h`). */
  cacheWriteByTtl?: Record<string, number>;
  /** All output, reasoning included. */
  outputTokens: number;
  /** The reasoning part of `outputTokens`. */
  reasoningTokens?: number;
  /** Pricing conditions the response or thread reported: service tier, speed and inference region, as sent. */
  serviceTier?: string;
  speed?: string;
  region?: string;
}

/** The core's answer to a `tool_request`: the text the model receives. */
export interface ProviderToolResult {
  output: string;
  isError: boolean;
  images?: ToolImage[];
}

/**
 * A provider's receipt for `toolResult`: `delivered` is true only when a live request was still waiting on that call and
 * was handed the result; false when nothing was (the stream ended, the call was abandoned or never known, or the model
 * was given something else instead). It says nothing about what the model did with it. The core never infers a receipt:
 * no reply, or anything but a boolean `delivered`, is "no receipt" and keeps the older judgment (a result handed over
 * before the stream's `done`/`error` counts as seen). `false` makes the core carry the result to the model in its
 * bounded late-result note on the next request; it never runs the tool again. `true` never makes a result handed over
 * after the terminal event count as seen.
 */
export interface ProviderToolResultReceipt {
  delivered: boolean;
}

export interface Provider {
  listModels(): Promise<ModelInfo[]>;
  stream(req: ProviderRequest): AsyncIterable<ProviderEvent>;
  /** Required by providers that emit `tool_request`; delivers the result to the stream waiting on `id`, with a receipt. */
  toolResult?(id: string, result: ProviderToolResult): Promise<ProviderToolResultReceipt | void>;
}

// ---------- Memory ----------
/**
 * What one read may see. Global memories (and legacy untagged ones) always; plus at most the exact current project.
 * Backends must enforce this with their own filters, never by asking the model to ignore notes.
 */
export interface MemoryReadScope {
  /** e.g. "project:pompeii"; null reads no project memories. */
  projectTag: string | null;
  /** Narrow a read to one part of the scope: global only or the project only. Omitted: both. */
  only?: "global" | "project";
}

/** Where one write lands: exactly one scope. */
export type MemoryWriteScope = { kind: "global" } | { kind: "project"; projectTag: string };

export interface MemoryRecallRequest {
  query: string;
  scope: MemoryReadScope;
  maxTokens: number;
  /** Fact types; default world and experience. */
  types?: ("world" | "experience" | "observation")[];
}

export interface MemoryRecord {
  id: string;
  text: string;
  type: string;
  tags: string[];
  date: string | null;
  /** Provenance as the backend recorded it (context, document, channel), when known. */
  source?: string;
}

export interface MemoryRetainRequest {
  /** Stable document id: retaining the same id again replaces that document. */
  documentId: string;
  /** Plain text with any injected memory blocks already stripped by the core. */
  content: string;
  scope: MemoryWriteScope;
  /** Short provenance line stored with the memory, e.g. "Apollo app chat, project:pompeii". */
  context: string;
  /** Flat string provenance. Null and undefined values are dropped, others stringified. */
  metadata?: Record<string, unknown>;
}

export interface MemoryInvalidateResult {
  id: string;
  ok: boolean;
  error?: string;
}

/** The scoped memory contract (`MemoryReadScope`, `MemoryWriteScope`) a backend reports through `scopeVersion`. */
export const MEMORY_SCOPE_VERSION = 1 as const;

export interface MemoryBackend {
  /**
   * The scope contract this backend enforces (`MEMORY_SCOPE_VERSION`). The host refuses a plugin backend that does not
   * report it, so an outdated build can never answer a scoped read with the whole bank.
   */
  readonly scopeVersion?: number;
  recall(req: MemoryRecallRequest): Promise<MemoryRecord[]>;
  retain(req: MemoryRetainRequest): Promise<void>;
  /** Rendered mental-model block for the prompt, or null: global preferences plus the scope's project models. */
  mentalModels(projectTag: string | null): Promise<string | null>;
  /** Removes memories from recall (the backend may keep an archive). Per-id results; never throws for one bad id. */
  invalidate(ids: string[], reason: string): Promise<MemoryInvalidateResult[]>;
}

// ---------- Tools ----------
/**
 * Stable facts about the connection a tool call runs on, for caches that must outlive one call (the call's `runner`
 * is a fresh per-call proxy and must never be cached). Identity facts only: no settings, hosts, users or secrets.
 */
export interface ToolConnectionIdentity {
  /** The connection's id (`Connection.id`). */
  id: string;
  kind: ConnectionKind;
  /**
   * Changes whenever this connection's kind or settings change: a digest of kind plus the non-secret settings, not
   * of name, health or lastCheckedAt. Opaque; compare for equality only.
   */
  revision: string;
  /** How `Runner.exec` interprets a command string on this connection. */
  shell: ToolConnectionShell;
}
export type ToolConnectionShell = "sh" | "cmd" | "powershell";

export interface ToolContext {
  threadId: string;
  toolCallId: string;
  /** Project root on the runner, or null. */
  projectRoot: string | null;
  /** The call's connection identity; absent on older cores and in-process callers that do not pass it. */
  connection?: ToolConnectionIdentity;
  runner: Runner;
  signal: AbortSignal;
  /** Stream intermediate content to the client (e.g. terminal tail). */
  progress(content: ToolContent): void;
}

/** Transient raster bytes. The core stores them as attachments; never put base64 in text or events. */
export interface ToolImage { name: string; mimeType: string; dataBase64: string }

export interface ToolResult {
  /** Text returned to the model. The core bounds it. */
  output: string;
  content?: ToolContent[];
  locations?: string[];
  images?: ToolImage[];
  /** The images are for the owner only: the core stores and shows them and never sends them to the model. */
  imagesDisplayOnly?: boolean;
  isError?: boolean;
  /**
   * Model requests this call made itself (image or video generation), for the usage ledger: each is recorded once under
   * the calling chat as source `tool`. Report a request that was sent even when it then failed. Older cores ignore it.
   */
  usage?: ToolModelUsage[];
}

/** One model request a tool made. Unreported counts are omitted or null, never 0. */
export interface ToolModelUsage {
  /** `<provider>/<model>`, e.g. `fal/fal-ai/flux/dev`, `openai/gpt-image-1`, `chatgpt/gpt-image-2`. */
  model: string;
  startedAt?: string;
  endedAt?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  /** Only an amount the provider itself said it charged. */
  costUsd?: number | null;
  /** Why it failed, or null. */
  error?: string | null;
}

export type ToolHandler = (input: unknown, ctx: ToolContext) => Promise<ToolResult>;

// ---------- Threads (needs the `agent` permission) ----------
export interface ThreadEnsureOptions {
  title: string;
  /** Pins the thread (sorts first in the session rail). Omitted: an existing thread keeps its pin. */
  pinned?: boolean;
  /**
   * Standing instructions for this thread (e.g. a persona). The core adds them to the thread's system prompt on every
   * turn; they never enter the transcript. Omitted: kept as they are; "": removed.
   */
  instructions?: string;
}

export interface ThreadPromptInput {
  text: string;
  /** Assistant-supplied background for the model, separate from the person’s visible text. */
  modelContext?: string;
  /** Channel the message came from, e.g. "imessage"; recorded on the user message. */
  source: string;
  /** Attachment ids from the core attachment store. */
  attachments?: unknown[];
  /** Images the message brought (a texted photo, say); the core stores them and attaches them to the message. */
  images?: ToolImage[];
}

export interface ThreadPromptResult {
  /** The turn's final assistant text ("" when it ended without one). */
  text: string;
  turnId: string;
  /** True when the message joined a turn that was already running. */
  steered: boolean;
}

export interface ThreadReply {
  text: string;
  turnId: string;
  /** "plugin" when a plugin's prompt started or steered the turn, otherwise "app". */
  origin: "app" | "plugin";
}

/** An approval waiting in a thread the plugin owns (`ctx.threads.onApproval`). It also shows in the app; the first answer wins. */
export interface ThreadApproval {
  requestId: string;
  turnId: string;
  title: string;
  /** Tool name. */
  tool: string;
  /** What the approval would allow, exactly: the command, the file change as -/+ lines, or the tool input. */
  exactAction: string;
  /** The core's own deadline; after it the request is denied. */
  expiresAt: string;
  /** "plugin" when a plugin's prompt started or steered the turn, otherwise "app". */
  origin: "app" | "plugin";
}

/** An approval in an owned thread got its answer, from the app, a plugin, or its expiry. */
export interface ThreadApprovalResolved {
  requestId: string;
  decision: "allow_once" | "allow_session" | "deny";
}

/** The answers a plugin may give; session-wide allows stay an app-only choice. */
export type ThreadApprovalDecision = "allow_once" | "deny";

export interface BackgroundTaskInput {
  /** Stable caller-generated idempotency key. Reusing it returns the original job. */
  key: string;
  task: string;
  title?: string;
}

/** `ctx.threads`: chat threads this plugin owns. Each call is refused without the `agent` permission. */
export interface PluginThreads {
  /** Persists an isolated job and returns immediately, without waiting for its turn. */
  background(threadId: string, input: BackgroundTaskInput): Promise<BackgroundJob>;
  backgroundJobs(threadId: string): Promise<BackgroundJob[]>;
  cancelBackground(threadId: string, jobId: string): Promise<BackgroundJob>;
  /** Idempotent per (plugin, key): creates the thread once and returns the same id across restarts. */
  ensure(key: string, opts: ThreadEnsureOptions): Promise<{ threadId: string }>;
  /**
   * Starts a turn and resolves with its final assistant text. If a turn is running the text goes in as a steer and
   * this resolves with that turn's final text (`steered: true`). Rejects when the turn fails or is aborted.
   */
  prompt(threadId: string, input: ThreadPromptInput): Promise<ThreadPromptResult>;
  /**
   * Called for every completed turn in the thread; returns an unsubscribe. Its `ready` settles once the core accepted
   * the subscription and rejects when refused (no `agent` permission, or a thread this plugin did not ensure).
   */
  onReply(threadId: string, cb: (r: ThreadReply) => void): (() => void) & { ready: Promise<void> };
  /**
   * Called when a turn in the thread waits for an approval, and (`onResolved`) when one is answered. Returns an
   * unsubscribe whose `ready` rejects when refused, as `onReply`.
   */
  onApproval(threadId: string, cb: (a: ThreadApproval) => void, onResolved?: (r: ThreadApprovalResolved) => void): (() => void) & { ready: Promise<void> };
  /** Answers a pending approval in an owned thread. Rejects when it was already answered, expired, or is not this thread's. */
  resolveApproval(threadId: string, requestId: string, decision: ThreadApprovalDecision): Promise<void>;
}

/** Core side of `ctx.threads`; `pluginId` is the calling plugin, already checked for the `agent` permission. */
export interface PluginThreadsHost {
  background?(pluginId: string, threadId: string, input: BackgroundTaskInput): Promise<BackgroundJob>;
  backgroundJobs?(pluginId: string, threadId: string): Promise<BackgroundJob[]>;
  cancelBackground?(pluginId: string, threadId: string, jobId: string): Promise<BackgroundJob>;
  ensure(pluginId: string, key: string, opts: ThreadEnsureOptions): Promise<{ threadId: string }>;
  prompt(pluginId: string, threadId: string, input: ThreadPromptInput): Promise<ThreadPromptResult>;
  /** Rejects when the plugin does not own the thread; resolves with the unsubscribe. */
  subscribe(pluginId: string, threadId: string, onReply: (r: ThreadReply) => void): Promise<() => void>;
  /** Rejects when the plugin does not own the thread; resolves with the unsubscribe. */
  watchApprovals(
    pluginId: string,
    threadId: string,
    on: { requested(a: ThreadApproval): void; resolved(r: ThreadApprovalResolved): void },
  ): Promise<() => void>;
  /** Rejects when the plugin does not own the thread, or the request is not pending there. */
  resolveApproval(pluginId: string, threadId: string, requestId: string, decision: ThreadApprovalDecision): Promise<void>;
}

// ---------- Plugin-to-plugin calls (needs the `plugins` permission) ----------
/** `ctx.plugins`: call another plugin's exported RPC. Refused without the `plugins` permission. */
export interface PluginCalls {
  /** Rejects when the target is not running or does not list `method` in `contributes.exports`. */
  call(pluginId: string, method: string, params?: unknown): Promise<unknown>;
}

/** Core side of `ctx.plugins`; `fromPluginId` is the caller, already checked for the `plugins` permission. */
export interface PluginCallsHost {
  call(fromPluginId: string, pluginId: string, method: string, params: unknown): Promise<unknown>;
}

// ---------- Tool-less model calls (needs the `models` permission) ----------
/** How a model is paid for: a subscription sign-in, a pay-per-use key, or a model running on the owner's own machine. */
export type PluginModelKind = "subscription" | "api-key" | "local";

/** One model `ctx.models` can run. Only models whose provider is known to run tool-less are listed. */
export interface PluginModel {
  /** `<provider>/<model>`, as Apollo's model picker names it. */
  id: string;
  /** Display name: the provider's own name for the model, else the id. */
  name: string;
  /** Provider id, e.g. "claude" or "openrouter". */
  provider: string;
  kind: PluginModelKind;
}

export interface ModelCompleteMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelCompleteRequest {
  /** An id `ctx.models.list()` returned; any other is refused. */
  model: string;
  messages: ModelCompleteMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Aborting stops the provider request; the stream then ends with an `AbortError`. */
  signal?: AbortSignal;
}

/**
 * What `ctx.models.complete` yields: text deltas, then exactly one `done` (`usage` null when the provider reported
 * none). A failure throws instead: an Error whose message is the provider's own text, which can name the owner's
 * accounts or paths, so a plugin passing results on to anyone else must not forward it.
 */
export type ModelCompleteEvent =
  | { type: "text"; text: string }
  | { type: "done"; finishReason: "stop" | "length"; usage: { inputTokens: number; outputTokens: number } | null };

/**
 * `ctx.models`: plain text completions on the owner's own models. No tools or tool definitions, no thread, memory,
 * harness guide, runner or working directory, nothing persisted: the provider gets only the messages given, as a
 * contained request (no provider-native tools). Refused without the `models` permission and always for a plugin
 * installed in-app. Not usable inside `activate`.
 */
export interface PluginModels {
  list(): Promise<PluginModel[]>;
  complete(req: ModelCompleteRequest): AsyncIterable<ModelCompleteEvent>;
}

/** Core side of `ctx.models`; `pluginId` is the calling plugin, already checked for the `models` permission. */
export interface PluginModelsHost {
  list(pluginId: string): Promise<PluginModel[]>;
  complete(pluginId: string, req: Omit<ModelCompleteRequest, "signal">, signal: AbortSignal): AsyncIterable<ModelCompleteEvent>;
}

// ---------- Plugin definition (plugin-process side) ----------
export interface PluginContext {
  manifest: PluginManifest;
  settings: Record<string, unknown>;
  /** Only the vars listed in `secretRefs`, only when `secrets` is permitted. */
  secrets: Record<string, string>;
  log(level: "info" | "warn" | "error", message: string): void;
  /** Threads this plugin owns. Not usable inside `activate` (the core is not ready yet); refused without `agent`. */
  threads: PluginThreads;
  /** Other plugins' exported RPCs; refused without `plugins`. */
  plugins: PluginCalls;
  /** Tool-less text completions on the owner's models; refused without `models` and for in-app installs. Not inside `activate`. */
  models: PluginModels;
}

export interface PluginDefinition {
  activate?(ctx: PluginContext): Promise<void> | void;
  tools?: Record<string, ToolHandler>;
  provider?: (ctx: PluginContext) => Provider;
  runner?: (ctx: PluginContext) => RunnerProvider;
  memory?: (ctx: PluginContext) => MemoryBackend;
  /** Exposed to clients as `plugin/<id>/<name>`. */
  rpc?: Record<string, (params: unknown, ctx: PluginContext, runner?: Runner) => Promise<unknown>>;
}

// ---------- Host handle (core side) ----------
export interface PluginHandle {
  manifest: PluginManifest;
  state: "starting" | "active" | "disabled" | "error";
  error: string | null;
  /** Invoke a tool in the plugin. `runner` calls from the plugin are routed back through `runner`. */
  callTool(name: string, input: unknown, ctx: Omit<ToolContext, "runner" | "progress" | "signal">, runner: Runner, onProgress: (c: ToolContent) => void, signal: AbortSignal): Promise<ToolResult>;
  provider: Provider | null;
  runnerProvider: RunnerProvider | null;
  memory: MemoryBackend | null;
  callRpc(name: string, params: unknown, runner?: Runner): Promise<unknown>;
  /**
   * Resolves the next moment no call into the plugin is in flight (a tool call, a model stream, a runner or memory
   * call): a settings change restarts the plugin then, not under a chat's running work. Absent (in-process handles):
   * treated as idle.
   */
  idle?(): Promise<void>;
  stop(): Promise<void>;
}

export interface SpawnPluginOptions {
  manifestPath: string;
  settings: Record<string, unknown>;
  /** Full env; the host filters it to `secretRefs` before sending. */
  env: NodeJS.ProcessEnv;
  /** Owner-saved secret values for this plugin; each overrides the env var of the same name. Never put in the child's env. */
  secrets?: Record<string, string>;
  /** Secret names passed on top of the manifest's `secretRefs` (another plugin's `secretRefsFor`); needs `secrets`. */
  extraSecretRefs?: string[];
  log(level: "info" | "warn" | "error", pluginId: string, message: string): void;
  /** Called when the plugin process exits unexpectedly. */
  onExit(code: number | null): void;
  /** Serves `ctx.threads` for plugins with the `agent` permission; absent or null: refused. */
  threads?(): PluginThreadsHost | null;
  /** Serves `ctx.plugins` for plugins with the `plugins` permission; absent or null: refused. */
  plugins?(): PluginCallsHost | null;
  /** Serves `ctx.models` for plugins with the `models` permission; absent or null: refused. */
  models?(): PluginModelsHost | null;
}
