import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpBridge, mcpCall, mcpList, rpcList } from "../mcp.js";
import { ANTHROPIC_CODE_REDIRECT, CLAUDE_AUTHORIZE_URL, parseOAuthConfig, parsePastedCode } from "../oauth.js";
import { oauthStub, STUB_SCOPE } from "./stub.js";

const ENV_TOKEN = "env-bearer-must-not-be-sent";
/** The imported OMP entry, pointed at a local stub. */
const remote = (stub: Awaited<ReturnType<typeof oauthStub>>, extra: Record<string, unknown> = {}) => ({
  type: "http",
  url: stub.mcpUrl,
  auth: { type: "oauth", credentialId: "mcp_oauth:profile:default:x", tokenUrl: stub.tokenUrl, clientId: stub.clientId, resource: stub.mcpUrl, authorizationUrl: stub.authorizeUrl, redirectUri: stub.redirectUri },
  oauth: { clientId: stub.clientId },
  headers: { Authorization: "Bearer ${APOLLO_MCP_REMOTE_TOKEN}" },
  enabled: true,
  needsSecret: ["APOLLO_MCP_REMOTE_TOKEN"],
  ...extra,
});

async function setup(opts: { ttlSeconds?: number; extra?: Record<string, unknown>; env?: Record<string, string> } = {}) {
  const stub = await oauthStub({ ttlSeconds: opts.ttlSeconds });
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
  const logs: string[] = [];
  const clock = { now: 1_000_000 };
  const make = () =>
    new McpBridge({ remote: remote(stub, opts.extra), plain: { type: "http", url: stub.mcpUrl } }, opts.env ?? { APOLLO_MCP_REMOTE_TOKEN: ENV_TOKEN }, {
      secretsDir: dir,
      now: () => clock.now,
      log: (level, message) => logs.push(`${level} ${message}`),
    });
  const bridge = make();
  const file = join(dir, "remote.oauth.json");
  const signIn = async (b = bridge) => {
    const started = await b.oauth("start", { server: "remote" });
    assert.equal(started.phase, "pending");
    return b.oauth("code", { server: "remote", id: started.flow!.id, code: stub.approve(started.flow!.url) });
  };
  const cleanup = async (...more: McpBridge[]) => {
    for (const b of [bridge, ...more]) await b.close();
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { stub, dir, logs, clock, bridge, make, file, signIn, cleanup };
}

const leaks = (s: string) => /at-\d|rt-\d|code-\d|env-bearer/.test(s);

test("parseOAuthConfig: a token endpoint on api.anthropic.com defaults to Claude sign-in with Anthropic's code page", () => {
  const imported = {
    type: "http",
    url: "https://api.anthropic.com/v1/example/mcp",
    auth: { type: "oauth", credentialId: "mcp_oauth:profile:default:https://api.anthropic.com/v1/example/mcp", tokenUrl: "https://api.anthropic.com/v1/example/mcp/oauth/token", clientId: "00000000-0000-4000-8000-0000000000a1", resource: "https://api.anthropic.com/v1/example/mcp" },
    oauth: { clientId: "00000000-0000-4000-8000-0000000000a1" },
  };
  assert.deepEqual(parseOAuthConfig(imported), {
    authorizationUrl: CLAUDE_AUTHORIZE_URL,
    tokenUrl: "https://api.anthropic.com/v1/example/mcp/oauth/token",
    clientId: "00000000-0000-4000-8000-0000000000a1",
    resource: "https://api.anthropic.com/v1/example/mcp",
    scope: null,
    redirectUri: ANTHROPIC_CODE_REDIRECT,
  });
  assert.throws(() => parseOAuthConfig({ url: "https://mcp.example/mcp", auth: { type: "oauth", tokenUrl: "http://evil.example/token", clientId: "c" } }), /tokenUrl must use https/);
  assert.throws(() => parseOAuthConfig({ ...imported, url: "http://api.anthropic.com/v1/example/mcp" }), /server url must use https/);
  assert.throws(() => parseOAuthConfig({ url: "https://mcp.example/mcp", auth: { type: "oauth", tokenUrl: "https://idp.example/token", clientId: "c" } }), /authorizationUrl/);
  assert.throws(() => parseOAuthConfig({ url: "https://mcp.example/mcp", auth: { type: "oauth", tokenUrl: "https://idp.example/token", clientId: "c", clientSecret: "s" } }), /client secrets/);
  assert.deepEqual(parsePastedCode(" abc#def "), { code: "abc", state: "def" });
  assert.deepEqual(parsePastedCode("http://localhost:3000/callback?code=abc&state=def"), { code: "abc", state: "def" });
  assert.equal(parsePastedCode("abc"), null);
  assert.equal(parsePastedCode("a b#c"), null);
});

test("anthropic: the authorize link copies OMP's shape plus code=true, with the scope from the 401 challenge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
  const seen: { url: string; auth: string | null }[] = [];
  const fake: FetchLike = async (url, init) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="https://api.anthropic.com/v1/example/.well-known/oauth-protected-resource", scope="${STUB_SCOPE}"` } });
  };
  const bridge = new McpBridge(
    {
      anthropic_hosted: {
        type: "http",
        url: "https://api.anthropic.com/v1/example/mcp",
        auth: { type: "oauth", tokenUrl: "https://api.anthropic.com/v1/example/mcp/oauth/token", clientId: "00000000-0000-4000-8000-0000000000a1", resource: "https://api.anthropic.com/v1/example/mcp" },
        headers: { Authorization: "Bearer ${APOLLO_MCP_REMOTE_TOKEN}" },
        enabled: false,
        needsSecret: ["APOLLO_MCP_REMOTE_TOKEN"],
      },
    },
    {},
    { secretsDir: dir, fetch: fake },
  );
  try {
    assert.deepEqual(bridge.servers(), [{ name: "anthropic_hosted", transport: "http", state: "disabled", error: "disabled in MCP config; not signed in", auth: { type: "oauth", phase: "signed_out", message: null } }]);
    const s = await bridge.oauth("start", { server: "anthropic_hosted" });
    assert.equal(s.phase, "pending");
    assert.equal(s.flow?.mode, "code");
    assert.equal(s.flow?.userCode, null);
    const u = new URL(s.flow!.url);
    assert.equal(`${u.origin}${u.pathname}`, CLAUDE_AUTHORIZE_URL);
    assert.deepEqual([...u.searchParams.keys()], ["code", "client_id", "response_type", "redirect_uri", "scope", "resource", "code_challenge", "code_challenge_method", "state"]);
    const p = u.searchParams;
    assert.equal(p.get("code"), "true");
    assert.equal(p.get("client_id"), "00000000-0000-4000-8000-0000000000a1");
    assert.equal(p.get("redirect_uri"), ANTHROPIC_CODE_REDIRECT);
    assert.equal(p.get("scope"), STUB_SCOPE);
    assert.equal(p.get("resource"), "https://api.anthropic.com/v1/example/mcp");
    assert.match(p.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(p.get("code_challenge_method"), "S256");
    assert.match(p.get("state")!, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(seen, [{ url: "https://api.anthropic.com/v1/example/mcp", auth: null }], "one unauthenticated discovery request, no credential");
    // Only oauth servers are accepted.
    await assert.rejects(bridge.oauth("status", { server: "nope" }), /unknown MCP server/);
    await assert.rejects(bridge.oauth("status", {}), /server must be a string/);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("oauth: full code flow stores a 0600 credential and every MCP request carries its bearer, never the ${VAR}", async () => {
  const t = await setup();
  let restarted: McpBridge | null = null;
  try {
    // Before sign-in: needs sign-in, no MCP traffic, and the env secret does not make it ready.
    const [before] = t.bridge.servers();
    assert.equal(before.state, "disabled");
    assert.equal(before.auth?.phase, "signed_out");
    assert.match(before.error ?? "", /needs sign-in.*plugin\/mcp-bridge\/oauth\/start \{"server":"remote"\}/);
    const blocked = await mcpCall(t.bridge, { server: "remote", tool: "echo", arguments: { text: "x" } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.output, /needs sign-in/);
    assert.equal(t.stub.bearers.length, 0);
    await assert.rejects(t.bridge.oauth("start", { server: "plain" }), /does not use OAuth sign-in/);

    const done = await t.signIn();
    assert.deepEqual(done, { phase: "connected", account: null, flow: null, message: null });
    assert.deepEqual(t.stub.tokenContentTypes, ["application/x-www-form-urlencoded"]);
    const exchange = t.stub.tokenBodies[0];
    assert.deepEqual(Object.keys(exchange).sort(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"]);
    assert.equal(exchange.grant_type, "authorization_code");
    assert.equal(exchange.redirect_uri, t.stub.redirectUri);
    assert.equal(exchange.resource, t.stub.mcpUrl);

    assert.equal(statSync(t.file).mode & 0o777, 0o600);
    assert.equal(statSync(t.dir).mode & 0o777, 0o700);
    const saved = JSON.parse(readFileSync(t.file, "utf8"));
    assert.match(saved.accessToken, /^at-1-/);
    assert.match(saved.refreshToken, /^rt-1-/);
    assert.equal(saved.tokenUrl, t.stub.tokenUrl);

    const unauthenticated = t.stub.bearers.length; // the scope-discovery probe
    assert.equal((await t.bridge.listTools("remote")).length, 4);
    assert.deepEqual(await t.bridge.callTool("remote", "echo", { text: "hi" }), { output: "echo:hi", isError: false });
    const sent = t.stub.bearers.slice(unauthenticated);
    assert.ok(sent.length >= 2);
    assert.deepEqual(new Set(sent), new Set([saved.accessToken]));
    assert.ok(!t.stub.bearers.includes(ENV_TOKEN));

    const listed = await rpcList(t.bridge, { path: "p", error: null }, {});
    const info = listed.servers.find((s) => s.name === "remote");
    assert.deepEqual(info, { name: "remote", transport: "http", state: "ready", error: null, auth: { type: "oauth", phase: "connected", message: null } });
    assert.ok(!leaks(JSON.stringify(listed)));
    assert.ok(!leaks((await mcpList(t.bridge, {})).output));
    assert.ok(!leaks(t.logs.join("\n")));

    // A restart reads the stored sign-in.
    restarted = t.make();
    assert.equal(restarted.servers().find((s) => s.name === "remote")?.auth?.phase, "connected");
    assert.equal((await restarted.callTool("remote", "echo", { text: "again" })).output, "echo:again");

    // Logout removes it.
    assert.equal((await t.bridge.oauth("logout", { server: "remote" })).phase, "signed_out");
    assert.equal(existsSync(t.file), false);
    assert.match((await mcpCall(t.bridge, { server: "remote", tool: "echo", arguments: { text: "x" } })).output, /needs sign-in/);
  } finally {
    await t.cleanup(...(restarted ? [restarted] : []));
  }
});

test("oauth: a sign-in that completes after a reload removed its server is still reported as signed in", async () => {
  const t = await setup();
  try {
    const started = await t.bridge.oauth("start", { server: "remote" });
    const pending = t.bridge.oauth("code", { server: "remote", id: started.flow!.id, code: t.stub.approve(started.flow!.url) });
    // The config reload lands while the code exchange is awaiting the token endpoint.
    assert.deepEqual(t.bridge.update({ plain: { type: "http", url: t.stub.mcpUrl } }).removed, ["remote"]);
    assert.equal((await pending).phase, "connected");
    assert.deepEqual(t.bridge.servers().map((s) => s.name), ["plain"]);
  } finally {
    await t.cleanup();
  }
});

test("oauth: wrong state, malformed paste, stale id and refused code are rejected without leaking the code", async () => {
  const t = await setup();
  try {
    const s = await t.bridge.oauth("start", { server: "remote" });
    const id = s.flow!.id;
    const shown = t.stub.approve(s.flow!.url);
    const [code] = shown.split("#");
    await assert.rejects(t.bridge.oauth("code", { server: "remote", id, code: `${code}#not-the-state` }), /state mismatch/);
    await assert.rejects(t.bridge.oauth("code", { server: "remote", id, code }), /including the part after/);
    await assert.rejects(t.bridge.oauth("code", { server: "remote", id: "other", code: shown }), /no longer active/);
    assert.equal(t.stub.tokenBodies.length, 0, "nothing was exchanged");
    assert.equal((await t.bridge.oauth("status", { server: "remote" })).phase, "pending", "the link stays usable");

    const state = new URL(s.flow!.url).searchParams.get("state");
    await assert.rejects(t.bridge.oauth("code", { server: "remote", id, code: `code-999-zzzzzzzzzzzz#${state}` }), (e: Error) => /refused the code \(HTTP 400 invalid_grant/.test(e.message) && !e.message.includes("code-999"));
    assert.equal((await t.bridge.oauth("code", { server: "remote", id, code: shown })).phase, "connected");

    // A newer start replaces the older link; cancel ends it.
    const a = await t.bridge.oauth("start", { server: "remote" });
    const b = await t.bridge.oauth("start", { server: "remote" });
    await assert.rejects(t.bridge.oauth("code", { server: "remote", id: a.flow!.id, code: t.stub.approve(a.flow!.url) }), /no longer active/);
    assert.equal((await t.bridge.oauth("cancel", { server: "remote", id: b.flow!.id })).phase, "connected");
    assert.ok(!leaks(t.logs.join("\n")));
  } finally {
    await t.cleanup();
  }
});

test("oauth: refresh before expiry is single-flight and form-encoded; a 401 refreshes once and retries", async () => {
  const t = await setup({ ttlSeconds: 120 });
  try {
    await t.signIn();
    await t.bridge.callTool("remote", "echo", { text: "a" });
    t.clock.now += 59_000; // within 120s minus the 60s skew: still fresh
    await t.bridge.callTool("remote", "echo", { text: "b" });
    assert.equal(t.stub.tokenBodies.length, 1);

    t.clock.now += 1_000;
    const before = t.stub.bearers.length;
    const results = await Promise.all(["c", "d", "e"].map((text) => t.bridge.callTool("remote", "echo", { text })));
    assert.deepEqual(results.map((r) => r.output), ["echo:c", "echo:d", "echo:e"]);
    assert.equal(t.stub.tokenBodies.length, 2, "concurrent callers share one refresh");
    const refresh = t.stub.tokenBodies[1];
    assert.deepEqual(Object.keys(refresh).sort(), ["client_id", "grant_type", "refresh_token", "resource"]);
    assert.equal(refresh.grant_type, "refresh_token");
    assert.match(refresh.refresh_token, /^rt-1-/);
    assert.deepEqual(new Set(t.stub.bearers.slice(before)), new Set([`at-2-${"x".repeat(12)}`]));
    assert.match(JSON.parse(readFileSync(t.file, "utf8")).refreshToken, /^rt-2-/, "a rotated refresh token is stored");

    // The server stops honouring the current token: one refresh, the request is retried and succeeds.
    t.stub.revoke(`at-2-${"x".repeat(12)}`);
    assert.equal((await t.bridge.callTool("remote", "echo", { text: "f" })).output, "echo:f");
    assert.equal(t.stub.tokenBodies.length, 3);
    assert.equal(t.stub.bearers.at(-1), `at-3-${"x".repeat(12)}`);
    assert.equal(t.bridge.servers()[0].state, "ready");
    assert.ok(!leaks(t.logs.join("\n")));
  } finally {
    await t.cleanup();
  }
});

test("oauth: invalid_grant on refresh clears the credential and reports needs sign-in loudly", async () => {
  const t = await setup();
  try {
    await t.signIn();
    await t.bridge.listTools("remote");
    t.stub.expireRefreshTokens();
    t.stub.revoke(`at-1-${"x".repeat(12)}`);
    const r = await mcpCall(t.bridge, { server: "remote", tool: "echo", arguments: { text: "x" } });
    assert.equal(r.isError, true);
    assert.match(r.output, /sign-in expired: The provider refused to refresh the sign-in \(HTTP 400 invalid_grant: Refresh token expired\)/);
    assert.match(r.output, /plugin\/mcp-bridge\/oauth\/start/);
    assert.ok(!leaks(r.output));
    assert.equal(existsSync(t.file), false);

    const [info] = t.bridge.servers();
    assert.equal(info.state, "disabled");
    assert.equal(info.auth?.phase, "needs_reauth");
    assert.match(info.error ?? "", /^sign-in expired: .*Refresh token expired.*oauth\/start/);
    assert.match((await mcpList(t.bridge, {})).output, /remote \(http, disabled\): sign-in expired/);
    assert.match(t.logs.join("\n"), /warn MCP server remote: The provider refused to refresh.*sign in again/);
    assert.ok(!leaks(t.logs.join("\n")));

    // Signing in again restores it.
    await t.signIn();
    assert.equal((await t.bridge.callTool("remote", "echo", { text: "back" })).output, "echo:back");
    assert.equal(t.bridge.servers()[0].auth?.phase, "connected");
  } finally {
    await t.cleanup();
  }
});

test("oauth: a bearer the server keeps refusing surfaces redacted; transient refresh failures keep the sign-in", async () => {
  const t = await setup();
  try {
    await t.signIn();
    t.stub.rejectEverything(true);
    await assert.rejects(t.bridge.listTools("remote"), (e: Error) => /unauthorized: Bearer \[redacted\]/.test(e.message) && !leaks(e.message));
    const [info] = t.bridge.servers();
    assert.equal(info.state, "error");
    assert.ok(!leaks(JSON.stringify(info)));
    assert.equal(info.auth?.phase, "connected", "a refused bearer with a working refresh is not a sign-out");
    t.stub.rejectEverything(false);
    assert.equal((await t.bridge.listTools("remote")).length, 4);

    // Token endpoint down: the refresh fails transiently and the stored sign-in stays.
    await t.stub.close();
    t.clock.now += 3_600_000;
    const r = await mcpCall(t.bridge, { server: "remote", tool: "echo", arguments: { text: "x" } });
    assert.equal(r.isError, true);
    assert.match(r.output, /token refresh failed \(request failed/);
    assert.ok(!leaks(r.output));
    assert.equal(existsSync(t.file), true);
    assert.equal(t.bridge.servers()[0].auth?.phase, "connected");
  } finally {
    await t.cleanup();
  }
});

test("oauth: a config-disabled server can sign in without being enabled; a credential for other endpoints is not used", async () => {
  const t = await setup({ extra: { enabled: false } });
  try {
    await t.signIn();
    const [info] = t.bridge.servers();
    assert.deepEqual([info.state, info.error, info.auth?.phase], ["disabled", "disabled in MCP config; signed in", "connected"]);
    assert.match((await mcpCall(t.bridge, { server: "remote", tool: "echo", arguments: {} })).output, /disabled in MCP config; signed in/);

    // The same file under a config whose token endpoint moved is ignored, not sent anywhere.
    const saved = JSON.parse(readFileSync(t.file, "utf8"));
    writeFileSync(t.file, JSON.stringify({ ...saved, tokenUrl: "https://elsewhere.example/token" }), { mode: 0o600 });
    const other = t.make();
    const state = await other.oauth("status", { server: "remote" });
    assert.equal(state.phase, "needs_reauth");
    assert.match(state.message ?? "", /different server or token endpoint/);
    await other.close();
  } finally {
    await t.cleanup();
  }
});
