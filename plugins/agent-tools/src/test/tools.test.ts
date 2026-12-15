import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex, spawnPlugin, staleWriteError, type DirEntry, type ExecOptions, type ExecResult, type Runner, type ToolContext, type ToolResult, type WriteFileOptions } from "@apollo/plugin-sdk";
import { bash, PROGRESS_INTERVAL_MS } from "../tools/bash.js";
import { editFile, listDir, readExpectation, readFile, viewImage, writeFile } from "../tools/files.js";
import { glob, grep, probeShell, protectHome, SHELL_TTL_MS } from "../tools/search.js";
import { resolvePath } from "../tools/util.js";

type Exec = (command: string, opts?: ExecOptions) => Partial<ExecResult>;

class FakeRunner implements Runner {
  files = new Map<string, string>();
  dirs = new Map<string, DirEntry[]>();
  calls: { command: string; opts?: ExecOptions }[] = [];
  constructor(private onExec: Exec = () => ({})) {}
  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ command, opts });
    return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, ...this.onExec(command, opts) };
  }
  async readFile(path: string, opts?: { maxBytes?: number }) {
    const text = this.files.get(path);
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    const max = opts?.maxBytes ?? Infinity;
    return { text: text.slice(0, max), truncated: text.length > max };
  }
  async writeFile(path: string, text: string) {
    this.files.set(path, text);
  }
  async stat(path: string) {
    if (this.dirs.has(path)) return { kind: "dir" as const, size: 0 };
    const text = this.files.get(path);
    return text === undefined ? null : { kind: "file" as const, size: text.length };
  }
  async listDir(path: string) {
    const entries = this.dirs.get(path);
    if (!entries) throw new Error(`ENOENT: ${path}`);
    return [...entries];
  }
  async home() {
    return "/home/u";
  }
}

function ctx(runner: Runner, projectRoot: string | null = "/proj") {
  const progress: unknown[] = [];
  const c: ToolContext = {
    threadId: "t1",
    toolCallId: "c1",
    projectRoot,
    runner,
    signal: new AbortController().signal,
    progress: (content) => progress.push(content),
  };
  return { c, progress };
}

const run = (h: (i: unknown, c: ToolContext) => Promise<ToolResult>, input: unknown, runner: Runner, root?: string | null) =>
  h(input, ctx(runner, root).c);

test("resolvePath joins relative paths and keeps absolute ones", () => {
  assert.equal(resolvePath("src/a.ts", "/proj"), "/proj/src/a.ts");
  assert.equal(resolvePath("./src/a.ts", "/proj/"), "/proj/src/a.ts");
  assert.equal(resolvePath(".", "/proj"), "/proj");
  assert.equal(resolvePath("/etc/hosts", "/proj"), "/etc/hosts");
  assert.equal(resolvePath("~/x", "/proj"), "~/x");
  assert.equal(resolvePath("src\\a.ts", "C:\\proj"), "C:\\proj\\src\\a.ts");
  assert.equal(resolvePath("D:\\other\\b.ts", "C:\\proj"), "D:\\other\\b.ts");
  assert.equal(resolvePath("D:/other/b.ts", "C:/proj"), "D:/other/b.ts");
  assert.equal(resolvePath("\\\\srv\\share\\f", "C:\\proj"), "\\\\srv\\share\\f");
  assert.equal(resolvePath("a.ts", "C:\\"), "C:\\a.ts");
  assert.equal(resolvePath("a.ts", null), "a.ts");
});

test("read_file numbers lines, honours offset/limit and reports more lines", async () => {
  const r = new FakeRunner();
  r.files.set("/proj/a.txt", "one\r\ntwo\nthree\nfour\n");
  const all = await run(readFile, { path: "a.txt" }, r);
  assert.equal(all.output, "     1\tone\n     2\ttwo\n     3\tthree\n     4\tfour");
  assert.deepEqual(all.locations, ["/proj/a.txt"]);
  const part = await run(readFile, { path: "a.txt", offset: 2, limit: 2 }, r);
  assert.equal(part.output, "     2\ttwo\n     3\tthree\n[1 more lines; continue with offset=4]");
  const past = await run(readFile, { path: "a.txt", offset: 9 }, r);
  assert.equal(past.isError, true);
  r.files.set("/proj/empty.txt", "");
  assert.equal((await run(readFile, { path: "empty.txt" }, r)).output, "(empty file /proj/empty.txt)");
});

test("read_file defaults to 2000 lines and flags byte truncation", async () => {
  const r = new FakeRunner();
  r.files.set("/proj/long.txt", Array.from({ length: 2500 }, (_, i) => `l${i + 1}`).join("\n"));
  const res = await run(readFile, { path: "long.txt" }, r);
  const lines = res.output.split("\n");
  assert.equal(lines.length, 2001);
  assert.equal(lines[1999], "  2000\tl2000");
  assert.equal(lines[2000], "[500 more lines; continue with offset=2001]");

  r.files.set("/proj/big.txt", "x".repeat(600 * 1024));
  const big = await run(readFile, { path: "big.txt" }, r);
  assert.match(big.output, /\[file truncated at 512 KiB\]$/);
});

test("read_file errors on missing file and bad input", async () => {
  const r = new FakeRunner();
  const missing = await run(readFile, { path: "nope.txt" }, r);
  assert.equal(missing.isError, true);
  assert.match(missing.output, /ENOENT: \/proj\/nope\.txt/);
  const bad = await run(readFile, { path: 3 }, r);
  assert.equal(bad.isError, true);
  assert.match(bad.output, /path must be a string/);
  assert.equal((await run(readFile, null, r)).isError, true);
});

test("write_file creates and overwrites with diff content", async () => {
  const r = new FakeRunner();
  const created = await run(writeFile, { path: "new.txt", content: "hi\n" }, r);
  assert.equal(r.files.get("/proj/new.txt"), "hi\n");
  assert.match(created.output, /^Created \/proj\/new\.txt/);
  assert.deepEqual(created.content, [{ type: "diff", path: "/proj/new.txt", oldText: "", newText: "hi\n" }]);
  const over = await run(writeFile, { path: "/proj/new.txt", content: "bye\n" }, r);
  assert.match(over.output, /^Overwrote/);
  assert.deepEqual(over.content, [{ type: "diff", path: "/proj/new.txt", oldText: "hi\n", newText: "bye\n" }]);
  assert.deepEqual(over.locations, ["/proj/new.txt"]);
  r.dirs.set("/proj/d", []);
  assert.equal((await run(writeFile, { path: "d", content: "" }, r)).isError, true);
});

test("edit_file replaces exactly one match and returns diff + location", async () => {
  const r = new FakeRunner();
  r.files.set("/proj/a.ts", "const a = 1;\nconst b = $1;\n");
  const res = await run(editFile, { path: "a.ts", old_string: "const b = $1;", new_string: "const b = '$&';" }, r);
  assert.equal(res.isError, undefined);
  assert.equal(r.files.get("/proj/a.ts"), "const a = 1;\nconst b = '$&';\n");
  assert.equal(res.output, "Edited /proj/a.ts at line 2");
  assert.deepEqual(res.content, [
    { type: "diff", path: "/proj/a.ts", oldText: "const a = 1;\nconst b = $1;\n", newText: "const a = 1;\nconst b = '$&';\n" },
  ]);
  assert.deepEqual(res.locations, ["/proj/a.ts"]);
});

test("edit_file errors on zero, multiple, empty and truncated matches", async () => {
  const r = new FakeRunner();
  r.files.set("/proj/a.ts", "x\nx\nx\n");
  const none = await run(editFile, { path: "a.ts", old_string: "y", new_string: "z" }, r);
  assert.equal(none.isError, true);
  assert.match(none.output, /not found/);
  const many = await run(editFile, { path: "a.ts", old_string: "x", new_string: "z" }, r);
  assert.equal(many.isError, true);
  assert.match(many.output, /matches 3 times/);
  assert.equal(r.files.get("/proj/a.ts"), "x\nx\nx\n");
  assert.equal((await run(editFile, { path: "a.ts", old_string: "", new_string: "z" }, r)).isError, true);
  r.files.set("/proj/big.ts", "x".repeat(600 * 1024));
  const big = await run(editFile, { path: "big.ts", old_string: "xx", new_string: "y" }, r);
  assert.match(big.output, /exceeds 512 KiB/);
});

test("edit_file stores a compact contextual diff for large files instead of duplicating the whole file", async () => {
  const r = new FakeRunner();
  const lines = Array.from({ length: 2000 }, (_, i) => `const line_${i + 1} = "${"v".repeat(80)}";`);
  const original = lines.join("\n") + "\n";
  assert.ok(original.length > 150_000);
  r.files.set("/proj/huge.ts", original);
  const res = await run(editFile, { path: "huge.ts", old_string: lines[1000]!, new_string: 'const line_1001 = "UPDATED";' }, r);
  assert.equal(res.isError, undefined);
  assert.equal(res.output, "Edited /proj/huge.ts at line 1001");
  const diff = res.content?.[0];
  assert.ok(diff && diff.type === "diff");
  assert.ok(diff.oldText.length < 4_000 && diff.newText.length < 4_000, `expected compact diff, got ${diff.oldText.length}+${diff.newText.length}`);
  assert.match(diff.oldText, /line_1001/);
  assert.match(diff.newText, /UPDATED/);
  assert.match(diff.oldText, /line_996/, "keeps surrounding context lines");
});

/** A runner where another writer changes `path` right after the tool's first read: a deterministic lost-update race. */
class RacingRunner extends FakeRunner {
  reads = 0;
  constructor(private path: string, private intervening: string | null) {
    super();
  }
  override async readFile(path: string, opts?: { maxBytes?: number }) {
    const res = await super.readFile(path, opts);
    if (path === this.path && ++this.reads === 1) {
      if (this.intervening === null) this.files.delete(path);
      else this.files.set(path, this.intervening);
    }
    return res;
  }
}

test("edit_file and write_file refuse to overwrite a file changed after they read it", async () => {
  const edit = new RacingRunner("/proj/a.ts", "owner edit\n");
  edit.files.set("/proj/a.ts", "const a = 1;\n");
  const e = await run(editFile, { path: "a.ts", old_string: "1", new_string: "2" }, edit);
  assert.equal(e.isError, true);
  assert.match(e.output, /changed since this call read it/);
  assert.equal(edit.files.get("/proj/a.ts"), "owner edit\n");

  const over = new RacingRunner("/proj/b.txt", "owner\n");
  over.files.set("/proj/b.txt", "old\n");
  const w = await run(writeFile, { path: "b.txt", content: "agent\n" }, over);
  assert.equal(w.isError, true);
  assert.equal(over.files.get("/proj/b.txt"), "owner\n");

  // Same length, different bytes: the content comparison catches what a size check alone would miss.
  const same = new RacingRunner("/proj/c.txt", "abd\n");
  same.files.set("/proj/c.txt", "abc\n");
  assert.equal((await run(writeFile, { path: "c.txt", content: "x\n" }, same)).isError, true);
  assert.equal(same.files.get("/proj/c.txt"), "abd\n");

  const deleted = new RacingRunner("/proj/d.txt", null);
  deleted.files.set("/proj/d.txt", "keep\n");
  assert.equal((await run(editFile, { path: "d.txt", old_string: "keep", new_string: "gone" }, deleted)).isError, true);
  assert.equal(deleted.files.has("/proj/d.txt"), false);

  // A file created by someone else between the existence check and the write is not clobbered either.
  const created = new FakeRunner();
  let stats = 0;
  created.stat = async (path) => (++stats === 2 ? (created.files.set(path, "theirs\n"), { kind: "file" as const, size: 7 }) : null);
  assert.equal((await run(writeFile, { path: "e.txt", content: "mine\n" }, created)).isError, true);
  assert.equal(created.files.get("/proj/e.txt"), "theirs\n");

  // Undisturbed writes still go through.
  const calm = new RacingRunner("/proj/other", "x");
  calm.files.set("/proj/f.txt", "1\n");
  assert.equal((await run(editFile, { path: "f.txt", old_string: "1", new_string: "2" }, calm)).isError, undefined);
  assert.equal(calm.files.get("/proj/f.txt"), "2\n");
});

/** A runner that honours `expectSha256` the way the local and SSH runners do, with an edit landing just before its check. */
class ExpectingRunner extends FakeRunner {
  seen: (WriteFileOptions | undefined)[] = [];
  constructor(private lateEdit: { path: string; text: string | null } | null = null) {
    super();
  }
  override async writeFile(path: string, text: string, opts?: WriteFileOptions) {
    this.seen.push(opts);
    // The owner's edit lands after the tool's own re-read (assertUnchanged), inside the runner's write.
    if (this.lateEdit?.path === path) {
      if (this.lateEdit.text === null) this.files.delete(path);
      else this.files.set(path, this.lateEdit.text);
    }
    const current = this.files.get(path);
    if (opts?.expectSha256 !== undefined) {
      const actual = current === undefined ? null : sha256Hex(current);
      if (actual !== opts.expectSha256) throw staleWriteError(path, opts.expectSha256);
    }
    this.files.set(path, text);
  }
}

test("write_file and edit_file pass the read content's SHA-256 to the runner, which refuses an edit after the guard's re-read", async () => {
  const late = new ExpectingRunner({ path: "/proj/a.ts", text: "owner late\n" });
  late.files.set("/proj/a.ts", "const a = 1;\n");
  const e = await run(editFile, { path: "a.ts", old_string: "1", new_string: "2" }, late);
  assert.equal(e.isError, true);
  assert.match(e.output, /changed since this call read it/);
  assert.equal(late.files.get("/proj/a.ts"), "owner late\n", "the late edit survives");
  assert.deepEqual(late.seen, [{ expectSha256: sha256Hex("const a = 1;\n") }]);

  const created = new ExpectingRunner({ path: "/proj/new.txt", text: "theirs\n" });
  const w = await run(writeFile, { path: "new.txt", content: "mine\n" }, created);
  assert.equal(w.isError, true);
  assert.equal(created.files.get("/proj/new.txt"), "theirs\n");
  assert.deepEqual(created.seen, [{ expectSha256: null }], "a new file must not exist at write time");

  const calm = new ExpectingRunner();
  calm.files.set("/proj/b.txt", "old\n");
  assert.equal((await run(writeFile, { path: "b.txt", content: "new\n" }, calm)).isError, undefined);
  assert.equal(calm.files.get("/proj/b.txt"), "new\n");
  assert.deepEqual(calm.seen, [{ expectSha256: sha256Hex("old\n") }]);

  // A runner that ignores the third argument (an older runner plugin) still writes, guarded by assertUnchanged alone.
  const legacy = new FakeRunner();
  legacy.files.set("/proj/c.txt", "x\n");
  assert.equal((await run(editFile, { path: "c.txt", old_string: "x", new_string: "y" }, legacy)).isError, undefined);
  assert.equal(legacy.files.get("/proj/c.txt"), "y\n");
});

test("readExpectation sets no precondition when the read bytes are not known exactly", () => {
  assert.deepEqual(readExpectation(null), { expectSha256: null });
  assert.deepEqual(readExpectation({ text: "abc", truncated: false }), { expectSha256: sha256Hex("abc") });
  assert.deepEqual(readExpectation({ text: "abc", truncated: true }), {}, "a truncated read cannot vouch for the whole file");
  assert.deepEqual(readExpectation({ text: "bad \uFFFD byte", truncated: false }), {}, "a lossy UTF-8 decode does not round-trip");
});

test("list_dir lists dirs first and defaults to project root", async () => {
  const r = new FakeRunner();
  r.dirs.set("/proj", [
    { name: "b.txt", kind: "file", size: 3 },
    { name: "src", kind: "dir", size: null },
    { name: "a.txt", kind: "file", size: 10 },
    { name: "link", kind: "other", size: null },
  ]);
  const res = await run(listDir, {}, r);
  assert.equal(res.output, "src/\na.txt\t10 bytes\nb.txt\t3 bytes\nlink");
  r.dirs.set("/proj/empty", []);
  assert.match((await run(listDir, { path: "empty" }, r)).output, /empty directory/);
});

const posix = (rg: boolean, results: Exec): Exec => (command, opts) => {
  if (command === "echo %OS%") return { stdout: "%OS%\n" };
  if (command === "rg --version") return rg ? { stdout: "ripgrep 14\n" } : { exitCode: 127, stderr: "not found" };
  return results(command, opts);
};
/** `rg --files --null` / `find -print0` output. */
const nul = (...paths: string[]) => paths.map((p) => `${p}\u0000`).join("");
/** One `rg -H --null` match line. */
const hit = (file: string, rest: string) => `${file}\u0000${rest}`;
/** A tool context carrying the stable connection identity the core is to pass (`ToolContext.connection`). */
const onConnection = (runner: Runner, connection: { id: string; kind: string; revision?: string; shell?: "sh" | "cmd" | "powershell" }, root: string | null = "/proj") =>
  ({ ...ctx(runner, root).c, connection }) as ToolContext;
const probes = (r: FakeRunner) => r.calls.filter((c) => c.command === "rg --version").length;

test("glob uses rg when available, probes once per runner, and bounds to 200", async () => {
  const files = nul(...Array.from({ length: 250 }, (_, i) => `./src/f${i}.ts`));
  const r = new FakeRunner(posix(true, () => ({ stdout: files })));
  const res = await run(glob, { pattern: "**/*.ts" }, r);
  const lines = res.output.split("\n");
  assert.equal(lines.length, 201);
  assert.equal(lines[0], "src/f0.ts");
  assert.match(lines[200], /showing first 200/);
  await run(glob, { pattern: "*.md", path: "docs/" }, r);
  const searches = r.calls.filter((c) => c.command.startsWith("rg --files"));
  assert.equal(r.calls.filter((c) => c.command === "rg --version").length, 1);
  assert.equal(searches[0].command, "rg --files --no-config --null --sort path --glob '**/*.ts' '.'");
  assert.equal(searches[0].opts?.cwd, "/proj");
  assert.equal(searches[1].command, "rg --files --no-config --null --sort path --glob '*.md' 'docs'");
});

test("glob falls back to find without rg", async () => {
  const r = new FakeRunner(posix(false, () => ({ stdout: nul("./a.ts") })));
  assert.equal((await run(glob, { pattern: "*.ts" }, r)).output, "a.ts");
  await run(glob, { pattern: "src/**/*.ts" }, r);
  const finds = r.calls.filter((c) => c.command.startsWith("find"));
  assert.equal(finds[0].command, "find '.' -type f -name '*.ts' -not -path '*/.git/*' -print0");
  assert.equal(finds[1].command, "find '.' -type f -path './src/*.ts' -not -path '*/.git/*' -print0");
});

test("grep builds rg and grep commands, handles no matches, errors and maxResults", async () => {
  const r = new FakeRunner(
    posix(true, (cmd) => (cmd.includes("missing") ? { exitCode: 1 } : { stdout: [hit("a.ts", "1:foo"), hit("a.ts", "2:foo"), hit("b.ts", "9:foo"), ""].join("\n") })),
  );
  const res = await run(grep, { pattern: "it's", glob: "*.ts", maxResults: 2 }, r);
  assert.equal(res.output, "a.ts:1:foo\na.ts:2:foo\n[results truncated; showing first 2]");
  assert.equal(r.calls.at(-1)?.command, `rg -n -H --null --no-heading --no-config --color never --glob '*.ts' -e 'it'\\''s' '.'`);
  assert.equal((await run(grep, { pattern: "missing" }, r)).output, "No matches found.");

  const g = new FakeRunner(posix(false, () => ({ exitCode: 2, stderr: "grep: bad regex" })));
  const err = await run(grep, { pattern: "(", path: "src" }, g);
  assert.equal(err.isError, true);
  assert.match(err.output, /bad regex/);
  assert.equal(g.calls.at(-1)?.command, "grep -rnHE --null --exclude-dir=.git -e '(' 'src'");
  // BSD grep keeps the `:` after the file's NUL.
  const bsd = new FakeRunner(posix(false, () => ({ stdout: hit("src/a.ts", ":3:x:y") })));
  assert.equal((await run(grep, { pattern: "x" }, bsd)).output, "src/a.ts:3:x:y");
});

test("on cmd.exe (found by %OS%) searches run rg with literal arguments, so quotes need no escaping", async () => {
  const r = new FakeRunner((cmd) => (cmd === "echo %OS%" ? { stdout: "Windows_NT\r\n" } : { stdout: nul(".\\a.ts") }));
  const res = await run(glob, { pattern: "*.ts" }, r, "C:\\proj");
  assert.equal(res.output, "a.ts");
  assert.equal(r.calls.at(-1)?.command, "rg");
  assert.deepEqual(r.calls.at(-1)?.opts?.args, ["--files", "--no-config", "--null", "--sort", "path", "--glob", "*.ts", "."]);
  assert.equal((await run(grep, { pattern: 'say "hi"' }, r, "C:\\proj")).isError, undefined);
  assert.deepEqual(r.calls.at(-1)?.opts?.args, ["-n", "-H", "--null", "--no-heading", "--no-config", "--color", "never", "-e", 'say "hi"', "."]);
});

test("a PowerShell connection is recognised from the connection identity, not misread as POSIX by echo %OS%", async () => {
  // PowerShell prints %OS% verbatim, exactly like sh; only the identity tells them apart.
  const r = new FakeRunner((cmd) => (cmd === "echo %OS%" ? { stdout: "%OS%\r\n" } : cmd === "rg --version" ? { stdout: "ripgrep 14\r\n" } : { stdout: hit("src\\a.ts", "3:it's") }));
  const c = onConnection(r, { id: "win-ps", kind: "ssh", revision: "r1", shell: "powershell" }, "C:\\proj");
  const res = await grep({ pattern: "it's", glob: "*.ts" }, c);
  assert.equal(res.output, "src\\a.ts:3:it's");
  assert.deepEqual(r.calls.map((x) => x.command), ["rg --version", "rg"], "no %OS% probe when the shell is known");
  assert.deepEqual(r.calls[1].opts?.args, ["-n", "-H", "--null", "--no-heading", "--no-config", "--color", "never", "--glob", "*.ts", "-e", "it's", "."]);

  // Without rg a Windows shell has no POSIX find/grep to fall back on: say so instead of running Windows find.exe.
  const bare = new FakeRunner((cmd) => (cmd === "rg --version" ? { exitCode: 1, stderr: "rg : The term 'rg' is not recognized as the name of a cmdlet" } : {}));
  const none = await glob({ pattern: "*.ts" }, onConnection(bare, { id: "win-ps-bare", kind: "ssh", shell: "powershell" }, "C:\\proj"));
  assert.equal(none.isError, true);
  assert.match(none.output, /this Windows connection has no ripgrep/);
  assert.deepEqual(bare.calls.map((x) => x.command), ["rg --version"]);
});

test("with a known shell, a probe that fails for another reason (connection down) is not cached as no rg", async () => {
  const down = new FakeRunner(() => ({ exitCode: 255, stderr: "ssh: connect to host pc port 22: Connection refused" }));
  const conn = { id: "win-ps-down", kind: "ssh", shell: "powershell" as const };
  const res = await glob({ pattern: "*.ts" }, onConnection(down, conn, "C:\\proj"));
  assert.match(res.output, /shell probe failed: ssh: connect/);
  const up = new FakeRunner((cmd) => (cmd === "rg --version" ? { stdout: "ripgrep 14" } : { stdout: nul("a.ts") }));
  assert.equal((await glob({ pattern: "*.ts" }, onConnection(up, conn, "C:\\proj"))).output, "a.ts");
});


test("shell facts are cached by connection identity across fresh runner proxies, not by the proxy", async () => {
  const conn = { id: "conn-cache-1", kind: "ssh", revision: "r1" };
  const results = () => ({ stdout: nul("./a.ts") });
  // The SDK hands each tool call a new runner proxy for the same connection.
  const first = new FakeRunner(posix(true, results));
  const second = new FakeRunner(posix(true, results));
  await glob({ pattern: "*.ts" }, onConnection(first, conn));
  await grep({ pattern: "x" }, onConnection(second, conn));
  assert.equal(probes(first) + probes(second), 1, "probed once for the connection");
  assert.match(second.calls.at(-1)!.command, /^rg -n /, "second proxy reused the cached rg fact");

  // Editing the connection (new revision) re-probes; another connection never shares the facts.
  const edited = new FakeRunner(posix(false, results));
  await glob({ pattern: "*.ts" }, onConnection(edited, { ...conn, revision: "r2" }));
  assert.equal(probes(edited), 1);
  assert.match(edited.calls.at(-1)!.command, /^find /);
  const other = new FakeRunner(posix(true, results));
  await glob({ pattern: "*.ts" }, onConnection(other, { id: "conn-cache-2", kind: "ssh" }));
  assert.equal(probes(other), 1);

  // Without an identity the cache stays per runner (today's behaviour), so nothing leaks between connections.
  const anon1 = new FakeRunner(posix(true, results));
  const anon2 = new FakeRunner(posix(false, results));
  await glob({ pattern: "*.ts" }, ctx(anon1).c);
  await glob({ pattern: "*.ts" }, ctx(anon2).c);
  assert.equal(probes(anon1) + probes(anon2), 2);
});

test("cached shell facts expire after the TTL and a failed probe is not cached", async () => {
  const conn = { id: "conn-ttl", kind: "local" };
  const r = new FakeRunner(posix(true, () => ({})));
  const c = onConnection(r, conn);
  const t0 = 1_000_000;
  await probeShell(r, c, t0);
  await probeShell(r, c, t0 + SHELL_TTL_MS - 1);
  assert.equal(probes(r), 1);
  await probeShell(r, c, t0 + SHELL_TTL_MS + 1);
  assert.equal(probes(r), 2);

  const down = new FakeRunner((cmd) => (cmd === "echo %OS%" ? { exitCode: 255, stderr: "ssh: connect refused" } : {}));
  const d = onConnection(down, { id: "conn-down", kind: "ssh" });
  await assert.rejects(probeShell(down, d), /shell probe failed: ssh: connect refused/);
  const up = new FakeRunner(posix(true, () => ({})));
  await probeShell(up, onConnection(up, { id: "conn-down", kind: "ssh" }));
  assert.equal(probes(up), 1, "the failure was not remembered");
});

test("a cached rg that disappeared is re-probed once and the search falls back to find", async () => {
  let installed = true;
  const r = (name: string) =>
    new FakeRunner((cmd) => {
      if (cmd === "echo %OS%") return { stdout: "%OS%\n" };
      if (cmd === "rg --version") return installed ? { stdout: "ripgrep 14\n" } : { exitCode: 127, stderr: "sh: rg: command not found" };
      if (cmd.startsWith("rg ")) return installed ? { stdout: nul(`./${name}.ts`) } : { exitCode: 127, stderr: "sh: rg: command not found" };
      return { stdout: nul(`./${name}-find.ts`) };
    });
  const conn = { id: "conn-uninstalled", kind: "ssh" };
  assert.equal((await glob({ pattern: "*.ts" }, onConnection(r("a"), conn))).output, "a.ts");
  installed = false;
  const later = r("b");
  const res = await glob({ pattern: "*.ts" }, onConnection(later, conn));
  assert.equal(res.output, "b-find.ts");
  assert.deepEqual(
    later.calls.map((c) => c.command.split(" ")[0]),
    ["rg", "echo", "rg", "find"],
    "stale rg, one re-probe, then find",
  );
});

test("grep output, case and context modes build fixed flags and parse their output", async () => {
  const r = new FakeRunner(posix(true, () => ({})));
  await run(grep, { pattern: "Foo", output: "files" }, r);
  assert.equal(r.calls.at(-1)?.command, "rg -n -H --null --no-heading --no-config --color never -l -e 'Foo' '.'");
  await run(grep, { pattern: "foo", output: "count", case: "insensitive", glob: "*.ts" }, r);
  assert.equal(r.calls.at(-1)?.command, "rg -n -H --null --no-heading --no-config --color never -i -c --glob '*.ts' -e 'foo' '.'");
  await run(grep, { pattern: "foo", case: "smart", context: 2, path: "-weird" }, r);
  assert.equal(r.calls.at(-1)?.command, "rg -n -H --null --no-heading --no-config --color never -S -C 2 -e 'foo' './-weird'", "a dash path is not an option");

  const g = new FakeRunner(posix(false, () => ({})));
  await run(grep, { pattern: "foo", case: "smart", output: "count" }, g);
  assert.equal(g.calls.at(-1)?.command, "grep -rnHE --null --exclude-dir=.git -i -c -e 'foo' '.'", "smart case without upper-case letters ignores case");
  await run(grep, { pattern: "Foo", case: "smart", context: 1 }, g);
  assert.equal(g.calls.at(-1)?.command, "grep -rnHE --null --exclude-dir=.git -C 1 -e 'Foo' '.'");

  for (const bad of [{ output: "json" }, { case: "upper" }, { context: 11 }, { context: 2, output: "files" }, { context: 0 }]) {
    const res = await run(grep, { pattern: "x", ...bad }, r);
    assert.equal(res.isError, true, JSON.stringify(bad));
  }

  const ctxOut = [hit("a.ts", "1-before"), hit("a.ts", "2:match"), "--", hit("b.ts", "8-ctx"), hit("b.ts", "9:match"), "--", ""].join("\n");
  const c = new FakeRunner(posix(true, () => ({ stdout: ctxOut })));
  assert.equal((await run(grep, { pattern: "match", context: 1 }, c)).output, "a.ts:1-before\na.ts:2:match\n--\nb.ts:8-ctx\nb.ts:9:match");

  const n = new FakeRunner(posix(false, () => ({ stdout: [hit("a.ts", "3"), hit("b.ts", "0"), hit("c.ts", ":2"), ""].join("\n") })));
  assert.equal((await run(grep, { pattern: "x", output: "count" }, n)).output, "a.ts:3\nc.ts:2", "zero counts are left out; BSD colon stripped");
  const l = new FakeRunner(posix(true, () => ({ stdout: nul("./a.ts", "./b.ts") })));
  assert.equal((await run(grep, { pattern: "x", output: "files" }, l)).output, "a.ts\nb.ts");
  const none = new FakeRunner(posix(true, () => ({ exitCode: 1 })));
  assert.equal((await run(grep, { pattern: "x", output: "files" }, none)).output, "No matching files found.");
});

test("glob and grep never show Apollo credentials: a credential root is refused, a parent's walk is filtered, aliases included", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "agent-tools-guard-"));
  try {
    const home = join(tmp, "home");
    const proj = join(tmp, "proj");
    const skill = join(home, "import", "skills", "demo", "SKILL.md");
    const notes = join(proj, "notes.md");
    mkdirSync(join(home, "secrets", "wv"), { recursive: true });
    mkdirSync(join(home, "import", "skills", "demo"), { recursive: true });
    mkdirSync(proj);
    writeFileSync(join(home, ".env"), "APOLLO_LITELLM_KEY=sk-canary\n");
    writeFileSync(join(home, "config.json"), '{"token":"canary-token"}\n');
    writeFileSync(join(home, "secrets", "wv", "local.token"), "canary-window\n");
    writeFileSync(skill, "token skill\n");
    writeFileSync(notes, "token note\n");
    // Other names for credentials: a hard link to the env file and a directory link to the secrets tree.
    linkSync(join(home, ".env"), join(proj, "env-copy.txt"));
    symlinkSync(join(home, "secrets"), join(proj, "secrets-link"), "junction");
    protectHome(home);

    // A second name the OS resolves to the home but realpath keeps: a macOS firmlink or a Windows loopback share.
    const real = realpathSync.native(home);
    const aliased =
      process.platform === "darwin" ? `/System/Volumes/Data${real}` : process.platform === "win32" && /^[A-Za-z]:\\/.test(real) ? `\\\\localhost\\${real[0]}$${real.slice(2)}` : null;
    const alias = aliased && existsSync(aliased) ? aliased : null;

    // Searching the home's parent walks every credential (grep without rg even reads the hidden env file).
    const walked = [join(home, ".env"), join(home, "config.json"), join(home, "secrets", "wv", "local.token"), skill, join(proj, "env-copy.txt"), notes];
    if (alias) walked.push(join(alias, "config.json"), join(alias, "secrets", "wv", "local.token"));
    const r = new FakeRunner(posix(true, () => ({ stdout: walked.map((f) => hit(f, "1:token")).join("\n") })));
    assert.deepEqual((await run(grep, { pattern: "token", path: tmp }, r, proj)).output.split("\n"), [`${skill}:1:token`, `${notes}:1:token`]);
    const g = new FakeRunner(posix(true, () => ({ stdout: nul(...walked) })));
    assert.deepEqual((await run(glob, { pattern: "*", path: tmp }, g, proj)).output.split("\n"), [skill, notes]);
    const only = new FakeRunner(posix(true, () => ({ stdout: hit(join(home, "config.json"), "1:token") })));
    assert.equal((await run(grep, { pattern: "token", path: home }, only, proj)).output, "No matches found.", "indistinguishable from no match");

    // A root that is a credential, inside one or another name for one never reaches the shell.
    const roots = [join(home, ".env"), join(home, "config.json"), join(home, "secrets"), join(home, "secrets", "wv", "local.token"), "env-copy.txt", join("secrets-link", "wv")];
    if (process.platform === "win32" || process.platform === "darwin") roots.push(join(home, "CONFIG.JSON"), join(home.toUpperCase(), "SECRETS"));
    if (alias) roots.push(join(alias, "secrets"), join(alias, "secrets", "wv"), join(alias, ".env"));
    for (const path of roots) {
      const blocked = new FakeRunner(posix(true, () => ({ stdout: hit(path, "1:secret") })));
      for (const tool of [grep, glob]) {
        const res = await run(tool, { pattern: ".", path }, blocked, proj);
        assert.equal(res.isError, true, path);
        assert.match(res.output, /credential location; searches cannot look inside it/);
      }
      assert.equal(blocked.calls.length, 0, `${path}: nothing ran`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bash runs in project root, streams start and final blocks", async () => {
  const r = new FakeRunner(() => ({ stdout: "out", stderr: "warn\n" }));
  const { c, progress } = ctx(r);
  const res = await bash({ command: "make" }, c);
  const { signal, onOutput, ...opts } = r.calls[0].opts ?? {};
  assert.ok(signal instanceof AbortSignal, "the call's signal stops the command");
  assert.equal(typeof onOutput, "function", "live output is asked for");
  assert.deepEqual({ command: r.calls[0].command, opts }, { command: "make", opts: { cwd: "/proj", timeoutMs: 120_000, keep: "head_tail", fullLog: true, maxOutputBytes: 48 * 1024 } });
  assert.deepEqual(progress, [
    { type: "terminal", command: "make", output: "", exitCode: null },
    { type: "terminal", command: "make", output: "out\nwarn\n", exitCode: 0 },
  ]);
  assert.equal(res.output, "out\nwarn\n[exit code: 0]");
  assert.deepEqual(res.content, [progress[1]]);
  assert.equal(res.isError, false);
});

test("bash reports non-zero exit, timeout and custom cwd", async () => {
  const r = new FakeRunner(() => ({ exitCode: null, stdout: "partial", timedOut: true, truncated: true }));
  const res = await run(bash, { command: "sleep 9", cwd: "sub", timeoutMs: 50 }, r);
  assert.deepEqual({ ...r.calls[0].opts, signal: undefined, onOutput: undefined }, { cwd: "/proj/sub", timeoutMs: 50, signal: undefined, onOutput: undefined, keep: "head_tail", fullLog: true, maxOutputBytes: 48 * 1024 });
  assert.equal(res.isError, true);
  assert.equal(res.output, "partial\n[timed out after 50 ms]\n[output truncated]\n[exit code: none]");

  const f = new FakeRunner(() => ({ exitCode: 2, stderr: "boom" }));
  const failed = await run(bash, { command: "false" }, f, null);
  assert.equal(f.calls[0].opts?.cwd, undefined);
  assert.equal(failed.isError, true);
  assert.equal(failed.output, "boom\n[exit code: 2]");
});

test("bash names the kept start and end of long output and the full log files on the connection", async () => {
  const r = new FakeRunner(() => ({
    exitCode: 1,
    stdout: "start\n…[900 bytes of stdout omitted]…\nFAILED\n",
    truncated: true,
    totalBytes: { stdout: 1000, stderr: 20 },
    logFiles: { stdout: "/home/u/.local/state/apollo/command-logs/x/stdout", stderr: "/home/u/.local/state/apollo/command-logs/x/stderr" },
  }));
  const res = await run(bash, { command: "npm test" }, r);
  assert.equal(
    res.output,
    "start\n…[900 bytes of stdout omitted]…\nFAILED\n[output truncated: showing the start and end of 1020 bytes]\n[full output on this connection: /home/u/.local/state/apollo/command-logs/x/stdout and /home/u/.local/state/apollo/command-logs/x/stderr]\n[exit code: 1]",
  );
});

test("bash shows live output from a streaming runner, throttled, then the final block", async () => {
  const r = new FakeRunner();
  r.exec = async (command, opts) => {
    r.calls.push({ command, opts });
    opts?.onOutput?.("stdout", "compiling\n");
    opts?.onOutput?.("stderr", "warning\n");
    await new Promise((resolve) => setTimeout(resolve, PROGRESS_INTERVAL_MS + 150));
    opts?.onOutput?.("stdout", "done\n");
    return { exitCode: 0, stdout: "compiling\ndone\n", stderr: "warning\n", truncated: false, timedOut: false };
  };
  const { c, progress } = ctx(r);
  const res = await bash({ command: "make" }, c);
  assert.deepEqual(progress[0], { type: "terminal", command: "make", output: "", exitCode: null });
  assert.deepEqual(progress[1], { type: "terminal", command: "make", output: "compiling\nwarning\n", exitCode: null }, "one update for both chunks");
  assert.deepEqual(progress.at(-1), { type: "terminal", command: "make", output: "compiling\ndone\nwarning\n", exitCode: 0 });
  assert.equal(progress.length, 3, "the pending update is dropped once the final block is sent");
  assert.equal(res.isError, false);
});

test("bash reports a command its signal stopped", async () => {
  const r = new FakeRunner(() => ({ exitCode: null, stdout: "half", interrupted: true }));
  const res = await run(bash, { command: "sleep 300" }, r);
  assert.equal(res.output, "half\n[stopped before it finished]\n[exit code: none]");
  assert.equal(res.isError, true);
});

test("spawned view_image returns a stored image's pixels through the runner; cut-off and non-image files fail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "view-image-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  writeFileSync(join(dir, "dot.png"), png);
  writeFileSync(join(dir, "cut.png"), png.subarray(0, 40));
  writeFileSync(join(dir, "notes.png"), "just text");
  const reads: unknown[] = [];
  // Stands in for the chat's selected runner: the tool must read only through it.
  const runner = {
    readFile: async (path: string, opts: { maxBytes?: number; encoding?: BufferEncoding } = {}) => {
      reads.push(opts);
      const buf = readFileSync(path);
      const max = opts.maxBytes ?? buf.length;
      return { text: buf.subarray(0, max).toString(opts.encoding ?? "utf8"), truncated: buf.length > max };
    },
  } as unknown as Runner;
  const handle = await spawnPlugin({ manifestPath: fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url)), settings: {}, env: process.env, log: () => {}, onExit: () => {} });
  const call = (path: string) => handle.callTool("view_image", { path }, { threadId: "t", toolCallId: "c", projectRoot: dir }, runner, () => {}, new AbortController().signal);
  try {
    const r = await call("dot.png");
    assert.equal(r.isError, undefined, r.output);
    assert.deepEqual(r.images, [{ name: "dot.png", mimeType: "image/png", dataBase64: png.toString("base64") }]);
    assert.ok(!r.output.includes("iVBOR"), "no base64 in the text output");
    assert.match(r.output, /mimeType: image\/png\nbytes: 70/);
    assert.deepEqual(reads[0], { encoding: "base64", maxBytes: 10 * 1024 * 1024 });
    for (const bad of ["cut.png", "notes.png"]) {
      const e = await call(bad);
      assert.equal(e.isError, true, bad);
      assert.match(e.output, /not a complete PNG, JPEG, GIF or WebP image/);
      assert.equal(e.images, undefined);
    }
  } finally {
    await handle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("view_image on a Windows connection: reads the drive path through that runner, names the file, reports its SHA-256", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const reads: string[] = [];
  const runner = {
    readFile: async (path: string) => (reads.push(path), { text: png.toString("base64"), truncated: false }),
    writeFile: async () => { throw new Error("view_image must not write"); },
  } as unknown as Runner;
  const r = await run(viewImage, { path: "renders\\worm-bent.png" }, runner, "C:\\work\\worms");
  assert.deepEqual(reads, ["C:\\work\\worms\\renders\\worm-bent.png"]);
  assert.deepEqual(r.images, [{ name: "worm-bent.png", mimeType: "image/png", dataBase64: png.toString("base64") }]);
  const { createHash } = await import("node:crypto");
  assert.match(r.output, new RegExp(`sha256: ${createHash("sha256").update(png).digest("hex")}$`));
  // Not canonical base64 (a stray padding bit): refused, so the stored copy can only ever be the exact bytes.
  const sloppy = { readFile: async () => ({ text: png.toString("base64").replace(/g==$/, "h=="), truncated: false }) } as unknown as Runner;
  const refused = await run(viewImage, { path: "C:\\x.png" }, sloppy, null);
  assert.equal(refused.isError, true);
  assert.match(refused.output, /invalid image data/);
  assert.equal(refused.images, undefined);
});
