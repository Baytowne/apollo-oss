// Captured ssh exec (keep: "head_tail" / fullLog): bounded head+tail over ssh, full logs on the remote host, and a
// timeout or Stop that stops the remote process tree by its recorded identity instead of only killing the ssh client.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, type ExecFileException } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Connection } from "@apollo/protocol";
import { captureScript, createSshRunnerProvider, parseCapture, parsePoll, PollFeed, pollScript, shq, stopScript, type SshExec, type SshExecOptions } from "../ssh.js";

const POSIX = process.platform !== "win32";
const conn = (settings: Record<string, unknown>): Connection => ({ id: "c1", kind: "ssh", name: "box", settings, health: "unknown", lastCheckedAt: null, lastError: null });
const BOX = conn({ host: "box.example", user: "dev" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** True once `pid` is gone; a just-killed process can linger briefly as a zombie until it is reaped. */
async function gone(pid: number, ms = 3000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (!alive(pid)) return true;
  return !alive(pid);
}

/** Fake execFile answering each call with the next reply; records argv, options and stdin. */
function fakeExec(...replies: { stdout?: string | Buffer; stderr?: string; err?: Partial<ExecFileException> }[]) {
  const calls: { args: string[]; opts: SshExecOptions; stdin: string }[] = [];
  const exec: SshExec = (_file, args, opts, cb) => {
    const stdin = new PassThrough();
    const chunks: Buffer[] = [];
    stdin.on("data", (c: Buffer) => chunks.push(c));
    stdin.on("end", () => {
      calls.push({ args, opts, stdin: Buffer.concat(chunks).toString() });
      const r = replies.shift() ?? {};
      cb(r.err ? (Object.assign(new Error("Command failed"), r.err) as ExecFileException) : null, Buffer.from(r.stdout ?? ""), Buffer.from(r.stderr ?? ""));
    });
    return { stdin };
  };
  return { exec, calls };
}

/**
 * A "remote host" on this machine: a relay process stands in for the ssh client and runs the remote command in its own
 * process group, so killing the relay (what a timeout does to ssh) leaves the remote shell running, as sshd would.
 */
function localHost(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), "apollo-ssh-host-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const pids = join(state, "remote-pids");
  const relay = `const c = require("child_process").spawn("sh", ["-c", process.argv[1]], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
require("fs").appendFileSync(process.env.FAKE_SSH_PIDS, c.pid + "\\n");
c.stdin.on("error", () => {}); process.stdin.pipe(c.stdin); c.stdout.pipe(process.stdout); c.stderr.pipe(process.stderr);
c.on("exit", (code) => { process.exitCode = code ?? 255; });`;
  const exec: SshExec = (_file, args, opts, cb) =>
    execFile(process.execPath, ["-e", relay, args.at(-1)!], { ...opts, env: { ...process.env, XDG_STATE_HOME: state, FAKE_SSH_PIDS: pids } }, (err, stdout, stderr) => cb(err, stdout as Buffer, stderr as Buffer));
  const remotePids = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
  t.after(() => { for (const p of remotePids()) if (alive(p)) process.kill(-p, "SIGKILL"); });
  return { exec, state, remotePids, logRoot: join(state, "apollo", "command-logs") };
}

test("head_tail sends the command over stdin and parses the bounded excerpt, totals and kept log", async () => {
  const { exec, calls } = fakeExec({ stdout: "head\n…[10 bytes of stdout omitted]…\ntail\n", stderr: "warn\n\n@@apollo-out 30 5 /home/dev/.local/state/apollo/command-logs/s1\n", err: { code: 2 } });
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const r = await runner.exec("make 'all'", { cwd: "/src", env: { CI: "1" }, keep: "head_tail", fullLog: true, maxOutputBytes: 20 });
  assert.equal(calls[0]!.stdin, `export CI='1'; cd '/src' && make 'all'`, "the script is data on stdin, not quoted into the ssh line");
  assert.match(calls[0]!.args.at(-1)!, /^sh -c '/);
  assert.match(calls[0]!.args.at(-1)!, /cat > "\$d\/cmd\.sh"/);
  assert.deepEqual(
    { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, totalBytes: r.totalBytes, logFiles: r.logFiles },
    { exitCode: 2, stdout: "head\n…[10 bytes of stdout omitted]…\ntail\n", stderr: "warn\n", truncated: true, totalBytes: { stdout: 30, stderr: 5 }, logFiles: { stdout: "/home/dev/.local/state/apollo/command-logs/s1/stdout", stderr: "/home/dev/.local/state/apollo/command-logs/s1/stderr" } },
  );
  assert.deepEqual(parseCapture("x\n@@apollo-out 1 2 -\n"), { stderr: "x", totals: { stdout: 1, stderr: 2 }, logDir: null, stop: null });
  assert.deepEqual(parseCapture("\n@@apollo-out 1 2 -\n@@apollo-stop killed\n").stop, "killed");
  assert.deepEqual(parseCapture("@@apollo-stop missing\n"), { stderr: "", totals: null, logDir: null, stop: "missing" });
});

test("a timed-out captured exec sends a second ssh call that stops the remote tree, not only the client", async () => {
  const { exec, calls } = fakeExec({ err: { killed: true, signal: "SIGTERM" } as Partial<ExecFileException> }, { stdout: "partial\n", stderr: "\n@@apollo-out 8 0 -\n@@apollo-stop terminated\n" });
  const r = await createSshRunnerProvider(exec).createRunner(BOX).exec("sleep 99", { keep: "head_tail", timeoutMs: 50 });
  assert.equal(calls.length, 2);
  const stamp = /d="\$b\/([^"]+)"/.exec(calls[0]!.args.at(-1)!)![1]!;
  assert.equal(calls[1]!.args.at(-1), `sh -c ${shq(stopScript(stamp, 1024 * 1024, false))}`, "the stop targets the same recorded job");
  assert.deepEqual([r.timedOut, r.exitCode, r.stdout], [true, null, "partial\n"]);
  assert.match(r.stderr, /apollo: stopped the remote process tree \(SIGTERM\)/);
  assert.equal(captureScript(stamp, 10, false).includes("ps -o lstart="), true, "the remote shell records its start identity");
});

const WIN = conn({ host: "win", user: "dev", shell: "powershell" });
/** The PowerShell script inside a `psCommand` ssh command line (base64 UTF-8 in a fixed `-Command` bootstrap). */
const decodePs = (line: string) => Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(line)![1]!, "base64").toString("utf8");

test("PowerShell head_tail/fullLog is captured on the remote host: script on stdin, excerpt and Windows log paths back", async () => {
  const dir = "C:\\Users\\dev\\AppData\\Local\\Apollo\\command-logs\\s1";
  const { exec, calls } = fakeExec({ stdout: "head\n…[10 bytes of stdout omitted]…\nTHE END\n", stderr: `warn\r\n\r\n@@apollo-out 300 6 ${dir}\r\n`, err: { code: 3 } });
  const r = await createSshRunnerProvider(exec).createRunner(WIN).exec("dir 'C:\\it''s'", { cwd: "C:\\work", keep: "head_tail", fullLog: true, maxOutputBytes: 100 });
  const line = calls[0]!.args.at(-1)!;
  assert.match(line, /^powershell\.exe -NoProfile -NonInteractive -Command "\. \(\[scriptblock\]::Create\(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('[A-Za-z0-9+/=]+'\)\)\)\)"$/);
  assert.ok(line.length < 8191, `under cmd.exe's command-line limit (${line.length})`);
  const script = decodePs(line);
  assert.match(script, /Start-Process -FilePath powershell\.exe/);
  assert.match(script, /'cpid'.*'cident'/s, "the command child's identity is recorded too");
  assert.match(script, /\$M=\[long\]100/);
  const body = Buffer.from(calls[0]!.stdin, "base64").toString("utf8");
  assert.match(body, /Set-Location -LiteralPath 'C:\\work'; \$global:LASTEXITCODE = 0; & \{ dir 'C:\\it''s' \}/, "the command is data on stdin, not on the command line");
  assert.ok(!script.includes("dir 'C:"), "and never inside the encoded command line");
  assert.deepEqual(
    { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, totalBytes: r.totalBytes, logFiles: r.logFiles },
    { exitCode: 3, stdout: "head\n…[10 bytes of stdout omitted]…\nTHE END\n", stderr: "warn\n", truncated: true, totalBytes: { stdout: 300, stderr: 6 }, logFiles: { stdout: `${dir}\\stdout`, stderr: `${dir}\\stderr` } },
  );
});

test("PowerShell timeout: a second ssh call taskkills only an identity-verified tree, or reports it unverified", async () => {
  for (const [result, note] of [["killed", /force-stopped the remote process tree/], ["unverified", /no recorded start identity, so Apollo did not signal it/]] as const) {
    const { exec, calls } = fakeExec({ err: { killed: true, signal: "SIGTERM" } as Partial<ExecFileException> }, { stdout: "partial\r\n", stderr: `\r\n@@apollo-out 9 0 -\r\n@@apollo-stop ${result}\r\n` });
    const r = await createSshRunnerProvider(exec).createRunner(WIN).exec("Start-Sleep 99", { keep: "head_tail", timeoutMs: 50 });
    assert.equal(calls.length, 2);
    const start = decodePs(calls[0]!.args.at(-1)!);
    const stop = decodePs(calls[1]!.args.at(-1)!);
    const stamp = /\$d=Join-Path \$b '([^']+)'/.exec(start)![1]!;
    assert.ok(stop.includes(`$d=Join-Path $b '${stamp}'`), "the stop targets the same recorded run");
    assert.ok(stop.indexOf("elseif($w -eq ''){3}") < stop.indexOf("taskkill"), "a missing identity is decided before any taskkill");
    assert.match(stop, /if\(\$v -eq 1\)\{\$hit=\$true;\$null=& taskkill\.exe \/PID \(\[int\]\$pt\) \/T \/F/, "taskkill only for a verified match");
    assert.match(stop, /\$ErrorActionPreference='Continue'/, "taskkill's stderr cannot abort the stop script under PowerShell 5.1");
    assert.deepEqual([r.timedOut, r.exitCode, r.stdout], [true, null, "partial\r\n"]);
    assert.match(r.stderr, note);
  }
});

test("POSIX remote stop never signals a pid with no recorded identity", () => {
  const script = stopScript("s", 10, false);
  assert.match(script, /\[ -n "\$want" \] \|\| return 3/);
  assert.ok(script.indexOf("[ $v -eq 3 ] && r=unverified") < script.indexOf("kill -s TERM"));
  assert.match(script, /if \[ \$v -eq 0 \]; then/, "signals only after a verified match");
});

test("POSIX remote: a long log returns its head and tail; the full log stays on the remote host", { skip: !POSIX }, async (t) => {
  const host = localHost(t);
  const runner = createSshRunnerProvider(host.exec).createRunner(BOX);
  const cmd = `printf '%s\\n' "it's quoted"; i=0; while [ $i -lt 5000 ]; do echo "line $i"; i=$((i+1)); done; echo ERR >&2; exit 7`;
  const r = await runner.exec(cmd, { keep: "head_tail", fullLog: true, maxOutputBytes: 2000 });
  assert.equal(r.exitCode, 7);
  assert.equal(r.truncated, true);
  assert.match(r.stdout, /^it's quoted\nline 0\n/);
  assert.match(r.stdout, /line 4999\n$/);
  assert.match(r.stdout, /bytes of stdout omitted/);
  assert.equal(r.stderr, "ERR\n");
  assert.ok(r.logFiles && r.logFiles.stdout.startsWith(host.logRoot));
  const full = readFileSync(r.logFiles!.stdout, "utf8");
  assert.equal(full.split("\n").length, 5002);
  assert.equal(existsSync(r.logFiles!.stdout.replace(/stdout$/, "cmd.sh")), false, "the command text (and any env values in it) is removed");
  const small = await runner.exec("echo hi", { keep: "head_tail", fullLog: true });
  assert.deepEqual([small.stdout, small.stderr, small.truncated, small.logFiles], ["hi\n", "", false, undefined]);
  assert.deepEqual(readdirSync(host.logRoot).length, 1, "an untruncated run leaves no directory");
});

test("POSIX remote: Stop after the command is ready stops it by its recorded pid and returns what it wrote", { skip: !POSIX }, async (t) => {
  const host = localHost(t);
  // Readiness is the command's own output arriving through the live poll, not a guessed delay.
  const runner = createSshRunnerProvider(host.exec, { outputPollMs: 50 }).createRunner(BOX);
  const pidFile = join(host.state, "cmd-pid");
  const stop = new AbortController();
  const seen: string[] = [];
  const cap = setTimeout(() => stop.abort(), 20_000); // bound only; normally aborted on readiness
  t.after(() => clearTimeout(cap));
  const r = await runner.exec(`echo $$ > ${shq(pidFile)}; echo started; sleep 30`, {
    keep: "head_tail",
    timeoutMs: 60_000,
    signal: stop.signal,
    onOutput: (stream, text) => {
      seen.push(`${stream}:${text}`);
      if (seen.join("").includes("started")) stop.abort();
    },
  });
  clearTimeout(cap);
  assert.match(seen.join(""), /stdout:started\n/, "live output arrived before the Stop");
  assert.deepEqual([r.interrupted, r.timedOut, r.exitCode], [true, false, null]);
  assert.match(r.stdout, /^started\n/, "what the command wrote comes back from the remote log after the Stop");
  assert.match(r.stderr, /apollo: (stopped|force-stopped) the remote process tree/);
  const cmdPid = Number(readFileSync(pidFile, "utf8").trim());
  const [remoteShell] = host.remotePids();
  assert.equal(await gone(cmdPid), true, "the command under the remote shell is stopped");
  assert.equal(await gone(remoteShell!), true, "and the remote shell itself");
  assert.deepEqual(readdirSync(host.logRoot), [], "the stop collected the output, then removed the directory");
});

test("POSIX remote: live output arrives incrementally while the command runs; a quiet runner never polls", { skip: !POSIX }, async (t) => {
  const host = localHost(t);
  const runner = createSshRunnerProvider(host.exec, { outputPollMs: 50 }).createRunner(BOX);
  const gate = join(host.state, "gate");
  const seen: string[] = [];
  // The command waits for the test to see its first line before writing the second: progress is proven, not timed.
  const r = await runner.exec(`printf 'first\\n'; i=0; while [ ! -f ${shq(gate)} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; printf 'second\\n' >&2; echo é`, {
    keep: "head_tail",
    onOutput: (stream, text) => {
      seen.push(`${stream}:${text}`);
      if (seen.join("").includes("first")) writeFileSync(gate, "");
    },
  });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, "first\né\n");
  assert.equal(r.stderr, "second\n");
  assert.equal(seen[0], "stdout:first\n", "the first line arrived on its own, before the command finished");
  assert.ok(seen.every((x) => !x.includes("�")), "never half a character");
});

test("PollFeed: offsets advance by bytes, backlog over the bound is skipped with a marker, characters are never split", () => {
  const got: string[] = [];
  const feed = new PollFeed((stream, text) => got.push(`${stream}:${text}`));
  const e = Buffer.from("é");
  feed.apply({ stdout: { size: 3, start: 0, chunk: Buffer.from([0x61, e[0]!]) }, stderr: { size: 0, start: 0, chunk: Buffer.alloc(0) } });
  feed.apply({ stdout: { size: 3, start: 2, chunk: Buffer.from([e[1]!]) }, stderr: { size: 0, start: 0, chunk: Buffer.alloc(0) } });
  assert.deepEqual(got, ["stdout:a", "stdout:é"]);
  assert.deepEqual(feed.offset, { stdout: 3, stderr: 0 });
  // 1000 new bytes but only the last 4 came back, starting inside a character.
  feed.apply({ stdout: { size: 1003, start: 999, chunk: Buffer.from([e[1]!, 0x78, 0x79, 0x7a]) }, stderr: { size: 0, start: 0, chunk: Buffer.alloc(0) } });
  assert.equal(got.at(-1), "stdout:\n…[997 bytes of stdout skipped]…\nxyz");
  assert.deepEqual(feed.offset, { stdout: 1003, stderr: 0 });
  assert.equal(parsePoll("missing=1"), null);
  assert.deepEqual(parsePoll(`stdout=5 2\n@@chunk\n${Buffer.from("llo").toString("base64")}\nstderr=0 0\n@@chunk\n`)!.stdout, { size: 5, start: 2, chunk: Buffer.from("llo") });
  assert.match(pollScript("s1", { stdout: 7, stderr: 0 }, 16), /part stdout 7\npart stderr 0$/);
});

test("live output polls stop when the command ends and are not made without onOutput", async () => {
  const calls: string[] = [];
  let finish = null as (() => void) | null; // assigned by the fake exec; the cast keeps TS from narrowing it to null
  const exec: SshExec = (_file, args, _opts, cb) => {
    const line = args.at(-1)!;
    calls.push(line.includes("part stdout") ? "poll" : line.includes('cat > "$d/cmd.sh"') ? "start" : "other");
    const stdin = new PassThrough();
    stdin.resume();
    if (line.includes("part stdout")) {
      // Answers like the real script: from the requested offset, the file holding "hi\n".
      const from = Number(/part stdout (\d+)/.exec(line)![1]);
      const chunk = Buffer.from("hi\n").subarray(Math.min(from, 3));
      setImmediate(() => cb(null, Buffer.from(`stdout=3 ${Math.min(from, 3)}\n@@chunk\n${chunk.toString("base64")}\nstderr=0 0\n@@chunk\n`), Buffer.alloc(0)));
    } else {
      finish = () => cb(null, Buffer.from("hi\n"), Buffer.from("\n@@apollo-out 3 0 -\n"));
    }
    return { stdin };
  };
  const seen: string[] = [];
  const runner = createSshRunnerProvider(exec, { outputPollMs: 10 }).createRunner(BOX);
  const pending = runner.exec("make", { keep: "head_tail", onOutput: (_s, text) => seen.push(text) });
  for (let i = 0; i < 200 && !seen.length; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50)); // several more polls at 10 ms
  assert.ok(calls.filter((c) => c === "poll").length >= 2);
  assert.deepEqual(seen, ["hi\n"], "later polls with no new bytes emit nothing");
  finish!();
  const r = await pending;
  assert.equal(r.stdout, "hi\n");
  const polls = calls.filter((c) => c === "poll").length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls.filter((c) => c === "poll").length, polls, "no poll after the command ended");
  calls.length = 0;
  const quiet = runner.exec("make", { keep: "head_tail" });
  await new Promise((r) => setTimeout(r, 60));
  finish!();
  await quiet;
  assert.deepEqual(calls, ["start"], "without onOutput there is only the command's own ssh call");
});

test("writeFile expectSha256 over ssh: no hash tool refuses rather than writing unchecked", async () => {
  const { exec, calls } = fakeExec({ err: { code: 5 } }, { err: { code: 4 } });
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  await assert.rejects(runner.writeFile("/srv/a.txt", "x", { expectSha256: "0".repeat(64) }), /no sha256sum, shasum or openssl/);
  await assert.rejects(runner.writeFile("/srv/a.txt", "x", { expectSha256: null }), /^Error: stale write: \/srv\/a\.txt now exists/);
  assert.match(calls[0]!.args.at(-1)!, /sha256sum/);
});

test("POSIX remote: writeFile honours expectSha256 before replacing, and a stale write leaves no temporary", { skip: !POSIX }, async (t) => {
  const host = localHost(t);
  const runner = createSshRunnerProvider(host.exec).createRunner(BOX);
  const f = join(host.state, "remote.txt");
  await runner.writeFile(f, "v1\n", { expectSha256: null });
  const { createHash } = await import("node:crypto");
  const seen = createHash("sha256").update("v1\n").digest("hex");
  await runner.writeFile(f, "v2\n", { expectSha256: seen });
  assert.equal(readFileSync(f, "utf8"), "v2\n");
  await assert.rejects(runner.writeFile(f, "v3\n", { expectSha256: seen }), /stale write: .* changed since it was read/);
  await assert.rejects(runner.writeFile(f, "v3\n", { expectSha256: null }), /stale write: .* now exists/);
  assert.equal(readFileSync(f, "utf8"), "v2\n");
  assert.deepEqual(readdirSync(host.state).filter((n) => n.endsWith(".tmp")), []);
});

// A killed connection ends the remote stdin early, and base64 -d accepts a cut on a 4-character boundary.
test("POSIX remote: a write or command cut off mid-transfer changes nothing and runs nothing", { skip: !POSIX }, async (t) => {
  const host = localHost(t);
  let cutAt = Infinity;
  const exec: SshExec = (file, args, opts, cb) => {
    const child = host.exec(file, args, opts, cb);
    const front = new PassThrough();
    const chunks: Buffer[] = [];
    front.on("data", (c: Buffer) => chunks.push(c));
    front.on("end", () => child.stdin!.end(Buffer.concat(chunks).subarray(0, cutAt)));
    return { stdin: front };
  };
  const runner = createSshRunnerProvider(exec).createRunner(BOX);
  const f = join(host.state, "remote.txt");
  await runner.writeFile(f, "original\n");
  cutAt = 400;
  await assert.rejects(runner.writeFile(f, "x".repeat(3000)), /the connection dropped before everything arrived/);
  assert.equal(readFileSync(f, "utf8"), "original\n");
  assert.deepEqual(readdirSync(host.state).filter((n) => n.includes(".apollo-")), [], "no temporary left");
  const marker = join(host.state, "ran");
  cutAt = 12;
  const r = await runner.exec(`echo padding-so-the-cut-lands-early >/dev/null; : > ${shq(marker)}`, { keep: "head_tail" });
  assert.equal(r.exitCode, 6);
  assert.match(r.stderr, /did not arrive whole/);
  assert.equal(existsSync(marker), false, "a cut script is not run");
});
