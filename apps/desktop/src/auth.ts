// The owner's sign-in for the desktop main process: OIDC authorization code + PKCE (S256) as a public client (default
// `apollo-desktop`), system browser, `apollo://auth/callback`. The issuer is whatever the connected core offers at
// `/auth/provider` (main.ts), so no account service is built in. Codes and tokens never reach logs or errors.
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, decodeJwt, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { AuthSession } from "./settings.js";

export const DESKTOP_CLIENT_ID = "apollo-desktop";
export const AUTH_CALLBACK = "apollo://auth/callback";
export const DEFAULT_SCOPE = "openid profile email offline_access";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 10_000;
const REFRESH_SKEW_MS = 60_000;
const MAX_CALLBACK_LENGTH = 4096;
// JWKS fetch problems are outages, not evidence the token is bad; every other verification failure is.
const TRANSIENT_JOSE_CODES: Record<string, true> = { ERR_JOSE_GENERIC: true, ERR_JWKS_TIMEOUT: true, ERR_JWKS_INVALID: true };

export type AuthStatus =
  | { signedIn: false; pending: boolean }
  | {
      signedIn: true;
      pending: boolean;
      subject: string;
      name: string | null;
      roles: string[];
      permissions: string[];
      expiresAt: number;
    };

export interface SessionStore {
  getAuth(): AuthSession | null;
  setAuth(session: AuthSession | null): void;
}

/** Where and how the owner signs in: from the core's `/auth/provider` (`clients.desktop`), or fixed (tests). */
export interface SignInConfig {
  /** Shown on the sign-in button, e.g. "Sign in with <name>". */
  name: string;
  issuer: string;
  clientId: string;
  scope: string;
}

export interface OwnerSignInOptions {
  store: SessionStore;
  openExternal(url: string): Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
  /** The sign-in the connected core offers, resolved when a sign-in, refresh or revocation needs it; null: none. */
  provider?: () => Promise<SignInConfig | null>;
  /** A fixed issuer instead of `provider` (with `clientId`, `scope`). */
  issuer?: string;
  clientId?: string;
  scope?: string;
  loginTimeoutMs?: number;
  log?: (message: string) => void;
}

interface Discovery {
  config: SignInConfig;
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

interface PendingLogin {
  state: string;
  nonce: string;
  verifier: string;
  consumed: boolean;
  timer?: NodeJS.Timeout;
  finish(err: Error | null, status?: AuthStatus): void;
}

/** A failure that proves the stored session is dead (rejected grant, bad id_token), as opposed to an outage. */
class SessionEndedError extends Error {}

/** True only for the exact registered redirect URI (with or without a query); such URLs never route as thread links. */
export function isAuthCallback(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length <= MAX_CALLBACK_LENGTH && (raw === AUTH_CALLBACK || raw.startsWith(`${AUTH_CALLBACK}?`));
}

function random(): string {
  return randomBytes(32).toString("base64url");
}

/** OAuth error codes are short ASCII identifiers; anything else is not echoed. */
function safeCode(value: unknown): string {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value) ? value : "error";
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function statusOf(session: AuthSession, pending: boolean): AuthStatus {
  const claims = decodeJwt(session.idToken);
  const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    signedIn: true,
    pending,
    subject: claims.sub ?? "",
    name: text(claims.name) ?? text(claims.preferred_username) ?? text(claims.email),
    roles: typeof claims.role === "string" ? [claims.role] : strings(claims.role),
    permissions: strings(claims.permissions),
    expiresAt: session.expiresAt,
  };
}

export class OwnerSignIn {
  private readonly store: SessionStore;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly provider: () => Promise<SignInConfig | null>;
  private readonly loginTimeoutMs: number;
  private readonly log: (message: string) => void;
  private discovery: { issuer: string; doc: Promise<Discovery> } | null = null;
  private login: PendingLogin | null = null;
  private refreshing: Promise<AuthSession | null> | null = null;
  // Bumped by signOut so an in-flight refresh cannot write the session back afterwards.
  private epoch = 0;

  constructor(options: OwnerSignInOptions) {
    this.store = options.store;
    this.openExternal = options.openExternal;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    const fixed: SignInConfig | null = options.issuer
      ? { name: new URL(options.issuer).hostname, issuer: options.issuer, clientId: options.clientId ?? DESKTOP_CLIENT_ID, scope: options.scope ?? DEFAULT_SCOPE }
      : null;
    this.provider = options.provider ?? (async () => fixed);
    this.loginTimeoutMs = options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
  }

  /** Opens the issuer in the system browser; settles when the callback completes, fails, or times out. One at a time. */
  signIn(): Promise<AuthStatus> {
    if (this.login !== null) return Promise.reject(new Error("a sign-in is already in progress"));
    let resolveLogin!: (status: AuthStatus) => void;
    let rejectLogin!: (err: Error) => void;
    const done = new Promise<AuthStatus>((resolve, reject) => {
      resolveLogin = resolve;
      rejectLogin = reject;
    });
    const login: PendingLogin = {
      state: random(),
      nonce: random(),
      verifier: random(),
      consumed: false,
      finish: (err, status) => {
        if (this.login !== login) return;
        this.login = null;
        clearTimeout(login.timer);
        if (err) rejectLogin(err);
        else resolveLogin(status!);
      },
    };
    this.login = login;
    login.timer = setTimeout(() => login.finish(new Error("sign-in timed out")), this.loginTimeoutMs);
    this.discover()
      .then((d) => {
        if (this.login !== login) return;
        const url = new URL(d.authorizationEndpoint);
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: d.config.clientId,
          redirect_uri: AUTH_CALLBACK,
          scope: d.config.scope,
          // oidc-provider issuers only issue a refresh token for offline_access with an explicit consent prompt.
          prompt: "consent",
          state: login.state,
          nonce: login.nonce,
          code_challenge: createHash("sha256").update(login.verifier).digest("base64url"),
          code_challenge_method: "S256",
        }).toString();
        return this.openExternal(url.href);
      })
      .catch((err: Error) => login.finish(err));
    return done;
  }

  /** Accepts the redirect for the waiting sign-in exactly once; replays and strays are dropped. */
  handleCallback(raw: string): void {
    const login = this.login;
    if (login === null || login.consumed) {
      this.log("ignored a sign-in callback: no sign-in is waiting for one");
      return;
    }
    login.consumed = true;
    this.completeLogin(login, new URL(raw).searchParams).then(
      (status) => login.finish(null, status),
      (err: Error) => login.finish(err),
    );
  }

  async status(): Promise<AuthStatus> {
    const session = await this.currentSession();
    const pending = this.login !== null;
    return session ? statusOf(session, pending) : { signedIn: false, pending };
  }

  /** The current (refreshed when near expiry) ID token for `hello`; refresh material never leaves this module. */
  async idToken(): Promise<string | null> {
    return (await this.currentSession())?.idToken ?? null;
  }

  /** The current (refreshed when near expiry) access token, for the release channel; null while signed out. */
  async accessToken(): Promise<string | null> {
    return (await this.currentSession())?.accessToken ?? null;
  }

  /** The current access token with its expiry (epoch ms), for the local core's shared models; null while signed out. */
  async accessSession(): Promise<{ token: string; expiresAt: number } | null> {
    const session = await this.currentSession();
    return session ? { token: session.accessToken, expiresAt: session.expiresAt } : null;
  }

  /** Cancels a waiting sign-in, clears local tokens, then revokes them at the issuer (best effort). */
  async signOut(): Promise<AuthStatus> {
    this.epoch++;
    this.login?.finish(new Error("sign-in was cancelled"));
    const session = this.store.getAuth();
    this.store.setAuth(null);
    if (session !== null) await this.revoke(session);
    return { signedIn: false, pending: false };
  }

  private async completeLogin(login: PendingLogin, params: URLSearchParams): Promise<AuthStatus> {
    if (params.get("state") !== login.state) throw new Error("sign-in callback state does not match this sign-in");
    const d = await this.discover();
    const iss = params.get("iss");
    if (iss !== null && iss !== d.config.issuer) throw new Error("sign-in callback came from an unexpected issuer");
    if (params.has("error")) throw new Error(`sign-in failed (${safeCode(params.get("error"))})`);
    const code = params.get("code");
    if (!code) throw new Error("sign-in callback has no authorization code");

    const tokens = await this.tokenRequest(d, {
      grant_type: "authorization_code",
      code,
      redirect_uri: AUTH_CALLBACK,
      client_id: d.config.clientId,
      code_verifier: login.verifier,
    });
    const claims = await this.verifyIdToken(d, tokens.idToken);
    if (claims.nonce !== login.nonce) throw new Error("id_token nonce does not match this sign-in");
    if (this.login !== login) throw new Error("sign-in was cancelled");
    const session = this.sessionFrom(tokens, claims, null, d.config.issuer);
    this.store.setAuth(session);
    return statusOf(session, false);
  }

  private async currentSession(): Promise<AuthSession | null> {
    const session = this.store.getAuth();
    if (session === null || session.expiresAt - this.now() > REFRESH_SKEW_MS) return session;
    if (session.refreshToken === null) {
      if (session.expiresAt > this.now()) return session;
      this.store.setAuth(null);
      return null;
    }
    this.refreshing ??= this.refresh(session, session.refreshToken).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refresh(session: AuthSession, refreshToken: string): Promise<AuthSession | null> {
    const epoch = this.epoch;
    try {
      const d = await this.discover();
      // A session from another issuer (the core now offers a different sign-in) cannot be refreshed here.
      if (session.issuer !== undefined && session.issuer !== d.config.issuer) throw new SessionEndedError("the core now offers a different sign-in");
      const tokens = await this.tokenRequest(d, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: d.config.clientId });
      const claims = await this.verifyIdToken(d, tokens.idToken);
      if (claims.sub !== decodeJwt(session.idToken).sub) throw new SessionEndedError("refreshed id_token is for a different subject");
      if (epoch !== this.epoch) return null;
      const next = this.sessionFrom(tokens, claims, refreshToken, d.config.issuer);
      this.store.setAuth(next);
      return next;
    } catch (err) {
      if (err instanceof SessionEndedError) {
        this.log(`sign-in session ended: ${err.message}`);
        if (epoch === this.epoch) this.store.setAuth(null);
        return null;
      }
      this.log(`sign-in refresh failed: ${err instanceof Error ? err.message : "unknown error"}`);
      return session.expiresAt > this.now() ? session : null;
    }
  }

  private sessionFrom(tokens: Tokens, claims: JWTPayload, previousRefresh: string | null, issuer: string): AuthSession {
    const idExpiry = claims.exp! * 1000;
    const accessExpiry = tokens.expiresIn === null ? idExpiry : this.now() + tokens.expiresIn * 1000;
    return {
      idToken: tokens.idToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? previousRefresh,
      expiresAt: Math.min(idExpiry, accessExpiry),
      issuer,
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
        const res = await this.post(d.revocationEndpoint, { token, token_type_hint: hint, client_id: d.config.clientId });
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

  private async tokenRequest(d: Discovery, form: Record<string, string>): Promise<Tokens> {
    const res = await this.post(d.tokenEndpoint, form);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const reason = body && typeof body.error === "string" ? safeCode(body.error) : `HTTP ${res.status}`;
      const message = `the token endpoint refused the request (${reason})`;
      throw res.status === 400 || res.status === 401 ? new SessionEndedError(message) : new Error(message);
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
        issuer: d.config.issuer,
        audience: d.config.clientId,
        algorithms: ["ES256"],
        requiredClaims: ["sub", "exp", "iat"],
        currentDate: new Date(this.now()),
      });
      // OIDC Core 3.1.3.7: when present, azp must name this client.
      if (payload.azp !== undefined && payload.azp !== d.config.clientId) throw new SessionEndedError("id_token azp is not this client");
      return payload;
    } catch (err) {
      if (!(err instanceof errors.JOSEError) || TRANSIENT_JOSE_CODES[err.code]) throw err;
      throw new SessionEndedError(`id_token rejected: ${err.message}`);
    }
  }

  /** The core's sign-in and its issuer's discovery document, cached per issuer. */
  private async discover(): Promise<Discovery> {
    const config = await this.provider();
    if (config === null) throw new Error("the connected core offers no sign-in");
    if (this.discovery?.issuer !== config.issuer) {
      const doc = this.loadDiscovery(config).catch((err: unknown) => {
        if (this.discovery?.doc === doc) this.discovery = null;
        throw err;
      });
      this.discovery = { issuer: config.issuer, doc };
    }
    const d = await this.discovery.doc;
    return { ...d, config };
  }

  private async loadDiscovery(config: SignInConfig): Promise<Discovery> {
    const res = await this.fetchImpl(`${config.issuer}/.well-known/openid-configuration`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`issuer discovery returned HTTP ${res.status}`);
    const doc = (await res.json()) as Record<string, unknown>;
    if (doc.issuer !== config.issuer) throw new Error("issuer discovery names a different issuer");
    const methods = doc.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256")) throw new Error("the issuer does not support PKCE S256");
    // Every endpoint must live on the issuer's own origin, so a tampered document cannot redirect codes or tokens.
    const origin = new URL(config.issuer).origin;
    const endpoint = (name: string): string => {
      const value = doc[name];
      if (typeof value !== "string") throw new Error(`issuer discovery has no ${name}`);
      const url = new URL(value);
      if (url.origin !== origin) throw new Error(`issuer ${name} is not on the issuer origin`);
      return url.href;
    };
    return {
      config,
      authorizationEndpoint: endpoint("authorization_endpoint"),
      tokenEndpoint: endpoint("token_endpoint"),
      revocationEndpoint: doc.revocation_endpoint === undefined ? null : endpoint("revocation_endpoint"),
      jwks: createRemoteJWKSet(new URL(endpoint("jwks_uri")), { timeoutDuration: HTTP_TIMEOUT_MS, [customFetch]: this.fetchImpl }),
    };
  }
}

/**
 * The sign-in a remote core offers its desktop client: `GET <core origin>/auth/provider` (unauthenticated), using its
 * `clients.desktop` id. Null when the core offers none (404) or no desktop client; throws on an outage so callers retry.
 */
export async function fetchSignInProvider(coreUrl: string, fetchImpl: typeof fetch = fetch): Promise<SignInConfig | null> {
  const url = new URL(coreUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
  url.pathname = "/auth/provider";
  url.search = "";
  url.hash = "";
  const res = await fetchImpl(url.href, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the core's sign-in lookup returned HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const clients = body && typeof body.clients === "object" && body.clients !== null ? (body.clients as Record<string, unknown>) : {};
  const issuer = body?.issuer;
  const clientId = clients.desktop;
  if (typeof issuer !== "string" || !URL.canParse(issuer) || new URL(issuer).protocol !== "https:" || typeof clientId !== "string" || clientId === "") return null;
  return {
    name: typeof body?.name === "string" && body.name !== "" ? body.name : new URL(issuer).hostname,
    issuer,
    clientId,
    scope: typeof body?.scope === "string" && body.scope.trim() !== "" ? body.scope : DEFAULT_SCOPE,
  };
}