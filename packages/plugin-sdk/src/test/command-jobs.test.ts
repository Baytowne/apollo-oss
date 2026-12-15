// Source fixtures for the on-connection job protocol. POSIX cases run real processes through a minimal local runner;
// Windows cases check script shape everywhere and run for real only on win32.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  commandJobDriver,
  commandTargetFor,
  decodeCursor,
  encodeCursor,
  parseSnapshot,
  posixWrapper,
  windowsWrapper,
  winArg,
  WINDOWS_OP_MAX_CHARS,
  type CommandJobDriver,
} from "../command-jobs.js";
import type { ExecOptions, ExecResult, Runner } from "../types.js";

const POSIX = process.platform !== "win32";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs exec/writeFile on this machine, the way a connection's runner would, with the state dir in a temp folder. */
function localRunner(t: TestContext): { runner: Runner; state: string } {
  const state = mkdtempSync(join(tmpdir(), "apollo-jobs-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const env = POSIX ? { XDG_STATE_HOME: state } : { LOCALAPPDATA: state };
  const runner: Runner = {
    exec: (command: string, opts: ExecOptions = {}) =>
      new Promise<ExecResult>((resolve) => {
        execFile(command, opts.args ?? [], { env: { ...process.env, ...env, ...opts.env }, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) =>
          resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : null) : 0, stdout, stderr, truncated: false, timedOut: err?.killed === true }));
      }),
    readFile: async (path) => ({ text: readFileSync(path, "utf8"), truncated: false }),
    writeFile: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    stat: async () => null,
    listDir: async () => [],
    home: async () => homedir(),
  };
  return { runner, state };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await sleep(100);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let n = 0;
const id = () => `t${process.pid}-${n++}`;

async function startPosix(t: TestContext, command: string, extra: { env?: Record<string, string>; before?: (dir: string) => void } = {}) {
  const { runner, state } = localRunner(t);
  const driver = commandJobDriver("posix");
  const dir = await driver.prepare(runner, id());
  extra.before?.(dir);
  const { launcherPid } = await driver.launch(runner, dir, { command, cwd: state, shell: "sh", env: extra.env });
  t.after(async () => {
    // Never leave a fixture process behind.
    // A test may have removed the identity on purpose, so the protocol refuses to signal; then kill the group directly.
    const pid = existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8").trim() || 0) : 0;
    if (pid && alive(pid)) await driver.cancel(runner, dir, "test cleanup");
    if (pid && alive(pid)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });
  return { runner, driver, dir, state, launcherPid };
}

test("parseSnapshot reads key=value lines and base64 chunks, CRLF or not", () => {
  const text = ["pid=42", "alive=1", "ident=1", "exit=3", "cancel=stop now", "out=10", "err=2", "@@chunk", Buffer.from("héllo").toString("base64"), "@@chunk", ""].join("\r\n");
  const s = parseSnapshot(text);
  assert.deepEqual(s.observation, { missing: false, pid: 42, alive: true, pidReused: false, identityChecked: true, exitCode: 3, cancel: "stop now", bytes: { stdout: 10, stderr: 2 } });
  assert.equal(s.chunks[0]!.toString(), "héllo");
  assert.equal(s.chunks[1]!.length, 0);
  assert.equal(parseSnapshot("missing=1").observation.missing, true);
  assert.equal(parseSnapshot("pid=7\nalive=2\nident=1").observation.pidReused, true);
  assert.equal(parseSnapshot("pid=7\nalive=2\nident=1").observation.alive, false);
  const unverified = parseSnapshot("pid=7\nalive=3\nident=0").observation;
  assert.deepEqual([unverified.alive, unverified.identityChecked, unverified.pidReused], [true, false, false]);
});

test("cursors round-trip and reject anything else", () => {
  assert.equal(encodeCursor({ stdout: 12, stderr: 0 }), "12:0");
  assert.deepEqual(decodeCursor("12:0"), { stdout: 12, stderr: 0 });
  assert.deepEqual(decodeCursor(undefined), { stdout: 0, stderr: 0 });
  for (const bad of ["12", "-1:0", "a:b", "1:2:3"]) assert.throws(() => decodeCursor(bad), /cursor must be/);
});

test("commandTargetFor follows the connection, never a guess from paths", () => {
  assert.deepEqual(commandTargetFor({ kind: "local" }, "darwin"), { dialect: "posix", shell: "sh", nativePowerShell: false });
  assert.deepEqual(commandTargetFor({ kind: "local" }, "win32"), { dialect: "windows", shell: "cmd", nativePowerShell: false });
  assert.deepEqual(commandTargetFor({ kind: "ssh", settings: { shell: "powershell" } }), { dialect: "windows", shell: "powershell", nativePowerShell: true });
  assert.deepEqual(commandTargetFor({ kind: "ssh", settings: {} }), { dialect: "posix", shell: "sh", nativePowerShell: false });
});

test("winArg quotes like CommandLineToArgvW", () => {
  assert.equal(winArg("plain"), "plain");
  assert.equal(winArg("a b"), '"a b"');
  assert.equal(winArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(winArg("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
  assert.equal(winArg(""), '""');
});

test("POSIX wrapper interpolates only shq-quoted values and checks the cancel marker after recording its pid", () => {
  const w = posixWrapper("/state/apollo/command-jobs/j1", { script: { interpreter: "sh", source: "echo hi", args: ["it's", "$(id)"] }, cwd: "/a dir/it's", shell: "sh" });
  assert.equal(w.payloadName, "script.sh");
  assert.equal(w.payload, "echo hi");
  assert.match(w.wrapper, /cd -- '\/a dir\/it'\\''s'/);
  assert.match(w.wrapper, /"\$d\/script\.sh" 'it'\\''s' '\$\(id\)'/);
  assert.ok(w.wrapper.indexOf("mv -f pid.tmp pid") < w.wrapper.indexOf("[ -f cancel ] && exit 0"), "pid first, then the marker check");
  assert.ok(w.wrapper.indexOf('mv -f "$d/exit.tmp" "$d/exit"') > w.wrapper.indexOf("rc=$?"), "exit is written only after the payload returns");
});

/** Records Windows protocol scripts instead of running them. */
function recordingRunner(native: boolean) {
  const scripts: string[] = [];
  const files = new Map<string, string>();
  const reply = (script: string) => {
    if (script.includes("Win32_Process")) return "launched=4242";
    if (script.includes("taskkill")) return "result=killed";
    if (script.includes("@@chunk") || script.includes("missing=1")) return "pid=4242\nalive=1\nident=1\nout=0\nerr=0";
    return "C:\\Users\\u\\AppData\\Local\\Apollo\\command-jobs\\j1";
  };
  const runner: Runner = {
    exec: async (command, opts) => {
      let script = command;
      if (!native) {
        assert.equal(command, "powershell.exe");
        assert.ok(!opts!.args!.includes("-EncodedCommand"), "-EncodedCommand makes Windows PowerShell 5.1 write #< CLIXML to stderr");
        const i = opts!.args!.indexOf("-Command");
        assert.equal(i, opts!.args!.length - 2, "the bootstrap is the last argument");
        const m = /^\. \(\[scriptblock\]::Create\(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)\)\)\)$/.exec(opts!.args![i + 1]!);
        assert.ok(m, "a fixed bootstrap around base64 UTF-8");
        script = Buffer.from(m[1]!, "base64").toString("utf8");
        assert.ok(script.startsWith("[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ProgressPreference='SilentlyContinue';"), "progress is off before the protocol script");
      }
      scripts.push(script);
      return { exitCode: 0, stdout: reply(script), stderr: "", truncated: false, timedOut: false };
    },
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async (p, t) => void files.set(p, t),
    stat: async () => null,
    listDir: async () => [],
    home: async () => "C:\\Users\\u",
  };
  return { runner, scripts, files };
}

for (const native of [false, true]) {
  test(`Windows protocol (${native ? "ssh PowerShell" : "local cmd.exe"}): small scripts, identity-checked taskkill, WMI launch`, async () => {
    const { runner, scripts, files } = recordingRunner(native);
    const driver = commandJobDriver("windows", { nativePowerShell: native });
    const dir = await driver.prepare(runner, "j1");
    assert.equal(dir, "C:\\Users\\u\\AppData\\Local\\Apollo\\command-jobs\\j1");
    assert.deepEqual(await driver.launch(runner, dir, { command: "npm test", cwd: "C:\\repo dir", shell: native ? "powershell" : "cmd", env: { TOKEN: "x'y" } }), { launcherPid: 4242 });
    const snap = await driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 4096 }, { stream: "stderr", offset: 10, length: 4096 }, { stream: "stdout", offset: 99, length: 1 }, { stream: "stderr", offset: 0, length: 0 }]);
    assert.equal(snap.observation.pid, 4242);
    assert.equal(await driver.cancel(runner, dir, "stop"), "killed");
    for (const s of scripts) assert.ok(s.length <= WINDOWS_OP_MAX_CHARS, `script within the cmd.exe line budget (${s.length})`);
    const cancel = scripts.find((s) => s.includes("taskkill"))!;
    assert.ok(cancel.indexOf("StartTime.ToUniversalTime().Ticks") < cancel.indexOf("taskkill"), "identity check precedes taskkill");
    assert.ok(cancel.indexOf("result=unverified") < cancel.indexOf("taskkill"), "a missing identity refuses before taskkill");
    assert.match(cancel, /elseif\(\$w -eq ''\)\{3\}/, "no recorded identity is never treated as a match");
    assert.ok(cancel.indexOf("'cancel'") < cancel.indexOf("taskkill"), "marker precedes the kill");
    assert.match(scripts.find((s) => s.includes("Win32_Process"))!, /ShowWindow=\[uint16\]0/);
    const wrapper = files.get(`${dir}\\run.ps1`)!;
    assert.match(wrapper, /SetEnvironmentVariable\('TOKEN','x''y','Process'\)/);
    assert.match(wrapper, /-WorkingDirectory 'C:\\repo dir'/);
    assert.ok(files.has(`${dir}\\${native ? "cmd.ps1" : "cmd.txt"}`));
  });
}

test("Windows wrapper for a structured script quotes arguments for CreateProcess, not a shell", () => {
  const w = windowsWrapper("C:\\s\\j1", { script: { interpreter: "python", source: "print(1)", args: ['a "b"', "c d"] }, cwd: "C:\\r", shell: "cmd" });
  assert.equal(w.payloadName, "script.py");
  assert.match(w.wrapper, /\$exe='python\.exe';\$al='C:\\s\\j1\\script\.py "a \\"b\\"" "c d"'/);
});

test("POSIX: a job outlives its launcher, appends output incrementally and records its exit atomically", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir, launcherPid } = await startPosix(t, `printf 'é1\\n'; sleep 1; printf 'two\\n' >&2; printf done; exit 3`);
  assert.ok(launcherPid && launcherPid > 0);
  const early = await until(() => driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 100 }]), (s) => s.observation.bytes.stdout > 0);
  assert.equal(early.observation.alive, true, "running while it sleeps");
  assert.equal(early.observation.exitCode, null);
  assert.equal(early.chunks[0]!.toString(), "é1\n");
  // The outcome is the exit record, written atomically when the payload returns. The wrapper writes it and then
  // exits itself a moment later, so it may still be alive (or an unreaped zombie) when the record first appears.
  const end = await until(() => driver.snapshot(runner, dir), (s) => s.observation.exitCode !== null);
  assert.equal(end.observation.exitCode, 3);
  // Bounded: the wrapper has nothing left to run after the record, so it is gone within the window.
  const after = await until(() => driver.snapshot(runner, dir), (s) => !s.observation.alive, 5000);
  assert.equal(after.observation.alive, false, "the wrapper exits after recording the outcome");
  assert.equal(after.observation.exitCode, 3, "the outcome does not change");
  // Byte cursors: a read can stop inside a character; the next one continues exactly there.
  const part = await driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 1 }, { stream: "stdout", offset: 1, length: 100 }, { stream: "stderr", offset: 0, length: 100 }]);
  assert.equal(Buffer.concat([part.chunks[0]!, part.chunks[1]!]).toString(), "é1\ndone");
  assert.equal(part.chunks[2]!.toString(), "two\n");
  assert.equal(readFileSync(join(dir, "stdout"), "utf8"), "é1\ndone", "the full log is on the connection");
});

test("POSIX: a structured script runs with literal arguments; env values reach the process but not the disk", { skip: !POSIX }, async (t) => {
  const { runner, state } = localRunner(t);
  const driver = commandJobDriver("posix");
  const dir = await driver.prepare(runner, id());
  const args = ["a b", "it's", "$HOME", "`id`", ""];
  await driver.launch(runner, dir, { script: { interpreter: "sh", source: `printf '%s|' "$@"; printf '%s' "$SECRET_X" >&2`, args }, cwd: state, shell: "sh", env: { SECRET_X: "canary-env-value" } });
  const end = await until(() => driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 1000 }, { stream: "stderr", offset: 0, length: 1000 }]), (s) => s.observation.exitCode !== null);
  assert.equal(end.observation.exitCode, 0);
  assert.equal(end.chunks[0]!.toString(), args.map((a) => `${a}|`).join(""));
  assert.equal(end.chunks[1]!.toString(), "canary-env-value");
  for (const f of ["run.sh", "script.sh"]) assert.doesNotMatch(readFileSync(join(dir, f), "utf8"), /canary-env-value/);
});

test("POSIX: cancel stops the recorded process tree on the connection, children included", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir } = await startPosix(t, `sleep 30 & echo "child=$!"; sleep 30; wait`);
  const s = await until(() => driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 100 }]), (v) => /child=\d+/.test(v.chunks[0]?.toString() ?? ""));
  const child = Number(/child=(\d+)/.exec(s.chunks[0]!.toString())![1]);
  const pid = s.observation.pid!;
  assert.ok(alive(pid) && alive(child));
  assert.equal(await driver.cancel(runner, dir, "cancel"), "terminated");
  await until(async () => alive(child), (a) => !a, 3000);
  assert.equal(alive(pid), false, "wrapper stopped");
  assert.equal(alive(child), false, "background child stopped too");
  const after = (await driver.snapshot(runner, dir)).observation;
  assert.deepEqual([after.alive, after.exitCode, after.cancel], [false, null, "cancel"], "no exit record: stopped, not finished");
  assert.equal(await driver.cancel(runner, dir, "again"), "gone", "a second cancel finds nothing to stop");
});

test("POSIX: a pid whose start identity changed is reported as reused and never signalled", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir } = await startPosix(t, "sleep 30");
  const s = await until(() => driver.snapshot(runner, dir), (v) => v.observation.alive);
  const real = readFileSync(join(dir, "ident"), "utf8");
  if (!real.trim()) return t.skip("ps gives no start identity here");
  writeFileSync(join(dir, "ident"), "Mon Jan  1 00:00:00 1990\n");
  const seen = (await driver.snapshot(runner, dir)).observation;
  assert.deepEqual([seen.alive, seen.pidReused], [false, true]);
  assert.equal(await driver.cancel(runner, dir, "cancel"), "gone");
  assert.equal(alive(s.observation.pid!), true, "the mismatched process was left alone");
  writeFileSync(join(dir, "ident"), real);
});

test("POSIX: with no recorded start identity a live pid is reported unverified and never signalled", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir } = await startPosix(t, "sleep 30");
  const s = await until(() => driver.snapshot(runner, dir), (v) => v.observation.alive);
  writeFileSync(join(dir, "ident"), ""); // as on a host whose ps has no lstart (busybox)
  const seen = (await driver.snapshot(runner, dir)).observation;
  assert.deepEqual([seen.alive, seen.identityChecked, seen.pidReused], [true, false, false]);
  assert.equal(await driver.cancel(runner, dir, "cancel"), "unverified");
  await sleep(500);
  assert.equal(alive(s.observation.pid!), true, "refused: the process was not signalled on its pid alone");
  assert.equal(existsSync(join(dir, "cancel")), true, "the marker is still written, so a wrapper that has not started never runs");
});

test("POSIX: a process killed outside Apollo leaves no exit record, so its outcome is not success", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir } = await startPosix(t, "sleep 30");
  const s = await until(() => driver.snapshot(runner, dir), (v) => v.observation.alive);
  const pgid = Number(readFileSync(join(dir, "pgid"), "utf8").trim() || 0);
  process.kill(pgid === s.observation.pid ? -pgid : s.observation.pid!, "SIGKILL");
  const gone = await until(() => driver.snapshot(runner, dir), (v) => !v.observation.alive);
  assert.deepEqual([gone.observation.alive, gone.observation.exitCode, gone.observation.cancel], [false, null, null]);
  assert.equal(existsSync(join(dir, "exit")), false);
});

test("POSIX: a cancel marker written before the wrapper starts keeps the payload from ever running", { skip: !POSIX }, async (t) => {
  const { runner, driver, dir } = await startPosix(t, `echo ran > "$APOLLO_ARTIFACT_DIR/ran"`, { before: (d) => writeFileSync(join(d, "cancel"), "stop\n") });
  const s = await until(() => driver.snapshot(runner, dir), (v) => v.observation.pid !== null && !v.observation.alive);
  assert.equal(s.observation.exitCode, null);
  assert.equal(existsSync(join(dir, "artifacts", "ran")), false, "payload never ran");
});

test("POSIX: the job directory is private to the user", { skip: !POSIX }, async (t) => {
  const { runner } = localRunner(t);
  const dir = await commandJobDriver("posix").prepare(runner, id());
  const mode = Number(execFileSync("stat", process.platform === "darwin" ? ["-f", "%Lp", dir] : ["-c", "%a", dir]).toString().trim());
  assert.equal(mode, 700);
  await assert.rejects(commandJobDriver("posix").prepare(runner, "../escape"), /job id must be/);
});

test("Windows: launch, read, identity-checked cancel on this machine", { skip: process.platform !== "win32" }, async (t) => {
  const { runner, state } = localRunner(t);
  const driver: CommandJobDriver = commandJobDriver("windows", { nativePowerShell: false });
  const dir = await driver.prepare(runner, id());
  await driver.launch(runner, dir, { command: "echo first & ping -n 30 127.0.0.1 > nul", cwd: state, shell: "cmd" });
  const s = await until(() => driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 100 }]), (v) => v.observation.alive && (v.chunks[0]?.length ?? 0) > 0, 20_000);
  assert.match(s.chunks[0]!.toString(), /first/);
  assert.equal(s.observation.identityChecked, true);
  assert.equal(await driver.cancel(runner, dir, "cancel"), "killed");
  const after = (await driver.snapshot(runner, dir)).observation;
  assert.deepEqual([after.alive, after.exitCode], [false, null]);
});

test("Windows wrappers Apollo writes turn progress off; a user's own PowerShell script is left as written", () => {
  const ps = windowsWrapper("C:\\s\\j1", { command: "npm test", cwd: "C:\\r", shell: "powershell" });
  assert.ok(ps.wrapper.startsWith("\ufeff$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n"));
  assert.ok(ps.payload.startsWith("\ufeff[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop';"));
  const own = windowsWrapper("C:\\s\\j1", { script: { interpreter: "powershell", source: "Write-Progress -Activity mine" }, cwd: "C:\\r", shell: "cmd" });
  assert.equal(own.payload, "\ufeffWrite-Progress -Activity mine");
  assert.match(own.wrapper, /-File "?C:\\s\\j1\\script\.ps1/, "run with -File, which never switches PowerShell to CLIXML");
});

test("Windows: protocol ops and a PowerShell job's logs carry plain text, never #< CLIXML", { skip: process.platform !== "win32" }, async (t) => {
  const { runner: inner, state } = localRunner(t);
  const results: ExecResult[] = [];
  const runner: Runner = { ...inner, exec: async (c, o) => { const r = await inner.exec(c, o); results.push(r); return r; } };
  const driver = commandJobDriver("windows", { nativePowerShell: false });
  const dir = await driver.prepare(runner, id());
  await driver.launch(runner, dir, { command: "Get-Date | Out-Null; Write-Progress -Activity a -Status s; Write-Warning w1; [Console]::Error.WriteLine('e1'); 'done'", cwd: state, shell: "powershell" });
  const s = await until(() => driver.snapshot(runner, dir, [{ stream: "stdout", offset: 0, length: 4096 }, { stream: "stderr", offset: 0, length: 4096 }]), (v) => v.observation.exitCode !== null, 30_000);
  assert.equal(s.observation.exitCode, 0);
  const [out, err] = s.chunks.map((c) => c.toString("utf8").replace(/\r\n/g, "\n"));
  assert.equal(out, "WARNING: w1\ndone\n");
  assert.equal(err, "e1\n");
  for (const r of results) assert.equal(r.stderr, "", "no progress or CLIXML from Apollo's own PowerShell");
});
