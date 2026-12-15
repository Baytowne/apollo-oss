// Bay ID sign-in against a local fake issuer and a fake core that refuses token-less hellos.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { BayIdSignIn, DEFAULT_SCOPE, fetchSignInProvider, memoryStore, serializeSession, type AuthSession } from "../src/auth.ts";
import { resolveRemote } from "../src/cli.ts";
import { Session } from "../src/session.ts";
import { FakeCore, until } from "./fake-core.ts";
import { browser, FakeIssuer } from "./fake-issuer.ts";

logger.setTransports({ file: false });

let issuer: FakeIssuer;
let core: FakeCore;
let store: ReturnType<typeof memoryStore>;
let said: string[];
const sessions: Session[] = [];

beforeEach(async () => {
  issuer = await new FakeIssuer().start();
  core = new FakeCore().start();
  core.signIn = {
    provider: { name: "Bay ID", issuer: issuer.issuer, scope: "openid profile offline_access", clients: { desktop: "apollo-desktop", cli: "apollo-cli" }, web: false },
    verify: (token) => issuer.verify(token, ["apollo-desktop", "apollo-cli"]),
  };
  store = memoryStore();
  said = [];
});

afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
  core.stop();
  issuer.stop();
});

const signIn = (opts: Partial<ConstructorParameters<typeof BayIdSignIn>[0]> = {}) =>
  fetchSignInProvider(core.url, fetch, { allowHttp: true }).then((config) => new BayIdSignIn({ config: config!, store, open: browser, log: (m) => said.push(m), ...opts }));

const noTokens = { get: async () => null, set: async () => { throw new Error("no core token should be saved"); }, delete: async () => {} };

const remote = (auth: Promise<BayIdSignIn>, interactive = true) =>
  resolveRemote(core.url, {
    say: (l) => said.push(l),
    askToken: async () => { throw new Error("a core with a sign-in must not ask for a token"); },
    interactive,
    showUrl: (u) => said.push(u),
    findSignIn: () => auth,
    tokens: noTokens,
  });

test("a refused token-less hello opens the browser sign-in: PKCE S256, loopback redirect, nonce, then hello with the id_token", async () => {
  const target = await remote(signIn());
  expect(target.auth).not.toBeNull();
  const q = issuer.authorizeRequests[0]!;
  expect(q.get("client_id")).toBe("apollo-cli");
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const exchange = issuer.tokenRequests[0]!;
  expect(exchange.get("redirect_uri")).toBe(q.get("redirect_uri"));
  expect(exchange.get("code_verifier")).toBeTruthy();
  expect(core.hellos[0]).toMatchObject({ token: undefined, ok: false });
  const stored = store.data.get(issuer.issuer)!;
  expect(stored).toMatchObject({ clientId: "apollo-cli", subject: "owner", name: "Alex" });

  const s = new Session({ url: target.url, token: null, coreLabel: target.label, remote: true, cwd: "C:/work", stateDir: null, maxAttempts: 0, auth: target.auth });
  sessions.push(s);
  await s.start();
  const last = core.hellos.at(-1)!;
  expect(last).toMatchObject({ token: stored.idToken, ok: true });
  expect(last.client).toMatchObject({ app: "cli", hostname: expect.any(String), version: expect.any(String), timeZone: expect.any(String) });
  expect(s.account()).toBe("Alex");
  // Only the authorization URL is shown; no code or token reaches the screen or logs.
  for (const secret of [...issuer.issuedSecrets, ...issuer.issuedIdTokens]) for (const line of said) expect(line.includes(secret)).toBe(false);
});

test("a callback whose state does not match is refused and nothing is stored", async () => {
  issuer.tamperState = true;
  const auth = await signIn();
  await expect(auth.signIn()).rejects.toThrow("state does not match");
  expect(issuer.tokenRequests).toHaveLength(0);
  expect(store.data.size).toBe(0);
});

test("an id_token issued for another client is refused", async () => {
  issuer.audience = "apollo-desktop";
  const auth = await signIn();
  await expect(auth.signIn()).rejects.toThrow("id_token rejected");
  expect(store.data.size).toBe(0);
});

test("without a terminal, a core that needs a sign-in says how to sign in instead of opening a browser", async () => {
  await expect(remote(signIn(), false)).rejects.toThrow("run apollo login --core");
  expect(issuer.authorizeRequests).toHaveLength(0);
});

test("the sign-in is refreshed before it expires and said again in hello on the same socket", async () => {
  issuer.ttl = 4;
  const auth = await signIn({ refreshSkewMs: 3_000 });
  const first = await auth.signIn();
  const s = new Session({ url: core.url, token: null, coreLabel: "remote", remote: true, cwd: "C:/work", stateDir: null, maxAttempts: 0, auth });
  sessions.push(s);
  await s.start();
  await until(() => core.hellos.filter((h) => h.ok).length >= 2, 5_000, "a second hello");
  const [a, b] = core.hellos.filter((h) => h.ok);
  expect(a!.token).toBe(first.idToken!);
  expect(b!.socket).toBe(a!.socket);
  expect(b!.token).not.toBe(a!.token);
  expect(b!.token).toBe(store.data.get(issuer.issuer)!.idToken!);
  const refresh = issuer.tokenRequests.find((r) => r.get("grant_type") === "refresh_token")!;
  expect(refresh.get("refresh_token")).toBe(first.refreshToken!);
  expect(store.data.get(issuer.issuer)!.refreshToken).not.toBe(first.refreshToken);
});

test("logout revokes both tokens, forgets the sign-in, and the core refuses the next hello", async () => {
  const auth = await signIn();
  const session = await auth.signIn();
  const s = new Session({ url: core.url, token: null, coreLabel: "remote", remote: true, cwd: "C:/work", stateDir: null, maxAttempts: 0, auth });
  sessions.push(s);
  await s.start();
  await s.logout();
  expect(issuer.revoked).toEqual([
    { token: session.refreshToken!, hint: "refresh_token" },
    { token: session.accessToken, hint: "access_token" },
  ]);
  expect(store.data.size).toBe(0);
  expect(s.account()).toBeNull();
  await until(() => s.conn() === "unauthorized", 3_000, "the core to refuse the token-less hello");
});

test("a session too large for the credential store is kept without its id_token", () => {
  const session: AuthSession = { idToken: "x".repeat(3000), accessToken: "a", refreshToken: "r", expiresAt: 1, issuer: "https://id.example", clientId: "apollo-cli", subject: "s", name: null };
  const stored = serializeSession(session);
  expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(2560);
  expect(JSON.parse(stored).idToken).toBeUndefined();
  expect(JSON.parse(serializeSession({ ...session, idToken: "short" })).idToken).toBe("short");
});

// An install's own sign-in and a core's share one saved entry. A core's can ask for more (the owner's role comes with
// a scope): the narrower saved one was sent anyway and the owner's own core refused its owner (2026-12-02).
test("a saved sign-in without the scopes a core asks for is not sent; signing in again keeps both sets", async () => {
  core.signIn!.provider.scope = "openid profile offline_access owner";
  const account = new BayIdSignIn({ config: { name: "Bay ID", issuer: issuer.issuer, clientId: "apollo-cli", scope: DEFAULT_SCOPE }, store, open: browser });
  await account.signIn();
  const narrow = store.data.get(issuer.issuer)!;
  expect(narrow.scope).toBe(DEFAULT_SCOPE);

  const auth = await signIn();
  expect(await auth.helloToken()).toBeNull();
  const target = await remote(Promise.resolve(auth));
  expect(core.hellos.some((h) => h.token === narrow.idToken)).toBe(false);
  expect(issuer.authorizeRequests.at(-1)!.get("scope")!.split(" ").sort()).toEqual(["email", "offline_access", "openid", "owner", "profile"]);
  expect(await target.auth!.helloToken()).toBeTruthy();
  // The install's own sign-in still finds its entry: the wider one covers it.
  const again = new BayIdSignIn({ config: account.config, store, open: browser });
  expect(await again.status()).toMatchObject({ name: "Alex" });
});
