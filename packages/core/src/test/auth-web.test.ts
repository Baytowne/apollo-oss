import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createWebAuth, type VerifiedIdToken, type WebAuth } from "../auth-web.js";

const ISSUER = "https://id.example.com/oidc";
const CLIENT = "apollo-web";
const APP = "https://apollo.example.test:8443";
const REDIRECT = `${APP}/auth/callback`;
const KEY = "k".repeat(32);
const ACCESS = "access-SECRET-a1";
const REFRESH = "refresh-SECRET-r1";

interface Call {
  url: string;
  body: URLSearchParams;
}

/** Fake OpenID Connect issuer: discovery, one-shot codes bound to nonce + PKCE challenge, token and revocation endpoints. */
function fakeIssuer() {
  const codes = new Map<string, { nonce: string; challenge: string; redirectUri: string }>();
  const calls: Call[] = [];
  let claims: (nonce: string) => Partial<VerifiedIdToken> = () => ({});
  let discoveryUp = true;
  let tokenStatus = 200;
  let n = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body : "");
    calls.push({ url, body });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      if (!discoveryUp) return json(503, {});
      return json(200, {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        revocation_endpoint: `${ISSUER}/token/revocation`,
        jwks_uri: `${ISSUER}/jwks`,
      });
    }
    if (url === `${ISSUER}/token`) {
      const grant = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      const verifier = body.get("code_verifier") ?? "";
      if (tokenStatus !== 200) return json(tokenStatus, { error: "invalid_grant", error_description: `bad ${REFRESH}` });
      if (!grant || body.get("client_id") !== CLIENT || body.get("redirect_uri") !== grant.redirectUri) return json(400, { error: "invalid_grant" });
      if (createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return json(400, { error: "invalid_grant" });
      const payload = { issuer: ISSUER, audience: CLIENT, nonce: grant.nonce, subject: "user-1", role: "owner", permissions: ["apollo.use"], username: "alex", name: "Alex", email: "alex@example.test", ...claims(grant.nonce) };
      return json(200, { access_token: ACCESS, refresh_token: REFRESH, id_token: `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`, token_type: "Bearer" });
    }
    if (url === `${ISSUER}/token/revocation`) return new Response(null, { status: 200 });
    return json(404, {});
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    setClaims: (f: typeof claims) => (claims = f),
    setDiscoveryUp: (up: boolean) => (discoveryUp = up),
    setTokenStatus: (s: number) => (tokenStatus = s),
    /** What the user's browser + issuer login would produce for an authorize URL. */
    authorize(location: string) {
      const q = new URL(location).searchParams;
      const code = `code-${++n}`;
      codes.set(code, { nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirectUri: q.get("redirect_uri")! });
      return { code, state: q.get("state")! };
    },
  };
}

/** Signature-checking stand-in for the ES256 verifier: rejects anything not minted by the fake issuer. */
async function verifyIdToken(idToken: string): Promise<VerifiedIdToken> {
  const [head, body, sig] = idToken.split(".");
  if (head !== "fake" || sig !== "sig" || !body) throw new Error("bad signature");
  return JSON.parse(Buffer.from(body, "base64url").toString()) as VerifiedIdToken;
}

async function harness(t: { after(fn: () => unknown): void }) {
  const issuer = fakeIssuer();
  const clock = { now: 1_000_000 };
  const auth: WebAuth = createWebAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT, sessionKey: KEY, verifyIdToken, fetchImpl: issuer.fetchImpl, now: () => clock.now });
  const server: Server = createServer(async (req, res) => {
    if (!(await auth.handle(req, res))) {
      res.writeHead(418);
      res.end();
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const seen: string[] = [];
  async function call(path: string, init: { method?: string; cookie?: string; origin?: string } = {}) {
    const headers: Record<string, string> = {};
    if (init.cookie) headers.cookie = init.cookie;
    if (init.origin) headers.origin = init.origin;
    const res = await fetch(base + path, { method: init.method ?? "GET", headers, redirect: "manual" });
    const text = await res.text();
    const setCookies = res.headers.getSetCookie();
    seen.push(text, ...setCookies, res.headers.get("location") ?? "");
    return { status: res.status, text, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, location: res.headers.get("location"), setCookies };
  }
  const pair = (setCookie: string) => setCookie.split(";")[0]!;
  const cookieNamed = (setCookies: string[], name: string) => setCookies.find((c) => c.startsWith(`${name}=`));
  async function start() {
    const r = await call("/auth/start");
    assert.equal(r.status, 302);
    const stateCookie = cookieNamed(r.setCookies, "__Host-apollo_auth")!;
    return { ...r, stateCookie: pair(stateCookie), stateCookieRaw: stateCookie, ...issuer.authorize(r.location!) };
  }
  async function signIn() {
    const s = await start();
    const cb = await call(`/auth/callback?code=${s.code}&state=${s.state}`, { cookie: s.stateCookie });
    assert.equal(cb.status, 302, cb.text);
    const session = cookieNamed(cb.setCookies, "__Host-apollo_session")!;
    return { ...cb, sessionCookie: pair(session), sessionCookieRaw: session };
  }
  return { issuer, clock, auth, call, start, signIn, seen, pair, cookieNamed };
}

const tokenCalls = (h: { issuer: { calls: Call[] } }) => h.issuer.calls.filter((c) => c.url === `${ISSUER}/token`).length;
const revocations = (h: { issuer: { calls: Call[] } }) => h.issuer.calls.filter((c) => c.url.endsWith("/token/revocation"));

test("start redirects to the issuer with PKCE S256, state, nonce and a hardened state cookie", async (t) => {
  const h = await harness(t);
  const s = await h.start();
  const url = new URL(s.location!);
  assert.equal(url.origin + url.pathname, `${ISSUER}/auth`);
  const q = url.searchParams;
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("client_id"), CLIENT);
  assert.equal(q.get("redirect_uri"), REDIRECT);
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.match(q.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.get("state")!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.get("nonce")!, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(q.get("state"), q.get("nonce"));
  assert.ok(q.get("scope")!.split(" ").includes("openid") && q.get("scope")!.includes("offline_access"));
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=600"]) assert.ok(s.stateCookieRaw.includes(attr), attr);
  assert.ok(!s.stateCookieRaw.includes(q.get("code_challenge")!), "verifier material stays server-side");
  const second = await h.start();
  assert.notEqual(second.state, s.state);
});

test("callback exchanges the code server-side, sets an opaque session cookie and redirects to /", async (t) => {
  const h = await harness(t);
  const cb = await h.signIn();
  assert.equal(cb.location, "/");
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.ok(cb.sessionCookieRaw.includes(attr), attr);
  assert.ok(h.cookieNamed(cb.setCookies, "__Host-apollo_auth")!.includes("Max-Age=0"), "state cookie cleared");
  const exchange = h.issuer.calls.find((c) => c.url === `${ISSUER}/token`)!;
  assert.equal(exchange.body.get("grant_type"), "authorization_code");
  assert.equal(exchange.body.has("client_secret"), false);

  const status = await h.call("/auth/status", { cookie: cb.sessionCookie });
  assert.deepEqual(status.body, {
    authenticated: true,
    owner: { subject: "user-1", username: "alex", name: "Alex", email: "alex@example.test", permissions: ["apollo.use"], expiresAt: h.clock.now + 8 * 3600_000 },
  });
  const owner = h.auth.verifySessionCookie({ headers: { cookie: `other=1; ${cb.sessionCookie}` } });
  assert.equal(owner?.subject, "user-1");
  assert.deepEqual((await h.call("/auth/status")).body, { authenticated: false });
});

test("a callback is single-use: replaying code and state fails without a second exchange", async (t) => {
  const h = await harness(t);
  const s = await h.start();
  const path = `/auth/callback?code=${s.code}&state=${s.state}`;
  assert.equal((await h.call(path, { cookie: s.stateCookie })).status, 302);
  const replay = await h.call(path, { cookie: s.stateCookie });
  assert.equal(replay.status, 400);
  assert.equal(replay.setCookies.some((c) => c.startsWith("__Host-apollo_session=")), false);
  assert.equal(tokenCalls(h), 1);
});

test("CSRF and state-cookie tampering are rejected before any token exchange", async (t) => {
  const h = await harness(t);
  const victim = await h.start();
  const attacker = await h.start();
  const cases: [string, string | undefined][] = [
    // login CSRF: attacker's code/state delivered to a victim browser holding its own state cookie
    [`/auth/callback?code=${attacker.code}&state=${attacker.state}`, victim.stateCookie],
    [`/auth/callback?code=${victim.code}&state=${victim.state}`, undefined],
    [`/auth/callback?code=${victim.code}&state=${victim.state}`, `${victim.stateCookie.slice(0, -2)}xx`],
    [`/auth/callback?code=${victim.code}&state=${victim.state}`, `__Host-apollo_auth=${victim.state}`],
    [`/auth/callback?code=${victim.code}`, victim.stateCookie],
    [`/auth/callback?code=${victim.code}&state=${victim.state}x`, victim.stateCookie],
  ];
  for (const [path, cookie] of cases) {
    const r = await h.call(path, cookie ? { cookie } : {});
    assert.equal(r.status, 400, path);
    assert.equal(r.setCookies.some((c) => c.startsWith("__Host-apollo_session=")), false);
  }
  assert.equal(tokenCalls(h), 0);
  // the untouched flow still works afterwards
  assert.equal((await h.call(`/auth/callback?code=${victim.code}&state=${victim.state}`, { cookie: victim.stateCookie })).status, 302);
});

test("session cookie tampering, cross-purpose cookies and foreign keys are not accepted", async (t) => {
  const h = await harness(t);
  const { sessionCookie } = await h.signIn();
  const [name, value] = sessionCookie.split("=") as [string, string];
  const sid = value.slice(0, value.lastIndexOf("."));
  const s = await h.start();
  const foreign = createWebAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT, sessionKey: "z".repeat(32), verifyIdToken, fetchImpl: h.issuer.fetchImpl });
  const forged = [
    `${name}=${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`,
    `${name}=${sid}`,
    `${name}=x${value}`,
    `${name}=${s.stateCookie.split("=")[1]}`,
    `${name}=${"a".repeat(300)}`,
  ];
  for (const cookie of forged) {
    assert.equal(h.auth.verifySessionCookie({ headers: { cookie } }), null, cookie);
    assert.deepEqual((await h.call("/auth/status", { cookie })).body, { authenticated: false });
  }
  assert.equal(foreign.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
  assert.notEqual(h.auth.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
});

test("expired state and expired sessions fail closed", async (t) => {
  const h = await harness(t);
  const s = await h.start();
  h.clock.now += 10 * 60_000 + 1;
  assert.equal((await h.call(`/auth/callback?code=${s.code}&state=${s.state}`, { cookie: s.stateCookie })).status, 400);
  assert.equal(tokenCalls(h), 0);

  const { sessionCookie } = await h.signIn();
  h.clock.now += 8 * 3600_000 - 1;
  assert.notEqual(h.auth.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
  h.clock.now += 1;
  assert.equal(h.auth.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
  assert.deepEqual((await h.call("/auth/status", { cookie: sessionCookie })).body, { authenticated: false });
});

test("id_token nonce, audience, issuer, owner role and signature are enforced; refresh is revoked on rejection", async (t) => {
  const h = await harness(t);
  const bad: [string, (nonce: string) => Partial<VerifiedIdToken>][] = [
    ["nonce", () => ({ nonce: "someone-elses-nonce" })],
    ["missing nonce", () => ({ nonce: null })],
    ["audience", () => ({ audience: ["other-client"] })],
    ["issuer", () => ({ issuer: "https://evil.example/oidc" })],
    ["role", () => ({ role: "member" })],
    ["subject", () => ({ subject: "" })],
  ];
  for (const [label, claims] of bad) {
    h.issuer.setClaims(claims);
    const s = await h.start();
    const r = await h.call(`/auth/callback?code=${s.code}&state=${s.state}`, { cookie: s.stateCookie });
    assert.equal(r.status, 403, label);
    assert.equal(r.setCookies.some((c) => c.startsWith("__Host-apollo_session=")), false, label);
  }
  assert.equal(revocations(h).length, bad.length);
  assert.ok(revocations(h).every((c) => c.body.get("token") === REFRESH && c.body.get("token_type_hint") === "refresh_token"));

  h.issuer.setClaims(() => ({ audience: ["other", CLIENT], role: ["member", "owner"] }));
  assert.equal((await h.signIn()).location, "/");
});

test("verifier failures (bad signature) are rejected", async (t) => {
  const issuer = fakeIssuer();
  const auth = createWebAuth({
    issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT, sessionKey: KEY, fetchImpl: issuer.fetchImpl,
    verifyIdToken: async () => {
      throw new Error("token signature invalid");
    },
  });
  const server = createServer(async (req, res) => void (await auth.handle(req, res)));
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const start = await fetch(`${base}/auth/start`, { redirect: "manual" });
  const { code, state } = issuer.authorize(start.headers.get("location")!);
  const cb = await fetch(`${base}/auth/callback?code=${code}&state=${state}`, { redirect: "manual", headers: { cookie: start.headers.getSetCookie()[0]!.split(";")[0]! } });
  assert.equal(cb.status, 403);
  assert.deepEqual(await cb.json(), { error: "owner sign-in required" });
});

test("logout requires same origin, revokes the refresh token and clears cookie and session", async (t) => {
  const h = await harness(t);
  const { sessionCookie } = await h.signIn();
  assert.equal((await h.call("/auth/logout", { method: "POST", cookie: sessionCookie, origin: "https://evil.example" })).status, 403);
  assert.equal((await h.call("/auth/logout", { method: "POST", cookie: sessionCookie })).status, 403);
  assert.equal((await h.call("/auth/logout", { cookie: sessionCookie, origin: APP })).status, 405);
  assert.notEqual(h.auth.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
  assert.equal(revocations(h).length, 0);

  const out = await h.call("/auth/logout", { method: "POST", cookie: sessionCookie, origin: APP });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, revoked: true });
  assert.ok(h.cookieNamed(out.setCookies, "__Host-apollo_session")!.includes("Max-Age=0"));
  assert.deepEqual(revocations(h).map((c) => [c.body.get("token"), c.body.get("token_type_hint"), c.body.get("client_id")]), [[REFRESH, "refresh_token", CLIENT]]);
  assert.equal(h.auth.verifySessionCookie({ headers: { cookie: sessionCookie } }), null);
  assert.deepEqual((await h.call("/auth/status", { cookie: sessionCookie })).body, { authenticated: false });
});

test("pending sign-ins are capped and recover after expiry; session map is bounded", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 32; i++) assert.equal((await h.call("/auth/start")).status, 302);
  assert.equal((await h.call("/auth/start")).status, 429);
  h.clock.now += 10 * 60_000 + 1;
  assert.equal((await h.call("/auth/start")).status, 302);

  const cookies: string[] = [];
  for (let i = 0; i < 9; i++) cookies.push((await h.signIn()).sessionCookie);
  assert.equal(h.auth.verifySessionCookie({ headers: { cookie: cookies[0] } }), null, "oldest evicted at cap");
  for (const cookie of cookies.slice(1)) assert.notEqual(h.auth.verifySessionCookie({ headers: { cookie } }), null);
  assert.equal(revocations(h).length, 1);
});

test("no arbitrary redirects: success always lands on / and config rejects foreign callbacks", async (t) => {
  const h = await harness(t);
  const r = await h.call("/auth/start?returnTo=https://evil.example&redirect_uri=https://evil.example/cb");
  assert.equal(new URL(r.location!).searchParams.get("redirect_uri"), REDIRECT);
  const { code, state } = h.issuer.authorize(r.location!);
  const stateCookie = h.pair(h.cookieNamed(r.setCookies, "__Host-apollo_auth")!);
  const cb = await h.call(`/auth/callback?code=${code}&state=${state}&next=//evil.example&redirect=https://evil.example`, { cookie: stateCookie });
  assert.equal(cb.location, "/");

  const base = { issuer: ISSUER, clientId: CLIENT, sessionKey: KEY, verifyIdToken };
  assert.throws(() => createWebAuth({ ...base, redirectUri: `${APP}/elsewhere` }));
  assert.throws(() => createWebAuth({ ...base, redirectUri: "http://apollo.example.test/auth/callback" }));
  assert.throws(() => createWebAuth({ ...base, redirectUri: `${REDIRECT}?next=x` }));
  assert.throws(() => createWebAuth({ ...base, redirectUri: REDIRECT, sessionKey: "short" }));
});

test("issuer outages and token errors fail closed with generic messages", async (t) => {
  const h = await harness(t);
  h.issuer.setDiscoveryUp(false);
  assert.equal((await h.call("/auth/start")).status, 503);
  h.issuer.setDiscoveryUp(true);
  h.issuer.setTokenStatus(400);
  const s = await h.start();
  const r = await h.call(`/auth/callback?code=${s.code}&state=${s.state}`, { cookie: s.stateCookie });
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { error: "token exchange failed" });

  const denied = await h.start();
  const d = await h.call(`/auth/callback?error=access_denied&error_description=%3Cscript%3E&state=${denied.state}`, { cookie: denied.stateCookie });
  assert.equal(d.status, 401);
  assert.ok(!d.text.includes("script"));
});

test("routing: non-auth paths pass through, unknown auth paths 404, wrong methods 405", async (t) => {
  const h = await harness(t);
  assert.equal((await h.call("/rpc")).status, 418);
  assert.equal((await h.call("/authx")).status, 418);
  assert.equal((await h.call("/auth/nope")).status, 404);
  assert.equal((await h.call("/auth/start", { method: "POST" })).status, 405);
  assert.equal((await h.call("/auth/status", { method: "POST" })).status, 405);
});

test("no token, refresh, verifier or session key ever reaches a browser response", async (t) => {
  const h = await harness(t);
  const { sessionCookie } = await h.signIn();
  await h.call("/auth/status", { cookie: sessionCookie });
  h.issuer.setTokenStatus(400);
  const s = await h.start();
  await h.call(`/auth/callback?code=${s.code}&state=${s.state}`, { cookie: s.stateCookie });
  h.issuer.setTokenStatus(200);
  await h.call("/auth/logout", { method: "POST", cookie: sessionCookie, origin: APP });

  const verifiers = h.issuer.calls.map((c) => c.body.get("code_verifier")).filter((v): v is string => !!v);
  assert.ok(verifiers.length >= 1);
  const everything = h.seen.join("\n");
  for (const secret of [ACCESS, REFRESH, KEY, "fake.", ...verifiers]) assert.ok(!everything.includes(secret), `leaked ${secret.slice(0, 8)}`);
});
