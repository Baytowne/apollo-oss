import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";

/** OpenID Connect web client flow for the owner's sign-in: auth-code + PKCE S256, server-side token exchange, HttpOnly session cookie. */

const STATE_COOKIE = "__Host-apollo_auth";
const SESSION_COOKIE = "__Host-apollo_session";
const STATE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 8 * 60 * 60_000;
const MAX_PENDING = 32;
const MAX_SESSIONS = 8;
const MAX_PARAM = 2048;
export const DEFAULT_SIGN_IN_SCOPE = "openid email profile offline_access";
const OWNER_ROLE = "owner";

/** Claims the injected verifier returns after checking the ES256 signature and expiry. */
export interface VerifiedIdToken {
  issuer: string;
  audience: string | string[];
  nonce: string | null;
  subject: string;
  role: string | string[];
  permissions: string[];
  username?: string | null;
  name?: string | null;
  email?: string | null;
}

/** Everything a browser or the WS upgrade may learn about the signed-in owner. */
export interface WebOwner {
  subject: string;
  username: string | null;
  name: string | null;
  email: string | null;
  permissions: string[];
  /** Session expiry, Unix ms. */
  expiresAt: number;
}

export interface WebAuthOptions {
  issuer: string;
  clientId: string;
  /** Space-separated scopes; default `DEFAULT_SIGN_IN_SCOPE`. */
  scope?: string;
  redirectUri: string;
  /** HMAC key for cookie signatures, at least 32 bytes. */
  sessionKey: string | Uint8Array;
  /** Must verify signature/expiry and should enforce `expected`; results are re-checked here. */
  verifyIdToken(idToken: string, expected: { issuer: string; audience: string; nonce: string }): Promise<VerifiedIdToken>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface WebAuth {
  /** The issuer browsers are sent to (the page's form-action allows its origin). */
  readonly issuer: string;
  /** Serves `/auth/*`; resolves false for any other path. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Owner for a valid, unexpired signed session cookie; null otherwise. */
  verifySessionCookie(req: { headers: IncomingHttpHeaders }): WebOwner | null;
}

interface Discovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
}

interface Pending {
  verifier: string;
  nonce: string;
  expiresAt: number;
}

interface Session {
  owner: WebOwner;
  refreshToken: string | null;
}

const rand = () => randomBytes(32).toString("base64url");

function cookieValue(headers: IncomingHttpHeaders, name: string): string | null {
  for (const part of (headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Lax`;
}

function send(res: ServerResponse, status: number, body: unknown, cookies: string[] = []): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...(cookies.length ? { "set-cookie": cookies } : {}),
  });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, location: string, cookies: string[]): void {
  res.writeHead(302, { location, "cache-control": "no-store", "set-cookie": cookies });
  res.end();
}

const includes = (v: string | string[], want: string) => (Array.isArray(v) ? v.includes(want) : v === want);
const text = (v: unknown) => (typeof v === "string" && v !== "" ? v.slice(0, 256) : null);

export function createWebAuth(opts: WebAuthOptions): WebAuth {
  const { issuer, clientId, redirectUri, verifyIdToken } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const key = typeof opts.sessionKey === "string" ? Buffer.from(opts.sessionKey) : Buffer.from(opts.sessionKey);
  if (key.length < 32) throw new Error("auth-web: sessionKey must be at least 32 bytes");
  if (!clientId) throw new Error("auth-web: clientId required");
  const issuerUrl = new URL(issuer);
  const appUrl = new URL(redirectUri);
  if (issuerUrl.protocol !== "https:" || appUrl.protocol !== "https:") throw new Error("auth-web: issuer and redirectUri must be https");
  if (appUrl.pathname !== "/auth/callback" || appUrl.search || appUrl.hash) throw new Error("auth-web: redirectUri must be <origin>/auth/callback");

  const pending = new Map<string, Pending>();
  const sessions = new Map<string, Session>();
  let discovered: Promise<Discovery> | null = null;

  const sign = (purpose: string, value: string) => createHmac("sha256", key).update(`${purpose}:${value}`).digest("base64url");
  const signed = (purpose: string, value: string) => `${value}.${sign(purpose, value)}`;
  function unsign(purpose: string, raw: string | null): string | null {
    if (!raw || raw.length > 256) return null;
    const dot = raw.lastIndexOf(".");
    if (dot <= 0) return null;
    const value = raw.slice(0, dot);
    return sameText(raw.slice(dot + 1), sign(purpose, value)) ? value : null;
  }

  function endpoint(doc: Record<string, unknown>, name: string): string {
    const raw = doc[name];
    const url = typeof raw === "string" && URL.canParse(raw) ? new URL(raw) : null;
    if (!url || url.origin !== issuerUrl.origin) throw new Error(`issuer discovery ${name} invalid`);
    return url.href;
  }

  // ponytail: discovery cached for the process lifetime; restart picks up issuer endpoint moves.
  function discover(): Promise<Discovery> {
    discovered ??= (async () => {
      const res = await fetchImpl(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (res.status !== 200) throw new Error(`issuer discovery HTTP ${res.status}`);
      const doc = (await res.json()) as Record<string, unknown>;
      if (doc.issuer !== issuer) throw new Error("issuer discovery issuer mismatch");
      return {
        authorizationEndpoint: endpoint(doc, "authorization_endpoint"),
        tokenEndpoint: endpoint(doc, "token_endpoint"),
        revocationEndpoint: doc.revocation_endpoint === undefined ? null : endpoint(doc, "revocation_endpoint"),
      };
    })().catch((err: unknown) => {
      discovered = null;
      throw err;
    });
    return discovered;
  }

  function prune(): void {
    const t = now();
    for (const [k, p] of pending) if (p.expiresAt <= t) pending.delete(k);
    for (const [k, s] of sessions) if (s.owner.expiresAt <= t) sessions.delete(k);
  }

  async function revoke(refreshToken: string | null): Promise<boolean> {
    if (!refreshToken) return true;
    try {
      const { revocationEndpoint } = await discover();
      if (!revocationEndpoint) return false;
      const res = await fetchImpl(revocationEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async function start(res: ServerResponse): Promise<void> {
    prune();
    if (pending.size >= MAX_PENDING) return send(res, 429, { error: "too many pending sign-ins" });
    let auth: Discovery;
    try {
      auth = await discover();
    } catch {
      return send(res, 503, { error: "issuer unavailable" });
    }
    const state = rand();
    const verifier = rand();
    const nonce = rand();
    pending.set(state, { verifier, nonce, expiresAt: now() + STATE_TTL_MS });
    const url = new URL(auth.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: opts.scope?.trim() || DEFAULT_SIGN_IN_SCOPE,
      prompt: "consent",
      state,
      nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    redirect(res, url.href, [cookie(STATE_COOKIE, signed("state", state), STATE_TTL_MS / 1000)]);
  }

  async function callback(req: IncomingMessage, res: ServerResponse, params: URLSearchParams): Promise<void> {
    const clear = [cookie(STATE_COOKIE, "", 0)];
    const state = params.get("state") ?? "";
    const code = params.get("code") ?? "";
    const bound = unsign("state", cookieValue(req.headers, STATE_COOKIE));
    if (!bound || !state || state.length > MAX_PARAM || !sameText(bound, state)) return send(res, 400, { error: "sign-in state invalid" }, clear);
    const flow = pending.get(state);
    pending.delete(state);
    if (!flow || flow.expiresAt <= now()) return send(res, 400, { error: "sign-in state expired" }, clear);
    if (params.has("error")) return send(res, 401, { error: "sign-in denied" }, clear);
    if (!code || code.length > MAX_PARAM) return send(res, 400, { error: "authorization code missing" }, clear);

    let tokens: { id_token?: unknown; refresh_token?: unknown };
    try {
      const { tokenEndpoint } = await discover();
      const r = await fetchImpl(tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: flow.verifier }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (r.status !== 200) return send(res, 502, { error: "token exchange failed" }, clear);
      tokens = (await r.json()) as typeof tokens;
    } catch {
      return send(res, 502, { error: "token exchange failed" }, clear);
    }
    const refreshToken = typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : null;
    if (typeof tokens.id_token !== "string") {
      await revoke(refreshToken);
      return send(res, 502, { error: "token exchange failed" }, clear);
    }

    let claims: VerifiedIdToken;
    try {
      claims = await verifyIdToken(tokens.id_token, { issuer, audience: clientId, nonce: flow.nonce });
      if (claims.issuer !== issuer || !includes(claims.audience, clientId)) throw new Error("issuer or audience mismatch");
      if (typeof claims.nonce !== "string" || !sameText(claims.nonce, flow.nonce)) throw new Error("nonce mismatch");
      if (!includes(claims.role, OWNER_ROLE)) throw new Error("owner role required");
      if (typeof claims.subject !== "string" || !claims.subject) throw new Error("subject missing");
    } catch {
      await revoke(refreshToken);
      return send(res, 403, { error: "owner sign-in required" }, clear);
    }

    prune();
    // ponytail: oldest session evicted at the cap; only owner sign-ins reach here.
    while (sessions.size >= MAX_SESSIONS) {
      const [oldest, s] = sessions.entries().next().value!;
      sessions.delete(oldest);
      void revoke(s.refreshToken);
    }
    const sid = rand();
    sessions.set(sid, {
      refreshToken,
      owner: {
        subject: claims.subject,
        username: text(claims.username),
        name: text(claims.name),
        email: text(claims.email),
        permissions: Array.isArray(claims.permissions) ? claims.permissions.filter((p) => typeof p === "string") : [],
        expiresAt: now() + SESSION_TTL_MS,
      },
    });
    redirect(res, "/", [...clear, cookie(SESSION_COOKIE, signed("session", sid), SESSION_TTL_MS / 1000)]);
  }

  function sessionId(headers: IncomingHttpHeaders): string | null {
    const sid = unsign("session", cookieValue(headers, SESSION_COOKIE));
    const s = sid ? sessions.get(sid) : undefined;
    if (!sid || !s) return null;
    if (s.owner.expiresAt <= now()) {
      sessions.delete(sid);
      return null;
    }
    return sid;
  }

  function verifySessionCookie(req: { headers: IncomingHttpHeaders }): WebOwner | null {
    const sid = sessionId(req.headers);
    return sid ? structuredClone(sessions.get(sid)!.owner) : null;
  }

  async function logout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== appUrl.origin) return send(res, 403, { error: "cross-origin logout refused" });
    const sid = sessionId(req.headers);
    const s = sid ? sessions.get(sid) : undefined;
    if (sid) sessions.delete(sid);
    const revoked = await revoke(s?.refreshToken ?? null);
    send(res, 200, { ok: true, revoked }, [cookie(SESSION_COOKIE, "", 0)]);
  }

  const routes: Record<string, string> = { "/auth/start": "GET", "/auth/callback": "GET", "/auth/status": "GET", "/auth/logout": "POST" };

  return {
    issuer,
    verifySessionCookie,
    async handle(req, res) {
      const url = new URL(req.url ?? "/", "http://local");
      if (!url.pathname.startsWith("/auth/")) return false;
      const method = routes[url.pathname];
      if (!method) send(res, 404, { error: "not found" });
      else if (req.method !== method) {
        res.setHeader("allow", method);
        send(res, 405, { error: "method not allowed" });
      } else if (url.pathname === "/auth/start") await start(res);
      else if (url.pathname === "/auth/callback") await callback(req, res, url.searchParams);
      else if (url.pathname === "/auth/logout") await logout(req, res);
      else {
        const owner = verifySessionCookie(req);
        send(res, 200, owner ? { authenticated: true, owner } : { authenticated: false });
      }
      return true;
    },
  };
}
