// Apollo client protocol v1.
// Transport: JSON-RPC 2.0 over WebSocket. Clients call methods in `RpcMethods`;
// the core pushes `event` notifications carrying `EventEnvelope`s.
// Every durable state change is an event with a global monotonic `seq`.
// Clients attach with `subscribe { after }` and replay via `events/replay`.

export const PROTOCOL_VERSION = 1 as const;

export * from "./autoresearch.js";
export * from "./usage.js";
export * from "./analytics.js";
export * from "./artifact.js";
import type { ProviderArtifact } from "./artifact.js";
import type { AnalyticsRange, UsageAnalytics, UsageDetail } from "./analytics.js";
import type { Autoresearch } from "./autoresearch.js";

// ---------- Identity ----------
export type ThreadId = string;
export type TurnId = string;
export type ItemId = string;
export type RequestId = string;
export type ConnectionId = string;

// ---------- Threads / turns ----------
export type ThreadStatus = "idle" | "running" | "waiting_approval" | "error";

/** Ordered, owner-configured alternatives; omission/empty disables automatic switching. */
export type FallbackChain = Array<{ model: string; thinking?: ThinkingLevel }>;

export interface Thread {
  id: ThreadId;
  title: string;
  /** Server-owned naming state. Omitted on older threads: preserve their titles. An attempted request is never retried automatically. */
  titleStatus?: "pending" | "attempted" | "generated" | "manual";
  /** What the running turn is doing right now when no item shows it (compacting, loading a local model); null when nothing. */
  phase_v1?: string | null;
  /** Absolute project root on the connection's filesystem, or null for a plain chat. */
  projectRoot: string | null;
  /** Memory scope label derived from projectRoot (lowercase primary checkout basename) or null. */
  projectLabel: string | null;
  connectionId: ConnectionId;
  model: string;
  /** Omitted by older threads; automatic means the provider keeps its own default. */
  thinking?: ThinkingLevel;
  /** Saved for the next turn; a running turn retains its model/effort/chain snapshot. Maximum five. */
  fallbackChain_v1?: FallbackChain;
  mode: ThreadMode;
  autonomy: Autonomy;
  status: ThreadStatus;
  createdAt: string;
  updatedAt: string;
  /** Approximate context usage of the last model request. */
  usage: UsageSnapshot | null;
  /** Parent for a spawned subagent or fork; absent on existing v1 threads. */
  parentThreadId?: ThreadId | null;
  depth?: number;
  lineageKind?: "fork" | "subagent";
  /** Subagents only: the owner's model role the task ran on (e.g. fast_scout). Absent: no role, the parent's settings. */
  role?: string;
  /** Set on a child started by the `task` tool: where its role came from, its tools and its model-request budget. */
  task_v1?: TaskChildInfo;
  /** Agent threads only: parked by pause_subagent until resumed, stopped or the core restarts. Omitted: not paused. */
  agentPaused?: boolean;
  compactedThroughSeq?: number;
  /** Model-facing summary of compacted history; full UI history stays in events. */
  summary?: string | null;
  /** Older threads omit this field; clients treat omission as unpinned. */
  pinned?: boolean;
  /**
   * Pinned chats only: the owner's place for it among the pins, lower first. Pins without one (omitted or null; older
   * pins) list after every ordered pin, in the order clients already showed them. Pinning appends the chat last and
   * unpinning clears it. The owner reorders with `thread/update { pinOrder_v1 }`.
   */
  pinOrder_v1?: number | null;
  /** Messages sent while a run was busy, oldest first; the next starts its own turn when the run ends. Omitted: empty. */
  queue?: QueuedMessage[];
  /** Goal mode: one persistent objective worked across turns. Omitted or null: no goal. */
  goal?: Goal | null;
  /** The agent's todo list (core `todo` tool). Omitted: empty. */
  todos?: TodoItem[];
  /** Vibe mode: this chat directs persistent worker threads with a read-only toolset. Omitted or null: off. */
  vibe?: { on: boolean } | null;
  /** Set on a vibe worker thread (a `subagent` child): its flavor and whether its director killed it. */
  vibeWorker?: VibeWorkerInfo;
  /** Advisor: a second model that reviews each round and leaves notes. Omitted or null: off. */
  advisor?: AdvisorSettings | null;
  /** Autoresearch experiment loop (`/autoresearch`). Omitted or null: never started. */
  autoresearch?: Autoresearch | null;
  /**
   * Contained security engagement: while `on`, the chat's tools run only on its own connection from a fixed allowlist,
   * the connection is locked and children inherit it. Kept after turning off: deleting or clearing the chat stays
   * refused until `RETENTION_LOCK_DAYS` after the later of `since` and `offAt`. Omitted or null: never contained.
   */
  contained_v1?: ContainedSettings_v1 | null;
  /**
   * Which side of the app the chat belongs to. "chat": a simple everyday chat with no project, always on the core's
   * own local connection, working in a per-chat scratch folder, with a lighter client UI. "work": the full workspace
   * view. Omitted means "work" (every chat created before Chat mode). Independent of `mode` (plan mode).
   * A Chat thread becomes Work through `thread/update { surface_v1: "work" }`; Work never becomes Chat.
   */
  surface_v1?: ThreadSurface;
  /**
   * A chat made in the terminal client and not sent to the app. While true, only clients that said `app: "cli"` at
   * hello list the chat (and its forks and agents) or receive its events; desktop/web and iPhone learn of it when the
   * owner sends it over (`thread/update { terminal_v1: false }`, one-way), announced to them as `thread/created`.
   * Omitted or false: an ordinary chat every client sees.
   */
  terminal_v1?: boolean;
  /**
   * Desk: the session works in its own Git worktree (`thread/worktree/*`); `projectRoot` points into it while this is
   * set. Omitted or null: the session works in its project folder as usual.
   */
  worktree_v1?: SessionWorktree_v1 | null;
  /** Desk: the newest rewind (`thread/rewind`), until a later message is sent or it is undone. Omitted or null: none. */
  lastRewind_v1?: RewindSummary_v1 | null;
}

/** `Thread.surface_v1`: the simple Chat side or the full Work side. */
export type ThreadSurface = "chat" | "work";

/** A thread's surface, treating omission (older threads) as "work". */
export function threadSurface(t: Pick<Thread, "surface_v1">): ThreadSurface {
  return t.surface_v1 === "chat" ? "chat" : "work";
}

/** Autonomy a new Chat thread starts on ("Ask before risky commands"), whatever the owner's default for Work chats. */
export const CHAT_DEFAULT_AUTONOMY: Autonomy = "medium";
/** `defaultAutonomy` for Work chats when config.json sets none ("Ask before risky commands"). */
export const DEFAULT_AUTONOMY: Autonomy = "medium";

/** Days a contained chat's history is kept before delete/clear are allowed again. */
export const RETENTION_LOCK_DAYS = 30;

export interface ContainedSettings_v1 {
  /** ISO time containment was first turned on; never reset. */
  since: string;
  on: boolean;
  /** "mutating": every non-read tool asks the owner first, whatever the tool policy; "off": the normal policy. */
  approvals: "mutating" | "off";
  /** The owner's engagement scope, injected verbatim into the agent's guide. At most 4000 characters. */
  scope?: string;
  /** ISO time containment was last turned off; omitted while on or never turned off. */
  offAt?: string;
}

/**
 * Which memory backend chats use right now (`settings/get`, `settings/update`). builtin: the core's own store on this
 * install, nothing to run. plugin: an active memory plugin serves it (a plugin always wins). unavailable: a memory plugin
 * is enabled but not serving (starting, failed, or refused), so memory is off until it runs; the built-in store is not
 * used meanwhile, so notes never split between two backends. off: memory is off in Settings.
 */
export type MemoryBackendStatus =
  | { backend: "builtin" }
  | { backend: "off" }
  | { backend: "plugin" | "unavailable"; pluginId: string };

export interface MemoryPrivacyStatus {
  version: 1;
  automatic: {
    app: boolean;
    /** Legacy, always false: the texts and calls channels went away with the assistant plugin; older iPhone builds still decode them. */
    imessage: false;
    /** Legacy, always false (see imessage). */
    call: false;
  };
  /** Legacy, kept for older clients: always false since forgetting stopped switching automatic saving off (2026-11-14). */
  blockedAfterForget: boolean;
  /** False when the policy file is unreadable: everything automatic is off until it is repaired. */
  available: boolean;
  scope: string;
}

export interface TaskChildInfo {
  /** "call": the task call named the role; "default": the owner's default agent role; "inherited": no role, the parent's model. */
  roleSource: "call" | "default" | "inherited" | "model";
  /** "read_only": fast_scout children get only read tools. */
  tools: "all" | "read_only";
  /** One tranche of model requests (fast_scout 100, others 200, or the call's maxRequests); progress earns more. */
  requestLimit: number;
  /** Requests the latest turn used. */
  requestsUsed: number;
  /** The latest turn's allowance after extensions on progress. Omitted: `requestLimit` (never extended, or older cores). */
  requestAllowance?: number;
  /** The most the latest turn's allowance could reach before a resume. Omitted: older cores. */
  requestCeiling?: number;
  /** The budget stopped the latest turn. Since budget pauses this is also true for a budget-paused agent (older clients read it). */
  budgetStopped?: boolean;
  /**
   * Parked at its request budget after writing a checkpoint: the turn waits (Thread.agentPaused) until resume_subagent,
   * inject_subagent or an owner message continues it with a fresh tranche. Still true after a restart or Stop ended
   * that turn; resume_subagent then starts a continuing turn. Omitted: not budget-paused.
   */
  budgetPaused?: boolean;
  /** Why, when budgetPaused: "stalled: <what>" or "ceiling reached". */
  budgetPauseReason?: string;
  /** Role fallbacks no provider offered at launch, dropped for this task only, e.g. "fallback x/y skipped: not available now". */
  skippedFallbacks?: string[];
  /** Set when the task ran with `isolation: "worktree"`: where the child worked and its latest integration preview. Plain JSON. */
  isolation_v1?: TaskIsolationInfo_v1;
  /**
   * Other connections the task brief names: only these are offered as a tool call's `connection` input. Omitted: none, so
   * the child works on its own connection only (cheap models filled the optional enum on every call and looped on a dead host).
   */
  connections?: string[];
}

/** A task child's own Git worktree (git-workspaces `task_isolation/prepare`); nothing is applied back automatically. */
export interface TaskIsolationInfo_v1 {
  mode: "worktree";
  taskId: string;
  branch: string;
  worktree: string;
  repoRoot: string;
  baseHead: string;
  baseTree: string;
  /** Owner changes carried into the worktree. */
  carried: number;
  /** Untracked owner files not carried (secret-looking or dependency folders), first 50. */
  excluded: { path: string; reason: string }[];
  excludedCount: number;
  /** Ignored owner paths (collapsed per folder) not carried. */
  ignoredCount: number;
  /** Integration preview after the child's latest turn; `error` when it could not be computed. */
  preview?: { resultTree: string; files: number; added: number; modified: number; deleted: number; conflicts: string[]; blocked: string[]; notes: string[]; childCommits: boolean; childExcluded: number } | { error: string };
}

export interface VibeWorkerInfo {
  cli: "fast" | "good";
  name: string;
  killed?: boolean;
}

export interface AdvisorSettings {
  on: boolean;
  /** Reviewing model; omitted: the chat's own model. */
  model?: string;
}

export type AdvisorSeverity = "nit" | "concern" | "blocker";

export interface QueuedMessage {
  id: string;
  text: string;
  attachmentIds?: string[];
  /** Message origin, e.g. an agent-to-agent `chat_send`; absent means owner-typed. */
  source?: string;
  /** Desk: a queued `thread/command/run`; `text` is already expanded. */
  command_v1?: SentCommand_v1;
  createdAt: string;
}

export interface Goal {
  /** Markdown with ## Objective, ## Success criteria, ## Verification, ## Boundaries, ## Stop conditions. */
  objective: string;
  status: "active" | "paused" | "complete";
  tokenBudget: number | null;
  tokensUsed: number;
  createdAt: string;
}

export interface TodoItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done";
}

// ---------- Magic keywords (OMP parity) ----------
/** Standalone lowercase prose words that add a hidden notice to that one message and glow in the composer. */
export const MAGIC_KEYWORDS = [
  { id: "ultrathink", word: "ultrathink", hue: [0, 330] },
  { id: "orchestrate", word: "orchestrate", hue: [150, 280] },
  { id: "workflow", word: "workflowz", hue: [30, 150] },
  { id: "jevify", word: "jevify", hue: [300, 420] },
] as const;
export type MagicKeywordId = (typeof MAGIC_KEYWORDS)[number]["id"];

/**
 * Keyword matches in `text`: exact lowercase words standing alone as prose, so not inside `code`, fenced blocks,
 * paths, flags or identifiers (`/orchestrate`, `--ultrathink`, `my_jevify`, `orchestrate.ts` do not count).
 */
export function findMagicKeywords(text: string): { id: MagicKeywordId; start: number; end: number }[] {
  const out: { id: MagicKeywordId; start: number; end: number }[] = [];
  // Mask code spans and fences so their contents never match.
  const masked = text.replace(/```[\s\S]*?(```|$)|`[^`\n]*`/g, (m) => " ".repeat(m.length));
  for (const k of MAGIC_KEYWORDS) {
    const re = new RegExp(`(?<![\\w./\\\\@#$-])${k.word}(?![\\w/\\\\@#$-]|\\.\\w)`, "g");
    for (const m of masked.matchAll(re)) out.push({ id: k.id, start: m.index, end: m.index + k.word.length });
  }
  return out.sort((a, b) => a.start - b.start);
}

export type ThreadMode = "plan" | "normal" | "orchestrate";
export type Autonomy = "off" | "low" | "medium" | "high";
/** The autonomy levels, least to most permissive, in the order the access picker shows them. */
export const AUTONOMY_LEVELS = ["off", "low", "medium", "high"] as const satisfies readonly Autonomy[];
/**
 * A gate the owner keeps at every access level: ask before a command matching `match` (words in order within one
 * command; `a|b` for either word), shown on the approval card as `say`.
 */
export interface AskRule {
  match: string;
  say: string;
}
/** The gates a new install starts with, until the owner saves a list of their own. */
export const DEFAULT_ASK_RULES: readonly AskRule[] = [
  { match: "git commit", say: "Make a commit" },
  { match: "git push --force|-f|--force-with-lease", say: "Force-push, which rewrites history on the remote" },
  { match: "git reset --hard", say: "Hard-reset Git, which throws away uncommitted changes" },
  { match: "npm|pnpm|yarn publish", say: "Publish a package" },
  { match: "gh release create", say: "Publish a GitHub release" },
];
/**
 * `ultra` and `persistent` are Codex levels for GPT Astra models: ultra is maximum reasoning (Codex's own delegation stays
 * off in Apollo), persistent keeps working toward the goal for up to 24 hours in one turn. Only models that advertise
 * them offer them, and Auto never picks them.
 */
export type ThinkingLevel = "auto" | "none" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

export interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  contextWindow: number | null;
  /** The model that produced this usage, to avoid showing stale context after a switch. */
  modelId?: string;
  costUsd: number | null;
}

/** Tokens summed over every model call a provider made inside one request, and how many calls. */
export interface ModelRunUsage {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export type TurnStatus = "running" | "completed" | "aborted" | "error";

/** Non-destructive Git working-tree snapshot captured before a turn starts (`refs/apollo/checkpoints/...`). */
export interface TurnCheckpoint {
  tree: string;
  head: string | null;
  branch: string | null;
  capturedAt: string;
  ref: string;
  restoredAt?: string | null;
}

export interface CheckpointDiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
}

export interface Turn {
  id: TurnId;
  threadId: ThreadId;
  index: number;
  status: TurnStatus;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  checkpoint?: TurnCheckpoint | null;
}

// ---------- Items ----------
export type ToolTier = "read" | "write" | "exec";
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed" | "denied";

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText: string; newText: string }
  | { type: "terminal"; command: string; output: string; exitCode: number | null };

export interface ItemBase {
  id: ItemId;
  threadId: ThreadId;
  turnId: TurnId;
  createdAt: string;
}

export interface UserMessageItem extends ItemBase {
  kind: "user_message";
  text: string;
  /** Model-facing background, never rendered or retained as the person’s words. */
  modelContext?: string;
  attachments?: AttachmentInfo[];
  /** Sent into a running turn (a steer); the model sees it as a priority interjection. */
  steered?: boolean;
  /** Sent with a `thread/prompt` directive; its interview instructions hold until the goal is set or the plan proposed. */
  directive?: "guided-goal" | "guided-plan";
  /** Message origin/channel (e.g. "imessage" or agent-to-agent "chat_send"), so clients and tools can distinguish it from owner-typed text. */
  source?: string;
  /** Desk: sent with `thread/command/run`. `text` holds the expanded prompt; clients show `/name arguments` and may expand it. */
  command_v1?: SentCommand_v1;
}

export interface AssistantMessageItem extends ItemBase {
  kind: "assistant_message";
  text: string;
  complete: boolean;
}

export interface ReasoningItem extends ItemBase {
  kind: "reasoning";
  text: string;
  complete: boolean;
}

export interface ToolCallItem extends ItemBase {
  kind: "tool_call";
  toolCallId: string;
  name: string;
  /** Human title, e.g. "read src/Combat.lua". */
  title: string;
  tier: ToolTier;
  status: ToolStatus;
  input: unknown;
  /** Typed content produced by the tool, bounded by the core. */
  content: ToolContent[];
  /** File paths the tool touched. */
  locations: string[];
  /** Image results, stored once as blobs and exposed to clients only by reference. */
  attachments?: AttachmentInfo[];
  /** Set when `attachments` are for the owner only: the model never receives their pixels. */
  attachmentsDisplayOnly_v1?: true;
  /** Raw tool output as returned to the model, bounded. */
  output: string | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * A claude.ai artifact this call published, updated or read, when a provider's own runtime ran it (claude-agent:
   * Claude Code's built-in `Artifact`). Optional: absent on every other call and on cards recorded before it; clients
   * then derive the same fields with `providerArtifact(item)`.
   */
  artifact?: ProviderArtifact;
}

export interface ApprovalRequestItem extends ItemBase {
  kind: "approval_request";
  requestId: RequestId;
  toolCallId: string;
  toolName: string;
  tier: ToolTier;
  title: string;
  /**
   * Why Apollo asks, in plain words ("Make a commit: “…”", "Delete C:\\Windows, a system folder"), when it knows: a
   * protected delete or one of the owner's gates. Clients lead with it and keep the exact command one click away.
   */
  reason?: string;
  /** Exact command / diff shown before execution. */
  content: ToolContent[];
  decision: ApprovalDecision | null;
  expiresAt: string;
}

/** The agent's question to the owner with suggested options; the turn waits for the owner's answer. */
export interface QuestionRequestItem extends ItemBase {
  kind: "question_request";
  requestId: RequestId;
  question: string;
  /** 2–5 distinct suggested answers. */
  options: string[];
  /** Present (true) only when the owner may tick any number of `options` and also add their own text. */
  multiple?: boolean;
  /**
   * Human-readable answer: the chosen option or the owner's own text. For a `multiple` question, the ticked
   * options joined with "; ", then the own text if any (also "; "-joined). Null while pending, and when the turn
   * ended without one (a steer, a stop, a deletion, a core restart). A question carries no deadline: it waits.
   */
  answer: string | null;
  /** `multiple` questions only, once answered: the ticked options in option order (possibly empty when only own text was given). */
  answers?: string[] | null;
}

/** Plan mode's finished plan, waiting for the owner: approve and run it, refine it, or keep planning. */
export interface PlanProposalItem extends ItemBase {
  kind: "plan_proposal";
  title: string;
  /** The plan, markdown. */
  text: string;
  decision: "approved" | "refine" | "keep_planning" | null;
}

/** One provider request, for the Trajectory view and the status line. Times are ISO; null when not known. */
export interface ModelRequestItem extends ItemBase {
  kind: "model_request";
  model: string;
  thinking: ThinkingLevel | null;
  /** The thread was on Auto: "adaptive" let the model decide, "picked" means Apollo chose `thinking` from the message. */
  autoEffort?: "adaptive" | "picked";
  /** Adaptive Auto only: the effort sent with adaptive thinking as its ceiling. Absent: the model offered no level to cap at. */
  effortCap?: "high";
  startedAt: string;
  /** First streamed text, reasoning or tool call. */
  firstTokenAt: string | null;
  /** Apollo's estimate of this request's size, shown until the provider reports `inputTokens`. */
  estimatedInputTokens?: number;
  endedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** Usable input window for this request, when reported. */
  contextWindow?: number | null;
  /** Price the provider reported for this request, in USD; absent when it reports none. */
  costUsd?: number | null;
  /**
   * Set when the provider ran its own loop of several model calls in this request (Claude Code, Codex): their summed
   * tokens and how many calls. `inputTokens`, `outputTokens` and `cacheReadTokens` above stay the last call's.
   */
  run?: ModelRunUsage;
  /** Cache writes, reasoning, the models the responses named and the API-equivalent estimate, where the provider reported per-call detail. */
  usageDetail?: UsageDetail;
  toolCalls: number;
  /** "aborted", "steered" (interrupted by a steer), a provider error, or null when it finished. */
  error: string | null;
  /** Optional provider error code (for example `"usage_limit"`), used when recording structured quota limits. */
  errorCode?: string | null;
}

export interface NoticeItem extends ItemBase {
  kind: "notice";
  level: "info" | "warning" | "error";
  text: string;
  /**
   * Set on imported history the earlier harness sent its model but the owner never typed (an agent's message, a
   * harness reminder, a job result). The core quotes it to the model as attributed history, never as an instruction.
   */
  context?: ImportedContext;
  /** Set on an advisor note: shown as an advisor card and given to the model in its next request. */
  advisor?: { severity?: AdvisorSeverity; model?: string };
}

/** Provenance of an imported context notice. */
export interface ImportedContext {
  /** Harness it was imported from, e.g. "omp". */
  source: string;
  /** Its author there: "developer" (harness reminder), "agent", or an extension message type such as "irc:incoming". */
  speaker: string;
}

export type Item =
  | UserMessageItem
  | AssistantMessageItem
  | ReasoningItem
  | ToolCallItem
  | ApprovalRequestItem
  | QuestionRequestItem
  | PlanProposalItem
  | ModelRequestItem
  | NoticeItem;

export type ItemKind = Item["kind"];

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export type ItemDelta =
  | { type: "text"; text: string }
  | { type: "tool_status"; status: ToolStatus; title?: string }
  | { type: "tool_content"; content: ToolContent };

// ---------- Artifacts ----------
/**
 * One published version of an Apollo artifact: a self-contained HTML page an agent published with the `artifact` tool,
 * stored by the core under its blobs directory and viewed by the owner in a sandbox (no network, opaque origin).
 * Artifacts belong to the chat the owner works in: one an agent publishes belongs to the root chat of its agent tree.
 */
export interface ArtifactVersion {
  /** Stable across versions, e.g. "art_…". */
  id: string;
  /** The owning (root) chat. */
  threadId: ThreadId;
  /** The chat whose agent published this version (the owning chat itself, or one of its agents). */
  publishedBy: ThreadId;
  title: string;
  /** 1, 2, … per id. */
  version: number;
  /** UTF-8 size of the stored HTML. */
  bytes: number;
  /** SHA-256 hex of the stored HTML. */
  sha256: string;
  /** ISO time of publication. */
  at: string;
  /** Source file as the agent named it on its execution connection. */
  path: string;
  /**
   * http(s) and protocol-relative URLs the page references (at most 20). The viewer blocks every network load, so these
   * do not load; clients show a warning when it is non-empty.
   */
  external: string[];
}

/** An artifact with every version, newest last. */
export interface ArtifactSummary {
  id: string;
  threadId: ThreadId;
  /** The newest version's title. */
  title: string;
  versions: ArtifactVersion[];
}

// ---------- Events ----------
export interface BackgroundJob {
  id: string;
  pluginId: string;
  key: string;
  homeThreadId: ThreadId;
  childThreadId: ThreadId;
  turnId: TurnId | null;
  status: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";
  summary: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

/**
 * A background command job (`command_start`) as clients see it: display fields only. Never the command text beyond
 * its bounded label, env values, log output, the job directory or process ids. `cancelling`: a cancel was asked for and
 * has not settled. Older cores never send it; older clients ignore the `command_job/updated` event.
 */
export type CommandJobStatus_v1 = "starting" | "running" | "cancelling" | "exited" | "cancelled" | "timed_out" | "failed" | "unknown";
export interface CommandJobSummary_v1 {
  id: string;
  /** The chat that started it. */
  threadId: ThreadId;
  /** First line of the command, or `<interpreter> script [args]`, at most 200 characters. */
  label: string;
  kind: "command" | "script";
  status: CommandJobStatus_v1;
  /** The connection it runs on (may differ from the chat's own). */
  connectionId: ConnectionId;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
  timeoutMs: number;
  exitCode: number | null;
  /** The last cancel's answer from the connection, e.g. `terminated`, or `unverified` (nothing was signalled). */
  cancelResult: string | null;
  /** Why it failed, was cancelled, or has an unknown outcome; bounded. */
  reason: string | null;
}

/** Shared owner read state. Cursors refer to durable event sequences, never device clocks. */
export interface ThreadActivity {
  threadId: ThreadId;
  readSeq: number;
  replySeq: number;
  status: "completed" | "error" | null;
}

export type ApolloEvent =
  | { type: "background/updated"; job: BackgroundJob }
  | { type: "thread/created"; thread: Thread }
  | { type: "thread/updated"; thread: Thread }
  | { type: "thread/deleted"; threadId: ThreadId }
  | { type: "thread/read"; threadId: ThreadId; throughSeq: number }
  | { type: "turn/started"; turn: Turn }
  | { type: "turn/checkpoint"; threadId: ThreadId; turnId: TurnId; checkpoint: TurnCheckpoint }
  | { type: "turn/ended"; turn: Turn }
  /** Main agent reached an owner boundary after all automatic continuation decisions. */
  | { type: "run/settled"; turn: Turn; needsInput: boolean; alert?: AlertTarget }
  | { type: "item/started"; item: Item }
  | { type: "item/delta"; threadId: ThreadId; itemId: ItemId; delta: ItemDelta }
  | { type: "item/completed"; item: Item }
  | { type: "approval/requested"; request: ApprovalRequestItem; alert?: AlertTarget }
  | { type: "approval/resolved"; threadId: ThreadId; requestId: RequestId; decision: ApprovalDecision }
  | { type: "question/requested"; request: QuestionRequestItem; alert?: AlertTarget }
  /** `answer` null: the question expired unanswered. */
  /** `answers`: the ticked options, in option order, for an answered `multiple` question. */
  | { type: "question/answered"; threadId: ThreadId; requestId: RequestId; answer: string | null; answers?: string[] }
  | { type: "connections/changed" }
  /** A version of an artifact was published (`artifact` tool). Stored in the owning chat's log; the HTML is not in it. */
  | ({ type: "artifact/published" } & ArtifactVersion)
  /**
   * The core's own update state changed (staged release, blockers, applying, error). Not tied to a thread. Live-only:
   * broadcast to connected clients but never stored, so replay never returns it and its `seq` is the log head (not a
   * new position). On (re)connect, call `update/status` for the current state.
   */
  | { type: "update/changed"; status: CoreUpdateStatus }
  /**
   * A background command job started, changed status or ended (also when the restart reconciliation settles one).
   * Live-only like `update/changed`: never stored, `seq` is the log head. On (re)connect call `command_jobs/list`.
   */
  | { type: "command_job/updated"; job: CommandJobSummary_v1 };

/**
 * `update/status` and `update/changed`: the core release this process runs and the newest staged, canaried release
 * newer than it. A staged release installs on its own once nothing blocks it; `blockedBy` says what it waits for.
 */
export interface CoreUpdateStatus {
  /** Release id the core runs, or "development" outside a release directory. */
  current: string;
  /** Newest staged release with a canary-ok marker and a complete release directory; null when none is newer. */
  staged: string | null;
  /** A cutover was started; it stays true until this process exits (or the cutover gives up before restarting). */
  applying: boolean;
  /**
   * Human-readable reasons the automatic install is waiting, e.g. `"Harness Edits" is working`. Only what the core can
   * see: an install also ends open terminal sessions and window-view streams, which are never listed here.
   */
  blockedBy: string[];
  /** The last install attempt's failure, or null. */
  error: string | null;
}

export interface EventEnvelope {
  seq: number;
  threadId: ThreadId | null;
  at: string;
  event: ApolloEvent;
}

// ---------- Connections (generic; contributed by runner plugins) ----------
export type ConnectionKind = "local" | "ssh";

export interface Connection {
  id: ConnectionId;
  kind: ConnectionKind;
  /** User-chosen display name. The core never invents labels. */
  name: string;
  /** Kind-specific, non-secret settings (e.g. host/user/port for ssh). */
  settings: Record<string, unknown>;
  health: "unknown" | "ok" | "error";
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number | null;
  detail: string;
}

// ---------- Models ----------
export interface ModelInfo {
  /** Advertised input modalities. Missing/empty means unknown, not text-only; never inferred from model names. */
  inputModalities?: string[];
  id: string;
  provider: string;
  contextWindow: number | null;
  /** Real provider-supported effort settings; undefined or empty means no manual thinking selector. */
  thinkingLevels?: Exclude<ThinkingLevel, "auto">[];
  /** The model decides how much to think when no effort is sent (Claude adaptive thinking): Auto uses that. */
  adaptiveThinking?: boolean;
  /** The provider runtime's own name for the model (e.g. "Opus 5.5"), when it reports one. */
  displayName?: string;
  /** The heading for `provider` when clients have no name of their own for it: a custom API's name, as the owner typed it. */
  providerName?: string;
  /**
   * Largest request text the provider accepts, in characters, when it enforces one apart from the token window (Codex
   * refuses turn input over 1 048 576). Compaction keeps every summarizer request within it; undefined means none known.
   */
  maxInputChars?: number;
  /**
   * What the bundled models.dev catalog knows about this model, beside what the provider reported (which always wins:
   * clients read `displayName`, `contextWindow` and `inputModalities` first). Older cores omit it; older clients ignore it.
   */
  catalog_v1?: ModelCatalogInfo;
}

/** One model's entry in the bundled models.dev snapshot (MIT, https://models.dev). Prices are USD per million tokens. */
export interface ModelCatalogInfo {
  /** models.dev provider id the entry came from, e.g. "groq" or "abliteration-ai"; a custom API's own id when its own model list stated these facts. */
  provider: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputPerMTok?: number;
  outputPerMTok?: number;
  /** Cache-hit input, USD per million tokens, when the host publishes it (Refuseless `cached_input_per_m`). */
  cachedInputPerMTok?: number;
  reasoning?: boolean;
  vision?: boolean;
  tools?: boolean;
  openWeights?: boolean;
  /** YYYY-MM-DD or YYYY-MM. */
  releaseDate?: string;
}

/**
 * A provider mark reduced to plain shapes: absolute M/L/C/Z path data with transforms applied, and solid colours or
 * `currentColor`. It carries no markup, so a client draws it as paths (SVG elements on the web, SwiftUI Path on iOS).
 */
export interface ProviderGlyph {
  viewBox: [number, number, number, number];
  paths: { d: string; fill?: string; evenOdd?: boolean; opacity?: number; stroke?: string; strokeWidth?: number }[];
}

/** How a provider's mark was found: Apollo's own vendored marks, the models.dev catalog, the site's icon, or the owner's upload. */
export type ProviderLogoSource = "apollo" | "models.dev" | "favicon" | "custom";

/** `glyph` or `image` (PNG, JPEG, GIF, WebP or ICO bytes, at most 256 KiB). A provider with neither gets a monogram on the client. */
export interface ProviderLogo {
  provider: string;
  source: ProviderLogoSource;
  glyph?: ProviderGlyph;
  image?: { mimeType: string; dataBase64: string };
  /** Changes when the mark changes, so a client can keep its copy. */
  version: string;
}

/** Owner-only provider account state; OAuth credentials never cross the client RPC boundary. */
export interface ProviderAuthState {
  phase: "signed_out" | "pending" | "connected" | "needs_reauth" | "unavailable" | "error";
  account: { label: string | null; plan: string | null } | null;
  flow: { id: string; url: string; mode: "device" | "code"; userCode: string | null; expiresAt: number } | null;
  message: string | null;
}

// ---------- Plugins / panels ----------
/** Where a plugin came from. core: built into the core; bundled: shipped in Apollo's plugins/ folder; owner: the owner added it (a plugin path in config, or installed in the app). */
export type PluginOrigin_v1 = "core" | "bundled" | "owner";

export interface PluginSummary {
  id: string;
  version: string;
  state: "active" | "disabled" | "error";
  error: string | null;
  panels: PanelContribution[];
  /** Host capabilities the manifest asks for; empty when the manifest is unreadable. */
  permissions: string[];
  /** JSON Schema of the plugin's `pluginSettings` entry, for a settings form. */
  settingsSchema: Record<string, unknown> | null;
  /** Secret names the plugin receives (`plugins/secret/set`); present only with the `secrets` permission. */
  secretRefs?: string[];
  /** The manifest's display name; absent, show the id. */
  title?: string;
  /** Well-known roles it serves (`owner-auth`, `event-sink`, `restart-guard`); clients ask for these, never an id. */
  capabilities?: string[];
  /** Built into the core (no plugin folder or process): clients show "Built in". It can still be disabled. Absent: an ordinary plugin. */
  builtin?: true;
  /** Where it came from (`PluginOrigin_v1`); Connectors lists only `owner` plugins plus any failing one. Absent: unknown (an older core). */
  origin_v1?: PluginOrigin_v1;
  /**
   * A saved change (settings, key, enable/disable) has not reached this plugin yet: it restarts with it as soon as the
   * chat using it finishes its current call. Other chats are never held for it. Absent: nothing waiting.
   */
  pendingChange?: true;
}

/** The owner sign-in a core offers, from `GET /auth/provider` (unauthenticated; 404 when there is none). */
export interface SignInProvider {
  name: string;
  issuer: string;
  scope: string;
  /** Registered public client ids by client kind (`desktop`, `ios`, `web`, `cli`). */
  clients: Record<string, string>;
  /** True when the core runs the browser sign-in itself (`/auth/start`). */
  web: boolean;
}

/** A plugin secret's status; its value never leaves the core. `app`: saved in Settings (wins), `env`: the core's environment. */
export interface PluginSecretInfo {
  name: string;
  configured: boolean;
  source: "app" | "env" | null;
}

/** `plugins/inspect`: what a local plugin folder asks for, shown before the owner trusts it. */
export interface PluginManifestInfo {
  id: string;
  version: string;
  /** Absolute plugin folder. */
  path: string;
  permissions: string[];
  /** Env var names the plugin receives when it has the `secrets` permission. */
  secretRefs: string[];
  settingsSchema: Record<string, unknown> | null;
  tools: string[];
  providers: string[];
  /** A plugin with this id is already loaded (bundled or installed). */
  installed: boolean;
}

/** One picture an agent produced: a stored attachment, or a local file its message showed by path. */
export interface RedzonePicture {
  id: string;
  agentId: ThreadId;
  agentName: string;
  caption: string;
  name: string;
  at: string;
  attachment?: AttachmentInfo;
  path?: string;
}

export interface RedzoneContent {
  /** Changes when the agent has something new to show. */
  id: string;
  kind: "picture" | "diff" | "terminal" | "message";
  caption: string;
  picture?: RedzonePicture;
  heading?: string;
  lines?: { kind: "plain" | "add" | "del" | "err"; text: string }[];
}

export interface RedzoneAgent {
  id: ThreadId;
  name: string;
  title: string;
  status: "running" | "waiting" | "paused" | "blocked" | "failed" | "done" | "stopped" | "idle";
  activity: string;
  needs: "question" | "approval" | null;
  /** This turn's checklist; null without one. */
  done: number | null;
  total: number | null;
  startedAt: string;
  endedAt: string | null;
  content: RedzoneContent | null;
  /** The repository branch this agent is on, when the lanes could match one. */
  branch?: string;
  /** The model id running this agent, when known. */
  model?: string;
  /** The owner-configured model role this agent ran on, if any. */
  role?: string | null;
}

/** One branch of the project's repository, as the Redzone lanes strip shows it: who is on it and how far it has moved. */
export interface RedzoneLane {
  branch: string;
  /** Short head sha. */
  head: string;
  subject: string;
  /** Committer date, ISO 8601. */
  when: string;
  /** Commits over the base and behind it; null when uncounted. */
  ahead: number | null;
  behind: number | null;
  /** Files the branch changes over the base; null until counted. */
  files: number | null;
  /** The agent working on it, when one could be matched (by worktree, task id or name). */
  agentId: ThreadId | null;
  agentName: string | null;
  /** The head changed since the previous read: the lane just moved. */
  moved: boolean;
  /** This branch is the base the others are compared with. */
  base: boolean;
}
export interface RedzoneLanes {
  /** Where the branches were read: the chat's project or the repository chosen in the Source tab. */
  repo: string;
  base: string | null;
  lanes: RedzoneLane[];
  /** Changes when any lane's head changes or a count arrives; the client sends it back as knownLanes. */
  epoch: number;
  /** Why no lanes could be read, when that is the case. */
  error: string | null;
}

export interface RedzoneFeed {
  version: number;
  agents: RedzoneAgent[];
  highlights: RedzonePicture[];
  /** Present when the request named a repository: the branches agents move on. */
  lanes?: RedzoneLanes;
}

export interface PanelContribution {
  id: string;
  title: string;
  /** Known panel kinds the clients can render. */
  kind: "connections" | "memory" | "custom";
}

export interface AttachmentInfo { id: string; name: string; mimeType: string; size: number }
/** What upload analysis learnt about a video attachment (`attachment/finish`). */
export interface AttachmentVideoSummary { durationSeconds: number | null; width: number | null; height: number | null; codec: string | null; frames: number; note?: string }
export interface SkillInfo { name: string; description: string; source: string; enabled: boolean }
export interface RuleInfo { name: string; source: string; sticky: boolean; enabled: boolean }
export interface ToolInfo { name: string; description: string; tier: ToolTier; pluginId: string; enabled: boolean }
export interface McpServerInfo {
  name: string;
  transport: "stdio" | "http" | "sse";
  state: "ready" | "disabled" | "error";
  error: string | null;
  /** Present for servers whose config has `auth.type: "oauth"`: the owner's sign-in state (plugin/mcp-bridge/oauth/*). Signing in never changes `enabled`. */
  auth?: { type: "oauth"; phase: ProviderAuthState["phase"]; message: string | null };
}
export interface ImportReport { skills: number; rules: number; mcpServers: number; unsupported: string[]; changed: boolean }
/** An owner-assigned model for one kind of work (like OMP's modelRoles). An agent may also name a model in its task call. */
export interface ModelRole {
  /** Lowercase id agents pass as task.role, e.g. fast_scout. */
  name: string;
  /** What the role is for, shown to agents choosing one. */
  description: string;
  /** `<provider>/<model>`, or null while unassigned (an unassigned role is not offered). */
  model: string | null;
  thinking: ThinkingLevel;
  /** Tried in order when the role's model fails before any output, like a chat's fallback models. Omitted means none. */
  fallbacks?: FallbackChain;
}

export interface HarnessSettings {
  defaultModel: string | null;
  /** Always sent by current cores; older cores omit it. */
  modelRoles_v1?: ModelRole[];
  /** Role a task call without one runs on; null or omitted: the child keeps the parent's model. */
  defaultAgentRole_v1?: string | null;
  defaultMode: ThreadMode;
  defaultAutonomy: Autonomy;
  toolPolicy: Record<string, "allow" | "ask" | "deny">;
  /** The owner's gates: commands that ask at every access level (Full access included). Absent from older cores. */
  askBefore_v1?: AskRule[];
  memoryEnabled: boolean;
  disabledSkills: string[];
  disabledRules: string[];
  disabledPlugins: string[];
  pluginSettings: Record<string, Record<string, unknown>>;
  notificationsEnabled: boolean;
  /**
   * What ran out of room is summarized once the chat's context reaches this fraction of the model's window
   * (0.2–0.9; default 0.5). Lower keeps every request smaller and cheaper; higher keeps more history word for word.
   */
  compactionThreshold_v1?: number;
  /** Unsummarized context kept at the end, in tokens (0–200000; default 20000), so the summary never swallows the newest rounds. */
  compactionKeepRecent_v1?: number;
  /** Summarize long chats after a turn while nobody is using them (default true), so the next message starts small. */
  compactionIdle_v1?: boolean;
  /**
   * Fully local (default false): chats on a local model use no cloud service. No cloud helper for titles,
   * summaries or stop checks, no memory saving, no cloud fallback or image helper, no advisor, no other connections and
   * no phone alerts. Summaries then run on the chat's own model. Tools still run on the chat's own connection.
   */
  localOnly_v1?: boolean;
}

// ---------- Desk: session worktrees, rewind, commands, instruction files ----------

/** `Thread.worktree_v1`: a session's own Git worktree, made from the checkout's state at creation (git-workspaces session isolation). */
export interface SessionWorktree_v1 {
  /** Names the branch `apollo/session-<id>` and the refs under `refs/apollo/sessions/<id>/`. */
  id: string;
  branch: string;
  /** Absolute worktree folder on the thread's connection (Git's spelling). */
  worktree: string;
  /** The checkout's repository top, where apply writes. */
  repoRoot: string;
  /** The session's project folder before the worktree (the checkout or a folder inside it); `thread/worktree/remove` returns to it. */
  checkoutRoot: string;
  baseHead: string;
  baseTree: string;
  /** Owner changes carried in (tracked edits, staged, deletions, allowed untracked files). */
  carried: number;
  /** Untracked owner files not carried (secret-looking files, dependency folders), first 50. */
  excluded: { path: string; reason: string }[];
  excludedCount: number;
  /** Ignored owner paths (collapsed per folder) not carried: dependencies are not installed in the worktree. */
  ignoredCount: number;
  createdAt: string;
  /** The last apply still in place: its result tree, when and how many files it wrote. Null: nothing applied (or undone). */
  applied: { resultTree: string; at: string; files: number } | null;
}

/** One file of a session worktree preview. `parent`: unchanged (checkout still at base), drifted (owner changed it: a conflict), same (checkout already has it). */
export interface WorktreeFile_v1 {
  path: string;
  change: "added" | "modified" | "deleted";
  parent: "unchanged" | "drifted" | "same";
}

/** `thread/worktree/preview`: what apply would write into the checkout now. Writes only Git objects and refs, never the checkout. */
export interface WorktreePreview_v1 {
  worktree: SessionWorktree_v1;
  /** Pass to `thread/worktree/apply`; apply refuses when the worktree changed after this preview. */
  resultTree: string;
  /** ready: nothing applied; applied: the last apply is in place; applying/undoing: one was interrupted (undo first). */
  state: "ready" | "applying" | "applied" | "undoing" | "discarded";
  files: WorktreeFile_v1[];
  /** Paths the owner changed in the checkout since base that the session also changed. */
  conflicts: string[];
  /** Untracked files in the worktree left out of the result (secret-looking or dependency folders). */
  excluded: { path: string; reason: string }[];
  /** The session committed on its branch; apply uses its working tree, never the commits. */
  sessionCommits: boolean;
  /** Why apply would refuse now; empty when it can apply. */
  blocked: string[];
  /** Facts that do not block (e.g. the checkout's HEAD moved since base). */
  notes: string[];
  /** `git diff --stat` of base → result, bounded. */
  stat: string;
}

/** `thread/worktree/status`: the preview in counts, for the activity panel. `unapplied`: work removal would drop. */
export interface WorktreeStatus_v1 {
  worktree: SessionWorktree_v1;
  state: WorktreePreview_v1["state"];
  files: number;
  added: number;
  modified: number;
  deleted: number;
  conflicts: string[];
  blocked: string[];
  notes: string[];
  unapplied: boolean;
}

/** `Thread.lastRewind_v1` and `thread/rewind/list`: one rewind of a session. */
export interface RewindSummary_v1 {
  id: string;
  at: string;
  mode: RewindMode_v1;
  /** The user message rewound to (removed from the conversation for "both" and "conversation"). */
  itemId: ItemId;
  /** First 200 characters of its text. */
  preview: string;
  turnsRemoved: number;
  /** The code rewind's pre-rewind snapshot (a Git tree; also kept under refs/apollo/checkpoints/<thread>/backup-…). */
  backupTree: string | null;
  /** Undone with `thread/rewind/undo` (in place, or recovered as a fork: `recoveredAs`). */
  undoneAt: string | null;
  recoveredAs?: ThreadId;
}

/** both: code and conversation; conversation: the chat only; code: the files only (per-turn checkpoint). */
export type RewindMode_v1 = "both" | "conversation" | "code";

/** `thread/rewind/preview`: what a rewind to `itemId` would do. Nothing changes. */
export interface RewindPreview_v1 {
  itemId: ItemId;
  turnId: TurnId;
  turnIndex: number;
  text: string;
  attachments: AttachmentInfo[];
  /** Turns from this message on, removed by a conversation rewind. */
  turnsRemoved: number;
  itemsRemoved: number;
  /** Whether "both"/"code" can restore files, and if not, why in plain words. `files`: what restoring would change. */
  code: { available: true; tree: string; files: CheckpointDiffFile[] } | { available: false; reason: string };
}

/** Where a command comes from. Apollo's own beat Claude Code's on a name clash, project beats personal. */
export type CommandSource_v1 = "project" | "personal" | "claude-project" | "claude-personal";

/** A reusable prompt kept as a Markdown file. Name `a:b` comes from `a/b.md` (subfolders are namespaces). */
export interface CommandInfo_v1 {
  name: string;
  description: string | null;
  argumentHint: string | null;
  source: CommandSource_v1;
  /** Absolute file path; `location` says on which machine. */
  path: string;
  /** thread: the thread's connection (project and Claude Code commands); core: the core host's Apollo home (personal). */
  location: "thread" | "core";
  /** Claude Code commands are read here, not saved: save an Apollo command of the same name to override one. */
  editable: boolean;
  /** Frontmatter keys and features in the file that Apollo does not apply (e.g. model, allowed-tools, shell lines). */
  unsupported: string[];
}

/** `UserMessageItem.command_v1`: the command a message was expanded from. */
export interface SentCommand_v1 {
  name: string;
  arguments: string;
  source: CommandSource_v1;
}

/** One instruction file a thread's agent reads, in prompt order (outermost first; the later file wins a conflict). */
export interface InstructionFile_v1 {
  path: string;
  /** project: the project folder; ancestor: a folder above it; import: pulled in by an `@path` line; user: the owner's imported user-level file. */
  scope: "project" | "ancestor" | "import" | "user";
  /** apollo: AGENTS.md, .omp/AGENTS.md, .omp/RULES.md (and user files); claude: CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md read for compatibility. */
  kind: "apollo" | "claude";
  /** File size in bytes (null when unknown). */
  size: number | null;
  /** Characters of it in the prompt. */
  chars: number;
  truncated: boolean;
  /** False when skipped: `reason` says why (duplicate of `duplicateOf`, empty, budget, unreadable). */
  loaded: boolean;
  reason?: "duplicate" | "empty" | "budget" | "error";
  duplicateOf?: string;
  /** thread: the thread's connection; core: the core host. */
  location: "thread" | "core";
  /** False for Claude Code's files (`kind: "claude"`, read for compatibility only) and user-level copies. */
  editable: boolean;
  /** Why `editable` is false, in plain words for the owner. Absent on editable files (and from older cores). */
  readOnlyReason_v1?: string;
}

// ---------- RPC ----------
/** Which Apollo client opened a session. `cli`: the terminal client (`cli/`), a native process like the desktop app. */
export type ClientApp_v1 = "desktop" | "web" | "ios" | "cli";
/** Which device a run/settled or request event should alert (core alerts.ts); absent means no alert. */
export type AlertTarget = "phone" | "desktop" | "both";
export type ClientOs_v1 = "windows" | "macos" | "linux" | "ios";

/**
 * What a client says about itself at `hello`. The desktop app reads `os` and `hostname` in its main process, and the
 * terminal client (`cli`) reads them from its own process; the iPhone app sends `ios`; a browser sends only
 * `app: "web"`, since its user agent is no evidence of its machine.
 */
export interface ClientInfo_v1 {
  app: ClientApp_v1;
  os?: ClientOs_v1;
  hostname?: string;
  version?: string;
  /** IANA time zone the client's device is set to (e.g. America/Chicago), so agents give times in the owner's zone. */
  timeZone?: string;
}

/** A session the core knows, for `client/list`; `self` marks the caller's own. Process memory only. */
export interface ConnectedClient_v1 {
  sessionId: string;
  app: ClientApp_v1 | "unknown";
  os: ClientOs_v1 | null;
  hostname: string | null;
  version: string | null;
  /** Direct loopback socket to the core with no proxy headers. */
  loopback: boolean;
  connected: boolean;
  connectedAt: string;
  /** When this session last sent a thread a message (prompt, steer or queued). */
  lastActiveAt: string | null;
  lastThreadId: ThreadId | null;
  self?: true;
}

/**
 * `client/newWork`: where new work from the calling client defaults. The core decides it from that session's own hello
 * (only the desktop app and the terminal client report a hostname) and the hostname a command run through each configured connection returned.
 * A UI default only: it grants nothing, an explicit owner choice wins, and existing chats never move.
 */
export type NewWorkTarget =
  | { status: "matched"; hostname: string; connectionId: ConnectionId; connectionName: string }
  /** Several connections reach this machine; the core does not pick one. */
  | { status: "ambiguous"; hostname: string; connections: { id: ConnectionId; name: string }[] }
  /** No verified connection reaches this machine; `unverified` are those whose check failed or is still running. */
  | { status: "unmatched"; hostname: string; unverified: { id: ConnectionId; name: string; error: string }[] }
  /** A browser, the iPhone app, or a desktop app that did not report its hostname: its machine is unknown. */
  | { status: "unknown"; app: ClientApp_v1 | "unknown" };

export interface ServerInfo {
  serverVersion: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  plugins: PluginSummary[];
  /** Highest durable seq at the time of the call. */
  seq: number;
}

export interface ThreadSnapshot {
  thread: Thread;
  turns: Turn[];
  items: Item[];
  pendingApprovals: ApprovalRequestItem[];
  /** Questions still waiting for an answer; older cores omit it (treat as empty). */
  pendingQuestions?: QuestionRequestItem[];
  /** Attach with `subscribe { after: seq }` for a gap-free stream. */
  seq: number;
  /** Present only when `thread/get` was asked for a window (`turnLimit_v1`); absent means every item is here. */
  history_v1?: SnapshotHistory_v1;
}

/**
 * Which part of a chat a windowed `thread/get` returned. Items belong to their turn's page; an item whose turn is not
 * in `turns` stays with the item before it. Running turns, their open approvals and questions and the newest undecided
 * plan are always inside the latest page, so live events only ever change items a client has.
 */
export interface SnapshotHistory_v1 {
  /** Nothing older than this reply exists. */
  complete: boolean;
  /** Lowest turn index in this reply: `thread/get { beforeTurnIndex_v1 }` with it returns the page before. Null when complete. */
  beforeTurnIndex: number | null;
  /** Turns older than this reply. */
  olderTurns: number;
  /** The chat's newest plan proposal, loaded or not. */
  latestPlanId: string | null;
}

/** The desktop update bundle the core serves: `version` is the release id, `sha256` (hex) and `size` cover the tar.gz bytes. */
export interface DesktopUpdateManifest {
  version: string;
  sha256: string;
  size: number;
}

export interface RpcMethods {
  hello: { params: { protocolVersion: number; token?: string; client?: ClientInfo_v1 }; result: ServerInfo };
  "client/list": { params: Record<string, never>; result: { clients: ConnectedClient_v1[] } };
  "client/newWork": { params: Record<string, never>; result: { target: NewWorkTarget } };
  subscribe: {
    params: {
      after: number;
      threadId?: ThreadId;
      /** Leave `item/started`, `item/completed` and `item/delta` out of the catch-up replay (a client that reloads
       * transcripts with `thread/get` after reconnecting). Live events after the attach are all sent. */
      omitItemReplay_v1?: boolean;
    };
    result: { seq: number };
  };
  "events/replay": {
    params: { after: number; threadId?: ThreadId; limit?: number };
    result: { events: EventEnvelope[]; nextAfter: number; done: boolean };
  };
  "thread/list": { params: Record<string, never>; result: { threads: Thread[] } };
  "thread/create": {
    params: {
      /** Required for Work; ignored for Chat (the core's own local connection is used). */
      connectionId?: ConnectionId;
      /** Must be null or omitted for Chat. */
      projectRoot?: string | null;
      model?: string;
      thinking?: ThinkingLevel;
      fallbackChain_v1?: FallbackChain;
      title?: string;
      /** The supplied title is a temporary first-message label. */
      autoTitle?: boolean;
      /** "chat" creates a Chat-mode thread (no project, local connection, CHAT_DEFAULT_AUTONOMY). Omitted: "work". */
      surface_v1?: ThreadSurface;
      /** true: a terminal chat, kept out of the app's list and event stream until sent over (`Thread.terminal_v1`). */
      terminal_v1?: boolean;
      /** Desk: true starts the session in its own Git worktree (as `thread/worktree/create`); no thread is made when that fails. */
      worktree_v1?: boolean;
    };
    result: { thread: Thread };
  };
  "thread/get": {
    params: {
      threadId: ThreadId;
      /** Return only the newest this-many turns (or, with `beforeTurnIndex_v1`, the this-many before it) plus `history_v1`. */
      turnLimit_v1?: number;
      /** Page of turns strictly older than this index. */
      beforeTurnIndex_v1?: number;
      /** Latest page only: reach back at least to this turn index, so a reload keeps what a client already shows. */
      fromTurnIndex_v1?: number;
    };
    result: ThreadSnapshot;
  };
  "thread/activity": { params: Record<string, never>; result: { activity: ThreadActivity[] } };
  "thread/read": { params: { threadId: ThreadId; throughSeq: number }; result: ThreadActivity };
  "thread/update": {
    params: {
      threadId: ThreadId;
      title?: string;
      model?: string;
      thinking?: ThinkingLevel;
      fallbackChain_v1?: FallbackChain;
      mode?: ThreadMode;
      autonomy?: Autonomy;
      pinned?: boolean;
      /**
       * Owner only (`unauthorized` otherwise). A finite number places a pinned chat among the pins, lower first; null
       * leaves it unordered (after the ordered pins); anything else is `invalid_params`. Given with `pinned: true` it is
       * the new pin's place; on a chat left unpinned it is dropped. Without it, pinning appends the chat after every pin
       * (a pin already there keeps its place) and unpinning clears it.
       */
      pinOrder_v1?: number | null;
      /** Vibe mode on/off; refused while in plan mode. Turning it off kills the chat's vibe workers. */
      vibe?: boolean;
      /** Advisor toggle; allowed while a turn runs. null turns it off. */
      advisor?: AdvisorSettings | null;
      /** Workspace change, only while the thread is idle; the root must be a directory on that connection, null is a plain chat. */
      connectionId?: ConnectionId;
      projectRoot?: string | null;
      /** Contained security engagement on/off; while on, connectionId/projectRoot changes are refused (`contained_locked`). */
      contained?: boolean;
      containedApprovals?: "mutating" | "off";
      /** null or "" clears it; at most 4000 characters. */
      containedScope?: string | null;
      /**
       * Move to Work: only "work" is accepted, and only changes a Chat thread (one-way; "chat" is refused with
       * invalid_params). Give connectionId/projectRoot in the same call to pick the workspace; history is kept.
       * A Chat thread refuses connectionId/projectRoot changes without it.
       */
      surface_v1?: "work";
      /**
       * Send a terminal chat to the app: only false is accepted (one-way). The chat it came from, its forks and its
       * agents go with it, each announced as `thread/created`. No effect on a chat already in the app.
       */
      terminal_v1?: false;
    };
    result: { thread: Thread };
  };
  /**
   * Refused with `retention_locked` while a contained chat (or a contained ancestor) is within its retention lock.
   * A session with a worktree (`worktree_v1`) is deleted only after its worktree is removed: automatically when it holds
   * nothing unapplied, otherwise refused (`invalid_params`) until the owner applies or removes it (`thread/worktree/*`).
   */
  "thread/delete": { params: { threadId: ThreadId }; result: { ok: true } };
  /** Permanently removes this chat’s local transcript/context and recreates the same thread id with its runner/model settings. Refused with `retention_locked` like thread/delete. */
  "thread/reset": { params: { threadId: ThreadId }; result: { thread: Thread } };
  /** `directive` starts an OMP-style interview turn: the agent asks one question at a time, then sets the goal or writes the plan. */
  "thread/prompt": { params: { threadId: ThreadId; text: string; attachmentIds?: string[]; directive?: "guided-goal" | "guided-plan" }; result: { turnId: TurnId } };
  /** Queues while a run is busy; on an idle thread it starts the turn at once (`queued` null). */
  "thread/queue/add": { params: { threadId: ThreadId; text: string; attachmentIds?: string[] }; result: { queued: QueuedMessage | null; turnId: TurnId | null } };
  "thread/queue/remove": { params: { threadId: ThreadId; queuedId: string }; result: { ok: true } };
  /** Moves a queued message into the running turn as a steer (or starts the next turn when none runs). */
  "thread/queue/steer": { params: { threadId: ThreadId; queuedId: string }; result: { itemId: string } };
  "plan/resolve": { params: { threadId: ThreadId; itemId: ItemId; decision: "approved" | "refine" | "keep_planning"; note?: string }; result: { ok: true } };
  "thread/goal": { params: { threadId: ThreadId; op: "set" | "pause" | "resume" | "drop"; objective?: string; tokenBudget?: number | null }; result: { thread: Thread } };
  /** `/autoresearch`: start (optionally with an idea; on an `autoresearch/*` branch when the repo allows), resume or stop the experiment loop. */
  "thread/autoresearch": { params: { threadId: ThreadId; op: "start" | "resume" | "stop"; text?: string }; result: { thread: Thread; notice: string | null } };
  /** A side question answered from the chat's context without adding to it. */
  "thread/btw": { params: { threadId: ThreadId; text: string }; result: { answer: string } };
  /** Git state of the chat's project folder; all null/0 outside a repo. */
  "thread/workspace": { params: { threadId: ThreadId }; result: { repositoryRoot?: string | null; worktreePath?: string | null; branch: string | null; staged: number; unstaged: number; untracked: number; pr: string | null } };
  /** Append to the current turn when it runs; if it has ended or is aborting, start the next turn instead. */
  "thread/steer": { params: { threadId: ThreadId; text: string; attachmentIds?: string[] }; result: { itemId: string } };
  /** `pressedAt`: the client's clock when Stop was pressed, ISO 8601; only logged, to show how long Stop took to arrive. */
  "thread/abort": { params: { threadId: ThreadId; pressedAt?: string }; result: { ok: true } };
  "approval/resolve": {
    params: { threadId: ThreadId; requestId: RequestId; decision: ApprovalDecision; reason?: string };
    result: { ok: true };
  };
  /**
   * Owner only. Single question: `answer` (required) is one of the options or the owner's own text, trimmed to
   * 1–8000 characters, and `answers` is refused. `multiple` question: `answers` holds distinct options of that
   * question and `answer` is optional own text; at least one must be non-empty.
   */
  "question/resolve": { params: { threadId: ThreadId; requestId: RequestId; answer?: string; answers?: string[] }; result: { ok: true } };
  "models/list": { params: Record<string, never>; result: { models: ModelInfo[]; default: string | null } };
  /**
   * Marks for the named providers (model `provider` ids, catalog ids or custom API ids), at most 400. Providers without a
   * mark are left out: the client draws a monogram. A custom API whose host matches no catalog entry gets its site's icon,
   * fetched by the core once and cached; clients never name a URL. Older cores answer `unknown rpc`.
   */
  "providers/logos": { params: { providers: string[] }; result: { logos: ProviderLogo[] } };
  /** Owner only. The owner's own mark for a custom API (`custom-…`): PNG, JPEG, GIF, WebP, ICO or SVG, at most 256 KiB. */
  "providers/logo/set": { params: { provider: string; mimeType: string; dataBase64: string }; result: { logo: ProviderLogo } };
  /** Owner only. Drops the owner's mark, so the automatic one applies again. */
  "providers/logo/reset": { params: { provider: string }; result: { logo: ProviderLogo | null } };
  "connections/list": { params: Record<string, never>; result: { connections: Connection[] } };
  "connections/create": {
    params: { kind: ConnectionKind; name: string; settings: Record<string, unknown> };
    result: { connection: Connection };
  };
  "connections/update": {
    params: { connectionId: ConnectionId; name?: string; settings?: Record<string, unknown> };
    result: { connection: Connection };
  };
  "connections/delete": { params: { connectionId: ConnectionId }; result: { ok: true } };
  "connections/test": { params: { connectionId: ConnectionId }; result: ConnectionTestResult };
  "connections/listDir": {
    params: { connectionId: ConnectionId; path: string | null };
    result: { path: string; entries: { name: string; kind: "dir" | "file"; isRepo?: boolean }[] };
  };
  /** Recall in the thread's memory scope: global plus its project, never another project's. */
  "memory/recall": {
    params: { threadId: ThreadId; query: string };
    result: { memories: { id: string; text: string; type: string; tags: string[]; date: string | null; source?: string }[] };
  };
  /** Owner only. The Apollo-wide automatic-memory policy (app chats). */
  "memory/privacy/get": { params: Record<string, never>; result: MemoryPrivacyStatus };
  /** Owner only. Turning a channel on is refused once a forget has blocked automatic retention. */
  "memory/privacy/save": { params: { patch: { automatic: { app?: boolean } } }; result: MemoryPrivacyStatus };
  /**
   * Owner only. Totals of recorded model requests. Missing token counts and prices stay unreported; nothing is estimated.
   * `range` is 24h, 7d, 30d, or all.
   */
  "usage/analytics": { params: { range: AnalyticsRange }; result: UsageAnalytics };
  /**
   * Owner only, read-only. Current provider quota windows, usable resets, credit balances (60 s cache unless `refresh` is true),
   * recent 24 h ledger limit/error rows, and 24 h / 7 d spend totals. Unreported counts stay 0 and are never estimated.
   */
  "usage/status": { params: { refresh?: boolean }; result: UsageStatus_v1 };
  /** `memory_v1`: the memory backend in use; older cores omit it. */
  "settings/get": { params: Record<string, never>; result: { settings: HarnessSettings; plugins: PluginSummary[]; skills: SkillInfo[]; rules: RuleInfo[]; tools: ToolInfo[]; mcpServers: McpServerInfo[]; memory_v1?: MemoryBackendStatus } };
  /**
   * Owner only. Plugin enablement and settings apply live: changed plugins stop, restart or start before the result.
   * A patch that changes a plugin is refused with `session_busy`, writing nothing, while any chat runs a turn or compaction.
   */
  "settings/update": { params: { patch: Partial<HarnessSettings> }; result: { settings: HarnessSettings; plugins: PluginSummary[]; memory_v1?: MemoryBackendStatus } };
  "image/key/status": { params: Record<string, never>; result: { configured: boolean } };
  /** Owner only. The provider key is never returned in any result or durable event. Enables image-generate live (`session_busy` while a turn runs). */
  "image/key/set": { params: { key: string }; result: { configured: true; settings: HarnessSettings; plugins: PluginSummary[] } };
  "claude/key/status": { params: Record<string, never>; result: { configured: boolean } };
  /** Owner only; stored privately. Never changes a chat model or enables automatic paid fallback. Enables model-anthropic live. */
  "claude/key/set": { params: { key: string }; result: { configured: true; settings: HarnessSettings; plugins: PluginSummary[] } };
  /** Owner only. Reads `<path>/apollo.plugin.json` without running anything. */
  "plugins/inspect": { params: { path: string }; result: PluginManifestInfo };
  /**
   * Owner only. Trusts a local plugin folder: `permissions` and `secretRefs` must repeat the manifest's exactly (the owner's
   * explicit grant, pinned in config; a later manifest asking for more fails to start until installed again). Persists the
   * path, enables the plugin and starts it. `session_busy` while any turn runs. Installing an installed path again re-grants and restarts it.
   */
  "plugins/install": { params: { path: string; permissions: string[]; secretRefs: string[] }; result: { settings: HarnessSettings; plugins: PluginSummary[] } };
  /** Owner only. Status of each secret the plugin receives; never a value. */
  "plugins/secrets/status": { params: { pluginId: string }; result: { secrets: PluginSecretInfo[] } };
  /**
   * Owner only, write-only. Saves a value for a declared and granted secretRef, privately on the core; it reaches only that
   * plugin, overriding the environment, and an enabled plugin restarts live (`session_busy` while any chat runs a turn).
   * Claude and image API keys go through `claude/key/set` / `image/key/set` instead.
   */
  "plugins/secret/set": { params: { pluginId: string; name: string; value: string }; result: { plugins: PluginSummary[]; secrets: PluginSecretInfo[] } };
  /** Owner only. Forgets the saved value (the environment's, if any, applies again) and restarts an enabled plugin live. */
  "plugins/secret/clear": { params: { pluginId: string; name: string }; result: { plugins: PluginSummary[]; secrets: PluginSecretInfo[] } };
  /**
   * Owner only, over a direct loopback socket only (the desktop app and its own local core). The app's account sign-in access token
   * for models shared with this account (null clears it; `expiresAt` epoch ms), held in the core's memory, never written
   * or returned. The app sends it again after each refresh and whenever the core restarts.
   */
  "bayid/token/set": { params: { token: string | null; expiresAt?: number }; result: { ok: true } };
  "profile/status": { params: Record<string, never>; result: { imported: boolean; source: string | null; lastImportedAt: string | null } };
  "profile/import": { params: { sourceDir: string; dryRun?: boolean }; result: ImportReport };
  "profile/skills": { params: Record<string, never>; result: { skills: SkillInfo[] } };
  "profile/rules": { params: Record<string, never>; result: { rules: RuleInfo[] } };
  "profile/tool-catalog": { params: Record<string, never>; result: { tools: ToolInfo[]; mcpServers: McpServerInfo[] } };
  "thread/fork": { params: { threadId: ThreadId; afterSeq?: number; throughTurnId?: TurnId }; result: { thread: Thread } };
  "thread/compact": { params: { threadId: ThreadId }; result: { summary: string; throughSeq: number } };
  "thread/checkpoint/preview": {
    params: { threadId: ThreadId; turnId?: TurnId; tree?: string };
    result: { tree: string; files: CheckpointDiffFile[] };
  };
  "thread/checkpoint/restore": {
    params: { threadId: ThreadId; turnId?: TurnId; tree?: string };
    result: { ok: true; tree: string; backupTree: string; restored: string[]; removed: string[] };
  };
  /** `failed_v1`: the agents whose latest turn failed, which their idle thread does not show. Older cores omit it. */
  "subagents/list": { params: { threadId: ThreadId }; result: { threads: Thread[]; failed_v1?: ThreadId[] } };
  /** What Redzone shows for a chat's current agents. Pass the last `version` to get `unchanged` when nothing moved. */
  "redzone/feed": { params: { threadId: ThreadId; knownVersion?: number }; result: RedzoneFeed | { version: number; unchanged: true } };
  "attachment/put": { params: { name: string; mimeType: string; dataBase64: string }; result: AttachmentInfo };
  /** Whole bytes of a text or image attachment; videos are refused (read them with `attachment/chunk-read`). */
  "attachment/get": { params: { id: string }; result: AttachmentInfo & { dataBase64: string } };
  /** Owner only. Metadata of any attachment, videos included, without its bytes. Older cores answer `unknown rpc`. */
  "attachment/info": { params: { id: string }; result: AttachmentInfo };
  /**
   * Owner only. Chunked upload for video/mp4, video/quicktime and video/webm up to 512 MiB (other types use
   * `attachment/put`, 10 MiB). Chunks of at most `chunkBytes` (4 MiB) go in order (`offset` = bytes sent so far);
   * an upload idle for 10 minutes, aborted or refused is deleted. `finish` stores the video under the same id scheme as
   * `put`, then analyses it once (the client's frames, else ffprobe facts and up to 8 ffmpeg frames, at most about
   * 60 s); `video` reports that, with `note` saying why frames are missing. Older cores answer `unknown rpc`.
   */
  "attachment/begin": { params: { name: string; mimeType: string; size: number }; result: { uploadId: string; chunkBytes: number } };
  "attachment/chunk": { params: { uploadId: string; offset: number; dataBase64: string }; result: { received: number } };
  /**
   * `frames`: still frames the client took itself (at most 8, uploaded first with `attachment/put` as JPEG, PNG or
   * WebP) with its own `durationSeconds`, `width` and `height`; the core then skips its ffmpeg frames. Without them the
   * core uses ffmpeg where it is installed.
   */
  "attachment/finish": { params: { uploadId: string; frames?: { attachmentId: string; atSeconds: number }[]; durationSeconds?: number; width?: number; height?: number }; result: AttachmentInfo & { video: AttachmentVideoSummary } };
  "attachment/abort": { params: { uploadId: string }; result: { aborted: boolean } };
  /** Owner only. Up to `length` bytes (default 1 MiB, at most 4 MiB) of any attachment from `offset`, for players. */
  "attachment/chunk-read": { params: { id: string; offset: number; length?: number }; result: { dataBase64: string } };
  /** Owner only. The chat's artifacts (its agents' included), newest published first. Older cores answer `unknown rpc`. */
  "artifact/list": { params: { threadId: ThreadId }; result: { artifacts: ArtifactSummary[] } };
  /**
   * Owner only. Unfinished (starting, running, cancelling) background command jobs: that chat's, or every chat's
   * without `threadId`. Older cores answer `unknown rpc`.
   */
  "command_jobs/list": { params: { threadId?: ThreadId }; result: { jobs: CommandJobSummary_v1[] } };
  /**
   * Owner only. Stops a job by the process identity Apollo recorded (`command_cancel`). The returned job says what
   * happened: `cancelResult` `unverified` means nothing was signalled; status `unknown` that the stop was not confirmed.
   */
  "command_jobs/cancel": { params: { threadId: ThreadId; jobId: string }; result: { job: CommandJobSummary_v1 } };
  /**
   * Owner only. One version's HTML (default: the newest) with every version's metadata. Clients render it only in a
   * sandbox with no network and no same-origin access (web: `<iframe sandbox="allow-scripts">` under a no-network
   * policy; iPhone: a WKWebView whose content rules block every load). Older cores answer `unknown rpc`.
   */
  "artifact/get": { params: { id: string; version?: number }; result: { artifact: ArtifactVersion; versions: ArtifactVersion[]; html: string } };
  /** Owner only. Read a clicked local video in bounded chunks for playback in chat. */
  /** Owner-only, bounded UTF-8 document preview from an absolute path on the host. */
  "documents/read": { params: { path: string }; result: { path: string; text: string } };
  "media/info": { params: { path: string }; result: { size: number; mimeType: string; modifiedAt: number } };
  "media/chunk": { params: { path: string; offset: number; modifiedAt: number }; result: { dataBase64: string } };
  /** Owner only. A file a reply links by absolute path on the core's computer (`host`), for download; any regular file up to 512 MiB. */
  "files/info": { params: { path: string }; result: { path: string; name: string; size: number; mimeType: string; modifiedAt: number; host: string } };
  /** Owner only. 256 KiB of that file from `offset`; refused once the file's `modifiedAt` changes. */
  "files/chunk": { params: { path: string; offset: number; modifiedAt: number }; result: { dataBase64: string } };
  /**
   * Owner only. Desktop/web dictation: speech to text on the core's computer, on-device (audio never leaves the owner's
   * machines). `reason` says in plain words why it cannot run (`available` false). iPhone dictates on the phone and does
   * not use `dictation/*`. Older cores answer `method not found`.
   */
  "dictation/status": { params: Record<string, never>; result: DictationStatus_v1 };
  /**
   * Owner only. Starts a take for this socket; a socket has one take at a time, so a new start cancels its previous one.
   * `locale` is a BCP-47 tag (default en-US); `mimeType` the recorder's container (webm/opus from Chromium). Refused with
   * `plugin_unavailable` and "Dictation unavailable: <reason>" when the engine cannot run.
   */
  "dictation/start": { params: { locale?: string; mimeType?: string }; result: { takeId: string; maxSeconds: number } };
  /**
   * Owner only. The next piece of the recording, in order from `seq` 0; answers with everything heard so far (`text`).
   * `full` is true once the take reached `maxSeconds` or its size bound: the core stopped listening and the client
   * should call `dictation/stop`. A take with no chunk for 20 s is dropped.
   */
  "dictation/chunk": { params: { takeId: string; seq: number; dataBase64: string }; result: { text: string; full: boolean } };
  /** Owner only. Ends the recording and answers with the take's final text ("" when nothing was heard). */
  "dictation/stop": { params: { takeId: string }; result: { text: string } };
  /** Owner only. Throws the take away; ok for a take that already ended. */
  "dictation/cancel": { params: { takeId: string }; result: { ok: true } };
  /** Owner only. The desktop app's update channel: the running release's web and desktop build as one tar.gz. */
  "desktop/update/manifest": { params: Record<string, never>; result: DesktopUpdateManifest };
  /** Owner only. Base64 bytes of the bundle `version` names from `offset`; refused once the core serves a different version. */
  "desktop/update/bundle": {
    params: { version: string; offset: number; limit?: number };
    result: { version: string; offset: number; size: number; dataBase64: string; done: boolean };
  };
  /** The core's staged-update state (any authed session). */
  "update/status": { params: Record<string, never>; result: CoreUpdateStatus };
  /**
   * Owner only. Installs the staged release now: restarts the core even while chats or a phone call are active.
   * Cut-off replies resume on their own after the restart. `interrupted` lists what the restart will cut off.
   * Refused with `invalid_params` when nothing is staged and `session_busy` while an install is already running.
   */
  "update/apply": { params: Record<string, never>; result: { ok: true; interrupted: string[] } };

  // ---------- Desk ----------
  /** Moves an idle session into its own worktree on branch apollo/session-<id>, carrying the checkout's uncommitted work (not untracked secret-looking files). */
  "thread/worktree/create": { params: { threadId: ThreadId }; result: { thread: Thread; worktree: SessionWorktree_v1 } };
  /** The session worktree's changes against base and conflicts with the checkout, in counts. Writes only Git objects. */
  "thread/worktree/status": { params: { threadId: ThreadId }; result: WorktreeStatus_v1 };
  /** Every changed file, the diff stat and the `resultTree` apply needs. Writes only Git objects and refs. */
  "thread/worktree/preview": { params: { threadId: ThreadId }; result: WorktreePreview_v1 };
  /** Idle sessions only. Writes the reviewed result into the checkout's working files (no commit, index or HEAD change); refuses, writing nothing, on conflicts or a changed worktree. */
  "thread/worktree/apply": { params: { threadId: ThreadId; resultTree: string }; result: { status: "applied" | "nothing_to_apply"; resultTree: string; written: string[]; skippedSame: string[]; mismatched: string[]; thread: Thread } };
  /** Idle sessions only. Puts back what the last apply wrote; refuses, restoring nothing, when any written file was edited since. */
  "thread/worktree/undo": { params: { threadId: ThreadId }; result: { restored: string[]; alreadyBefore: string[]; mismatched: string[]; thread: Thread } };
  /** Idle sessions only. Removes the worktree and returns the session to its checkout; refuses unapplied work unless `discard` (then kept under refs/apollo/sessions/<id>/discarded). */
  "thread/worktree/remove": { params: { threadId: ThreadId; discard?: boolean }; result: { worktree: string; branchDeleted: boolean; keptRefs: string[]; removedIgnored: string[]; thread: Thread } };
  /** What rewinding to just before a user message would do (`itemId` of a message that started a turn). Nothing changes. */
  "thread/rewind/preview": { params: { threadId: ThreadId; itemId: ItemId }; result: RewindPreview_v1 };
  /**
   * Idle sessions only. Goes back to just before the message: "both", "conversation" or "code". Refused, changing nothing,
   * when code cannot be restored (no checkpoint, not Git, files changed since the last turn). The conversation is
   * re-sent like `thread/reset` (thread/deleted, then thread/created and the kept turns and items, same ids); keep the
   * session open across that pair. Returns the message's text and attachments for the composer.
   */
  "thread/rewind": { params: { threadId: ThreadId; itemId: ItemId; mode: RewindMode_v1 }; result: { rewind: RewindSummary_v1; text: string; attachments: AttachmentInfo[]; thread: Thread; code: { tree: string; backupTree: string; restored: string[]; removed: string[] } | null } };
  /**
   * Idle sessions only. Undoes the newest rewind in place (code from its backup, conversation re-sent as before), refused
   * once a message was sent after it or files changed since. `asFork`: instead opens the conversation from before that
   * rewind (or any earlier one, by `rewindId`) as a new session, touching nothing else.
   */
  "thread/rewind/undo": { params: { threadId: ThreadId; rewindId?: string; asFork?: boolean }; result: { rewind: RewindSummary_v1; thread: Thread; code: { restored: string[]; removed: string[] } | null } };
  /** The session's rewinds, newest first, each recoverable as a fork. */
  "thread/rewind/list": { params: { threadId: ThreadId }; result: { rewinds: RewindSummary_v1[] } };
  /**
   * Owner only. Commands for a thread (its project and connection); without one, for `projectRoot` on `connectionId`
   * (the new-session screen's picked folder; `connectionId` alone: that computer's Claude Code personal commands too),
   * else personal commands only. `shadowed`: losers of a name clash.
   */
  "commands/list": { params: { threadId?: ThreadId; connectionId?: string; projectRoot?: string }; result: { commands: CommandInfo_v1[]; shadowed: CommandInfo_v1[]; errors: { path: string; error: string }[] } };
  /**
   * Owner only. One command with its body (after frontmatter) and the whole file: the one that wins `name`, or with
   * `source` the one from that source (a shadowed command). Scope as `commands/list`.
   */
  "commands/get": { params: { threadId?: ThreadId; connectionId?: string; projectRoot?: string; name: string; source?: CommandSource_v1 }; result: { command: CommandInfo_v1; body: string; raw: string } };
  /** Owner only. Creates or replaces an Apollo command; `previousName` renames (the old file is removed). Project scope needs a thread with a project. */
  "commands/save": { params: { threadId?: ThreadId; scope: "project" | "personal"; name: string; body: string; description?: string; argumentHint?: string; previousName?: string }; result: { command: CommandInfo_v1 } };
  /** Owner only. Deletes an Apollo command file (Claude Code's are never deleted here). */
  "commands/delete": { params: { threadId?: ThreadId; scope: "project" | "personal"; name: string }; result: { ok: true; path: string } };
  /**
   * Expands a command in core ($ARGUMENTS, $1…$9) and sends it like `thread/queue/add`: starts a turn on an idle
   * session, else queues it. The message carries `command_v1`. Attachments need the owner like `thread/prompt`.
   */
  "thread/command/run": { params: { threadId: ThreadId; name: string; arguments?: string; attachmentIds?: string[] }; result: { turnId: TurnId | null; queued: QueuedMessage | null; text: string } };
  /** Owner only. The instruction files in the thread's context, as the next turn will load them. */
  "instructions/list": { params: { threadId: ThreadId }; result: { files: InstructionFile_v1[]; budgetChars: number; usedChars: number } };
  /** Owner only. One listed instruction file (or the project's AGENTS.md, even before it exists: `exists` false). */
  "instructions/read": { params: { threadId: ThreadId; path?: string }; result: { path: string; text: string; exists: boolean; truncated: boolean } };
  /** Owner only. Saves a listed editable project instruction file (never Claude Code's), or creates the project's AGENTS.md (default `path`). Applies from the next turn. */
  "instructions/save": { params: { threadId: ThreadId; path?: string; text: string }; result: { path: string; created: boolean; size: number; note: string } };

  /** Plugin-defined RPC: method is `plugin/<pluginId>/<name>`. */
  [method: `plugin/${string}`]: { params: unknown; result: unknown };
}

/** `dictation/status`: whether the core can transcribe speech, and why not. */
export interface DictationStatus_v1 {
  available: boolean;
  /** Plain words, e.g. "this computer isn't a Mac with on-device speech"; null when available. */
  reason: string | null;
  /** The longest take the core keeps listening to. */
  maxSeconds: number;
}

export interface UsageStatusWindow_v1 {
  id: string;
  label: string;
  scope?: string;
  usedFraction: number;
  status: "ok" | "exhausted";
  resetsAt?: number;
}

export interface UsageStatusReset_v1 {
  id: string;
  label: string;
  usable: number;
}

export interface UsageStatusProvider_v1 {
  provider: string;
  plan: string | null;
  windows: UsageStatusWindow_v1[];
  resets: UsageStatusReset_v1[];
  /** `spentUsd`: what the provider says this key has spent in total, when it reports that. */
  balance: { usd?: number; spentUsd?: number; label: string } | null;
  error: string | null;
}

export interface UsageStatusLimit_v1 {
  provider: string;
  kind: "quota" | "auth" | "error";
  message: string;
  resetsAt: number | null;
  at: string;
}

export interface UsageStatusSpend_v1 {
  provider: string;
  window: "24h" | "7d";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  modelCalls: number;
}

export interface UsageStatus_v1 {
  fetchedAt: number;
  providers: UsageStatusProvider_v1[];
  limits: UsageStatusLimit_v1[];
  spend: UsageStatusSpend_v1[];
}

export type RpcMethodName = keyof RpcMethods & string;

/** Machine-readable error codes carried in JSON-RPC `error.data.code`. */
export type RpcErrorCode =
  | "unauthorized"
  | "not_found"
  | "stale_cursor"
  | "history_gap"
  | "session_busy"
  | "request_expired"
  | "invalid_params"
  | "plugin_unavailable"
  /** A contained chat's connection or project cannot change until containment is turned off. */
  | "contained_locked"
  /** A contained chat's history cannot be deleted or cleared until its retention lock ends. */
  | "retention_locked"
  | "internal";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: "event";
  params: EventEnvelope;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: { code: RpcErrorCode; [k: string]: unknown } };
}
