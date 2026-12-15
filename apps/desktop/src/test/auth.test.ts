import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT, type GenerateKeyPairResult, type JWK } from "jose";
import { AUTH_CALLBACK, DEFAULT_SCOPE, fetchSignInProvider, isAuthCallback, OwnerSignIn, type AuthStatus, type SignInConfig } from "../auth.js";
import { SettingsStore, type SecretCodec } from "../settings.js";

const ISSUER = "https://id.test/oidc";
const CLIENT = "apollo-desktop";
const T0 = Date.UTC(2026, 9, 10, 12);
const HOUR = 3_600_000;
const SECRET_SHAPES = /code-\d|rt-\d|at-\d|eyJ/;

const root = mkdtempSync(join(tmpdir(), "apollo-auth-"));
after(() => rmSync(root, { recursive: true, force: true }));

let keys: GenerateKeyPairResult;
let jwk: JWK;
before(async () => {
  keys = await generateKeyPair("ES256");
  jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
});

type CodecMode = "ok" | "unavailable" | "throws";

function codec(mode: CodecMode): SecretCodec {
  return {
    isEncryptionAvailable: () => mode !== "unavailable",
    encryptString(plain) {
      if (mode === "throws") throw new Error("keychain locked");
      return Buffer.from(plain, "utf8").reverse();
    },
    decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString("utf8"),
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const callbackUrl = (params: Record<string, string>) => `${AUTH_CALLBACK}?${new URLSearchParams(params)}`;

let cases = 0;

/** A deterministic in-memory issuer: discovery, JWKS, token (code + refresh with rotation) and revocation. */
function harness(options: { codec?: CodecMode; loginTimeoutMs?: number } = {}) {
  const file = join(root, `case-${cases++}`, "settings.json");
  const store = new SettingsStore(file, codec(options.codec ?? "ok"));
  const clock = { now: T0 };
  const issuer = {
    requests: [] as { url: string; form: URLSearchParams | null }[],
    grants: new Map<string, { challenge: string; nonce: string; ownerScope: boolean }>(),
    refreshTokens: new Map<string, boolean>(),
    /** Merged last into every id_token, to forge bad claims. */
    claims: {} as Record<string, unknown>,
    refreshStatus: 200,
    revokeStatus: 200,
    issued: 0,
  };
  const logs: string[] = [];
  const opened: string[] = [];
  let codes = 0;

  async function issue(nonce: string | undefined, ownerScope: boolean): Promise<Response> {
    const k = ++issuer.issued;
    const iat = Math.floor(clock.now / 1000);
    const idToken = await new SignJWT({
      iss: ISSUER,
      aud: CLIENT,
      sub: "user-1",
      iat,
      exp: iat + 3600,
      name: "Alex",
      ...(ownerScope ? { role: "owner", permissions: ["apollo:use", "apollo:admin"] } : {}),
      ...(nonce === undefined ? {} : { nonce }),
      ...issuer.claims,
    })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .sign(keys.privateKey);
    issuer.refreshTokens.set(`rt-${k}`, ownerScope);
    return json(200, { token_type: "Bearer", id_token: idToken, access_token: `at-${k}`, refresh_token: `rt-${k}`, expires_in: 3600 });
  }

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const form = init?.body instanceof URLSearchParams ? init.body : null;
    issuer.requests.push({ url, form });
    switch (url) {
      case `${ISSUER}/.well-known/openid-configuration`:
        return json(200, {
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/auth`,
          token_endpoint: `${ISSUER}/token`,
          revocation_endpoint: `${ISSUER}/token/revocation`,
          jwks_uri: `${ISSUER}/jwks`,
          code_challenge_methods_supported: ["S256"],
        });
      case `${ISSUER}/jwks`:
        return json(200, { keys: [jwk] });
      case `${ISSUER}/token/revocation`:
        return new Response(null, { status: issuer.revokeStatus });
      case `${ISSUER}/token`: {
        if (form?.get("client_id") !== CLIENT) return json(401, { error: "invalid_client" });
        if (form.get("grant_type") === "authorization_code") {
          const code = form.get("code") ?? "";
          const grant = issuer.grants.get(code);
          issuer.grants.delete(code);
          if (!grant || form.get("redirect_uri") !== AUTH_CALLBACK || sha256(form.get("code_verifier") ?? "") !== grant.challenge) {
            return json(400, { error: "invalid_grant" });
          }
          return issue(grant.nonce, grant.ownerScope);
        }
        if (form.get("grant_type") === "refresh_token") {
          if (issuer.refreshStatus !== 200) return json(issuer.refreshStatus, { error: issuer.refreshStatus === 400 ? "invalid_grant" : "temporarily_unavailable" });
          const grant = issuer.refreshTokens.get(form.get("refresh_token") ?? "");
          if (grant === undefined) return json(400, { error: "invalid_grant" });
          issuer.refreshTokens.delete(form.get("refresh_token") ?? "");
          return issue(undefined, grant);
        }
        return json(400, { error: "unsupported_grant_type" });
      }
    }
    return new Response(null, { status: 404 });
  };

  const auth = new OwnerSignIn({
    store,
    issuer: ISSUER,
    clientId: CLIENT,
    // The issuer grants the owner role only for this scope, like a real account service would.
    scope: `${DEFAULT_SCOPE} example-owner`,
    fetch: fakeFetch,
    now: () => clock.now,
    loginTimeoutMs: options.loginTimeoutMs ?? 5_000,
    log: (message) => logs.push(message),
    openExternal: async (url) => void opened.push(url),
  });

  /** Plays the browser: waits for the authorize URL, then the issuer mints a code bound to its challenge and nonce. */
  async function authorize(): Promise<{ url: URL; code: string; state: string }> {
    while (opened.length === 0) await tick();
    const url = new URL(opened.shift()!);
    const code = `code-${++codes}`;
    issuer.grants.set(code, { challenge: url.searchParams.get("code_challenge")!, nonce: url.searchParams.get("nonce")!,
      ownerScope: url.searchParams.get("scope")?.split(" ").includes("example-owner") ?? false });
    return { url, code, state: url.searchParams.get("state")! };
  }

  async function signIn(): Promise<{ status: AuthStatus; authorizeUrl: URL; callback: string }> {
    const pending = auth.signIn();
    const { url, code, state } = await authorize();
    const callback = callbackUrl({ code, state, iss: ISSUER });
    auth.handleCallback(callback);
    return { status: await pending, authorizeUrl: url, callback };
  }

  const requestsTo = (path: string) => issuer.requests.filter((r) => r.url === `${ISSUER}${path}`);
  const assertNoSecretsLogged = () => assert.ok(!logs.some((m) => SECRET_SHAPES.test(m)), `logs leaked a secret: ${logs.join(" | ")}`);
  return { auth, store, file, clock, issuer, logs, authorize, signIn, requestsTo, assertNoSecretsLogged };
}

test("isAuthCallback matches only the exact registered redirect URI", () => {
  assert.equal(isAuthCallback("apollo://auth/callback?code=a&state=b"), true);
  assert.equal(isAuthCallback("apollo://auth/callback"), true);
  for (const raw of ["apollo://auth/callback/x", "apollo://auth/callbackx?code=1", "apollo://thread/abc", "https://id.test/auth/callback", `apollo://auth/callback?${"a".repeat(5000)}`, undefined, 42]) {
    assert.equal(isAuthCallback(raw), false, String(raw).slice(0, 40));
  }
});

test("sign-in uses PKCE S256, state and nonce, and stores tokens only encrypted", async () => {
  const h = harness();
  const { status, authorizeUrl } = await h.signIn();
  const q = authorizeUrl.searchParams;
  assert.equal(authorizeUrl.origin + authorizeUrl.pathname, `${ISSUER}/auth`);
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("client_id"), CLIENT);
  assert.equal(q.get("redirect_uri"), AUTH_CALLBACK);
  assert.equal(q.get("code_challenge_method"), "S256");

  for (const name of ["state", "nonce", "code_challenge"]) assert.match(q.get(name) ?? "", /^[\w-]{43}$/, name);
  assert.notEqual(q.get("state"), q.get("nonce"));

  const [exchange] = h.requestsTo("/token");
  assert.equal(exchange?.form?.get("grant_type"), "authorization_code");
  assert.equal(sha256(exchange?.form?.get("code_verifier") ?? ""), q.get("code_challenge"));
  assert.equal(exchange?.form?.has("client_secret"), false);

  assert.deepEqual(status, {
    signedIn: true,
    pending: false,
    subject: "user-1",
    name: "Alex",
    roles: ["owner"],
    permissions: ["apollo:use", "apollo:admin"],
    expiresAt: T0 + HOUR,
  });
  const idToken = await h.auth.idToken();
  assert.match(idToken ?? "", /^eyJ/);
  const raw = readFileSync(h.file, "utf8");
  for (const secret of [idToken!, "at-1", "rt-1"]) assert.ok(!raw.includes(secret), "tokens must not be written in plaintext");
  assert.deepEqual(new SettingsStore(h.file, codec("ok")).getAuth(), { idToken, accessToken: "at-1", refreshToken: "rt-1", expiresAt: T0 + HOUR, issuer: ISSUER });
  h.assertNoSecretsLogged();
});

test("a callback with the wrong state fails the sign-in without redeeming the code", async () => {
  const h = harness();
  const pending = h.auth.signIn();
  const { code } = await h.authorize();
  h.auth.handleCallback(callbackUrl({ code, state: "forged", iss: ISSUER }));
  await assert.rejects(pending, /state does not match/);
  assert.equal(h.requestsTo("/token").length, 0);
  assert.equal(h.store.getAuth(), null);
  assert.deepEqual(await h.auth.status(), { signedIn: false, pending: false });
});

test("an id_token with the wrong nonce, audience or issuer is never stored", async () => {
  for (const [claims, reason] of [
    [{ nonce: "replayed-nonce" }, /nonce/],
    [{ aud: "someone-else" }, /aud/],
    [{ iss: "https://evil.test/oidc" }, /iss/],
  ] as const) {
    const h = harness();
    h.issuer.claims = claims;
    await assert.rejects(h.signIn(), reason);
    assert.equal(h.store.getAuth(), null);
    assert.equal(existsSync(h.file), false);
    h.assertNoSecretsLogged();
  }
});

test("an issuer error or a foreign iss in the callback fails closed", async () => {
  for (const [extra, reason] of [
    [{ error: "access_denied" }, /access_denied/],
    [{ iss: "https://evil.test/oidc" }, /unexpected issuer/],
  ] as const) {
    const h = harness();
    const pending = h.auth.signIn();
    const { code, state } = await h.authorize();
    h.auth.handleCallback(callbackUrl({ code, state, iss: ISSUER, ...extra }));
    await assert.rejects(pending, reason);
    assert.equal(h.requestsTo("/token").length, 0);
    assert.equal(h.store.getAuth(), null);
  }
});

test("a replayed or stray callback is ignored and never redeems a code", async () => {
  const h = harness();
  const { callback } = await h.signIn();
  const before = await h.auth.idToken();

  h.auth.handleCallback(callback);
  await tick();
  assert.equal(h.requestsTo("/token").length, 1);
  assert.ok(h.logs.some((m) => m.includes("no sign-in is waiting")));

  // During a fresh sign-in the old callback carries the old state: rejected before any exchange.
  const pending = h.auth.signIn();
  await h.authorize();
  h.auth.handleCallback(callback);
  await assert.rejects(pending, /state does not match/);
  assert.equal(h.requestsTo("/token").length, 1);
  assert.equal(await h.auth.idToken(), before);
  h.assertNoSecretsLogged();
});

test("only one sign-in may be pending, and a pending sign-in times out", async () => {
  const h = harness({ loginTimeoutMs: 50 });
  const first = assert.rejects(h.auth.signIn(), /timed out/);
  await assert.rejects(h.auth.signIn(), /already in progress/);
  const { code, state } = await h.authorize();
  await first;

  h.auth.handleCallback(callbackUrl({ code, state, iss: ISSUER }));
  await tick();
  assert.equal(h.requestsTo("/token").length, 0);

  const second = assert.rejects(h.auth.signIn(), /cancelled/);
  assert.deepEqual(await h.auth.status(), { signedIn: false, pending: true });
  await h.auth.signOut();
  await second;
});

test("tokens refresh once before expiry and the rotated refresh token is saved", async () => {
  const h = harness();
  await h.signIn();
  const original = await h.auth.idToken();
  assert.equal(h.requestsTo("/token").length, 1, "no refresh while comfortably valid");

  h.clock.now = T0 + HOUR - 30_000;
  const [a, b, status] = await Promise.all([h.auth.idToken(), h.auth.idToken(), h.auth.status()]);
  const refreshes = h.requestsTo("/token").filter((r) => r.form?.get("grant_type") === "refresh_token");
  assert.equal(refreshes.length, 1, "concurrent callers share one refresh");
  assert.equal(refreshes[0]?.form?.get("refresh_token"), "rt-1");
  assert.equal(refreshes[0]?.form?.get("client_id"), CLIENT);
  assert.equal(a, b);
  assert.notEqual(a, original);
  assert.equal(status.signedIn && status.expiresAt, h.clock.now + HOUR);
  assert.equal(h.store.getAuth()?.refreshToken, "rt-2");

  await h.auth.status();
  assert.equal(h.requestsTo("/token").length, 2, "fresh tokens are not refreshed again");
  h.assertNoSecretsLogged();
});

test("a rejected refresh ends the session; an outage keeps it only while still valid", async () => {
  const h = harness();
  await h.signIn();
  h.issuer.refreshStatus = 503;

  h.clock.now = T0 + HOUR - 30_000;
  assert.equal((await h.auth.status()).signedIn, true);
  assert.ok(h.logs.some((m) => m.includes("refresh failed")));

  h.clock.now = T0 + HOUR + 1_000;
  assert.deepEqual(await h.auth.status(), { signedIn: false, pending: false });
  assert.notEqual(h.store.getAuth(), null, "an outage keeps the refresh token for a later retry");

  h.issuer.refreshStatus = 400;
  assert.equal(await h.auth.idToken(), null);
  assert.equal(h.store.getAuth(), null);
  h.assertNoSecretsLogged();
});

test("sign-out revokes the refresh and access tokens and clears storage, even if revocation fails", async () => {
  for (const revokeStatus of [200, 503]) {
    const h = harness();
    await h.signIn();
    h.issuer.revokeStatus = revokeStatus;
    assert.deepEqual(await h.auth.signOut(), { signedIn: false, pending: false });
    const revoked = h.requestsTo("/token/revocation").map((r) => [r.form?.get("token"), r.form?.get("token_type_hint"), r.form?.get("client_id")]);
    assert.deepEqual(revoked, [
      ["rt-1", "refresh_token", CLIENT],
      ["at-1", "access_token", CLIENT],
    ]);
    assert.equal(h.store.getAuth(), null);
    assert.equal(await h.auth.idToken(), null);
    assert.ok(!readFileSync(h.file, "utf8").includes("authEncrypted"));
    h.assertNoSecretsLogged();
  }
});

test("tokens are never stored when OS encryption is unavailable or fails", async () => {
  for (const [mode, reason] of [
    ["unavailable", /secure storage is unavailable/],
    ["throws", /keychain locked/],
  ] as const) {
    const h = harness({ codec: mode });
    await assert.rejects(h.signIn(), reason);
    assert.equal(existsSync(h.file), false, "nothing is written, not even plaintext");
    assert.deepEqual(await h.auth.status(), { signedIn: false, pending: false });
    h.assertNoSecretsLogged();
  }
});

test("the desktop learns its sign-in from the core's /auth/provider, and refuses to sign in when none is offered", async () => {
  const calls: string[] = [];
  const core = (status: number, body?: unknown): typeof fetch => async (url) => {
    calls.push(String(url));
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const provider = { name: "Example ID", issuer: "https://id.example.com/oidc", scope: "openid example", clients: { desktop: "apollo-desktop", web: "apollo-web" }, web: true };
  assert.deepEqual(await fetchSignInProvider("wss://apollo.example.com:8443/rpc", core(200, provider)), { name: "Example ID", issuer: "https://id.example.com/oidc", clientId: "apollo-desktop", scope: "openid example" });
  assert.equal(calls.at(-1), "https://apollo.example.com:8443/auth/provider");
  assert.equal(await fetchSignInProvider("ws://studio.local:7345/rpc", core(404)), null, "the core offers no sign-in");
  assert.equal(calls.at(-1), "http://studio.local:7345/auth/provider");
  assert.equal(await fetchSignInProvider("wss://apollo.example.com/rpc", core(200, { ...provider, clients: { web: "apollo-web" } })), null, "no desktop client registered");
  assert.equal(await fetchSignInProvider("wss://apollo.example.com/rpc", core(200, { ...provider, issuer: "http://id.example.com" })), null, "never a plain-http issuer");
  await assert.rejects(fetchSignInProvider("wss://apollo.example.com/rpc", core(502)), /HTTP 502/, "an outage is retried, not taken as no sign-in");

  const store = new SettingsStore(join(root, `provider-${++cases}.json`), codec("ok"));
  const offered: SignInConfig | null = null;
  const auth = new OwnerSignIn({ store, openExternal: async () => {}, provider: async () => offered, fetch: core(404) });
  await assert.rejects(auth.signIn(), /offers no sign-in/, "nothing offered: sign-in refuses instead of guessing an issuer");
  assert.deepEqual(await auth.status(), { signedIn: false, pending: false });
});
