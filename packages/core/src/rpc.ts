import { randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { commandTargetFor, loadManifest, type SignInContribution } from "@apollo/plugin-sdk";
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";
import { WebSocketServer, WebSocket } from "ws";
import { ANALYTICS_RANGES, AUTONOMY_LEVELS } from "@apollo/protocol";
import type { RedzoneFeed } from "@apollo/protocol";
import {
  PROTOCOL_VERSION,
  type Autonomy,
  type ConnectionKind,
  type EventEnvelope,
  type FallbackChain,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type HarnessSettings,
  type McpServerInfo,
  type ModelInfo,
  type ProviderLogo,
  type RpcErrorCode,
  type ServerInfo,
  type SignInProvider,
  type Thread,
  type ThinkingLevel,
  type ThreadMode,
  type ThreadSurface,
  type ToolInfo,
  CHAT_DEFAULT_AUTONOMY,
} from "@apollo/protocol";
import { parseFallbackChain, validateFallbackChain, validateModelSetting } from "./fallbacks.js";
import { advisorSettings } from "./advisor.js";
import { ASK_USER_TOOL, RUNTIME_TOOLS, TASK_TOOL, type Agent } from "./agent.js";
import type { AttachmentStore } from "./attachments.js";
import { analyzeVideo, checkClientFrames, type ClientFrames } from "./video.js";
import type { ArtifactStore } from "./artifacts.js";
import { commandJobSummary, type CommandJobs } from "./command-jobs.js";
import { assertNotRetentionLocked, containedPatch, isContained } from "./contained.js";
import { GRANTED_PLUGIN, GRANTEE_TOKEN, type GranteeToken } from "./providers/granted/index.js";
import { isChatThread } from "./chat-surface.js";
import { createWebAuth, DEFAULT_SIGN_IN_SCOPE, type VerifiedIdToken, type WebAuth, type WebAuthOptions, type WebOwner } from "./auth-web.js";
import { applySettings, harnessSettings, apiKeyConfigured, installPlugin, pluginChanges, saveApiKey, savePluginSecret, validatePatch, type ApolloConfig } from "./config.js";
import type { Connections } from "./connections.js";
import type { CoreUpdates } from "./core-update.js";
import { DEFAULT_CHUNK, type DesktopUpdates } from "./desktop-update.js";
import { isRecord } from "./guards.js";
import { readDocument } from "./documents.js";
import { localFileChunk, localFileInfo } from "./files.js";
import { readUsageStatus } from "./usage-status.js";
import { projectLabel } from "./memory.js";
import { MEMORY_TOOL } from "./memory-service.js";
import type { PluginRegistry } from "./plugins.js";
import { vibePatch } from "./vibe.js";
import { importProfile, readProfile, serviceImports, type Profile } from "./profile-import.js";
import { RpcError, type SnapshotWindow, type Store } from "./store.js";
import type { StoreReader } from "./store-reader.js";
import { forkThread } from "./sessions.js";
import { failedSubagents, redzoneFeed } from "./redzone.js";
import { readLanes } from "./redzone-lanes.js";
import { listSubagents } from "./subagents.js";
import { TODO_TOOL } from "./todo.js";
import { readWorkspace } from "./workspace.js";
import { ModelCatalog } from "./model-catalog.js";
import { MAX_LOGO_BYTES, ProviderLogos } from "./provider-logos.js";
import { routedUsage, routedUsageAccounts } from "./usage-routing.js";
import type { ClientRegistry } from "./devices.js";
import { appleEngine, Dictations, whisperPass } from "./dictation.js";
import { TerminalChats, terminalOnly } from "./terminal-chats.js";
import { coreRunner, commandRoots, deleteCommand, getCommand, listCommands, runCommand, saveCommand } from "./commands.js";
import { listInstructions, readInstruction, saveInstruction } from "./instructions.js";
import { forgetRewinds, listRewinds, previewRewind, rewind, undoRewind, type RewindDeps } from "./rewind.js";
import { applySessionWorktree, createSessionWorktree, previewSessionWorktree, releaseWorktreeForDelete, removeSessionWorktree, sessionWorktreeStatus, undoSessionWorktree, type WorktreeDeps } from "./session-worktree.js";

const MAX_PROMPT_ATTACHMENTS = 10;
const MAX_MEDIA_BYTES = 128 * 1024 * 1024;
const MEDIA_CHUNK_BYTES = 256 * 1024;
// Local videos, audio and images a reply links to by path (owner only). SVG stays out: it is a document, not a picture.
const MEDIA_TYPES: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg",
  ".opus": "audio/ogg", ".flac": "audio/flac",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

async function localVideo(path: unknown) {
  if (typeof path !== "string") throw new RpcError("invalid_params", "path must be an absolute local media path");
  if (!isAbsolute(path) || path.includes("\0")) invalid("path must be an absolute local media path");
  const mimeType = MEDIA_TYPES[extname(path).toLowerCase()];
  if (!mimeType) invalid("path must name a supported video, audio file or image");
  const info = await stat(path).catch(() => { throw new RpcError("not_found", "media file not found"); });
  if (!info.isFile() || info.size > MAX_MEDIA_BYTES) invalid("media must be a file smaller than 128 MB");
  return { size: info.size, modifiedAt: info.mtimeMs, mimeType };
}

export interface CoreContext {
  store: Store;
  /** Reads clients ask for, off the main thread (store-reader.ts); absent in tests, which read on the store. */
  reader?: StoreReader;
  plugins: PluginRegistry;
  connections: Connections;
  agent: Agent;
  attachments: AttachmentStore;
  /** Published HTML artifacts (`artifact/list`, `artifact/get`); absent in tests and cores without them. */
  artifacts?: ArtifactStore;
  /** Background command jobs (`command_jobs/list`, `command_jobs/cancel`); absent in tests and cores without them. */
  commandJobs?: CommandJobs | null;
  config: ApolloConfig;
  serverVersion: string;
  /** APOLLO_HOME; settings and the imported profile live here. */
  home: string;
  /** The desktop app's update channel; absent when this core does not serve one. */
  desktopUpdates?: DesktopUpdates;
  /** Staged core updates (`update/status`, `update/apply`); absent in tests and embedded cores. */
  coreUpdates?: CoreUpdates;
  /** Which client each session is and which one last messaged each thread (devices.ts); absent in tests that do not need it. */
  clients?: ClientRegistry;
  /** Provider marks and site icons (provider-logos.ts); made on first use from `home` when absent. */
  providerLogos?: ProviderLogos;
  /** Optional model catalog override; defaults to `plugins.modelCatalog`. */
  modelCatalog?: ModelCatalog;
  /** The sign-in token holder `bayid/token/set` fills (memory only); defaults to the core's own, which the grantee provider reads. */
  granteeToken?: GranteeToken;
  /** Desktop/web dictation (`dictation/*`); made on first use with the on-device Apple engine when absent. */
  dictation?: Dictations;
}

interface Session {
  authed: boolean;
  /** Owner may run owner-only methods: a verified sign-in owner token, or a hello over a direct loopback socket (development). */
  owner: boolean;
  /** Direct loopback socket with no proxy headers. Tailscale Serve and other reverse proxies connect from 127.0.0.1 too. */
  local: boolean;
  /** Epoch ms when a sign-in owner token or web session expires; the session must hello again after it. */
  expiresAt: number | null;
  /** Re-reads the upgrade's signed session cookie; set only when the upgrade Origin is exactly the web app origin. */
  webOwner: (() => WebOwner | null) | null;
  /** Authenticated by the web session cookie, so logout ends this socket's owner rights too. */
  viaCookie: boolean;
  /** Counts hellos; only the newest attempt may grant the identity. */
  hellos: number;
  /** This socket's entry in `ctx.clients`. */
  clientId: string | null;
  /** Said `app: "cli"` at hello: the terminal client, the only kind that lists terminal chats (terminal-chats.ts). */
  terminal?: boolean;
  send(msg: JsonRpcResponse | JsonRpcNotification): void;
  /** Sends an already-serialized JSON frame (used by event fan-out so N sockets share one JSON.stringify). */
  sendRaw?(raw: string): void;
  /** Ends the socket, so its client reconnects, says hello afresh and resubscribes from its cursor. */
  close(): void;
  unsubscribe: (() => void) | null;
  /** Set when the socket closes, so a subscribe still reading its catch-up attaches nothing. */
  closed?: boolean;
  /** The newest subscribe on this socket; an older one still reading its catch-up stops. */
  subscribing?: object;
}

const eventFrameCache = new WeakMap<EventEnvelope, string>();
function eventFrame(env: EventEnvelope): string {
  let raw = eventFrameCache.get(env);
  if (raw === undefined) {
    raw = JSON.stringify({ jsonrpc: "2.0", method: "event", params: env });
    eventFrameCache.set(env, raw);
  }
  return raw;
}

/**
 * Max unsent event bytes buffered on one client socket before core drops it so a wedged client cannot stall fan-out.
 * Replies the client asked for do not count: a large one is still on its way, not a sign the client stopped reading.
 */
const MAX_WS_BUFFERED = 8 * 1024 * 1024;

const log = (msg: string) => console.error(`[apollo:core] ${msg}`);
/** A subscribe this close to the head catches up on the main thread; a longer catch-up starts on the reader worker. */
const SUBSCRIBE_TAIL = 2000;
const terminalChatsOf = new WeakMap<object, TerminalChats>();
/** Which chats are terminal chats not yet sent to the app, remembered per store. */
function terminalChats(store: CoreContext["store"]): TerminalChats {
  let chats = terminalChatsOf.get(store);
  if (!chats) terminalChatsOf.set(store, (chats = new TerminalChats((id) => store.getThread(id))));
  return chats;
}
const now = () => new Date().toISOString();
const dictationOf = (ctx: CoreContext) => (ctx.dictation ??= new Dictations(appleEngine({ finalPass: whisperPass(ctx.home) })));

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
/** Headers a reverse proxy (Tailscale Serve, nginx, …) adds; their presence means the loopback socket is not the real peer. */
const isProxyHeader = (h: string) => h === "forwarded" || h === "via" || h === "x-real-ip" || h.startsWith("x-forwarded-") || h.startsWith("tailscale-");

/** Constant-time comparison of a hello token with the configured core token; false when either is missing. */
function tokenMatches(given: string | null, configured: string | null): boolean {
  if (given === null || configured === null) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(configured, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireOwner(s: Session): void {
  if (!s.owner) throw new RpcError("unauthorized", "owner authentication required");
}

/** Drops the identity a hello granted. */
function forget(s: Session): void {
  s.authed = false;
  s.owner = false;
  s.viaCookie = false;
  s.expiresAt = null;
}

/** May the session call methods other than hello and receive events? An expired token or session, or a web session cookie that logout (or eviction) has since invalidated, loses its identity first. */
function admitted(s: Session, ctx: CoreContext): boolean {
  if ((s.expiresAt !== null && Date.now() >= s.expiresAt) || (s.viaCookie && !s.webOwner?.())) forget(s);
  return s.authed || (ctx.config.token === null && s.local);
}

// ---------- Param guards (trust boundary) ----------
const invalid = (msg: string): never => {
  throw new RpcError("invalid_params", msg);
};
const obj = (p: unknown): Record<string, unknown> => (p === undefined ? {} : isRecord(p) ? p : invalid("params must be an object"));
const str = (p: Record<string, unknown>, k: string): string => (typeof p[k] === "string" && p[k] !== "" ? (p[k] as string) : invalid(`${k} must be a non-empty string`));
const optStr = (p: Record<string, unknown>, k: string): string | undefined => (p[k] === undefined ? undefined : str(p, k));
const cursor = (p: Record<string, unknown>, k: string): number =>
  Number.isSafeInteger(p[k]) && (p[k] as number) >= 0 ? (p[k] as number) : invalid(`${k} must be a non-negative integer`);
const settingsOf = (p: Record<string, unknown>): Record<string, unknown> => (isRecord(p.settings) ? p.settings : invalid("settings must be an object"));
function oneOf<T extends string>(p: Record<string, unknown>, k: string, values: readonly T[]): T | undefined {
  if (p[k] === undefined) return undefined;
  return values.includes(p[k] as T) ? (p[k] as T) : invalid(`${k} must be one of ${values.join(", ")}`);
}

/** `thread/get`'s optional page; without `turnLimit_v1` the whole chat is returned as before. */
export function snapshotWindow(p: Record<string, unknown>): SnapshotWindow | undefined {
  if (p.turnLimit_v1 === undefined) {
    if (p.beforeTurnIndex_v1 !== undefined || p.fromTurnIndex_v1 !== undefined) invalid("beforeTurnIndex_v1 and fromTurnIndex_v1 need turnLimit_v1");
    return undefined;
  }
  const turnLimit = cursor(p, "turnLimit_v1");
  if (turnLimit < 1 || turnLimit > 1000) invalid("turnLimit_v1 must be between 1 and 1000");
  const window: SnapshotWindow = { turnLimit };
  if (p.beforeTurnIndex_v1 !== undefined) window.beforeTurnIndex = cursor(p, "beforeTurnIndex_v1");
  if (p.fromTurnIndex_v1 !== undefined) window.fromTurnIndex = cursor(p, "fromTurnIndex_v1");
  if (window.beforeTurnIndex !== undefined && window.fromTurnIndex !== undefined) invalid("beforeTurnIndex_v1 and fromTurnIndex_v1 cannot be combined");
  return window;
}

const THINKING: readonly ThinkingLevel[] = ["auto", "none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

/** `thread/prompt`, `thread/steer` and `thread/queue/add` input. Attachment ids read blobs into the model, so they need the same owner check as attachment/get. */
function promptInput(p: Record<string, unknown>, s: Session): { text: string; ids: string[] | undefined } {
  const ids = p.attachmentIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > MAX_PROMPT_ATTACHMENTS || ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length))
    invalid(`attachmentIds must be up to ${MAX_PROMPT_ATTACHMENTS} distinct attachment id strings`);
  if (typeof p.text !== "string" || (!p.text.trim() && (!Array.isArray(ids) || ids.length === 0))) invalid("text must be a non-empty string unless attachments are provided");
  if (Array.isArray(ids) && ids.length > 0) requireOwner(s);
  return { text: p.text as string, ids: ids as string[] | undefined };
}

/** `thread/create`, also used for plugin-owned threads (`ctx.threads.ensure`): validates the workspace and model, then records the thread. */
export async function createThread(
  ctx: CoreContext,
  input: {
    /** Ignored for a Chat thread, which always runs on the core's own local connection. */
    connectionId?: string;
    projectRoot: string | null;
    title?: string;
    model?: string;
    thinking?: ThinkingLevel;
    fallbackChain_v1?: FallbackChain;
    pinned?: boolean;
    autoTitle?: boolean;
    surface_v1?: ThreadSurface;
    /** Made in the terminal client: kept out of the app until sent over (terminal-chats.ts). */
    terminal_v1?: boolean;
  },
): Promise<Thread> {
  const thinking = input.thinking ?? "auto";
  const chat = input.surface_v1 === "chat";
  if (chat && input.projectRoot !== null) invalid("a Chat thread has no project folder");
  const conn = chat ? localConnection(ctx) : ctx.connections.require(input.connectionId ?? invalid("connectionId must be a non-empty string"));
  const { projectRoot } = input;
  const runner = ctx.connections.runner(conn, projectRoot);
  // A project the owner already works in on this computer may be missing for now (an unmounted drive): the chat is
  // created on it anyway and runs without it until it is back (Agent.withReachableProject). A path never used is checked.
  const known = projectRoot === null ? undefined : ctx.store.listThreads().find((t) => t.connectionId === conn.id && t.projectRoot === projectRoot);
  const present = projectRoot === null || (await runner.stat(projectRoot).catch(() => null))?.kind === "dir";
  if (!present && !known) invalid(`projectRoot is not a directory: ${projectRoot}`);
  const at = now();
  const thread: Thread = {
    id: randomUUID(),
    title: input.title ?? "New thread",
    titleStatus: (input.autoTitle ?? input.title === undefined) ? "pending" : "manual",
    projectRoot,
    projectLabel: present ? await projectLabel(projectRoot, runner) : (known?.projectLabel ?? null),
    connectionId: conn.id,
    model: input.model ?? (await defaultModel(ctx)) ?? "",
    thinking,
    ...(input.fallbackChain_v1 === undefined ? {} : { fallbackChain_v1: parseFallbackChain(input.fallbackChain_v1) }),
    mode: ctx.config.defaultMode,
    // Chat never inherits the owner's Work default (often Full access).
    autonomy: chat ? CHAT_DEFAULT_AUTONOMY : ctx.config.defaultAutonomy,
    status: "idle",
    pinned: input.pinned ?? false,
    createdAt: at,
    updatedAt: at,
    usage: null,
    // Work threads keep the field omitted, exactly as before Chat mode.
    ...(chat ? { surface_v1: "chat" as const } : {}),
    ...(input.terminal_v1 ? { terminal_v1: true } : {}),
  };
  const neededModels =
    thinking !== "auto" || thread.fallbackChain_v1?.length
      ? await modelsForValidation(ctx, [thread.model, ...(thread.fallbackChain_v1?.map((e) => e.model) ?? [])])
      : undefined;
  if (!(await offersThinking(ctx, thread.model, thinking, neededModels))) invalid(`${thread.model || "no model"} does not offer thinking "${thinking}"`);
  if (thread.fallbackChain_v1?.length) {
    const models = neededModels ?? (await modelsForValidation(ctx, [thread.model, ...thread.fallbackChain_v1.map((e) => e.model)]));
    validateModelSetting(thread, models);
    validateFallbackChain(thread.fallbackChain_v1, thread.model, models);
  }
  return (ctx.store.appendEvent({ type: "thread/created", thread }).event as { thread: Thread }).thread;
}

/** The core's own machine: the only connection a Chat thread runs on. */
function localConnection(ctx: CoreContext) {
  const conn = ctx.store.listConnections().find((c) => c.kind === "local");
  if (!conn) throw new RpcError("not_found", "this core has no local connection for a Chat thread");
  return conn;
}

const JSON_RPC_CODE: Partial<Record<RpcErrorCode, number>> = { invalid_params: -32602, internal: -32603 };

const catalogOf = (ctx: CoreContext): ModelCatalog => ctx.modelCatalog ?? ctx.plugins.modelCatalog;

async function listModels(ctx: CoreContext): Promise<ModelInfo[]> {
  return catalogOf(ctx).listModels();
}

async function modelsForValidation(ctx: CoreContext, neededIds: Iterable<string>): Promise<ModelInfo[]> {
  return catalogOf(ctx).modelsForValidation(neededIds);
}

/** Configured custom APIs (model-litellm), provider id → base URL; empty when the plugin is off. Never a client's URL. */
async function customApis(ctx: CoreContext): Promise<ReadonlyMap<string, string>> {
  return catalogOf(ctx).customApis();
}

const providerLogos = new WeakMap<CoreContext, ProviderLogos>();
const logosOf = (ctx: CoreContext) => providerLogos.get(ctx) ?? providerLogos.set(ctx, ctx.providerLogos ?? new ProviderLogos(ctx.home)).get(ctx)!;

async function defaultModel(ctx: CoreContext, models?: ModelInfo[]): Promise<string | null> {
  return ctx.config.defaultModel ?? (models ?? (await listModels(ctx))).find((m) => m.provider !== "anthropic")?.id ?? null;
}

/** Automatic always holds; a manual level only when the model's provider lists it, so a thread never claims thinking it does not get. */
async function offersThinking(ctx: CoreContext, model: string, level: ThinkingLevel, models?: ModelInfo[]): Promise<boolean> {
  return level === "auto" || ((models ?? (await modelsForValidation(ctx, [model]))).find((m) => m.id === model)?.thinkingLevels?.includes(level) ?? false);
}

async function mcpServers(ctx: CoreContext, profile: Profile | null): Promise<McpServerInfo[]> {
  const bridge = ctx.plugins.get("mcp-bridge");
  if (bridge) {
    try {
      const r = await bridge.callRpc("list", {});
      if (isRecord(r) && Array.isArray(r.servers)) return r.servers as McpServerInfo[];
      log("mcp-bridge list returned an unexpected shape");
    } catch (e) {
      log(`mcp-bridge list failed: ${(e as Error).message}`);
    }
  }
  // Not live: report imported definitions as disabled, naming (never valuing) missing secrets.
  return (profile?.mcpServers ?? []).map((m) => ({
    name: m.name,
    transport: m.transport,
    state: "disabled" as const,
    error: m.needsSecret.length > 0 ? `needs secrets: ${m.needsSecret.join(", ")}` : m.enabled ? "mcp-bridge plugin is not active" : null,
  }));
}

/** Every tool the agent can offer: active plugins' tools plus the core `task`, `ask_user`, `todo` and `memory` tools, which shadow plugin tools of the same name. `enabled` is false when tool policy denies it. */
function toolCatalog(ctx: CoreContext): ToolInfo[] {
  const core = [TASK_TOOL, ASK_USER_TOOL, TODO_TOOL, MEMORY_TOOL, ...RUNTIME_TOOLS];
  const plugin = ctx.plugins.summaries().flatMap(({ id }) =>
    (ctx.plugins.get(id)?.manifest.contributes.tools ?? []).filter((t) => !core.some((c) => c.name === t.name)).map((t) => ({ ...t, pluginId: id })),
  );
  return [...plugin, ...core.map((t) => ({ ...t, pluginId: "core" }))].map((t) => ({
    name: t.name,
    description: t.description,
    tier: t.tier,
    pluginId: t.pluginId,
    enabled: ctx.config.toolPolicy[t.name] !== "deny",
  }));
}

const skillInfos = (ctx: CoreContext, profile: Profile | null) =>
  (profile?.skills ?? []).map((s) => ({ name: s.name, description: s.description, source: s.source, enabled: !ctx.config.disabledSkills.includes(s.name) }));

const ruleInfos = (ctx: CoreContext, profile: Profile | null) =>
  (profile?.rules ?? []).map((r) => ({ name: r.name, source: r.source, sticky: r.sticky, enabled: !ctx.config.disabledRules.includes(r.name) }));

/**
 * Installing a new plugin (`plugins/install`) can take over provider ids a turn may be using: refuses unless no chat
 * runs a turn or compaction, then holds the change open in the same synchronous step. Turns started meanwhile wait
 * (`plugins.settled()`) until release. Settings, keys and enable/disable never come here: they apply live.
 */
function holdIdle(ctx: CoreContext): () => void {
  for (const thread of ctx.store.listThreads()) {
    try {
      ctx.agent.assertIdle(thread);
    } catch {
      throw new RpcError("session_busy", `"${thread.title}" is still working; change plugins once every chat is idle`);
    }
  }
  return ctx.plugins.hold();
}

/**
 * Persists a validated patch and applies its plugin changes live (stop, restart or start). A plugin change while any chat
 * is busy is refused before anything is written; `key` saves a plugin's API key at that point and restarts the plugin.
 */
/**
 * The one path a settings change takes, whoever asks: the owner's own `settings/update` and the agent's `update_settings`
 * tool. The patch is validated against the known keys (so an agent cannot invent settings or reach secrets), applied
 * through `updateSettings`, and the knowledge plugin is told when the skill/rule toggles moved.
 */
export async function applySettingsPatch(ctx: CoreContext, raw: unknown) {
  const patch = validatePatch(raw);
  const result = await updateSettings(ctx, patch);
  const knowledge = patch.disabledSkills || patch.disabledRules ? ctx.plugins.get("workspace-knowledge") : null;
  if (knowledge)
    await knowledge
      .callRpc("configure", { disabledSkills: ctx.config.disabledSkills, disabledRules: ctx.config.disabledRules })
      .catch((e: Error) => log(`workspace-knowledge configure failed: ${e.message}`));
  return result;
}

export async function updateSettings(ctx: CoreContext, patch: Partial<HarnessSettings>, key?: { pluginId: string; save(): void }) {
  const changed = pluginChanges(ctx.config, patch, (id) => ctx.plugins.manifest(id)?.settingsSchema);
  // Its compatibility handoff changes the legacy plugin's startup settings too.
  if (changed.includes("model-litellm") && ctx.plugins.manifest("model-openrouter") && !changed.includes("model-openrouter")) changed.push("model-openrouter");
  if (key && !changed.includes(key.pluginId)) changed.push(key.pluginId);
  key?.save();
  applySettings(ctx.home, ctx.config, patch);
  ctx.plugins.toolPolicy = ctx.config.toolPolicy;
  ctx.plugins.askBefore = ctx.config.askBefore;
  ctx.plugins.memoryEnabled = ctx.config.memoryEnabled;
  if (changed.length) await applyPluginsLive(ctx, changed);
  if (changed.length > 0 || patch.disabledPlugins !== undefined || patch.pluginSettings !== undefined || key !== undefined) {
    catalogOf(ctx).invalidate(changed.length > 0 ? changed : undefined);
  }
  return { settings: harnessSettings(ctx.config), plugins: ctx.plugins.summaries(), memory_v1: ctx.plugins.memoryStatus() };
}

/** How long a settings reply waits for a live plugin change before answering with it still pending (`pendingChange`). */
const LIVE_REPLY_MS = 4_000;

/**
 * A saved plugin change, applied without refusing or waiting on busy chats (`PluginRegistry.applyLive`): each plugin
 * restarts once its own work in flight is done; chats not using it never notice. The reply waits a few seconds so the
 * usual case answers with the plugin already restarted, and otherwise reports it as `pendingChange`.
 */
async function applyPluginsLive(ctx: CoreContext, ids: string[]): Promise<void> {
  const live = ctx.plugins.applyLive(ids, ctx.config.plugins.disabled).then(
    () => catalogOf(ctx).invalidate(ids),
    (e: unknown) => log(`plugin change for ${ids.join(", ")} failed: ${e instanceof Error ? e.message : String(e)}`),
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([live, new Promise<void>((r) => (timer = setTimeout(r, LIVE_REPLY_MS)))]);
  clearTimeout(timer);
}

/** `plugins/inspect` and `plugins/install` input: an absolute local folder holding a valid `apollo.plugin.json`. */
function pluginFolder(p: Record<string, unknown>) {
  const path = str(p, "path");
  if (!isAbsolute(path)) invalid("path must be an absolute folder path");
  const dir = resolve(path);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) invalid(`not a folder: ${dir}`);
  const manifestPath = join(dir, "apollo.plugin.json");
  try {
    return { dir, manifestPath, manifest: loadManifest(manifestPath) };
  } catch (e) {
    return invalid((e as Error).message);
  }
}

/**
 * `plugins/secret/set` (`value` a string) and `plugins/secret/clear` (null): only a secretRef the manifest declares, with
 * the `secrets` permission and within a pinned grant. An enabled plugin restarts live to pick it up (`applyPluginsLive`).
 */
async function setPluginSecret(p: Record<string, unknown>, s: Session, ctx: CoreContext, value: unknown) {
  requireOwner(s);
  const pluginId = str(p, "pluginId");
  const name = str(p, "name");
  const manifest = ctx.plugins.manifest(pluginId);
  if (!manifest) throw new RpcError("not_found", `plugin not loaded: ${pluginId}`);
  // A built-in is never an in-app install, whatever config.plugins.granted holds for its id.
  const grant = ctx.plugins.isBuiltin(pluginId) ? undefined : ctx.config.plugins.granted[pluginId];
  if (!manifest.permissions.includes("secrets") || (grant && !grant.permissions.includes("secrets"))) invalid(`${pluginId} has no secrets permission`);
  if (!manifest.secretRefs?.includes(name) || (grant && !grant.secretRefs.includes(name))) invalid(`${pluginId} does not take a secret named ${name}`);
  savePluginSecret(ctx.home, pluginId, name, value);
  if (!ctx.config.plugins.disabled.includes(pluginId)) await applyPluginsLive(ctx, [pluginId]);
  catalogOf(ctx).invalidate([pluginId]);
  return { plugins: ctx.plugins.summaries(), secrets: ctx.plugins.secretStatus(pluginId) };
}

type Handler = (p: Record<string, unknown>, s: Session, ctx: CoreContext) => unknown;

const METHODS: Record<string, Handler> = {
  async hello(p, s, ctx): Promise<ServerInfo> {
    // A hello replaces the identity: a refused one leaves none, and one a newer hello overtook grants none.
    const attempt = ++s.hellos;
    forget(s);
    if (p.protocolVersion !== PROTOCOL_VERSION) invalid(`unsupported protocolVersion ${String(p.protocolVersion)}; core speaks ${PROTOCOL_VERSION}`);
    const token = typeof p.token === "string" && p.token !== "" ? p.token : null;
    // A token other than the configured dev token is a sign-in JWT for the `owner-auth` plugin; `verify` resolves only for the owner.
    const auth = token !== null && !tokenMatches(token, ctx.config.token) ? ctx.plugins.withCapability("owner-auth") : null;
    const verified = auth
      ? await auth.callRpc("verify", { token }).then(
          (v) => ({ expiresAt: isRecord(v) && typeof v.expiresAt === "number" ? v.expiresAt * 1000 : null }),
          (e: Error) => (log(`${auth.manifest.id} verify rejected: ${e.message}`), null),
        )
      : null;
    if (attempt !== s.hellos) throw new RpcError("unauthorized", "superseded by a newer hello");
    // Proxied/remote peers authenticate with a verified owner sign-in JWT or web session cookie. The core token works on a
    // direct loopback socket, and from a proxied/remote one only when config.json sets `remoteToken_v1` (a manual iPhone
    // connection). No token configured: direct loopback only, tokenless.
    const devOk = s.local ? ctx.config.token === null || tokenMatches(token, ctx.config.token) : ctx.config.remoteToken && tokenMatches(token, ctx.config.token);
    const web = token === null ? (s.webOwner?.() ?? null) : null;
    if (!verified && !devOk && !web) throw new RpcError("unauthorized", "invalid token");
    s.authed = true;
    s.owner = true;
    s.viaCookie = !verified && !devOk;
    s.expiresAt = verified?.expiresAt ?? (s.viaCookie ? web!.expiresAt : null);
    if (s.clientId) ctx.clients?.hello(s.clientId, p.client);
    s.terminal = (p.client as { app?: unknown } | null | undefined)?.app === "cli";
    return { serverVersion: ctx.serverVersion, protocolVersion: PROTOCOL_VERSION, plugins: ctx.plugins.summaries(), seq: ctx.store.seq() };
  },

  async subscribe(p, s, ctx) {
    const { store } = ctx;
    const after = cursor(p, "after");
    const threadId = optStr(p, "threadId");
    if (after > store.seq()) throw new RpcError("stale_cursor", `cursor ${after} is ahead of the log head ${store.seq()}`);
    s.unsubscribe?.();
    s.unsubscribe = null;
    if (p.omitItemReplay_v1 !== undefined && typeof p.omitItemReplay_v1 !== "boolean") invalid("omitItemReplay_v1 must be a boolean");
    const omitItems = p.omitItemReplay_v1 === true;
    const mine = {};
    s.subscribing = mine;
    let start = after;
    // Terminal chats reach only terminal clients until they are sent to the app.
    const chats = terminalChats(store);
    const hides = (env: EventEnvelope) => !s.terminal && chats.hides(env.threadId);
    // A long catch-up (a client back after hours) is read on the worker, page by page, so it never holds this thread;
    // the last stretch below is read here.
    while (ctx.reader && store.seq() - start > SUBSCRIBE_TAIL) {
      const page = await ctx.reader.replay(start, threadId, 1000, omitItems);
      if (s.closed || s.subscribing !== mine) return { seq: store.seq() };
      for (const env of page.events) if (!hides(env)) s.send({ jsonrpc: "2.0", method: "event", params: env });
      start = page.nextAfter;
      if (page.done) break;
    }
    // Replay then attach synchronously: no event can be appended in between, so the stream is gap-free.
    for (let at = start; ; ) {
      const page = store.replay(at, threadId, 1000, omitItems);
      for (const env of page.events) if (!hides(env)) s.send({ jsonrpc: "2.0", method: "event", params: env });
      at = page.nextAfter;
      if (page.done) break;
    }
    s.unsubscribe = store.onEvent((env: EventEnvelope) => {
      if (threadId && env.threadId !== threadId) return;
      if (hides(env)) return;
      if (admitted(s, ctx)) {
        if (s.sendRaw) s.sendRaw(eventFrame(env));
        else s.send({ jsonrpc: "2.0", method: "event", params: env });
        return;
      }
      // No longer admitted (expired, signed out, or saying hello again): withhold the event and end the socket; the client's fresh hello and cursor replay it.
      s.unsubscribe?.();
      s.unsubscribe = null;
      s.close();
    });
    return { seq: store.seq() };
  },

  "events/replay"(p, _s, { store, reader }) {
    const after = cursor(p, "after");
    if (after > store.seq()) throw new RpcError("stale_cursor", `cursor ${after} is ahead of the log head ${store.seq()}`);
    const limit = p.limit === undefined ? undefined : cursor(p, "limit");
    return reader ? reader.replay(after, optStr(p, "threadId"), limit || undefined) : store.replay(after, optStr(p, "threadId"), limit || undefined);
  },

  "thread/list": (_p, s, { store }) => {
    const threads = store.listThreads();
    if (s.terminal) return { threads };
    const byId = new Map(threads.map((t) => [t.id, t]));
    return { threads: threads.filter((t) => !terminalOnly((id) => byId.get(id), t.id)) };
  },

  async "thread/create"(p, _s, ctx) {
    if (p.terminal_v1 !== undefined && typeof p.terminal_v1 !== "boolean") invalid("terminal_v1 must be a boolean");
    if (p.autoTitle !== undefined && typeof p.autoTitle !== "boolean") invalid("autoTitle must be a boolean");
    if (p.worktree_v1 !== undefined && typeof p.worktree_v1 !== "boolean") invalid("worktree_v1 must be a boolean");
    const surface = oneOf<ThreadSurface>(p, "surface_v1", ["chat", "work"]);
    const projectRoot = p.projectRoot === null || p.projectRoot === undefined ? null : str(p, "projectRoot");
    const thread = await createThread(ctx, {
      // A Chat thread always runs on the core's own local connection, so a client's connectionId is ignored.
      connectionId: surface === "chat" ? undefined : str(p, "connectionId"),
      surface_v1: surface,
      terminal_v1: p.terminal_v1 === true,
      projectRoot,
      title: optStr(p, "title"),
      autoTitle: p.autoTitle as boolean | undefined,
      model: optStr(p, "model"),
      thinking: oneOf(p, "thinking", THINKING),
      fallbackChain_v1: parseFallbackChain(p.fallbackChain_v1),
    });
    if (p.worktree_v1 !== true) return { thread };
    // Desk: a session that starts in its own worktree. No thread is left behind when the worktree cannot be made.
    try {
      return { thread: (await createSessionWorktree(worktreeDeps(ctx), thread.id)).thread };
    } catch (e) {
      ctx.store.appendEvent({ type: "thread/deleted", threadId: thread.id });
      throw e;
    }
  },

  // A chat the agent is working in is folded already; any other is read on the worker, not parsed here.
  "thread/get": (p, _s, { store, reader }) => {
    const threadId = str(p, "threadId");
    const window = snapshotWindow(p);
    return reader && !store.hasFold(threadId) ? reader.snapshot(threadId, window) : store.snapshot(threadId, window);
  },
  "thread/activity": (_p, s, { store }) => ({ activity: s.terminal ? store.listActivity() : store.listActivity().filter((a) => !terminalChats(store).hides(a.threadId)) }),
  "thread/read": (p, _s, { store }) => store.markRead(str(p, "threadId"), cursor(p, "throughSeq")),

  async "thread/update"(p, s, ctx) {
    const thread = ctx.store.requireThread(str(p, "threadId"));
    const patch: Partial<Thread> = {};
    // Chat -> Work only (same thread, history kept); "work" on a Work thread changes nothing.
    const surface = oneOf<ThreadSurface>(p, "surface_v1", ["chat", "work"]);
    if (surface === "chat") invalid("a Work chat cannot become a Chat chat; surface_v1 only accepts work");
    // Terminal -> app only: a chat sent to the app stays there.
    if (p.terminal_v1 !== undefined && p.terminal_v1 !== false) invalid("terminal_v1 only accepts false: a chat sent to the app stays there");
    const toWork = surface === "work" && isChatThread(thread);
    const chatAfter = isChatThread(thread) && !toWork;
    const title = optStr(p, "title");
    const model = optStr(p, "model");
    const mode = oneOf<ThreadMode>(p, "mode", ["plan", "normal", "orchestrate"]);
    // "max" (Unrestricted) existed briefly and is Full access now; a client still sending it gets "high".
    const autonomy = p.autonomy === "max" ? "high" : oneOf<Autonomy>(p, "autonomy", AUTONOMY_LEVELS);
    const thinking = oneOf(p, "thinking", THINKING);
    const fallbackChain = parseFallbackChain(p.fallbackChain_v1);
    if (fallbackChain !== undefined) patch.fallbackChain_v1 = fallbackChain;
    const pinned = p.pinned;
    if (pinned !== undefined) {
      if (typeof pinned === "boolean") patch.pinned = pinned;
      else invalid("pinned must be a boolean");
    }
    // Pin order is the owner's alone. The store appends a new pin and clears an unpinned chat's order on every path.
    if (p.pinOrder_v1 !== undefined) {
      requireOwner(s);
      const order = p.pinOrder_v1;
      // On a chat left unpinned it is dropped, not refused: only a pinned chat holds an order.
      if (order === null || (typeof order === "number" && Number.isFinite(order))) patch.pinOrder_v1 = order;
      else invalid("pinOrder_v1 must be a finite number or null");
    }
    if (p.advisor !== undefined) patch.advisor = advisorSettings(p.advisor);
    if (title !== undefined) patch.title = title;
    if (model !== undefined) patch.model = model;
    if (mode !== undefined) patch.mode = mode;
    if (autonomy !== undefined) patch.autonomy = autonomy;
    if (thinking !== undefined) patch.thinking = thinking;
    // Contained: validated first, so a refused change writes nothing.
    const contained = containedPatch(thread, p, invalid);
    if (contained !== undefined) {
      const parent = thread.parentThreadId ? ctx.store.getThread(thread.parentThreadId) : null;
      if (!contained.on && thread.contained_v1?.on && isContained(parent)) throw new RpcError("contained_locked", "This agent's parent chat is contained, so its agents stay contained. Turn containment off on the parent chat instead.");
      if (contained.on && !thread.contained_v1?.on && (thread.vibe?.on || p.vibe === true)) invalid("turn vibe mode off before containing this chat");
      patch.contained_v1 = contained;
    }
    const containedNow = isContained(thread) || contained?.on === true;
    // Containment is a Work feature: a Chat thread moves to Work (in this call or an earlier one) first.
    if (chatAfter && contained?.on === true && !thread.contained_v1?.on) invalid("containment is a Work feature; move this chat to Work first");
    if (containedNow && p.vibe === true) throw new RpcError("contained_locked", "Vibe mode is not available in a contained chat.");
    Object.assign(patch, vibePatch(thread, p.vibe, mode));
    // Workspace: validated on the chosen connection exactly as thread/create does, and only while nothing runs.
    const retarget = p.connectionId !== undefined || p.projectRoot !== undefined;
    // A Chat thread has no project and stays on the core's own connection until it moves to Work.
    if (retarget && chatAfter) invalid("a Chat thread has no project or connection to change; move this chat to Work first");
    if (toWork) {
      ctx.agent.assertIdle(thread);
      patch.surface_v1 = "work";
    }
    // A contained chat stays on its connection and project until the owner turns containment off (in its own update).
    if (retarget && containedNow) throw new RpcError("contained_locked", "This chat is contained, so its connection and project cannot change. Turn containment off first.");
    if (retarget && thread.worktree_v1) invalid("This session works in its own worktree; apply or remove it from the session menu before moving the session to another folder or computer.");
    if (retarget) {
      ctx.agent.assertIdle(thread);
      const conn = ctx.connections.require(p.connectionId === undefined ? thread.connectionId : str(p, "connectionId"));
      const projectRoot = p.projectRoot === undefined ? thread.projectRoot : p.projectRoot === null ? null : str(p, "projectRoot");
      const runner = ctx.connections.runner(conn, projectRoot);
      if (projectRoot !== null && (await runner.stat(projectRoot))?.kind !== "dir") invalid(`projectRoot is not a directory: ${projectRoot}`);
      Object.assign(patch, { connectionId: conn.id, projectRoot, projectLabel: await projectLabel(projectRoot, runner) });
    }
    // Settings can change while a turn runs. Validate the latest saved state after catalog awaits;
    // an in-flight turn keeps its own snapshot, and queued turns read this persisted configuration.
    if (model !== undefined || thinking !== undefined || fallbackChain !== undefined) {
      const neededIds = [
        model ?? thread.model,
        ...(fallbackChain ? fallbackChain.map((e) => e.model) : (thread.fallbackChain_v1?.map((e) => e.model) ?? [])),
      ];
      const models = await modelsForValidation(ctx, neededIds);
      const latest = ctx.store.requireThread(thread.id);
      const selected = { ...latest, ...patch };
      // A primary-model change keeps the old effort only where the new model supports it.
      if (model !== undefined && thinking === undefined && selected.thinking && selected.thinking !== "auto"
        && !models.find(m => m.id === selected.model)?.thinkingLevels?.includes(selected.thinking)) {
        selected.thinking = patch.thinking = "auto";
      }
      if (model !== undefined || thinking !== undefined || selected.fallbackChain_v1?.length) validateModelSetting(selected, models);
      validateFallbackChain(selected.fallbackChain_v1, selected.model, models);
    }
    // Synchronously before the write, like a retarget: a turn started during any await keeps its surface.
    if (toWork) ctx.agent.assertIdle(ctx.store.requireThread(thread.id));
    if (retarget) {
      // Synchronously before the write: a turn started during any await keeps its workspace.
      const current = ctx.store.requireThread(thread.id);
      ctx.agent.assertIdle(current);
      if (isContained(current)) throw new RpcError("contained_locked", "This chat is contained, so its connection and project cannot change. Turn containment off first.");
      if (patch.connectionId !== current.connectionId || patch.projectRoot !== current.projectRoot) ctx.store.clearSessionAllows(thread.id);
    }
    const updated = ctx.store.updateThread(thread.id, patch);
    // Vibe mode exit: workers cannot outlive the mode that directs them.
    if (patch.vibe === null && thread.vibe?.on) ctx.agent.vibe.killAll(thread.id);
    // A toggle starts the advisor clean: no dedupe memory, no pause from earlier failures.
    if (p.advisor !== undefined) ctx.agent.advisor.reset(thread.id);
    if (p.terminal_v1 === false) {
      const all = ctx.store.listThreads();
      const byId = new Map(all.map((t) => [t.id, t]));
      if (terminalOnly((id) => byId.get(id), thread.id)) {
        // The whole tree goes over together: the chat it came from, its forks and its agents. App clients never saw
        // these chats, so once the mark is gone each is announced to them as a new one, parents first.
        const rootOf = (t: Thread): Thread => {
          for (let hops = 0; t.parentThreadId && byId.has(t.parentThreadId) && hops < 64; hops++) t = byId.get(t.parentThreadId)!;
          return t;
        };
        const root = rootOf(byId.get(thread.id)!);
        const tree = all.filter((t) => rootOf(t).id === root.id).sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || a.createdAt.localeCompare(b.createdAt));
        for (const t of tree) if (t.terminal_v1) ctx.store.updateThread(t.id, { terminal_v1: false });
        terminalChats(ctx.store).clear();
        for (const t of tree) ctx.store.appendEvent({ type: "thread/created", thread: ctx.store.requireThread(t.id) });
        return { thread: ctx.store.requireThread(thread.id) };
      }
    }
    return { thread: updated };
  },

  async "thread/delete"(p, _s, ctx) {
    const { store, agent } = ctx;
    const thread = store.requireThread(str(p, "threadId"));
    assertNotRetentionLocked(thread, (id) => store.getThread(id), "deleted");
    // Desk: a session's worktree goes only when that loses nothing; otherwise the delete is refused.
    if (thread.worktree_v1) {
      try { agent.assertIdle(thread); } catch { throw new RpcError("session_busy", "Stop this session before deleting it: it works in its own worktree, and Apollo first checks that removing it loses nothing."); }
      await releaseWorktreeForDelete(worktreeDeps(ctx), thread.id);
    }
    const current = store.getThread(thread.id);
    if (!current) return { ok: true };
    agent.onDelete(current);
    store.appendEvent({ type: "thread/deleted", threadId: thread.id });
    forgetRewinds(store, thread.id);
    return { ok: true };
  },

  async "thread/reset"(p, _s, ctx) {
    const old = ctx.store.requireThread(str(p, "threadId"));
    assertNotRetentionLocked(old, (id) => ctx.store.getThread(id), "cleared");
    await ctx.agent.onReset(old);
    const latest = ctx.store.requireThread(old.id);
    const at = new Date().toISOString();
    const thread: Thread = {
      id: old.id, title: old.title, projectRoot: old.projectRoot, projectLabel: old.projectLabel, connectionId: old.connectionId,
      model: old.model, thinking: old.thinking, fallbackChain_v1: old.fallbackChain_v1, mode: old.mode, autonomy: old.autonomy, status: "idle", pinned: old.pinned,
      // A cleared chat keeps its place among the pins.
      ...(old.pinned && old.pinOrder_v1 != null ? { pinOrder_v1: old.pinOrder_v1 } : {}),
      createdAt: at, updatedAt: at, usage: null,
      // /clear wipes the history, not the name. A title the owner set, or one already generated, stays.
      titleStatus: old.titleStatus ?? "manual",
      // An unlocked, formerly contained chat's settings stay (off), so turning it back on keeps its approvals and scope.
      ...(old.contained_v1 ? { contained_v1: old.contained_v1 } : {}),
      // A cleared Chat stays a Chat; a Work thread keeps the field omitted.
      ...(old.surface_v1 ? { surface_v1: old.surface_v1 } : {}),
      // A cleared session keeps working in its worktree: clearing the chat never drops unapplied files.
      ...(latest.worktree_v1 ? { worktree_v1: latest.worktree_v1, projectRoot: latest.projectRoot } : {}),
    };
    // Checked again after the wait for the run to stop: containment may have been turned on meanwhile.
    assertNotRetentionLocked(ctx.store.requireThread(old.id), (id) => ctx.store.getThread(id), "cleared");
    ctx.store.purgeThread(old.id);
    return { thread: (ctx.store.appendEvent({ type: "thread/created", thread }).event as { thread: Thread }).thread };
  },

  "thread/prompt"(p, s, { agent, clients }) {
    const { text, ids } = promptInput(p, s);
    // Recorded first: the new message is stamped with this sender's time zone.
    if (s.clientId) clients?.activity(s.clientId, str(p, "threadId"));
    const turnId = agent.prompt(str(p, "threadId"), text, ids, oneOf(p, "directive", ["guided-goal", "guided-plan"] as const));
    return { turnId };
  },

  "client/list"(_p, s, { clients }) {
    requireOwner(s);
    return { clients: clients?.list(s.clientId ?? undefined) ?? [] };
  },

  /** Where new work from this session defaults: decided from this session's own hello, never from params, so a caller cannot ask about another machine. */
  async "client/newWork"(_p, s, { clients }) {
    requireOwner(s);
    return { target: s.clientId && clients ? await clients.newWork(s.clientId) : { status: "unknown", app: "unknown" } };
  },

  "plan/resolve"(p, _s, { store, agent }) {
    const thread = store.requireThread(str(p, "threadId"));
    const decision = oneOf(p, "decision", ["approved", "refine", "keep_planning"] as const) ?? invalid("decision is required");
    if (p.note !== undefined && typeof p.note !== "string") invalid("note must be a string");
    agent.resolvePlan(thread.id, str(p, "itemId"), decision, p.note as string | undefined);
    return { ok: true };
  },

  "thread/goal"(p, _s, { store, agent }) {
    const thread = store.requireThread(str(p, "threadId"));
    const op = oneOf(p, "op", ["set", "pause", "resume", "drop"] as const) ?? invalid("op is required");
    return { thread: agent.goal(thread.id, op, p.objective, p.tokenBudget) };
  },

  "thread/autoresearch"(p, _s, { store, agent }) {
    const thread = store.requireThread(str(p, "threadId"));
    const op = oneOf(p, "op", ["start", "resume", "stop"] as const) ?? invalid("op is required");
    if (p.text !== undefined && typeof p.text !== "string") invalid("text must be a string");
    return agent.autoresearch(thread.id, op, p.text as string | undefined);
  },

  async "thread/steer"(p, s, { agent, clients }) {
    const { text, ids } = promptInput(p, s);
    if (s.clientId) clients?.activity(s.clientId, str(p, "threadId"));
    const itemId = await agent.steer(str(p, "threadId"), text, ids);
    return { itemId };
  },

  "thread/queue/add"(p, s, { agent, clients }) {
    const { text, ids } = promptInput(p, s);
    const queued = agent.queue.add(str(p, "threadId"), text, ids);
    if (s.clientId) clients?.activity(s.clientId, str(p, "threadId"));
    return queued;
  },

  "thread/queue/remove"(p, _s, { agent }) {
    agent.queue.remove(str(p, "threadId"), str(p, "queuedId"));
    return { ok: true };
  },

  async "thread/queue/steer"(p, _s, { agent }) {
    return { itemId: await agent.queue.steer(str(p, "threadId"), str(p, "queuedId")) };
  },

  "thread/fork"(p, _s, { store }) {
    return { thread: forkThread(store, str(p, "threadId"), p.afterSeq === undefined ? undefined : cursor(p, "afterSeq"), optStr(p, "throughTurnId")) };
  },

  "thread/compact": (p, _s, { store, agent }) => agent.compact(store.requireThread(str(p, "threadId")).id, true),

  "thread/checkpoint/preview"(p, _s, { agent }) {
    return agent.previewCheckpoint(str(p, "threadId"), { turnId: optStr(p, "turnId"), tree: optStr(p, "tree") });
  },

  "thread/checkpoint/restore"(p, _s, { agent }) {
    return agent.restoreCheckpoint(str(p, "threadId"), { turnId: optStr(p, "turnId"), tree: optStr(p, "tree") });
  },

  async "thread/btw"(p, _s, { agent }) {
    if (typeof p.text !== "string" || p.text.trim() === "") invalid("text must be a non-empty string");
    return { answer: await agent.btw(str(p, "threadId"), (p.text as string).trim()) };
  },

  "subagents/list"(p, _s, { store }) {
    const threads = listSubagents(store, str(p, "threadId"));
    return { threads, failed_v1: failedSubagents(store, threads) };
  },

  async "redzone/feed"(p, s, { store, plugins, connections }) {
    requireOwner(s);
    if (plugins.get("subagent-redzone")?.state !== "active") throw new RpcError("not_found", "Redzone is turned off in Settings → Plugins");
    const known = p.knownVersion;
    if (known !== undefined && typeof known !== "number") throw new RpcError("invalid_params", "knownVersion must be a number");
    const threadId = str(p, "threadId");
    const feed = redzoneFeed(store, threadId, known);
    // `repo`: the branches agents move on, read on that repository's connection. Lanes change on their own clock, so
    // an unchanged feed still answers in full when the lanes moved past `knownLanes`.
    if (p.repo === undefined) return feed;
    const repo = obj(p.repo);
    const lanesRepo = { connectionId: str(repo, "connectionId"), projectRoot: str(repo, "projectRoot") };
    const knownLanes = p.knownLanes;
    if (knownLanes !== undefined && typeof knownLanes !== "number") throw new RpcError("invalid_params", "knownLanes must be a number");
    const full = "unchanged" in feed ? (redzoneFeed(store, threadId) as RedzoneFeed) : feed;
    const git = plugins.get("git-workspaces");
    const lanes = await readLanes(lanesRepo, full.agents, {
      rpc: git?.state === "active" ? (method, params, runner) => git.callRpc(method, params, runner) : null,
      runner: () => connections.runner(connections.require(lanesRepo.connectionId), lanesRepo.projectRoot),
      threadOf: (id) => store.getThread(id) ?? null,
    });
    if ("unchanged" in feed && knownLanes === lanes.epoch) return feed;
    return { ...full, lanes };
  },

  "thread/workspace"(p, _s, { store, connections }) {
    const thread = store.requireThread(str(p, "threadId"));
    return readWorkspace(() => connections.runner(connections.require(thread.connectionId), thread.projectRoot), thread.projectRoot);
  },

  // Owner only. AttachmentStore validates name, MIME, id and size; bytes never reach logs or the event log.
  "attachment/put"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.put(p.name, p.mimeType, p.dataBase64);
  },

  "attachment/get"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.get(p.id);
  },

  // Owner only. Metadata alone (no bytes), for any attachment including videos.
  "attachment/info"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.info(p.id);
  },

  // Owner only. Chunked video upload: begin, chunks in order, finish; abandoned uploads are deleted (attachments.ts).
  "attachment/begin"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.begin(p.name, p.mimeType, p.size);
  },

  "attachment/chunk"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.chunk(p.uploadId, p.offset, p.dataBase64);
  },

  // Analysis (ffprobe facts, still frames) runs once here, bounded; its failure never fails the upload.
  // A client that took the frames itself (browser video element, iOS) sends them as image attachments first.
  async "attachment/finish"(p, s, { attachments }) {
    requireOwner(s);
    const client = p.frames === undefined ? null : checkClientFrames(attachments, p);
    if (typeof client === "string") invalid(client);
    const info = await attachments.finish(p.uploadId);
    const v = await analyzeVideo(attachments, info, { client: client as ClientFrames | null });
    return { ...info, video: { durationSeconds: v.durationSeconds, width: v.width, height: v.height, codec: v.codec, frames: v.frames.length, ...(v.note ? { note: v.note } : {}) } };
  },

  "attachment/abort"(p, s, { attachments }) {
    requireOwner(s);
    return attachments.abort(p.uploadId);
  },

  // Owner only. A slice of any attachment, so a video plays without loading whole.
  "attachment/chunk-read"(p, s, { attachments }) {
    requireOwner(s);
    return { dataBase64: attachments.readRange(p.id, p.offset, p.length ?? 1024 * 1024).toString("base64") };
  },

  // Owner only: an artifact is the agent's HTML; clients render it sandboxed with no network (artifacts.ts).
  "artifact/list"(p, s, { store, artifacts }) {
    requireOwner(s);
    const thread = store.requireThread(str(p, "threadId"));
    return { artifacts: artifacts ? artifacts.list(thread.id) : [] };
  },

  // Owner only: background command jobs still running, for the composer strip and the sidebar (the event
  // `command_job/updated` keeps them current). Summaries only: never env values, logs, job directories or pids.
  "command_jobs/list"(p, s, { store, commandJobs }) {
    requireOwner(s);
    const threadId = optStr(p, "threadId");
    if (threadId !== undefined) store.requireThread(threadId);
    return { jobs: commandJobs ? commandJobs.activeSummaries(threadId) : [] };
  },

  // Owner only: the composer strip's Stop. Same identity-checked cancel as `command_cancel`; the result says what
  // happened (an `unverified` cancelResult signalled nothing; status `unknown` is an unconfirmed stop).
  async "command_jobs/cancel"(p, s, { store, commandJobs }) {
    requireOwner(s);
    const thread = store.requireThread(str(p, "threadId"));
    const jobId = str(p, "jobId");
    if (!commandJobs) throw new RpcError("not_found", "command jobs are unavailable in this core");
    let job;
    try {
      job = await commandJobs.cancel(jobId, "cancel", thread.id);
    } catch (e) {
      const known = commandJobs.get(jobId);
      if (!known || known.threadId !== thread.id) throw new RpcError("not_found", `no command job ${jobId} in this chat`);
      throw new RpcError("internal", `cancel failed: ${(e as Error).message}`);
    }
    return { job: commandJobSummary(job) };
  },

  "artifact/get"(p, s, { artifacts }) {
    requireOwner(s);
    if (!artifacts) throw new RpcError("not_found", "artifacts are unavailable in this core");
    return artifacts.get(p.id, p.version);
  },

  "documents/read"(p, s) {
    requireOwner(s);
    return readDocument(p.path);
  },

  async "media/info"(p, s) {
    requireOwner(s);
    return localVideo(p.path);
  },

  async "media/chunk"(p, s) {
    requireOwner(s);
    const path = str(p, "path");
    const offset = cursor(p, "offset");
    const info = await localVideo(path);
    if (p.modifiedAt !== info.modifiedAt || offset >= info.size) invalid("video changed or offset is outside the file");
    const handle = await open(path, "r");
    try {
      const bytes = Buffer.alloc(Math.min(MEDIA_CHUNK_BYTES, info.size - offset));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      if (bytesRead !== bytes.length) throw new RpcError("internal", "video changed while reading");
      return { dataBase64: bytes.toString("base64") };
    } finally {
      await handle.close();
    }
  },

  // Owner only. Dictation for the desktop/web composer (dictation.ts); the take belongs to this socket.
  "dictation/status"(_p, s, ctx) {
    requireOwner(s);
    return dictationOf(ctx).status();
  },
  "dictation/start"(p, s, ctx) {
    requireOwner(s);
    return dictationOf(ctx).start(s, p);
  },
  "dictation/chunk"(p, s, ctx) {
    requireOwner(s);
    return dictationOf(ctx).chunk(s, p);
  },
  "dictation/stop"(p, s, ctx) {
    requireOwner(s);
    return dictationOf(ctx).stop(s, p);
  },
  "dictation/cancel"(p, s, ctx) {
    requireOwner(s);
    return dictationOf(ctx).cancel(s, p);
  },

  // Owner only. Downloads a file a reply links by absolute path on this core's computer, in bounded chunks.
  "files/info"(p, s) {
    requireOwner(s);
    return localFileInfo(p.path);
  },

  "files/chunk"(p, s) {
    requireOwner(s);
    return localFileChunk(p.path, cursor(p, "offset"), p.modifiedAt);
  },

  "thread/abort"(p, _s, { store, agent }) {
    agent.stop(store.requireThread(str(p, "threadId")).id, optStr(p, "pressedAt"));
    return { ok: true };
  },

  "approval/resolve"(p, s, { store, agent, clients }) {
    const thread = store.requireThread(str(p, "threadId"));
    if (s.clientId) clients?.interacted(s.clientId, thread.id);
    const decision = oneOf(p, "decision", ["allow_once", "allow_session", "deny"] as const) ?? invalid("decision is required");
    agent.resolveApproval(thread.id, str(p, "requestId"), decision, optStr(p, "reason"));
    return { ok: true };
  },

  "question/resolve"(p, s, { store, agent, clients }) {
    requireOwner(s);
    const thread = store.requireThread(str(p, "threadId"));
    if (s.clientId) clients?.interacted(s.clientId, thread.id);
    const answer = p.answer === undefined || typeof p.answer === "string" ? (p.answer as string | undefined) : invalid("answer must be a string");
    const answers = p.answers === undefined || (Array.isArray(p.answers) && p.answers.every((a) => typeof a === "string")) ? (p.answers as string[] | undefined) : invalid("answers must be an array of strings");
    agent.resolveQuestion(thread.id, str(p, "requestId"), answer, answers);
    return { ok: true };
  },

  async "models/list"(_p, _s, ctx) {
    const { models, enriched } = await catalogOf(ctx).list();
    // The bundled models.dev catalog adds names and stats beside what each provider reported; it never replaces them.
    return { models: enriched, default: await defaultModel(ctx, models) };
  },

  async "models/refresh"(_p, s, ctx) {
    requireOwner(s);
    const { models, enriched } = await catalogOf(ctx).forceRefresh();
    return { models: enriched, default: await defaultModel(ctx, models) };
  },

  "models/status"(_p, s, ctx) {
    requireOwner(s);
    return catalogOf(ctx).status();
  },

  async "providers/logos"(p, _s, ctx) {
    const ids = Array.isArray(p.providers) && p.providers.length <= 400 && p.providers.every((v) => typeof v === "string" && v.length > 0 && v.length <= 120)
      ? [...new Set(p.providers as string[])] : invalid("providers must be up to 400 provider ids");
    const customs = await customApis(ctx);
    const logos = await Promise.all(ids.map((id) => logosOf(ctx).resolve(id, customs).catch((e: Error) => { log(`logo for ${id} failed: ${e.message}`); return null; })));
    return { logos: logos.filter((l): l is ProviderLogo => l !== null) };
  },

  async "providers/logo/set"(p, s, ctx) {
    requireOwner(s);
    const provider = str(p, "provider");
    if (!(await customApis(ctx)).has(provider)) invalid("provider must be a configured custom API");
    const data = str(p, "dataBase64");
    if (data.length > Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) invalid("dataBase64 must be base64 of at most 256 KB");
    try { logosOf(ctx).setCustom(provider, Buffer.from(data, "base64")); } catch (e) { invalid((e as Error).message); }
    const logo = await logosOf(ctx).resolve(provider, await customApis(ctx));
    return { logo: logo! };
  },

  async "providers/logo/reset"(p, s, ctx) {
    requireOwner(s);
    const provider = str(p, "provider");
    const customs = await customApis(ctx);
    if (!customs.has(provider)) invalid("provider must be a configured custom API");
    try { logosOf(ctx).resetCustom(provider); } catch (e) { invalid((e as Error).message); }
    return { logo: await logosOf(ctx).resolve(provider, customs) };
  },

  "connections/list": (_p, _s, { store }) => ({ connections: store.listConnections() }),

  async "connections/create"(p, _s, { connections }) {
    const kind = oneOf<ConnectionKind>(p, "kind", ["local", "ssh"]) ?? invalid("kind is required");
    return { connection: await connections.create(kind, str(p, "name"), settingsOf(p)) };
  },

  async "connections/update"(p, _s, { connections }) {
    const patch: { name?: string; settings?: Record<string, unknown> } = {};
    const name = optStr(p, "name");
    if (name !== undefined) patch.name = name;
    if (p.settings !== undefined) patch.settings = settingsOf(p);
    return { connection: await connections.update(str(p, "connectionId"), patch) };
  },

  "connections/delete"(p, _s, { store, connections }) {
    const id = str(p, "connectionId");
    if (store.listThreads().some((t) => t.connectionId === id)) invalid("connection is used by existing threads");
    connections.delete(id);
    return { ok: true };
  },

  "connections/test": (p, _s, { connections }) => connections.test(str(p, "connectionId")),

  "connections/listDir"(p, _s, { connections }) {
    const path = p.path === null || p.path === undefined ? null : str(p, "path");
    return connections.listDir(str(p, "connectionId"), path);
  },

  async "memory/recall"(p, _s, { store, agent, config }) {
    const thread = store.requireThread(str(p, "threadId"));
    if (!agent.memory.available()) throw new RpcError("plugin_unavailable", config.memoryEnabled ? "the memory plugin is not running" : "memory is disabled in settings");
    // The thread's own scope: global plus its project, never other projects.
    return { memories: await agent.memory.recall(thread, str(p, "query"), 2048) };
  },

  "memory/privacy/get"(_p, s, { agent }) {
    requireOwner(s);
    return agent.memory.privacyStatus();
  },

  async "memory/privacy/save"(p, s, { agent }) {
    requireOwner(s);
    try {
      return await agent.memory.privacy.save(p.patch);
    } catch (e) {
      throw new RpcError("invalid_params", (e as Error).message);
    }
  },

  "usage/analytics"(p, s, { store }) {
    requireOwner(s);
    const range = oneOf(p, "range", ANALYTICS_RANGES) ?? invalid("range must be 24h, 7d, 30d, or all");
    return store.usageAnalytics(range, Date.now());
  },

  async "usage/status"(p, s, { store, plugins }) {
    requireOwner(s);
    const refresh = p.refresh === undefined ? false : typeof p.refresh === "boolean" ? p.refresh : invalid("refresh must be a boolean");
    return readUsageStatus(plugins, store, { refresh });
  },

  async "settings/get"(_p, s, ctx) {
    requireOwner(s);
    const profile = await readProfile(ctx.home);
    return {
      settings: harnessSettings(ctx.config),
      plugins: ctx.plugins.summaries(),
      skills: skillInfos(ctx, profile),
      rules: ruleInfos(ctx, profile),
      tools: toolCatalog(ctx),
      mcpServers: await mcpServers(ctx, profile),
      memory_v1: ctx.plugins.memoryStatus(),
    };
  },

  async "settings/update"(p, s, ctx) {
    requireOwner(s);
    return applySettingsPatch(ctx, p.patch);
  },

  "image/key/status"(_p, s, { home }) {
    requireOwner(s);
    return { configured: apiKeyConfigured(home, "APOLLO_IMAGE_API_KEY") };
  },

  async "image/key/set"(p, s, ctx) {
    requireOwner(s);
    const settings: Record<string, unknown> = { ...ctx.config.plugins.settings["image-generate"], provider: "apiKey", model: "gpt-image-2.5-flare" };
    delete settings.baseUrl; // Never send a direct API key to the former LiteLLM endpoint.
    const patch = { pluginSettings: { "image-generate": settings }, disabledPlugins: ctx.config.plugins.disabled.filter((id) => id !== "image-generate") };
    const result = await updateSettings(ctx, patch, { pluginId: "image-generate", save: () => saveApiKey(ctx.home, "APOLLO_IMAGE_API_KEY", p.key) });
    return { configured: true, ...result };
  },

  "claude/key/status"(_p, s, { home }) {
    requireOwner(s);
    return { configured: apiKeyConfigured(home, "APOLLO_ANTHROPIC_API_KEY") };
  },

  async "claude/key/set"(p, s, ctx) {
    requireOwner(s);
    const patch = { disabledPlugins: ctx.config.plugins.disabled.filter((id) => id !== "model-anthropic") };
    const result = await updateSettings(ctx, patch, { pluginId: "model-anthropic", save: () => saveApiKey(ctx.home, "APOLLO_ANTHROPIC_API_KEY", p.key) });
    return { configured: true, ...result };
  },

  "plugins/inspect"(p, s, ctx) {
    requireOwner(s);
    const { dir, manifest } = pluginFolder(p);
    return {
      id: manifest.id,
      version: manifest.version,
      path: dir,
      permissions: manifest.permissions,
      secretRefs: manifest.secretRefs ?? [],
      settingsSchema: manifest.settingsSchema ?? null,
      tools: (manifest.contributes.tools ?? []).map((t) => t.name),
      providers: manifest.contributes.providers ?? [],
      installed: ctx.plugins.manifestPath(manifest.id) !== undefined,
    };
  },

  async "plugins/install"(p, s, ctx) {
    requireOwner(s);
    const { dir, manifestPath, manifest } = pluginFolder(p);
    const loadedFrom = ctx.plugins.manifestPath(manifest.id);
    if (loadedFrom !== undefined && loadedFrom !== manifestPath) invalid(`plugin ${manifest.id} is already loaded from ${loadedFrom ?? "the core"}`);
    const release = holdIdle(ctx);
    try {
      installPlugin(ctx.home, ctx.config, dir, manifest, { permissions: p.permissions, secretRefs: p.secretRefs });
      await ctx.plugins.install(manifest.id, manifestPath, ctx.config.plugins.disabled);
    } finally {
      release();
    }
    return { settings: harnessSettings(ctx.config), plugins: ctx.plugins.summaries() };
  },

  "plugins/secrets/status"(p, s, ctx) {
    requireOwner(s);
    const pluginId = str(p, "pluginId");
    if (!ctx.plugins.manifest(pluginId)) throw new RpcError("not_found", `plugin not loaded: ${pluginId}`);
    return { secrets: ctx.plugins.secretStatus(pluginId) };
  },

  "plugins/secret/set": (p, s, ctx) => setPluginSecret(p, s, ctx, p.value),

  "plugins/secret/clear": (p, s, ctx) => setPluginSecret(p, s, ctx, null),

  /**
   * The desktop app's account sign-in access token for models shared with this account (`token` a string, or null to clear;
   * `expiresAt` epoch ms). Owner only, and only over a direct loopback socket: the app on this machine talking to its own
   * core. Kept in memory, never written, logged or returned; the app sends it again after each refresh and core restart.
   */
  "bayid/token/set"(p, s, ctx) {
    requireOwner(s);
    if (!s.local) throw new RpcError("unauthorized", "the sign-in token is accepted only from the app on this machine, over a direct loopback connection");
    const token = p.token === null ? null : typeof p.token === "string" && p.token !== "" && p.token.length <= 8192 && !/\s/.test(p.token) ? p.token : invalid("token must be a token string or null");
    const expiresAt = p.expiresAt === undefined || p.expiresAt === null ? undefined : Number.isSafeInteger(p.expiresAt) && (p.expiresAt as number) > 0 ? (p.expiresAt as number) : invalid("expiresAt must be epoch milliseconds");
    if (token === null && expiresAt !== undefined) invalid("expiresAt needs a token");
    if ((ctx.granteeToken ?? GRANTEE_TOKEN).set(token, expiresAt)) catalogOf(ctx).invalidate([GRANTED_PLUGIN]);
    return { ok: true };
  },

  // Owner only: the bundle is this release's desktop and web build.
  async "desktop/update/manifest"(_p, s, { desktopUpdates }) {
    requireOwner(s);
    if (!desktopUpdates) throw new RpcError("plugin_unavailable", "this core does not serve desktop updates");
    return desktopUpdates.manifest().catch((e: Error) => {
      throw new RpcError("plugin_unavailable", `desktop update bundle unavailable: ${e.message}`);
    });
  },

  async "desktop/update/bundle"(p, s, { desktopUpdates }) {
    requireOwner(s);
    if (!desktopUpdates) throw new RpcError("plugin_unavailable", "this core does not serve desktop updates");
    const limit = p.limit === undefined ? DEFAULT_CHUNK : cursor(p, "limit");
    return desktopUpdates.chunk(str(p, "version"), cursor(p, "offset"), limit).catch((e: Error) => invalid(e.message));
  },

  "update/status"(_p, _s, { coreUpdates }) {
    return coreUpdates?.status() ?? { current: "development", staged: null, applying: false, blockedBy: [], error: null };
  },

  // Owner only: restarts the core now, even mid-reply; cut-off replies resume after the restart.
  async "update/apply"(_p, s, { coreUpdates }) {
    requireOwner(s);
    if (!coreUpdates) throw new RpcError("invalid_params", "nothing is staged");
    return coreUpdates.apply("owner");
  },

  async "profile/status"(_p, _s, { home }) {
    const profile = await readProfile(home);
    return { imported: profile !== null, source: profile?.source ?? null, lastImportedAt: profile?.importedAt ?? null };
  },

  async "profile/import"(p, s, { home, plugins }) {
    requireOwner(s);
    const sourceDir = str(p, "sourceDir");
    if (!isAbsolute(sourceDir)) invalid("sourceDir must be an absolute path");
    if (p.dryRun !== undefined && typeof p.dryRun !== "boolean") invalid("dryRun must be a boolean");
    if (!statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) invalid(`sourceDir is not a directory: ${sourceDir}`);
    // A server the mcp-bridge settings map to service auth (serviceTokens[].import) is imported with it.
    return importProfile(sourceDir, home, { dryRun: p.dryRun === true, serviceImports: serviceImports(plugins.settingsOf("mcp-bridge").serviceTokens) });
  },

  "profile/skills": async (_p, _s, ctx) => ({ skills: skillInfos(ctx, await readProfile(ctx.home)) }),

  "profile/rules": async (_p, _s, ctx) => ({ rules: ruleInfos(ctx, await readProfile(ctx.home)) }),

  async "profile/tool-catalog"(_p, _s, ctx) {
    return { tools: toolCatalog(ctx), mcpServers: await mcpServers(ctx, await readProfile(ctx.home)) };
  },

  // ---------- Desk: session worktrees, rewind, commands, instruction files ----------

  // Thread-scoped like thread/checkpoint/*; Git runs on the thread's own connection (session-worktree.ts).
  "thread/worktree/create": (p, _s, ctx) => createSessionWorktree(worktreeDeps(ctx), str(p, "threadId")),
  "thread/worktree/status": (p, _s, ctx) => sessionWorktreeStatus(worktreeDeps(ctx), str(p, "threadId")),
  "thread/worktree/preview": (p, _s, ctx) => previewSessionWorktree(worktreeDeps(ctx), str(p, "threadId")),
  "thread/worktree/apply": (p, _s, ctx) => applySessionWorktree(worktreeDeps(ctx), str(p, "threadId"), str(p, "resultTree")),
  "thread/worktree/undo": (p, _s, ctx) => undoSessionWorktree(worktreeDeps(ctx), str(p, "threadId")),
  "thread/worktree/remove"(p, _s, ctx) {
    if (p.discard !== undefined && typeof p.discard !== "boolean") invalid("discard must be a boolean");
    return removeSessionWorktree(worktreeDeps(ctx), str(p, "threadId"), p.discard === true);
  },

  // Rewind to just before a user message (rewind.ts); history is saved first and the rewind can be undone.
  "thread/rewind/preview": (p, _s, ctx) => previewRewind(rewindDeps(ctx), str(p, "threadId"), str(p, "itemId")),
  "thread/rewind"(p, _s, ctx) {
    const mode = oneOf(p, "mode", ["both", "conversation", "code"] as const) ?? invalid("mode must be one of both, conversation, code");
    const threadId = str(p, "threadId");
    if (mode !== "code") {
      const busy = backgroundWork(ctx, ctx.store.requireThread(threadId));
      if (busy) throw new RpcError("session_busy", `${busy} Rewinding the conversation now would stop it; wait for it or stop it first.`);
    }
    return rewind(rewindDeps(ctx), threadId, str(p, "itemId"), mode);
  },
  "thread/rewind/undo"(p, _s, ctx) {
    if (p.asFork !== undefined && typeof p.asFork !== "boolean") invalid("asFork must be a boolean");
    const threadId = str(p, "threadId");
    if (p.asFork !== true) {
      const busy = backgroundWork(ctx, ctx.store.requireThread(threadId));
      if (busy) throw new RpcError("session_busy", `${busy} Undoing the rewind now would stop it; wait for it or stop it first.`);
    }
    return undoRewind(rewindDeps(ctx), threadId, optStr(p, "rewindId"), p.asFork === true);
  },
  "thread/rewind/list": (p, _s, { store }) => ({ rewinds: listRewinds(store, str(p, "threadId")) }),

  // Owner only: they read and write files (commands.ts). Personal commands live in the core host's Apollo home.
  async "commands/list"(p, s, ctx) {
    requireOwner(s);
    return listCommands(await commandRoots(commandScope(ctx, p)));
  },
  async "commands/get"(p, s, ctx) {
    requireOwner(s);
    const source = oneOf(p, "source", ["project", "personal", "claude-project", "claude-personal"] as const);
    const file = await getCommand(await commandRoots(commandScope(ctx, p)), p.name, source);
    return { command: file.info, body: file.body, raw: file.raw };
  },
  async "commands/save"(p, s, ctx) {
    requireOwner(s);
    return { command: await saveCommand(saveScope(ctx, p), coreRunner(), { ...p, name: p.name, body: p.body }) };
  },
  async "commands/delete"(p, s, ctx) {
    requireOwner(s);
    return { ok: true, path: await deleteCommand(saveScope(ctx, p), coreRunner(), p.name) };
  },
  // Expanded here, not in clients, so web and iPhone send the same message; it goes like thread/queue/add.
  async "thread/command/run"(p, s, ctx) {
    const threadId = str(p, "threadId");
    if (p.arguments !== undefined && typeof p.arguments !== "string") invalid("arguments must be a string");
    const ids = p.attachmentIds;
    if (ids !== undefined) promptInput({ text: "command", attachmentIds: ids }, s);
    const file = await getCommand(await commandRoots(commandScope(ctx, p)), p.name);
    const { text, command } = runCommand(file, (p.arguments as string | undefined) ?? "");
    const r = ctx.agent.queue.add(threadId, text, ids as string[] | undefined, undefined, command);
    if (s.clientId) ctx.clients?.activity(s.clientId, threadId);
    return { ...r, text };
  },

  // Owner only: the instruction files a thread's next turn reads (instructions.ts).
  async "instructions/list"(p, s, ctx) {
    requireOwner(s);
    const thread = ctx.store.requireThread(str(p, "threadId"));
    return listInstructions(thread, threadRunner(ctx, thread), ctx.plugins);
  },
  async "instructions/read"(p, s, ctx) {
    requireOwner(s);
    const thread = ctx.store.requireThread(str(p, "threadId"));
    return readInstruction(thread, threadRunner(ctx, thread), coreRunner(), ctx.plugins, p.path);
  },
  async "instructions/save"(p, s, ctx) {
    requireOwner(s);
    const thread = ctx.store.requireThread(str(p, "threadId"));
    return saveInstruction(thread, threadRunner(ctx, thread), ctx.plugins, p.path, p.text);
  },
};

// ---------- Desk helpers ----------

const threadRunner = (ctx: CoreContext, thread: Thread) => ctx.connections.runner(ctx.connections.require(thread.connectionId), thread.projectRoot);

function worktreeDeps(ctx: CoreContext): WorktreeDeps {
  return { store: ctx.store, plugins: ctx.plugins, connections: ctx.connections, assertIdle: (t) => ctx.agent.assertIdle(t) };
}

function rewindDeps(ctx: CoreContext): RewindDeps {
  return { store: ctx.store, plugins: ctx.plugins, runnerFor: (t) => threadRunner(ctx, t), assertIdle: (t) => ctx.agent.assertIdle(t), turnEnds: ctx.agent.turnEnds };
}

/** Work tied to a session that outlives its turns (detached agents, vibe workers, running agent threads); null when none. */
function backgroundWork(ctx: CoreContext, thread: Thread): string | null {
  if (ctx.agent.ownerJobs.pending(thread.id)) return "This session's detached agents are still working.";
  if (ctx.agent.vibe.hasPendingWork(thread.id)) return "This session's vibe workers are still working.";
  const running = ctx.store.listThreads().some((t) => t.parentThreadId === thread.id && t.lineageKind === "subagent" && (t.status === "running" || t.status === "waiting_approval"));
  return running ? "This session's agents are still working." : null;
}

/** Commands for `threadId`'s project and connection, or personal only without one. */
/**
 * Where commands are read from: a thread's project and connection; without a thread, a picked folder on a computer
 * (`connectionId`, `projectRoot`: the new-session screen), else personal commands only.
 */
function commandScope(ctx: CoreContext, p: Record<string, unknown>) {
  const threadId = optStr(p, "threadId");
  const local = coreRunner();
  const connectionId = optStr(p, "connectionId");
  const projectRoot = p.projectRoot === null ? undefined : optStr(p, "projectRoot");
  if (threadId === undefined) {
    if (connectionId === undefined) {
      if (projectRoot !== undefined) invalid("projectRoot needs the connectionId of the computer it is on");
      return { home: ctx.home, local };
    }
    const conn = ctx.connections.require(connectionId);
    return { home: ctx.home, local, thread: { runner: ctx.connections.runner(conn, projectRoot ?? null), projectRoot: projectRoot ?? null } };
  }
  if (connectionId !== undefined || projectRoot !== undefined) invalid("give threadId, or connectionId and projectRoot, not both");
  const thread = ctx.store.requireThread(threadId);
  return { home: ctx.home, local, thread: { runner: threadRunner(ctx, thread), projectRoot: thread.projectRoot } };
}

function saveScope(ctx: CoreContext, p: Record<string, unknown>) {
  const scope = oneOf(p, "scope", ["project", "personal"] as const) ?? invalid("scope must be project or personal");
  const threadId = optStr(p, "threadId");
  if (threadId === undefined) return { scope, home: ctx.home };
  const thread = ctx.store.requireThread(threadId);
  return { scope, home: ctx.home, thread: { runner: threadRunner(ctx, thread), projectRoot: thread.projectRoot, connection: ctx.connections.require(thread.connectionId) } };
}

async function dispatch(method: string, params: unknown, s: Session, ctx: CoreContext): Promise<unknown> {
  if (!admitted(s, ctx) && method !== "hello") throw new RpcError("unauthorized", "call hello with a valid token first");
  if (method.startsWith("plugin/")) {
    requireOwner(s);
    const [, pluginId, ...rest] = method.split("/");
    if (ctx.plugins.hasCapability(pluginId, "event-sink")) throw new RpcError("not_found", "method not found", -32601); // internal-only event sink
    // Keep older desktop/iPhone compatible-key consumers on the migrated credential store.
    if (pluginId === "model-openrouter" && isRecord(params) && params.provider === "openai-compatible" && ["auth/status", "auth/key", "auth/logout"].includes(rest.join("/"))) {
      const migrated = ctx.plugins.get("model-litellm");
      if (migrated) {
        const subMethod = rest.join("/");
        const res = await migrated.callRpc(subMethod, params);
        catalogOf(ctx).notePluginRpc("model-litellm", subMethod, params, res);
        return res;
      }
    }
    const handle = ctx.plugins.get(pluginId);
    if (!handle) throw new RpcError("plugin_unavailable", `plugin not active: ${pluginId}`);
    // The Review pane and the Source tab: git on the project's own connection, never the core host's filesystem.
    if (pluginId === "git-workspaces" && (rest.join("/") === "changes" || (rest[0] === "source" && rest.length === 2))) {
      const p = obj(params);
      const root = str(p, "projectRoot");
      const connection = ctx.connections.require(str(p, "connectionId"));
      return handle.callRpc(rest.join("/"), p, ctx.connections.runner(connection, root));
    }
    if (pluginId === "terminal-sessions" && rest.join("/") === "open") {
      const p = obj(params);
      const connection = ctx.connections.require(str(p, "connectionId"));
      return handle.callRpc("open", { connection, cols: p.cols, rows: p.rows, ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}) });
    }
    if (pluginId === "host-status" && rest.join("/") === "read") {
      const connection = ctx.connections.require(str(obj(params), "connectionId"));
      // The same mapping command jobs and plugin tool identity use (plugin-sdk command-jobs.ts).
      const shell = commandTargetFor(connection).shell;
      return handle.callRpc("read", { shell }, ctx.connections.runner(connection, null));
    }
    if (pluginId === "window-view") {
      const p = obj(params);
      ctx.connections.require(str(p, "connectionId"));
      return handle.callRpc(rest.join("/"), p);
    }
    const subMethod = rest.join("/");
    // A usage add-on (contributes.usageFor) may answer an account's usage; clients keep calling the owning plugin.
    const res = subMethod === "usage" ? await routedUsage(ctx.plugins, handle, params)
      : subMethod === "usage/accounts" ? await routedUsageAccounts(ctx.plugins, handle, params)
      : await handle.callRpc(subMethod, params);
    catalogOf(ctx).notePluginRpc(pluginId, subMethod, params, res);
    return res;
  }
  const handler = Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
  if (!handler) throw new RpcError("not_found", `method not found: ${method}`, -32601);
  return handler(obj(params), s, ctx);
}

function errorResponse(id: number | string, e: unknown): JsonRpcResponse {
  const err = e instanceof RpcError ? e : new RpcError("internal", e instanceof Error ? e.message : String(e));
  if (err.code === "internal") log(`internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  return { jsonrpc: "2.0", id, error: { code: err.jsonRpcCode ?? JSON_RPC_CODE[err.code] ?? -32000, message: err.message, data: { code: err.code } } };
}

/** Browser origins allowed to open the WebSocket: exactly the web app origin, or same-machine pages for development (blocks cross-site WebSocket hijacking). */
function originAllowed(origin: string | undefined, appOrigin: string | null): boolean {
  if (!origin || origin === appOrigin || origin === "null" || origin.startsWith("file://")) return true;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

// ---------- Owner sign-in (OpenID Connect) ----------

/** ES256 id_token check against the issuer's discovered JWKS: signature, issuer, audience, expiry and nonce. */
export function createIdTokenVerifier(issuer: string, fetchImpl: typeof fetch = fetch): WebAuthOptions["verifyIdToken"] {
  let keys: Promise<JWTVerifyGetKey> | null = null;
  // ponytail: jwks_uri cached for the process lifetime (jose refreshes the keys themselves); restart picks up a moved JWKS.
  const jwks = () =>
    (keys ??= (async () => {
      const res = await fetchImpl(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (res.status !== 200) throw new Error(`issuer discovery HTTP ${res.status}`);
      const doc: unknown = await res.json();
      const uri = isRecord(doc) && typeof doc.jwks_uri === "string" && URL.canParse(doc.jwks_uri) ? new URL(doc.jwks_uri) : null;
      if (!isRecord(doc) || doc.issuer !== issuer || !uri || uri.origin !== new URL(issuer).origin) throw new Error("issuer discovery invalid");
      return createRemoteJWKSet(uri, { [customFetch]: fetchImpl });
    })().catch((e: unknown) => {
      keys = null;
      throw e;
    }));
  return async (idToken, expected): Promise<VerifiedIdToken> => {
    const { payload } = await jwtVerify(idToken, await jwks(), {
      issuer: expected.issuer,
      audience: expected.audience,
      algorithms: ["ES256"],
      requiredClaims: ["exp", "sub", "nonce"],
    });
    if (payload.nonce !== expected.nonce) throw new Error("nonce mismatch");
    const permissions = typeof payload.permissions === "string" ? payload.permissions.split(" ").filter(Boolean) : payload.permissions;
    if (!Array.isArray(permissions) || !permissions.every((p) => typeof p === "string")) throw new Error("permissions claim invalid");
    const role = payload.role;
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      issuer: payload.iss!,
      audience: payload.aud!,
      nonce: expected.nonce,
      subject: payload.sub!,
      role: typeof role === "string" || (Array.isArray(role) && role.every((r) => typeof r === "string")) ? role : [],
      permissions,
      username: str(payload.preferred_username),
      name: str(payload.name),
      email: str(payload.email),
    };
  };
}

/**
 * The web sign-in module for `config.webAuth`, or null when disabled. Misconfiguration is fatal: remote browsers fail
 * closed, never open. `signIn`: what an installed `owner-auth` plugin declares, used where the config names no issuer/scope.
 */
export function webAuthFromConfig(
  c: ApolloConfig["webAuth"],
  sessionKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
  signIn: SignInContribution | null = null,
): WebAuth | null {
  if (!c.enabled) return null;
  const issuer = c.issuer ?? signIn?.issuer ?? null;
  if (!issuer) throw new Error("webAuth.issuer is required when webAuth.enabled (or install a sign-in plugin that declares one)");
  if (!c.redirectUri) throw new Error("webAuth.redirectUri is required when webAuth.enabled");
  if (!sessionKey || Buffer.byteLength(sessionKey) < 32) throw new Error("webAuth.enabled requires APOLLO_WEB_SESSION_KEY of at least 32 bytes");
  const scope = c.scope ?? signIn?.scope;
  return createWebAuth({ issuer, clientId: c.clientId, ...(scope && { scope }), redirectUri: c.redirectUri, sessionKey, verifyIdToken: createIdTokenVerifier(issuer, fetchImpl), fetchImpl });
}

/**
 * What `GET /auth/provider` tells clients before they sign in: the running `owner-auth` plugin's declared sign-in, with
 * the core's own browser sign-in (`web`) when it is on. Null (404) when neither exists, so clients show no sign-in.
 */
export function signInProvider(ctx: Pick<CoreContext, "plugins" | "config">, auth: WebAuth | null): SignInProvider | null {
  const declared = ctx.plugins.signIn();
  const issuer = auth?.issuer ?? declared?.issuer ?? null;
  if (!issuer || !URL.canParse(issuer)) return null;
  const clients: Record<string, string> = { ...(declared?.clients ?? {}), ...(auth && { web: ctx.config.webAuth.clientId }) };
  return {
    name: declared?.name ?? new URL(issuer).hostname,
    issuer,
    scope: ctx.config.webAuth.scope ?? declared?.scope ?? DEFAULT_SIGN_IN_SCOPE,
    clients,
    web: auth !== null,
  };
}

// ---------- Static web app ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Serves a file under `root`, or `index.html` for extensionless (SPA) paths. Returns false when nothing matches. */
function serveStatic(root: string, pathname: string, req: IncomingMessage, res: ServerResponse, csp: string): boolean {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (rel.includes("\0")) return false;
  let file = resolve(root, `.${rel}`);
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside)) return false;
  let stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    if (extname(rel) !== "") return false;
    file = resolve(root, "index.html");
    stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return false;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": stat.size,
    // Vite emits content-hashed names under /assets; everything else (index.html) must revalidate.
    "cache-control": rel.startsWith("/assets/") && file !== resolve(root, "index.html") ? "public, max-age=31536000, immutable" : "no-cache",
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
  });
  if (req.method === "HEAD") res.end();
  else createReadStream(file).on("error", () => res.destroy()).pipe(res);
  return true;
}

export interface WebOptions {
  /** The core's browser sign-in; null keeps `/auth/*` (except `/auth/provider`) off and remote browsers need a JWT. */
  auth?: WebAuth | null;
  /** Built web app (apps/web/dist) served from `/`. */
  root?: string | null;
}

/**
 * The ```widget host page's own policy: the agent's inline code runs, nothing loads or connects (no network), and only
 * Apollo's page may frame it. Apollo frames it with `sandbox="allow-scripts"`, so it also has an opaque origin.
 */
export const WIDGET_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

/** HTTP `GET /health`, `/auth/*`, the web app, and the JSON-RPC WebSocket at `/rpc` on one port. */
export async function startServer(ctx: CoreContext, host: string, port: number, web: WebOptions = {}): Promise<{ server: Server; port: number; close(): Promise<void> }> {
  const auth = web.auth ?? null;
  const root = web.root ? resolve(web.root) : null;
  const redirectUri = ctx.config.webAuth.redirectUri;
  const appOrigin = redirectUri && URL.canParse(redirectUri) ? new URL(redirectUri).origin : null;
  // Sign-in navigates to the issuer; the WebSocket stays same-origin ('self' covers ws/wss to this host).
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    // Linked local videos play from a blob: URL; without this, default-src 'none' rejects them (MEDIA_ERR_SRC_NOT_SUPPORTED).
    "media-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self'",
    // Only the ```widget and artifact host pages, loaded sandboxed (opaque origin) and governed by WIDGET_FRAME_CSP below.
    "frame-src 'self'",
    "base-uri 'none'",
    `form-action 'self'${auth ? ` ${new URL(auth.issuer).origin}` : ""}`,
    "frame-ancestors 'none'",
  ].join("; ");

  const server = createServer(async (req, res) => {
    try {
      const pathname = (req.url ?? "/").split("?")[0]!;
      if (req.method === "GET" && pathname === "/health") return sendJson(res, 200, { ok: true, seq: ctx.store.seq() });
      if (req.method === "GET" && pathname === "/auth/provider") {
        const provider = signInProvider(ctx, auth);
        return provider ? sendJson(res, 200, provider) : sendJson(res, 404, { ok: false, error: "no sign-in" });
      }
      if (auth && (await auth.handle(req, res))) return;
      const reserved = pathname === "/rpc" || pathname === "/health" || pathname.startsWith("/auth/");
      if (root && !reserved && (req.method === "GET" || req.method === "HEAD") && serveStatic(root, pathname, req, res, pathname === "/widget-frame.html" || pathname === "/artifact-frame.html" ? WIDGET_FRAME_CSP : csp)) return;
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      log(`http error: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
      else res.destroy();
    }
  });
  const wss = new WebSocketServer({
    server,
    path: "/rpc",
    maxPayload: 16 * 1024 * 1024,
    verifyClient: ({ origin }: { origin?: string }) => originAllowed(origin, appOrigin),
  });

  wss.on("connection", (ws, req) => {
    const local = LOOPBACK.includes(req.socket.remoteAddress ?? "") && !Object.keys(req.headers).some(isProxyHeader);
    // Bytes of replies still in this socket's send buffer; they leave it when ws reports them written.
    let replying = 0;
    const wedged = () => {
      if (ws.bufferedAmount - replying <= MAX_WS_BUFFERED) return false;
      log(`dropped a client that stopped reading: ${ws.bufferedAmount} bytes unsent (${replying} of them replies)`);
      ws.terminate();
      return true;
    };
    const reply = (msg: unknown) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // A client that keeps asking and never reads still has an end.
      if (ws.bufferedAmount > 16 * MAX_WS_BUFFERED) {
        log(`dropped a client that stopped reading its replies: ${ws.bufferedAmount} bytes unsent`);
        ws.terminate();
        return;
      }
      const raw = JSON.stringify(msg);
      const n = Buffer.byteLength(raw);
      replying += n;
      ws.send(raw, () => { replying -= n; });
    };
    const s: Session = {
      authed: false,
      owner: false,
      local,
      expiresAt: null,
      // Only the app's own pages carry the session; a cookie on any other Origin is ignored.
      webOwner: auth && appOrigin !== null && req.headers.origin === appOrigin ? () => auth.verifySessionCookie(req) : null,
      viaCookie: false,
      hellos: 0,
      clientId: ctx.clients?.open(local) ?? null,
      unsubscribe: null,
      send: (msg) => {
        if (ws.readyState !== WebSocket.OPEN || wedged()) return;
        ws.send(JSON.stringify(msg));
      },
      sendRaw: (raw) => {
        if (ws.readyState !== WebSocket.OPEN || wedged()) return;
        ws.send(raw);
      },
      close: () => ws.close(1008, "session ended"),
    };
    ws.on("close", () => {
      s.closed = true;
      s.unsubscribe?.();
      ctx.dictation?.cancelOwner(s);
      if (s.clientId) ctx.clients?.close(s.clientId);
    });
    ws.on("error", (e) => log(`ws error: ${e.message}`));
    ws.on("message", async (data) => {
      let req: unknown;
      try {
        req = JSON.parse(data.toString());
      } catch {
        req = undefined;
      }
      const id = isRecord(req) && (typeof req.id === "number" || typeof req.id === "string") ? req.id : null;
      if (!isRecord(req) || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
        // JSON-RPC answers unparseable/invalid requests with `id: null`, outside the typed response shape.
        const code = req === undefined ? -32700 : -32600;
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: code === -32700 ? "parse error" : "invalid request" } }));
        return;
      }
      try {
        const result = await dispatch(req.method, req.params, s, ctx);
        if (id !== null) reply({ jsonrpc: "2.0", id, result: result ?? null });
      } catch (e) {
        if (id !== null) reply(errorResponse(id, e));
      }
    });
  });

  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(port, host, () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  return {
    server,
    port: typeof addr === "object" && addr !== null ? addr.port : port,
    async close() {
      for (const c of wss.clients) c.terminate();
      wss.close();
      const done = Promise.withResolvers<void>();
      server.close(() => done.resolve());
      await done.promise;
    },
  };
}
