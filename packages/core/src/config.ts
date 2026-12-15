import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { AUTONOMY_LEVELS, DEFAULT_AUTONOMY, type AskRule, type Autonomy, type HarnessSettings, type ModelRole, type ThinkingLevel, type ThreadMode } from "@apollo/protocol";
import { DEFAULT_ASK_RULES } from "./approval.js";
import { isRecord } from "./guards.js";
import { parseFallbackChain } from "./fallbacks.js";
import { RpcError } from "./store.js";

export type ToolPolicy = HarnessSettings["toolPolicy"][string];
/** What the owner trusted a plugin installed in-app with; see `installPlugin`. */
export interface PluginGrant {
  permissions: string[];
  secretRefs: string[];
}

export interface ApolloConfig {
  host: string;
  port: number;
  token: string | null;
  defaultModel: string | null;
  modelRoles: ModelRole[];
  /** Role for task calls that name none; null keeps the parent's model. */
  defaultAgentRole: string | null;
  defaultMode: ThreadMode;
  defaultAutonomy: Autonomy;
  toolPolicy: Record<string, ToolPolicy>;
  /** `askBefore_v1`: the owner's gates; the built-in defaults until the owner saves a list. */
  askBefore: AskRule[];
  memoryEnabled: boolean;
  disabledSkills: string[];
  disabledRules: string[];
  notificationsEnabled: boolean;
  /** Compaction settings; defaults apply when the owner never set them (compaction.ts). */
  compaction: { threshold: number; keepRecentTokens: number; idle: boolean };
  localOnly: boolean;
  /**
   * `remoteToken_v1`: the core's `token` also signs in a proxied or remote socket (an iPhone with a manual connection,
   * through Tailscale Serve or a LAN bind). Off by default: the token then works only on a direct loopback socket.
   * config.json only, never a `settings/update` key, so no client or agent can widen it.
   */
  remoteToken: boolean;
  plugins: {
    /** Absolute plugin directories (relative entries resolve against APOLLO_HOME). */
    paths: string[];
    settings: Record<string, Record<string, unknown>>;
    disabled: string[];
    /** Plugins installed through `plugins/install` start only within these grants; hand-listed paths have none. */
    granted: Record<string, PluginGrant>;
  };
  /**
   * The core's own browser sign-in (OpenID Connect, auth-web.ts). The cookie HMAC key comes only from `APOLLO_WEB_SESSION_KEY`.
   * `issuer`/`scope` null: taken from the running `owner-auth` plugin's `contributes.signIn`.
   */
  webAuth: {
    enabled: boolean;
    issuer: string | null;
    scope: string | null;
    clientId: string;
    /** `<app origin>/auth/callback`; its origin is the only remote browser Origin the WebSocket accepts. */
    redirectUri: string | null;
  };
}

/** `--home` flag, else `APOLLO_HOME`, else `~/.apollo`; creates the runtime layout. */
export function resolveHome(flag?: string): string {
  const home = resolve(flag ?? process.env.APOLLO_HOME ?? join(homedir(), ".apollo"));
  for (const dir of [home, join(home, "blobs"), join(home, "logs")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return home;
}

/**
 * Loads `<home>/.env`; owner-saved API keys override launch-env keys, other variables keep launch precedence.
 * Returns every key the file defines so runners can keep them out of child processes.
 * Values are never logged.
 */
export function loadEnvFile(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const path = join(home, ".env");
  if (!existsSync(path)) return [];
  const parsed = parseEnv(readFileSync(path, "utf8"));
  for (const [key, value] of Object.entries(parsed))
    if (value !== undefined && (env[key] === undefined || key === "APOLLO_IMAGE_API_KEY" || key === "APOLLO_ANTHROPIC_API_KEY")) env[key] = value;
  return Object.keys(parsed);
}
type ApiKeyName = "APOLLO_IMAGE_API_KEY" | "APOLLO_ANTHROPIC_API_KEY";
/** Owner-bound direct API keys live only in the private env file, never config or RPC results. */
export function apiKeyConfigured(home: string, name: ApiKeyName, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[name]) return true;
  const path = join(home, ".env");
  return existsSync(path) && Boolean(parseEnv(readFileSync(path, "utf8"))[name]);
}

/** Writes the key to the private `.env` and to `env`, so a plugin started from now on receives it. */
export function saveApiKey(home: string, name: ApiKeyName, value: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{16,1024}$/.test(value))
    invalid("provider key must be 16–1024 letters, digits, dots, underscores or hyphens");
  if (name === "APOLLO_ANTHROPIC_API_KEY" && typeof value === "string" && /^sk-ant-o(?:at|rt)/i.test(value))
    invalid("Use a Claude Console API key, not a Claude subscription OAuth token.");
  const path = join(home, ".env");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)))
    invalid(".env must be a private regular file");
  const original = stat ? readFileSync(path, "utf8") : "";
  const withoutOld = original.replace(new RegExp(`^[ \t]*(?:export[ \t]+)?${name}[ \t]*=[^\r\n]*(?:\r?\n|$)`, "gm"), "");
  writeAtomic(path, `${withoutOld}${withoutOld && !withoutOld.endsWith("\n") ? "\n" : ""}${name}=${value}\n`);
  env[name] = value as string;
}

/** Owner-saved plugin secrets, one private JSON object of name → value per plugin, inside the tool-guarded secrets tree. */
function pluginSecretsPath(home: string, pluginId: string): string {
  return join(home, "secrets", "plugin-settings", `${pluginId}.json`);
}

/** The plugin's saved secrets, read at each start. Errors never quote the file, which holds the values. */
export function readPluginSecrets(home: string, pluginId: string): Record<string, string> {
  const path = pluginSecretsPath(home, pluginId);
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON; fix or delete it`);
  }
  if (!isRecord(raw)) throw new Error(`${path} must be a JSON object`);
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/**
 * Saves (`value` a string) or forgets (null) one plugin secret. The caller checks the name is declared and granted.
 * Claude and image API keys keep their own validated RPCs, so the subscription-token guard cannot be bypassed here.
 */
export function savePluginSecret(home: string, pluginId: string, name: string, value: unknown): void {
  if (name === "APOLLO_ANTHROPIC_API_KEY" || name === "APOLLO_IMAGE_API_KEY")
    invalid(`set ${name} with ${name === "APOLLO_ANTHROPIC_API_KEY" ? "claude/key/set" : "image/key/set"}`);
  if (value !== null && (typeof value !== "string" || value === "" || value.length > 8192 || /[\0-\x1f\x7f]/.test(value)))
    invalid("value must be 1–8192 characters on one line");
  const path = pluginSecretsPath(home, pluginId);
  let saved: Record<string, string>;
  try {
    saved = readPluginSecrets(home, pluginId);
  } catch (e) {
    return invalid((e as Error).message);
  }
  if (value === null) delete saved[name];
  else saved[name] = value as string;
  if (Object.keys(saved).length === 0) return rmSync(path, { force: true });
  mkdirSync(join(home, "secrets", "plugin-settings"), { recursive: true, mode: 0o700 });
  writeAtomic(path, `${JSON.stringify(saved, null, 2)}\n`);
}

const MODES: readonly ThreadMode[] = ["plan", "normal", "orchestrate"];
const AUTONOMIES: readonly Autonomy[] = AUTONOMY_LEVELS;
const POLICIES: readonly ToolPolicy[] = ["allow", "ask", "deny"];
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/;
// `/` for one MCP server tool: `mcp_call:<server>/<tool>`.
const TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;
const MODEL_ID = /^[^\s/]+\/\S+$/;
const MAX_LIST = 1000;
const MAX_PLUGIN_SETTINGS_BYTES = 64 * 1024;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const pick = <T extends string>(v: unknown, values: readonly T[], fallback: T): T => (values.includes(v as T) ? (v as T) : fallback);

function readRaw(home: string): Record<string, unknown> {
  const path = join(home, "config.json");
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  return isRecord(raw) ? raw : {};
}

// ---------- Model roles ----------

const ROLE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const THINKING: readonly ThinkingLevel[] = ["auto", "none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const MAX_ROLES = 24;
/** Starting roles, named as in OMP's modelRoles. All unassigned until the owner picks a model for each. */
export const DEFAULT_ROLES: readonly ModelRole[] = [
  { name: "fast_scout", description: "Searching, reading files and summarising.", model: null, thinking: "auto" },
  { name: "fast_work", description: "Mechanical edits, renames and small fixes.", model: null, thinking: "auto" },
  { name: "builder", description: "Implementing features and multi-file changes.", model: null, thinking: "auto" },
  { name: "review_model", description: "Code review, verification and finding bugs.", model: null, thinking: "auto" },
  { name: "designer", description: "UI, layout and visual design work.", model: null, thinking: "auto" },
  { name: "plan", description: "Planning, architecture and hard reasoning.", model: null, thinking: "auto" },
  { name: "advisor", description: "Reviews the chat's work each round while the advisor is on (/advisor). Not offered to subagents.", model: null, thinking: "auto" },
];

/** The built-in role the advisor reviews with; never a task role. Saved role lists from before it get it appended. */
export const ADVISOR_ROLE = "advisor";
const withAdvisor = (roles: ModelRole[]): ModelRole[] =>
  roles.some((r) => r.name === ADVISOR_ROLE) || roles.length >= MAX_ROLES ? roles : [...roles, { ...DEFAULT_ROLES.find((r) => r.name === ADVISOR_ROLE)! }];

/** Roles in a settings patch: unique names, a plain description, `<provider>/<model>` or null, a known effort. */
export function validateRoles(v: unknown): ModelRole[] {
  if (!Array.isArray(v) || v.length > MAX_ROLES) return invalid(`modelRoles_v1 must be an array of at most ${MAX_ROLES} roles`);
  const seen = new Set<string>();
  return v.map((r, i) => {
    if (!isRecord(r)) return invalid(`modelRoles_v1[${i}] must be an object`);
    const { name, description, model, thinking, fallbacks } = r;
    if (typeof name !== "string" || !ROLE_NAME.test(name)) return invalid(`modelRoles_v1[${i}].name must match ${ROLE_NAME}`);
    if (seen.has(name)) return invalid(`role ${name} is listed twice`);
    seen.add(name);
    if (typeof description !== "string" || description.length > 200) return invalid(`modelRoles_v1[${i}].description must be text of at most 200 characters`);
    if (model !== null && (typeof model !== "string" || model.length > 256 || !MODEL_ID.test(model))) return invalid(`role ${name}: model must be null or <provider>/<model>`);
    if (!THINKING.includes(thinking as ThinkingLevel)) return invalid(`role ${name}: thinking must be one of ${THINKING.join(", ")}`);
    const chain = parseFallbackChain(fallbacks) ?? [];
    const routes = new Set(model ? [model as string] : []);
    for (const f of chain) {
      if (!MODEL_ID.test(f.model)) invalid(`role ${name}: fallback ${f.model} must be <provider>/<model>`);
      if (routes.has(f.model)) invalid(`role ${name}: ${f.model} is listed twice`);
      routes.add(f.model);
    }
    if (chain.length && !model) invalid(`role ${name}: set a model before its fallbacks`);
    return { name, description: description.trim(), model: model as string | null, thinking: thinking as ThinkingLevel, ...(chain.length ? { fallbacks: chain } : {}) };
  });
}

/** Saved roles, or the defaults when none are saved; a malformed saved list falls back to the defaults. */
function loadRoles(v: unknown): ModelRole[] {
  if (v === undefined) return DEFAULT_ROLES.map((r) => ({ ...r }));
  try { return withAdvisor(validateRoles(v)); } catch { return DEFAULT_ROLES.map((r) => ({ ...r })); }
}

const MAX_ASK_RULES = 100;
/** One gate: both fields non-empty text of at most 200 characters, nothing else. */
function askRule(v: unknown, i: number): AskRule {
  if (!isRecord(v) || Object.keys(v).some((k) => k !== "match" && k !== "say")) return invalid(`askBefore_v1[${i}] must be {match, say}`);
  const match = typeof v.match === "string" ? v.match.trim() : "";
  const say = typeof v.say === "string" ? v.say.trim() : "";
  if (!match || match.length > 200) return invalid(`askBefore_v1[${i}].match must be 1 to 200 characters`);
  if (!say || say.length > 200) return invalid(`askBefore_v1[${i}].say must be 1 to 200 characters`);
  return { match, say };
}
function validateAskRules(v: unknown): AskRule[] {
  if (!Array.isArray(v) || v.length > MAX_ASK_RULES) return invalid(`askBefore_v1 must be a list of at most ${MAX_ASK_RULES} rules`);
  return v.map(askRule);
}
/** config.json's list, or the defaults when it was never saved; a broken list falls back to the defaults. */
function loadAskRules(v: unknown): AskRule[] {
  if (v === undefined) return DEFAULT_ASK_RULES.map((r) => ({ ...r }));
  try { return validateAskRules(v); } catch { return DEFAULT_ASK_RULES.map((r) => ({ ...r })); }
}

/** Reads `<home>/config.json`; a missing file means defaults, a malformed one is fatal. Invalid fields fall back to defaults. */
export function loadConfig(home: string): ApolloConfig {
  const c = readRaw(home);
  const p: Record<string, unknown> = isRecord(c.plugins) ? c.plugins : {};
  const w: Record<string, unknown> = isRecord(c.webAuth) ? c.webAuth : {};
  const settings: Record<string, Record<string, unknown>> = {};
  if (isRecord(p.settings)) for (const [id, s] of Object.entries(p.settings)) if (isRecord(s)) settings[id] = s;
  const granted: Record<string, PluginGrant> = {};
  if (isRecord(p.granted))
    for (const [id, g] of Object.entries(p.granted)) if (isRecord(g)) granted[id] = { permissions: strings(g.permissions), secretRefs: strings(g.secretRefs) };
  const toolPolicy: Record<string, ToolPolicy> = {};
  if (isRecord(c.toolPolicy)) for (const [name, v] of Object.entries(c.toolPolicy)) if (TOOL_NAME.test(name) && POLICIES.includes(v as ToolPolicy)) toolPolicy[name] = v as ToolPolicy;
  const model = nonEmpty(c.defaultModel);
  return {
    host: nonEmpty(c.host) ?? "127.0.0.1",
    port: Number.isInteger(c.port) ? (c.port as number) : 7345,
    token: nonEmpty(c.token),
    defaultModel: model !== null && MODEL_ID.test(model) ? model : null,
    modelRoles: loadRoles(c.modelRoles_v1),
    defaultAgentRole: typeof c.defaultAgentRole_v1 === "string" && ROLE_NAME.test(c.defaultAgentRole_v1) ? c.defaultAgentRole_v1 : null,
    defaultMode: pick(c.defaultMode, MODES, "normal"),
    // "max" (Unrestricted) existed briefly on 2026-11-17 and is Full access now.
    defaultAutonomy: c.defaultAutonomy === "max" ? "high" : pick(c.defaultAutonomy, AUTONOMIES, DEFAULT_AUTONOMY),
    toolPolicy,
    askBefore: loadAskRules(c.askBefore_v1),
    memoryEnabled: c.memoryEnabled !== false,
    disabledSkills: strings(c.disabledSkills),
    disabledRules: strings(c.disabledRules),
    notificationsEnabled: c.notificationsEnabled !== false,
    compaction: {
      threshold: validFraction(c.compactionThreshold_v1) ?? DEFAULT_COMPACTION_THRESHOLD,
      keepRecentTokens: validKeepRecent(c.compactionKeepRecent_v1) ?? DEFAULT_KEEP_RECENT_TOKENS,
      idle: c.compactionIdle_v1 !== false,
    },
    localOnly: c.localOnly_v1 === true,
    remoteToken: c.remoteToken_v1 === true,
    plugins: { paths: strings(p.paths).map((d) => resolve(home, d)), settings, disabled: strings(p.disabled), granted },
    webAuth: {
      enabled: w.enabled === true,
      issuer: nonEmpty(w.issuer),
      scope: nonEmpty(w.scope),
      clientId: nonEmpty(w.clientId) ?? "apollo-web",
      redirectUri: nonEmpty(w.redirectUri),
    },
  };
}

/**
 * A home's first start, before `loadConfig`: a missing config.json is created with a random token (32 bytes, base64url)
 * and `plugins.disabled` = `offByDefault()` (the bundled plugins whose manifest says `offByDefault`), as the desktop app
 * does for the homes it creates (apps/desktop core.ts `prepareLocalCore`). A config with no `token` key gets one, every
 * other key kept. An explicit `"token": null` (or `""`) is the owner's choice of tokenless direct-loopback hellos and is
 * left alone; so is a file that is not a JSON object. Written owner-only (0600 on POSIX; on Windows the file takes the
 * home folder's ACL). The token is never logged. Returns what it did, for the caller's log line.
 */
export function prepareHome(home: string, offByDefault: () => string[]): "created" | "token-added" | null {
  const path = join(home, "config.json");
  if (!existsSync(path)) {
    writeAtomic(path, `${JSON.stringify({ token: newToken(), plugins: { disabled: offByDefault() } }, null, 2)}\n`);
    return "created";
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // loadConfig reports the malformed file
  }
  if (!isRecord(raw) || "token" in raw) return null;
  writeAtomic(path, `${JSON.stringify({ ...raw, token: newToken() }, null, 2)}\n`);
  return "token-added";
}

const newToken = () => randomBytes(32).toString("base64url");

/**
 * One-time and idempotent, after `prepareHome` and `loadConfig`: image_generate no longer defaults to the ChatGPT route,
 * so a home that never chose an image provider keeps the route it has used so far. When
 * `plugins.settings["image-generate"].provider` is unset, no image `model` is set (that older setup means LiteLLM and
 * still does), and a codex-agent plugin is discovered (`codexDiscovered`), it writes `provider: "chatgpt"` into
 * config.json, every other key kept (atomic, owner-only, like other config writes), and into `config` in memory.
 * Anything else, including a second run, is left alone. Returns whether it wrote.
 */
export function pinImageProvider(home: string, config: ApolloConfig, codexDiscovered: boolean): boolean {
  if (!codexDiscovered) return false;
  const path = join(home, "config.json");
  if (!existsSync(path)) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false; // loadConfig reports the malformed file
  }
  if (!isRecord(raw)) return false;
  const plugins: Record<string, unknown> = isRecord(raw.plugins) ? raw.plugins : {};
  if (raw.plugins !== undefined && !isRecord(raw.plugins)) return false;
  const settings: Record<string, unknown> = isRecord(plugins.settings) ? plugins.settings : {};
  if (plugins.settings !== undefined && !isRecord(plugins.settings)) return false;
  const current = settings["image-generate"];
  if (current !== undefined && !isRecord(current)) return false;
  const own: Record<string, unknown> = isRecord(current) ? current : {};
  if (own.provider !== undefined) return false;
  if (typeof own.model === "string" && own.model.trim()) return false;
  const next = { ...own, provider: "chatgpt" };
  writeAtomic(path, `${JSON.stringify({ ...raw, plugins: { ...plugins, settings: { ...settings, "image-generate": next } } }, null, 2)}\n`);
  config.plugins.settings = { ...config.plugins.settings, "image-generate": { ...config.plugins.settings["image-generate"], provider: "chatgpt" } };
  return true;
}

// ---------- Secrets: never returned, never accepted ----------

/** Setting keys that hold credentials. `*Ref`/`*Env` keys name an env var and are allowed. */
/** Ids with a settings block in config.json but no installed plugin; their settings are kept, never applied or dropped. */
export function orphanedPluginSettings(config: ApolloConfig, installed: readonly string[]): string[] {
  return Object.keys(config.plugins.settings).filter((id) => !installed.includes(id)).sort();
}

export function isSecretKey(key: string): boolean {
  const k = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (/(refs?|env)$/.test(k)) return false;
  return /secret|passw|apikey|authorization|bearer|credential|privatekey|cookie|token$/.test(k);
}

/** Values shaped like credentials regardless of key (provider keys, PATs, bearer headers, JWTs, PEM). */
export function isSecretValue(v: string): boolean {
  return /^(sk-|sk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abps]-|AKIA[0-9A-Z]{12})/.test(v) || /^bearer\s/i.test(v) || /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v) || v.includes("-----BEGIN");
}

/** Copy of a plugin settings object without secret-named keys (recursive). */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (!isRecord(v)) return v;
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (isSecretKey(k) ? [] : [[k, redact(x)]])));
}

/** The client-visible settings. Secret-named plugin settings are omitted. */
/** Defaults for OMP-style compaction controls (compaction.ts comments explain what each does). */
export const DEFAULT_COMPACTION_THRESHOLD = 0.5;
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const MIN_COMPACTION_THRESHOLD = 0.2;
export const MAX_COMPACTION_THRESHOLD = 0.9;
export const MAX_KEEP_RECENT_TOKENS = 200_000;

function validFraction(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= MIN_COMPACTION_THRESHOLD && v <= MAX_COMPACTION_THRESHOLD ? v : null;
}

function validKeepRecent(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_KEEP_RECENT_TOKENS ? v : null;
}

export function harnessSettings(c: ApolloConfig): HarnessSettings {
  return {
    defaultModel: c.defaultModel,
    modelRoles_v1: c.modelRoles.map((r) => ({ ...r })),
    defaultAgentRole_v1: c.defaultAgentRole,
    defaultMode: c.defaultMode,
    defaultAutonomy: c.defaultAutonomy,
    toolPolicy: { ...c.toolPolicy },
    askBefore_v1: c.askBefore.map((r) => ({ ...r })),
    memoryEnabled: c.memoryEnabled,
    disabledSkills: [...c.disabledSkills],
    disabledRules: [...c.disabledRules],
    disabledPlugins: [...c.plugins.disabled],
    pluginSettings: Object.fromEntries(Object.entries(c.plugins.settings).map(([id, s]) => [id, redact(s) as Record<string, unknown>])),
    notificationsEnabled: c.notificationsEnabled,
    compactionThreshold_v1: c.compaction.threshold,
    compactionKeepRecent_v1: c.compaction.keepRecentTokens,
    compactionIdle_v1: c.compaction.idle,
    localOnly_v1: c.localOnly,
  };
}

// ---------- Validation (trust boundary) ----------

const invalid = (msg: string): never => {
  throw new RpcError("invalid_params", msg);
};

function names(v: unknown, key: string, re?: RegExp): string[] {
  if (!Array.isArray(v) || v.length > MAX_LIST) return invalid(`${key} must be an array of at most ${MAX_LIST} strings`);
  for (const s of v)
    if (typeof s !== "string" || s === "" || s.length > 256 || (re && !re.test(s))) invalid(`${key} entries must be non-empty names${re ? ` matching ${re}` : ""}`);
  return [...new Set(v as string[])];
}

/** Plain JSON only; rejects secret-named keys and credential-shaped strings anywhere in the tree. */
function checkJson(v: unknown, path: string): void {
  if (v === null || typeof v === "boolean") return;
  if (typeof v === "number") return void (Number.isFinite(v) || invalid(`${path} must be a finite number`));
  if (typeof v === "string") return void (isSecretValue(v) && invalid(`${path} looks like a credential; store secrets in .env`));
  if (Array.isArray(v)) return v.forEach((x, i) => checkJson(x, `${path}[${i}]`));
  if (!isRecord(v)) return invalid(`${path} must be JSON`);
  for (const [k, x] of Object.entries(v)) {
    if (isSecretKey(k)) invalid(`${path}.${k} is a secret; store secrets in .env`);
    checkJson(x, `${path}.${k}`);
  }
}

/** Validates a `settings/update` patch. Unknown keys (including `token`) are rejected. */
export function validatePatch(patch: unknown): Partial<HarnessSettings> {
  if (!isRecord(patch)) return invalid("patch must be an object");
  const out: Partial<HarnessSettings> = {};
  for (const [key, v] of Object.entries(patch)) {
    switch (key) {
      case "defaultModel":
        out.defaultModel = v === null ? null : typeof v === "string" && v.length <= 256 && MODEL_ID.test(v) ? v : invalid("defaultModel must be null or <provider>/<model>");
        break;
      case "modelRoles_v1":
        out.modelRoles_v1 = validateRoles(v);
        break;
      case "defaultAgentRole_v1":
        out.defaultAgentRole_v1 = v === null ? null : typeof v === "string" && ROLE_NAME.test(v) ? v : invalid(`defaultAgentRole_v1 must be null or a role name matching ${ROLE_NAME}`);
        break;
      case "defaultMode":
        out.defaultMode = MODES.includes(v as ThreadMode) ? (v as ThreadMode) : invalid(`defaultMode must be one of ${MODES.join(", ")}`);
        break;
      case "defaultAutonomy":
        out.defaultAutonomy = AUTONOMIES.includes(v as Autonomy) ? (v as Autonomy) : invalid(`defaultAutonomy must be one of ${AUTONOMIES.join(", ")}`);
        break;
      case "memoryEnabled":
      case "notificationsEnabled":
        out[key] = typeof v === "boolean" ? v : invalid(`${key} must be a boolean`);
        break;
      case "compactionThreshold_v1":
        out[key] = validFraction(v) ?? invalid(`${key} must be a number from 0.2 to 0.9`);
        break;
      case "compactionKeepRecent_v1":
        out[key] = validKeepRecent(v) ?? invalid(`${key} must be a whole number of tokens from 0 to ${MAX_KEEP_RECENT_TOKENS}`);
        break;
      case "compactionIdle_v1":
      case "localOnly_v1":
        out[key] = typeof v === "boolean" ? v : invalid(`${key} must be a boolean`);
        break;
      case "disabledSkills":
      case "disabledRules":
        out[key] = names(v, key);
        break;
      case "disabledPlugins":
        out.disabledPlugins = names(v, key, PLUGIN_ID);
        break;
      case "toolPolicy": {
        if (!isRecord(v) || Object.keys(v).length > MAX_LIST) return invalid(`toolPolicy must be an object of at most ${MAX_LIST} entries`);
        for (const [name, policy] of Object.entries(v)) {
          if (!TOOL_NAME.test(name)) invalid(`toolPolicy key ${JSON.stringify(name)} is not a tool name`);
          if (!POLICIES.includes(policy as ToolPolicy)) invalid(`toolPolicy.${name} must be one of ${POLICIES.join(", ")}`);
        }
        out.toolPolicy = { ...(v as Record<string, ToolPolicy>) };
        break;
      }
      case "askBefore_v1":
        out.askBefore_v1 = validateAskRules(v);
        break;
      case "pluginSettings": {
        if (!isRecord(v)) return invalid("pluginSettings must be an object");
        for (const [id, s] of Object.entries(v)) {
          if (!PLUGIN_ID.test(id)) invalid(`pluginSettings key ${JSON.stringify(id)} is not a plugin id`);
          if (!isRecord(s)) invalid(`pluginSettings.${id} must be an object`);
          checkJson(s, `pluginSettings.${id}`);
        }
        if (JSON.stringify(v).length > MAX_PLUGIN_SETTINGS_BYTES) invalid("pluginSettings is too large");
        out.pluginSettings = structuredClone(v as Record<string, Record<string, unknown>>);
        break;
      }
      default:
        invalid(`unknown setting ${JSON.stringify(key)}`);
    }
  }
  return out;
}

/** Secret-named keys already in `prev` (set by hand in config.json) survive a client update that cannot see them. */
function keepSecrets(next: Record<string, unknown>, prev: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!prev) return next;
  const kept: Record<string, unknown> = { ...next };
  for (const [k, x] of Object.entries(prev)) {
    const n = next[k];
    if (isSecretKey(k)) kept[k] = x;
    else if (isRecord(x) && isRecord(n)) kept[k] = keepSecrets(n, x);
  }
  return kept;
}

function nextPlugins(config: ApolloConfig, patch: Partial<HarnessSettings>): { settings: Record<string, Record<string, unknown>>; disabled: string[] } {
  const settings = patch.pluginSettings
    ? { ...config.plugins.settings, ...Object.fromEntries(Object.entries(patch.pluginSettings).map(([id, s]) => [id, keepSecrets(s, config.plugins.settings[id])])) }
    : config.plugins.settings;
  return { settings, disabled: patch.disabledPlugins ?? config.plugins.disabled };
}

const TYPES: Record<string, (x: unknown) => boolean> = {
  string: (x) => typeof x === "string",
  boolean: (x) => typeof x === "boolean",
  number: (x) => typeof x === "number",
  integer: (x) => Number.isInteger(x),
  array: Array.isArray,
  object: isRecord,
  null: (x) => x === null,
};

/**
 * Checks plugin settings against the manifest's `settingsSchema`: top-level `properties` with `type`, `enum`,
 * `minimum`/`maximum`, and `additionalProperties: false`.
 */
// ponytail: no nested/oneOf/pattern keywords (unknown keywords pass); add a schema library when a manifest relies on them.
function checkSchema(v: Record<string, unknown>, schema: Record<string, unknown> | undefined, path: string): void {
  if (!schema || !isRecord(schema.properties)) return;
  for (const [k, x] of Object.entries(v)) {
    const s = schema.properties[k];
    if (!isRecord(s)) {
      if (schema.additionalProperties === false) invalid(`${path}.${k} is not a setting of this plugin`);
      continue;
    }
    const types = [s.type].flat().filter((t): t is string => typeof t === "string" && t in TYPES);
    if (types.length && !types.some((t) => TYPES[t](x))) invalid(`${path}.${k} must be ${types.join(" or ")}`);
    if (Array.isArray(s.enum) && !s.enum.includes(x)) invalid(`${path}.${k} must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
    if (typeof x === "number" && ((typeof s.minimum === "number" && x < s.minimum) || (typeof s.maximum === "number" && x > s.maximum)))
      invalid(`${path}.${k} must be between ${s.minimum ?? "-∞"} and ${s.maximum ?? "∞"}`);
  }
}

/**
 * Ids of plugins whose settings or enablement `patch` changes; they must be stopped, restarted or started.
 * Changed settings must satisfy the plugin's `settingsSchema` (`schemaOf`), else nothing is applied.
 */
export function pluginChanges(config: ApolloConfig, patch: Partial<HarnessSettings>, schemaOf: (id: string) => Record<string, unknown> | undefined): string[] {
  const { settings, disabled } = nextPlugins(config, patch);
  const ids = new Set([...Object.keys(settings), ...disabled, ...config.plugins.disabled]);
  return [...ids].filter((id) => {
    const settingsChanged = JSON.stringify(settings[id]) !== JSON.stringify(config.plugins.settings[id]);
    if (settingsChanged) checkSchema(settings[id], schemaOf(id), `pluginSettings.${id}`);
    return settingsChanged || disabled.includes(id) !== config.plugins.disabled.includes(id);
  });
}

/**
 * Applies a validated patch to `config` in place and persists it to `<home>/config.json`
 * (atomic temp-file rename, mode 0600; unrelated keys preserved; `.env` untouched).
 * Plugin changes (`pluginChanges`) are the caller's to apply to running plugins.
 */
export function applySettings(home: string, config: ApolloConfig, patch: Partial<HarnessSettings>): void {
  const { settings, disabled } = nextPlugins(config, patch);
  const raw = readRaw(home);
  const rawPlugins: Record<string, unknown> = isRecord(raw.plugins) ? raw.plugins : {};
  const next = {
    defaultModel: patch.defaultModel !== undefined ? patch.defaultModel : config.defaultModel,
    modelRoles_v1: patch.modelRoles_v1 ?? config.modelRoles,
    defaultAgentRole_v1: patch.defaultAgentRole_v1 !== undefined ? patch.defaultAgentRole_v1 : config.defaultAgentRole,
    defaultMode: patch.defaultMode ?? config.defaultMode,
    defaultAutonomy: patch.defaultAutonomy ?? config.defaultAutonomy,
    toolPolicy: patch.toolPolicy ?? config.toolPolicy,
    memoryEnabled: patch.memoryEnabled ?? config.memoryEnabled,
    disabledSkills: patch.disabledSkills ?? config.disabledSkills,
    disabledRules: patch.disabledRules ?? config.disabledRules,
    notificationsEnabled: patch.notificationsEnabled ?? config.notificationsEnabled,
    // Written only once the owner saves a list, so an untouched install keeps following the built-in defaults.
    ...(patch.askBefore_v1 !== undefined || raw.askBefore_v1 !== undefined ? { askBefore_v1: patch.askBefore_v1 ?? config.askBefore } : {}),
  };
  writeAtomic(join(home, "config.json"), `${JSON.stringify({ ...raw, ...next, plugins: { ...rawPlugins, settings, disabled } }, null, 2)}\n`);
  const { modelRoles_v1: roles, defaultAgentRole_v1: defaultAgentRole, askBefore_v1: askBefore, ...rest } = next;
  Object.assign(config, rest, { modelRoles: roles, defaultAgentRole }, askBefore ? { askBefore: askBefore.map((r) => ({ ...r })) } : {});
  config.plugins.settings = settings;
  config.plugins.disabled = disabled;
}

/**
 * `plugins/install`: `ack` must repeat the manifest's permissions and secretRefs exactly, the owner's explicit grant.
 * Persists the folder in `plugins.paths` (once), pins the grant and enables the plugin.
 */
export function installPlugin(
  home: string,
  config: ApolloConfig,
  dir: string,
  manifest: { id: string; permissions: string[]; secretRefs?: string[] },
  ack: { permissions: unknown; secretRefs: unknown },
): void {
  const grant: PluginGrant = { permissions: names(ack.permissions, "permissions"), secretRefs: names(ack.secretRefs, "secretRefs") };
  for (const [granted, asked] of [[grant.permissions, manifest.permissions], [grant.secretRefs, manifest.secretRefs ?? []]])
    if (granted.length !== new Set(asked).size || !granted.every((x) => asked.includes(x)))
      invalid(`grant exactly what ${manifest.id} asks for: permissions [${manifest.permissions.join(", ")}], secretRefs [${(manifest.secretRefs ?? []).join(", ")}]`);
  const raw = readRaw(home);
  const rawPlugins: Record<string, unknown> = isRecord(raw.plugins) ? raw.plugins : {};
  const known = config.plugins.paths.includes(dir);
  const paths = known ? rawPlugins.paths : [...strings(rawPlugins.paths), dir];
  const granted = { ...config.plugins.granted, [manifest.id]: grant };
  const disabled = config.plugins.disabled.filter((id) => id !== manifest.id);
  writeAtomic(join(home, "config.json"), `${JSON.stringify({ ...raw, plugins: { ...rawPlugins, paths, granted, disabled } }, null, 2)}\n`);
  if (!known) config.plugins.paths = [...config.plugins.paths, dir];
  config.plugins.granted = granted;
  config.plugins.disabled = disabled;
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    rmSync(tmp, { force: true });
    throw e;
  }
}
