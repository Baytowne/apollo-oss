import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection } from "@apollo/protocol";
import { loadManifest, spawnPlugin } from "../host.js";
import type { PluginCallsHost, PluginHandle, PluginThreadsHost, ProviderEvent, Runner, SpawnPluginOptions, ThreadApproval, ThreadApprovalResolved, ThreadReply } from "../types.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const tmp = mkdtempSync(join(tmpdir(), "apollo-sdk-"));
const handles: PluginHandle[] = [];
after(async () => {
  await Promise.all(handles.map((h) => h.stop()));
  rmSync(tmp, { recursive: true, force: true });
});

let manifestCount = 0;
function writeManifest(over: Record<string, unknown> = {}, raw?: string): string {
  const file = join(tmp, `m${manifestCount++}.json`);
  const manifest = {
    id: "fixture",
    version: "0.1.0",
    protocolVersion: 1,
    server: join(fixtures, "echo.js"),
    permissions: ["secrets", "fs"],
    secretRefs: ["FX_KEY", "FX_MISSING"],
    contributes: { providers: ["fx"], runners: ["ssh"], memory: true },
    ...over,
  };
  writeFileSync(file, raw ?? JSON.stringify(manifest));
  return file;
}

interface Spawned {
  handle: PluginHandle;
  logs: string[];
  /** Codes passed to `onExit` (unexpected exits only). */
  exits: (number | null)[];
}

async function spawn(over: Record<string, unknown> = {}, readyTimeoutMs?: number, settings: Record<string, unknown> = { color: "blue" }): Promise<Spawned> {
  const logs: string[] = [];
  const exits: (number | null)[] = [];
  const handle = await spawnPlugin(
    {
      manifestPath: writeManifest(over),
      settings,
      env: { ...process.env, FX_KEY: "secret-k", FX_OTHER: "leak" },
      log: (level, id, message) => logs.push(`${level} ${id} ${message}`),
      onExit: (code) => exits.push(code),
    },
    readyTimeoutMs,
  );
  handles.push(handle);
  return { handle, logs, exits };
}

const notImplemented = async (): Promise<never> => {
  throw new Error("not implemented in fake runner");
};
const fakeRunner: Runner = {
  readFile: async (path) => ({ text: `hello ${path}`, truncated: false }),
  exec: notImplemented,
  writeFile: notImplemented,
  stat: notImplemented,
  listDir: notImplemented,
  home: notImplemented,
};
const toolCtx = { threadId: "t1", toolCallId: "c1", projectRoot: "/repo" };

test("manifest: valid manifest resolves an absolute server path", () => {
  const dir = join(tmp, "plugin");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "main.js"), "");
  const file = join(dir, "apollo.plugin.json");
  writeFileSync(file, JSON.stringify({ id: "my-plugin", version: "1.0.0", protocolVersion: 1, server: "./dist/main.js", permissions: [] }));
  const m = loadManifest(file);
  assert.equal(m.id, "my-plugin");
  assert.equal(m.server, join(dir, "dist", "main.js"));
  assert.deepEqual(m.contributes, {});
});

test("manifest failures throw readable errors", () => {
  const cases: [string, RegExp][] = [
    [writeManifest({ id: "Bad_Id" }), /"id" must match/],
    [writeManifest({ protocolVersion: 2 }), /"protocolVersion" must be 1/],
    [writeManifest({ server: "./nope.js" }), /server entry not found/],
    [writeManifest({ permissions: ["fs", "root"] }), /unknown permission\(s\) "root"/],
    [writeManifest({ secretRefs: [1] }), /"secretRefs" must be an array of strings/],
    [writeManifest({}, "{not json"), /cannot read JSON/],
    [join(tmp, "missing.json"), /cannot read JSON/],
  ];
  for (const [file, re] of cases) assert.throws(() => loadManifest(file), re);
});

test("init: settings and secrets filtered to secretRefs, ready resolves active handle", async () => {
  const { handle } = await spawn();
  assert.equal(handle.state, "active");
  assert.deepEqual(await handle.callRpc("ping", { n: 1 }), {
    pong: { n: 1 },
    settings: { color: "blue" },
    secrets: { FX_KEY: "secret-k" },
  });
  assert.deepEqual(await handle.callRpc("env_state", null), { declared: null, unrelated: null }, "host env secrets must not leak to plugin processes");
  assert.deepEqual(await handle.callRpc("runner_read", { path: "a.txt" }, fakeRunner), { text: "hello a.txt", truncated: false });
  await assert.rejects(handle.callRpc("runner_read", { path: "a.txt" }), /runner and path required/);
  const { handle: noPerm } = await spawn({ permissions: ["fs"] });
  assert.deepEqual(await noPerm.callRpc("ping", null), { pong: null, settings: { color: "blue" }, secrets: {} });
  await assert.rejects(handle.callRpc("nope", null), /unknown rpc: nope/);
});

test("tool round-trip routes runner calls to the fake Runner and forwards progress", async () => {
  const { handle } = await spawn();
  const progress: unknown[] = [];
  const result = await handle.callTool(
    "read_upper",
    { path: "a.txt" },
    toolCtx,
    fakeRunner,
    (c) => progress.push(c),
    new AbortController().signal,
  );
  assert.deepEqual(result, { output: "HELLO A.TXT" });
  assert.deepEqual(progress, [{ type: "text", text: "reading a.txt" }]);
  await assert.rejects(
    handle.callTool("missing", {}, toolCtx, fakeRunner, () => {}, new AbortController().signal),
    /unknown tool: missing/,
  );
});

test("provider stream yields events in order, then completes", async () => {
  const { handle } = await spawn();
  assert.deepEqual(await handle.provider!.listModels(), [{ id: "fx/m1", provider: "fx", contextWindow: null }]);
  const events: ProviderEvent[] = [];
  for await (const ev of handle.provider!.stream({ model: "m1", messages: [], tools: [] })) events.push(ev);
  assert.deepEqual(events, [
    { type: "text", text: "model m1" },
    { type: "reasoning", text: "thinking" },
    { type: "done", finishReason: "stop", usage: null },
  ]);
});

test("provider tool_request keeps the stream open until the host answers through toolResult", async () => {
  const { handle } = await spawn();
  const events: ProviderEvent[] = [];
  for await (const ev of handle.provider!.stream({ model: "loop", messages: [], tools: [] })) {
    events.push(ev);
    if (ev.type === "tool_request") await handle.provider!.toolResult!(ev.id, { output: "OK", isError: false });
  }
  assert.deepEqual(events, [
    { type: "tool_request", id: "t1", name: "read_upper", arguments: '{"path":"a"}' },
    { type: "text", text: "got OK false" },
    { type: "done", finishReason: "stop", usage: null },
  ]);
});

test("cancel aborts the plugin-side signal and rejects the call", async () => {
  const { handle, logs } = await spawn();
  const ac = new AbortController();
  const call = handle.callTool("wait_abort", {}, toolCtx, fakeRunner, () => {}, ac.signal);
  // `call` is already on the wire; the cancel frame follows it in order.
  ac.abort();
  await assert.rejects(call, { name: "AbortError" });
  // The plugin observed the cancel and keeps serving.
  assert.deepEqual(await handle.callRpc("ping", 1), { pong: 1, settings: { color: "blue" }, secrets: { FX_KEY: "secret-k" } });
  assert.ok(logs.includes("info fixture aborted c1"), logs.join("\n"));
});

test("runner provider and memory backend proxies", async () => {
  const { handle } = await spawn();
  const connection: Connection = {
    id: "c1",
    kind: "ssh",
    name: "box",
    settings: { host: "h" },
    health: "unknown",
    lastCheckedAt: null,
    lastError: null,
  };
  const rp = handle.runnerProvider!;
  await rp.validateSettings("ssh", { host: "h" });
  await assert.rejects(rp.validateSettings("ssh", {}), /ssh: host is required/);
  assert.deepEqual(await rp.test(connection), { ok: true, latencyMs: 1, detail: "box" });
  const runner = rp.createRunner(connection);
  assert.equal(await runner.home(), "/home/box");
  assert.equal((await runner.exec("ls")).stdout, "ls");
  assert.equal(await runner.stat("x"), null);
  await runner.writeFile("x", "y");

  const mem = handle.memory!;
  assert.deepEqual(await mem.recall({ query: "q", scope: { projectTag: "project:p" }, maxTokens: 10 }), [
    { id: "m1", text: "recalled q", type: "world", tags: ["project:p"], date: null },
  ]);
  await mem.retain({ documentId: "s", content: "t", scope: { kind: "global" }, context: "c" });
  assert.deepEqual(await mem.invalidate(["a", "bad"], "why"), [{ id: "a", ok: true }, { id: "bad", ok: false, error: "why" }]);
  assert.equal(await mem.mentalModels("project:p"), "<mental_models>project:p</mental_models>");
  assert.equal(await mem.mentalModels(null), null);
  assert.equal(mem.scopeVersion, 1);
});

test("memory proxy refuses a backend that does not report the scope contract (an outdated build)", async () => {
  const { handle } = await spawn({}, undefined, { color: "unscoped" });
  const mem = handle.memory!;
  const outdated = /memory plugin fixture is outdated: it does not report Apollo's memory scope contract v1/;
  await assert.rejects(mem.recall({ query: "q", scope: { projectTag: "project:p" }, maxTokens: 10 }), outdated);
  await assert.rejects(mem.retain({ documentId: "s", content: "t", scope: { kind: "global" }, context: "c" }), outdated);
  await assert.rejects(mem.mentalModels(null), outdated);
  await assert.rejects(mem.invalidate(["a"], "why"), outdated);
});

test("crash isolation: a crashing plugin rejects in-flight calls without affecting others", async () => {
  const crashing = await spawn();
  const healthy = await spawn();
  const pendingTool = crashing.handle.callTool("wait_abort", {}, toolCtx, fakeRunner, () => {}, new AbortController().signal);
  await assert.rejects(crashing.handle.callRpc("crash", null), /exited \(code 3/);
  await assert.rejects(pendingTool, /exited \(code 3/);
  assert.deepEqual(crashing.exits, [3]);
  assert.equal(crashing.handle.state, "error");
  assert.match(crashing.handle.error ?? "", /code 3/);
  await assert.rejects(crashing.handle.callRpc("ping", null), /is error/);
  assert.equal(((await healthy.handle.callRpc("ping", 2)) as { pong: number }).pong, 2);
});

test("stop shuts the plugin down without reporting an unexpected exit", async () => {
  const { handle, exits } = await spawn();
  await handle.stop();
  assert.equal(handle.state, "disabled");
  await assert.rejects(handle.callRpc("ping", null), /is disabled/);
  assert.deepEqual(exits, []);
});

test("spawn timeout rejects and kills a plugin that never sends ready", async () => {
  // Real (shortened) ready timer: exercises the actual kill-on-timeout path against a live process.
  const started = Date.now();
  await assert.rejects(spawn({ server: join(fixtures, "silent.js") }, 300), /did not become ready within 300 ms/);
  assert.ok(Date.now() - started < 5_000);
});

// ---------- ctx.threads over IPC (permission "agent") ----------

/** A core-side threads host that records calls; only "t-home" may be subscribed to. */
function fakeThreads() {
  const calls: unknown[][] = [];
  const state = {
    emit: null as ((r: ThreadReply) => void) | null,
    unsubscribed: 0,
    approvals: null as { requested(a: ThreadApproval): void; resolved(r: ThreadApprovalResolved): void } | null,
    unwatched: 0,
  };
  const host: PluginThreadsHost = {
    ensure: async (pluginId, key, opts) => (calls.push(["ensure", pluginId, key, opts]), { threadId: `t-${key}` }),
    prompt: async (pluginId, threadId, input) => (calls.push(["prompt", pluginId, threadId, input]), { text: `re: ${input.text}`, turnId: "u1", steered: false }),
    subscribe: async (pluginId, threadId, cb) => {
      calls.push(["subscribe", pluginId, threadId]);
      if (threadId !== "t-home") throw new Error(`plugin ${pluginId} does not own thread ${threadId}`);
      state.emit = cb;
      return () => {
        state.emit = null;
        state.unsubscribed++;
      };
    },
    watchApprovals: async (pluginId, threadId, on) => {
      calls.push(["watchApprovals", pluginId, threadId]);
      if (threadId !== "t-home") throw new Error(`plugin ${pluginId} does not own thread ${threadId}`);
      state.approvals = on;
      return () => {
        state.approvals = null;
        state.unwatched++;
      };
    },
    resolveApproval: async (pluginId, threadId, requestId, decision) => {
      calls.push(["resolveApproval", pluginId, threadId, requestId, decision]);
      if (requestId !== "r1") throw new Error("approval already resolved or expired");
    },
  };
  return { host, calls, state };
}

async function spawnThreads(permissions: string[], threads: PluginThreadsHost): Promise<PluginHandle> {
  const handle = await spawnPlugin({
    manifestPath: writeManifest({ id: "threads-fx", server: join(fixtures, "threads.js"), permissions, contributes: {} }),
    settings: {},
    env: process.env,
    log: () => {},
    onExit: () => {},
    threads: () => threads,
  });
  handles.push(handle);
  return handle;
}

test("threads: the agent permission is known; without it every ctx.threads call is refused by the host", async () => {
  const dir = join(tmp, "agent-perm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "main.js"), "");
  writeFileSync(join(dir, "apollo.plugin.json"), JSON.stringify({ id: "a", version: "1", protocolVersion: 1, server: "./main.js", permissions: ["agent"] }));
  assert.deepEqual(loadManifest(join(dir, "apollo.plugin.json")).permissions, ["agent"]);

  const { host, calls } = fakeThreads();
  const handle = await spawnThreads(["network"], host);
  await assert.rejects(handle.callRpc("ensure", { key: "home", title: "Inbox" }), /needs the "agent" permission/);
  await assert.rejects(handle.callRpc("prompt", { threadId: "t-home", text: "hi", source: "imessage" }), /needs the "agent" permission/);
  await assert.rejects(handle.callRpc("watch", { threadId: "t-home" }), /needs the "agent" permission/);
  assert.deepEqual(calls, [], "the core threads host never saw a call");
});

test("threads: ensure and prompt reach the core host tagged with the plugin id; calls inside activate are refused", async () => {
  const { host, calls } = fakeThreads();
  const handle = await spawnThreads(["agent"], host);
  assert.match(String(await handle.callRpc("activate_error", null)), /not available during activate/);
  assert.deepEqual(await handle.callRpc("ensure", { key: "home", title: "Inbox", pinned: true }), { threadId: "t-home" });
  assert.deepEqual(await handle.callRpc("prompt", { threadId: "t-home", text: "hi", source: "imessage" }), { text: "re: hi", turnId: "u1", steered: false });
  assert.deepEqual(calls, [
    ["ensure", "threads-fx", "home", { title: "Inbox", pinned: true }],
    ["prompt", "threads-fx", "t-home", { text: "hi", source: "imessage" }],
  ]);
});

test("threads: onReply delivers reply frames until unsubscribed; a refused subscription rejects its ready", async () => {
  const { host, state } = fakeThreads();
  const handle = await spawnThreads(["agent"], host);
  await assert.rejects(handle.callRpc("watch", { threadId: "t-other" }), /does not own thread t-other/);
  await handle.callRpc("watch", { threadId: "t-home" });
  state.emit!({ text: "hello", turnId: "u1", origin: "app" });
  state.emit!({ text: "again", turnId: "u2", origin: "plugin" });
  assert.deepEqual(await handle.callRpc("replies", { threadId: "t-home" }), [
    { text: "hello", turnId: "u1", origin: "app" },
    { text: "again", turnId: "u2", origin: "plugin" },
  ]);
  await handle.callRpc("unwatch", { threadId: "t-home" });
  for (let i = 0; i < 100 && state.unsubscribed === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.unsubscribed, 1, "the host dropped the core subscription");
  assert.equal(state.emit, null);
  assert.equal((await handle.callRpc("replies", { threadId: "t-home" }) as unknown[]).length, 2, "nothing after unsubscribe");
});

test("threads: onApproval delivers approval frames until unsubscribed; resolveApproval reaches the core host tagged with the plugin id", async () => {
  const { host, state, calls } = fakeThreads();
  const refused = await spawnThreads(["network"], host);
  await assert.rejects(refused.callRpc("watchApprovals", { threadId: "t-home" }), /needs the "agent" permission/);
  await assert.rejects(refused.callRpc("resolveApproval", { threadId: "t-home", requestId: "r1", decision: "allow_once" }), /needs the "agent" permission/);
  assert.deepEqual(calls, [], "refused before the core host");

  const handle = await spawnThreads(["agent"], host);
  await assert.rejects(handle.callRpc("watchApprovals", { threadId: "t-other" }), /does not own thread t-other/);
  await handle.callRpc("watchApprovals", { threadId: "t-home" });
  const ask: ThreadApproval = { requestId: "r1", turnId: "u1", title: "$ git push", tool: "bash", exactAction: "git push", expiresAt: "2026-10-12T00:30:00.000Z", origin: "plugin" };
  state.approvals!.requested(ask);
  state.approvals!.resolved({ requestId: "r1", decision: "deny" });
  for (let i = 0; i < 100 && ((await handle.callRpc("approvals", { threadId: "t-home" })) as unknown[]).length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await handle.callRpc("approvals", { threadId: "t-home" }), [ask, { requestId: "r1", decision: "deny" }]);

  await handle.callRpc("resolveApproval", { threadId: "t-home", requestId: "r1", decision: "allow_once" });
  await assert.rejects(handle.callRpc("resolveApproval", { threadId: "t-home", requestId: "r2", decision: "deny" }), /already resolved or expired/);
  assert.deepEqual(calls.filter((c) => c[0] === "resolveApproval"), [
    ["resolveApproval", "threads-fx", "t-home", "r1", "allow_once"],
    ["resolveApproval", "threads-fx", "t-home", "r2", "deny"],
  ]);

  await handle.callRpc("unwatchApprovals", { threadId: "t-home" });
  for (let i = 0; i < 100 && state.unwatched === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.unwatched, 1, "the host dropped the core subscription");
  assert.equal(state.approvals, null);
});

// ---------- ctx.plugins over IPC (permission "plugins") ----------

async function spawnCaller(permissions: string[], host: PluginCallsHost | null): Promise<PluginHandle> {
  const handle = await spawnPlugin({
    manifestPath: writeManifest({ id: "caller-fx", server: join(fixtures, "plugins.js"), permissions, contributes: {} }),
    settings: {},
    env: process.env,
    log: () => {},
    onExit: () => {},
    plugins: () => host,
  });
  handles.push(handle);
  return handle;
}

test("plugins: without the plugins permission ctx.plugins.call is refused before the core sees it", async () => {
  const calls: unknown[][] = [];
  const handle = await spawnCaller(["network"], { call: async (...a) => (calls.push(a), null) });
  await assert.rejects(handle.callRpc("ask", { pluginId: "assistant", method: "voice/turn", params: { text: "hi" } }), /needs the "plugins" permission/);
  assert.deepEqual(calls, []);
});

test("plugins: a call reaches the core tagged with the caller id and resolves with the target's answer; errors come back", async () => {
  const calls: unknown[][] = [];
  const host: PluginCallsHost = {
    call: async (from, pluginId, method, params) => {
      calls.push([from, pluginId, method, params]);
      if (method !== "voice/turn") throw new Error(`plugin ${pluginId} does not export ${method}`);
      return { text: `re: ${(params as { text: string }).text}` };
    },
  };
  const handle = await spawnCaller(["plugins"], host);
  assert.deepEqual(await handle.callRpc("ask", { pluginId: "assistant", method: "voice/turn", params: { text: "hi" } }), { text: "re: hi" });
  await assert.rejects(handle.callRpc("ask", { pluginId: "assistant", method: "setup/save", params: {} }), /does not export setup\/save/);
  assert.deepEqual(calls, [
    ["caller-fx", "assistant", "voice/turn", { text: "hi" }],
    ["caller-fx", "assistant", "setup/save", {}],
  ]);
  const bare = await spawnCaller(["plugins"], null);
  await assert.rejects(bare.callRpc("ask", { pluginId: "assistant", method: "voice/turn", params: {} }), /not available on this core/);
});

test("plugins trust the core's CA store: SSL_CERT_FILE and --use-openssl-ca pass on, NODE_OPTIONS itself never does", async () => {
  const start = (env: NodeJS.ProcessEnv) => spawnPlugin({ manifestPath: writeManifest({}), settings: {}, env, log: () => {}, onExit: () => {} });
  const on = await start({ ...process.env, NODE_OPTIONS: "--use-openssl-ca --require ./not-loaded.js", SSL_CERT_FILE: "/fixed/cacert.pem" });
  handles.push(on);
  assert.deepEqual(await on.callRpc("ca_state", null), { certFile: "/fixed/cacert.pem", nodeOptions: null, openSslCa: !process.versions.electron });
  const { NODE_OPTIONS: _n, SSL_CERT_FILE: _c, ...plain } = process.env;
  const off = await start(plain);
  handles.push(off);
  // A host started with the flag itself still passes it on.
  assert.deepEqual(await off.callRpc("ca_state", null), { certFile: null, nodeOptions: null, openSslCa: !process.versions.electron && process.execArgv.includes("--use-openssl-ca") });
});

test("provider toolResult receipts cross the wire; a plugin without receipts or with a malformed one reads as none", async () => {
  const { handle } = await spawn();
  const receipts: unknown[] = [];
  for await (const ev of handle.provider!.stream({ model: "loop", messages: [], tools: [] }))
    if (ev.type === "tool_request") receipts.push(await handle.provider!.toolResult!(ev.id, { output: "OK", isError: false }));
  assert.deepEqual(receipts, [{ delivered: true }]);
  assert.deepEqual(await handle.provider!.toolResult!("t1", { output: "again", isError: false }), { delivered: false }, "no call waits any more");
  // Never inferred: no reply and a reply that is not a boolean receipt are both "no receipt", not delivered.
  assert.equal(await handle.provider!.toolResult!("legacy", { output: "x", isError: false }), undefined);
  assert.equal(await handle.provider!.toolResult!("malformed", { output: "x", isError: false }), undefined);
});
