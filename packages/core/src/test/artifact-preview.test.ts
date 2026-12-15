// Command job artifact previews: an image on a Windows connection reaches a durable, integrity-checked chat attachment
// through the existing tool-image path (ToolResult.images -> agent.ts -> AttachmentStore -> ToolCallItem.attachments),
// with provenance, without writing anything on the connection or the owner's device, and without a bulk copy.
// Rendering in a client is not tested here: the attachment existing is not proof that anything was displayed.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateSync } from "node:zlib";
import type { CommandJobDriver, DirEntry, ProviderEvent, Runner, ToolDefinition } from "@apollo/plugin-sdk";
import type { Thread, ToolCallItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { CommandJobs, MAX_SHOW_IMAGES, runCommandJobTool, type CommandToolContext } from "../command-jobs.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

/** A real, complete PNG of `w`×`h` pixels of one colour, so each preview has distinct bytes. */
function png(w: number, h: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const WIN_BASE = "C:\\Users\\dev\\AppData\\Local\\Apollo\\command-jobs";
const windows = { dialect: "windows" as const, shell: "powershell" as const, nativePowerShell: true };

/** A Windows connection: job files under %LOCALAPPDATA%, paths with backslashes. Records every read and write. */
function windowsConnection(files: Record<string, Buffer>) {
  const reads: string[] = [];
  const writes: string[] = [];
  const listed: string[] = [];
  const runner = {
    readFile: async (path: string, opts: { encoding?: string; maxBytes?: number } = {}) => {
      reads.push(path);
      const b = files[path];
      if (!b) throw new Error(`read ${path} failed: Cannot find path '${path}' because it does not exist.`);
      const max = opts.maxBytes ?? b.length;
      return { text: b.subarray(0, max).toString(opts.encoding === "base64" ? "base64" : "utf8"), truncated: b.length > max };
    },
    writeFile: async (path: string) => void writes.push(path),
    listDir: async (path: string): Promise<DirEntry[]> => {
      listed.push(path);
      const prefix = `${path}\\`;
      return Object.keys(files).filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("\\")).map((p) => ({ name: p.slice(prefix.length), kind: "file", size: files[p]!.length }));
    },
    home: async () => "C:\\Users\\dev",
  } as unknown as Runner;
  const driver: CommandJobDriver = {
    dialect: "windows",
    path: (dir, name) => `${dir.replace(/[\\/]+$/, "")}\\${name.replaceAll("/", "\\")}`,
    prepare: async (_r, id) => `${WIN_BASE}\\${id}`,
    launch: async () => ({ launcherPid: 9000 }),
    snapshot: async () => ({ observation: { missing: false, pid: 9001, alive: true, pidReused: false, identityChecked: true, exitCode: null, cancel: null, bytes: { stdout: 0, stderr: 0 } }, chunks: [] }),
    cancel: async () => "terminated",
  };
  return { runner, driver, reads, writes, listed };
}

const IMAGES = { "worm-single.png": png(3, 2, [200, 40, 40]), "worm-bent.png": png(4, 4, [40, 200, 40]), "worm-crowd.png": png(8, 5, [40, 40, 200]) };

async function startJob(t: TestContext, files: (dir: string) => Record<string, Buffer>, connectionId = "win-pc") {
  const store: Record<string, Buffer> = {};
  const conn = windowsConnection(store);
  const jobs = new CommandJobs({ db: new DatabaseSync(":memory:"), runnerFor: (id) => { if (id !== "win-pc") throw new Error(`no connection ${id}`); return conn.runner; }, driverFor: () => conn.driver, pollMs: 0 });
  t.after(() => jobs.close());
  const job = await jobs.start({ threadId: "th1", turnId: "u1", toolCallId: "c0", connectionId, projectRoot: "C:\\work\\worms" }, windows, { command: "python render.py" });
  Object.assign(store, files(job.dir!));
  return { jobs, job, ...conn };
}
const art = (dir: string, rel: string) => `${dir}\\artifacts\\${rel.replaceAll("/", "\\")}`;

test("show: a Windows job's previews become tool images with provenance; nothing written, only the named files read", async (t) => {
  const { jobs, job, reads, writes } = await startJob(t, (dir) => ({
    ...Object.fromEntries(Object.entries(IMAGES).map(([n, b]) => [art(dir, `previews/${n}`), b])),
    [art(dir, "previews/huge-sheet.png")]: png(2, 2, [0, 0, 0]),
    [art(dir, "notes.txt")]: Buffer.from("not an image"),
  }));
  const ctx: CommandToolContext = { threadId: "th1", turnId: "u1", toolCallId: "c1", connectionId: "win-pc", projectRoot: "C:\\work\\worms", target: windows, signal: new AbortController().signal };
  const r = await runCommandJobTool(jobs, "command_artifact", { jobId: job.id, action: "show", names: ["previews/worm-single.png", "previews/worm-bent.png", "previews/worm-crowd.png"] }, ctx);
  assert.equal(r.isError, false, r.output);
  assert.deepEqual(r.images!.map((i) => [i.name, i.mimeType, i.dataBase64]), Object.entries(IMAGES).map(([n, b]) => [n, "image/png", b.toString("base64")]));
  for (const [n, b] of Object.entries(IMAGES))
    assert.ok(r.output.includes(`stored for inline display: ${n} · image/png · ${b.length} bytes · sha256 ${sha(b)} · win-pc:${art(job.dir!, `previews/${n}`)}`), r.output);
  assert.match(r.output, /Apollo cannot confirm a client has rendered them/);
  assert.doesNotMatch(r.output, /iVBOR/, "no image bytes in the text");
  assert.deepEqual(reads, Object.keys(IMAGES).map((n) => art(job.dir!, `previews/${n}`)), "exactly the named files, no bulk copy");
  assert.deepEqual(writes, [], "nothing written on the connection (no Downloads copy either: the runner is the only writer)");

  const mixed = await runCommandJobTool(jobs, "command_artifact", { jobId: job.id, action: "show", names: ["notes.txt", "missing.png"] }, ctx);
  assert.equal(mixed.isError, true);
  assert.equal(mixed.images, undefined);
  assert.match(mixed.output, /not shown: notes\.txt: .*not a complete PNG, JPEG, GIF or WebP image/);
  assert.match(mixed.output, /not shown: missing\.png: .*does not exist/);
  assert.match(mixed.output, /Nothing was stored for display\./);
});

test("show refuses another connection, paths outside the artifacts folder, logs and oversized requests before reading", async (t) => {
  const { jobs, job, reads } = await startJob(t, (dir) => ({ [art(dir, "a.png")]: IMAGES["worm-single.png"] }));
  const show = (names: unknown, connectionId = "win-pc") => jobs.showArtifacts("th1", job.id, names as string[], { connectionId });
  await assert.rejects(show(["a.png"], "local"), /ran on connection win-pc, but this chat now uses local; Apollo does not switch connections/);
  for (const bad of ["..\\secrets.png", "C:\\Users\\dev\\Desktop\\x.png", "\\\\server\\share\\x.png", "/etc/x.png", "a/../../x.png"])
    await assert.rejects(show([bad]), /relative path inside the job's artifacts folder/, bad);
  await assert.rejects(show([]), /1–8 image paths/);
  await assert.rejects(show(Array.from({ length: MAX_SHOW_IMAGES + 1 }, (_, i) => `${i}.png`)), /1–8 image paths/);
  await assert.rejects(show(["a.png", "a.png"]), /must not repeat/);
  await assert.rejects(jobs.showArtifacts("th2", job.id, ["a.png"], { connectionId: "win-pc" }), /no command job .* in this chat/);
  assert.deepEqual(reads, [], "refused before any read");
  // For show, "stdout" is only a name inside the artifacts folder, never the job's log.
  const log = await show(["stdout"]);
  assert.deepEqual([log.images, reads], [[], [`${job.dir}\\artifacts\\stdout`]]);
});

test("list: one level of the artifacts folder through the job's connection", async (t) => {
  const { jobs, job, listed } = await startJob(t, (dir) => ({ [art(dir, "worm-single.png")]: IMAGES["worm-single.png"], [art(dir, "log.txt")]: Buffer.from("x") }));
  const ctx: CommandToolContext = { threadId: "th1", turnId: null, toolCallId: null, connectionId: "win-pc", projectRoot: null, target: windows, signal: new AbortController().signal };
  const r = await runCommandJobTool(jobs, "command_artifact", { jobId: job.id, action: "list" }, ctx);
  assert.equal(r.isError, undefined);
  assert.deepEqual(listed, [`${job.dir}\\artifacts`]);
  assert.match(r.output, new RegExp(`worm-single\\.png \\(${IMAGES["worm-single.png"].length} bytes\\)`));
  assert.equal((await runCommandJobTool(jobs, "command_artifact", { jobId: job.id, action: "save" }, ctx)).isError, true, "no save/export action here");
});

test("Windows preview through the core's registered command_artifact tool lands as a durable, integrity-checked ToolCallItem attachment across a restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "apollo-preview-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dbPath = join(home, "core.db");
  const { jobs, job, writes } = await startJob(t, (dir) => ({ [art(dir, "previews/worm-single.png")]: IMAGES["worm-single.png"], [art(dir, "previews/worm-crowd.png")]: IMAGES["worm-crowd.png"] }));

  const store = new Store(dbPath);
  const attachments = new AttachmentStore(home, store.db);
  // The provider plugin contributes no tools: command_artifact is the core's own tool (AgentDeps.commandJobs).
  const tools: ToolDefinition[] = [];
  let call = 0;
  let offered: string[] = [];
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req): AsyncIterable<ProviderEvent> {
        if (call++ === 0) {
          offered = req.tools.map((tool) => tool.name);
          yield { type: "tool_call", id: "p1", name: "command_artifact", arguments: JSON.stringify({ jobId: job.id, action: "show", names: ["previews/worm-single.png", "previews/worm-crowd.png"] }) };
          yield { type: "done", finishReason: "tool_calls", usage: null };
        } else {
          yield { type: "text", text: "previews attached" };
          yield { type: "done", finishReason: "stop", usage: null };
        }
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => { throw new Error("command tools are dispatched by the core, never by a plugin"); },
    callRpc: async () => null,
    stop: async () => {},
  });
  // The chat's own runner (context files etc.); the preview never goes through it and nothing may be written.
  const chatWrites: string[] = [];
  const chatRunner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async (path) => void chatWrites.push(path),
    stat: async () => null,
    listDir: async () => [],
    home: async () => "C:\\Users\\dev",
  };
  // The chat's SSH PowerShell connection identity, as bin.ts derives it; it fixes the job target the core passes on.
  const agent = new Agent({ store, plugins, runnerFor: () => chatRunner, attachments, commandJobs: jobs, connectionIdentity: () => ({ id: "win-pc", kind: "ssh", revision: "0123456789abcdef", shell: "powershell" }) });
  const at = new Date().toISOString();
  const thread: Thread = { id: "th1", title: "worms", projectRoot: "C:\\work\\worms", projectLabel: "worms", connectionId: "win-pc", model: "fake/test", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } as Thread;
  store.appendEvent({ type: "thread/created", thread });
  agent.prompt("th1", "show me the worm previews");
  await agent.whenIdle("th1");

  const item = store.snapshot("th1").items.find((i): i is ToolCallItem => i.kind === "tool_call")!;
  assert.ok(offered.includes("command_artifact") && offered.includes("command_start"), "the core offers its command tools");
  assert.equal(item.tier, "read");
  assert.equal(item.status, "completed", item.output ?? "");
  assert.deepEqual(item.attachments?.map((a) => [a.name, a.mimeType, a.size]), [["worm-single.png", "image/png", IMAGES["worm-single.png"].length], ["worm-crowd.png", "image/png", IMAGES["worm-crowd.png"].length]]);
  assert.match(item.output!, new RegExp(`sha256 ${sha(IMAGES["worm-single.png"])} · win-pc:C:\\\\Users\\\\dev\\\\AppData`));
  assert.ok(!JSON.stringify(store.threadEvents("th1")).includes(IMAGES["worm-single.png"].toString("base64")), "no image bytes in the event log");
  assert.deepEqual([writes, chatWrites], [[], []], "no copy written anywhere through a runner");
  const ids = item.attachments!.map((a) => a.id);
  attachments.close();
  store.close();

  // Restart: a fresh store reads the same item and the blobs back, byte for byte, hash-checked by AttachmentStore.read.
  const store2 = new Store(dbPath);
  const attachments2 = new AttachmentStore(home, store2.db);
  t.after(() => { attachments2.close(); store2.close(); });
  const again = store2.snapshot("th1").items.find((i): i is ToolCallItem => i.kind === "tool_call")!;
  assert.deepEqual(again.attachments?.map((a) => a.id), ids);
  for (const [id, original] of [[ids[0]!, IMAGES["worm-single.png"]], [ids[1]!, IMAGES["worm-crowd.png"]]] as const) {
    const { bytes } = attachments2.read(id);
    assert.ok(bytes.equals(original), "stored copy is identical to the original on the connection");
    assert.equal(sha(bytes), sha(original));
  }
});
