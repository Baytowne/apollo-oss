import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult, PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Connection, Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import type { DeviceDeps } from "../devices.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { candidateName, ClientRegistry, clientInfo, DeviceContext, errorLine, ownerClock, regDownloads, safeFileName, sameHost, validTimeZone } from "../devices.js";
import { PluginThreads } from "../plugin-threads.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const at = new Date().toISOString();
const sys = (r: ProviderRequest) => { const m = r.messages[0]; return m?.role === "system" && typeof m.content === "string" ? m.content : ""; };
const LOCAL: Connection = { id: "local", kind: "local", name: "This Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null } as Connection;
const PC: Connection = { id: "pc", kind: "ssh", name: "Windows PC", settings: { host: "198.51.100.58", user: "alex", shell: "powershell" }, health: "ok", lastCheckedAt: null, lastError: null } as Connection;
const thread = (id: string, connectionId: string, extra: Partial<Thread> = {}): Thread => ({
  id, title: id, projectRoot: "D:\\Projects\\Apollo", projectLabel: null, connectionId, model: "fake/one", thinking: "high", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra,
});

/** A Windows runner double: answers the probe like WORKPC does, records every command. */
function pcRunner(log: string[], probe: Partial<ExecResult> = {}): Runner {
  return {
    exec: async (command: string) => {
      log.push(command);
      if (command.includes("GetHostName")) return { exitCode: 0, stdout: "WORKPC\r\nD:\\Users\\alex\\Downloads\r\nwindows", stderr: "", truncated: false, timedOut: false, ...probe };
      return { exitCode: 0, stdout: "D:\\Users\\alex\\Downloads\\report (1).md\r\n42", stderr: "", truncated: false, timedOut: false };
    },
  } as unknown as Runner;
}

function setup(opts: { downloads?: string; probe?: Partial<ExecResult>; runner?: (c: Connection) => Runner; guard?: DeviceDeps["guard"]; contextWaitMs?: number } = {}) {
  let clock = Date.parse("2026-10-22T10:00:00Z");
  const clients = new ClientRegistry(() => new Date(clock));
  const threads = new Map<string, Thread>();
  const log: string[] = [];
  const conns = [LOCAL, PC];
  const devices = new DeviceContext({
    clients,
    connection: (id) => conns.find((c) => c.id === id) ?? null,
    connections: () => conns,
    runner: opts.runner ?? ((c) => (c.kind === "ssh" ? pcRunner(log, opts.probe) : (null as unknown as Runner))),
    getThread: (id) => threads.get(id) ?? null,
    guard: opts.guard,
    coreHost: { hostname: "Studio-Mac", os: "macos", downloads: opts.downloads ?? "/nonexistent/Downloads" },
    now: () => clock,
    contextWaitMs: opts.contextWaitMs,
  });
  const add = (t: Thread) => (threads.set(t.id, t), t);
  const advance = (ms: number) => { clock += ms; };
  return { clients, devices, add, log, advance };
}

test("clientInfo keeps only what each client can know; a web client's machine claims are dropped", () => {
  assert.deepEqual(clientInfo({ app: "web", os: "windows", hostname: "WORKPC" }), { app: "web" });
  assert.deepEqual(clientInfo({ app: "ios", os: "windows", hostname: "WORKPC", version: "1.4" }), { app: "ios", os: "ios", version: "1.4" });
  assert.deepEqual(clientInfo({ app: "desktop", os: "windows", hostname: "WORKPC", version: "0.9.0" }), { app: "desktop", os: "windows", hostname: "WORKPC", version: "0.9.0" });
  assert.deepEqual(clientInfo({ app: "desktop", os: "ios", hostname: "bad host; rm -rf /" }), { app: "desktop" });
  assert.equal(clientInfo({ app: "android" }), null);
  assert.equal(clientInfo("desktop"), null);
  assert.equal(clientInfo(undefined), null);
  assert.ok(sameHost("WORKPC", "workpc.local"));
  assert.ok(!sameHost("WORKPC", null));
  assert.ok(!sameHost("WORKPC", "WORKPC2"));
});

test("the terminal client is a native client: its machine decides save_to_device, mismatch and new work like the desktop app", async () => {
  assert.deepEqual(clientInfo({ app: "cli", os: "windows", hostname: "WORKPC", version: "0.2.0", timeZone: "America/Chicago" }), { app: "cli", os: "windows", hostname: "WORKPC", version: "0.2.0", timeZone: "America/Chicago" });
  assert.deepEqual(clientInfo({ app: "cli", os: "ios", hostname: "bad host" }), { app: "cli" });
  const f = setup();
  const t = f.add(thread("t", "pc"));
  const cli = f.clients.open(false); f.clients.hello(cli, { app: "cli", os: "windows", hostname: "WORKPC", timeZone: "America/Chicago" });
  f.clients.activity(cli, t.id);
  const r = await f.devices.turn(t);
  assert.match(r.prompt, /Viewing device \(the owner's client\): Apollo terminal client on Windows, host WORKPC \(reported by the client\)/);
  assert.equal(r.saveOffered, true);
  assert.match(r.prompt, /the terminal client reports host WORKPC/);
  assert.match(f.devices.clock(t), /from the terminal client/);
  assert.deepEqual(await f.devices.newWork({ app: "cli", os: "windows", hostname: "workpc" }), { status: "matched", hostname: "workpc", connectionId: "pc", connectionName: "Windows PC" });

  // A reconnect keeps the viewer; a desktop app on the same host does not stand in for a terminal client.
  f.clients.close(cli);
  const desktop = f.clients.open(false); f.clients.hello(desktop, { app: "desktop", os: "windows", hostname: "WORKPC" });
  assert.equal(f.devices.saveTarget(t), null, "the disconnected terminal client is not replaced by another app");
  const back = f.clients.open(false); f.clients.hello(back, { app: "cli", os: "windows", hostname: "WORKPC" });
  assert.ok(f.devices.saveTarget(t));

  const elsewhere = f.clients.open(false); f.clients.hello(elsewhere, { app: "cli", os: "macos", hostname: "Studio-Mac" });
  f.clients.activity(elsewhere, t.id);
  const m = await f.devices.turn(t);
  assert.equal(m.saveOffered, false);
  assert.match(m.prompt, /Device mismatch: the owner is using the terminal client on Studio-Mac, but this conversation's tools run on WORKPC/);
});

test("several clients: each thread's viewer is the session that last messaged it; other clients stay out of the prompt", async () => {
  const f = setup();
  const t1 = f.add(thread("t1", "pc"));
  const t2 = f.add(thread("t2", "pc"));
  const phone = f.clients.open(false); f.clients.hello(phone, { app: "ios", os: "ios" });
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  const browser = f.clients.open(false); f.clients.hello(browser, { app: "web", hostname: "WORKPC" });
  f.clients.activity(phone, "t1");
  f.clients.activity(pcApp, "t2");

  const c1 = await f.devices.context(t1);
  assert.match(c1, /Viewing device \(the owner's client\): native iPhone app/);
  assert.doesNotMatch(c1, /Other clients|WORKPC \(reported/, "other connected clients change too often for a cached system prompt");
  assert.match(c1, /Device mismatch: the owner is using the iPhone app, but this conversation's tools run on WORKPC/);
  assert.equal(f.devices.saveTarget(t1), null);

  const c2 = await f.devices.context(t2);
  assert.match(c2, /Viewing device \(the owner's client\): Apollo desktop app on Windows, host WORKPC \(reported by the app\)/);
  assert.match(c2, /Execution connection .*"Windows PC" \(ssh, PowerShell; host WORKPC, Windows, returned by a command run through it\)/);
  assert.match(c2, /Core host .*Studio-Mac \(macOS\)/);
  assert.doesNotMatch(c2, /Device mismatch/);
  assert.equal(f.devices.saveTarget(t2)?.downloads, "D:\\Users\\alex\\Downloads", "the moved Downloads folder from Shell Folders");
  assert.equal(f.log.filter((c) => c.includes("GetHostName")).length, 1, "the probe result is cached");

  // The browser claimed WORKPC, but sends a message: its hostname was never kept, so nothing is saved for it.
  f.clients.activity(browser, "t2");
  const c3 = await f.devices.context(t2);
  assert.match(c3, /web app in a browser \(machine unknown\)/);
  assert.doesNotMatch(c3, /Device mismatch/, "a browser may well be on WORKPC: only a known contrary device is a mismatch");
  assert.match(c3, /save_to_device is not offered/);
  assert.equal(f.devices.saveTarget(t2), null);
  assert.match(c3, /user agent is not evidence/);

  const listed = f.clients.list(browser);
  assert.equal(listed.length, 3);
  assert.deepEqual(listed.find((c) => c.self)?.app, "web");
});

test("no client yet: the viewing device is unknown and nothing is offered", async () => {
  const f = setup();
  const t = f.add(thread("t", "pc"));
  const c = await f.devices.context(t);
  assert.match(c, /Viewing device \(the owner's client\): unconfirmed: no client has sent this conversation a message/);
  assert.doesNotMatch(c, /Device mismatch/);
  assert.match(c, /When work is on another of the owner's connections \("This Mac" \(local\)\), do it there yourself: pass that connection's name as `connection`/);
  assert.doesNotMatch(c, /Do not wrap them in ssh|suggest a chat on that machine's connection/);
  assert.match(c, /call `workspace` with the connection name and project folder/);
  assert.doesNotMatch(c, /Only the owner changes a chat's connection|never switch it/);
  assert.equal(f.devices.saveTarget(t), null);
});

test("a client active only in another chat does not stand in for this one: unconfirmed, nothing is saved", async () => {
  const f = setup();
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(pcApp, "elsewhere");
  const t = f.add(thread("t", "pc"));
  const c = await f.devices.context(t);
  assert.match(c, /Viewing device \(the owner's client\): unconfirmed: no client has sent this conversation a message/);
  assert.doesNotMatch(c, /desktop app on Windows|Device mismatch/);
  assert.equal(f.devices.saveTarget(t), null);
});

test("a subagent inherits its root conversation's viewer, and a disconnected viewer stops save_to_device", async () => {
  const f = setup();
  const root = f.add(thread("root", "pc"));
  const mid = f.add(thread("mid", "pc", { parentThreadId: "root", lineageKind: "subagent" }));
  const leaf = f.add(thread("leaf", "pc", { parentThreadId: "mid", lineageKind: "subagent" }));
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "workpc" });
  f.clients.activity(pcApp, root.id);
  await f.devices.context(leaf);
  assert.ok(f.devices.saveTarget(leaf));
  assert.ok(f.devices.saveTarget(mid));
  f.clients.close(pcApp);
  assert.equal(f.devices.saveTarget(leaf), null);
  const after = await f.devices.turn(leaf);
  assert.equal(after.saveOffered, false);
  assert.doesNotMatch(after.prompt, /disconnected|connected now/, "connection state is not prompt text");
  // The same app reconnecting (a dropped socket in a long turn) is still the owner's device, before any new message.
  const again = f.clients.open(false); f.clients.hello(again, { app: "desktop", os: "windows", hostname: "WORKPC" });
  assert.ok(f.devices.saveTarget(leaf));
});

test("the device block is byte-identical across turns: clock, other clients, reconnects and probe refreshes", async () => {
  const f = setup();
  const t = f.add(thread("t", "pc"));
  const first = f.clients.open(false); f.clients.hello(first, { app: "desktop", os: "windows", hostname: "WORKPC", version: "1.0" });
  f.clients.activity(first, t.id);
  const a = await f.devices.turn(t);
  assert.equal(a.saveOffered, true);
  assert.doesNotMatch(a.prompt, /2026-10-22|T10:00/, "no timestamps");

  f.advance(3 * 60_000);
  f.clients.activity(first, t.id);
  const phone = f.clients.open(false); f.clients.hello(phone, { app: "ios" });
  const updater = f.clients.open(false); f.clients.hello(updater, {});
  assert.deepEqual(await f.devices.turn(t), a, "a later message, a phone and the updater's hello socket change nothing");

  // The laptop sleeps and reconnects: a new session with the same app sends the next message.
  f.clients.close(first);
  const again = f.clients.open(false); f.clients.hello(again, { app: "desktop", os: "windows", hostname: "WORKPC", version: "1.0" });
  f.advance(60_000);
  f.clients.activity(again, t.id);
  assert.deepEqual(await f.devices.turn(t), a, "reconnect");

  // Past the probe TTL: the cached facts answer at once while a refresh runs; a failed refresh keeps them.
  const probes = () => f.log.filter((c) => c.includes("GetHostName")).length;
  f.advance(11 * 60_000);
  assert.deepEqual(await f.devices.turn(t), a, "expired facts are still used during the refresh");
  await new Promise((r) => setImmediate(r));
  assert.equal(probes(), 2, "one background refresh");
});

test("a failed refresh keeps the last good identity; a slow refresh never shows 'still running' over known facts", async () => {
  let mode: "ok" | "fail" | "slow" = "ok";
  let release: () => void = () => {};
  const runner = { exec: async (command: string) => {
    if (!command.includes("GetHostName")) return { exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false };
    if (mode === "fail") return { exitCode: 255, stdout: "", stderr: "ssh: connect to host 198.51.100.58 port 22: Operation timed out", truncated: false, timedOut: false };
    if (mode === "slow") await new Promise<void>((r) => (release = r));
    return { exitCode: 0, stdout: "WORKPC\r\nD:\\Users\\alex\\Downloads\r\nwindows", stderr: "", truncated: false, timedOut: false };
  } } as unknown as Runner;
  const f = setup({ runner: () => runner, contextWaitMs: 20 });
  const t = f.add(thread("t", "pc"));
  const app = f.clients.open(false); f.clients.hello(app, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(app, t.id);
  const good = await f.devices.turn(t);
  assert.match(good.prompt, /host WORKPC, Windows, returned by a command/);
  mode = "fail";
  f.advance(11 * 60_000);
  await f.devices.turn(t);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await f.devices.turn(t), good, "the failure did not replace the good facts");
  mode = "slow";
  f.advance(11 * 60_000);
  assert.deepEqual(await f.devices.turn(t), good);
  release();

  // With no good facts yet, a slow first check reports itself, then a failure is reported as unverified.
  const g = setup({ runner: () => runner, contextWaitMs: 20 });
  const u = g.add(thread("u", "pc"));
  mode = "slow";
  assert.match((await g.devices.turn(u)).prompt, /identity unverified: the check is still running/);
  mode = "fail";
  release();
});

test("forks are their own owner chat: a fork nobody messaged is unconfirmed, and a fork's subagents use the fork's sender", async () => {
  const f = setup();
  const source = f.add(thread("source", "pc"));
  const fork = f.add(thread("fork", "pc", { parentThreadId: "source", lineageKind: "fork" }));
  const forkChild = f.add(thread("forkChild", "pc", { parentThreadId: "fork", lineageKind: "subagent" }));
  const sourceChild = f.add(thread("sourceChild", "pc", { parentThreadId: "source", lineageKind: "subagent" }));
  const vibe = f.add(thread("vibe", "pc", { parentThreadId: "source", vibeWorker: {} as Thread["vibeWorker"] }));
  const grandchild = f.add(thread("grandchild", "pc", { parentThreadId: "sourceChild", lineageKind: "subagent" }));
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(pcApp, source.id);
  await f.devices.turn(source);
  assert.ok(f.devices.saveTarget(sourceChild), "a subagent answers to its parent chat");
  assert.ok(f.devices.saveTarget(vibe), "so does a vibe worker");
  assert.equal(f.devices.saveTarget(fork), null, "the source chat's sender does not confirm the fork");
  assert.match((await f.devices.turn(fork)).prompt, /unconfirmed/);
  assert.equal(f.devices.saveTarget(forkChild), null);

  const phone = f.clients.open(false); f.clients.hello(phone, { app: "ios" });
  f.clients.activity(phone, fork.id);
  const child = await f.devices.turn(forkChild);
  assert.match(child.prompt, /native iPhone app/);
  assert.match(child.prompt, /Device mismatch: the owner is using the iPhone app/);
  assert.equal(child.saveOffered, false, "the fork's own device (iPhone), not the source chat's desktop");
  assert.ok(f.devices.saveTarget(source), "the source chat keeps its own viewer");

  // The owner typed into a subagent's thread from the phone: that subagent and its children use the nearest sender.
  f.clients.activity(phone, sourceChild.id);
  assert.match((await f.devices.turn(grandchild)).prompt, /native iPhone app/);
  assert.equal(f.devices.saveTarget(grandchild), null);
  assert.ok(f.devices.saveTarget(source));
});

test("a desktop app on a loopback socket that reports another hostname (an ssh tunnel) is not the core's machine", async () => {
  const f = setup();
  const t = f.add(thread("t", "local", { projectRoot: null }));
  const tunnel = f.clients.open(true); f.clients.hello(tunnel, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(tunnel, t.id);
  const r = await f.devices.turn(t);
  assert.equal(r.saveOffered, false);
  assert.match(r.prompt, /Device mismatch: the owner is using the desktop app on WORKPC, but this conversation's tools run on Studio-Mac/);
  const here = f.clients.open(true); f.clients.hello(here, { app: "desktop", os: "macos", hostname: "studio-mac.local" });
  f.clients.activity(here, t.id);
  assert.equal((await f.devices.turn(t)).saveOffered, true);
  const unnamed = f.clients.open(true); f.clients.hello(unnamed, { app: "desktop", os: "macos" });
  f.clients.activity(unnamed, t.id);
  assert.equal((await f.devices.turn(t)).saveOffered, true, "a desktop app without a hostname falls back to the loopback evidence");
});

test("a plugin's prompt clears the thread's sender, so a stale desktop client is not confirmed", { timeout: 5000 }, async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: { listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }], async *stream() { yield { type: "text", text: "ok" }; yield { type: "done", finishReason: "stop", usage: null }; } },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const clients = new ClientRegistry();
  const pt = new PluginThreads({
    store, agent, clients,
    create: async (title) => { const t = thread("owned", "local", { title, projectRoot: null }); store.appendEvent({ type: "thread/created", thread: t }); return t; },
  });
  try {
    const { threadId } = await pt.ensure("fx-plugin", "home", { title: "Inbox" });
    const desk = clients.open(false); clients.hello(desk, { app: "desktop", os: "macos", hostname: "Studio-Mac" });
    clients.activity(desk, threadId);
    assert.equal(clients.senderOf(threadId)?.info?.app, "desktop");
    await pt.prompt("fx-plugin", threadId, { text: "hi from a text", source: "imessage" });
    assert.equal(clients.senderOf(threadId), null);
  } finally {
    await agent.shutdown();
    store.close();
  }
});

test("a failed probe leaves the execution machine unverified and save_to_device off", async () => {
  const f = setup({ probe: { exitCode: 255, stdout: "", stderr: "ssh: connect to host 198.51.100.58 port 22: Operation timed out" } });
  const t = f.add(thread("t", "pc"));
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(pcApp, t.id);
  const c = await f.devices.context(t);
  assert.match(c, /identity unverified: ssh: connect to host/);
  assert.equal(f.devices.saveTarget(t), null);
  assert.equal((await f.devices.save(t, { path: "report.md" })).isError, true);
});

test("remote save quotes paths for PowerShell and refuses names with folders", async () => {
  const f = setup();
  const t = f.add(thread("t", "pc"));
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(pcApp, t.id);
  await f.devices.context(t);
  for (const name of ["..\\evil.md", "../evil.md", "C:evil", "con.txt", "a:b", "trail.", ""]) {
    const r = await f.devices.save(t, { path: "report.md", name });
    assert.equal(r.isError, true, name);
  }
  assert.equal((await f.devices.save(t, { path: "report.md", extra: 1 })).isError, true);
  const before = f.log.length;
  const r = await f.devices.save(t, { path: "out\\it's report.md" });
  assert.equal(r.isError, undefined, r.output);
  assert.match(r.output, /Saved D:\\Users\\alex\\Downloads\\report \(1\)\.md \(42 bytes\) on Windows PC/);
  const cmd = f.log.slice(before).join("\n");
  assert.ok(cmd.includes("-LiteralPath 'out\\it''s report.md'"), "single quotes doubled inside a literal");
  assert.ok(cmd.includes("$name = 'it''s report.md'"));
  assert.ok(cmd.includes("$dir = 'D:\\Users\\alex\\Downloads'"));
  assert.ok(cmd.includes("[IO.File]::Copy($item.FullName, $dst, $false)"), "never overwrites");
});

test("local save copies into Downloads with numbered names and never overwrites", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-devices-"));
  try {
    const downloads = join(dir, "Downloads");
    const f = setup({ downloads });
    const t = f.add(thread("t", "local", { projectRoot: dir }));
    writeFileSync(join(dir, "report.md"), "new");
    const loop = f.clients.open(true); f.clients.hello(loop, { app: "web" });
    f.clients.activity(loop, t.id);
    assert.match(await f.devices.context(t), /direct loopback socket/);
    assert.ok(f.devices.saveTarget(t));
    const first = await f.devices.save(t, { path: "report.md" });
    assert.equal(first.isError, undefined, first.output);
    writeFileSync(join(downloads, "report (1).md"), "keep me");
    const second = await f.devices.save(t, { path: join(dir, "report.md") });
    assert.match(second.output, /report \(2\)\.md/);
    assert.equal(readFileSync(join(downloads, "report (1).md"), "utf8"), "keep me");
    assert.deepEqual(readdirSync(downloads).sort(), ["report (1).md", "report (2).md", "report.md"]);
    assert.equal((await f.devices.save(t, { path: dir })).isError, true, "a folder is not a deliverable");

    // A remote (non-loopback) browser on a local connection is not the core's machine.
    const remote = f.clients.open(false); f.clients.hello(remote, { app: "web" });
    f.clients.activity(remote, t.id);
    assert.equal(f.devices.saveTarget(t), null);
    assert.match(await f.devices.context(t), /link it by absolute path/);
    // Nor is a loopback iPhone (a simulator or tunnel): it has no Downloads here.
    const phone = f.clients.open(true); f.clients.hello(phone, { app: "ios" });
    f.clients.activity(phone, t.id);
    assert.equal(f.devices.saveTarget(t), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local save vets the opened file, never writes through an existing link and leaves no partial file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-devices-"));
  try {
    const downloads = join(dir, "Downloads");
    mkdirSync(downloads);
    const opened: string[] = [];
    let refuse = false;
    const guard = {
      checkRead: async () => {},
      checkOpened: async (_h: unknown, p: string) => { opened.push(p); if (refuse) throw new Error(`${p} is an Apollo credential file; tools cannot read or write it`); },
    } as unknown as DeviceDeps["guard"];
    const f = setup({ downloads, guard });
    const t = f.add(thread("t", "local", { projectRoot: dir }));
    writeFileSync(join(dir, "report.md"), "new");
    writeFileSync(join(dir, "victim.txt"), "keep");
    symlinkSync(join(dir, "victim.txt"), join(downloads, "report.md"));
    const loop = f.clients.open(true); f.clients.hello(loop, { app: "web" });
    f.clients.activity(loop, t.id);
    await f.devices.turn(t);
    const r = await f.devices.save(t, { path: "report.md" });
    assert.equal(r.isError, undefined, r.output);
    assert.match(r.output, /report \(1\)\.md \(3 bytes\)/);
    assert.equal(readFileSync(join(dir, "victim.txt"), "utf8"), "keep", "the link's target is untouched");
    assert.deepEqual(opened, [join(dir, "report.md")]);

    refuse = true;
    const denied = await f.devices.save(t, { path: "report.md", name: "secret.md" });
    assert.equal(denied.isError, true);
    assert.match(denied.output, /credential/);
    assert.ok(!readdirSync(downloads).includes("secret.md"), "nothing is created for a refused file");

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      refuse = false;
      const locked = join(dir, "locked.md");
      writeFileSync(locked, "x");
      chmodSync(locked, 0o000);
      assert.equal((await f.devices.save(t, { path: locked })).isError, true);
      assert.ok(!readdirSync(downloads).includes("locked.md"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POSIX remote save: a copy that fails removes its partial file and stops instead of trying 100 names", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-devices-posix-"));
  try {
    const downloads = join(dir, "Downloads");
    // A `cat` that writes part of the file and then fails, like a read error or a full disk.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cat"), '#!/bin/sh\ncase "$2" in *broken*) printf partial; exit 1;; esac\nexec /bin/cat "$@"\n', { mode: 0o755 });
    const sh: Runner = {
      exec: (command: string) => new Promise((done) => {
        if (command.includes("uname -s")) return done({ exitCode: 0, stdout: `linuxbox\n${downloads}\nLinux`, stderr: "", truncated: false, timedOut: false });
        execFile("/bin/sh", ["-c", command], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (e, stdout, stderr) => done({ exitCode: e ? Number((e as { code?: number }).code ?? 1) : 0, stdout, stderr, truncated: false, timedOut: false }));
      }),
    } as unknown as Runner;
    const LINUX: Connection = { id: "box", kind: "ssh", name: "Linux box", settings: { host: "box" }, health: "ok", lastCheckedAt: null, lastError: null } as Connection;
    const clients = new ClientRegistry();
    const threads = new Map<string, Thread>();
    const devices = new DeviceContext({
      clients, connection: (id) => (id === "box" ? LINUX : null), connections: () => [LINUX], runner: () => sh, getThread: (id) => threads.get(id) ?? null,
      coreHost: { hostname: "Studio-Mac", os: "macos", downloads: "/nonexistent" },
    });
    const t = thread("t", "box", { projectRoot: dir });
    threads.set(t.id, t);
    const app = clients.open(false); clients.hello(app, { app: "desktop", os: "linux", hostname: "linuxbox" });
    clients.activity(app, t.id);
    assert.equal((await devices.turn(t)).saveOffered, true);
    writeFileSync(join(dir, "a.md"), "hello");
    const ok = await devices.save(t, { path: "a.md" });
    assert.equal(ok.isError, undefined, ok.output);
    assert.equal(readFileSync(join(downloads, "a.md"), "utf8"), "hello");
    const second = await devices.save(t, { path: "a.md" });
    assert.match(second.output, /a \(1\)\.md \(5 bytes\)/);
    assert.equal(readFileSync(join(downloads, "a.md"), "utf8"), "hello");

    writeFileSync(join(dir, "broken.md"), "whole file");
    const failed = await devices.save(t, { path: "broken.md" });
    assert.equal(failed.isError, true);
    assert.match(failed.output, /could not copy/);
    assert.deepEqual(readdirSync(downloads).sort(), ["a (1).md", "a.md"], "no partial broken.md and no numbered copies");
    if (process.getuid?.() !== 0) {
      writeFileSync(join(dir, "b.md"), "secret");
      chmodSync(join(dir, "b.md"), 0o000);
      assert.match((await devices.save(t, { path: "b.md" })).output, /is not readable/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("helpers: candidate names, safe names, CLIXML errors", () => {
  assert.equal(regDownloads("\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders\r\n    {374DE290-123F-4565-9164-39C4925E467B}    REG_SZ    D:\\Users\\alex\\Downloads\r\n\r\n"), "D:\\Users\\alex\\Downloads");
  assert.equal(regDownloads("ERROR: The system was unable to find the specified registry key or value."), null);
  assert.equal(candidateName("a.tar.gz", 2), "a.tar (2).gz");
  assert.equal(candidateName("README", 1), "README (1)");
  assert.equal(safeFileName("  ok.md "), "ok.md");
  assert.equal(safeFileName("x/y"), null);
  assert.equal(errorLine("#< CLIXML\r\n<Objs><S S=\"Error\">Cannot find path 'x'_x000D__x000A_</S></Objs>"), "Cannot find path 'x'");
  assert.equal(errorLine("first\nlast line"), "last line");
  // What the ssh runner actually returned from WORKPC for a missing path (live capture).
  assert.equal(errorLine("#< CLIXML\r\nCannot find path 'C:\\nope\\missing.md' because it does not exist.\r\n<Objs Version=\"1.1.0.1\"><Obj S=\"progress\" RefId=\"0\"><AV>Preparing modules for first use.</AV></Obj></Objs>"), "Cannot find path 'C:\\nope\\missing.md' because it does not exist.");
});

test("the agent offers save_to_device only when confirmed and puts the device block in every request", { timeout: 5000 }, async () => {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  let script: (n: number) => ProviderEvent[] = () => [{ type: "text", text: "ok" }, { type: "done", finishReason: "stop", usage: null }];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] }],
      async *stream(req) { requests.push(req); yield* script(requests.length - 1); },
    },
    callTool: async () => { throw new Error("no plugin tools"); },
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry(); plugins.add(handle);
  const f = setup();
  const devices = f.devices;
  const runner = { home: async () => "C:\\Users\\alex", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, devices });
  const t = thread("t", "pc", { projectRoot: null });
  store.appendEvent({ type: "thread/created", thread: t });
  f.add(t);
  const pcApp = f.clients.open(false); f.clients.hello(pcApp, { app: "desktop", os: "windows", hostname: "WORKPC" });
  try {
    agent.prompt("t", "hello");
    await agent.whenIdle("t");
    assert.match(sys(requests[0]!), /<device_context>[\s\S]*Viewing device[\s\S]*Execution connection[\s\S]*Core host[\s\S]*<\/device_context>/);
    assert.ok(!requests[0]!.tools.some((x) => x.name === "save_to_device"), "not confirmed: this thread has no sender yet");

    f.clients.activity(pcApp, "t");
    script = (n) => n === 1
      ? [{ type: "tool_call", id: "s", name: "save_to_device", arguments: JSON.stringify({ path: "report.md" }) }, { type: "done", finishReason: "tool_calls", usage: null }]
      : [{ type: "text", text: "saved" }, { type: "done", finishReason: "stop", usage: null }];
    agent.prompt("t", "save it to my downloads");
    await agent.whenIdle("t");
    assert.ok(requests[1]!.tools.some((x) => x.name === "save_to_device"));
    assert.match(sys(requests[1]!), /call save_to_device: it copies it into D:\\Users\\alex\\Downloads/);
    const item = store.items("t").find((i) => i.kind === "tool_call" && i.toolCallId === "s");
    assert.ok(item?.kind === "tool_call");
    assert.equal(item.status, "completed", item.output ?? "");
    assert.match(item.output ?? "", /Saved D:\\Users\\alex\\Downloads\\report \(1\)\.md/);
  } finally {
    await agent.shutdown();
    store.close();
  }
});

/** An Agent on a scripted fake provider with the given devices; returns every provider request. */
function agentRig(devices: DeviceContext, script: (n: number) => ProviderEvent[]) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] }],
      async *stream(req) { requests.push(req); yield* script(requests.length - 1); },
    },
    callTool: async () => { throw new Error("no plugin tools"); }, callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const runner = { home: async () => "C:\\Users\\alex", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner, devices });
  return { store, agent, requests };
}
const call = (id: string, name: string, args: unknown): ProviderEvent[] => [{ type: "tool_call", id, name, arguments: JSON.stringify(args) }, { type: "done", finishReason: "tool_calls", usage: null }];
const stop = (text = "ok"): ProviderEvent[] => [{ type: "text", text }, { type: "done", finishReason: "stop", usage: null }];
const names = (r: ProviderRequest) => r.tools.map((x) => x.name).join(",");

test("one device decision per turn: a disconnect or a steer from another client mid-turn changes neither tools nor system", { timeout: 5000 }, async () => {
  const f = setup();
  let onRequest: (n: number) => void = () => {};
  const rig = agentRig(f.devices, (n) => { onRequest(n); return n === 0 || n === 3 ? call(`c${n}`, "runtime_status", {}) : stop(); });
  const t = thread("t", "pc", { projectRoot: null });
  rig.store.appendEvent({ type: "thread/created", thread: t });
  f.add(t);
  const desk = f.clients.open(false); f.clients.hello(desk, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(desk, "t");
  try {
    // The laptop lid closes and a phone messages the chat between the turn's requests.
    onRequest = (n) => { if (n === 0) { f.clients.close(desk); const p = f.clients.open(false); f.clients.hello(p, { app: "ios" }); f.clients.activity(p, "t"); } };
    rig.agent.prompt("t", "make the report");
    await rig.agent.whenIdle("t");
    const [r0, r1] = rig.requests;
    assert.ok(r0 && r1);
    assert.ok(names(r0).includes("save_to_device"));
    assert.equal(names(r1), names(r0), "same tool set for the whole turn");
    assert.equal(sys(r1), sys(r0), "same system text for the whole turn");

    // A call that lands after the client left is refused at call time, not by changing the tool list.
    onRequest = () => {};
    const back = f.clients.open(false); f.clients.hello(back, { app: "desktop", os: "windows", hostname: "WORKPC" });
    f.clients.activity(back, "t");
    f.advance(5 * 60_000);
    rig.agent.prompt("t", "again");
    await rig.agent.whenIdle("t");
    assert.equal(sys(rig.requests[2]!), sys(r0), "the next turn from the reconnected desktop, minutes later: byte-identical system prompt");
  } finally {
    await rig.agent.shutdown();
    rig.store.close();
  }
});

test("a probe that finishes mid-turn does not add save_to_device until the next turn; an unoffered call is refused", { timeout: 5000 }, async () => {
  let release: () => void = () => {};
  const slow = new Promise<void>((r) => (release = r));
  const runner = { exec: async (command: string) => {
    if (command.includes("GetHostName")) { await slow; return { exitCode: 0, stdout: "WORKPC\r\nD:\\Users\\alex\\Downloads\r\nwindows", stderr: "", truncated: false, timedOut: false }; }
    return { exitCode: 0, stdout: "D:\\Users\\alex\\Downloads\\report.md\r\n42", stderr: "", truncated: false, timedOut: false };
  } } as unknown as Runner;
  const f = setup({ runner: () => runner, contextWaitMs: 20 });
  const rig = agentRig(f.devices, (n) => {
    if (n === 0) { release(); return call("s0", "save_to_device", { path: "report.md" }); }
    return n === 1 ? stop("could not") : n === 2 ? call("s2", "save_to_device", { path: "report.md" }) : stop("saved");
  });
  const t = thread("t", "pc", { projectRoot: null });
  rig.store.appendEvent({ type: "thread/created", thread: t });
  f.add(t);
  const desk = f.clients.open(false); f.clients.hello(desk, { app: "desktop", os: "windows", hostname: "WORKPC" });
  f.clients.activity(desk, "t");
  try {
    rig.agent.prompt("t", "save the report");
    await rig.agent.whenIdle("t");
    const [r0, r1] = rig.requests;
    assert.ok(!names(r0!).includes("save_to_device"));
    assert.match(sys(r0!), /identity unverified: the check is still running/);
    assert.equal(names(r1!), names(r0!), "the finished probe does not add the tool mid-turn");
    assert.equal(sys(r1!), sys(r0!));
    const refused = rig.store.items("t").find((i) => i.kind === "tool_call" && i.toolCallId === "s0");
    assert.ok(refused?.kind === "tool_call");
    assert.equal(refused.status, "failed");
    assert.match(refused.output ?? "", /not offered in this turn/);

    rig.agent.prompt("t", "now?");
    await rig.agent.whenIdle("t");
    assert.ok(names(rig.requests[2]!).includes("save_to_device"), "the next turn uses the finished probe");
    const saved = rig.store.items("t").find((i) => i.kind === "tool_call" && i.toolCallId === "s2");
    assert.ok(saved?.kind === "tool_call");
    assert.equal(saved.status, "completed", saved.output ?? "");
  } finally {
    await rig.agent.shutdown();
    rig.store.close();
  }
});

test("over the wire: hello records each client, client/list is owner-only, a prompt marks its sender", { timeout: 10000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-devices-rpc-"));
  const store = new Store(join(home, "apollo.db"));
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] }],
      async *stream() { yield { type: "text", text: "ok" }; yield { type: "done", finishReason: "stop", usage: null }; },
    },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  } as PluginHandle);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const runner = { home: async () => home, stat: async () => null, readFile: async () => ({ text: "", truncated: false }), exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }) } as unknown as Runner;
  const clients = new ClientRegistry();
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const server = await startServer({ store, plugins, connections, agent, attachments: new AttachmentStore(home, store.db), config: loadConfig(home), serverVersion: "test", home, clients }, "127.0.0.1", 0);
  const sockets: WebSocket[] = [];
  const open = async (headers?: Record<string, string>) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers });
    sockets.push(ws);
    await once(ws, "open");
    let id = 0;
    const waiting = new Map<number, (m: any) => void>();
    ws.on("message", (d) => { const m = JSON.parse(String(d)); if (typeof m.id === "number") waiting.get(m.id)?.(m); });
    return (method: string, params?: unknown) => new Promise<any>((resolve) => { const n = ++id; waiting.set(n, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params })); });
  };
  try {
    const desktop = await open();
    assert.equal((await desktop("client/list", {})).error?.data?.code, "unauthorized", "not the owner before hello");
    await desktop("hello", { protocolVersion: 1, client: { app: "desktop", os: "windows", hostname: "WORKPC", version: "1.0" } });
    const browser = await open();
    await browser("hello", { protocolVersion: 1, client: { app: "web", hostname: "WORKPC" } });
    const old = await open();
    await old("hello", { protocolVersion: 1 });
    const { connections: list } = (await desktop("connections/list", {})).result;
    const { thread } = (await desktop("thread/create", { connectionId: list[0].id, projectRoot: null })).result;
    await desktop("thread/prompt", { threadId: thread.id, text: "hi" });
    await agent.whenIdle(thread.id);
    const seen = (await browser("client/list", {})).result.clients as any[];
    assert.equal(seen.length, 3);
    const me = seen.find((c) => c.self);
    assert.deepEqual([me.app, me.hostname, me.loopback], ["web", null, true], "a browser's hostname claim is dropped");
    const app = seen.find((c) => c.app === "desktop");
    assert.deepEqual([app.os, app.hostname, app.lastThreadId], ["windows", "WORKPC", thread.id]);
    assert.equal(seen.find((c) => c.app === "unknown")?.hostname, null, "an older client without client info is unknown");
    assert.equal(clients.senderOf(thread.id)?.info?.app, "desktop");
    sockets[0]!.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(clients.senderOf(thread.id)?.connected, false, "a closed sender is kept, marked disconnected");
  } finally {
    for (const ws of sockets) ws.close();
    await agent.shutdown();
    await server.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the owner's time zone: only a real IANA zone is kept, and the clock line names the zone and where it came from", () => {
  assert.deepEqual(clientInfo({ app: "web", timeZone: "America/Chicago" }), { app: "web", timeZone: "America/Chicago" });
  assert.deepEqual(clientInfo({ app: "ios", timeZone: "Mars/Olympus" }), { app: "ios", os: "ios" });
  assert.equal(validTimeZone("America/Chicago; rm -rf /"), false);
  const line = ownerClock(new Date("2026-10-26T00:26:00Z"), "America/Chicago", "from the desktop app");
  assert.match(line, /Sun, Oct 25, 2026, 7:26\sPM CDT \(America\/Chicago, from the desktop app\)/);
  assert.match(line, /convert UTC timestamps/);
  assert.match(ownerClock(new Date(), null, "from the web app"), /the core host's zone; the client reported none/);
});

test("each new message is stamped with the sender's local time; the system prompt stays the same, and replays keep the stamp", { timeout: 5000 }, async () => {
  const f = setup();
  const rig = agentRig(f.devices, () => stop());
  const t = thread("t", "pc", { projectRoot: null });
  rig.store.appendEvent({ type: "thread/created", thread: t });
  f.add(t);
  const desk = f.clients.open(false); f.clients.hello(desk, { app: "desktop", os: "windows", hostname: "WORKPC", timeZone: "America/Chicago" });
  f.clients.activity(desk, "t");
  const user = (r: ProviderRequest, i: number) => String(r.messages.filter((m) => m.role === "user")[i]?.content ?? "");
  try {
    rig.agent.prompt("t", "first");
    await rig.agent.whenIdle("t");
    f.advance(65 * 60_000);
    rig.agent.prompt("t", "second");
    await rig.agent.whenIdle("t");
    const [a, b] = rig.requests;
    assert.match(user(a!, 0), /Owner's local time when this message was sent: Thu, Oct 22, 2026, 5:00\sAM CDT \(America\/Chicago, from the desktop app\)[\s\S]*first/);
    assert.equal(user(b!, 0), user(a!, 0), "the first message replays byte for byte");
    assert.match(user(b!, 1), /6:05\sAM CDT[\s\S]*second/);
    assert.equal(sys(b!), sys(a!), "no time in the cached system prompt");
    assert.doesNotMatch(sys(a!), /when this message was sent/);
  } finally {
    await rig.agent.shutdown();
    rig.store.close();
  }
});
