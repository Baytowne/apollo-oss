// MCP client bridge: reads Apollo-owned `<home>/import/mcp.json`, connects lazily over stdio or
// Streamable HTTP via the MCP SDK, and exposes bounded list/call operations. `${VAR}` references
// resolve only from the plugin's declared secrets. HTTP entries may carry a client-credentials `auth` whose type
// names a pinned token service (plugin setting `serviceTokens`): the bridge itself mints short-lived service JWTs
// from a declared client secret, so no auth broker.
// HTTP entries with `auth: {type:"oauth"}` use the owner's own sign-in (oauth.ts), stored by this plugin.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ToolImage, ToolResult } from "@apollo/plugin-sdk";
import type { McpServerInfo, ProviderAuthState } from "@apollo/protocol";
import { OAuthSession, parseOAuthConfig } from "./oauth.js";

export const MAX_ARGS_BYTES = 64 * 1024;
export const MAX_OUTPUT_CHARS = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;
const MAX_TOOLS = 500;
const MAX_DESCRIPTION_CHARS = 1_000;
const STDERR_TAIL_CHARS = 2_000;
const TRUNCATED = "\n…[truncated]";
const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Tokens are refreshed this long before `expires_in` runs out. */
const TOKEN_REFRESH_SKEW_MS = 60_000;
const KEPT_TOKENS = 4;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) + TRUNCATED : s);
const timeoutOf = (v: unknown, fallback: number) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? Math.min(v, MAX_TIMEOUT_MS) : fallback;

export interface McpToolSummary {
  server: string;
  name: string;
  description: string;
  inputSchema: Json;
}

/**
 * A pinned client-credentials token service, from the plugin's `serviceTokens` setting (the owner's config or another
 * installed plugin's `settingsFor`), never from mcp.json: an entry whose `auth.type` names it may send its declared
 * secret only to `tokenUrl`, for one of `audiences`, and the bearer only to an https url on one of `hosts`.
 */
export interface ServiceTokenRule {
  type: string;
  tokenUrl: string;
  hosts: string[];
  audiences: string[];
}

interface ServiceAuth {
  clientId: string;
  audience: string;
  secret: string;
  tokenUrl: string;
}

/** Valid rules from the `serviceTokens` setting; a malformed one is dropped with a reason in `errors`. */
export function parseServiceTokenRules(raw: unknown, errors: string[] = []): ServiceTokenRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("serviceTokens must be an array");
    return [];
  }
  const strs = (v: unknown) => (Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s !== "") ? (v as string[]) : null);
  return raw.flatMap((r, i) => {
    const hosts = isObject(r) ? strs(r.hosts) : null;
    const audiences = isObject(r) ? strs(r.audiences) : null;
    const ok = isObject(r) && typeof r.type === "string" && r.type !== "" && r.type !== "oauth" && typeof r.tokenUrl === "string" && URL.canParse(r.tokenUrl) && new URL(r.tokenUrl).protocol === "https:";
    if (!ok || !hosts || !audiences) {
      errors.push(`serviceTokens[${i}] needs type, an https tokenUrl, hosts and audiences`);
      return [];
    }
    return [{ type: r.type as string, tokenUrl: new URL(r.tokenUrl as string).href, hosts: hosts.map((h) => h.toLowerCase()), audiences }];
  });
}

type Spec =
  | { kind: "stdio"; command: string; args: string[]; env: Record<string, string>; cwd?: string }
  | { kind: "http"; url: URL; headers: Record<string, string>; auth: ServiceAuth | null };

interface Entry {
  info: McpServerInfo;
  spec: Spec | null;
  timeoutMs: number;
  client: Promise<Client> | null;
  tools: McpToolSummary[] | null;
  stderr: string;
  token: { value: string; refreshAt: number } | null;
  minting: Promise<string> | null;
  /** Owner sign-in for `auth.type: "oauth"` servers, kept even when the server is disabled so it can sign in first. */
  oauth: OAuthSession | null;
  /** The config entry as written, and its key-order-independent form: a reload compares these to spot changes. */
  raw: unknown;
  rawKey: string;
  /** Set once a reload removed or replaced this entry; its connection is closed and its calls settle with this reason. */
  retired: string | null;
}

/** JSON with object keys sorted, so reordering keys in the config file is not a change. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** What ties an OAuth sign-in to its server: the URL and the oauth settings. Other edits keep the same session. */
const oauthKey = (raw: unknown) => (isObject(raw) ? stableJson({ url: raw.url, auth: raw.auth }) : "");

/** Replaces `${VAR}` / `${VAR:-default}` from `env` only; unresolved names land in `missing`. */
export function expandRefs(value: string, env: Record<string, string>, missing: Set<string>): string {
  return value.replace(REF, (_m, name: string, fallback: string | undefined) => {
    const v = Object.hasOwn(env, name) ? env[name] : undefined;
    if (v) return v;
    if (fallback !== undefined) return fallback;
    missing.add(name);
    return "";
  });
}

function transportOf(raw: Json): McpServerInfo["transport"] | null {
  const t = raw.type ?? raw.transport ?? (raw.url !== undefined ? "http" : "stdio");
  if (t === "stdio") return "stdio";
  if (t === "http" || t === "streamable-http" || t === "streamableHttp") return "http";
  if (t === "sse") return "sse";
  return null;
}

function strings(v: unknown, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) throw new Error(`${what} must be an array of strings`);
  return v;
}

function stringMap(v: unknown, what: string, expand: (s: string) => string): Record<string, string> {
  if (v === undefined) return {};
  if (!isObject(v)) throw new Error(`${what} must be an object`);
  const out: Record<string, string> = {};
  for (const [k, s] of Object.entries(v)) {
    if (typeof s !== "string") throw new Error(`${what}.${k} must be a string`);
    out[k] = expand(s);
  }
  return out;
}

/**
 * `auth: {type, clientId, audience, secretRef, tokenUrl?}` where `type` names a `serviceTokens` rule. The client
 * secret comes only from the plugin's declared secrets; the token endpoint, audiences and hosts are pinned by the rule,
 * so an mcp.json edit cannot redirect the secret or the bearer. A service-token-shaped auth (it has a `secretRef`)
 * with no rule is an error; other auth types (e.g. imported OAuth metadata) are left to `headers`.
 */
function parseAuth(raw: unknown, url: URL, env: Record<string, string>, missing: Set<string>, rules: ServiceTokenRule[]): ServiceAuth | null {
  if (!isObject(raw) || typeof raw.type !== "string") return null;
  const rule = rules.find((r) => r.type === raw.type);
  if (!rule) {
    if (raw.secretRef !== undefined && raw.type !== "oauth") throw new Error(`${raw.type} auth has no serviceTokens rule in the mcp-bridge settings`);
    return null;
  }
  const what = `${rule.type} auth`;
  if (typeof raw.clientId !== "string" || raw.clientId === "") throw new Error(`${what} needs a clientId`);
  if (typeof raw.audience !== "string" || !rule.audiences.includes(raw.audience)) throw new Error(`${what} audience must be one of ${rule.audiences.join(", ")}`);
  if (raw.tokenUrl !== undefined && (typeof raw.tokenUrl !== "string" || !URL.canParse(raw.tokenUrl) || new URL(raw.tokenUrl).href !== rule.tokenUrl)) {
    throw new Error(`${what} tokenUrl must be ${rule.tokenUrl}`);
  }
  if (typeof raw.secretRef !== "string" || !SECRET_NAME.test(raw.secretRef)) throw new Error(`${what} needs a secretRef name`);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !rule.hosts.some((h) => host === h || host.endsWith(`.${h}`))) {
    throw new Error(`${what} requires an https url on ${rule.hosts.join(", ")}`);
  }
  const secret = Object.hasOwn(env, raw.secretRef) ? env[raw.secretRef] : "";
  if (!secret) missing.add(raw.secretRef);
  return { clientId: raw.clientId, audience: raw.audience, secret, tokenUrl: rule.tokenUrl };
}

function parseEntry(name: string, raw: unknown, env: Record<string, string>, defaultTimeoutMs: number, oauthOf: (name: string, raw: Json) => OAuthSession, rules: ServiceTokenRule[] = []): Entry {
  let oauth: OAuthSession | null = null;
  const entry = (transport: McpServerInfo["transport"], state: McpServerInfo["state"], error: string | null, spec: Spec | null = null, timeoutMs = defaultTimeoutMs): Entry => ({
    info: { name, transport, state, error },
    spec,
    timeoutMs,
    client: null,
    tools: null,
    stderr: "",
    token: null,
    minting: null,
    oauth,
    raw,
    rawKey: stableJson(raw),
    retired: null,
  });
  if (!isObject(raw)) return entry("stdio", "error", "server entry must be an object");
  const transport = transportOf(raw);
  if (!transport) return entry("stdio", "error", `unsupported transport ${JSON.stringify(raw.type ?? raw.transport)}`);
  if (transport === "http" && isObject(raw.auth) && raw.auth.type === "oauth") {
    try {
      oauth = oauthOf(name, raw);
    } catch (e) {
      return entry(transport, "error", errorMessage(e));
    }
    if (oauth.configError) return entry(transport, "error", `oauth: ${oauth.configError}`);
  }
  if (raw.enabled === false || raw.disabled === true) return entry(transport, "disabled", "disabled in MCP config");
  if (transport === "sse") return entry(transport, "error", "legacy SSE transport is not supported; use Streamable HTTP");
  const missing = new Set<string>();
  if (raw.needsSecret === true) return entry(transport, "disabled", "needs an Apollo secret reference");
  // An OAuth server's bearer comes from its sign-in, not from the imported `${VAR}` Authorization secret.
  for (const ref of !oauth && Array.isArray(raw.needsSecret) ? raw.needsSecret : []) {
    if (typeof ref === "string" && !(Object.hasOwn(env, ref) && env[ref])) missing.add(ref);
  }
  const expand = (s: string) => expandRefs(s, env, missing);
  let spec: Spec;
  try {
    if (transport === "stdio") {
      if (typeof raw.command !== "string" || raw.command === "") throw new Error("stdio server needs a command");
      const cwd = typeof raw.cwd === "string" ? expand(raw.cwd) : undefined;
      spec = { kind: "stdio", command: expand(raw.command), args: strings(raw.args, "args").map(expand), env: stringMap(raw.env, "env", expand), cwd };
    } else {
      if (typeof raw.url !== "string") throw new Error("http server needs a url");
      const url = new URL(expand(raw.url));
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`url must be http(s), got ${url.protocol}`);
      const auth = parseAuth(raw.auth, url, env, missing, rules);
      // The minted or signed-in bearer replaces any configured Authorization header (and its secret reference).
      const headers = (auth || oauth) && isObject(raw.headers) ? Object.fromEntries(Object.entries(raw.headers).filter(([k]) => k.toLowerCase() !== "authorization")) : raw.headers;
      spec = { kind: "http", url, headers: stringMap(headers, "headers", expand), auth };
    }
  } catch (e) {
    return entry(transport, "error", errorMessage(e));
  }
  if (missing.size) return entry(transport, "disabled", `missing secret ${[...missing].join(", ")}`);
  return entry(transport, "ready", null, spec, timeoutOf(raw.timeout, defaultTimeoutMs));
}

/** Rejects as soon as `signal` aborts without cancelling the shared work behind `p`. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  return promise;
}

type ContentItem = { type: string; [k: string]: unknown };

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // matches the core attachment ingress cap
const RASTER: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Model-facing text plus image blocks for an MCP CallToolResult; other binary payloads are summarized, never inlined. */
export function renderResult(res: Json, tool: string): { text: string; images: ToolImage[] } {
  const images: ToolImage[] = [];
  if (!Array.isArray(res.content)) return { text: JSON.stringify(res.toolResult ?? res), images };
  const parts: string[] = [];
  for (const c of res.content as ContentItem[]) {
    if (c.type === "text") parts.push(String(c.text));
    else if (c.type === "image" || c.type === "audio") {
      const data = String(c.data ?? "");
      const mimeType = String(c.mimeType);
      const bytes = Buffer.byteLength(data, "base64");
      const ext = c.type === "image" && Object.hasOwn(RASTER, mimeType) ? RASTER[mimeType] : undefined;
      if (ext && bytes <= MAX_IMAGE_BYTES && data.length % 4 === 0 && BASE64.test(data)) {
        images.push({ name: `${tool.replace(/[^\w.-]+/g, "_")}-${images.length + 1}.${ext}`, mimeType, dataBase64: data });
        parts.push(`[image ${mimeType}, ${bytes} bytes attached]`);
      } else parts.push(`[${c.type} ${mimeType}, ${bytes} bytes omitted]`);
    } else if (c.type === "resource" && isObject(c.resource)) {
      const r = c.resource;
      parts.push(typeof r.text === "string" ? `[resource ${String(r.uri)}]\n${r.text}` : `[resource ${String(r.uri)} (${String(r.mimeType ?? "binary")}) omitted]`);
    } else if (c.type === "resource_link") parts.push(`[resource link ${String(c.uri)}]`);
    else parts.push(JSON.stringify(c));
  }
  if (res.structuredContent !== undefined && parts.length === 0) parts.push(JSON.stringify(res.structuredContent));
  return { text: parts.join("\n"), images };
}

export interface McpConfigFile {
  servers: Record<string, unknown>;
  error: string | null;
  /** The file does not exist (read as no servers). */
  missing?: true;
}

/** The Apollo home: the core's `homeDir` setting (`--home` may differ from APOLLO_HOME), else APOLLO_HOME, else ~/.apollo. */
export function resolveHome(homeDir: unknown, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(typeof homeDir === "string" && homeDir ? homeDir : env.APOLLO_HOME || join(homedir(), ".apollo"));
}

/** `configPath` setting (relative to the Apollo home), default `<home>/import/mcp.json`. */
export function resolveConfigPath(setting: unknown, env: NodeJS.ProcessEnv = process.env, homeDir?: unknown): string {
  const home = resolveHome(homeDir, env);
  if (typeof setting === "string" && setting !== "") return isAbsolute(setting) ? setting : resolve(home, setting);
  return join(home, "import", "mcp.json");
}

/** A missing file means no servers; a malformed one is reported, not fatal. */
export function readConfigFile(path: string): McpConfigFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { servers: {}, error: null, missing: true };
    return { servers: {}, error: `${path}: ${errorMessage(e)}` };
  }
  try {
    const raw: unknown = JSON.parse(text);
    const servers = isObject(raw) ? (raw.servers ?? raw.mcpServers) : undefined;
    if (!isObject(servers)) return { servers: {}, error: `${path}: expected an object with "servers"` };
    return { servers, error: null };
  } catch (e) {
    return { servers: {}, error: `${path}: ${errorMessage(e)}` };
  }
}

export interface McpConfigChanges {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface McpBridgeOptions {
  defaultTimeoutMs?: number;
  log?(level: "info" | "warn" | "error", message: string): void;
  /** Pinned client-credentials token services (`serviceTokens` setting, parsed). */
  serviceTokens?: ServiceTokenRule[];
  /** Network seam for HTTP MCP and service token requests (tests); defaults to global fetch. */
  fetch?: FetchLike;
  /** Clock seam for token expiry (tests); defaults to Date.now. */
  now?(): number;
  /** Where OAuth sign-ins are stored (`<home>/secrets/mcp-bridge`); defaults under APOLLO_HOME. */
  secretsDir?: string;
}

export class McpBridge {
  private entries = new Map<string, Entry>();
  private secretValues: string[];
  /** Recently minted bearers, redacted from every diagnostic alongside the declared secrets. */
  private tokens: string[] = [];
  /** OAuth access/refresh tokens and pasted codes this process has seen; redacted everywhere. */
  private oauthSecrets = new Set<string>();

  private parse: (name: string, raw: unknown) => Entry;

  constructor(servers: Record<string, unknown>, env: Record<string, string>, private opts: McpBridgeOptions = {}) {
    const timeout = timeoutOf(opts.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    const dir = opts.secretsDir ?? join(resolveHome(undefined), "secrets", "mcp-bridge");
    const oauthOf = (name: string, raw: Json) => {
      // A reload that leaves a server's URL and oauth settings alone keeps its session (and any sign-in in progress).
      const prev = this.entries.get(name);
      if (prev?.oauth && oauthKey(prev.raw) === oauthKey(raw)) return prev.oauth;
      let cfg = null;
      let error: string | null = null;
      try {
        cfg = parseOAuthConfig(raw);
      } catch (e) {
        error = errorMessage(e);
      }
      const url = typeof raw.url === "string" ? expandRefs(raw.url, env, new Set()) : "";
      return new OAuthSession(name, url, cfg, error, dir, {
        fetch: opts.fetch ?? fetch,
        now: opts.now ?? Date.now,
        secret: (v) => {
          if (v.length >= 8) this.oauthSecrets.add(v);
        },
        log: opts.log,
        timeoutMs: timeout,
      });
    };
    this.parse = (name, raw) => parseEntry(name, raw, env, timeout, oauthOf, opts.serviceTokens ?? []);
    for (const [name, raw] of Object.entries(servers)) this.entries.set(name, this.parse(name, raw));
    this.secretValues = Object.values(env).filter((v) => v.length >= 4);
  }

  /**
   * Applies a re-read config, diffed by server name: new servers appear, removed ones close and disappear, changed ones
   * (any field) close and reconnect lazily with the new entry, and unchanged ones keep their connection, tool list and
   * in-flight calls. Calls still running on a closed connection settle with an error naming the reload.
   */
  update(servers: Record<string, unknown>): McpConfigChanges {
    const changes: McpConfigChanges = { added: [], removed: [], changed: [] };
    const next = new Map<string, Entry>();
    for (const [name, raw] of Object.entries(servers)) {
      const prev = this.entries.get(name);
      if (prev && prev.rawKey === stableJson(raw)) {
        next.set(name, prev);
        continue;
      }
      next.set(name, this.parse(name, raw));
      changes[prev ? "changed" : "added"].push(name);
    }
    for (const name of this.entries.keys()) if (!next.has(name)) changes.removed.push(name);
    const old = this.entries;
    this.entries = next;
    for (const name of changes.removed) this.retire(old.get(name)!, `MCP server ${name} was removed from the MCP config`);
    for (const name of changes.changed) this.retire(old.get(name)!, `MCP server ${name} was changed in the MCP config; call again to use the new settings`);
    return changes;
  }

  /** Closes a replaced or removed entry's connection; anything awaiting it fails with `reason` instead of hanging. */
  private retire(e: Entry, reason: string): void {
    e.retired = reason;
    const p = e.client;
    e.client = null;
    if (p) void p.then((c) => c.close()).catch(() => {});
  }

  servers(): McpServerInfo[] {
    return [...this.entries.values()].map((e) => this.infoOf(e));
  }

  /**
   * An OAuth server reports its sign-in next to its state: a config-disabled one stays "disabled" (saying whether it is
   * signed in), and an enabled one without a sign-in is "disabled" with a needs-sign-in reason naming how to sign in.
   */
  private infoOf(e: Entry): McpServerInfo {
    if (!e.oauth) return { ...e.info };
    const auth = e.oauth.status();
    const info: McpServerInfo = { ...e.info, auth: { type: "oauth", phase: auth.phase, message: auth.message } };
    if (!e.spec) {
      if (info.state === "disabled" && info.error === "disabled in MCP config") info.error = `disabled in MCP config; ${e.oauth.signedIn() ? "signed in" : "not signed in"}`;
      return info;
    }
    if (!e.oauth.signedIn()) return { ...info, state: "disabled", error: e.oauth.needsSignInText() };
    return info;
  }

  /** Tools discovered so far (no connections are opened). */
  catalog(): McpToolSummary[] {
    return [...this.entries.values()].flatMap((e) => e.tools ?? []);
  }

  /** Connects every available server in parallel and lists its tools; failures stay in `servers()`. */
  async discover(signal?: AbortSignal): Promise<void> {
    const ready = [...this.entries.values()].filter((e) => e.spec && this.infoOf(e).state !== "disabled");
    await Promise.allSettled(ready.map((e) => this.listTools(e.info.name, signal)));
  }

  async listTools(server: string, signal?: AbortSignal): Promise<McpToolSummary[]> {
    const e = this.entry(server);
    const client = await this.connect(e, signal);
    const tools: McpToolSummary[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: e.timeoutMs });
        for (const t of page.tools.slice(0, MAX_TOOLS - tools.length)) {
          tools.push({ server, name: t.name, description: clip(t.description ?? "", MAX_DESCRIPTION_CHARS), inputSchema: t.inputSchema as Json });
        }
        cursor = page.nextCursor;
      } while (cursor && tools.length < MAX_TOOLS);
    } catch (err) {
      if (e.retired) throw new Error(`MCP server ${server}: tools/list interrupted: ${e.retired}`);
      throw new Error(`MCP server ${server}: tools/list failed: ${this.diagnose(e, err)}`);
    }
    if (e.retired) throw new Error(e.retired);
    e.tools = tools;
    return tools;
  }

  /** Calls one discovered tool; unknown servers/tools and oversized arguments fail closed. */
  async callTool(server: string, tool: string, args: Json, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ output: string; isError: boolean; images?: ToolImage[] }> {
    const e = this.entry(server);
    const size = Buffer.byteLength(JSON.stringify(args));
    if (size > MAX_ARGS_BYTES) throw new Error(`arguments are ${size} bytes; limit is ${MAX_ARGS_BYTES}`);
    const tools = e.tools ?? (await this.listTools(server, opts.signal));
    if (!tools.some((t) => t.name === tool)) throw new Error(`MCP server ${server} has no tool ${JSON.stringify(tool)}`);
    const client = await this.connect(e, opts.signal);
    if (e.retired) throw new Error(e.retired);
    let res: Json;
    try {
      res = (await client.callTool({ name: tool, arguments: args }, undefined, {
        signal: opts.signal,
        timeout: timeoutOf(opts.timeoutMs, e.timeoutMs),
      })) as Json;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (e.retired) throw new Error(`MCP ${server}/${tool} interrupted: ${e.retired}`);
      throw new Error(`MCP ${server}/${tool} failed: ${this.diagnose(e, err)}`);
    }
    const { text, images } = renderResult(res, tool);
    return { output: clip(this.redact(text), MAX_OUTPUT_CHARS), isError: res.isError === true, ...(images.length ? { images } : {}) };
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.entries.values()].map(async (e) => {
        const p = e.client;
        e.client = null;
        if (p) await (await p).close();
      }),
    );
  }

  private entry(server: string): Entry {
    const e = this.entries.get(server);
    if (!e) throw new Error(`unknown MCP server ${JSON.stringify(server)}`);
    const info = this.infoOf(e);
    if (info.state === "disabled" || !e.spec) throw new Error(`MCP server ${server} is unavailable (${info.state}): ${info.error}`);
    return e;
  }

  /** The sign-in of a server whose config has `auth.type: "oauth"`; any other server is refused. */
  oauthSession(server: unknown): OAuthSession {
    if (typeof server !== "string") throw new Error("server must be a string");
    const e = this.entries.get(server);
    if (!e) throw new Error(`unknown MCP server ${JSON.stringify(server)}`);
    if (!e.oauth) throw new Error(`MCP server ${server} does not use OAuth sign-in`);
    return e.oauth;
  }

  /** Owner sign-in operations (`plugin/mcp-bridge/oauth/<op>`). A changed sign-in drops the open connection. */
  async oauth(op: "status" | "start" | "code" | "cancel" | "logout", params: unknown): Promise<ProviderAuthState> {
    const p = isObject(params) ? params : {};
    const session = this.oauthSession(p.server);
    try {
      switch (op) {
        case "status":
          return session.status();
        case "start":
          return await session.start();
        case "cancel":
          return session.cancel(p.id);
        case "code": {
          const state = await session.code(p.id, p.code);
          await this.resetNamed(session.server);
          return state;
        }
        case "logout": {
          const state = session.logout();
          await this.resetNamed(session.server);
          return state;
        }
      }
    } catch (err) {
      throw new Error(this.redact(errorMessage(err)));
    }
  }

  /** reset() by name after an await: a reload may have removed the server meanwhile, and then there is nothing to close. */
  private async resetNamed(server: string): Promise<void> {
    const e = this.entries.get(server);
    if (e) await this.reset(e);
  }

  /** Closes a server's connection so the next use connects with the current sign-in. */
  private async reset(e: Entry): Promise<void> {
    const p = e.client;
    e.client = null;
    e.tools = null;
    if (e.spec) e.info = { ...e.info, state: "ready", error: null };
    if (p) await p.then((c) => c.close()).catch(() => {});
  }

  private redact(s: string): string {
    for (const v of [...this.secretValues, ...this.tokens, ...this.oauthSecrets]) s = s.split(v).join("[redacted]");
    return s;
  }

  /** Cached service JWT, re-minted single-flight once within TOKEN_REFRESH_SKEW_MS of expiry. */
  private bearer(e: Entry, auth: ServiceAuth): Promise<string> {
    const now = (this.opts.now ?? Date.now)();
    if (e.token && now < e.token.refreshAt) return Promise.resolve(e.token.value);
    e.minting ??= this.mint(e, auth, now).finally(() => {
      e.minting = null;
    });
    return e.minting;
  }

  private async mint(e: Entry, auth: ServiceAuth, issuedAt: number): Promise<string> {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(auth.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ client_id: auth.clientId, client_secret: auth.secret, audience: auth.audience }),
        redirect: "error",
        signal: AbortSignal.timeout(e.timeoutMs),
      });
    } catch (err) {
      throw new Error(`Service token request failed: ${this.redact(errorMessage(err))}`);
    }
    // The body is never surfaced: an error page could echo the request.
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Service token request failed (HTTP ${res.status})`);
    }
    const body: unknown = await res.json().catch(() => null);
    const token = isObject(body) ? body.access_token : undefined;
    const ttl = isObject(body) ? body.expires_in : undefined;
    if (typeof token !== "string" || token === "" || typeof ttl !== "number" || !(ttl > 0)) throw new Error("Service token response is malformed");
    this.tokens = [...this.tokens.slice(1 - KEPT_TOKENS), token];
    e.token = { value: token, refreshAt: issuedAt + ttl * 1000 - TOKEN_REFRESH_SKEW_MS };
    return token;
  }

  /** Puts a current bearer on every MCP HTTP request, so rotation needs no reconnect. */
  private authedFetch(e: Entry, auth: ServiceAuth): FetchLike {
    const base = this.opts.fetch ?? fetch;
    return async (url, init) => {
      const token = await untilAborted(this.bearer(e, auth), init?.signal ?? undefined);
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const res = await base(url, { ...init, headers });
      // A rejected bearer is dropped so the next request mints a fresh one.
      if (res.status === 401 && e.token?.value === token) e.token = null;
      return res;
    };
  }

  /** Signed-in bearer on every MCP HTTP request; a 401 triggers one refresh and one retry of that request. */
  private oauthFetch(session: OAuthSession): FetchLike {
    const base = this.opts.fetch ?? fetch;
    return async (url, init) => {
      const signal = init?.signal ?? undefined;
      const send = (token: string) => {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return base(url, { ...init, headers });
      };
      const token = await untilAborted(session.bearer(), signal);
      const res = await send(token);
      if (res.status !== 401) return res;
      await res.body?.cancel().catch(() => {});
      return send(await untilAborted(session.rejected(token), signal));
    };
  }

  private diagnose(e: Entry, err: unknown): string {
    const tail = e.stderr.trim();
    return this.redact(errorMessage(err) + (tail ? ` (stderr: ${tail})` : ""));
  }

  private transport(e: Entry, spec: Spec): Transport {
    if (spec.kind === "http") {
      return new StreamableHTTPClientTransport(spec.url, {
        requestInit: { headers: spec.headers },
        fetch: spec.auth ? this.authedFetch(e, spec.auth) : e.oauth ? this.oauthFetch(e.oauth) : this.opts.fetch,
      });
    }
    const t = new StdioClientTransport({ command: spec.command, args: spec.args, env: spec.env, cwd: spec.cwd, stderr: "pipe" });
    t.stderr?.on("data", (chunk: Buffer) => {
      e.stderr = (e.stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    return t;
  }

  /** Lazy, shared per server; an aborting caller stops waiting without tearing down the connection. */
  private connect(e: Entry, signal?: AbortSignal): Promise<Client> {
    if (!e.client) {
      const spec = e.spec!;
      e.stderr = "";
      const attempt: Promise<Client> = (async () => {
        const client = new Client({ name: "apollo-mcp-bridge", version: "0.1.0" });
        client.onclose = () => {
          if (e.client !== attempt) return;
          e.client = null;
          e.info = { ...e.info, state: "error", error: this.diagnose(e, "connection closed") };
        };
        try {
          await client.connect(this.transport(e, spec), { timeout: e.timeoutMs });
        } catch (err) {
          const message = this.diagnose(e, err);
          await client.close().catch(() => {});
          throw new Error(message);
        }
        // A reload retired this entry while it was connecting: drop the late connection.
        if (e.retired) {
          await client.close().catch(() => {});
          throw new Error(e.retired);
        }
        e.info = { ...e.info, state: "ready", error: null };
        this.opts.log?.("info", `MCP server ${e.info.name} connected (${e.info.transport})`);
        return client;
      })();
      e.client = attempt;
      attempt.catch((err: unknown) => {
        if (e.client === attempt) e.client = null;
        e.info = { ...e.info, state: "error", error: errorMessage(err) };
        this.opts.log?.("warn", `MCP server ${e.info.name}: ${errorMessage(err)}`);
      });
    }
    return untilAborted(e.client, signal);
  }
}

// ---------- Plugin surface ----------

const fail = (output: string): ToolResult => ({ output, isError: true });

export async function mcpList(bridge: McpBridge, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const server = isObject(input) ? input.server : undefined;
  if (typeof server === "string") {
    try {
      const tools = await bridge.listTools(server, signal);
      const body = tools.map((t) => JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema })).join("\n");
      return { output: clip(`${server}: ${tools.length} tool(s)\n${body}`, MAX_OUTPUT_CHARS) };
    } catch (e) {
      return fail(errorMessage(e));
    }
  }
  if (server !== undefined) return fail("server must be a string");
  await bridge.discover(signal);
  signal?.throwIfAborted();
  const tools = bridge.catalog();
  const lines: string[] = [];
  for (const s of bridge.servers()) {
    const own = tools.filter((t) => t.server === s.name);
    lines.push(`${s.name} (${s.transport}, ${s.state})${s.error ? `: ${s.error}` : `: ${own.length} tool(s)`}`);
    for (const t of own) lines.push(`  - ${t.name}: ${t.description.split("\n")[0]}`);
  }
  if (!lines.length) lines.push("No MCP servers configured.");
  else lines.push("Call mcp_list with `server` for input schemas.");
  return { output: clip(lines.join("\n"), MAX_OUTPUT_CHARS) };
}

export async function mcpCall(bridge: McpBridge, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
  if (!isObject(input) || typeof input.server !== "string" || typeof input.tool !== "string") return fail("server and tool are required strings");
  const args = input.arguments ?? {};
  if (!isObject(args)) return fail("arguments must be an object");
  try {
    const r = await bridge.callTool(input.server, input.tool, args, { signal, timeoutMs: input.timeoutMs as number | undefined });
    return { output: r.output, isError: r.isError || undefined, ...(r.images && { images: r.images }) };
  } catch (e) {
    if (signal?.aborted) throw e;
    return fail(errorMessage(e));
  }
}

export interface McpListResult {
  configPath: string;
  configError: string | null;
  servers: McpServerInfo[];
  tools: { server: string; name: string; description: string }[];
}

/** Settings RPC: server states plus the tool catalog; `refresh: true` connects and rediscovers. */
export async function rpcList(bridge: McpBridge, config: { path: string; error: string | null }, params: unknown): Promise<McpListResult> {
  if (isObject(params) && params.refresh === true) await bridge.discover();
  return {
    configPath: config.path,
    configError: config.error,
    servers: bridge.servers(),
    tools: bridge.catalog().map(({ server, name, description }) => ({ server, name, description })),
  };
}
