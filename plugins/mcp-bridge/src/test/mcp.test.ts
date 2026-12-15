import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpBridge, expandRefs, parseServiceTokenRules, mcpCall, mcpList, readConfigFile, renderResult, resolveConfigPath, rpcList } from "../mcp.js";
import { stubServer, type StubHooks } from "./stub.js";

const STUB = fileURLToPath(new URL("./stdio-stub.js", import.meta.url));
const stdio = (extra: Record<string, unknown> = {}) => ({ type: "stdio", command: process.execPath, args: [STUB], ...extra });

test("renderResult keeps raster image blocks as images; audio, SVG and bad data stay summarized", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const r = renderResult({ content: [
    { type: "text", text: "shot" },
    { type: "image", mimeType: "image/png", data: png },
    { type: "image", mimeType: "image/svg+xml", data: "PHN2Zy8+" },
    { type: "image", mimeType: "image/png", data: "not base64!" },
    { type: "audio", mimeType: "audio/wav", data: "AAAA" },
  ] }, "screen/capture");
  assert.deepEqual(r.images, [{ name: "screen_capture-1.png", mimeType: "image/png", dataBase64: png }]);
  assert.equal(r.text, "shot\n[image image/png, 70 bytes attached]\n[image image/svg+xml, 6 bytes omitted]\n[image image/png, 8 bytes omitted]\n[audio audio/wav, 3 bytes omitted]");
});

async function listen(http: Server, path: string) {
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}${path}`,
    close: () => {
      http.closeAllConnections();
      const { promise, resolve } = Promise.withResolvers<void>();
      http.close(() => resolve());
      return promise;
    },
  };
}

/** `accept` is the one valid bearer, or a predicate over it; rejections echo the header to test redaction. */
async function httpStub(accept: string | ((bearer: string) => boolean), hooks: StubHooks = {}) {
  const ok = typeof accept === "string" ? (b: string) => b === accept : accept;
  const bearers: string[] = [];
  const http = createServer(async (req, res) => {
    const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    bearers.push(bearer);
    if (!ok(bearer)) {
      res.writeHead(401).end(`unauthorized: ${req.headers.authorization}`);
      return;
    }
    // Stateless stub: no standalone SSE stream, as in the SDK's stateless example.
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const server = stubServer(hooks);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  return { ...(await listen(http, "/mcp")), requests: () => bearers.length, bearers };
}

const TOKEN_URL = "https://example.com/oidc/service-token";
const SVC_SECRET = "svc-client-secret-0123456789";
const TRACKER_URL = "https://dashboard.example.com/api/mcp";
const serviceAuth = { type: "example-service", clientId: "apollo-core", audience: "tracker", secretRef: "APOLLO_EXAMPLE_CLIENT_SECRET", tokenUrl: TOKEN_URL };
/** The pinned rule the mcp-bridge settings (serviceTokens) would carry. */
const RULES = parseServiceTokenRules([{ type: "example-service", tokenUrl: TOKEN_URL, hosts: ["example.com"], audiences: ["tracker"] }]);
const tracker = (extra: Record<string, unknown> = {}) => ({
  type: "http",
  url: TRACKER_URL,
  headers: { Authorization: "Bearer ${APOLLO_MCP_TRACKER_TOKEN}", "X-Client": "apollo" },
  enabled: true,
  auth: serviceAuth,
  ...extra,
});

/** Fake service-token endpoint: mints `jwt-N` with a fixed TTL; a wrong secret gets a 401 echoing it. */
async function tokenStub(ttlSeconds: number) {
  const mints: Record<string, unknown>[] = [];
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (req.method !== "POST" || req.headers["content-type"] !== "application/json" || body.client_secret !== SVC_SECRET) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_client", got: body.client_secret }));
      return;
    }
    mints.push(body);
    // Holds the response open so concurrent refreshes overlap.
    await delay(50);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `jwt-${mints.length}`, expires_in: ttlSeconds }));
  });
  return { ...(await listen(http, "/oidc/service-token")), mints };
}

/** Routes the pinned production URLs to local fakes; anything else fails the request. */
const route = (map: Record<string, string>): FetchLike => async (url, init) => {
  const target = map[String(url)];
  if (!target) throw new Error(`unexpected request to ${String(url)}`);
  return fetch(target, init);
};

// Cross-process markers from the stdio stub have no in-process event to await, so poll briefly.
async function waitFor(check: () => boolean, ms = 3_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(25)) if (check()) return true;
  return check();
}

test("expandRefs resolves only from the given env, with defaults and missing names", () => {
  const missing = new Set<string>();
  process.env.MCP_BRIDGE_AMBIENT = "ambient";
  const out = expandRefs("a=${A} b=${B:-dflt} c=${MCP_BRIDGE_AMBIENT} d=${toString}", { A: "1" }, missing);
  assert.equal(out, "a=1 b=dflt c= d=");
  assert.deepEqual([...missing].sort(), ["MCP_BRIDGE_AMBIENT", "toString"]);
});

test("config path defaults under APOLLO_HOME and missing/malformed files are not fatal", () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-bridge-"));
  try {
    assert.equal(resolveConfigPath(undefined, { APOLLO_HOME: home }), join(home, "import", "mcp.json"));
    assert.equal(resolveConfigPath("custom.json", { APOLLO_HOME: home }), join(home, "custom.json"));
    assert.deepEqual(readConfigFile(join(home, "import", "mcp.json")), { servers: {}, error: null, missing: true });
    const bad = join(home, "bad.json");
    writeFileSync(bad, "{nope");
    assert.match(readConfigFile(bad).error ?? "", /bad\.json/);
    const good = join(home, "good.json");
    writeFileSync(good, JSON.stringify({ servers: { a: { type: "stdio", command: "x" } } }));
    assert.deepEqual(readConfigFile(good), { servers: { a: { type: "stdio", command: "x" } }, error: null });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("entries: disabled, needsSecret, sse and invalid entries are unavailable", async () => {
  const bridge = new McpBridge(
    {
      off: stdio({ enabled: false }),
      needs: stdio({ needsSecret: ["APOLLO_MCP_NEEDS_TOKEN"] }),
      legacy: { type: "sse", url: "http://127.0.0.1:1/sse" },
      broken: { type: "stdio" },
      ok: stdio(),
    },
    {},
  );
  const states = Object.fromEntries(bridge.servers().map((s) => [s.name, [s.transport, s.state]]));
  assert.deepEqual(states, {
    off: ["stdio", "disabled"],
    needs: ["stdio", "disabled"],
    legacy: ["sse", "error"],
    broken: ["stdio", "error"],
    ok: ["stdio", "ready"],
  });
  for (const name of ["off", "needs", "legacy", "broken", "nope"]) {
    const r = await mcpCall(bridge, { server: name, tool: "echo", arguments: {} });
    assert.equal(r.isError, true, name);
  }
  await bridge.close();
});

test("stdio: lazy connect, list, call, env isolation, fail-closed unknown tool", async () => {
  process.env.MCP_BRIDGE_LEAK = "should-not-reach-child";
  const bridge = new McpBridge({ stub: stdio({ env: { STUB_MARKER: "m-${APOLLO_MCP_STUB_TOKEN}" } }) }, { APOLLO_MCP_STUB_TOKEN: "tok1" });
  try {
    assert.deepEqual(bridge.catalog(), []);
    const tools = await bridge.listTools("stub");
    assert.deepEqual(tools.map((t) => t.name), ["echo", "slow", "env", "fail"]);
    assert.equal(tools[0].server, "stub");
    assert.deepEqual(tools[0].inputSchema.required, ["text"]);

    assert.deepEqual(await mcpCall(bridge, { server: "stub", tool: "echo", arguments: { text: "hi" } }), { output: "echo:hi", isError: undefined });
    const env = await mcpCall(bridge, { server: "stub", tool: "env" });
    assert.deepEqual(JSON.parse(env.output), { marker: "m-[redacted]", leak: null });
    assert.equal((await mcpCall(bridge, { server: "stub", tool: "fail" })).isError, true);

    const unknown = await mcpCall(bridge, { server: "stub", tool: "rm_rf" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.output, /no tool "rm_rf"/);
    const big = await mcpCall(bridge, { server: "stub", tool: "echo", arguments: { text: "x".repeat(70_000) } });
    assert.match(big.output, /limit is 65536/);
    assert.equal((await mcpCall(bridge, { server: "stub", tool: "echo", arguments: [1] })).isError, true);

    const listed = await mcpList(bridge, {});
    assert.match(listed.output, /stub \(stdio, ready\): 4 tool\(s\)/);
    assert.match(listed.output, /- echo: Echo text back\.$/m);
    assert.match((await mcpList(bridge, { server: "stub" })).output, /"inputSchema"/);

    const rpc = await rpcList(bridge, { path: "p", error: null }, {});
    assert.deepEqual(rpc.servers, [{ name: "stub", transport: "stdio", state: "ready", error: null }]);
    assert.deepEqual(rpc.tools[0], { server: "stub", name: "echo", description: "Echo text back.\nSecond line." });
  } finally {
    await bridge.close();
  }
});

test("stdio: cancellation reaches the server and timeouts fail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bridge-"));
  const marker = join(dir, "cancelled");
  const bridge = new McpBridge({ stub: stdio({ env: { STUB_MARKER: marker } }) }, {});
  try {
    await bridge.listTools("stub");
    const ac = new AbortController();
    const call = mcpCall(bridge, { server: "stub", tool: "slow" }, ac.signal);
    assert.ok(await waitFor(() => existsSync(`${marker}.started`)), "slow started");
    ac.abort(new Error("user aborted"));
    await assert.rejects(call, /user aborted/);
    assert.ok(await waitFor(() => existsSync(marker)), "server saw notifications/cancelled");

    // Exercises the SDK's real request timer; there is no clock seam to fake.
    const timed = await mcpCall(bridge, { server: "stub", tool: "slow", timeoutMs: 150 });
    assert.equal(timed.isError, true);
    assert.match(timed.output, /timed out/i);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio: connect failure reports redacted stderr diagnostics and retries lazily", async () => {
  const bridge = new McpBridge({ crash: stdio({ args: [STUB, "--crash", "${APOLLO_MCP_CRASH_TOKEN}"] }) }, { APOLLO_MCP_CRASH_TOKEN: "s3cret-value" });
  try {
    const r = await mcpList(bridge, { server: "crash" });
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.output, /s3cret-value/);
    const [info] = bridge.servers();
    assert.equal(info.state, "error");
    assert.match(info.error ?? "", /boom \[redacted\]/);
    assert.doesNotMatch(info.error ?? "", /s3cret-value/);
    await assert.rejects(bridge.listTools("crash"), /boom/);
  } finally {
    await bridge.close();
  }
});

test("http: headers resolve from declared secrets; list, call and abort", async () => {
  const started = Promise.withResolvers<void>();
  const stub = await httpStub("tok-123456", { onStart: () => started.resolve() });
  const bridge = new McpBridge(
    { remote: { type: "http", url: stub.url, headers: { Authorization: "Bearer ${APOLLO_MCP_REMOTE_TOKEN}" }, needsSecret: ["APOLLO_MCP_REMOTE_TOKEN"] } },
    { APOLLO_MCP_REMOTE_TOKEN: "tok-123456" },
  );
  try {
    assert.equal(stub.requests(), 0, "lazy: no request before first use");
    const tools = await bridge.listTools("remote");
    assert.deepEqual(tools.map((t) => t.name), ["echo", "slow", "env", "fail"]);
    assert.deepEqual(await bridge.callTool("remote", "echo", { text: "web" }), { output: "echo:web", isError: false });

    const ac = new AbortController();
    const call = bridge.callTool("remote", "slow", {}, { signal: ac.signal });
    await started.promise;
    ac.abort(new Error("stop"));
    await assert.rejects(call, /stop/);

    const refresh = await rpcList(bridge, { path: "p", error: null }, { refresh: true });
    assert.equal(refresh.servers[0].state, "ready");
    assert.equal(refresh.tools.length, 4);
  } finally {
    await bridge.close();
    await stub.close();
  }
});

test("http: missing secret disables the server without any request; ambient env is ignored", async () => {
  const stub = await httpStub("tok-123456");
  process.env.APOLLO_MCP_REMOTE_TOKEN = "tok-123456";
  const bridge = new McpBridge(
    { remote: { type: "http", url: stub.url, headers: { Authorization: "Bearer ${APOLLO_MCP_REMOTE_TOKEN}" } } },
    {},
  );
  try {
    assert.deepEqual(bridge.servers(), [{ name: "remote", transport: "http", state: "disabled", error: "missing secret APOLLO_MCP_REMOTE_TOKEN" }]);
    const r = await mcpCall(bridge, { server: "remote", tool: "echo", arguments: { text: "x" } });
    assert.equal(r.isError, true);
    assert.match(r.output, /missing secret APOLLO_MCP_REMOTE_TOKEN/);
    assert.match((await mcpList(bridge, {})).output, /remote \(http, disabled\): missing secret/);
    assert.equal(stub.requests(), 0);
  } finally {
    delete process.env.APOLLO_MCP_REMOTE_TOKEN;
    await bridge.close();
    await stub.close();
  }
});

test("http: wrong credential surfaces as an error state", async () => {
  const stub = await httpStub("right-token");
  const bridge = new McpBridge({ remote: { type: "http", url: stub.url, headers: { Authorization: "Bearer ${T}" } } }, { T: "wrong-token" });
  try {
    await assert.rejects(bridge.listTools("remote"));
    assert.equal(bridge.servers()[0].state, "error");
    assert.doesNotMatch(bridge.servers()[0].error ?? "", /wrong-token/);
  } finally {
    await bridge.close();
    await stub.close();
  }
});

test("service tokens: lazy mint, cached until 60s before expiry, single-flight refresh, bearer on every request", async () => {
  const svc = await tokenStub(120);
  const mcp = await httpStub((b) => /^jwt-\d+$/.test(b));
  const logs: string[] = [];
  let now = 1_000_000;
  const bridge = new McpBridge({ tracker: tracker() }, { APOLLO_EXAMPLE_CLIENT_SECRET: SVC_SECRET }, {
    serviceTokens: RULES,
    fetch: route({ [TOKEN_URL]: svc.url, [TRACKER_URL]: mcp.url }),
    now: () => now,
    log: (level, message) => logs.push(`${level} ${message}`),
  });
  try {
    assert.deepEqual(bridge.servers(), [{ name: "tracker", transport: "http", state: "ready", error: null }]);
    assert.equal(svc.mints.length + mcp.requests(), 0, "lazy: nothing minted or sent before first use");

    assert.equal((await bridge.listTools("tracker")).length, 4);
    assert.deepEqual(await bridge.callTool("tracker", "echo", { text: "a" }), { output: "echo:a", isError: false });
    now += 59_000; // 120s TTL minus the 60s skew: still fresh
    await bridge.callTool("tracker", "echo", { text: "b" });
    assert.equal(svc.mints.length, 1);
    assert.deepEqual(svc.mints[0], { client_id: "apollo-core", client_secret: SVC_SECRET, audience: "tracker" });
    assert.ok(mcp.bearers.length >= 3);
    assert.deepEqual(new Set(mcp.bearers), new Set(["jwt-1"]), "every MCP request carries the minted bearer, never the configured header");

    now += 1_000; // first TTL reaches its refresh point
    const before = mcp.bearers.length;
    const results = await Promise.all(["c", "d", "e"].map((text) => bridge.callTool("tracker", "echo", { text })));
    assert.deepEqual(results.map((r) => r.output), ["echo:c", "echo:d", "echo:e"]);
    assert.equal(svc.mints.length, 2, "concurrent refresh mints once");
    const refreshed = mcp.bearers.slice(before);
    assert.ok(refreshed.length >= 3);
    assert.deepEqual(new Set(refreshed), new Set(["jwt-2"]));

    now += 60_000; // second TTL reaches its refresh point
    await bridge.callTool("tracker", "echo", { text: "f" });
    assert.equal(svc.mints.length, 3);
    assert.equal(mcp.bearers.at(-1), "jwt-3");
    assert.equal(bridge.servers()[0].state, "ready", "rotation keeps the same connection");
    assert.doesNotMatch(logs.join("\n"), /jwt-|svc-client-secret/);
  } finally {
    await bridge.close();
    await mcp.close();
    await svc.close();
  }
});

test("service tokens: token endpoint and MCP 401s are redacted; a rejected bearer is re-minted", async () => {
  const svc = await tokenStub(3600);
  const mcp = await httpStub("jwt-2"); // the first minted bearer is rejected
  const bridge = new McpBridge(
    { bad: tracker({ auth: { ...serviceAuth, secretRef: "APOLLO_EXAMPLE_WRONG" } }), good: tracker() },
    { APOLLO_EXAMPLE_CLIENT_SECRET: SVC_SECRET, APOLLO_EXAMPLE_WRONG: "wrong-secret-value-42" },
    { serviceTokens: RULES, fetch: route({ [TOKEN_URL]: svc.url, [TRACKER_URL]: mcp.url }) },
  );
  try {
    await assert.rejects(bridge.listTools("bad"), (err: Error) => /HTTP 401/.test(err.message) && !err.message.includes("wrong-secret"));
    assert.equal(mcp.requests(), 0, "no MCP request without a token");
    // servers() rather than mcpList({}): discovery would also connect "good" and consume its first bearer.
    const bad = bridge.servers().find((s) => s.name === "bad");
    assert.equal(bad?.state, "error");
    assert.match(bad?.error ?? "", /HTTP 401/);
    assert.doesNotMatch(bad?.error ?? "", /wrong-secret|svc-client-secret/);
    assert.equal(svc.mints.length, 0);

    await assert.rejects(bridge.listTools("good"), (err: Error) => /\[redacted\]/.test(err.message) && !err.message.includes("jwt-1"));
    assert.equal(svc.mints.length, 1);
    assert.deepEqual(new Set(mcp.bearers), new Set(["jwt-1"]));
    const good = bridge.servers().find((s) => s.name === "good");
    assert.equal(good?.state, "error");
    assert.doesNotMatch(good?.error ?? "", /jwt-1|svc-client-secret/);
    assert.equal((await bridge.listTools("good")).length, 4, "401 drops the cached bearer");
    assert.equal(svc.mints.length, 2);
    assert.equal(mcp.bearers.at(-1), "jwt-2");
  } finally {
    await bridge.close();
    await mcp.close();
    await svc.close();
  }
});

test("service tokens: missing secret disables without requests; ambient env ignored; endpoint, audience and host pinned", async () => {
  const requests: string[] = [];
  const spy: FetchLike = async (url) => {
    requests.push(String(url));
    throw new Error("no network in this test");
  };
  process.env.APOLLO_EXAMPLE_CLIENT_SECRET = SVC_SECRET;
  const bridge = new McpBridge(
    {
      tracker: tracker(),
      off: tracker({ enabled: false }),
      otherTokenUrl: tracker({ auth: { ...serviceAuth, tokenUrl: "https://example.com.evil.example/oidc/service-token" } }),
      otherAudience: tracker({ auth: { ...serviceAuth, audience: "admin" } }),
      plainHttp: tracker({ url: "http://dashboard.example.com/api/mcp" }),
      foreignHost: tracker({ url: "https://example.org/mcp" }),
      lookalike: tracker({ url: "https://notexample.com/mcp" }),
    },
    {},
    { serviceTokens: RULES, fetch: spy },
  );
  try {
    const states = Object.fromEntries(bridge.servers().map((s) => [s.name, [s.state, s.error]]));
    assert.deepEqual(states.tracker, ["disabled", "missing secret APOLLO_EXAMPLE_CLIENT_SECRET"]);
    assert.equal(states.off[0], "disabled");
    for (const name of ["otherTokenUrl", "otherAudience", "plainHttp", "foreignHost", "lookalike"]) assert.equal(states[name][0], "error", name);
    const r = await mcpCall(bridge, { server: "tracker", tool: "echo", arguments: { text: "x" } });
    assert.equal(r.isError, true);
    assert.match(r.output, /missing secret APOLLO_EXAMPLE_CLIENT_SECRET/);
    await bridge.discover();
    assert.deepEqual(requests, []);
  } finally {
    delete process.env.APOLLO_EXAMPLE_CLIENT_SECRET;
    await bridge.close();
  }
});

test("service tokens: without a pinned serviceTokens rule a service-shaped auth is refused, and malformed rules are dropped", async () => {
  const errors: string[] = [];
  assert.deepEqual(parseServiceTokenRules(undefined, errors), []);
  assert.deepEqual(parseServiceTokenRules("nope", errors), []);
  assert.deepEqual(
    parseServiceTokenRules([{ type: "x", tokenUrl: "http://example.com/t", hosts: ["example.com"], audiences: ["a"] }, { type: "oauth", tokenUrl: "https://example.com/t", hosts: ["a"], audiences: ["a"] }, { type: "y" }], errors),
    [],
    "an http token endpoint, the reserved oauth type and a rule missing fields are all dropped",
  );
  assert.equal(errors.length, 4);
  const bridge = new McpBridge({ tracker: tracker() }, { APOLLO_EXAMPLE_CLIENT_SECRET: SVC_SECRET });
  try {
    const [s] = bridge.servers();
    assert.equal(s.state, "error");
    assert.match(s.error ?? "", /example-service auth has no serviceTokens rule/);
  } finally {
    await bridge.close();
  }
});