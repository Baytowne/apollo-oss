// Bay ID sign-in for a remote core: OIDC authorization code + PKCE (S256) as the public client the core names for
// `cli` at `GET <core origin>/auth/provider`, in the system browser, back to a one-shot listener on
// http://127.0.0.1:<random port>/callback (RFC 8252). Adapted from apps/desktop/src/auth.ts with the same checks.
// The id_token is what `hello` carries. Codes and tokens never reach logs, errors or the screen.
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export const DEFAULT_SCOPE = "openid profile email offline_access";
export const REFRESH_SKEW_MS = 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 10_000;
// JWKS fetch problems are outages, not evidence the token is bad; every other verification failure is.
const TRANSIENT_JOSE_CODES: Record<string, true> = { ERR_JOSE_GENERIC: true, ERR_JWKS_TIMEOUT: true, ERR_JWKS_INVALID: true };
// Windows Credential Manager refuses a blob over 2560 bytes.
const MAX_STORED = 2560;

/** The sign-in a core offers its terminal client. */
export interface SignInConfig {
  name: string;
  issuer: string;
  clientId: string;
  scope: string;
}

export interface AuthSession {
  /** Absent when it did not fit in the credential store; a refresh gets a new one. */
  idToken?: string;
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms: the earlier of the id_token's and the access token's expiry. */
  expiresAt: number;
  issuer: string;
  clientId: string;
  subject: string;
  name: string | null;
  /** What the sign-in asked for; absent in sessions saved before it was recorded. */
  scope?: string;
}

const scopeSet = (scope: string | undefined) => new Set((scope ?? "").split(/\s+/).filter(Boolean));

/**
 * Does a sign-in made with `have` carry everything `want` asks for? An install's own sign-in and a core's share one
 * store entry per issuer, and a core's can ask for more (its owner's role): an id_token without it is refused there.
 * A session with no recorded scope is tried as it is: the core says whether it will do.
 */
export function scopeCovers(have: string | undefined, want: string): boolean {
  if (have === undefined) return true;
  const h = scopeSet(have);
  return [...scopeSet(want)].every((s) => h.has(s));
}

/** Where a session is kept, keyed by issuer (one sign-in serves every core with that issuer). */
export interface SessionStore {
  get(issuer: string): Promise<AuthSession | null>;
  set(issuer: string, session: AuthSession | null): Promise<void>;
}

const SERVICE = "apollo-cli";

/**
 * Bun.secrets under service "apollo-cli", name `bayid:<issuer>`. APOLLO_CLI_SECRET_SERVICE names another service, so a
 * release smoke run (scripts/smoke-cli.mjs) never reads or refreshes the owner's real sign-in.
 */
export function credentialStore(service = process.env.APOLLO_CLI_SECRET_SERVICE || SERVICE): SessionStore {
  const key = (issuer: string) => ({ service, name: `bayid:${issuer}` });
  return {
    async get(issuer) {
      try {
        const raw = await Bun.secrets.get(key(issuer));
        return raw ? parseSession(raw, issuer) : null;
      } catch {
        return null;
      }
    },
    async set(issuer, session) {
      if (!session) {
        try { await Bun.secrets.delete(key(issuer)); } catch { /* nothing stored */ }
        return;
      }
      await Bun.secrets.set({ ...key(issuer), value: serializeSession(session) });
    },
  };
}

/** JSON for the store, without the id_token when the whole would not fit. */
export function serializeSession(session: AuthSession): string {
  const full = JSON.stringify(session);
  if (Buffer.byteLength(full) <= MAX_STORED) return full;
  const { idToken: _, ...rest } = session;
  return JSON.stringify(rest);
}

function parseSession(raw: string, issuer: string): AuthSession | null {
  try {
    const v = JSON.parse(raw) as Partial<AuthSession>;
    if (v.issuer !== issuer || typeof v.accessToken !== "string" || typeof v.expiresAt !== "number" || typeof v.clientId !== "string" || typeof v.subject !== "string") return null;
    return {
      ...(typeof v.idToken === "string" ? { idToken: v.idToken } : {}),
      accessToken: v.accessToken,
      refreshToken: typeof v.refreshToken === "string" ? v.refreshToken : null,
      expiresAt: v.expiresAt,
      issuer,
      clientId: v.clientId,
      subject: v.subject,
      name: typeof v.name === "string" ? v.name : null,
      ...(typeof v.scope === "string" ? { scope: v.scope } : {}),
    };
  } catch {
    return null;
  }
}

/** A store in process memory: tests, and the fallback when the OS store is unavailable. */
export function memoryStore(): SessionStore & { data: Map<string, AuthSession> } {
  const data = new Map<string, AuthSession>();
  return {
    data,
    async get(issuer) { return data.get(issuer) ?? null; },
    async set(issuer, session) { if (session) data.set(issuer, session); else data.delete(issuer); },
  };
}

/** `wss://host:8443/rpc` -> `https://host:8443/auth/provider`. */
export function providerUrl(coreUrl: string): string {
  const url = new URL(coreUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
  url.pathname = "/auth/provider";
  url.search = "";
  url.hash = "";
  return url.href;
}

/**
 * The sign-in a core offers its terminal client: `GET <core origin>/auth/provider` with `clients.cli`. Null when the
 * core offers none (404, no cli client, not https); throws on an outage.
 */
export async function fetchSignInProvider(coreUrl: string, fetchImpl: typeof fetch = fetch, opts: { allowHttp?: boolean } = {}): Promise<SignInConfig | null> {
  const res = await fetchImpl(providerUrl(coreUrl), { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the core's sign-in lookup returned HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const clients = body && typeof body.clients === "object" && body.clients !== null ? (body.clients as Record<string, unknown>) : {};
  const issuer = body?.issuer;
  const clientId = clients.cli;
  if (typeof issuer !== "string" || !URL.canParse(issuer) || typeof clientId !== "string" || clientId === "") return null;
  if (new URL(issuer).protocol !== "https:" && !opts.allowHttp) return null;
  return {
    name: typeof body?.name === "string" && body.name !== "" ? body.name : new URL(issuer).hostname,
    issuer,
    clientId,
    scope: typeof body?.scope === "string" && body.scope.trim() !== "" ? body.scope : DEFAULT_SCOPE,
  };
}

/** Opens a URL in the system browser; never through a shell, so the query's `&` stays in the URL. */
export async function openBrowser(url: string): Promise<void> {
  const cmd = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  try {
    // windowsHide hides rundll32's own window only; the browser it hands the URL to opens as usual.
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true }).unref();
  } catch {
    /* the printed URL still works */
  }
}

/** A failure that proves the stored session is dead (rejected grant, bad id_token), as opposed to an outage. */
class SessionEndedError extends Error {}

function random(): string {
  return randomBytes(32).toString("base64url");
}

/** OAuth error codes are short ASCII identifiers; anything else is not echoed. */
function safeCode(value: unknown): string {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value) ? value : "error";
}

const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v.slice(0, 120) : null);

export interface SignInOptions {
  config: SignInConfig;
  store: SessionStore;
  /** Opens the authorization URL (tests inject one that plays the browser). */
  open?: (url: string) => Promise<void>;
  /** Told the authorization URL to print, for a terminal with no browser. */
  showUrl?: (url: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  loginTimeoutMs?: number;
  refreshSkewMs?: number;
  log?: (message: string) => void;
}

interface Discovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
  jwks: JWTVerifyGetKey;
}

interface Tokens {
  idToken: string;
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
}

export class BayIdSignIn {
  readonly config: SignInConfig;
  private readonly store: SessionStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly refreshSkewMs: number;
  /** Refresh and storage notes (never tokens); the screen points this at its transcript. */
  log: (message: string) => void;
  private discovery: Promise<Discovery> | null = null;
  private cached: AuthSession | null | undefined = undefined;
  private refreshing: Promise<AuthSession | null> | null = null;
  private login: Promise<AuthSession> | null = null;
  // Bumped by signOut so an in-flight refresh cannot write the session back afterwards.
  private epoch = 0;

  constructor(private readonly opts: SignInOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = opts.now ?? Date.now;
    this.refreshSkewMs = opts.refreshSkewMs ?? REFRESH_SKEW_MS;
    this.log = opts.log ?? (() => {});
  }

  /** Signed-in name (or subject) and expiry, without refreshing; null while signed out. */
  async status(): Promise<{ name: string; expiresAt: number } | null> {
    const s = await this.load();
    return s ? { name: s.name ?? s.subject, expiresAt: s.expiresAt } : null;
  }

  /** When the current session should be refreshed (epoch ms), or null while signed out. */
  async refreshDueAt(): Promise<number | null> {
    const s = await this.load();
    return s ? s.expiresAt - this.refreshSkewMs : null;
  }

  /** The id_token for `hello`, refreshed when near expiry; null while signed out or when it cannot be renewed. */
  async helloToken(): Promise<string | null> {
    return (await this.current())?.idToken ?? null;
  }

  /** The access token (for the release downloads and a local core's shared models), refreshed when near expiry. */
  async accessSession(): Promise<{ token: string; expiresAt: number } | null> {
    const s = await this.current();
    return s ? { token: s.accessToken, expiresAt: s.expiresAt } : null;
  }

  /** Browser sign-in: listens on 127.0.0.1, opens the issuer, settles on the callback, a failure or the timeout. */
  signIn(showUrl = this.opts.showUrl): Promise<AuthSession> {
    this.login ??= this.runLogin(showUrl).finally(() => { this.login = null; });
    return this.login;
  }

  /** Forgets the session here, then revokes its tokens at the issuer (best effort). */
  async signOut(): Promise<void> {
    this.epoch++;
    const session = await this.load();
    this.cached = null;
    await this.store.set(this.config.issuer, null).catch(() => {});
    if (session) await this.revoke(session);
  }

  private async load(): Promise<AuthSession | null> {
    if (this.cached === undefined) {
      const s = await this.store.get(this.config.issuer).catch(() => null);
      this.cached = s && s.clientId === this.config.clientId && scopeCovers(s.scope, this.config.scope) ? s : null;
    }
    return this.cached;
  }

  private async save(session: AuthSession | null): Promise<void> {
    this.cached = session;
    try {
      await this.store.set(this.config.issuer, session);
    } catch {
      if (session) this.log("could not save the sign-in in the OS credential store; it lasts until apollo exits");
    }
  }

  private async current(): Promise<AuthSession | null> {
    const session = await this.load();
    if (!session) return null;
    if (session.idToken && session.expiresAt - this.now() > this.refreshSkewMs) return session;
    if (!session.refreshToken) {
      if (session.idToken && session.expiresAt > this.now()) return session;
      await this.save(null);
      return null;
    }
    this.refreshing ??= this.refresh(session, session.refreshToken).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async refresh(session: AuthSession, refreshToken: string): Promise<AuthSession | null> {
    const epoch = this.epoch;
    try {
      const d = await this.discover();
      const tokens = await this.tokenRequest(d, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: this.config.clientId });
      const claims = await this.verifyIdToken(d, tokens.idToken);
      if (claims.sub !== session.subject) throw new SessionEndedError("refreshed id_token is for a different subject");
      if (epoch !== this.epoch) return null;
      const next = this.sessionFrom(tokens, claims, refreshToken, session.scope);
      await this.save(next);
      return next;
    } catch (err) {
      if (err instanceof SessionEndedError) {
        this.log(`sign-in ended: ${err.message}`);
        if (epoch === this.epoch) await this.save(null);
        return null;
      }
      this.log(`sign-in refresh failed: ${err instanceof Error ? err.message : "unknown error"}`);
      return session.idToken && session.expiresAt > this.now() ? session : null;
    }
  }

  private async runLogin(showUrl: ((url: string) => void) | undefined): Promise<AuthSession> {
    const d = await this.discover();
    const state = random();
    const nonce = random();
    const verifier = random();
    const epoch = this.epoch;
    // Asks for what the saved sign-in already had too, so the one entry keeps serving whoever saved it.
    const prior = await this.store.get(this.config.issuer).catch(() => null);
    const scope = [...new Set([...scopeSet(this.config.scope), ...(prior && prior.clientId === this.config.clientId ? scopeSet(prior.scope) : [])])].join(" ");
    const { promise: callback, resolve: gotCallback } = Promise.withResolvers<URLSearchParams>();
    let consumed = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        if (req.method !== "GET" || url.pathname !== "/callback") return new Response("Not found", { status: 404 });
        if (consumed) return page("This sign-in already finished. You can close this tab.", 409);
        consumed = true;
        gotCallback(url.searchParams);
        return page(url.searchParams.get("state") === state && url.searchParams.has("code") ? "Signed in to Apollo. You can close this tab and go back to the terminal." : "Sign-in failed. Go back to the terminal.");
      },
    });
    const redirectUri = `http://127.0.0.1:${server.port}/callback`;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new Error("sign-in timed out")), this.opts.loginTimeoutMs ?? LOGIN_TIMEOUT_MS);
    try {
      const url = new URL(d.authorizationEndpoint);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: this.config.clientId,
        redirect_uri: redirectUri,
        scope,
        // oidc-provider issuers only issue a refresh token for offline_access with an explicit consent prompt.
        prompt: "consent",
        state,
        nonce,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      showUrl?.(url.href);
      await (this.opts.open ?? openBrowser)(url.href);
      const params = await Promise.race([callback, timeout.promise]);
      if (params.get("state") !== state) throw new Error("sign-in callback state does not match this sign-in");
      const iss = params.get("iss");
      if (iss !== null && iss !== this.config.issuer) throw new Error("sign-in callback came from an unexpected issuer");
      if (params.has("error")) throw new Error(`sign-in failed (${safeCode(params.get("error"))})`);
      const code = params.get("code");
      if (!code) throw new Error("sign-in callback has no authorization code");
      const tokens = await this.tokenRequest(d, { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: this.config.clientId, code_verifier: verifier }, false);
      const claims = await this.verifyIdToken(d, tokens.idToken);
      if (claims.nonce !== nonce) throw new Error("id_token nonce does not match this sign-in");
      if (epoch !== this.epoch) throw new Error("sign-in was cancelled");
      const session = this.sessionFrom(tokens, claims, null, scope);
      await this.save(session);
      return session;
    } finally {
      clearTimeout(timer);
      server.stop(true);
    }
  }

  private sessionFrom(tokens: Tokens, claims: JWTPayload, previousRefresh: string | null, scope: string | undefined): AuthSession {
    const idExpiry = claims.exp! * 1000;
    const accessExpiry = tokens.expiresIn === null ? idExpiry : this.now() + tokens.expiresIn * 1000;
    return {
      idToken: tokens.idToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? previousRefresh,
      expiresAt: Math.min(idExpiry, accessExpiry),
      issuer: this.config.issuer,
      clientId: this.config.clientId,
      subject: claims.sub!,
      name: text(claims.name) ?? text(claims.preferred_username) ?? text(claims.email),
      ...(scope !== undefined && { scope }),
    };
  }

  private async revoke(session: AuthSession): Promise<void> {
    try {
      const d = await this.discover();
      if (d.revocationEndpoint === null) return;
      const targets: [string | null, string][] = [
        [session.refreshToken, "refresh_token"],
        [session.accessToken, "access_token"],
      ];
      for (const [token, hint] of targets) {
        if (token === null) continue;
        const res = await this.post(d.revocationEndpoint, { token, token_type_hint: hint, client_id: this.config.clientId });
        if (!res.ok) this.log(`sign-in ${hint} revocation returned HTTP ${res.status}`);
      }
    } catch (err) {
      this.log(`sign-in revocation failed: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }

  private post(url: string, form: Record<string, string>): Promise<Response> {
    return this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  }

  /** `ended`: a 400/401 proves a stored grant is dead (refresh); at login it is just a failure. */
  private async tokenRequest(d: Discovery, form: Record<string, string>, ended = true): Promise<Tokens> {
    const res = await this.post(d.tokenEndpoint, form);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const reason = body && typeof body.error === "string" ? safeCode(body.error) : `HTTP ${res.status}`;
      const message = `the token endpoint refused the request (${reason})`;
      throw ended && (res.status === 400 || res.status === 401) ? new SessionEndedError(message) : new Error(message);
    }
    const { id_token, access_token, refresh_token, expires_in } = body ?? {};
    if (typeof id_token !== "string" || typeof access_token !== "string") throw new Error("the token response is missing tokens");
    return {
      idToken: id_token,
      accessToken: access_token,
      refreshToken: typeof refresh_token === "string" && refresh_token.length > 0 ? refresh_token : null,
      expiresIn: typeof expires_in === "number" && expires_in > 0 ? expires_in : null,
    };
  }

  private async verifyIdToken(d: Discovery, idToken: string): Promise<JWTPayload> {
    try {
      const { payload } = await jwtVerify(idToken, d.jwks, {
        issuer: this.config.issuer,
        audience: this.config.clientId,
        algorithms: ["ES256"],
        requiredClaims: ["sub", "exp", "iat"],
        currentDate: new Date(this.now()),
      });
      // OIDC Core 3.1.3.7: when present, azp must name this client.
      if (payload.azp !== undefined && payload.azp !== this.config.clientId) throw new SessionEndedError("id_token azp is not this client");
      return payload;
    } catch (err) {
      if (err instanceof SessionEndedError) throw err;
      if (!(err instanceof errors.JOSEError) || TRANSIENT_JOSE_CODES[err.code]) throw err;
      throw new SessionEndedError(`id_token rejected: ${err.message}`);
    }
  }

  private discover(): Promise<Discovery> {
    this.discovery ??= this.loadDiscovery().catch((err: unknown) => {
      this.discovery = null;
      throw err;
    });
    return this.discovery;
  }

  private async loadDiscovery(): Promise<Discovery> {
    const { issuer } = this.config;
    const res = await this.fetchImpl(`${issuer}/.well-known/openid-configuration`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`issuer discovery returned HTTP ${res.status}`);
    const doc = (await res.json()) as Record<string, unknown>;
    if (doc.issuer !== issuer) throw new Error("issuer discovery names a different issuer");
    const methods = doc.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256")) throw new Error("the issuer does not support PKCE S256");
    // Every endpoint must live on the issuer's own origin, so a tampered document cannot redirect codes or tokens.
    const origin = new URL(issuer).origin;
    const endpoint = (name: string): string => {
      const value = doc[name];
      if (typeof value !== "string" || !URL.canParse(value)) throw new Error(`issuer discovery has no ${name}`);
      const url = new URL(value);
      if (url.origin !== origin) throw new Error(`issuer ${name} is not on the issuer origin`);
      return url.href;
    };
    return {
      authorizationEndpoint: endpoint("authorization_endpoint"),
      tokenEndpoint: endpoint("token_endpoint"),
      revocationEndpoint: doc.revocation_endpoint === undefined ? null : endpoint("revocation_endpoint"),
      jwks: createRemoteJWKSet(new URL(endpoint("jwks_uri")), { timeoutDuration: HTTP_TIMEOUT_MS, [customFetch]: this.fetchImpl }),
    };
  }
}

function page(message: string, status = 200): Response {
  const body = `<!doctype html><meta charset="utf-8"><title>Apollo</title><body style="font:16px system-ui;margin:3em">${message}</body>`;
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

