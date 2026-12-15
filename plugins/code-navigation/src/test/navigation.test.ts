import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PathGuard, type DirEntry, type ExecResult, type Runner, type ToolContext } from "@apollo/plugin-sdk";
import { LspSession } from "../lsp.js";
import { columnOf, navigate, type NavConfig } from "../navigate.js";
import { place } from "../paths.js";
import { Registry } from "../servers.js";
import { Cancelled, type Session } from "../session.js";
import { readConfig } from "../settings.js";
import { TsserverSession } from "../tsserver.js";

const fixtures = fileURLToPath(new URL("../../fixtures/", import.meta.url));
const tsBasic = join(fixtures, "ts-basic");
const fakeLsp = join(fixtures, "fake-lsp.mjs");
/** The repository's own TypeScript (a root devDependency); tests never install anything. */
const tsserverPath = createRequire(import.meta.url).resolve("typescript/lib/tsserver.js");
const noGuard = new PathGuard([]);

/** Runner over this machine's files, as the core's local runner behaves for stat/readFile/listDir. */
class LocalRunner implements Runner {
  stats: string[] = [];
  async exec(): Promise<ExecResult> {
    throw new Error("code navigation must not run commands for lsp calls");
  }
  async readFile(path: string) {
    return { text: readFileSync(path, "utf8"), truncated: false };
  }
  async writeFile(): Promise<void> {
    throw new Error("read-only");
  }
  async stat(path: string) {
    this.stats.push(path);
    if (!existsSync(path)) return null;
    const s = statSync(path);
    return { kind: s.isDirectory() ? ("dir" as const) : s.isFile() ? ("file" as const) : ("other" as const), size: s.size };
  }
  async listDir(path: string): Promise<DirEntry[]> {
    return readdirSync(path, { withFileTypes: true }).map((d) => ({ name: d.name, kind: d.isDirectory() ? "dir" : "file", size: null }));
  }
  async home() {
    return tmpdir();
  }
}

/** A runner on another machine: it sees none of this machine's files, only the contents it is given. */
class RemoteRunner extends LocalRunner {
  constructor(private readonly files: Record<string, string> = {}) {
    super();
  }
  override async stat(path: string) {
    this.stats.push(path);
    return path in this.files ? { kind: "file" as const, size: Buffer.byteLength(this.files[path]) } : null;
  }
  override async readFile(path: string, opts?: { maxBytes?: number; encoding?: "utf8" | "base64" }) {
    if (!(path in this.files)) throw new Error(`ENOENT: ${path}`);
    const b = Buffer.from(this.files[path]);
    const max = opts?.maxBytes ?? b.length;
    return { text: b.subarray(0, max).toString(opts?.encoding ?? "utf8"), truncated: b.length > max };
  }
}

const ctxFor = (runner: Runner, projectRoot: string | null, connection?: { id: string; kind: string }, signal = new AbortController().signal): ToolContext =>
  ({ threadId: "t", toolCallId: "c", projectRoot, runner, signal, progress: () => {}, ...(connection && { connection }) }) as ToolContext;
const local = { id: "local", kind: "local" };

/** navigate, with a thrown error turned into the result the tool wrapper would return. */
const nav = (...a: Parameters<typeof navigate>) => navigate(...a).catch((e: Error) => ({ output: e.message, isError: true, locations: undefined }));
/** A result path relative to `root`, with forward slashes, whatever the platform's separators and drive-letter case. */
const rel = (root: string, p: string | undefined) => relative(root, p ?? "").replace(/\\/g, "/");

const cfg = (over: Partial<NavConfig> = {}): NavConfig => ({ ...readConfig({}), tsserverPath, ...over });
const tmpCopy = () => {
  const dir = mkdtempSync(join(tmpdir(), "codenav-"));
  cpSync(tsBasic, dir, { recursive: true });
  return dir;
};

test("columnOf finds the whole identifier on the line and explains a miss", () => {
  assert.equal(columnOf("const total: number = add(1, 2);", 1, "add"), 23);
  assert.equal(columnOf("padding; add", 1, "add"), 10, "the whole word, not the 'add' inside 'padding'");
  assert.equal(columnOf("address(add)", 1, "add"), 9, "whole word preferred over a prefix");
  assert.equal(columnOf("a.$x + $x", 1, "$x"), 3);
  assert.throws(() => columnOf("one\ntwo", 2, "three"), /"three" is not on line 2: two/);
  assert.throws(() => columnOf("one", 5, "one"), /past the end/);
});

test("tsserver: definition and references are semantic, unlike a text search for the name", async () => {
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    const c = ctxFor(new LocalRunner(), tsBasic, local);
    const def = await nav({ op: "definition", path: "src/main.ts", line: 2, symbol: "add" }, c, cfg(), registry, noGuard);
    assert.equal(def.isError, undefined, def.output);
    assert.match(def.output, /^Definition of src\/main\.ts:2:23 \(add\):\nsrc\/math\.ts:1:17: export function add\(a: number, b: number\): number \{/);
    assert.match(def.output, /\[started tsserver \d[\w.-]* for .* in \d+ ms; it stops after 5 min without calls\]/, "first call reports the cold start");
    assert.deepEqual(def.locations?.map((p) => rel(tsBasic, p)), ["src/math.ts"]);

    const refs = await nav({ op: "references", path: "src/math.ts", line: 1, symbol: "add" }, c, cfg(), registry, noGuard);
    const lines = refs.output.split("\n");
    for (const want of ["src/main.ts:2:23:", "src/main.ts:4:23:", "src/math.ts:17:21:"]) assert.ok(lines.some((l) => l.startsWith(want)), `${want} in\n${refs.output}`);
    for (const never of ["src/main.ts:5:", "src/main.ts:6:", "src/math.ts:16:", "src/math.ts:1:"]) assert.ok(!lines.some((l) => l.startsWith(never)), `${never} is not a reference`);
    assert.doesNotMatch(refs.output, /\[started/, "warm call reuses the server");
    const withDecl = await nav({ op: "references", path: "src/math.ts", line: 1, column: 17, includeDeclaration: true }, c, cfg(), registry, noGuard);
    assert.match(withDecl.output, /^src\/math\.ts:1:17:/m);

    assert.match((await nav({ op: "status" }, c, cfg(), registry, noGuard)).output, /^tsserver .* idle, up \d+ s, started in \d+ ms, shuts down in \d+ s$/);
    assert.equal(registry.size, 1, "one server per workspace");
  } finally {
    await registry.closeAll();
  }
});

test("tsserver: diagnostics report a bad edit, then clear when it is fixed", async () => {
  const dir = tmpCopy();
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    const c = ctxFor(new LocalRunner(), dir, local);
    const main = join(dir, "src", "main.ts");
    const clean = await nav({ op: "diagnostics", paths: ["src/main.ts", "src/math.ts"] }, c, cfg(), registry, noGuard);
    assert.match(clean.output, /^src\/main\.ts: no problems reported by tsserver/m);
    assert.match(clean.output, /^src\/math\.ts: no problems reported by tsserver/m);

    const good = readFileSync(main, "utf8");
    writeFileSync(main, good.replace("const total: number = add(1, 2);", 'const total: number = "two";'));
    const bad = await nav({ op: "diagnostics", path: "src/main.ts" }, c, cfg(), registry, noGuard);
    assert.match(bad.output, /^src\/main\.ts: 1 error, 0 other$/m, bad.output);
    assert.match(bad.output, /^ {2}src\/main\.ts:2:7: error TS2322: Type 'string' is not assignable to type 'number'\.$/m);
    writeFileSync(main, good);
    const fixed = await nav({ op: "diagnostics", path: "src/main.ts" }, c, cfg(), registry, noGuard);
    assert.match(fixed.output, /^src\/main\.ts: no problems reported by tsserver/m, fixed.output);

    // An edit to a dependency is seen through the open document, not a stale copy.
    writeFileSync(main, good);
    writeFileSync(join(dir, "src", "math.ts"), readFileSync(join(dir, "src", "math.ts"), "utf8").replace("b: number): number", "b: string): number"));
    const dep = await nav({ op: "diagnostics", paths: ["src/math.ts", "src/main.ts"] }, c, cfg(), registry, noGuard);
    assert.match(dep.output, /^src\/math\.ts: [1-9]\d* errors?,/m, dep.output);
    assert.match(dep.output, /^ {2}src\/main\.ts:2:30: error TS2345:/m, dep.output);
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tsserver: rapid equal-size edits with an unchanged mtime are each seen, and the fixed file is clean again", async () => {
  const dir = tmpCopy();
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    const c = ctxFor(new LocalRunner(), dir, local);
    const main = join(dir, "src", "main.ts");
    const good = readFileSync(main, "utf8");
    const line = "const total: number = add(1, 2);";
    assert.ok(good.includes(line));
    // Every variant has the same byte length, and the mtime is set to one whole-second value after each write, so a
    // size+mtime stamp could not tell any of them apart.
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    const size = statSync(main).size;
    const write = (text: string) => {
      writeFileSync(main, text);
      utimesSync(main, pinned, pinned);
      const now = statSync(main);
      assert.equal(now.size, size, text);
      assert.equal(now.mtimeMs, pinned.getTime(), text);
    };
    // The whole output of each call: a clean file is one line; an error lists every diagnostic, including the ones a
    // changed declaration causes further down (line 3 passes `total` to Square, line 4 to add).
    const clean = /^src\/main\.ts: no problems reported by tsserver [\w.-]+$/;
    const stringToNumber = [
      "src/main.ts: 1 error, 0 other",
      "  src/main.ts:2:7: error TS2322: Type 'string' is not assignable to type 'number'.",
    ].join("\n");
    const numberToString = [
      "src/main.ts: 3 errors, 0 other",
      "  src/main.ts:2:7: error TS2322: Type 'number' is not assignable to type 'string'.",
      "  src/main.ts:3:23: error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
      "  src/main.ts:4:27: error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    ].join("\n");
    const steps: [string, string | RegExp][] = [
      ['const total: number = "abcdefg";', stringToNumber],
      ["const total: number = add(2, 1);", clean],
      ["const total: string = add(1, 2);", numberToString],
      ['const total: number = "gfedcba";', stringToNumber],
      [line, clean],
    ];
    write(good);
    // The first call starts the server, so its output also carries a "[started …]" note line.
    const first = (await nav({ op: "diagnostics", path: "src/main.ts" }, c, cfg(), registry, noGuard)).output.split("\n");
    assert.match(first[0], clean);
    assert.match(first[1] ?? "", /^\[started tsserver /);
    assert.equal(first.length, 2);
    for (const [variant, want] of steps) {
      write(good.replace(line, variant));
      // No delay between the write and the call.
      const res = await nav({ op: "diagnostics", path: "src/main.ts" }, c, cfg(), registry, noGuard);
      if (typeof want === "string") assert.equal(res.output, want, variant);
      else assert.match(res.output, want, `${variant}\n${res.output}`);
    }
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project without TypeScript installed gets a clear error; nothing is installed or started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codenav-nots-"));
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
    const res = await nav({ op: "diagnostics", path: "a.ts" }, ctxFor(new LocalRunner(), dir, local), cfg({ tsserverPath: undefined }), registry, noGuard);
    assert.match(res.output, /No TypeScript installation found from .* upward \(node_modules\/typescript\)\..*Apollo does not install language servers\./);
    assert.equal(registry.size, 0);
    assert.deepEqual(readdirSync(dir), ["a.ts"], "no node_modules appeared");
    const other = await nav({ op: "definition", path: "a.ts", line: 1, symbol: "x" }, ctxFor(new LocalRunner(), dir, local), cfg({ tsserverPath: join(dir, "missing", "tsserver.js") }), registry, noGuard);
    assert.match(other.output, /language server (exited|command not found|failed)/, other.output);
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an idle server shuts down on its own and the next call starts a fresh one", async () => {
  const registry = new Registry({ idleMs: 300, maxServers: 2 });
  try {
    const c = ctxFor(new LocalRunner(), tsBasic, local);
    // The key navigate uses for this workspace, so the call below must restart the same server.
    const { session } = await registry.use(
      `tsserver|${tsserverPath}|${tsBasic}`,
      async () => new TsserverSession(tsserverPath, tsBasic, { requestTimeoutMs: 60_000 }),
      (s) => s.diagnostics(join(tsBasic, "src", "main.ts"), c.signal),
      c.signal,
    );
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(registry.size, 0);
    assert.equal(session.exited, true, "the process exited");
    assert.deepEqual(registry.status(), []);
    const again = await nav({ op: "definition", path: "src/main.ts", line: 2, symbol: "add" }, c, cfg(), registry, noGuard);
    assert.match(again.output, /\[started tsserver/);
  } finally {
    await registry.closeAll();
  }
});

test("remote connections: unavailable without a mapping; a mapping serves only byte-identical files and labels stale results", async () => {
  const dir = tmpCopy();
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    const remoteRoot = "D:/Work/proj";
    const remote = { id: "win-pc", kind: "ssh" };
    const input = { op: "definition", path: "src/main.ts", line: 2, symbol: "add" };
    const refused = await nav(input, ctxFor(new RemoteRunner(), remoteRoot, remote), cfg(), registry, noGuard);
    assert.match(refused.output, /^lsp is unavailable on this chat's connection: language servers run on the Apollo core host, and this connection \(ssh\) is another machine\. Use grep or repo_map/);
    assert.doesNotMatch(refused.output, /mount|pathMappings/, "no setup instructions presented as routine");
    assert.equal(registry.size, 0);

    const mapped = cfg({ pathMappings: [{ runnerRoot: remoteRoot, localRoot: dir, connectionId: "win-pc" }] });
    const main = readFileSync(join(dir, "src", "main.ts"), "utf8");
    const math = readFileSync(join(dir, "src", "math.ts"), "utf8");
    const same = new RemoteRunner({ "D:/Work/proj/src/main.ts": main, "D:/Work/proj/src/math.ts": math });
    const res = await nav(input, ctxFor(same, remoteRoot, remote), mapped, registry, noGuard);
    assert.match(res.output, /^src\/math\.ts:1:17: export function add\(a: number, b: number\): number \{$/m, res.output);
    assert.deepEqual(res.locations, ["D:/Work/proj/src/math.ts"], "results come back as the connection names them");

    // Same size, different bytes: a stale copy, which size comparison alone would have accepted.
    const staleMain = main.replace("add(1, 2)", "add(2, 1)");
    assert.equal(Buffer.byteLength(staleMain), Buffer.byteLength(main));
    const copy = new RemoteRunner({ "D:/Work/proj/src/main.ts": staleMain, "D:/Work/proj/src/math.ts": math });
    const differs = await nav(input, ctxFor(copy, remoteRoot, remote), mapped, registry, noGuard);
    assert.equal(differs.isError, true);
    assert.match(differs.output, /D:\/Work\/proj\/src\/main\.ts differs from its mapped core-host copy \(SHA-256\); lsp refuses mapped files it cannot verify as current/);
    const diag = await nav({ op: "diagnostics", path: "src/main.ts" }, ctxFor(copy, remoteRoot, remote), mapped, registry, noGuard);
    assert.match(diag.output, /differs from its mapped core-host copy/, "diagnostics of a stale copy are refused, not reported");

    // The requested file matches but a result file is stale: the result is labelled, not passed off as current.
    const staleMath = math.replace("a + b", "b + a");
    const partly = new RemoteRunner({ "D:/Work/proj/src/main.ts": main, "D:/Work/proj/src/math.ts": staleMath });
    const labelled = await nav(input, ctxFor(partly, remoteRoot, remote), mapped, registry, noGuard);
    assert.match(labelled.output, /^src\/math\.ts:1:17: .*\[not verified: differs from its mapped core-host copy \(SHA-256\)\]$/m, labelled.output);
    const okDiag = await nav({ op: "diagnostics", path: "src/main.ts" }, ctxFor(same, remoteRoot, remote), mapped, registry, noGuard);
    assert.match(okDiag.output, /files they import were read on the core host and were not verified/);

    const otherConn = await nav(input, ctxFor(same, remoteRoot, { id: "other", kind: "ssh" }), mapped, registry, noGuard);
    assert.match(otherConn.output, /another machine/, "a mapping limited to one connection does not apply to another");
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a connection identity, the same machine is proven by a file only this process created", async () => {
  const here = new LocalRunner();
  assert.equal((await place(ctxFor(here, tsBasic), join(tsBasic, "src", "main.ts"), [])).how, "local");
  assert.equal(here.stats.length, 1);
  assert.ok(here.stats[0].includes("apollo-codenav-"), "it checked the nonce, not the project file");
  await assert.rejects(place(ctxFor(new RemoteRunner(), "/home/u/proj"), "/home/u/proj/a.ts", []), /another machine/);
});

test("credential paths are refused before any server starts", async () => {
  const home = mkdtempSync(join(tmpdir(), "codenav-home-"));
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    writeFileSync(join(home, "config.json"), "{}");
    const guard = new PathGuard([join(home, "config.json")]);
    const res = await nav({ op: "diagnostics", path: join(home, "config.json") }, ctxFor(new LocalRunner(), null, local), cfg(), registry, guard);
    assert.match(res.output, /Apollo credential location/);
    assert.equal(registry.size, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("standard LSP server: push diagnostics wait for the current version, definitions, cancellation and shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codenav-lsp-"));
  const logFile = join(dir, "server.log");
  process.env.FAKE_LSP_LOG = logFile;
  const file = join(dir, "a.ts");
  writeFileSync(file, "local x = 1\n");
  let session: LspSession | null = null;
  try {
    session = await LspSession.start("fake", { command: [process.execPath, fakeLsp], extensions: [".ts"] }, dir, { requestTimeoutMs: 5000, diagnosticsWaitMs: 3000 }, new AbortController().signal);
    assert.equal(session.label, "fake-lsp 1.0");
    const signal = new AbortController().signal;
    assert.deepEqual(await session.diagnostics(file, signal), []);
    writeFileSync(file, "local x = 1\nlocal y = BAD\n");
    const bad = await session.diagnostics(file, signal);
    assert.deepEqual(bad.map((d) => [d.line, d.column, d.severity, d.code, d.message]), [[2, 11, "error", "F1", "BAD is not allowed"]], "never the stale clean result");
    assert.deepEqual(await session.definition(file, { line: 2, column: 7 }, signal), [{ file, line: 1, column: 5 }]);
    assert.deepEqual(await session.references(file, { line: 2, column: 7 }, false, signal), [{ file, line: 2, column: 7 }]);

    writeFileSync(file, "SLOW\n");
    const ac = new AbortController();
    const pending = session.references(file, { line: 1, column: 1 }, false, ac.signal);
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(pending, Cancelled);
    await new Promise((r) => setTimeout(r, 100));
    assert.match(readFileSync(logFile, "utf8"), /^\$\/cancelRequest$/m, "the server was told to cancel");

    await session.close();
    assert.equal(session.exited, true);
    const log = readFileSync(logFile, "utf8").split("\n");
    assert.ok(log.indexOf("shutdown") >= 0 && log.indexOf("exit") > log.indexOf("shutdown"), "graceful shutdown then exit");
  } finally {
    if (session && !session.exited) await session.close();
    delete process.env.FAKE_LSP_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a configured language server that is not installed fails clearly and is retried on the next call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codenav-nolsp-"));
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  try {
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "a.luau"), "local x = 1\n");
    const config = cfg({ servers: { tsls: { command: ["apollo-no-such-language-server-xyz", "--stdio"], extensions: [".ts"] } } });
    const c = ctxFor(new LocalRunner(), dir, local);
    const first = await nav({ op: "diagnostics", path: "a.ts" }, c, config, registry, noGuard);
    assert.match(first.output, /language server command not found: apollo-no-such-language-server-xyz/);
    assert.equal(registry.size, 0, "the failed start is not cached");
    const none = await nav({ op: "diagnostics", path: "a.luau" }, c, cfg(), registry, noGuard);
    assert.match(none.output, /^lsp covers TypeScript and JavaScript files only \(.*\); \.luau files have no language server here\. Use grep or repo_map\.$/);
    assert.equal(registry.size, 0);
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** In-memory session for registry lifecycle tests. */
class FakeSession implements Session {
  label = "fake";
  exited = false;
  closed = 0;
  constructor(readonly root: string) {}
  async definition() {
    return [];
  }
  async references() {
    return [];
  }
  async diagnostics() {
    return [];
  }
  async close() {
    this.closed++;
    this.exited = true;
  }
}

test("registry: least recently used idle server is evicted at the limit; busy servers never are", async () => {
  let t = 0;
  const registry = new Registry({ idleMs: 60_000, maxServers: 2, now: () => t });
  const made: FakeSession[] = [];
  const start = (k: string) => async () => {
    const s = new FakeSession(k);
    made.push(s);
    return s;
  };
  const signal = new AbortController().signal;
  await registry.use("a", start("a"), async () => null, signal);
  t = 10;
  await registry.use("b", start("b"), async () => null, signal);
  t = 20;
  await registry.use("a", start("a"), async () => null, signal);
  t = 30;
  await registry.use("c", start("c"), async () => null, signal);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(made.map((s) => [s.root, s.closed]), [["a", 0], ["b", 1], ["c", 0]], "b was least recently used");

  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  const busyA = registry.use("a", start("a"), () => hold, signal);
  const busyC = registry.use("c", start("c"), () => hold, signal);
  await assert.rejects(registry.use("d", start("d"), async () => null, signal), /2 language servers are busy/);
  release();
  await Promise.all([busyA, busyC]);
  await registry.closeAll();
});

test("registry: a failed start is not cached; a cancelled caller leaves a shared start running", async () => {
  const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
  const signal = new AbortController().signal;
  await assert.rejects(registry.use("x", async () => { throw new Error("boom"); }, async () => null, signal), /boom/);
  assert.equal(registry.size, 0);

  let finish!: (s: Session) => void;
  const slow = new Promise<Session>((r) => (finish = r));
  const ac = new AbortController();
  const cancelled = registry.use("y", () => slow, async () => "first", ac.signal);
  const waiting = registry.use("y", () => Promise.reject(new Error("must reuse the pending start")), async () => "second", signal);
  ac.abort();
  await assert.rejects(cancelled, Cancelled);
  const s = new FakeSession("y");
  finish(s);
  assert.equal((await waiting).value, "second");
  assert.equal(s.closed, 0);
  await registry.closeAll();
  assert.equal(s.closed, 1);
});

test("settings: defaults, bounds and loud rejection of malformed servers or mappings", () => {
  const d = readConfig({});
  assert.deepEqual([d.idleMs, d.maxServers, d.requestTimeoutMs, d.diagnosticsWaitMs], [300_000, 2, 60_000, 15_000]);
  assert.equal(readConfig({ idleShutdownMs: 1, maxServers: 99 }).idleMs, 10_000);
  assert.equal(readConfig({ maxServers: 99 }).maxServers, 8);
  assert.throws(() => readConfig({ servers: { tsls: { command: [], extensions: [".ts"] } } }), /servers\.tsls needs command/);
  assert.throws(() => readConfig({ servers: { tsls: { command: ["typescript-language-server"], extensions: ["ts"] } } }), /extensions/);
  assert.throws(() => readConfig({ servers: { other: { command: ["some-lsp"], extensions: [".luau"] } } }), /\.luau is outside the TypeScript\/JavaScript pilot/);
  assert.deepEqual(readConfig({ servers: { tsls: { command: ["typescript-language-server", "--stdio"], extensions: [".ts", ".TSX"] } } }).servers.tsls.extensions, [".ts", ".TSX"]);
  assert.throws(() => readConfig({ pathMappings: [{ runnerRoot: "D:/x" }] }), /runnerRoot and localRoot/);
  assert.deepEqual(readConfig({ pathMappings: [{ runnerRoot: "D:/x", localRoot: "/Volumes/A/x" }] }).pathMappings, [{ runnerRoot: "D:/x", localRoot: "/Volumes/A/x", connectionId: undefined }]);
});
