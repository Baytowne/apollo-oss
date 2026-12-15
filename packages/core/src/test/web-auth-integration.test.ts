import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROTOCOL_VERSION, type EventEnvelope, type JsonRpcNotification, type JsonRpcResponse } from "@apollo/protocol";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { startServer, webAuthFromConfig } from "../rpc.js";
import { Store } from "../store.js";

const ISSUER = "https://id.example.com/oidc";
const CLIENT = "apollo-web";
const APP = "https://apollo.example.test:8443";
const KEY = "session-key-SECRET-0123456789abcdef";
const ACCESS = "access-SECRET-a1";
const REFRESH = "refresh-SECRET-r1";
const DEV_TOKEN = "dev-token-SECRET";
const PROXY = { "x-forwarded-for": "198.51.100.9" };
const SECRETS = [KEY, ACCESS, REFRESH, DEV_TOKEN];

/** Fake OpenID Connect issuer: discovery, JWKS, one-shot PKCE-bound codes minting real ES256 id_tokens, revocation. */
async function fakeIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const forged = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const codes = new Map<string, { nonce: string; challenge: string }>();
  const revoked: string[] = [];
  const issued: string[] = [];
  let signer = privateKey;
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body : "");
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, revocation_endpoint: `${ISSUER}/token/revocation`, jwks_uri: `${ISSUER}/jwks` });
    if (url === `${ISSUER}/jwks`) return json({ keys: [jwk] });
    if (url === `${ISSUER}/token`) {
      const grant = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      if (!grant || body.get("client_id") !== CLIENT || createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== grant.challenge)
        return json({ error: "invalid_grant" }, 400);
      const idToken = await new SignJWT({ nonce: grant.nonce, role: "owner", permissions: ["apollo.use"], preferred_username: "alex", name: "Alex" })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setIssuer(ISSUER)
        .setAudience(CLIENT)
        .setSubject("user-1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(signer);
      issued.push(idToken);
      return json({ access_token: ACCESS, refresh_token: REFRESH, id_token: idToken, token_type: "Bearer" });
    }
    if (url === `${ISSUER}/token/revocation`) {
      revoked.push(body.get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    return json({}, 404);
  }) as typeof fetch;

  return {
    fetchImpl,
    revoked,
    issued,
    forge: () => (signer = forged.privateKey),
    authorize(location: string) {
      const q = new URL(location).searchParams;
      const code = `code-${++n}`;
      codes.set(code, { nonce: q.get("nonce")!, challenge: q.get("code_challenge")! });
      return { code, state: q.get("state")! };
    },
  };
}

async function harness(t: { after(fn: () => unknown): void }) {
  const home = mkdtempSync(join(tmpdir(), "apollo-webauth-"));
  const root = join(home, "web");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Apollo</title>");
  writeFileSync(join(root, "assets", "app-abc.js"), "console.log('app')");
  writeFileSync(join(root, "widget-frame.html"), "<!doctype html><title>widget</title>");
  writeFileSync(join(home, "outside.txt"), "OUTSIDE-ROOT");
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: DEV_TOKEN, webAuth: { enabled: true, issuer: ISSUER, redirectUri: `${APP}/auth/callback` } }));
  const config = loadConfig(home);
  const issuer = await fakeIssuer();
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({
    store,
    plugins,
    runnerFor: () => {
      throw new Error("no runner in this test");
    },
  });
  const attachments = new AttachmentStore(home, store.db);
  const auth = webAuthFromConfig(config.webAuth, KEY, issuer.fetchImpl);
  const server = await startServer({ store, plugins, connections, agent, attachments, config, serverVersion: "test", home }, "127.0.0.1", 0, { auth, root });
  const base = `http://127.0.0.1:${server.port}`;
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function http(path: string, init: { method?: string; cookie?: string; origin?: string } = {}) {
    const headers: Record<string, string> = { ...PROXY };
    if (init.cookie) headers.cookie = init.cookie;
    if (init.origin) headers.origin = init.origin;
    const res = await fetch(base + path, { method: init.method ?? "GET", headers, redirect: "manual" });
    const text = await res.text();
    const raw = text + JSON.stringify([...res.headers]);
    for (const s of [...SECRETS, ...issuer.issued]) assert.ok(!raw.includes(s), `response to ${path} leaks a secret`);
    return { res, text, cookies: res.headers.getSetCookie() };
  }

  async function signIn(): Promise<string> {
    const start = await http("/auth/start");
    const { code, state } = issuer.authorize(start.res.headers.get("location")!);
    const cb = await http(`/auth/callback?code=${code}&state=${state}`, { cookie: start.cookies[0]!.split(";")[0]! });
    assert.equal(cb.res.status, 302);
    return cb.cookies.find((c) => c.startsWith("__Host-apollo_session="))!.split(";")[0]!;
  }

  async function ws(opts: { origin?: string; cookie?: string; headers?: Record<string, string> } = {}) {
    const sock = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { origin: opts.origin, headers: { ...opts.headers, ...(opts.cookie ? { cookie: opts.cookie } : {}) } });
    t.after(() => sock.terminate());
    await once(sock, "open");
    let id = 0;
    const pending = new Map<number, (r: JsonRpcResponse) => void>();
    const events: EventEnvelope[] = [];
    sock.on("message", (d) => {
      const m = JSON.parse(String(d)) as JsonRpcResponse | JsonRpcNotification;
      if ("method" in m) events.push(m.params);
      else if (typeof m.id === "number") pending.get(m.id)?.(m);
    });
    const call = (method: string, params?: unknown) =>
      new Promise<JsonRpcResponse>((resolve) => {
        pending.set(++id, resolve);
        sock.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    return Object.assign(call, { sock, events });
  }

  return { base, issuer, store, http, signIn, ws };
}

function code(r: JsonRpcResponse): string | null {
  const data: unknown = "error" in r ? r.error?.data : undefined;
  return data !== null && typeof data === "object" && "code" in data ? String(data.code) : null;
}
/** "delivered" once the event at `seq` reaches `sock`, or the close code when the core closes the socket first. */
function deliveredOrClosed(sock: WebSocket, seq: number): Promise<number | "delivered"> {
  const { promise, resolve } = Promise.withResolvers<number | "delivered">();
  sock.once("close", resolve);
  sock.on("message", (d) => {
    const m = JSON.parse(String(d)) as { method?: string; params?: { seq?: number } };
    if (m.method === "event" && m.params?.seq === seq) resolve("delivered");
  });
  return promise;
}
const hello = (token?: string) => ({ protocolVersion: PROTOCOL_VERSION, ...(token ? { token } : {}) });
const putAttachment = { name: "a.txt", mimeType: "text/plain", dataBase64: Buffer.from("hi").toString("base64") };

test("sign-in: 302 to the issuer with PKCE S256, ES256-verified callback sets a signed session, status has no secrets", async (t) => {
  const h = await harness(t);
  const start = await h.http("/auth/start");
  assert.equal(start.res.status, 302);
  const loc = new URL(start.res.headers.get("location")!);
  assert.equal(loc.origin + loc.pathname, `${ISSUER}/auth`);
  assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
  assert.equal(loc.searchParams.get("client_id"), CLIENT);
  assert.equal(loc.searchParams.get("redirect_uri"), `${APP}/auth/callback`);
  assert.ok(loc.searchParams.get("code_challenge") && loc.searchParams.get("nonce") && loc.searchParams.get("state"));

  const cookie = await h.signIn();
  assert.match(cookie, /^__Host-apollo_session=[\w-]+\.[\w-]+$/);
  const status = await h.http("/auth/status", { cookie });
  assert.deepEqual(JSON.parse(status.text).authenticated, true);
  assert.equal(JSON.parse(status.text).owner.subject, "user-1");

  const tampered = cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  assert.equal(JSON.parse((await h.http("/auth/status", { cookie: tampered })).text).authenticated, false);
});

test("sign-in: an id_token not signed by the issuer's ES256 key is refused", async (t) => {
  const h = await harness(t);
  h.issuer.forge();
  const start = await h.http("/auth/start");
  const { code: c, state } = h.issuer.authorize(start.res.headers.get("location")!);
  const cb = await h.http(`/auth/callback?code=${c}&state=${state}`, { cookie: start.cookies[0]!.split(";")[0]! });
  assert.equal(cb.res.status, 403);
  assert.ok(!cb.cookies.some((x) => x.startsWith("__Host-apollo_session=") && !x.includes("Max-Age=0")));
  assert.deepEqual(h.issuer.revoked, [REFRESH]);
});

test("websocket: signed cookie on the app Origin makes a proxied hello the owner; bad Origin, cookie or proxied dev token are rejected", async (t) => {
  const h = await harness(t);
  const cookie = await h.signIn();

  const owner = await h.ws({ origin: APP, cookie, headers: PROXY });
  assert.equal(code(await owner("hello", hello())), null);
  assert.equal(code(await owner("attachment/put", putAttachment)), null);

  // The dev token never opens an arbitrary Origin.
  await assert.rejects(once(new WebSocket(`ws://127.0.0.1:${new URL(h.base).port}/rpc`, { origin: "https://evil.example", headers: { cookie } }), "open"), /401/);

  const tampered = await h.ws({ origin: APP, cookie: cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A")), headers: PROXY });
  assert.equal(code(await tampered("hello", hello())), "unauthorized");
  assert.equal(code(await tampered("attachment/put", putAttachment)), "unauthorized");

  // A valid cookie from another (dev-allowed) Origin is ignored.
  const wrongOrigin = await h.ws({ origin: "http://localhost:5173", cookie, headers: PROXY });
  assert.equal(code(await wrongOrigin("hello", hello())), "unauthorized");

  const proxiedDev = await h.ws({ origin: APP, headers: PROXY });
  assert.equal(code(await proxiedDev("hello", hello(DEV_TOKEN))), "unauthorized");
  assert.equal(code(await proxiedDev("hello", hello())), "unauthorized");

  // Direct loopback development token still works.
  const local = await h.ws();
  assert.equal(code(await local("hello", hello("wrong"))), "unauthorized");
  assert.equal(code(await local("hello", hello(DEV_TOKEN))), null);
  assert.equal(code(await local("attachment/put", putAttachment)), null);
});

test("logout clears the cookie and ends owner rights, including on open sockets", async (t) => {
  const h = await harness(t);
  const cookie = await h.signIn();
  const sock = await h.ws({ origin: APP, cookie, headers: PROXY });
  assert.equal(code(await sock("hello", hello())), null);

  assert.equal((await h.http("/auth/logout", { method: "POST", cookie, origin: "https://evil.example" })).res.status, 403);
  const out = await h.http("/auth/logout", { method: "POST", cookie, origin: APP });
  assert.equal(out.res.status, 200);
  assert.ok(out.cookies.some((c) => c.startsWith("__Host-apollo_session=;") && c.includes("Max-Age=0")));
  assert.deepEqual(h.issuer.revoked, [REFRESH]);

  assert.equal(code(await sock("attachment/put", putAttachment)), "unauthorized");
  assert.equal(code(await sock("hello", hello())), "unauthorized");
  assert.equal(JSON.parse((await h.http("/auth/status", { cookie })).text).authenticated, false);
});

test("websocket: logout ends a passive subscriber stream at its next event; a fresh sign-in replays what it missed exactly once", async (t) => {
  const h = await harness(t);
  const append = () => h.store.appendEvent({ type: "connections/changed" });
  const cookie = await h.signIn();
  const old = await h.ws({ origin: APP, cookie, headers: PROXY });
  assert.equal(code(await old("hello", hello())), null);
  assert.equal(code(await old("subscribe", { after: h.store.seq() })), null);
  const seen = append();
  assert.equal(await deliveredOrClosed(old.sock, seen.seq), "delivered");

  // Signed out elsewhere; this socket never calls again.
  assert.equal((await h.http("/auth/logout", { method: "POST", cookie, origin: APP })).res.status, 200);
  const missed = append();
  assert.equal(await deliveredOrClosed(old.sock, missed.seq), 1008, "the revoked session's socket is closed, not served");

  const back = await h.ws({ origin: APP, cookie: await h.signIn(), headers: PROXY });
  assert.equal(code(await back("hello", hello())), null);
  assert.equal(code(await back("subscribe", { after: seen.seq })), null);
  const next = append();
  assert.equal(await deliveredOrClosed(back.sock, next.seq), "delivered");
  assert.deepEqual([...old.events, ...back.events].map((e) => e.seq), [seen.seq, missed.seq, next.seq], "every event reaches the owner exactly once");
});

test("websocket: session expiry ends a passive subscriber stream at its next event", async (t) => {
  const h = await harness(t);
  const cookie = await h.signIn();
  const sock = await h.ws({ origin: APP, cookie, headers: PROXY });
  assert.equal(code(await sock("hello", hello())), null);
  assert.equal(code(await sock("subscribe", { after: h.store.seq() })), null);
  const { expiresAt } = JSON.parse((await h.http("/auth/status", { cookie })).text).owner as { expiresAt: number };
  // The clock passes the session's end while the client stays silent.
  const clock = t.mock.method(Date, "now", () => expiresAt);
  const late = h.store.appendEvent({ type: "connections/changed" });
  clock.mock.restore();
  assert.equal(await deliveredOrClosed(sock.sock, late.seq), 1008, "the expired session's socket is closed, not served");
  assert.deepEqual(sock.events, []);
});

test("websocket: a refused re-hello keeps neither owner rights nor the event stream", async (t) => {
  const h = await harness(t);
  const sock = await h.ws({ origin: APP, cookie: await h.signIn(), headers: PROXY });
  assert.equal(code(await sock("hello", hello())), null);
  assert.equal(code(await sock("subscribe", { after: h.store.seq() })), null);
  assert.equal(code(await sock("hello", hello("forged-jwt"))), "unauthorized");
  assert.equal(code(await sock("attachment/put", putAttachment)), "unauthorized");
  assert.equal(code(await sock("events/replay", { after: 0 })), "unauthorized");
  assert.equal(await deliveredOrClosed(sock.sock, h.store.appendEvent({ type: "connections/changed" }).seq), 1008);
  assert.deepEqual(sock.events, []);
});

test("static web app: assets, SPA route, CSP and traversal; /health and /rpc unchanged", async (t) => {
  const h = await harness(t);
  const index = await h.http("/");
  assert.equal(index.res.status, 200);
  assert.equal(index.res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(index.text, /<title>Apollo<\/title>/);
  const csp = index.res.headers.get("content-security-policy")!;
  // media-src admits blob: so linked local videos (read over the owner RPC) can play; nothing else is widened.
  for (const d of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "media-src 'self' blob:"]) assert.ok(csp.includes(d), d);
  assert.equal(index.res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(index.res.headers.get("cache-control"), "no-cache");
  // The page may frame only its own widget host; that page runs the widget's inline code with no network at all.
  assert.ok(csp.includes("frame-src 'self'"));
  const frame = (await h.http("/widget-frame.html")).res.headers.get("content-security-policy")!;
  for (const d of ["default-src 'none'", "script-src 'unsafe-inline'", "form-action 'none'", "frame-ancestors 'self'"]) assert.ok(frame.includes(d), d);
  assert.ok(!/connect-src|'self' data|https?:/.test(frame.replace("frame-ancestors 'self'", "")), "nothing reachable from the widget");

  const asset = await h.http("/assets/app-abc.js");
  assert.equal(asset.res.status, 200);
  assert.equal(asset.res.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(asset.res.headers.get("cache-control")!, /immutable/);
  assert.ok(asset.res.headers.get("content-security-policy"));

  assert.match((await h.http("/threads/abc")).text, /<title>Apollo<\/title>/);
  assert.equal((await h.http("/assets/missing.js")).res.status, 404);
  for (const p of ["/../outside.txt", "/%2e%2e/outside.txt", "/..%2foutside.txt", "/..%5coutside.txt", "/assets/%2e%2e/%2e%2e/outside.txt", "/%00"]) {
    const r = await h.http(p);
    assert.ok(!r.text.includes("OUTSIDE-ROOT"), p);
    assert.ok(r.res.status === 404 || r.text.includes("<title>Apollo</title>"), p);
  }

  const health = await h.http("/health");
  assert.equal(health.res.status, 200);
  assert.equal(JSON.parse(health.text).ok, true);
  assert.equal((await h.http("/rpc")).res.status, 404);
  assert.equal((await h.http("/auth/nope")).res.status, 404);
  // The core runs the browser sign-in itself, so clients learn it before signing in.
  const provider = await h.http("/auth/provider");
  assert.equal(provider.res.status, 200);
  assert.deepEqual(JSON.parse(provider.text), { name: new URL(ISSUER).hostname, issuer: ISSUER, scope: "openid email profile offline_access", clients: { web: CLIENT }, web: true });
  assert.equal((await h.http("/", { method: "POST" })).res.status, 404);
});

test("webAuthFromConfig is off by default and fails closed on a missing or short session key", () => {
  const c = { enabled: true, issuer: ISSUER, scope: null, clientId: CLIENT, redirectUri: `${APP}/auth/callback` };
  assert.equal(webAuthFromConfig({ ...c, enabled: false }, undefined), null);
  assert.throws(() => webAuthFromConfig(c, undefined), /APOLLO_WEB_SESSION_KEY/);
  assert.throws(() => webAuthFromConfig(c, "short"), /APOLLO_WEB_SESSION_KEY/);
  assert.throws(() => webAuthFromConfig({ ...c, redirectUri: null }, KEY), /redirectUri/);
  const home = mkdtempSync(join(tmpdir(), "apollo-webauth-default-"));
  try {
    assert.deepEqual(loadConfig(home).webAuth, { enabled: false, issuer: null, scope: null, clientId: CLIENT, redirectUri: null });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
