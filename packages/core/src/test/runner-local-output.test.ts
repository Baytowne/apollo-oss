// Local runner: head+tail retention, full logs kept only when output was cut, and live output.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLogRoot, createLocalRunner } from "../runner-local.js";

/** Full logs go under a temp state folder for the test, never the user's. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "apollo-runner-out-"));
  const key = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
  const prev = process.env[key];
  process.env[key] = root;
  t.after(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, runner: createLocalRunner(root) };
}

/** Prints `n` numbered lines, then a final marker on stderr, without depending on the shell. */
const lines = (n: number) => ["-e", `for (let i = 0; i < ${n}; i++) process.stdout.write("line " + i + "\\n"); process.stderr.write("THE FAILURE\\n"); process.exitCode = 4`];

test("head_tail keeps the start and the end; fullLog keeps the complete output on disk", async (t) => {
  const { root, runner } = setup(t);
  const r = await runner.exec(process.execPath, { args: lines(20_000), keep: "head_tail", fullLog: true, maxOutputBytes: 4096 });
  assert.equal(r.exitCode, 4);
  assert.equal(r.truncated, true);
  assert.match(r.stdout, /^line 0\nline 1\n/);
  assert.match(r.stdout, /line 19999\n$/);
  assert.match(r.stdout, /…\[\d+ bytes of stdout omitted\]…/);
  assert.equal(r.stderr, "THE FAILURE\n");
  assert.ok(Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr) < 4096 + 100);
  const total = Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`).join("");
  assert.deepEqual(r.totalBytes, { stdout: Buffer.byteLength(total), stderr: 12 });
  assert.ok(r.logFiles, "kept because the output was cut");
  assert.ok(r.logFiles!.stdout.startsWith(commandLogRoot()) && commandLogRoot().startsWith(root));
  assert.equal(readFileSync(r.logFiles!.stdout, "utf8"), total);
  assert.equal(readFileSync(r.logFiles!.stderr, "utf8"), "THE FAILURE\n");
});

test("an untruncated fullLog run keeps no files; the default keeps the head with the old marker", async (t) => {
  const { runner } = setup(t);
  const small = await runner.exec(process.execPath, { args: lines(3), keep: "head_tail", fullLog: true });
  assert.equal(small.truncated, false);
  assert.equal(small.stdout, "line 0\nline 1\nline 2\n");
  assert.equal(small.logFiles, undefined);
  assert.deepEqual(existsSync(commandLogRoot()) ? readdirSync(commandLogRoot()) : [], [], "its log directory was removed");
  const head = await runner.exec(process.execPath, { args: lines(2000), maxOutputBytes: 100 });
  assert.equal(head.truncated, true);
  assert.match(head.stdout, /^line 0\n/);
  assert.match(head.stdout, /…\[output truncated at 100 bytes\]$/);
  assert.equal(head.logFiles, undefined);
});

test("onOutput streams text as it arrives, split only on whole characters", async (t) => {
  const { runner } = setup(t);
  const seen: string[] = [];
  const script = `process.stdout.write(Buffer.from([0xc3])); setTimeout(() => { process.stdout.write(Buffer.from([0xa9])); process.stdout.write("\\nnext"); }, 100)`;
  const r = await runner.exec(process.execPath, { args: ["-e", script], onOutput: (stream, text) => seen.push(`${stream}:${text}`) });
  assert.equal(r.stdout, "é\nnext");
  assert.ok(seen.every((s) => s.startsWith("stdout:")), seen.join("|"));
  assert.equal(seen.map((s) => s.slice("stdout:".length)).join(""), "é\nnext");
  assert.ok(seen.every((s) => !s.includes("�")), "no half characters");
  let calls = 0;
  const broken = await runner.exec(process.execPath, { args: ["-e", "console.log('ok')"], onOutput: () => { calls++; throw new Error("observer bug"); } });
  assert.equal(broken.stdout, "ok\n", "a failing observer never affects the command");
  assert.ok(calls >= 1);
});
