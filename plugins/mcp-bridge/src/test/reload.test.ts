import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpBridge, mcpCall, mcpList, rpcList } from "../mcp.js";
import { McpConfigReloader, rpcReload } from "../reload.js";
import { stubServer, type StubHooks } from "./stub.js";

const STUB = fileURLToPath(new URL("./stdio-stub.js", import.meta.url));
const stdio = (extra: Record<string, unknown> = {}) => ({ type: "stdio", command: process.execPath, args: [STUB], ...extra });

async function waitFor(check: () => boolean, ms = 3_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(25)) if (check()) return true;
  return check();
}

/** Stateless Streamable HTTP stub that counts requests. */
async function httpStub(hooks: StubHooks = {}) {
  let requests = 0;
  const http = createServer(async (req, res) => {
    requests += 1;
    if (req.method !== "POST") return void res.writeHead(405).end();
    const server = stubServer(hooks);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    requests: () => requests,
    close: () => {
      http.closeAllConnections();
      return new Promise<void>((r) => http.close(() => r()));
    },
  };
}

/** A config file in a fresh home, a bridge built from it as activate() does, and a reloader over both. */
function setup(servers: Record<string, unknown>, opts: { debounceMs?: number; pollMs?: number; missingGraceMs?: number; start?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-reload-"));
  const path = join(dir, "import", "mcp.json");
  mkdirSync(join(dir, "import"));
  const write = (s: Record<string, unknown> | string) => writeFileSync(path, typeof s === "string" ? s : JSON.stringify({ servers: s }));
  write(servers);
  const logs: string[] = [];
  const log = (level: string, message: string) => void logs.push(`${level} ${message}`);
  const bridge = new McpBridge(servers, {}, { log, secretsDir: join(dir, "secrets") });
  const updates: unknown[] = [];
  const update = bridge.update.bind(bridge);
  bridge.update = (s) => (updates.push(s), update(s));
  const reloader = new McpConfigReloader(bridge, path, null, { log, debounceMs: opts.debounceMs ?? 50, pollMs: opts.pollMs ?? 60_000, missingGraceMs: opts.missingGraceMs });
  if (opts.start !== false) reloader.start();
  const connects = (name: string) => logs.filter((l) => l === `info MCP server ${name} connected (stdio)` || l === `info MCP server ${name} connected (http)`).length;
  // Test-only peek at the shared connection promise, to prove an unchanged server kept the very same client.
  const clientOf = (name: string) => (bridge as unknown as { entries: Map<string, { client: unknown }> }).entries.get(name)?.client;
  const cleanup = async () => {
    reloader.stop();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, path, write, logs, bridge, reloader, updates, connects, clientOf, cleanup };
}

const names = (b: McpBridge) => b.servers().map((s) => s.name);

test("reload: a server added mid-run appears via the watcher; an unchanged one keeps its connection", async () => {
  const t = setup({ a: stdio() });
  try {
    assert.equal((await mcpCall(t.bridge, { server: "a", tool: "echo", arguments: { text: "1" } })).output, "echo:1");
    const client = t.clientOf("a");
    assert.ok(client);
    t.write({ a: stdio(), b: stdio() });
    assert.ok(await waitFor(() => names(t.bridge).includes("b")), "watcher picked up the new server");
    assert.deepEqual(names(t.bridge), ["a", "b"]);
    assert.match((await mcpList(t.bridge, {})).output, /^b \(stdio, ready\): 4 tool\(s\)$/m);
    assert.equal((await mcpCall(t.bridge, { server: "b", tool: "echo", arguments: { text: "2" } })).output, "echo:2");
    assert.equal(t.clientOf("a"), client, "same client promise for the unchanged server");
    assert.equal((await mcpCall(t.bridge, { server: "a", tool: "echo", arguments: { text: "3" } })).output, "echo:3");
    assert.equal(t.connects("a"), 1, "unchanged server never reconnected");
    assert.ok(t.logs.includes("info MCP config reloaded: added b"));

    // Reordering keys or servers is not a change.
    t.write(JSON.stringify({ servers: { b: stdio(), a: { args: [STUB], command: process.execPath, type: "stdio" } } }));
    assert.deepEqual(t.reloader.reload(), { added: [], removed: [], changed: [] });
    assert.equal(t.clientOf("a"), client);
  } finally {
    await t.cleanup();
  }
});

test("reload: a removed server disappears and its in-flight call settles with a clear error", async () => {
  const t = setup({ keep: stdio(), gone: stdio({ env: {} }) }, { start: false });
  const marker = join(t.dir, "slow");
  t.write({ keep: stdio(), gone: stdio({ env: { STUB_MARKER: marker } }) });
  t.reloader.reload();
  try {
    await t.bridge.listTools("keep");
    const call = mcpCall(t.bridge, { server: "gone", tool: "slow" });
    assert.ok(await waitFor(() => existsSync(`${marker}.started`)), "slow call is running");
    t.write({ keep: stdio() });
    assert.deepEqual(t.reloader.reload(), { added: [], removed: ["gone"], changed: [] });
    assert.deepEqual(names(t.bridge), ["keep"], "list reflects the removal at once");
    const r = await call;
    assert.equal(r.isError, true);
    assert.match(r.output, /interrupted: MCP server gone was removed from the MCP config/);
    const after = await mcpCall(t.bridge, { server: "gone", tool: "echo", arguments: { text: "x" } });
    assert.match(after.output, /unknown MCP server "gone"/);
    assert.deepEqual((await rpcList(t.bridge, t.reloader.config, {})).servers.map((s) => s.name), ["keep"]);
    assert.equal((await mcpCall(t.bridge, { server: "keep", tool: "echo", arguments: { text: "k" } })).output, "echo:k");
  } finally {
    await t.cleanup();
  }
});

test("reload: a changed URL closes the old client, drops its cached tools and reconnects lazily; in-flight call settles", async () => {
  const started = Promise.withResolvers<void>();
  const one = await httpStub({ onStart: () => started.resolve() });
  const two = await httpStub();
  const t = setup({ r: { type: "http", url: one.url } }, { start: false });
  try {
    await t.bridge.listTools("r");
    assert.equal(t.bridge.catalog().length, 4);
    const slow = t.bridge.callTool("r", "slow", {});
    await started.promise;
    const before = one.requests();

    t.write({ r: { type: "http", url: two.url } });
    assert.deepEqual(t.reloader.reload(), { added: [], removed: [], changed: ["r"] });
    assert.deepEqual(t.bridge.catalog(), [], "changed server's tool list is invalidated");
    assert.equal(two.requests(), 0, "reconnect is lazy");
    await assert.rejects(slow, /interrupted: MCP server r was changed in the MCP config/);

    assert.deepEqual(await t.bridge.callTool("r", "echo", { text: "new" }), { output: "echo:new", isError: false });
    assert.ok(two.requests() > 0);
    assert.ok(one.requests() <= before + 1, "nothing new goes to the old URL (at most the closing DELETE)");
  } finally {
    await t.cleanup();
    await one.close();
    await two.close();
  }
});

test("reload: a malformed file keeps the last good servers and reports the error until a good file arrives", async () => {
  const t = setup({ a: stdio() }, { start: false });
  try {
    await t.bridge.listTools("a");
    const client = t.clientOf("a");
    t.write("{ not json");
    assert.equal(t.reloader.reload(), null);
    let list = await rpcList(t.bridge, t.reloader.config, {});
    assert.match(list.configError ?? "", /mcp\.json/);
    assert.deepEqual(list.servers.map((s) => s.name), ["a"]);
    assert.equal(list.tools.length, 4);
    assert.equal(t.clientOf("a"), client, "the running connection is untouched");
    assert.equal(t.logs.filter((l) => l.startsWith("error ")).length, 1);
    t.write(JSON.stringify({ nope: true }));
    t.reloader.reload();
    assert.match(t.reloader.config.error ?? "", /expected an object with "servers"/);
    assert.equal((await mcpCall(t.bridge, { server: "a", tool: "echo", arguments: { text: "still" } })).output, "echo:still");

    t.write({ a: stdio(), b: stdio() });
    t.reloader.reload();
    list = await rpcList(t.bridge, t.reloader.config, {});
    assert.equal(list.configError, null);
    assert.deepEqual(list.servers.map((s) => s.name), ["a", "b"]);
    assert.equal(t.clientOf("a"), client);
  } finally {
    await t.cleanup();
  }
});

test("reload: a burst of writes (including an atomic rename) is debounced into one re-read", async () => {
  const t = setup({}, { debounceMs: 300 });
  try {
    for (let i = 1; i <= 5; i++) t.write({ [`s${i}`]: stdio() });
    const tmp = `${t.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ servers: { final: stdio() } }));
    renameSync(tmp, t.path);
    assert.ok(await waitFor(() => t.updates.length > 0));
    await delay(500);
    assert.equal(t.updates.length, 1, "one re-read for the whole burst");
    assert.deepEqual(names(t.bridge), ["final"]);
  } finally {
    await t.cleanup();
  }
});

test("reload: the poll fallback notices a change the watcher did not report", async () => {
  const t = setup({ a: stdio() }, { start: false, pollMs: 50, debounceMs: 10 });
  try {
    t.write({ a: stdio(), polled: stdio() });
    // Start only the poll: no directory watch, as on filesystems where fs.watch misses events.
    (t.reloader as unknown as { watchDir(): void }).watchDir = () => {};
    t.reloader.start();
    assert.ok(await waitFor(() => names(t.bridge).includes("polled")));
  } finally {
    await t.cleanup();
  }
});

test("reload RPC: re-reads immediately and answers in the list shape", async () => {
  const t = setup({ a: stdio() }, { start: false });
  try {
    t.write({ a: stdio(), added: stdio({ enabled: false }) });
    const r = await rpcReload(t.bridge, t.reloader, {});
    assert.deepEqual(Object.keys(r).sort(), ["configError", "configPath", "servers", "tools"]);
    assert.equal(r.configPath, t.path);
    assert.equal(r.configError, null);
    assert.deepEqual(r.servers.map((s) => [s.name, s.state]), [["a", "ready"], ["added", "disabled"]]);
    t.write("[");
    const bad = await rpcReload(t.bridge, t.reloader, {});
    assert.ok(bad.configError);
    assert.deepEqual(bad.servers.map((s) => s.name), ["a", "added"]);
    t.write({});
    assert.deepEqual((await rpcReload(t.bridge, t.reloader, {})).servers, []);
    assert.equal(t.reloader.config.error, null);
  } finally {
    await t.cleanup();
  }
});

test("reload: an OAuth server keeps its sign-in session unless its URL or oauth settings change", async () => {
  const oauth = (url: string, extra: Record<string, unknown> = {}) => ({
    type: "http",
    url,
    auth: { type: "oauth", tokenUrl: "https://idp.example/token", clientId: "c", authorizationUrl: "https://idp.example/authorize" },
    ...extra,
  });
  const t = setup({ d: oauth("https://mcp.example/mcp") }, { start: false });
  try {
    const session = t.bridge.oauthSession("d");
    t.write({ d: oauth("https://mcp.example/mcp", { timeout: 5_000 }) });
    assert.deepEqual(t.reloader.reload()?.changed, ["d"]);
    assert.equal(t.bridge.oauthSession("d"), session, "same server and URL: same session");
    t.write({ d: oauth("https://other.example/mcp", { timeout: 5_000 }) });
    t.reloader.reload();
    assert.notEqual(t.bridge.oauthSession("d"), session, "a new URL gets its own session");
  } finally {
    await t.cleanup();
  }
});

test("reload: a file deleted and rewritten after a gap keeps its servers and in-flight calls", async () => {
  const marker = (t: { dir: string }) => join(t.dir, "slow");
  const t = setup({ a: stdio() }, { missingGraceMs: 400 });
  t.write({ a: stdio({ env: { STUB_MARKER: marker(t) } }) });
  t.reloader.reload();
  try {
    let settled = false;
    const call = mcpCall(t.bridge, { server: "a", tool: "slow" }).finally(() => (settled = true));
    assert.ok(await waitFor(() => existsSync(`${marker(t)}.started`)), "slow call is running");
    rmSync(t.path);
    // Longer than the debounce: the watcher re-reads the missing file, and the servers stay.
    await delay(200);
    assert.equal(t.reloader.reload(), null, "a direct re-read inside the grace keeps them too");
    assert.deepEqual(names(t.bridge), ["a"]);
    assert.ok(t.logs.some((l) => /is missing; keeping the last good MCP servers/.test(l)));
    t.write({ a: stdio({ env: { STUB_MARKER: marker(t) } }) });
    await delay(500);
    assert.deepEqual(names(t.bridge), ["a"], "the re-check found it back");
    assert.equal(settled, false, "the in-flight call was not killed");
    assert.ok(!existsSync(marker(t)), "nor cancelled");
    assert.ok(!t.logs.some((l) => /removed/.test(l)), t.logs.join("\n"));
    void call;
  } finally {
    await t.cleanup();
  }
});

test("reload: a file still missing on the re-check means no servers; missing at startup is none at once", async () => {
  const t = setup({ a: stdio() }, { missingGraceMs: 150 });
  try {
    rmSync(t.path);
    await delay(100);
    assert.deepEqual(names(t.bridge), ["a"], "kept during the grace");
    assert.ok(await waitFor(() => names(t.bridge).length === 0), "removed once the re-check still finds it missing");
    assert.equal(t.reloader.config.error, null);
  } finally {
    await t.cleanup();
  }

  // Never a good file: a missing one applies "no servers" on the first read.
  const dir = mkdtempSync(join(tmpdir(), "mcp-reload-"));
  const bridge = new McpBridge({ a: stdio() }, {}, { secretsDir: join(dir, "secrets") });
  const reloader = new McpConfigReloader(bridge, join(dir, "mcp.json"), null, { missingGraceMs: 60_000 });
  try {
    assert.deepEqual(reloader.reload(), { added: [], removed: ["a"], changed: [] });
  } finally {
    reloader.stop();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
