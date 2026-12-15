// OAuth sign-in for HTTP MCP servers configured with `auth: {type:"oauth"}` (imported from OMP or written by hand).
// Authorization code + PKCE (S256) with a pasted code, so it works from the desktop and from a phone: the owner opens the
// link, signs in, and pastes back what the provider's page shows (`code#state`, or the whole address the browser landed
// on). Apollo keeps its own credential per server at <home>/secrets/mcp-bridge/<server>.oauth.json (0600, atomic) and
// never reads or mirrors another client's tokens. The authorize/token shapes copy OMP's MCP OAuth flow
// (packages/coding-agent/src/mcp/oauth-flow.ts): form-encoded token requests carrying client_id, code_verifier and
// resource. No token, code or verifier reaches a log, an error or an RPC result.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ProviderAuthState } from "@apollo/protocol";

/** Anthropic's code page: shows `code#state` to paste (Claude Code's manual sign-in redirect). */
export const ANTHROPIC_CODE_REDIRECT = "https://platform.claude.com/oauth/code/callback";
/** Where a Claude (claude.ai) sign-in starts: the default authorize page for an OAuth token endpoint on api.anthropic.com. */
export const CLAUDE_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const ANTHROPIC_API_ORIGIN = "https://api.anthropic.com";
const FLOW_TTL_MS = 10 * 60_000;
/** Access tokens are refreshed this long before they expire. */
export const OAUTH_REFRESH_SKEW_MS = 60_000;
/** Assumed lifetime when a token response has no `expires_in` (as OMP does). */
const DEFAULT_TTL_S = 3600;
const MAX_PASTE = 4096;
const MAX_DETAIL = 200;
const SERVER_NAME = /^[A-Za-z0-9._-]{1,128}$/;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (...vs: unknown[]): string | undefined => vs.find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim();
const b64url = (b: Buffer) => b.toString("base64url");
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface OAuthConfig {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  /** RFC 8707 resource indicator sent on authorize, exchange and refresh. */
  resource: string | null;
  /** Requested scope; null means discover it from the MCP server's 401 challenge. */
  scope: string | null;
  redirectUri: string;
}

/** https, or http only to this computer (local test servers). */
function endpoint(raw: string, what: string): string {
  const u = URL.canParse(raw) ? new URL(raw) : null;
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) throw new Error(`oauth ${what} must be an http(s) URL`);
  if (u.username || u.password || u.hash) throw new Error(`oauth ${what} must not contain credentials or a fragment`);
  if (u.protocol === "http:" && !(u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname)))
    throw new Error(`oauth ${what} must use https (plain http only for localhost)`);
  return u.href;
}

/**
 * Reads `auth: {type:"oauth", tokenUrl, clientId, resource?, authorizationUrl?, scope?, redirectUri?}`, with OMP's
 * `oauth: {clientId, ...}` block as a fallback. A token endpoint on api.anthropic.com defaults to Claude's sign-in page
 * and Anthropic's code page. Client secrets are refused: these are public PKCE clients.
 */
export function parseOAuthConfig(entry: Json): OAuthConfig {
  const a = isObject(entry.auth) ? entry.auth : {};
  const o = isObject(entry.oauth) ? entry.oauth : {};
  if (a.clientSecret !== undefined || o.clientSecret !== undefined) throw new Error("oauth client secrets are not supported; use a public PKCE client");
  // The signed-in bearer goes to this url, so it gets the same https rule as the token endpoint.
  endpoint(typeof entry.url === "string" ? entry.url : "", "server url");
  const tokenRaw = str(a.tokenUrl, o.tokenUrl);
  if (!tokenRaw) throw new Error("oauth auth needs a tokenUrl");
  const tokenUrl = endpoint(tokenRaw, "tokenUrl");
  const clientId = str(a.clientId, o.clientId);
  if (!clientId) throw new Error("oauth auth needs a clientId");
  const anthropic = new URL(tokenUrl).origin === ANTHROPIC_API_ORIGIN;
  const authRaw = str(a.authorizationUrl, o.authorizationUrl) ?? (anthropic ? CLAUDE_AUTHORIZE_URL : undefined);
  if (!authRaw) throw new Error("oauth auth needs an authorizationUrl");
  const authorizationUrl = endpoint(authRaw, "authorizationUrl");
  const redirectRaw = str(a.redirectUri, o.redirectUri) ?? (anthropic ? ANTHROPIC_CODE_REDIRECT : undefined);
  if (!redirectRaw) throw new Error("oauth auth needs a redirectUri whose page shows the code to paste");
  const redirect = URL.canParse(redirectRaw) ? new URL(redirectRaw) : null;
  if (!redirect || (redirect.protocol !== "https:" && redirect.protocol !== "http:")) throw new Error("oauth redirectUri must be an http(s) URL");
  const resourceRaw = str(a.resource, o.resource);
  const scopes = a.scopes ?? o.scopes;
  return {
    authorizationUrl,
    tokenUrl,
    clientId,
    resource: resourceRaw ? endpoint(resourceRaw, "resource") : null,
    scope: str(a.scope, o.scope, Array.isArray(scopes) ? scopes.filter((s) => typeof s === "string").join(" ") : scopes) ?? null,
    redirectUri: redirect.href,
  };
}

/** `code#state` as Anthropic's code page shows it, or a callback address with `code` and `state` query parameters. */
export function parsePastedCode(raw: unknown): { code: string; state: string } | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > MAX_PASTE) return null;
  if (/^https?:\/\//i.test(text) && URL.canParse(text)) {
    const u = new URL(text);
    const q = new URLSearchParams(u.search);
    const h = new URLSearchParams(u.hash.slice(1));
    const code = q.get("code") ?? h.get("code");
    const state = q.get("state") ?? h.get("state");
    return code && state ? { code, state } : null;
  }
  const m = /^([\x21-\x22\x24-\x7e]+)#([\x21-\x22\x24-\x7e]+)$/.exec(text);
  return m ? { code: m[1], state: m[2] } : null;
}

interface Credential {
  v: 1;
  /** The endpoints this credential belongs to; a config pointing elsewhere does not get it. */
  mcpUrl: string;
  tokenUrl: string;
  clientId: string;
  resource: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string | null;
  obtainedAt: number;
}

interface Flow {
  id: string;
  state: string;
  verifier: string;
  url: string;
  expiresAt: number;
  exchanging: boolean;
}

export interface OAuthDeps {
  fetch: FetchLike;
  now(): number;
  /** Registers a value to redact from every diagnostic. */
  secret(value: string): void;
  log?(level: "info" | "warn" | "error", message: string): void;
  timeoutMs: number;
}

/** A refused or missing credential: the server needs the owner to sign in. */
export class NeedsSignInError extends Error {}

/** The OAuth exchange for one server, with its stored credential and at most one sign-in in progress. */
export class OAuthSession {
  private cred: Credential | null = null;
  /** Why the last credential was dropped (refresh refused); cleared by a new sign-in. */
  private refused: string | null = null;
  private flow: Flow | null = null;
  private refreshing: Promise<string> | null = null;
  readonly path: string;

  constructor(
    readonly server: string,
    private readonly mcpUrl: string,
    private readonly cfg: OAuthConfig | null,
    /** Set when the server's oauth config is invalid; every operation then reports it. */
    readonly configError: string | null,
    dir: string,
    private readonly deps: OAuthDeps,
  ) {
    if (!SERVER_NAME.test(server)) throw new Error(`MCP server name ${JSON.stringify(server)} cannot name a credential file (letters, digits, . _ - only)`);
    this.path = join(dir, `${server}.oauth.json`);
    this.cred = this.load();
  }

  /** How an owner signs in again; part of every needs-sign-in error. */
  signInHint(): string {
    return `An Apollo owner must sign in: call plugin/mcp-bridge/oauth/start {"server":${JSON.stringify(this.server)}}, open the returned link, then send the code shown after sign-in with plugin/mcp-bridge/oauth/code.`;
  }

  signedIn(): boolean {
    return this.cred !== null;
  }

  /** The text a needs-sign-in server reports. */
  needsSignInText(): string {
    return this.refused ? `sign-in expired: ${this.refused} ${this.signInHint()}` : `needs sign-in. ${this.signInHint()}`;
  }

  status(): ProviderAuthState {
    const base = { account: null, flow: null };
    if (!this.cfg) return { phase: "error", ...base, message: this.configError };
    const now = this.deps.now();
    if (this.flow && now >= this.flow.expiresAt) this.flow = null;
    if (this.flow) {
      const { id, url, expiresAt } = this.flow;
      return {
        phase: "pending",
        account: null,
        flow: { id, url, mode: "code", userCode: null, expiresAt },
        message: this.flow.exchanging ? "Finishing sign-in…" : "Open the link, sign in, then paste the code the page shows.",
      };
    }
    if (this.cred) return { phase: "connected", ...base, message: this.cred.refreshToken ? null : "No refresh token; sign in again when this one expires." };
    if (this.refused) return { phase: "needs_reauth", ...base, message: `${this.refused} Sign in again.` };
    return { phase: "signed_out", ...base, message: null };
  }

  /** Starts a sign-in (replacing any unfinished one) and returns its link. */
  async start(signal?: AbortSignal): Promise<ProviderAuthState> {
    const cfg = this.requireConfig();
    const scope = cfg.scope ?? (await this.discoverScope(signal));
    const verifier = b64url(randomBytes(32));
    const state = b64url(randomBytes(32));
    const url = new URL(cfg.authorizationUrl);
    const p = url.searchParams;
    // Claude Code's manual sign-in asks the page to show the code (`code=true`) when it returns to the code page.
    if (cfg.redirectUri === ANTHROPIC_CODE_REDIRECT) p.set("code", "true");
    p.set("client_id", cfg.clientId);
    p.set("response_type", "code");
    p.set("redirect_uri", cfg.redirectUri);
    if (scope) p.set("scope", scope);
    if (cfg.resource) p.set("resource", cfg.resource);
    p.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
    p.set("code_challenge_method", "S256");
    p.set("state", state);
    this.flow = { id: randomUUID(), state, verifier, url: url.href, expiresAt: this.deps.now() + FLOW_TTL_MS, exchanging: false };
    this.deps.log?.("info", `MCP server ${this.server}: sign-in started`);
    return this.status();
  }

  /** Exchanges a pasted code for the sign-in `id`; a wrong state or failed exchange keeps the link usable. */
  async code(id: unknown, pasted: unknown): Promise<ProviderAuthState> {
    const cfg = this.requireConfig();
    const flow = this.currentFlow(id);
    if (flow.exchanging) throw new Error("This sign-in is already finishing; wait for it.");
    const parsed = parsePastedCode(pasted);
    if (!parsed) throw new Error("Paste the whole code the sign-in page shows, including the part after “#” (or the full address the browser landed on).");
    if (parsed.state !== flow.state) throw new Error("That code belongs to a different sign-in attempt (state mismatch). Open the current link and paste the code it shows.");
    this.deps.secret(parsed.code);
    flow.exchanging = true;
    try {
      const body: Record<string, string> = {
        grant_type: "authorization_code",
        code: parsed.code,
        redirect_uri: cfg.redirectUri,
        client_id: cfg.clientId,
        code_verifier: flow.verifier,
      };
      if (cfg.resource) body.resource = cfg.resource;
      const res = await this.tokenRequest(cfg, body);
      if (!res.ok) throw new Error(`Sign-in failed: the token endpoint refused the code (${res.detail}). Open the link again and paste a fresh code.`);
      this.save(this.credentialFrom(cfg, res.json, null));
      if (this.flow === flow) this.flow = null;
      this.refused = null;
      this.deps.log?.("info", `MCP server ${this.server}: signed in`);
      return this.status();
    } finally {
      flow.exchanging = false;
    }
  }

  cancel(id: unknown): ProviderAuthState {
    this.requireConfig();
    if (this.flow && this.flow.id === id) this.flow = null;
    return this.status();
  }

  logout(): ProviderAuthState {
    this.requireConfig();
    this.flow = null;
    this.refused = null;
    this.clear();
    this.deps.log?.("info", `MCP server ${this.server}: signed out`);
    return this.status();
  }

  /** A current access token, refreshed single-flight once within the skew of expiry. */
  bearer(): Promise<string> {
    const cred = this.cred;
    if (!cred) return Promise.reject(new NeedsSignInError(`MCP server ${this.server} ${this.needsSignInText()}`));
    if (this.deps.now() < cred.expiresAt - OAUTH_REFRESH_SKEW_MS) return Promise.resolve(cred.accessToken);
    return this.refresh();
  }

  /** After the server answered 401 to `token`: one refresh (shared with any concurrent one) and the new token. */
  rejected(token: string): Promise<string> {
    if (this.cred && this.cred.accessToken !== token) return Promise.resolve(this.cred.accessToken);
    return this.refresh();
  }

  private refresh(): Promise<string> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<string> {
    const cfg = this.requireConfig();
    const cred = this.cred;
    if (!cred) throw new NeedsSignInError(`MCP server ${this.server} ${this.needsSignInText()}`);
    if (!cred.refreshToken) return this.refuse("the access token expired and there is no refresh token.");
    const body: Record<string, string> = { grant_type: "refresh_token", refresh_token: cred.refreshToken, client_id: cfg.clientId };
    if (cfg.resource) body.resource = cfg.resource;
    const res = await this.tokenRequest(cfg, body);
    if (!res.ok) {
      if (res.error === "invalid_grant") return this.refuse(`the provider refused to refresh the sign-in (${res.detail}).`);
      throw new Error(`MCP server ${this.server}: token refresh failed (${res.detail}); the stored sign-in is kept and will be retried.`);
    }
    // A sign-out or new sign-in while this ran wins.
    if (this.cred !== cred) {
      if (this.cred) return this.cred.accessToken;
      throw new NeedsSignInError(`MCP server ${this.server} ${this.needsSignInText()}`);
    }
    const next = this.credentialFrom(cfg, res.json, cred.refreshToken);
    this.save(next);
    this.deps.log?.("info", `MCP server ${this.server}: access token refreshed`);
    return next.accessToken;
  }

  /** Drops the credential and reports loudly that the owner must sign in again. */
  private refuse(reason: string): never {
    this.clear();
    this.refused = reason.charAt(0).toUpperCase() + reason.slice(1);
    this.deps.log?.("warn", `MCP server ${this.server}: ${this.refused} The stored sign-in was removed; sign in again.`);
    throw new NeedsSignInError(`MCP server ${this.server} ${this.needsSignInText()}`);
  }

  private requireConfig(): OAuthConfig {
    if (!this.cfg) throw new Error(`MCP server ${this.server} oauth config is invalid: ${this.configError}`);
    return this.cfg;
  }

  private currentFlow(id: unknown): Flow {
    const flow = this.flow && this.deps.now() < this.flow.expiresAt ? this.flow : null;
    if (!flow || typeof id !== "string" || flow.id !== id) throw new Error("This sign-in link is no longer active. Start sign-in again.");
    return flow;
  }

  /** The scope the MCP server's 401 challenge (or its protected-resource metadata) asks for; no credential is sent. */
  private async discoverScope(signal?: AbortSignal): Promise<string | null> {
    const timeout = AbortSignal.timeout(this.deps.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await this.deps.fetch(this.mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "apollo-mcp-bridge", version: "0.1.0" } } }),
        redirect: "error",
        signal: sig,
      });
      await res.body?.cancel().catch(() => {});
      const challenge = res.headers.get("www-authenticate") ?? "";
      const scope = /\bscope="([^"]*)"/i.exec(challenge)?.[1]?.trim();
      if (scope) return scope;
      const metadata = /\bresource_metadata="([^"]+)"/i.exec(challenge)?.[1];
      if (!metadata || !URL.canParse(metadata)) return null;
      const meta = await this.deps.fetch(endpoint(metadata, "resource_metadata"), { headers: { accept: "application/json" }, redirect: "error", signal: sig });
      const body: unknown = meta.ok ? await meta.json().catch(() => null) : null;
      const supported = isObject(body) && Array.isArray(body.scopes_supported) ? body.scopes_supported.filter((s) => typeof s === "string") : [];
      return supported.length ? supported.join(" ") : null;
    } catch (e) {
      if (signal?.aborted) throw e;
      this.deps.log?.("warn", `MCP server ${this.server}: scope discovery failed (${errorMessage(e)}); signing in without a scope`);
      return null;
    }
  }

  private async tokenRequest(cfg: OAuthConfig, body: Record<string, string>): Promise<{ ok: true; json: Json } | { ok: false; error: string | null; detail: string }> {
    const scrub = (s: string) => {
      for (const v of [body.code, body.code_verifier, body.refresh_token]) if (v) s = s.split(v).join("[redacted]");
      return s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s;
    };
    let res: Response;
    try {
      res = await this.deps.fetch(cfg.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams(body).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.deps.timeoutMs),
      });
    } catch (e) {
      return { ok: false, error: null, detail: `request failed: ${scrub(errorMessage(e))}` };
    }
    const json: unknown = await res.json().catch(() => null);
    if (res.ok && isObject(json) && typeof json.access_token === "string" && json.access_token !== "") return { ok: true, json };
    const error = isObject(json) && typeof json.error === "string" ? json.error : null;
    const description = isObject(json) && typeof json.error_description === "string" ? json.error_description : null;
    const detail = res.ok ? "the token response had no access token" : `HTTP ${res.status}${error ? ` ${error}` : ""}${description ? `: ${description}` : ""}`;
    return { ok: false, error, detail: scrub(detail) };
  }

  private credentialFrom(cfg: OAuthConfig, json: Json, previousRefresh: string | null): Credential {
    const now = this.deps.now();
    const ttl = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : DEFAULT_TTL_S;
    const refresh = typeof json.refresh_token === "string" && json.refresh_token !== "" ? json.refresh_token : previousRefresh;
    return {
      v: 1,
      mcpUrl: this.mcpUrl,
      tokenUrl: cfg.tokenUrl,
      clientId: cfg.clientId,
      resource: cfg.resource,
      accessToken: json.access_token as string,
      refreshToken: refresh,
      expiresAt: now + ttl * 1000,
      scope: typeof json.scope === "string" ? json.scope : null,
      obtainedAt: now,
    };
  }

  /** The stored credential, only when it belongs to this config's endpoints. */
  private load(): Credential | null {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return null;
    }
    const cfg = this.cfg;
    if (!cfg || !isObject(raw) || raw.v !== 1 || typeof raw.accessToken !== "string" || !raw.accessToken || typeof raw.expiresAt !== "number") return null;
    if (raw.mcpUrl !== this.mcpUrl || raw.tokenUrl !== cfg.tokenUrl || raw.clientId !== cfg.clientId || (raw.resource ?? null) !== cfg.resource) {
      this.refused = "The stored sign-in was made for a different server or token endpoint and was not used.";
      return null;
    }
    const cred = raw as unknown as Credential;
    this.deps.secret(cred.accessToken);
    if (cred.refreshToken) this.deps.secret(cred.refreshToken);
    return cred;
  }

  private save(cred: Credential): void {
    const dir = join(this.path, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(cred, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw new Error(`could not save the ${this.server} sign-in: ${(e as NodeJS.ErrnoException).code ?? "write failed"}`);
    }
    this.deps.secret(cred.accessToken);
    if (cred.refreshToken) this.deps.secret(cred.refreshToken);
    this.cred = cred;
  }

  private clear(): void {
    this.cred = null;
    rmSync(this.path, { force: true });
  }
}
