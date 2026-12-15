// Apollo artifacts: the core `artifact` tool (publish/list/read), its per-action tier and approval, the durable
// `artifact/published` event and its projection, and the owner-only `artifact/list` / `artifact/get` RPCs. Client
// rendering (the sandboxed iframe and WKWebView) is tested in apps/web and apps/ios; nothing here shows a page.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { ApolloEvent, ArtifactVersion, JsonRpcResponse, Thread, ToolCallItem } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { ARTIFACT_LINK_PREFIX, ARTIFACT_READ_CHARS, ARTIFACT_TOOL, ArtifactStore, artifactTier, externalRefs, MAX_ARTIFACT_BYTES, owningThread, runArtifactTool } from "../artifacts.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { startServer, WIDGET_FRAME_CSP } from "../rpc.js";
import { Store } from "../store.js";

const PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>Sales &amp; Ops</title><style>b{color:red}</style></head><body><b>Hi</b><script>document.body.append("ok")</script></body></html>';

/** A connection's files: stat and base64/utf8 reads as the runners answer them. */
function fakeRunner(files: Record<string, Buffer | string>) {
  const reads: string[] = [];
  const writes: string[] = [];
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async (path, opts = {}) => {
      reads.push(path);
      const raw = files[path];
      if (raw === undefined) throw new Error(`no such file ${path}`);
      const b = Buffer.from(raw);
      const max = opts.maxBytes ?? b.length;
      return { text: b.subarray(0, max).toString(opts.encoding === "base64" ? "base64" : "utf8"), truncated: b.length > max };
    },
    writeFile: async (path) => void writes.push(path),
    stat: async (path) => (files[path] === undefined ? (path.endsWith("dir.html") ? { kind: "dir", size: 0 } : null) : { kind: "file", size: Buffer.byteLength(files[path]!) }),
    listDir: async () => [],
    home: async () => "/home/dev",
  };
  return { runner, reads, writes };
}

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  const at = new Date().toISOString();
  return { id, title: id, projectRoot: "/work/site", projectLabel: "site", connectionId: "local", model: "fake/test", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra } as Thread;
}

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "apollo-artifacts-"));
  const store = new Store(join(home, "apollo.db"));
  const artifacts = new ArtifactStore(home, store);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return { home, store, artifacts };
}

const parse = (output: string) => JSON.parse(output) as { id: string; title: string; version: number; url: string; bytes: number; external?: string[]; note: string };

test("publish stores a versioned blob, appends artifact/published with its metadata and returns an apollo://artifact link", async (t) => {
  const { home, store, artifacts } = setup(t);
  const root = thread("th1");
  store.appendEvent({ type: "thread/created", thread: root });
  const files: Record<string, string> = { "/work/site/index.html": PAGE };
  const { runner, writes } = fakeRunner(files);
  const seen: ApolloEvent[] = [];
  store.onEvent((e) => seen.push(e.event));

  const first = await runArtifactTool(artifacts, store, root, { action: "publish", path: "index.html" }, runner);
  assert.equal(first.isError, undefined, first.output);
  const v1 = parse(first.output);
  assert.match(v1.id, /^art_[0-9a-f]{16}$/);
  assert.deepEqual([v1.title, v1.version, v1.url, v1.bytes], ["Sales & Ops", 1, `${ARTIFACT_LINK_PREFIX}${v1.id}`, Buffer.byteLength(PAGE)]);
  assert.equal(v1.external, undefined);
  assert.deepEqual(first.locations, ["/work/site/index.html"]);

  // The event: flat ArtifactVersion fields, in the owning chat's log, no HTML.
  const published = seen.filter((e): e is Extract<ApolloEvent, { type: "artifact/published" }> => e.type === "artifact/published");
  assert.equal(published.length, 1);
  const { type, ...meta } = published[0]!;
  assert.equal(type, "artifact/published");
  assert.deepEqual(Object.keys(meta).sort(), ["at", "bytes", "external", "id", "path", "publishedBy", "sha256", "threadId", "title", "version"]);
  assert.deepEqual([meta.threadId, meta.publishedBy, meta.path, meta.version, meta.external], ["th1", "th1", "/work/site/index.html", 1, []]);
  assert.ok(!JSON.stringify(store.threadEvents("th1")).includes("document.body.append"), "the HTML never enters the event log");
  assert.equal(store.threadEvents("th1").filter((e) => e.event.type === "artifact/published").length, 1, "durable in the chat's log");

  // A new version with the same id; the title carries over unless given.
  files["/work/site/index.html"] = PAGE.replace("<b>Hi</b>", "<b>Hello</b>");
  const second = parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "/work/site/index.html", id: v1.id }, runner)).output);
  assert.deepEqual([second.id, second.version, second.title], [v1.id, 2, "Sales & Ops"]);
  const renamed = parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "index.html", id: v1.id, title: "  Q3\nreport  " }, runner)).output);
  assert.deepEqual([renamed.version, renamed.title], [3, "Q3 report"]);

  const got = artifacts.get(v1.id, 2);
  assert.equal(got.html, files["/work/site/index.html"]);
  assert.deepEqual(got.versions.map((v) => v.version), [1, 2, 3]);
  assert.equal(artifacts.get(v1.id).artifact.version, 3, "default: newest");
  assert.equal(artifacts.get(v1.id, 1).html, PAGE);
  // Content-addressed blobs under <home>/blobs/artifacts; v2 and v3 share bytes, so two blobs.
  assert.deepEqual(readdirSync(join(home, "blobs", "artifacts")).filter((n) => n.endsWith(".html")).length, 2);
  assert.deepEqual(writes, [], "nothing written on the connection");
});

test("list and read: this chat's artifacts with versions, HTML paged at the read cap", async (t) => {
  const { store, artifacts } = setup(t);
  const root = thread("th1");
  store.appendEvent({ type: "thread/created", thread: root });
  store.appendEvent({ type: "thread/created", thread: thread("other") });
  const big = `<html><body>${"x".repeat(ARTIFACT_READ_CHARS + 10)}</body></html>`;
  const { runner } = fakeRunner({ "/work/site/a.html": PAGE, "/work/site/big.htm": big });
  const a = parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "a.html" }, runner)).output);
  const b = parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "big.htm", title: "Big" }, runner)).output);
  await runArtifactTool(artifacts, store, thread("other"), { action: "publish", path: "a.html" }, runner);

  const listed = JSON.parse((await runArtifactTool(artifacts, store, root, { action: "list" }, runner)).output) as { artifacts: { id: string; title: string; url: string; versions: { version: number }[] }[] };
  assert.deepEqual(new Set(listed.artifacts.map((x) => x.id)), new Set([a.id, b.id]), "only this chat's");
  assert.equal(listed.artifacts.find((x) => x.id === b.id)!.url, `apollo://artifact/${b.id}`);

  const page1 = await runArtifactTool(artifacts, store, root, { action: "read", id: b.id }, runner);
  assert.match(page1.output, new RegExp(`^Big · ${b.id} v1 of 1 · ${big.length} characters · from /work/site/big\\.htm\\n`));
  assert.match(page1.output, new RegExp(`continue with offset=${ARTIFACT_READ_CHARS}\\]$`));
  const page2 = await runArtifactTool(artifacts, store, root, { action: "read", id: b.id, offset: ARTIFACT_READ_CHARS }, runner);
  assert.ok(page2.output.endsWith("xxxxxxxxxx</body></html>"), page2.output.slice(-40));
  assert.doesNotMatch(page2.output, /continue with offset/);
  assert.equal((await runArtifactTool(artifacts, store, root, { action: "read", id: a.id, version: 2 }, runner)).isError, true, "no v2");
  const otherId = artifacts.list("other")[0]!.id;
  assert.match((await runArtifactTool(artifacts, store, root, { action: "read", id: otherId }, runner)).output, /no artifact .* in this chat/);
  assert.match((await runArtifactTool(artifacts, store, root, { action: "publish", path: "a.html", id: otherId }, runner)).output, /no artifact .* in this chat/, "another chat's id cannot get a version here");
});

test("publish refuses non-HTML, oversize, non-UTF-8, missing, empty and malformed calls before storing anything", async (t) => {
  const { store, artifacts } = setup(t);
  const root = thread("th1");
  store.appendEvent({ type: "thread/created", thread: root });
  const { runner, reads } = fakeRunner({
    "/work/site/notes.txt": "hi",
    "/work/site/page.svg": "<svg/>",
    "/work/site/huge.html": Buffer.alloc(MAX_ARTIFACT_BYTES + 1, 0x61),
    "/work/site/latin1.html": Buffer.from([0x3c, 0x62, 0x3e, 0xe9, 0x3c]),
    "/work/site/nul.html": "<b>\0</b>",
    "/work/site/blank.html": "  \n",
  });
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ action: "publish", path: "notes.txt" }, /not an \.html or \.htm file/],
    [{ action: "publish", path: "page.svg" }, /not an \.html or \.htm file/],
    [{ action: "publish", path: "huge.html" }, /limit is 2097152 bytes \(2 MB\)/],
    [{ action: "publish", path: "latin1.html" }, /not UTF-8 text/],
    [{ action: "publish", path: "nul.html" }, /not UTF-8 text/],
    [{ action: "publish", path: "blank.html" }, /is empty/],
    [{ action: "publish", path: "missing.html" }, /does not exist/],
    [{ action: "publish", path: "dir.html" }, /is not a file/],
    [{ action: "publish" }, /needs the path/],
    [{ action: "publish", path: "a.html", id: "../../etc" }, /not an artifact id/],
    [{ action: "publish", path: "a.html", id: "art_0000000000000000" }, /no artifact art_0000000000000000 in this chat/],
    [{ action: "publish", path: "a.html", version: 2 }, /version and offset are for read/],
    [{ action: "delete" }, /action must be/],
    [{ action: "list", extra: 1 }, /unexpected parameter extra/],
    [{ action: "read" }, /read needs the artifact's id/],
    [{ action: "read", id: "nope" }, /must be an artifact id/],
  ];
  for (const [input, message] of cases) {
    reads.length = 0;
    const r = await runArtifactTool(artifacts, store, root, input, runner);
    if (input.id !== undefined || input.action !== "publish" || input.version !== undefined) assert.deepEqual(reads, [], `refused before reading: ${JSON.stringify(input)}`);
    assert.equal(r.isError, true, JSON.stringify(input));
    assert.match(r.output, message, JSON.stringify(input));
  }
  // A relative path needs a project folder.
  const plain = thread("plain", { projectRoot: null });
  assert.match((await runArtifactTool(artifacts, store, plain, { action: "publish", path: "a.html" }, runner)).output, /relative and this chat has no project folder/);
  // Windows project roots resolve with backslashes.
  const win = fakeRunner({ "C:\\work\\site\\index.html": PAGE });
  const winThread = thread("win", { projectRoot: "C:\\work\\site" });
  store.appendEvent({ type: "thread/created", thread: winThread });
  assert.equal(parse((await runArtifactTool(artifacts, store, winThread, { action: "publish", path: "index.html" }, win.runner)).output).version, 1);
  assert.deepEqual(win.reads, ["C:\\work\\site\\index.html"]);
  assert.equal(store.threadEvents("th1").filter((e) => e.event.type === "artifact/published").length, 0, "nothing published for th1");
});

test("external URLs are reported in the result and the event; w3.org namespaces and inline data are not", async (t) => {
  const { store, artifacts } = setup(t);
  const root = thread("th1");
  store.appendEvent({ type: "thread/created", thread: root });
  const html = `<html><head><link rel="stylesheet" href="https://cdn.example.com/a.css"><script src="//unpkg.com/x.js"></script></head>
<body><svg xmlns="http://www.w3.org/2000/svg"></svg><img src="data:image/png;base64,AAAA"><div style="background:url('http://img.example.org/bg.png')"></div>
<script>// a comment, e.g. this
fetch("https://api.example.net/v1?q=1");</script></body></html>`;
  assert.deepEqual(externalRefs(html), ["https://cdn.example.com/a.css", "//unpkg.com/x.js", "http://img.example.org/bg.png", "https://api.example.net/v1?q=1"]);
  const { runner } = fakeRunner({ "/work/site/x.html": html });
  const r = parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "x.html" }, runner)).output);
  assert.equal(r.external?.length, 4);
  assert.match(r.note, /references 4 external URLs; the viewer has no network/);
  assert.deepEqual(artifacts.get(r.id).artifact.external, r.external);
  assert.equal(externalRefs(Array.from({ length: 40 }, (_, i) => `https://h${i}.example.com/`).join(" ")).length, 20, "capped");
});

test("an agent's artifact belongs to the root chat of its tree; forks keep their own", async (t) => {
  const { store, artifacts } = setup(t);
  const root = thread("root");
  const child = thread("child", { lineageKind: "subagent", parentThreadId: "root", depth: 1 });
  const grandchild = thread("grand", { lineageKind: "subagent", parentThreadId: "child", depth: 2 });
  const fork = thread("fork", { lineageKind: "fork", parentThreadId: "root" });
  for (const th of [root, child, grandchild, fork]) store.appendEvent({ type: "thread/created", thread: th });
  assert.equal(owningThread(store, grandchild).id, "root");
  assert.equal(owningThread(store, fork).id, "fork");
  const { runner } = fakeRunner({ "/work/site/a.html": PAGE });
  const r = parse((await runArtifactTool(artifacts, store, grandchild, { action: "publish", path: "a.html" }, runner)).output);
  const v = artifacts.get(r.id).artifact;
  assert.deepEqual([v.threadId, v.publishedBy], ["root", "grand"]);
  assert.equal(store.threadEvents("root").filter((e) => e.event.type === "artifact/published").length, 1, "in the root chat's log");
  // The parent revises its agent's page.
  assert.equal(parse((await runArtifactTool(artifacts, store, root, { action: "publish", path: "a.html", id: r.id }, runner)).output).version, 2);
  assert.deepEqual(artifacts.list("root").map((a) => a.versions.length), [2]);
  assert.deepEqual(artifacts.list("child"), []);
  // Deleting the chat drops its list.
  store.appendEvent({ type: "thread/deleted", threadId: "root" });
  assert.deepEqual(artifacts.list("root"), []);
});

test("tier: publish is write, list and read are read", () => {
  assert.equal(ARTIFACT_TOOL.tier, "write");
  assert.equal(artifactTier({ action: "publish", path: "a.html" }), "write");
  assert.equal(artifactTier({ action: "list" }), "read");
  assert.equal(artifactTier({ action: "read", id: "art_0000000000000000" }), "read");
  assert.equal(artifactTier({}), "write", "unknown actions take the stricter tier");
  assert.equal(artifactTier("nope"), "write");
});

/** Each prompt's text is a JSON list of tool calls the model makes; after the results it replies "done". */
function scriptedPlugin(requests: ProviderRequest[]): PluginHandle {
  return {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req): AsyncIterable<ProviderEvent> {
        requests.push({ ...req, signal: undefined });
        if (req.messages.at(-1)?.role === "tool") {
          yield { type: "text", text: "done" };
          return yield { type: "done", finishReason: "stop", usage: null };
        }
        const user = req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "[]";
        const calls = JSON.parse(user.slice(user.indexOf("["))) as Record<string, unknown>[];
        for (const [i, input] of calls.entries()) yield { type: "tool_call", id: `c${requests.length}_${i}`, name: "artifact", arguments: JSON.stringify(input) };
        yield { type: "done", finishReason: "tool_calls", usage: null };
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => { throw new Error("artifact is a core tool, never a plugin's"); },
    callRpc: async () => null,
    stop: async () => {},
  };
}

function agentSetup(t: TestContext, autonomy: Thread["autonomy"], mode: Thread["mode"] = "normal", withArtifacts = true) {
  const { home, store, artifacts } = setup(t);
  const requests: ProviderRequest[] = [];
  const plugins = new PluginRegistry();
  plugins.add(scriptedPlugin(requests));
  const files: Record<string, string> = { "/work/site/index.html": PAGE };
  const { runner } = fakeRunner(files);
  const agent = new Agent({ store, plugins, runnerFor: () => runner, ...(withArtifacts ? { artifacts } : {}), approvalTimeoutMs: 5_000 });
  store.appendEvent({ type: "thread/created", thread: thread("th1", { autonomy, mode }) });
  const calls = () => store.snapshot("th1").items.filter((i): i is ToolCallItem => i.kind === "tool_call");
  return { home, store, artifacts, agent, requests, files, calls };
}

test("through the agent: offered as a core tool; publish asks under autonomy off, list and read never ask", async (t) => {
  const { store, agent, requests, calls } = agentSetup(t, "off");
  const asked: string[] = [];
  store.onEvent(({ event }) => {
    if (event.type !== "approval/requested") return;
    asked.push(event.request.toolName);
    queueMicrotask(() => agent.resolveApproval("th1", event.request.requestId, "allow_once"));
  });
  agent.prompt("th1", JSON.stringify([{ action: "publish", path: "index.html" }]));
  await agent.whenIdle("th1");
  assert.ok(requests[0]!.tools.some((tool) => tool.name === "artifact"), "offered");
  const [publish] = calls();
  assert.deepEqual([publish!.tier, publish!.status, asked], ["write", "completed", ["artifact"]]);
  const id = parse(publish!.output!).id;
  const approval = store.snapshot("th1").items.find((i) => i.kind === "approval_request");
  assert.equal(approval?.kind === "approval_request" && approval.tier, "write");

  agent.prompt("th1", JSON.stringify([{ action: "list" }, { action: "read", id }]));
  await agent.whenIdle("th1");
  const [, list, read] = calls();
  assert.deepEqual([list!.tier, list!.status, read!.tier, read!.status], ["read", "completed", "read", "completed"]);
  assert.deepEqual(asked, ["artifact"], "no approval for list or read");
  assert.match(read!.output!, /document\.body\.append/);
});

test("through the agent: a denied publish stores nothing; plan mode refuses publish but allows list", async (t) => {
  const denied = agentSetup(t, "off");
  denied.store.onEvent(({ event }) => {
    if (event.type === "approval/requested") queueMicrotask(() => denied.agent.resolveApproval("th1", event.request.requestId, "deny", "not now"));
  });
  denied.agent.prompt("th1", JSON.stringify([{ action: "publish", path: "index.html" }]));
  await denied.agent.whenIdle("th1");
  assert.equal(denied.calls()[0]!.status, "denied");
  assert.deepEqual(denied.artifacts.list("th1"), []);

  const plan = agentSetup(t, "high", "plan");
  plan.agent.prompt("th1", JSON.stringify([{ action: "publish", path: "index.html" }, { action: "list" }]));
  await plan.agent.whenIdle("th1");
  assert.ok(!plan.requests[0]!.tools.some((tool) => tool.name === "artifact"), "plan mode offers only read-tier tool definitions");
  const [publish, list] = plan.calls();
  assert.deepEqual([publish!.status, publish!.output], ["denied", "Denied: plan mode allows only read-only tools."]);
  assert.equal(list!.status, "completed");
  assert.deepEqual(plan.artifacts.list("th1"), []);
});

test("without an artifact store the tool is not offered", async (t) => {
  const { agent, requests } = agentSetup(t, "high", "normal", false);
  agent.prompt("th1", "[]");
  await agent.whenIdle("th1");
  assert.ok(!requests[0]!.tools.some((tool) => tool.name === "artifact"));
});

async function rpcBoot(t: TestContext, headers?: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "apollo-artifacts-rpc-"));
  const web = join(home, "web");
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const plugins = new PluginRegistry();
  plugins.add(scriptedPlugin([]));
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const attachments = new AttachmentStore(home, store.db);
  const artifacts = new ArtifactStore(home, store);
  const files: Record<string, string> = { "/work/site/index.html": PAGE };
  const agent = new Agent({ store, plugins, attachments, artifacts, runnerFor: () => fakeRunner(files).runner });
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Apollo</title>");
  writeFileSync(join(web, "artifact-frame.html"), "<!doctype html><title>artifact host</title>");
  const server = await startServer({ store, plugins, connections, agent, attachments, artifacts, config, serverVersion: "test", home }, "127.0.0.1", 0, { root: web });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, { headers });
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => { const m = JSON.parse(String(d)) as JsonRpcResponse; if (typeof m.id === "number") pending.get(m.id)?.(m); });
  const raw = (method: string, params?: unknown) => new Promise<JsonRpcResponse>((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  const call = async (method: string, params?: unknown): Promise<any> => { const r = await raw(method, params); assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`); return r.result; };
  const code = async (method: string, params?: unknown) => ((await raw(method, params)).error?.data as { code?: string } | undefined)?.code;
  t.after(async () => { ws.close(); await server.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  return { store, artifacts, agent, files, call, code, port: server.port };
}

test("artifact/list and artifact/get: owner-only, round-trip the stored HTML with every version, validate ids", async (t) => {
  const f = await rpcBoot(t);
  // Tokenless loopback before hello is not the owner.
  assert.equal(await f.code("artifact/list", { threadId: "th1" }), "unauthorized");
  assert.equal(await f.code("artifact/get", { id: "art_0000000000000000" }), "unauthorized");
  await f.call("hello", { protocolVersion: 1 });
  const { connections: list } = await f.call("connections/list");
  const { thread: th } = await f.call("thread/create", { connectionId: list[0].id, projectRoot: null });
  assert.deepEqual(await f.call("artifact/list", { threadId: th.id }), { artifacts: [] });
  const owner = f.store.requireThread(th.id);
  const { runner } = fakeRunner(f.files);
  const v1 = parse((await runArtifactTool(f.artifacts, f.store, owner, { action: "publish", path: "/work/site/index.html" }, runner)).output);
  f.files["/work/site/index.html"] = "<p>two</p>";
  await runArtifactTool(f.artifacts, f.store, owner, { action: "publish", path: "/work/site/index.html", id: v1.id }, runner);

  const listed = await f.call("artifact/list", { threadId: th.id });
  assert.equal(listed.artifacts.length, 1);
  assert.deepEqual([listed.artifacts[0].id, listed.artifacts[0].title, listed.artifacts[0].versions.map((v: ArtifactVersion) => v.version)], [v1.id, "Sales & Ops", [1, 2]]);
  const newest = await f.call("artifact/get", { id: v1.id });
  assert.deepEqual([newest.artifact.version, newest.html, newest.versions.length], [2, "<p>two</p>", 2]);
  assert.equal((await f.call("artifact/get", { id: v1.id, version: 1 })).html, PAGE);
  for (const id of ["../../etc/passwd", "ART_0000000000000000", 42, undefined]) assert.equal(await f.code("artifact/get", { id }), "invalid_params", String(id));
  for (const version of [0, -1, 1.5, "2"]) assert.equal(await f.code("artifact/get", { id: v1.id, version }), "invalid_params", String(version));
  assert.equal(await f.code("artifact/get", { id: "art_0000000000000000" }), "not_found");
  assert.equal(await f.code("artifact/get", { id: v1.id, version: 9 }), "not_found");
  assert.equal(await f.code("artifact/list", { threadId: "missing" }), "not_found");
  // The event reaches clients through replay like any other.
  const replay = await f.call("events/replay", { after: 0, threadId: th.id, limit: 5000 });
  assert.deepEqual(replay.events.filter((e: { event: ApolloEvent }) => e.event.type === "artifact/published").map((e: { event: ArtifactVersion }) => e.event.version), [1, 2]);
  await f.call("thread/delete", { threadId: th.id });
  assert.equal(await f.code("artifact/list", { threadId: th.id }), "not_found");
});

test("a proxied peer without an owner token cannot list or read artifacts", async (t) => {
  const f = await rpcBoot(t, { "X-Forwarded-For": "198.51.100.9" });
  assert.equal(await f.code("hello", { protocolVersion: 1, token: "forged-jwt" }), "unauthorized");
  assert.equal(await f.code("artifact/list", { threadId: "th1" }), "unauthorized");
  assert.equal(await f.code("artifact/get", { id: "art_0000000000000000" }), "unauthorized");
});

test("the artifact host page is served with the widget frame's no-network policy, the app with its own", async (t) => {
  const f = await rpcBoot(t);
  const frame = await fetch(`http://127.0.0.1:${f.port}/artifact-frame.html`);
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get("content-security-policy"), WIDGET_FRAME_CSP);
  assert.ok(!/connect-src|https?:/.test(WIDGET_FRAME_CSP), "nothing reachable from the page");
  const app = await fetch(`http://127.0.0.1:${f.port}/`);
  assert.match(app.headers.get("content-security-policy") ?? "", /frame-src 'self'/, "the app may frame only its own host pages, so a frame cannot navigate off-site");
  assert.ok(readFileSync(new URL("../../../../apps/web/public/artifact-frame.html", import.meta.url), "utf8").includes("Content-Security-Policy"), "the shipped host page carries its own policy too");
});
