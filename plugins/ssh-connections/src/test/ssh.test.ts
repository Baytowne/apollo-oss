import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { PassThrough } from "node:stream";
import type { Connection } from "@apollo/protocol";
import { createSshRunnerProvider, nativeCall, parseSettings, psCommand, resetHosts, shq, sshArgs, testHost, windowsArg, type SshExec, type SshExecOptions } from "../ssh.js";

interface Reply {
  err?: Partial<ExecFileException>;
  stdout?: string | Buffer;
  stderr?: string;
}
interface Call {
  file: string;
  args: string[];
  opts: SshExecOptions;
  stdin: string;
}

/** Fake execFile: records argv + stdin, answers each call with the next reply. */
function fakeExec(...replies: Reply[]): { exec: SshExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: SshExec = (file, args, opts, cb) => {
    const stdin = new PassThrough();
    const chunks: Buffer[] = [];
    stdin.on("data", (c: Buffer) => chunks.push(c));
    stdin.on("end", () => {
      calls.push({ file, args, opts, stdin: Buffer.concat(chunks).toString() });
      const r = replies.shift() ?? {};
      const err = r.err ? (Object.assign(new Error("Command failed"), r.err) as ExecFileException) : null;
      cb(err, Buffer.from(r.stdout ?? ""), Buffer.from(r.stderr ?? ""));
    });
    return { stdin };
  };
  return { exec, calls };
}

function conn(settings: Record<string, unknown>): Connection {
  return { id: "c1", kind: "ssh", name: "box", settings, health: "unknown", lastCheckedAt: null, lastError: null };
}

const BOX = conn({ host: "box.example", user: "dev", port: 2222, identityFile: "/keys/id_ed25519" });

test("shq quotes spaces and single quotes as one shell word", (t: TestContext) => {
  assert.equal(shq("a b"), "'a b'");
  assert.equal(shq("it's"), `'it'\\''s'`);
  assert.equal(shq(""), "''");
  try {
    execFileSync("sh", ["-c", "true"]);
  } catch {
    t.diagnostic("no sh on PATH; round-trip skipped");
    return;
  }
  for (const s of ["a b", "it's", `$HOME "x" \`id\` ; rm -rf / '`, "multi\nline"]) {
    assert.equal(execFileSync("sh", ["-c", `printf %s ${shq(s)}`]).toString(), s);
  }
});

test("sshArgs: batch mode, timeout, port, identity, destination, single remote arg", () => {
  assert.deepEqual(sshArgs({ host: "h", user: "u", port: 22, identityFile: "/k" }, "echo hi"), [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-p", "22", "-i", "/k", "u@h", "echo hi",
  ]);
  assert.deepEqual(sshArgs({ host: "h", user: "u" }, "x"), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "u@h", "x"]);
});

// A source overview asks for ~20 git calls at once; Windows OpenSSH resets the 11th and later connections it sees at
// once (MaxStartups 10), so a computer's commands go 8 at a time. Measured against the PC: 8 of 20 reset without it.
// A source overview asks for ~20 git calls at once; Windows OpenSSH resets the 11th and later connections it sees at
// once (MaxStartups 10), so a computer's commands go 8 at a time. Measured against the PC: 8 of 20 reset without it.
test("one computer runs at most 8 commands at a time, each held open until its reply, and a stopped call never starts", async (t: TestContext) => {
  // Windows has no shared connection to ride, so each command takes its own; the limit is what counts here.
  t.after(resetHosts);
  let peak = 0;
  const inFlight = new Set<string>();
  const started: string[] = [];
  const release = new Map<string, () => void>();
  // Each command stays open until the test lets its reply in; a reply arrives when its stdin ends, as fakeExec's does.
  const exec: SshExec = (_file, args, _opts, cb) => {
    const key = args.at(-1)!;
    started.push(key);
    inFlight.add(key);
    peak = Math.max(peak, inFlight.size);
    // `end` can fire before run() returns, so the listener is registered here, before the stdin is handed back.
    const stdin = new PassThrough();
    let ended = false;
    const reply = () => release.set(key, () => { inFlight.delete(key); cb(null, Buffer.from("ok"), Buffer.alloc(0)); });
    stdin.on("data", () => {});
    stdin.on("end", () => { ended = true; reply(); });
    queueMicrotask(() => { if (!ended) reply(); });
    return { stdin };
  };
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const twelve = Array.from({ length: 12 }, (_, i) => runner.exec(`echo ${i}`));
  for (let i = 0; i < 50 && inFlight.size < 8; i++) await new Promise((r) => setImmediate(r));
  assert.equal(inFlight.size, 8, "the first eight start at once");
  assert.equal(peak, 8);
  // Replies come in one at a time, and each lets the next command start.
  while (release.size > 0) {
    const [key, done] = [...release][0];
    release.delete(key);
    done();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(twelve);
  assert.equal(started.length, 12, "the rest follow, none dropped");
  assert.equal(peak, 8);

  // A call stopped while it waits for a slot never reaches the computer.
  const ac = new AbortController();
  ac.abort();
  const stopped = await runner.exec("echo stopped", { signal: ac.signal });
  assert.equal(stopped.interrupted, true);
  assert.equal(started.at(-1), `sh -c 'echo 11'`);
});

test("exec wraps cwd and command in sh -c with escaping", async () => {
  const { exec, calls } = fakeExec({ stdout: "ok\n" });
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const r = await runner.exec("echo 'hi there'", { cwd: "/my dir/it's", env: { FOO: "a b" } });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, "ok\n");
  assert.equal(calls[0]!.file, "ssh");
  const script = `export FOO='a b'; cd '/my dir/it'\\''s' && echo 'hi there'`;
  assert.equal(calls[0]!.args.at(-1), `sh -c ${shq(script)}`);
  assert.equal(calls[0]!.args.at(-2), "dev@box.example");
  assert.equal(calls[0]!.opts.timeout, 120_000);
});

test("exec rejects invalid env names", async () => {
  const runner = createSshRunnerProvider(fakeExec().exec).createRunner(BOX);
  await assert.rejects(runner.exec("true", { env: { "A;B": "x" } }), /invalid environment variable/);
});

test("validateSettings rejects bad input and accepts good input", async () => {
  const p = createSshRunnerProvider(fakeExec().exec);
  const ok = { host: "box.example", user: "dev" };
  await p.validateSettings("ssh", ok);
  await p.validateSettings("ssh", { ...ok, port: "2222", identityFile: "/home/dev/.ssh/id" });
  await assert.rejects(p.validateSettings("local", ok), /kind local/);
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ ...ok, host: "-oProxyCommand=sh" }, /host/],
    [{ ...ok, host: "a b" }, /host/],
    [{ ...ok, host: undefined }, /host/],
    [{ ...ok, user: "root;rm" }, /user/],
    [{ ...ok, user: "-l" }, /user/],
    [{ ...ok, port: 0 }, /port/],
    [{ ...ok, port: 65536 }, /port/],
    [{ ...ok, port: 22.5 }, /port/],
    [{ ...ok, port: "22a" }, /port/],
    [{ ...ok, identityFile: "id_rsa" }, /identityFile/],
    [{ ...ok, identityFile: 7 }, /identityFile/],
    [{ ...ok, shell: "cmd;rm" }, /shell/],
  ];
  for (const [settings, re] of bad) await assert.rejects(p.validateSettings("ssh", settings), re, JSON.stringify(settings));
  assert.throws(() => p.createRunner(conn({ host: "h" })), /user/);
});

test("test: ok reports latency", async () => {
  const { exec, calls } = fakeExec({ stdout: "apollo-ok\n" });
  const r = await createSshRunnerProvider(exec).test(BOX);
  assert.equal(r.ok, true);
  assert.equal(typeof r.latencyMs, "number");
  assert.match(r.detail, /dev@box\.example/);
  assert.deepEqual(calls[0]!.args, [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-p", "2222", "-i", "/keys/id_ed25519", "dev@box.example", "sh -c 'printf apollo-ok'",
  ]);
});

test("test: failure summarizes stderr", async () => {
  const { exec } = fakeExec({
    err: { code: 255 },
    stderr: "Warning: Permanently added 'x' to known hosts.\n\nssh: connect to host box.example port 2222: Connection refused\n",
  });
  const r = await createSshRunnerProvider(exec).test(BOX);
  assert.deepEqual(r, { ok: false, latencyMs: null, detail: "ssh: connect to host box.example port 2222: Connection refused" });
  const r2 = await createSshRunnerProvider(fakeExec({ err: { code: 255 } }).exec).test(BOX);
  assert.equal(r2.detail, "ssh exited with code 255");
  const r3 = await createSshRunnerProvider(fakeExec().exec).test(conn({ host: "h", user: "u", port: 0 }));
  assert.equal(r3.ok, false);
  assert.match(r3.detail, /port/);
});

test("readFile decodes base64 and flags truncation", async () => {
  const { exec, calls } = fakeExec(
    { stdout: Buffer.from("hello ").toString("base64") + "\n" },
    { stdout: Buffer.from("hi").toString("base64") + "\n" },
    { err: { code: 1 }, stderr: "not a regular file: /nope\n" },
  );
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  assert.deepEqual(await runner.readFile("/a b.txt", { maxBytes: 5 }), { text: "hello", truncated: true });
  assert.deepEqual(await runner.readFile("/x", { maxBytes: 5 }), { text: "hi", truncated: false });
  assert.match(calls[0]!.args.at(-1)!, /head -c 6 /);
  // The inner shq'd path appears re-escaped inside the outer sh -c word.
  assert.ok(calls[0]!.args.at(-1)!.includes(shq(`'/a b.txt'`).slice(1, -1)));
  await assert.rejects(runner.readFile("/nope"), /read \/nope failed: not a regular file/);
});

test("writeFile sends base64 on stdin, decodes to temp file, then renames", async () => {
  const { exec, calls } = fakeExec({}, { err: { code: 1 }, stderr: "mv: permission denied\n" });
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const text = "hÃ©llo 'world'\n";
  await runner.writeFile("/srv/it's.txt", text);
  assert.equal(Buffer.from(calls[0]!.stdin, "base64").toString("utf8"), text);
  const remote = calls[0]!.args.at(-1)!;
  assert.ok(remote.startsWith("sh -c "));
  // Unwrap the outer sh -c quoting to inspect the script.
  const script = remote.slice("sh -c '".length, -1).replaceAll(`'\\''`, "'");
  // Decoded, checked against the byte count sent (a cut transfer must not replace the file), then renamed.
  assert.match(script, new RegExp(String.raw`^base64 -d > '\/srv\/it'\\''s\.txt\.apollo-[0-9a-f]{8}\.tmp' && \{ \[ "\$\(wc -c < '\/srv\/it'\\''s\.txt\.apollo-[0-9a-f]{8}\.tmp' \| tr -d ' '\)" = ${Buffer.byteLength(text)} \] \|\| \(exit 6\); \} && mv -f '\/srv\/it'\\''s\.txt\.apollo-[0-9a-f]{8}\.tmp' '\/srv\/it'\\''s\.txt' \|\| \{ rc=\$\?; rm -f `));
  await assert.rejects(runner.writeFile("/ro/x", "x"), /write \/ro\/x failed: mv: permission denied/);
});

test("exec timeout and output truncation", async () => {
  const { exec, calls } = fakeExec(
    { err: { killed: true, signal: "SIGTERM", code: null }, stdout: "partial" },
    { stdout: "abcdef", stderr: "zz" },
    { err: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, stdout: "abcd" },
  );
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const t = await runner.exec("sleep 99", { timeoutMs: 50 });
  assert.equal(t.timedOut, true);
  assert.equal(t.exitCode, null);
  assert.equal(calls[0]!.opts.timeout, 50);

  const tr = await runner.exec("yes", { maxOutputBytes: 4 });
  assert.equal(tr.truncated, true);
  assert.equal(tr.timedOut, false);
  assert.equal(tr.stdout, "abcd\n[output truncated at 4 bytes]");
  assert.equal(tr.stderr, "");
  assert.equal(calls[1]!.opts.maxBuffer, 5);

  const ov = await runner.exec("yes", { maxOutputBytes: 4 });
  assert.equal(ov.truncated, true);
  assert.equal(ov.timedOut, false);
});

test("stat, listDir, home parse GNU and BSD output", async () => {
  const { exec, calls } = fakeExec(
    { stdout: "directory 4096\n" },
    { stdout: "Regular File 12\n" },
    { err: { code: 3 } },
    { stdout: "f\t12\tb.txt\nd\t4096\tsrc\nl\t3\tlink\n" },
    { stdout: "Directory\t96\t./a dir\nRegular File\t5\t./z.txt\n" },
    { stdout: "/home/dev\n" },
  );
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  assert.deepEqual(await runner.stat("/srv"), { kind: "dir", size: 4096 });
  assert.deepEqual(await runner.stat("/srv/f"), { kind: "file", size: 12 });
  assert.equal(await runner.stat("/missing"), null);
  assert.deepEqual(await runner.listDir("/srv"), [
    { name: "b.txt", kind: "file", size: 12 },
    { name: "link", kind: "other", size: null },
    { name: "src", kind: "dir", size: null },
  ]);
  assert.deepEqual(await runner.listDir("/mac"), [
    { name: "a dir", kind: "dir", size: null },
    { name: "z.txt", kind: "file", size: 5 },
  ]);
  assert.equal(await runner.home(), "/home/dev");
  assert.equal(calls[5]!.args.at(-1), `sh -c 'echo ~'`);
});

test("Windows PowerShell SSH runner handles quoted paths, binary transfer and directory metadata", async () => {
  const { exec, calls } = fakeExec(
    { stdout: "ok\n" },
    { stdout: Buffer.from("hÃ©llo ").toString("base64") },
    {},
    { stdout: "directory 0" },
    { stdout: "regular file 6" },
    { err: { code: 3 } },
    { stdout: "f\t3\ta.txt\nd\t0\tsrc\n" },
    { stdout: "C:\\Users\\dev" },
  );
  const connection = conn({ host: "windows.example", user: "dev", shell: "powershell" });
  const provider = createSshRunnerProvider(exec);
  const runner = provider.createRunner(connection);
  const output = await runner.exec("Write-Output 'ok'", { cwd: "C:\\a dir\\it's", env: { FOO: "a'b" } });
  assert.equal(output.exitCode, 0);
  assert.equal(output.stdout, "ok\n");
  const remote = calls[0]!.args.at(-1)!;
  assert.ok(remote.startsWith("powershell.exe -NoProfile -NonInteractive -Command \". ([scriptblock]::Create("));
  const script = Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(remote)![1]!, "base64").toString("utf8");
  assert.ok(script.includes("Set-Location -LiteralPath 'C:\\a dir\\it''s'"));
  assert.ok(script.includes("SetEnvironmentVariable('FOO', 'a''b', 'Process')"));
  // 5 bytes of "héllo " cut inside the 2-byte é: the byte limit, not the character, decides.
  assert.deepEqual(await runner.readFile("C:\\a.txt", { maxBytes: 5 }), { text: "hÃ©", truncated: true });
  await runner.writeFile("C:\\a.txt", "new value");
  assert.equal(Buffer.from(calls[2]!.stdin, "base64").toString(), "new value");
  // Windows OpenSSH does not reliably pass end-of-input: the payload is one line, read with a deadline and checked by size.
  assert.ok(calls[2]!.stdin.endsWith("\n"));
  const write = Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(calls[2]!.args.at(-1)!)![1]!, "base64").toString("utf8");
  assert.ok(write.includes("ReadLineAsync()") && write.includes(".Wait(15000)") && write.includes("$bytes.Length -ne 9"));
  assert.ok(!write.includes("ReadToEnd"));
  assert.deepEqual(await runner.stat("C:\\work"), { kind: "dir", size: 0 });
  assert.deepEqual(await runner.stat("C:\\a.txt"), { kind: "file", size: 6 });
  assert.equal(await runner.stat("C:\\missing"), null);
  assert.deepEqual(await runner.listDir("C:\\work"), [
    { name: "a.txt", kind: "file", size: 3 },
    { name: "src", kind: "dir", size: null },
  ]);
  assert.equal(await runner.home(), "C:\\Users\\dev");
  const testResult = await createSshRunnerProvider(fakeExec({ stdout: "apollo-ok" }).exec).test(connection);
  assert.equal(testResult.ok, true);
  assert.ok(psCommand("Write-Output 'ok'").startsWith("powershell.exe -NoProfile"));
});

// Windows PowerShell 5.1 passed `rg 'a "b" c'` to rg split into words, so arguments are built for the C runtime's parser.
test("Windows program arguments keep quotes, spaces, empty strings and trailing backslashes", () => {
  assert.equal(windowsArg("plain"), "plain");
  assert.equal(windowsArg(""), '""');
  assert.equal(windowsArg('a "b" c'), '"a \\"b\\" c"');
  assert.equal(windowsArg("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
  assert.equal(windowsArg('x\\"y'), '"x\\\\\\"y"');
  const call = nativeCall("rg", ["-n", 'it\'s "x" y']);
  assert.ok(call.startsWith("$psi = [Diagnostics.ProcessStartInfo]::new('rg', '-n \"it''s \\\"x\\\" y\"');"), call);
  assert.match(call, /exit 9009/);
});

// Measured on a Windows PC: now and then an upload never reaches the remote command (about 1 in 6 over 1 MB). It
// gives up without writing, and the write is made again instead of failing (or, before, hanging until the timeout).
test("PowerShell writeFile is made again when the remote never received the payload", async () => {
  const lost = { err: { code: 7 }, stderr: "@@apollo-no-payload" };
  const { exec, calls } = fakeExec(lost, {}, lost, lost, lost);
  const runner = createSshRunnerProvider(exec).createRunner(conn({ host: "windows.example", user: "dev", shell: "powershell" }));
  await runner.writeFile("C:\\a.txt", "value");
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.stdin, calls[0]!.stdin);
  await assert.rejects(runner.writeFile("C:\\a.txt", "value"), /the connection dropped before everything arrived/);
  assert.equal(calls.length, 5, "three attempts, then the failure is reported");
});
