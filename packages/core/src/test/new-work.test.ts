// Where new work defaults for a client: the desktop app's reported hostname matched to one configured connection's
// probed hostname. A UI default only: no chat moves, no prompt changes, browsers and phones stay unknown.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult, PluginHandle, Runner } from "@apollo/plugin-sdk";
import type { ClientInfo_v1, Connection, Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { ClientRegistry, DeviceContext } from "../devices.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const at = new Date().toISOString();
const conn = (id: string, name: string, kind: "local" | "ssh" = "ssh"): Connection =>
  ({ id, kind, name, settings: kind === "ssh" ? { host: id, user: "alex", shell: "powershell" } : {}, health: "ok", lastCheckedAt: null, lastError: null }) as Connection;
const LOCAL = conn("local", "This Mac", "local");
const PC = conn("pc", "Windows PC");
const PC_AGAIN = conn("pc-sh", "Windows PC (sh)");
const BOX = conn("box", "Build box");
const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false });

/** Each ssh connection answers the identity probe with its own host; `null` fails it. Every command is logged. */
function setup(conns: Connection[], hosts: Record<string, string | null>) {
  const log: string[] = [];
  const clients = new ClientRegistry();
  const threads = new Map<string, Thread>();
  const devices = new DeviceContext({
    clients,
    connection: (id) => conns.find((c) => c.id === id) ?? null,
    connections: () => conns,
    runner: (c) =>
      ({
        exec: async (command: string) => {
          log.push(`${c.id}: ${command}`);
          const host = hosts[c.id];
          if (!host) return { exitCode: 255, stdout: "", stderr: "ssh: connect to host pc port 22: Connection refused", truncated: false, timedOut: false };
          return host.includes("|") ? ok(host.replace(/\|/g, "\n")) : ok(`${host}\r\nD:\\Users\\alex\\Downloads\r\nwindows`);
        },
      }) as unknown as Runner,
    getThread: (id) => threads.get(id) ?? null,
    coreHost: { hostname: "Studio-Mac.local", os: "macos", downloads: "/nonexistent/Downloads" },
    contextWaitMs: 50,
  });
  const session = (info: unknown) => {
    const id = clients.open(false);
    clients.hello(id, info);
    return id;
  };
  return { clients, devices, threads, log, session };
}
const WORKPC: ClientInfo_v1 = { app: "desktop", os: "windows", hostname: "WORKPC", version: "1.0" };

test("the Windows desktop app defaults new work to the one connection whose own check returned its hostname", async () => {
  const { clients, session } = setup([LOCAL, PC], { pc: "WORKPC" });
  assert.deepEqual(await clients.newWork(session(WORKPC)), { status: "matched", hostname: "WORKPC", connectionId: "pc", connectionName: "Windows PC" });
  // Hostnames compare by first label, case-insensitively.
  assert.equal((await clients.newWork(session({ ...WORKPC, hostname: "workpc.tailnet.example.com" }))).status, "matched");
});

test("the desktop app on the core's own Mac defaults to the local connection", async () => {
  const { clients, session } = setup([LOCAL, PC], { pc: "WORKPC" });
  assert.deepEqual(await clients.newWork(session({ app: "desktop", os: "macos", hostname: "Studio-Mac" })), {
    status: "matched", hostname: "Studio-Mac", connectionId: "local", connectionName: "This Mac",
  });
});

test("several connections reaching the app's machine are reported, not picked", async () => {
  const { clients, session } = setup([LOCAL, PC, PC_AGAIN], { pc: "WORKPC", "pc-sh": "WORKPC" });
  assert.deepEqual(await clients.newWork(session(WORKPC)), {
    status: "ambiguous", hostname: "WORKPC", connections: [{ id: "pc", name: "Windows PC" }, { id: "pc-sh", name: "Windows PC (sh)" }],
  });
});

test("an unreachable or absent machine is reported as unmatched, never replaced by the core's Mac", async () => {
  const down = setup([LOCAL, PC], { pc: null });
  const r = await down.clients.newWork(down.session(WORKPC));
  assert.equal(r.status, "unmatched");
  assert.ok(r.status === "unmatched" && r.unverified.length === 1 && r.unverified[0]!.id === "pc" && /Connection refused/.test(r.unverified[0]!.error), JSON.stringify(r));

  const absent = setup([LOCAL, BOX], { box: "buildbox|/home/alex/Downloads|Linux" });
  assert.deepEqual(await absent.clients.newWork(absent.session(WORKPC)), { status: "unmatched", hostname: "WORKPC", unverified: [] });

  // Same name, different OS: not the same machine.
  const other = setup([LOCAL, BOX], { box: "WORKPC|/home/alex/Downloads|Linux" });
  assert.equal((await other.clients.newWork(other.session(WORKPC))).status, "unmatched");
});

test("a browser, the iPhone app, an older desktop and an unknown client stay unknown, and nothing is probed for them", async () => {
  const { clients, session, log } = setup([LOCAL, PC], { pc: "WORKPC" });
  // A browser claiming a hostname has the claim dropped at hello.
  assert.deepEqual(await clients.newWork(session({ app: "web", hostname: "WORKPC" })), { status: "unknown", app: "web" });
  assert.deepEqual(await clients.newWork(session({ app: "ios", hostname: "WORKPC" })), { status: "unknown", app: "ios" });
  assert.deepEqual(await clients.newWork(session({ app: "desktop", os: "windows" })), { status: "unknown", app: "desktop" });
  assert.deepEqual(await clients.newWork(session(undefined)), { status: "unknown", app: "unknown" });
  assert.deepEqual(log, []);
});

test("asking where new work goes changes no chat and no device prompt", async () => {
  const { clients, devices, threads, session } = setup([LOCAL, PC], { pc: "WORKPC" });
  const chat: Thread = { id: "mac-chat", title: "t", projectRoot: "/Users/alex/work", projectLabel: null, connectionId: "local", model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  threads.set(chat.id, { ...chat });
  const desktop = session(WORKPC);
  clients.activity(desktop, chat.id);
  const before = (await devices.turn(threads.get(chat.id)!)).prompt;
  assert.equal((await clients.newWork(desktop)).status, "matched");
  assert.deepEqual(threads.get(chat.id), chat, "the existing chat keeps its connection and paths");
  assert.equal((await devices.turn(threads.get(chat.id)!)).prompt, before, "the device prompt does not change");
  assert.doesNotMatch(before, /newWork|new work/i);
});

test("over the wire: client/newWork is owner-only, answers from the caller's own hello, and appends no event", { timeout: 10000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-new-work-"));
  const store = new Store(join(home, "apollo.db"));
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: { listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }], async *stream() { yield { type: "done", finishReason: "stop", usage: null }; } },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const clients = new ClientRegistry();
  // The core's machine is called WORKPC here, so the local connection is the Windows app's machine without any ssh.
  new DeviceContext({
    clients,
    connection: (id) => store.listConnections().find((c) => c.id === id) ?? null,
    connections: () => store.listConnections(),
    runner: () => { throw new Error("no runner"); },
    getThread: (id) => store.getThread(id) ?? null,
    coreHost: { hostname: "WORKPC", os: "windows", downloads: "C:\\Users\\alex\\Downloads" },
  });
  const agent = new Agent({ store, plugins, runnerFor: () => ({}) as Runner });
  const server = await startServer({ store, plugins, connections, agent, attachments: new AttachmentStore(home, store.db), config: loadConfig(home), serverVersion: "test", home, clients }, "127.0.0.1", 0);
  const sockets: WebSocket[] = [];
  const open = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
    sockets.push(ws);
    await once(ws, "open");
    let id = 0;
    const waiting = new Map<number, (m: any) => void>();
    ws.on("message", (d) => { const m = JSON.parse(String(d)); if (typeof m.id === "number") waiting.get(m.id)?.(m); });
    return (method: string, params?: unknown) => new Promise<any>((resolve) => { const n = ++id; waiting.set(n, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params })); });
  };
  try {
    const desktop = await open();
    assert.equal((await desktop("client/newWork", {})).error?.data?.code, "unauthorized", "not the owner before hello");
    await desktop("hello", { protocolVersion: 1, client: WORKPC });
    const local = store.listConnections()[0]!;
    const { thread } = (await desktop("thread/create", { connectionId: local.id, projectRoot: null })).result;
    const seq = store.seq();
    assert.deepEqual((await desktop("client/newWork", {})).result.target, { status: "matched", hostname: "WORKPC", connectionId: local.id, connectionName: local.name });

    const browser = await open();
    await browser("hello", { protocolVersion: 1, client: { app: "web" } });
    // Params cannot speak for another machine: only this session's hello counts.
    assert.deepEqual((await browser("client/newWork", { hostname: "WORKPC", app: "desktop" })).result.target, { status: "unknown", app: "web" });

    const elsewhere = await open();
    await elsewhere("hello", { protocolVersion: 1, client: { app: "desktop", os: "windows", hostname: "LAPTOP" } });
    assert.deepEqual((await elsewhere("client/newWork", {})).result.target, { status: "unmatched", hostname: "LAPTOP", unverified: [] });

    assert.equal(store.seq(), seq, "no event was appended");
    const after = store.getThread(thread.id)!;
    assert.deepEqual([after.connectionId, after.projectRoot, after.updatedAt], [thread.connectionId, thread.projectRoot, thread.updatedAt], "the existing chat is unchanged");
  } finally {
    for (const ws of sockets) ws.close();
    await agent.shutdown();
    await server.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
