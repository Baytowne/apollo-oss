// Desktop/web dictation (`dictation/*`, dictation.ts) with a fake engine: the take lifecycle over the real RPC socket,
// its bounds and errors, and that every ending kills the engine. The real engine (ffmpeg into Apple's SpeechAnalyzer)
// is exercised end to end on the Mac outside this suite.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { appleEngine, Dictations, whisperPass, type DictationEngine, type EngineTake, type FinalPass } from "../dictation.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

interface FakeTake extends EngineTake {
  audio: Buffer[];
  finished: boolean;
  killed: boolean;
  locale: string;
  fail(reason: string): void;
}

/** Hears each chunk's bytes as words: a partial after every write, the whole text at finish. */
function fakeEngine(opts: { reason?: string | null; finishNever?: boolean } = {}) {
  const takes: FakeTake[] = [];
  let checks = 0;
  const engine: DictationEngine = {
    async check() { checks++; return opts.reason ?? null; },
    open({ locale, onPartial, onError }) {
      const take: FakeTake = {
        audio: [], finished: false, killed: false, locale,
        write(chunk) { take.audio.push(chunk); onPartial(Buffer.concat(take.audio).toString()); },
        finish() { take.finished = true; return opts.finishNever ? new Promise(() => {}) : Promise.resolve(Buffer.concat(take.audio).toString().trim()); },
        kill() { take.killed = true; },
        fail(reason) { onError(reason); },
      };
      takes.push(take);
      return take;
    },
  };
  return { engine, takes, checks: () => checks };
}

const b64 = (s: string) => Buffer.from(s).toString("base64");

async function boot(t: TestContext, dictation: Dictations, headers?: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "apollo-dictation-"));
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const plugins = new PluginRegistry();
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const attachments = new AttachmentStore(home, store.db);
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => { throw new Error("no runner in dictation tests"); } });
  const server = await startServer({ store, plugins, connections, agent, attachments, config, serverVersion: "test", home, dictation }, "127.0.0.1", 0);
  const sockets: WebSocket[] = [];
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers });
    sockets.push(ws);
    await once(ws, "open");
    let nextId = 0;
    const pending = new Map<number, (r: JsonRpcResponse) => void>();
    ws.on("message", (d) => { const m = JSON.parse(String(d)) as JsonRpcResponse; if (typeof m.id === "number") pending.get(m.id)?.(m); });
    const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
    const call = async (method: string, params?: unknown): Promise<any> => { const r = await raw(method, params); assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`); return r.result; };
    const error = async (method: string, params?: unknown) => { const e = (await raw(method, params)).error; assert.ok(e, `${method} should fail`); return { code: (e.data as { code?: string }).code, message: e.message }; };
    return { ws, call, error };
  };
  t.after(async () => { for (const ws of sockets) ws.close(); await server.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  return { connect };
}

test("a take: status, start, chunks answer with the words so far, stop gives the final text and ends the take", async (t) => {
  const fake = fakeEngine();
  const dictation = new Dictations(fake.engine);
  const c = await (await boot(t, dictation)).connect();
  await c.call("hello", { protocolVersion: 1 });
  assert.deepEqual(await c.call("dictation/status", {}), { available: true, reason: null, maxSeconds: 120 });
  const { takeId, maxSeconds } = await c.call("dictation/start", { locale: "en-GB", mimeType: "audio/webm;codecs=opus" });
  assert.equal(typeof takeId, "string");
  assert.equal(maxSeconds, 120);
  assert.equal(fake.takes[0]!.locale, "en-GB");
  assert.deepEqual(await c.call("dictation/chunk", { takeId, seq: 0, dataBase64: b64("keep the mic ") }), { text: "keep the mic ", full: false });
  assert.deepEqual(await c.call("dictation/chunk", { takeId, seq: 1, dataBase64: b64("on the right") }), { text: "keep the mic on the right", full: false });
  assert.deepEqual(await c.call("dictation/stop", { takeId }), { text: "keep the mic on the right" });
  assert.equal(fake.takes[0]!.finished, true);
  assert.equal(fake.takes[0]!.killed, true, "the engine is always torn down");
  assert.equal(dictation.active, 0);
  assert.equal((await c.error("dictation/chunk", { takeId, seq: 2, dataBase64: b64("x") })).code, "not_found");
  // A working engine is checked once.
  await c.call("dictation/status", {});
  assert.equal(fake.checks(), 1);
});

test("dictation is owner only", async (t) => {
  const fake = fakeEngine();
  const f = await boot(t, new Dictations(fake.engine), { "X-Forwarded-For": "198.51.100.9" });
  const c = await f.connect();
  for (const method of ["dictation/status", "dictation/start", "dictation/chunk", "dictation/stop", "dictation/cancel"]) {
    assert.equal((await c.error(method, { takeId: "x", seq: 0, dataBase64: "" })).code, "unauthorized", method);
  }
  assert.equal(fake.takes.length, 0);
});

test("cancel throws the take away, a new start replaces the socket's take, and a closed socket ends its take", async (t) => {
  const fake = fakeEngine();
  const dictation = new Dictations(fake.engine);
  const f = await boot(t, dictation);
  const a = await f.connect();
  const b = await f.connect();
  await a.call("hello", { protocolVersion: 1 });
  await b.call("hello", { protocolVersion: 1 });

  const one = (await a.call("dictation/start", {})).takeId;
  await a.call("dictation/chunk", { takeId: one, seq: 0, dataBase64: b64("hello") });
  assert.deepEqual(await a.call("dictation/cancel", { takeId: one }), { ok: true });
  assert.deepEqual([fake.takes[0]!.killed, fake.takes[0]!.finished], [true, false]);
  assert.deepEqual(await a.call("dictation/cancel", { takeId: one }), { ok: true }, "cancel of an ended take is fine");
  assert.equal((await a.error("dictation/stop", { takeId: one })).code, "not_found");

  // One take per socket: a second start ends the first.
  const two = (await a.call("dictation/start", {})).takeId;
  const three = (await a.call("dictation/start", {})).takeId;
  assert.equal(fake.takes[1]!.killed, true);
  assert.equal((await a.error("dictation/chunk", { takeId: two, seq: 0, dataBase64: b64("x") })).code, "not_found");
  // Another socket cannot touch it.
  assert.equal((await b.error("dictation/chunk", { takeId: three, seq: 0, dataBase64: b64("x") })).code, "not_found");
  await b.call("dictation/cancel", { takeId: three });
  assert.equal(fake.takes[2]!.killed, false);
  // Each socket may run its own take.
  await b.call("dictation/start", {});
  assert.equal(dictation.active, 2);

  a.ws.close();
  for (let i = 0; i < 50 && !fake.takes[2]!.killed; i++) await sleep(10);
  assert.equal(fake.takes[2]!.killed, true, "the socket's take ends with it");
  assert.equal(dictation.active, 1);
});

test("chunks must come in order and within bounds; a full take stops listening and still stops with its words", async (t) => {
  const fake = fakeEngine();
  const dictation = new Dictations(fake.engine, { maxBytes: 10 });
  const c = await (await boot(t, dictation)).connect();
  await c.call("hello", { protocolVersion: 1 });
  const { takeId } = await c.call("dictation/start", {});
  assert.equal((await c.error("dictation/chunk", { takeId, seq: 1, dataBase64: b64("x") })).code, "invalid_params");
  assert.equal((await c.error("dictation/chunk", { takeId, seq: 0, dataBase64: 5 })).code, "invalid_params");
  assert.equal((await c.error("dictation/chunk", { takeId, seq: 0, dataBase64: Buffer.alloc(600 * 1024).toString("base64") })).code, "invalid_params");
  assert.deepEqual(await c.call("dictation/chunk", { takeId, seq: 0, dataBase64: b64("one two ") }), { text: "one two ", full: false });
  assert.deepEqual(await c.call("dictation/chunk", { takeId, seq: 1, dataBase64: b64("three four") }), { text: "one two ", full: true });
  assert.equal(fake.takes[0]!.finished, true, "the final pass starts as soon as it is full");
  assert.deepEqual(await c.call("dictation/chunk", { takeId, seq: 2, dataBase64: b64("five") }), { text: "one two ", full: true });
  assert.equal(fake.takes[0]!.audio.length, 1, "nothing more reaches the engine");
  assert.deepEqual(await c.call("dictation/stop", { takeId }), { text: "one two" });
  for (const params of [{ locale: "../etc" }, { locale: 3 }, { mimeType: "x".repeat(101) }]) {
    assert.equal((await c.error("dictation/start", params)).code, "invalid_params", JSON.stringify(params).slice(0, 40));
  }
  assert.equal(dictation.active, 0);
});

test("the length bound fills the take and an idle take is dropped", async () => {
  const fake = fakeEngine();
  const owner = {};
  const timed = new Dictations(fake.engine, { maxSeconds: 0.05 });
  const { takeId } = await timed.start(owner, {});
  timed.chunk(owner, { takeId, seq: 0, dataBase64: b64("hi") });
  await sleep(80);
  assert.deepEqual(timed.chunk(owner, { takeId, seq: 1, dataBase64: b64("there") }), { text: "hi", full: true });
  assert.deepEqual(await timed.stop(owner, { takeId }), { text: "hi" });

  const idle = new Dictations(fake.engine, { idleMs: 30 });
  const late = await idle.start(owner, {});
  await sleep(60);
  assert.equal(fake.takes[1]!.killed, true);
  assert.equal(idle.active, 0);
  assert.throws(() => idle.chunk(owner, { takeId: late.takeId, seq: 0, dataBase64: "" }), /no such dictation take/);
});

test("errors in plain words: engine unavailable, engine failure mid-take, and a final pass that never ends", async (t) => {
  const down = fakeEngine({ reason: "ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)" });
  const c = await (await boot(t, new Dictations(down.engine))).connect();
  await c.call("hello", { protocolVersion: 1 });
  assert.deepEqual(await c.call("dictation/status", {}), { available: false, reason: "ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)", maxSeconds: 120 });
  assert.deepEqual(await c.error("dictation/start", {}), { code: "plugin_unavailable", message: "Dictation unavailable: ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)" });
  assert.equal(down.takes.length, 0);

  const fake = fakeEngine();
  const owner = {};
  const d = new Dictations(fake.engine);
  const { takeId } = await d.start(owner, {});
  fake.takes[0]!.fail("the recording couldn't be decoded");
  assert.throws(() => d.chunk(owner, { takeId, seq: 0, dataBase64: b64("x") }), /Dictation failed: the recording couldn't be decoded/);
  assert.equal(fake.takes[0]!.killed, true);
  assert.equal(d.active, 0);

  const stuck = fakeEngine({ finishNever: true });
  const s = new Dictations(stuck.engine, { finishMs: 30 });
  const take = await s.start(owner, {});
  await assert.rejects(s.stop(owner, { takeId: take.takeId }), /Dictation failed: the speech engine took too long to finish/);
  assert.equal(stuck.takes[0]!.killed, true);
  assert.equal(s.active, 0);
});

test("the Apple engine says why it cannot run", async () => {
  assert.match((await appleEngine({ platform: "win32" }).check())!, /isn't a Mac/);
  assert.match((await appleEngine({ platform: "darwin", helper: "/nonexistent/apollo-dictation", ffmpeg: "/bin/ffmpeg" }).check())!, /speech helper isn't built/);
  assert.match((await appleEngine({ platform: "darwin", helper: "/bin/sh", ffmpeg: null }).check())!, /ffmpeg isn't installed/);
});

test("Whisper writes a take's final text; Apple's words are kept when Whisper fails, is slow, or is not installed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-dictation-final-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ffmpeg = join(dir, "ffmpeg"), helper = join(dir, "apollo-dictation");
  writeFileSync(ffmpeg, "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  writeFileSync(helper, "#!/bin/sh\ncat >/dev/null\necho '{\"final\":\"apple guess\"}'\n", { mode: 0o755 });
  const take = async (finalPass: FinalPass | null, finalWaitMs = 2000) => {
    const e = appleEngine({ platform: "darwin", helper, ffmpeg, finalPass, finalWaitMs }).open({ locale: "en-US", onPartial: () => {}, onError: () => {} });
    e.write(Buffer.from("pcm-bytes"));
    return e.finish();
  };
  const seen: { pcm: string; language: string }[] = [];
  let warmed = 0;
  assert.equal(await take({ warm: () => warmed++, transcribe: async (pcm, language) => { seen.push({ pcm: pcm.toString(), language }); return "  whisper words "; } }), "whisper words");
  assert.deepEqual(seen, [{ pcm: "pcm-bytes", language: "en" }]);
  assert.equal(warmed, 1, "the model loads while the owner talks");
  assert.equal(await take({ warm: () => {}, transcribe: async () => { throw new Error("boom"); } }), "apple guess");
  assert.equal(await take({ warm: () => {}, transcribe: () => new Promise(() => {}) }, 50), "apple guess");
  assert.equal(await take({ warm: () => {}, transcribe: async () => "" }), "apple guess", "empty Whisper text on real audio keeps Apple's");
  assert.equal(await take(null), "apple guess");
  assert.equal(whisperPass(dir), null, "no venv: no final pass");
});
