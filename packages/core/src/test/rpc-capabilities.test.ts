import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { ApolloEvent, EventEnvelope, Item, JsonRpcResponse, ModelInfo, QuestionRequestItem, Thread, ThreadSnapshot } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore, MAX_ATTACHMENT_BYTES } from "../attachments.js";
import { MAX_DOCUMENT_BYTES } from "../documents.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { isRecord } from "../guards.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { recoverForks } from "../sessions.js";
import { Store } from "../store.js";
import { StoreReader } from "../store-reader.js";

// The plugin's own "task" must be shadowed by the core subagent tool, never listed twice.
const TOOLS: ToolDefinition[] = [
  { name: "read_file", description: "read", tier: "read", inputSchema: { type: "object" } },
  { name: "task", description: "plugin impostor", tier: "read", inputSchema: { type: "object" } },
];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const SUMMARY = "Summary: the user asked several questions.";
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");

const USAGE = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 };

/**
 * Fake provider: "tool …" prompts call read_file and "ask …" prompts ask_user ("ask several …" with multiple: true), then answer with the tool result;
 * "hang" waits on `gate`, the compaction prompt gets `SUMMARY` (after `gate` when it summarizes "slow summary"),
 * anything else gets one text reply with `USAGE`. Its models offer the thinking levels low+high, low, and none.
 */
function fakeProvider(requests: ProviderRequest[], gate: { promise: Promise<void> }) {
  return {
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "fake/test", provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"] },
      { id: "fake/deep", provider: "fake", contextWindow: null, thinkingLevels: ["low"] },
      { id: "fake/plain", provider: "fake", contextWindow: null },
    ],
    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      requests.push({ ...req, signal: undefined });
      const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: null });
      if (req.messages.some((m) => m.content.includes("Summarize the earlier part"))) {
        if (req.messages.some((m) => m.content.includes("slow summary"))) await gate.promise;
        yield { type: "text", text: SUMMARY };
        return yield done();
      }
      const last = req.messages.at(-1);
      const user = req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
      if (last?.role === "tool") {
        yield { type: "text", text: `read: ${last.content}` };
        return yield done();
      }
      if (user.startsWith("ask")) {
        yield { type: "tool_call", id: `call_${requests.length}`, name: "ask_user", arguments: JSON.stringify({ question: "Ship which build?", options: ["stable", "nightly"], ...(user.startsWith("ask several") ? { multiple: true } : {}) }) };
        return yield done("tool_calls");
      }
      if (user.startsWith("tool")) {
        yield { type: "tool_call", id: `call_${requests.length}`, name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) };
        return yield done("tool_calls");
      }
      if (user === "hang") await gate.promise;
      yield { type: "text", text: `reply to ${user}` };
      yield { type: "done", finishReason: "stop", usage: USAGE };
    },
  };
}

interface BootOpts {
  home?: string;
  headers?: Record<string, string>;
  /** Serve client reads from the reader worker, as bin.ts does. */
  reader?: boolean;
}

async function boot(opts: BootOpts = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "apollo-rpc-cap-"));
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  recoverForks(store);
  const requests: ProviderRequest[] = [];
  const gate = Promise.withResolvers<void>();
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: fakeProvider(requests, gate),
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "file body" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  // Owner sign-in verifier double (found by its owner-auth capability, not its id): only `owner-jwt` (and the already-expired `expired-jwt`) verify; `slow-owner-jwt` verifies like `owner-jwt` once `gate` opens.
  const auth: PluginHandle = {
    manifest: { id: "sign-in", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { capabilities: ["owner-auth"], signIn: { name: "Example ID", issuer: "https://id.example.com/oidc", clients: { desktop: "apollo-desktop" } } } },
    state: "active",
    error: null,
    provider: null,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "" }),
    callRpc: async (method, params) => {
      const token = isRecord(params) ? params.token : undefined;
      if (method === "verify" && token === "owner-jwt") return { expiresAt: Math.floor(Date.now() / 1000) + 3600 };
      if (method === "verify" && token === "expired-jwt") return { expiresAt: Math.floor(Date.now() / 1000) - 1 };
      if (method === "verify" && token === "slow-owner-jwt") return gate.promise.then(() => ({ expiresAt: Math.floor(Date.now() / 1000) + 3600 }));
      throw new Error("token rejected");
    },
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(fake);
  plugins.add(auth);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    // Folders are real (the tests make them under a temp home); files are not.
    stat: async (path) => { try { return statSync(path).isDirectory() ? { kind: "dir", size: 0 } : null; } catch { return null; } },
    listDir: async () => [],
    home: async () => home,
  };
  const attachments = new AttachmentStore(home, store.db);
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => runner });
  const reader = opts.reader ? new StoreReader(join(home, "apollo.db"), store) : undefined;
  const server = await startServer({ store, reader, plugins, connections, agent, attachments, config, serverVersion: "test", home }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers: opts.headers });
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const call = async (method: string, params?: unknown): Promise<any> => {
    const r = await raw(method, params);
    assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`);
    return r.result;
  };
  const errorCode = async (method: string, params?: unknown) => ((await raw(method, params)).error?.data as { code?: string } | undefined)?.code;
  return {
    home,
    port: server.port,
    store,
    agent,
    requests,
    gate,
    ws,
    raw,
    call,
    errorCode,
    hello: (token?: string) => call("hello", { protocolVersion: 1, token }),
    async newThread(): Promise<Thread> {
      const { connections: list } = await call("connections/list");
      return (await call("thread/create", { connectionId: list[0].id, projectRoot: null })).thread;
    },
    /** Prompts over the wire and waits for the turn to end. */
    async turn(threadId: string, text: string): Promise<void> {
      await call("thread/prompt", { threadId, text });
      await agent.whenIdle(threadId);
    },
    events: async (threadId: string): Promise<EventEnvelope[]> => (await call("events/replay", { after: 0, threadId, limit: 5000 })).events,
    async close(keepHome = false) {
      ws.close();
      await server.close();
      await reader?.close();
      store.close();
      if (!keepHome) rmSync(home, { recursive: true, force: true });
    },
  };
}

const withoutSeq = ({ seq: _seq, ...rest }: ThreadSnapshot) => rest;

test("with the reader worker, thread/get and events/replay answer as the store does, and a long subscribe catch-up is gap-free", async () => {
  const f = await boot({ reader: true });
  try {
    await f.hello();
    const thread = await f.newThread();
    await f.turn(thread.id, "hello");
    assert.deepEqual(await f.call("thread/get", { threadId: thread.id }), f.store.snapshot(thread.id));
    assert.deepEqual(await f.call("events/replay", { after: 0, threadId: thread.id }), f.store.replay(0, thread.id));
    for (let n = 0; n < 2500; n++) f.store.appendEvent({ type: "connections/changed" });
    const received: number[] = [];
    f.ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m.method === "event") received.push(m.params.seq); });
    const subscribed = f.call("subscribe", { after: 0 });
    // Appended while the worker pages through the catch-up: the main thread's last stretch must bring them.
    for (let n = 0; n < 5; n++) { await tick(); f.store.appendEvent({ type: "connections/changed" }); }
    await subscribed;
    f.store.appendEvent({ type: "connections/changed" });
    await new Promise((r) => setTimeout(r, 50));
    const all: number[] = [];
    for (let at = 0; ; ) { const page = f.store.replay(at, undefined, 5000); all.push(...page.events.map((e) => e.seq)); at = page.nextAfter; if (page.done) break; }
    assert.deepEqual(received, all, "every event once, in order");
  } finally {
    await f.close();
  }
});

test("attachment put/get round-trips over WebSocket and rejects malicious input without logging bytes", async () => {
  const t = await boot();
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    await t.hello();
    const secret = "attachment secret body\n";
    const text = await t.call("attachment/put", { name: "notes.txt", mimeType: "text/plain", dataBase64: b64(secret) });
    assert.match(text.id, /^[0-9a-f]{64}$/);
    assert.deepEqual(text, { id: text.id, name: "notes.txt", mimeType: "text/plain", size: secret.length });
    assert.deepEqual(await t.call("attachment/get", { id: text.id }), { ...text, dataBase64: b64(secret) });
    const png = await t.call("attachment/put", { name: "shot.png", mimeType: "IMAGE/PNG", dataBase64: b64(PNG) });
    assert.equal(png.mimeType, "image/png");
    assert.equal((await t.call("attachment/get", { id: png.id })).dataBase64, b64(PNG));

    const bad: [string, Record<string, unknown>][] = [
      ["html mime", { name: "x.html", mimeType: "text/html", dataBase64: b64("<script>") }],
      ["svg mime", { name: "x.svg", mimeType: "image/svg+xml", dataBase64: b64("<svg/>") }],
      ["spoofed png", { name: "x.png", mimeType: "image/png", dataBase64: b64("not a png") }],
      ["binary text", { name: "x.txt", mimeType: "text/plain", dataBase64: b64(Buffer.from([0xff, 0xfe, 0])) }],
      ["traversal name", { name: "../x.txt", mimeType: "text/plain", dataBase64: b64("x") }],
      ["separator name", { name: "a\\b.txt", mimeType: "text/plain", dataBase64: b64("x") }],
      ["control name", { name: "a\u0000.txt", mimeType: "text/plain", dataBase64: b64("x") }],
      ["non-base64", { name: "x.txt", mimeType: "text/plain", dataBase64: "@@@@" }],
      ["missing data", { name: "x.txt", mimeType: "text/plain" }],
      ["oversize", { name: "big.txt", mimeType: "text/plain", dataBase64: b64(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61)) }],
    ];
    for (const [label, params] of bad) assert.equal(await t.errorCode("attachment/put", params), "invalid_params", label);
    for (const id of ["../../etc/passwd", text.id.toUpperCase(), "g".repeat(64), 42, undefined])
      assert.equal(await t.errorCode("attachment/get", { id }), "invalid_params", String(id));
    assert.equal(await t.errorCode("attachment/get", { id: "0".repeat(64) }), "not_found");

    // Prompt references are validated before the agent sees them.
    const thread = await t.newThread();
    assert.equal(await t.errorCode("thread/prompt", { threadId: thread.id, text: "" }), "invalid_params");
    assert.equal(await t.errorCode("thread/prompt", { threadId: thread.id, text: "", attachmentIds: [] }), "invalid_params");
    assert.equal(await t.errorCode("thread/prompt", { threadId: thread.id, text: "", attachmentIds: [""] }), "invalid_params");
    const queued = await t.call("thread/queue/add", { threadId: thread.id, text: "", attachmentIds: [png.id] });
    assert.equal(queued.queued, null);
    assert.equal(typeof queued.turnId, "string");
    await t.agent.whenIdle(thread.id);
    const snap: ThreadSnapshot = await t.call("thread/get", { threadId: thread.id });
    const sent = snap.items.find((item) => item.kind === "user_message");
    assert.equal(sent?.kind === "user_message" ? sent.text : null, "");
    assert.deepEqual(sent?.kind === "user_message" ? sent.attachments?.map((a) => a.id) : null, [png.id]);
    for (const attachmentIds of ["x", [1], [text.id, text.id], Array.from({ length: 11 }, (_, i) => String(i))])
      assert.equal(await t.errorCode("thread/prompt", { threadId: thread.id, text: "hi", attachmentIds }), "invalid_params", JSON.stringify(attachmentIds));

    // Bytes never enter the event log or the logs.
    const log = (t.store.db.prepare("SELECT json FROM events").all() as { json: string }[]).map((r) => r.json).join("\n");
    for (const needle of [b64(secret), secret.trim(), b64(PNG)]) {
      assert.ok(!log.includes(needle), "event log holds no attachment bytes");
      assert.ok(!logged.some((l) => l.includes(needle)), "logs hold no attachment bytes");
    }

    // Frames beyond the 16 MiB WebSocket cap are refused at the transport.
    const closed = once(t.ws, "close");
    t.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "attachment/put", params: { dataBase64: "a".repeat(17 * 1024 * 1024) } }));
    assert.equal((await closed)[0], 1009);
  } finally {
    console.error = realError;
    await t.close();
  }
});

test("clicked local videos read in bounded owner-only chunks", async () => {
  const t = await boot();
  const path = join(t.home, "clip.mp4");
  const bytes = Buffer.alloc(300_000, 0x61);
  writeFileSync(path, bytes);
  try {
    assert.equal(await t.errorCode("media/info", { path }), "unauthorized");
    assert.equal(await t.errorCode("media/chunk", { path, offset: 0, modifiedAt: 0 }), "unauthorized");
    await t.hello();
    const info = await t.call("media/info", { path }) as { size: number; mimeType: string; modifiedAt: number };
    assert.equal(info.size, bytes.length);
    assert.equal(info.mimeType, "video/mp4");
    const first = await t.call("media/chunk", { path, offset: 0, modifiedAt: info.modifiedAt }) as { dataBase64: string };
    const next = await t.call("media/chunk", { path, offset: 256 * 1024, modifiedAt: info.modifiedAt }) as { dataBase64: string };
    assert.deepEqual(Buffer.concat([Buffer.from(first.dataBase64, "base64"), Buffer.from(next.dataBase64, "base64")]), bytes);
    assert.equal(await t.errorCode("media/info", { path: join(t.home, "missing.mp4") }), "not_found");
    assert.equal(await t.errorCode("media/info", { path: join(t.home, "clip.txt") }), "invalid_params");
    assert.equal(await t.errorCode("media/info", { path: "../clip.mp4" }), "invalid_params");
    // Images a reply references by path (spaces included) stream the same way; SVG does not.
    const shot = join(t.home, "Samsung SSD shot.png");
    writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const image = await t.call("media/info", { path: shot }) as { size: number; mimeType: string };
    assert.deepEqual([image.size, image.mimeType], [4, "image/png"]);
    // Audio plays in the reply the same way, so a reply's mp3 no longer has to be downloaded to be heard.
    writeFileSync(join(t.home, "take 2.mp3"), Buffer.from("ID3"));
    const audio = await t.call("media/info", { path: join(t.home, "take 2.mp3") }) as { size: number; mimeType: string };
    assert.deepEqual([audio.size, audio.mimeType], [3, "audio/mpeg"]);
    writeFileSync(join(t.home, "logo.svg"), "<svg/>");
    assert.equal(await t.errorCode("media/info", { path: join(t.home, "logo.svg") }), "invalid_params");
    assert.equal(await t.errorCode("media/chunk", { path, offset: info.size, modifiedAt: info.modifiedAt }), "invalid_params");
    assert.equal(await t.errorCode("media/chunk", { path, offset: 0, modifiedAt: 0 }), "invalid_params");
  } finally {
    await t.close();
  }
});

test("files/info and files/chunk download any owner-linked core file byte for byte", async () => {
  const t = await boot();
  const dir = join(t.home, "exports with spaces");
  mkdirSync(dir);
  const video = join(dir, "monitor-hz-mac-full.mp4");
  // Every byte value, odd length, three chunks: base64 and chunk joins must be exact.
  const bytes = Buffer.alloc(2 * 256 * 1024 + 4097);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + (i >> 9)) & 0xff;
  writeFileSync(video, bytes);
  const srt = join(dir, "monitor-hz-mac-captions.srt");
  writeFileSync(srt, "1\n00:00:00,080 --> 00:00:02,000\nWhat refresh rate?\n");
  const unknown = join(dir, "notes.bin");
  writeFileSync(unknown, Buffer.from([0, 1, 2]));
  const download = async (path: string) => {
    const info = await t.call("files/info", { path }) as { name: string; size: number; mimeType: string; modifiedAt: number; host: string; path: string };
    const parts: Buffer[] = [];
    for (let offset = 0; offset < info.size; offset += 256 * 1024)
      parts.push(Buffer.from((await t.call("files/chunk", { path, offset, modifiedAt: info.modifiedAt }) as { dataBase64: string }).dataBase64, "base64"));
    return { info, data: Buffer.concat(parts) };
  };
  try {
    assert.equal(await t.errorCode("files/info", { path: video }), "unauthorized");
    assert.equal(await t.errorCode("files/chunk", { path: video, offset: 0, modifiedAt: 0 }), "unauthorized");
    await t.hello();
    const got = await download(video);
    assert.equal(got.info.name, "monitor-hz-mac-full.mp4");
    assert.equal(got.info.mimeType, "video/mp4");
    assert.equal(got.info.host, hostname());
    assert.equal(got.info.size, bytes.length);
    assert.ok(got.data.equals(bytes), "video bytes are identical");
    const captions = await download(srt);
    assert.deepEqual([captions.info.name, captions.info.mimeType, captions.data.toString()], ["monitor-hz-mac-captions.srt", "application/x-subrip", readFileSync(srt, "utf8")]);
    assert.equal((await download(unknown)).info.mimeType, "application/octet-stream");
    const info = got.info;
    assert.equal(await t.errorCode("files/info", { path: join(dir, "missing.mp4") }), "not_found");
    assert.equal(await t.errorCode("files/info", { path: dir }), "invalid_params");
    assert.equal(await t.errorCode("files/info", { path: "exports/monitor.mp4" }), "invalid_params");
    assert.equal(await t.errorCode("files/info", { path: video + "\0" }), "invalid_params");
    assert.equal(await t.errorCode("files/chunk", { path: video, offset: info.size, modifiedAt: info.modifiedAt }), "invalid_params");
    assert.equal(await t.errorCode("files/chunk", { path: video, offset: -1, modifiedAt: info.modifiedAt }), "invalid_params");
    // A file rewritten mid-download is refused rather than spliced.
    utimesSync(video, new Date(), new Date(Date.now() + 5000));
    assert.equal(await t.errorCode("files/chunk", { path: video, offset: 0, modifiedAt: info.modifiedAt }), "invalid_params");
  } finally {
    await t.close();
  }
  // A proxied peer without a verified owner token never reads a byte.
  const remote = await boot({ headers: { "X-Forwarded-For": "198.51.100.9" } });
  try {
    const path = join(remote.home, "secret.png");
    writeFileSync(path, PNG);
    assert.equal(await remote.errorCode("hello", { protocolVersion: 1, token: "forged-jwt" }), "unauthorized");
    assert.equal(await remote.errorCode("files/info", { path }), "unauthorized");
    assert.equal(await remote.errorCode("files/chunk", { path, offset: 0, modifiedAt: 0 }), "unauthorized");
  } finally {
    await remote.close();
  }
});

test("documents/read returns bounded UTF-8 files and clear errors over the owner RPC", async () => {
  const t = await boot();
  const path = join(t.home, "review with spaces.md");
  const text = "# Integration review\n\nApproved café ☕\n";
  writeFileSync(path, text);
  try {
    assert.equal(await t.errorCode("documents/read", { path }), "unauthorized");
    await t.hello();
    assert.deepEqual(await t.call("documents/read", { path }), { path, text });
    const maximum = join(t.home, "maximum.txt");
    writeFileSync(maximum, "a".repeat(MAX_DOCUMENT_BYTES));
    assert.equal((await t.call("documents/read", { path: maximum })).text.length, MAX_DOCUMENT_BYTES);
    writeFileSync(maximum, "a".repeat(MAX_DOCUMENT_BYTES + 1));
    const binary = join(t.home, "binary.txt");
    writeFileSync(binary, Buffer.from([97, 0, 98]));
    const encoding = join(t.home, "encoding.md");
    writeFileSync(encoding, Buffer.from([0xff, 0xfe, 0x61]));
    const unsupported = join(t.home, "document.pdf");
    writeFileSync(unsupported, "%PDF-1.7");
    const cases: [unknown, string, RegExp][] = [
      [join(t.home, "missing.md"), "not_found", /not found/i],
      [maximum, "invalid_params", /512 KiB/],
      [binary, "invalid_params", /binary data/i],
      [encoding, "invalid_params", /UTF-8/],
      [unsupported, "invalid_params", /unsupported document type/i],
      [t.home, "invalid_params", /regular file/i],
      ["relative.md", "invalid_params", /absolute path/i],
      [path + "\0", "invalid_params", /absolute path/i],
      [42, "invalid_params", /absolute path/i],
    ];
    for (const [path, code, message] of cases) {
      const result = await t.raw("documents/read", { path });
      assert.equal((result.error?.data as { code?: string })?.code, code);
      assert.match(result.error?.message ?? "", message);
    }
    const html = join(t.home, "sample.html");
    writeFileSync(html, '<script>alert("inert")</script>');
    assert.equal((await t.call("documents/read", { path: html })).text, '<script>alert("inert")</script>');
    const empty = join(t.home, "README");
    writeFileSync(empty, "");
    assert.deepEqual(await t.call("documents/read", { path: empty }), { path: empty, text: "" });
  } finally {
    await t.close();
  }
});

test("attachments, documents, prompt attachments and plugin RPC are owner-only", async () => {
  const put = { name: "n.txt", mimeType: "text/plain", dataBase64: b64("x") };
  const id = "0".repeat(64);
  const denied = async ({ errorCode }: { errorCode(method: string, params?: unknown): Promise<string | undefined> }, label: string) => {
    assert.equal(await errorCode("attachment/put", put), "unauthorized", `${label} put`);
    assert.equal(await errorCode("attachment/get", { id }), "unauthorized", `${label} get`);
    assert.equal(await errorCode("documents/read", { path: join(tmpdir(), "private.md") }), "unauthorized", `${label} document`);
    assert.equal(await errorCode("thread/prompt", { threadId: "th", text: "hi", attachmentIds: [id] }), "unauthorized", `${label} prompt`);
    assert.equal(await errorCode("plugin/terminal-sessions/open", { connectionId: "local" }), "unauthorized", `${label} terminal`);
  };

  // Tokenless loopback may call methods before hello, but is not the owner until it says hello.
  const local = await boot();
  try {
    await denied(local, "local before hello");
    await local.hello();
    assert.equal((await local.call("attachment/put", put)).size, 1, "dev local owner keeps access");
  } finally {
    await local.close();
  }

  // A proxied peer is remote: forged and expired sign-in tokens never reach the blobs.
  const forged = await boot({ headers: { "X-Forwarded-For": "198.51.100.9" } });
  try {
    assert.equal(await forged.errorCode("hello", { protocolVersion: 1, token: "forged-jwt" }), "unauthorized");
    await denied(forged, "forged remote");
  } finally {
    await forged.close();
  }
  const expired = await boot({ headers: { "Tailscale-User-Login": "owner@example.com" } });
  try {
    await expired.hello("expired-jwt");
    await denied(expired, "expired remote");
  } finally {
    await expired.close();
  }
  const remoteOwner = await boot({ headers: { "X-Forwarded-For": "198.51.100.9" } });
  try {
    await remoteOwner.hello("owner-jwt");
    const documentPath = join(remoteOwner.home, "owner.md");
    writeFileSync(documentPath, "owner review");
    assert.equal((await remoteOwner.call("documents/read", { path: documentPath })).text, "owner review");
    const info = await remoteOwner.call("attachment/put", put);
    assert.equal((await remoteOwner.call("attachment/get", { id: info.id })).dataBase64, put.dataBase64);
  } finally {
    await remoteOwner.close();
  }
});

test("hello: a slow verify overtaken by a newer refused hello never authenticates the socket", async () => {
  const t = await boot({ headers: { "X-Forwarded-For": "198.51.100.9" } });
  try {
    const stale = t.raw("hello", { protocolVersion: 1, token: "slow-owner-jwt" });
    assert.equal(await t.errorCode("hello", { protocolVersion: 1, token: "forged-jwt" }), "unauthorized");
    t.gate.resolve();
    assert.equal(((await stale).error?.data as { code?: string } | undefined)?.code, "unauthorized", "the older hello cannot outlive the newer refusal");
    assert.equal(await t.errorCode("thread/list"), "unauthorized");
  } finally {
    await t.close();
  }
});

test("thread/fork replays a turn-aligned prefix without touching the source and survives restart", async () => {
  const t = await boot();
  const home = t.home;
  let closeLast = () => t.close();
  try {
    await t.hello();
    const source = await t.newThread();
    await t.turn(source.id, "tool please");
    const firstEnd = (await t.events(source.id)).find((e) => e.event.type === "turn/ended")!;
    const firstStart = (await t.events(source.id)).find((e) => e.event.type === "turn/started")!;
    await t.turn(source.id, "second question");
    const before: ThreadSnapshot = await t.call("thread/get", { threadId: source.id });
    assert.deepEqual(
      before.items.map((i) => i.kind).filter((k) => k !== "model_request"),
      ["user_message", "tool_call", "assistant_message", "user_message", "assistant_message"],
    );

    // Full fork: same history under fresh ids, linked to the source as a fork.
    const { thread: fork } = await t.call("thread/fork", { threadId: source.id });
    assert.equal(fork.lineageKind, "fork");
    assert.equal(fork.parentThreadId, source.id);
    assert.equal(fork.depth, 0);
    assert.equal(fork.status, "idle");
    const forked: ThreadSnapshot = await t.call("thread/get", { threadId: fork.id });
    assert.deepEqual(
      forked.items.map((i) => i.kind),
      before.items.map((i) => i.kind),
    );
    const strip = (i: Item) => ({ ...i, id: "", threadId: "", turnId: "" });
    assert.deepEqual(forked.items.map(strip), before.items.map(strip), "item content copied verbatim");
    assert.deepEqual(
      forked.turns.map((x) => [x.index, x.status]),
      before.turns.map((x) => [x.index, x.status]),
    );
    const sourceIds = new Set([...before.items.map((i) => i.id), ...before.turns.map((x) => x.id)]);
    assert.ok([...forked.items.map((i) => i.id), ...forked.turns.map((x) => x.id)].every((id) => !sourceIds.has(id)), "ids remapped");
    const forkTurns = new Set(forked.turns.map((x) => x.id));
    assert.ok(forked.items.every((i) => i.threadId === fork.id && forkTurns.has(i.turnId)));
    assert.deepEqual(withoutSeq(await t.call("thread/get", { threadId: source.id })), withoutSeq(before), "source untouched");

    // Prefix fork at the first turn boundary keeps the tool call paired with its result.
    const { thread: prefix } = await t.call("thread/fork", { threadId: source.id, afterSeq: firstEnd.seq });
    const pre: ThreadSnapshot = await t.call("thread/get", { threadId: prefix.id });
    assert.equal(pre.turns.length, 1);
    assert.deepEqual(
      pre.items.map((i) => i.kind).filter((k) => k !== "model_request"),
      ["user_message", "tool_call", "assistant_message"],
    );
    const tool = pre.items.find((i) => i.kind === "tool_call");
    assert.ok(tool?.kind === "tool_call" && tool.output === "file body" && tool.status === "completed");

    // The fork is a live thread: its next turn sees the copied history, tool call and result paired.
    await t.turn(prefix.id, "follow up");
    const sent = t.requests.at(-1)!.messages;
    const call = sent.find((m) => m.role === "assistant" && m.toolCalls?.length);
    const result = sent.find((m) => m.role === "tool");
    assert.ok(call && result && result.toolCallId === call.toolCalls![0].id && result.content === "file body");
    assert.equal((await t.call("thread/get", { threadId: prefix.id })).turns.at(-1).index, 1);
    assert.equal((await t.call("thread/get", { threadId: source.id })).turns.length, 2, "source still has two turns");

    // Invalid cursors and busy sources are refused without creating threads.
    const count = (await t.call("thread/list")).threads.length;
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id, afterSeq: firstStart.seq }), "invalid_params", "mid-turn");
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id, afterSeq: 0 }), "invalid_params", "before creation");
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id, afterSeq: -1 }), "invalid_params");
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id, afterSeq: "1" }), "invalid_params");
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id, afterSeq: 1e9 }), "stale_cursor");
    assert.equal(await t.errorCode("thread/fork", { threadId: "missing" }), "not_found");
    await t.call("thread/prompt", { threadId: source.id, text: "hang" });
    assert.equal(await t.errorCode("thread/fork", { threadId: source.id }), "session_busy");
    t.gate.resolve();
    await t.agent.whenIdle(source.id);
    assert.equal((await t.call("thread/list")).threads.length, count);

    // Forks are not subagents; subagent children are listed separately.
    const at = new Date().toISOString();
    const child: Thread = { ...source, id: "child-1", title: "Subagent", parentThreadId: source.id, depth: 1, lineageKind: "subagent", createdAt: at, updatedAt: at };
    t.store.appendEvent({ type: "thread/created", thread: child });
    assert.deepEqual(
      (await t.call("subagents/list", { threadId: source.id })).threads.map((x: Thread) => x.id),
      ["child-1"],
    );
    assert.deepEqual((await t.call("subagents/list", { threadId: fork.id })).threads, []);
    assert.equal(await t.errorCode("subagents/list", { threadId: "missing" }), "not_found");

    // An interrupted fork (marker left behind) is removed on the next start; finished forks persist.
    const partial: Thread = { ...source, id: "partial-fork", parentThreadId: source.id, lineageKind: "fork", createdAt: at, updatedAt: at };
    t.store.setKv("fork:pending:partial-fork", source.id);
    t.store.appendEvent({ type: "thread/created", thread: partial });
    const forkSnap = withoutSeq(await t.call("thread/get", { threadId: fork.id }));
    await t.close(true);
    closeLast = async () => {};

    const t2 = await boot({ home });
    closeLast = () => t2.close();
    await t2.hello();
    const ids = (await t2.call("thread/list")).threads.map((x: Thread) => x.id);
    assert.ok(ids.includes(fork.id) && ids.includes(prefix.id) && !ids.includes("partial-fork"), JSON.stringify(ids));
    assert.deepEqual(withoutSeq(await t2.call("thread/get", { threadId: fork.id })), forkSnap);
    assert.equal(t2.store.getKv("fork:pending:partial-fork"), null);
  } finally {
    await closeLast();
    rmSync(home, { recursive: true, force: true });
  }
});

test("pin and unpin persist through restart; a fork never inherits its parent’s pin", async () => {
  const t = await boot();
  const home = t.home;
  let closeLast = () => t.close();
  try {
    await t.hello();
    const source = await t.newThread();
    assert.equal(source.pinned, false);
    assert.equal(await t.errorCode("thread/update", { threadId: source.id, pinned: "yes" }), "invalid_params");
    assert.equal((await t.call("thread/get", { threadId: source.id })).thread.pinned, false);
    const { thread: pinned } = await t.call("thread/update", { threadId: source.id, pinned: true });
    assert.equal(pinned.pinned, true);
    assert.equal((await t.call("thread/list")).threads.find((x: Thread) => x.id === source.id).pinned, true);
    const { thread: fork } = await t.call("thread/fork", { threadId: source.id });
    assert.equal(fork.pinned, false);
    await t.close(true);
    closeLast = async () => {};
    const reloaded = await boot({ home });
    closeLast = () => reloaded.close();
    await reloaded.hello();
    assert.equal((await reloaded.call("thread/get", { threadId: source.id })).thread.pinned, true);
    assert.equal((await reloaded.call("thread/get", { threadId: fork.id })).thread.pinned, false);
    assert.equal((await reloaded.call("thread/update", { threadId: source.id, pinned: false })).thread.pinned, false);
    assert.equal((await reloaded.call("thread/list")).threads.find((x: Thread) => x.id === source.id).pinned, false);
  } finally {
    await closeLast();
    rmSync(home, { recursive: true, force: true });
  }
});

test("pin order: owner-only finite number or null, pinning appends after older unordered pins, unpinning clears it on every path", async () => {
  const t = await boot();
  try {
    const order = async (id: string) => ((await t.call("thread/get", { threadId: id })).thread as Thread).pinOrder_v1;
    // Two older pins with no order, as stored before pinOrder_v1; `b` is the newer, so clients list it first.
    const a = await t.newThread();
    const b = await t.newThread();
    const legacy = (x: Thread, updatedAt: string) => t.store.db.prepare("UPDATE threads SET json = ? WHERE id = ?").run(JSON.stringify({ ...x, pinned: true, updatedAt }), x.id);
    legacy(a, "2026-01-01T00:00:00.000Z");
    legacy(b, "2026-01-02T00:00:00.000Z");
    assert.equal(await order(a.id), undefined);
    // An older pin keeps having no order through any other write.
    assert.equal(t.store.updateThread(a.id, { title: "older pin" }).pinOrder_v1, undefined);
    legacy(t.store.requireThread(a.id), "2026-01-01T00:00:00.000Z");
    const bActivity = t.store.requireThread(b.id).updatedAt;

    // Not the owner (no hello on a tokenless loopback socket): pinning works, ordering does not.
    const c = await t.newThread();
    assert.equal(await t.errorCode("thread/update", { threadId: c.id, pinOrder_v1: 1 }), "unauthorized");
    assert.equal(await t.errorCode("thread/update", { threadId: a.id, pinOrder_v1: null }), "unauthorized");
    const { thread: pinnedC } = await t.call("thread/update", { threadId: c.id, pinned: true });
    // The older pins are numbered first in the order clients showed them (newest activity first), then the new one.
    assert.deepEqual([await order(b.id), await order(a.id), pinnedC.pinOrder_v1], [1, 2, 3]);
    assert.equal(t.store.requireThread(b.id).updatedAt, bActivity, "numbering an older pin is not activity");
    // Pinning an already pinned chat keeps its place.
    assert.equal((await t.call("thread/update", { threadId: b.id, pinned: true })).thread.pinOrder_v1, 1);

    await t.hello();
    // NaN and Infinity reach the core as null over JSON; the store treats one written locally as no order.
    for (const bad of ["1", true, {}, [2]]) assert.equal(await t.errorCode("thread/update", { threadId: c.id, pinOrder_v1: bad }), "invalid_params", String(bad));
    assert.equal(await order(c.id), 3, "a refused order writes nothing");
    assert.equal((await t.call("thread/update", { threadId: c.id, pinOrder_v1: 0.5 })).thread.pinOrder_v1, 0.5);
    assert.equal((await t.call("thread/update", { threadId: a.id, pinOrder_v1: null })).thread.pinOrder_v1, null, "null leaves a pin unordered");
    // Pinning appends after the highest order, numbering any unordered pin first so the new one is truly last.
    const d = await t.newThread();
    assert.equal((await t.call("thread/update", { threadId: d.id, pinned: true })).thread.pinOrder_v1, 3);
    assert.equal(await order(a.id), 2);
    // An explicit order in the same call wins.
    const e = await t.newThread();
    assert.equal((await t.call("thread/update", { threadId: e.id, pinned: true, pinOrder_v1: -4 })).thread.pinOrder_v1, -4);
    // On a chat left unpinned an order is dropped, not refused.
    const f = await t.newThread();
    assert.equal((await t.call("thread/update", { threadId: f.id, pinOrder_v1: 7 })).thread.pinOrder_v1, undefined);
    // Unpinning clears it; pinning again appends at the end, not at the old place.
    assert.equal((await t.call("thread/update", { threadId: c.id, pinned: false })).thread.pinOrder_v1, undefined);
    assert.equal((await t.call("thread/update", { threadId: c.id, pinned: true })).thread.pinOrder_v1, 4);

    // Every other writer goes through the same store rule: plugins (`ctx.threads.ensure`), agent and fork paths.
    assert.equal(t.store.updateThread(f.id, { pinned: true }).pinOrder_v1, 5);
    assert.equal(t.store.updateThread(f.id, { pinned: false, pinOrder_v1: 9 }).pinOrder_v1, undefined);
    const child = { ...t.store.requireThread(c.id), id: "agent-child", pinned: false };
    t.store.appendEvent({ type: "thread/created", thread: child });
    assert.equal(t.store.requireThread("agent-child").pinOrder_v1, undefined, "a copy of a pinned chat that is not pinned holds no order");
    const { thread: fork } = await t.call("thread/fork", { threadId: c.id });
    assert.equal(fork.pinOrder_v1, undefined);
    // Clearing a chat keeps its place among the pins.
    assert.equal((await t.call("thread/reset", { threadId: d.id })).thread.pinOrder_v1, 3);
  } finally {
    await t.close();
  }
});

test("pin order: a new pin still goes last after an owner's extreme order, renumbering the pins when no number is left above it", async () => {
  const t = await boot();
  try {
    await t.hello();
    const pin = async (id: string, extra: Record<string, unknown> = {}) => (await t.call("thread/update", { threadId: id, pinned: true, ...extra })).thread as Thread;
    const order = (id: string) => t.store.requireThread(id).pinOrder_v1;
    for (const extreme of [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 2 ** 53]) {
      const [low, high, unordered, next] = [await t.newThread(), await t.newThread(), await t.newThread(), await t.newThread()];
      await pin(low.id, { pinOrder_v1: -3 });
      await pin(unordered.id);
      await pin(high.id, { pinOrder_v1: extreme });
      // Left unordered after `high`: null on a chat already pinned stays null.
      await t.call("thread/update", { threadId: unordered.id, pinOrder_v1: null });
      assert.equal(order(high.id), extreme, "an extreme finite order is accepted as given");
      const appended = (await pin(next.id)).pinOrder_v1!;
      // Strictly last, finite, and the older pins keep their relative order.
      const sorted = t.store.listThreads().filter((x) => x.pinned).sort((a, b) => a.pinOrder_v1! - b.pinOrder_v1!).map((x) => x.id);
      assert.ok(Number.isFinite(appended), String(extreme));
      assert.deepEqual(sorted.slice(-4), [low.id, high.id, unordered.id, next.id], String(extreme));
      assert.equal(new Set(t.store.listThreads().filter((x) => x.pinned).map((x) => x.pinOrder_v1)).size, sorted.length, "no two pins share a number");
      for (const x of [low, high, unordered, next]) await t.call("thread/update", { threadId: x.id, pinned: false });
    }
  } finally {
    await t.close();
  }
});

test("thinking is server-owned: a manual level needs the model's listing, a model switch drops one the new model lacks, and usage names its model", async () => {
  const t = await boot();
  try {
    await t.hello();
    assert.deepEqual(
      (await t.call("models/list")).models.map((m: ModelInfo) => [m.id, m.thinkingLevels]),
      [["fake/test", ["low", "high"]], ["fake/deep", ["low"]], ["fake/plain", undefined]],
    );
    const { connections } = await t.call("connections/list");
    const create = { connectionId: connections[0].id, projectRoot: null };
    for (const thinking of ["max", "extreme", 1]) assert.equal(await t.errorCode("thread/create", { ...create, thinking }), "invalid_params", String(thinking));
    assert.equal((await t.newThread()).thinking, "auto");
    const { thread } = await t.call("thread/create", { ...create, thinking: "high" });
    assert.equal(thread.thinking, "high");
    await t.turn(thread.id, "think hard");
    assert.equal(t.requests.findLast((r) => r.cacheKey === thread.id)!.reasoningEffort, "high");
    assert.deepEqual((await t.call("thread/get", { threadId: thread.id })).thread.usage, { ...USAGE, contextWindow: null, modelId: "fake/test", costUsd: null });

    const update = async (patch: Record<string, unknown>): Promise<Thread> => (await t.call("thread/update", { threadId: thread.id, ...patch })).thread;
    assert.equal((await update({ thinking: "low" })).thinking, "low");
    assert.equal((await update({ model: "fake/deep" })).thinking, "low", "kept where the new model offers it");
    assert.equal((await update({ model: "fake/plain" })).thinking, "auto", "dropped where it does not, never claimed");
    assert.equal(await t.errorCode("thread/update", { threadId: thread.id, thinking: "low" }), "invalid_params");
    await t.turn(thread.id, "plain question");
    assert.ok(!("reasoningEffort" in t.requests.findLast((r) => r.cacheKey === thread.id)!), "automatic sends no native control");
    assert.equal((await t.call("thread/get", { threadId: thread.id })).thread.usage.modelId, "fake/plain");
  } finally {
    await t.close();
  }
});

test("thread/compact returns the summary boundary and forks carry it only when the cut keeps it", async () => {
  const t = await boot();
  try {
    await t.hello();
    assert.deepEqual(
      (await t.call("profile/tool-catalog")).tools.map((x: { name: string; pluginId: string; tier: string }) => `${x.pluginId}:${x.name}:${x.tier}`),
      ["fake:read_file:read", "core:task:exec", "core:ask_user:read", "core:todo:read", "core:memory:write", "core:list_models:read", "core:runtime_status:read", "core:harness_guide:read", "core:usage_status:read", "core:update_settings:write", "core:subagents:read", "core:wait_subagent:read", "core:pause_subagent:write", "core:resume_subagent:write", "core:inject_subagent:write", "core:cancel_subagents:exec", "core:chats_list:read", "core:chat_read:read", "core:chat_send:write", "core:workspace:write", "core:save_to_device:write", "core:artifact:write", "core:save_command:write"],
    );
    await t.call("settings/update", { patch: { toolPolicy: { task: "deny" } } });
    assert.equal((await t.call("settings/get")).tools.find((x: { name: string }) => x.name === "task").enabled, false);
    const thread = await t.newThread();
    for (const q of ["one", "two", "three", "four"]) await t.turn(thread.id, q);
    const firstEnd = (await t.events(thread.id)).find((e) => e.event.type === "turn/ended")!;
    assert.equal(await t.errorCode("thread/compact", { threadId: "missing" }), "not_found");

    const res = await t.call("thread/compact", { threadId: thread.id });
    assert.equal(res.summary, SUMMARY);
    assert.ok(Number.isSafeInteger(res.throughSeq) && res.throughSeq > 0);
    const after = (await t.call("thread/get", { threadId: thread.id })).thread;
    assert.equal(after.summary, SUMMARY);
    assert.equal(after.compactedThroughSeq, res.throughSeq);

    // Agent hides an item when its first item event is at or before compactedThroughSeq.
    const covered = (events: EventEnvelope[], through: number) => {
      const first = new Map<string, number>();
      for (const { seq, event: e } of events) if ((e.type === "item/started" || e.type === "item/completed") && !first.has(e.item.id)) first.set(e.item.id, seq);
      return [...first.values()].filter((s) => s <= through).length;
    };
    const { thread: fork } = await t.call("thread/fork", { threadId: thread.id });
    assert.equal(fork.summary, SUMMARY);
    assert.ok(covered(await t.events(thread.id), res.throughSeq) > 0);
    assert.equal(covered(await t.events(fork.id), fork.compactedThroughSeq), covered(await t.events(thread.id), res.throughSeq));

    const { thread: early } = await t.call("thread/fork", { threadId: thread.id, afterSeq: firstEnd.seq });
    assert.equal(early.summary, null, "a cut before the boundary keeps the full transcript instead");
    assert.equal(early.compactedThroughSeq, undefined);
  } finally {
    await t.close();
  }
});

test("question/resolve: a client sees the pending question, only the owner answers it, and their own written answer resumes the turn", async () => {
  const t = await boot();
  const streamed: string[] = [];
  t.ws.on("message", (d) => {
    const m: unknown = JSON.parse(String(d));
    if (isRecord(m) && m.method === "event" && isRecord(m.params) && isRecord(m.params.event) && typeof m.params.event.type === "string") streamed.push(m.params.event.type);
  });
  try {
    // Tokenless loopback may prompt before hello, but is not the owner until it says hello.
    const thread = await t.newThread();
    const other = await t.newThread();
    await t.call("subscribe", { after: 0, threadId: thread.id });
    const asked = Promise.withResolvers<QuestionRequestItem>();
    const off = t.store.onEvent((env) => env.event.type === "question/requested" && asked.resolve(env.event.request));
    await t.call("thread/prompt", { threadId: thread.id, text: "ask which build" });
    const request = await asked.promise;
    off();
    const answer = { threadId: thread.id, requestId: request.requestId, answer: "  neither: build my branch  " };
    assert.equal(await t.errorCode("question/resolve", answer), "unauthorized");

    await t.hello();
    const waiting: ThreadSnapshot = await t.call("thread/get", { threadId: thread.id });
    assert.equal(waiting.thread.status, "waiting_approval");
    assert.deepEqual(waiting.pendingQuestions, [request]);
    const refused: [Record<string, unknown>, string][] = [
      [{ ...answer, answer: " \n " }, "invalid_params"],
      [{ ...answer, answer: "x".repeat(8001) }, "invalid_params"],
      [{ threadId: thread.id, requestId: request.requestId }, "invalid_params"],
      [{ ...answer, requestId: "missing" }, "not_found"],
      [{ ...answer, threadId: other.id }, "not_found"],
      [{ ...answer, threadId: "missing-thread" }, "not_found"],
    ];
    for (const [params, code] of refused) assert.equal(await t.errorCode("question/resolve", params), code, JSON.stringify(params));
    assert.deepEqual(await t.call("question/resolve", answer), { ok: true });
    assert.equal(await t.errorCode("question/resolve", answer), "request_expired", "answered once");
    await t.agent.whenIdle(thread.id);

    const done: ThreadSnapshot = await t.call("thread/get", { threadId: thread.id });
    assert.deepEqual(done.pendingQuestions, []);
    const question = done.items.find((i) => i.kind === "question_request");
    assert.equal(question?.kind === "question_request" && question.answer, "neither: build my branch");
    const reply = done.items.findLast((i) => i.kind === "assistant_message");
    assert.equal(reply?.kind === "assistant_message" && reply.text, "read: neither: build my branch", "the model resumed with the owner's own answer, not an option");
    assert.equal(done.thread.status, "idle");
    const requestedAt = streamed.indexOf("question/requested");
    assert.ok(requestedAt >= 0 && requestedAt < streamed.indexOf("question/answered"), "the subscribed client saw both transitions");
  } finally {
    await t.close();
  }
});

test("question/resolve: a multiple question takes ticked options and/or own text over the wire and refuses anything else", async () => {
  const t = await boot();
  try {
    await t.hello();
    const thread = await t.newThread();
    const asked = Promise.withResolvers<QuestionRequestItem>();
    const off = t.store.onEvent((env) => env.event.type === "question/requested" && asked.resolve(env.event.request));
    await t.call("thread/prompt", { threadId: thread.id, text: "ask several builds" });
    const request = await asked.promise;
    off();
    assert.equal(request.multiple, true);
    const base = { threadId: thread.id, requestId: request.requestId };
    const refused: Record<string, unknown>[] = [
      base,
      { ...base, answers: [] },
      { ...base, answers: [], answer: "  " },
      { ...base, answers: "stable" },
      { ...base, answers: ["stable", 2] },
      { ...base, answers: ["beta"] },
      { ...base, answers: ["stable", "stable"] },
      { ...base, answers: [" stable "] },
      { ...base, answer: 5 },
      { ...base, answers: ["stable"], answer: "x".repeat(8001) },
    ];
    for (const params of refused) assert.equal(await t.errorCode("question/resolve", params), "invalid_params", JSON.stringify(params));
    const answered = Promise.withResolvers<Extract<ApolloEvent, { type: "question/answered" }>>();
    const off2 = t.store.onEvent((env) => env.event.type === "question/answered" && answered.resolve(env.event));
    assert.deepEqual(await t.call("question/resolve", { ...base, answers: ["nightly", "stable"], answer: " and my branch " }), { ok: true });
    off2();
    assert.deepEqual(await answered.promise, { type: "question/answered", ...base, answer: "stable; nightly; and my branch", answers: ["stable", "nightly"] });
    assert.equal(await t.errorCode("question/resolve", { ...base, answers: ["stable"] }), "request_expired");
    await t.agent.whenIdle(thread.id);
    const done: ThreadSnapshot = await t.call("thread/get", { threadId: thread.id });
    const question = done.items.find((i) => i.kind === "question_request");
    assert.deepEqual(question?.kind === "question_request" && [question.answer, question.answers], ["stable; nightly; and my branch", ["stable", "nightly"]]);
    const reply = done.items.findLast((i) => i.kind === "assistant_message");
    assert.equal(reply?.kind === "assistant_message" && reply.text, "read: - stable\n- nightly\nTheir own answer: and my branch");

    // A single question refuses `answers` over the wire.
    const single = await t.newThread();
    const asked2 = Promise.withResolvers<QuestionRequestItem>();
    const off3 = t.store.onEvent((env) => env.event.type === "question/requested" && asked2.resolve(env.event.request));
    await t.call("thread/prompt", { threadId: single.id, text: "ask which build" });
    const one = await asked2.promise;
    off3();
    assert.equal("multiple" in one, false);
    assert.equal(await t.errorCode("question/resolve", { threadId: single.id, requestId: one.requestId, answer: "stable", answers: ["stable"] }), "invalid_params");
    assert.deepEqual(await t.call("question/resolve", { threadId: single.id, requestId: one.requestId, answer: "stable" }), { ok: true });
    await t.agent.whenIdle(single.id);
  } finally {
    await t.close();
  }
});

test("thread/create on a project the owner already uses works while its folder is missing; a never-used missing path is refused", async () => {
  const t = await boot();
  const base = mkdtempSync(join(tmpdir(), "apollo-missing-project-"));
  const work = join(base, "repo");
  mkdirSync(work);
  try {
    await t.hello();
    const [conn] = (await t.call("connections/list")).connections;
    const { thread: first } = await t.call("thread/create", { connectionId: conn.id, projectRoot: work });
    // The drive goes away.
    rmSync(work, { recursive: true });
    const { thread: second } = await t.call("thread/create", { connectionId: conn.id, projectRoot: work });
    assert.deepEqual([second.projectRoot, second.projectLabel], [work, first.projectLabel], "same project and memory scope as before");
    assert.equal(await t.errorCode("thread/create", { connectionId: conn.id, projectRoot: join(base, "never-used") }), "invalid_params");
    // It runs without the folder, and says so.
    await t.turn(second.id, "hello");
    const chat = t.requests.findLast((r) => r.messages[0]?.content.includes("Project root:"));
    assert.match(chat!.messages[0].content, /Project root: none this turn\. This chat's project folder .*repo is not on its connection/);
    assert.equal(t.store.getThread(second.id)!.projectRoot, work);
  } finally {
    rmSync(base, { recursive: true, force: true });
    await t.close();
  }
});

test("thread/update moves an idle chat to a chosen workspace: validated like thread/create, history kept, refused while busy", async () => {
  const t = await boot();
  const work = mkdtempSync(join(tmpdir(), "apollo-workspace-"));
  try {
    await t.hello();
    // Like an imported chat: no workspace yet.
    const thread = await t.newThread();
    await t.turn(thread.id, "slow summary please");
    const { items: before } = await t.call("thread/get", { threadId: thread.id });
    t.store.addSessionAllow(thread.id, "exec:npm test");
    const [conn] = (await t.call("connections/list")).connections;

    const refused: [Record<string, unknown>, string][] = [
      [{ projectRoot: join(work, "missing") }, "invalid_params"],
      [{ projectRoot: 7 }, "invalid_params"],
      [{ connectionId: "nope", projectRoot: work }, "not_found"],
    ];
    for (const [params, code] of refused) assert.equal(await t.errorCode("thread/update", { threadId: thread.id, ...params }), code, JSON.stringify(params));
    assert.equal(t.store.sessionAllowKeys(thread.id).size, 1, "a refused move changes nothing");

    const { thread: moved } = await t.call("thread/update", { threadId: thread.id, connectionId: conn.id, projectRoot: work });
    const { thread: created } = await t.call("thread/create", { connectionId: conn.id, projectRoot: work });
    assert.deepEqual([moved.connectionId, moved.projectRoot, moved.projectLabel], [conn.id, work, created.projectLabel], "checked and labeled as thread/create does");
    assert.deepEqual((await t.call("thread/get", { threadId: thread.id })).items, before, "history untouched");
    assert.equal(t.store.sessionAllowKeys(thread.id).size, 0, "session approvals stay with the old workspace");
    await t.turn(thread.id, "second question");
    assert.ok(t.requests.at(-1)!.messages[0].content.includes(`Project root: ${work}`), "the next turn runs in it");

    // Busy: a turn waiting on the owner's answer, then a compaction in flight. Neither is moved.
    const asked = Promise.withResolvers<QuestionRequestItem>();
    const off = t.store.onEvent((env) => env.event.type === "question/requested" && asked.resolve(env.event.request));
    await t.call("thread/prompt", { threadId: thread.id, text: "ask which build" });
    const request = await asked.promise;
    off();
    assert.equal(await t.errorCode("thread/update", { threadId: thread.id, projectRoot: null }), "session_busy");
    assert.equal(await t.errorCode("thread/update", { threadId: thread.id, model: "anthropic/claude-opus-5-5" }), "invalid_params");
    assert.equal((await t.call("thread/update", { threadId: thread.id, thinking: "auto" })).thread.thinking, "auto", "model settings are saved for the next turn while workspace stays fixed");
    await t.call("question/resolve", { threadId: thread.id, requestId: request.requestId, answer: "stable" });
    await t.agent.whenIdle(thread.id);
    const compaction = t.call("thread/compact", { threadId: thread.id });
    while (!t.requests.some((r) => r.tools.length === 0 && r.messages.some((m) => m.content.includes("slow summary")))) await tick();
    assert.equal(await t.errorCode("thread/update", { threadId: thread.id, connectionId: conn.id }), "session_busy");
    t.gate.resolve();
    assert.equal((await compaction).summary, SUMMARY);
    assert.equal((await t.call("thread/get", { threadId: thread.id })).thread.projectRoot, work, "refused moves changed nothing");

    const { thread: plain } = await t.call("thread/update", { threadId: thread.id, projectRoot: null });
    assert.deepEqual([plain.connectionId, plain.projectRoot, plain.projectLabel], [conn.id, null, null], "back to a plain chat");
  } finally {
    await t.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test("turn-scoped forks exclude later imported turns despite late updates to old items", async () => {
  const t = await boot();
  try {
    await t.hello();
    const source = await t.newThread();
    await t.turn(source.id, "first question");
    await t.turn(source.id, "later question");
    const { thread: imported } = await t.call("thread/fork", { threadId: source.id });
    const initial: ThreadSnapshot = await t.call("thread/get", { threadId: imported.id });
    const first = initial.items.find((item) => item.kind === "user_message")!;
    assert.equal(first.kind, "user_message");
    if (first.kind !== "user_message") throw new Error("missing first prompt");
    t.store.appendEvent({ type: "item/completed", item: { ...first, text: "first question, late historical update" } });
    t.store.updateThread(imported.id, { summary: "summary includes later question", compactedThroughSeq: t.store.seq() });
    const before: ThreadSnapshot = await t.call("thread/get", { threadId: imported.id });
    const throughTurnId = before.turns[0].id;
    const { thread: fork } = await t.call("thread/fork", { threadId: imported.id, throughTurnId });
    const copied: ThreadSnapshot = await t.call("thread/get", { threadId: fork.id });
    const strip = (item: Item) => ({ ...item, id: "", threadId: "", turnId: "" });
    assert.deepEqual(copied.items.map(strip), before.items.filter((item) => item.turnId === throughTurnId).map(strip));
    assert.equal(copied.turns.length, 1);
    assert.equal(copied.thread.summary, null);
    assert.deepEqual(withoutSeq(await t.call("thread/get", { threadId: imported.id })), withoutSeq(before));
    assert.equal(await t.errorCode("thread/fork", { threadId: imported.id, throughTurnId, afterSeq: before.seq }), "invalid_params");
    assert.equal(await t.errorCode("thread/fork", { threadId: imported.id, throughTurnId: "not-this-chat" }), "not_found");
  } finally { await t.close(); }
});

test("thread/queue: add queues on a busy thread and starts an idle one, remove and steer take it off the queue", async () => {
  const t = await boot();
  try {
    await t.hello();
    const thread = await t.newThread();
    assert.equal(await t.errorCode("thread/queue/add", { threadId: thread.id, text: "  " }), "invalid_params");
    const idle = await t.call("thread/queue/add", { threadId: thread.id, text: "hang" });
    assert.equal(idle.queued, null);
    assert.equal(typeof idle.turnId, "string");
    const a = await t.call("thread/queue/add", { threadId: thread.id, text: "first" });
    const b = await t.call("thread/queue/add", { threadId: thread.id, text: "second" });
    assert.deepEqual([a.turnId, a.queued.text], [null, "first"]);
    assert.deepEqual(t.store.requireThread(thread.id).queue?.map((q) => q.id), [a.queued.id, b.queued.id]);
    assert.deepEqual(await t.call("thread/queue/remove", { threadId: thread.id, queuedId: a.queued.id }), { ok: true });
    assert.equal(await t.errorCode("thread/queue/remove", { threadId: thread.id, queuedId: a.queued.id }), "not_found");
    const { itemId } = await t.call("thread/queue/steer", { threadId: thread.id, queuedId: b.queued.id });
    assert.deepEqual(t.store.requireThread(thread.id).queue, []);
    t.gate.resolve();
    await t.agent.whenIdle(thread.id);
    const snap: ThreadSnapshot = await t.call("thread/get", { threadId: thread.id });
    const steered = snap.items.find((i) => i.id === itemId);
    assert.ok(steered?.kind === "user_message" && steered.steered && steered.turnId === idle.turnId);
  } finally {
    await t.close();
  }
});

test("shared read state survives a core restart and broadcasts to a subscribed desktop", async () => {
  const f = await boot();
  let closed = false;
  try {
    await f.hello();
    const thread = await f.newThread();
    await f.turn(thread.id, "hello");
    const activity = (await f.call("thread/activity")).activity.find((a: any) => a.threadId === thread.id);
    assert.ok(activity.replySeq > 0);
    const received: EventEnvelope[] = [];
    f.ws.on("message", d => { const m = JSON.parse(String(d)); if (m.method === "event") received.push(m.params); });
    await f.call("subscribe", { after: f.store.seq() });
    const result = await f.call("thread/read", { threadId: thread.id, throughSeq: activity.replySeq });
    assert.equal(result.readSeq, activity.replySeq);
    assert.ok(received.some(e => e.event.type === "thread/read" && e.event.threadId === thread.id));
    assert.equal(await f.errorCode("thread/read", { threadId: thread.id, throughSeq: f.store.seq() + 1 }), "invalid_params");
    assert.equal(await f.errorCode("thread/read", { threadId: thread.id, throughSeq: "all" }), "invalid_params");
    await f.close(true); closed = true;
    const restored = new Store(join(f.home, "apollo.db"));
    try { assert.deepEqual({ ...restored.listActivity().find(a => a.threadId === thread.id) }, result); }
    finally { restored.close(); rmSync(f.home, { recursive: true, force: true }); }
  } finally { if (!closed) await f.close(); }
});

test("fallback configuration validates over RPC, persists across reset/fork/restart, and permits next-turn edits while running", async () => {
  const t = await boot();
  let reopened = false;
  try {
    await t.hello();
    const [conn] = (await t.call("connections/list")).connections;
    const create = { connectionId: conn.id, projectRoot: null, model: "fake/test" };
    const fallbackChain_v1 = [{ model: "fake/deep", thinking: "low" }];
    for (const bad of [null, {}, [{ model: "fake/test" }], [{ model: "fake/nope" }], [{ model: "fake/plain", thinking: "low" }], [{ model: "fake/deep" }, { model: "fake/deep" }], Array(6).fill({ model: "fake/plain" })]) {
      assert.equal(await t.errorCode("thread/create", { ...create, fallbackChain_v1: bad }), "invalid_params", JSON.stringify(bad));
    }
    const { thread } = await t.call("thread/create", { ...create, thinking: "high", fallbackChain_v1 });
    assert.deepEqual(thread.fallbackChain_v1, fallbackChain_v1);
    assert.equal(await t.errorCode("thread/update", { threadId: thread.id, model: "fake/deep" }), "invalid_params", "changing the primary cannot introduce a duplicate");
    assert.deepEqual(t.store.requireThread(thread.id).fallbackChain_v1, fallbackChain_v1);
    await t.call("thread/prompt", { threadId: thread.id, text: "hang" });
    while (!t.requests.some(r => r.messages.some(m => m.content === "hang"))) await tick();
    await t.call("thread/queue/add", { threadId: thread.id, text: "queued" });
    const nextChain = [{ model: "fake/plain" }];
    const { thread: updated } = await t.call("thread/update", { threadId: thread.id, model: "fake/deep", thinking: "low", fallbackChain_v1: nextChain });
    assert.equal(updated.model, "fake/deep");
    assert.deepEqual(updated.fallbackChain_v1, nextChain);
    t.gate.resolve();
    await t.agent.whenIdle(thread.id);
    const requests = t.store.items(thread.id).filter(i => i.kind === "model_request");
    assert.deepEqual(requests.map(r => [r.model, r.thinking]), [["fake/test", "high"], ["fake/deep", "low"]]);
    const { thread: fork } = await t.call("thread/fork", { threadId: thread.id });
    assert.deepEqual(fork.fallbackChain_v1, nextChain);
    const { thread: reset } = await t.call("thread/reset", { threadId: thread.id });
    assert.deepEqual(reset.fallbackChain_v1, nextChain);
    assert.equal(reset.model, "fake/deep");
    assert.equal((await t.call("thread/get", { threadId: thread.id })).items.length, 0);
    const events = await t.events(thread.id);
    assert.ok(events.some(e => e.event.type === "thread/created" && e.event.thread.fallbackChain_v1?.[0].model === "fake/plain"));
    await t.close(true); reopened = true;
    const after = await boot({ home: t.home });
    try {
      await after.hello();
      assert.deepEqual((await after.call("thread/get", { threadId: thread.id })).thread.fallbackChain_v1, nextChain);
      assert.deepEqual((await after.call("thread/update", { threadId: thread.id, fallbackChain_v1: [] })).thread.fallbackChain_v1, []);
    } finally { await after.close(); }
  } finally { if (!reopened) { t.gate.resolve(); await t.agent.shutdown(); await t.close(); } }
});

test("GET /auth/provider names the owner-auth plugin's sign-in, unauthenticated, for clients that have not signed in yet", async () => {
  const h = await boot();
  try {
    const res = await fetch(`http://127.0.0.1:${h.port}/auth/provider`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      name: "Example ID",
      issuer: "https://id.example.com/oidc",
      scope: "openid email profile offline_access",
      clients: { desktop: "apollo-desktop" },
      web: false,
    });
  } finally {
    await h.close();
  }
});

// The owner's report (2026-12-02): chats made in the terminal client showed up in the app's chat list on their own.
test("a terminal chat stays out of the app's list, events and catch-up until it is sent over", { timeout: 20000 }, async () => {
  const f = await boot();
  const cli = new WebSocket(`ws://127.0.0.1:${f.port}/rpc`);
  try {
    await f.call("hello", { protocolVersion: 1, client: { app: "desktop" } });
    await new Promise((resolve, reject) => { cli.once("open", resolve); cli.once("error", reject); });
    let ids = 0;
    const waiting = new Map<number, (m: any) => void>();
    const cliEvents: EventEnvelope[] = [];
    cli.on("message", d => { const m = JSON.parse(String(d)); if (m.method === "event") cliEvents.push(m.params); else waiting.get(m.id)?.(m); });
    const cliCall = (method: string, params?: unknown): Promise<any> => new Promise((resolve, reject) => {
      const id = ++ids;
      waiting.set(id, m => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      cli.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
    await cliCall("hello", { protocolVersion: 1, client: { app: "cli" } });
    const appEvents: EventEnvelope[] = [];
    f.ws.on("message", d => { const m = JSON.parse(String(d)); if (m.method === "event") appEvents.push(m.params); });
    await f.call("subscribe", { after: f.store.seq() });
    await cliCall("subscribe", { after: f.store.seq() });
    const [conn] = (await f.call("connections/list")).connections;
    const ordinary = await f.newThread();
    const { thread } = await cliCall("thread/create", { connectionId: conn.id, projectRoot: null, terminal_v1: true });
    assert.equal(thread.terminal_v1, true);
    await cliCall("thread/prompt", { threadId: thread.id, text: "hello" });
    while (!cliEvents.some(e => e.event.type === "turn/ended" && e.threadId === thread.id)) await tick();
    const listed = async (call: (m: string) => Promise<any>) => (await call("thread/list")).threads.map((t: Thread) => t.id);
    assert.ok((await listed(cliCall)).includes(thread.id), "the terminal lists it");
    assert.deepEqual(await listed(f.call), [ordinary.id], "the app lists only its own chat");
    assert.ok(!(await f.call("thread/activity")).activity.some((a: any) => a.threadId === thread.id));
    assert.deepEqual(appEvents.filter(e => e.threadId === thread.id), [], "no live event reaches the app");
    assert.ok(appEvents.some(e => e.threadId === ordinary.id), "ordinary chats still do");
    // An app that reconnects and catches up from the start is not told either.
    appEvents.length = 0;
    await f.call("subscribe", { after: 0 });
    assert.ok(appEvents.length > 0);
    assert.deepEqual(appEvents.filter(e => e.threadId === thread.id), []);
    assert.equal(await f.errorCode("thread/update", { threadId: thread.id, terminal_v1: true }), "invalid_params", "one-way");
    assert.equal(await f.errorCode("thread/create", { connectionId: conn.id, projectRoot: null, terminal_v1: "yes" }), "invalid_params");

    appEvents.length = 0;
    const sent = (await cliCall("thread/update", { threadId: thread.id, terminal_v1: false })).thread;
    assert.equal(!!sent.terminal_v1, false);
    while (!appEvents.some(e => e.event.type === "thread/created" && e.event.thread.id === thread.id)) await tick();
    assert.ok((await listed(f.call)).includes(thread.id), "the app lists it once sent");
    assert.equal((await f.call("thread/get", { threadId: thread.id })).items.length > 0, true, "with its history");
    await cliCall("thread/prompt", { threadId: thread.id, text: "again" });
    while (!appEvents.some(e => e.event.type === "turn/ended" && e.threadId === thread.id)) await tick();
    // Sending an ordinary chat changes nothing and announces nothing.
    const before = f.store.seq();
    await f.call("thread/update", { threadId: ordinary.id, terminal_v1: false });
    assert.ok(!(await f.events(ordinary.id)).some(e => e.seq > before && e.event.type === "thread/created"));
  } finally {
    cli.close();
    await f.close();
  }
});
