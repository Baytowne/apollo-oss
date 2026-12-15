import { ChildProcess, execFile, spawn, type ExecFileException } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Writable } from "node:stream";
import type { Connection, ConnectionKind, ConnectionTestResult } from "@apollo/protocol";
import { checkExpectation, staleWriteError, type DirEntry, type ExecOptions, type ExecResult, type Runner, type RunnerProvider, type WriteFileOptions } from "@apollo/plugin-sdk";

export interface SshExecOptions {
  timeout: number;
  maxBuffer: number;
  encoding: "buffer";
  windowsHide: boolean;
}
export type SshExecCallback = (error: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void;
/** The subset of `child_process.execFile` this module uses; injectable for tests. */
export type SshExec = (
  file: string,
  args: string[],
  options: SshExecOptions,
  callback: SshExecCallback,
) => { stdin: Writable | null };

export interface SshSettings {
  host: string;
  user: string;
  port?: number;
  identityFile?: string;
  /** POSIX is the default; select PowerShell for Windows OpenSSH with a cmd.exe login shell. */
  shell?: "sh" | "powershell";
}

const MiB = 1024 * 1024;
const OP_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 20_000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = MiB;
/**
 * How long a remote PowerShell waits for its stdin payload. A payload that arrives does so within a second or two;
 * Windows OpenSSH now and then never delivers one (about 1 in 6 over 1 MB, and some small ones, measured 2026-12-02),
 * and the call is then made again, so the wait is short. STDIN_ATTEMPTS waits stay under OP_TIMEOUT_MS.
 */
const PS_STDIN_WAIT_MS = 15_000;
/** The wait for a payload of `chars` characters: a second more per 256 KB, for slow links, capped under OP_TIMEOUT_MS. */
const stdinWaitMs = (chars: number) => Math.min(50_000, PS_STDIN_WAIT_MS + Math.floor(chars / (256 * 1024)) * 1000);
const base64Chars = (bytes: number) => Math.ceil(bytes / 3) * 4;
const STDIN_ATTEMPTS = 3;
const NO_PAYLOAD_MARK = "@@apollo-no-payload";
/** Exit code of a remote script whose stdin payload arrived incomplete (6) or not at all (7); nothing was written or run. */
const INCOMPLETE = 6;
const NO_PAYLOAD = 7;

/**
 * PowerShell: reads the one-line base64 payload from stdin into $s. Not `[Console]::In.ReadToEnd()`: Windows OpenSSH
 * does not reliably pass end-of-input to a command, and never does once its connection died, so a reader waiting for
 * it timed out now and then and stayed blocked for good (29 leftover shells holding 2 GB on one PC, 2026-12-02). The
 * payload ends with a newline instead, and the wait has a deadline (exit 7 with a marker on stderr, before anything
 * is written or run). A payload cut short is caught by the byte count.
 */
const psReadStdin = (payloadChars = 0) => `$in=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::ASCII,$false,65536);$t=$in.ReadLineAsync();if(-not $t.Wait(${stdinWaitMs(payloadChars)}) -or $null -eq $t.Result){[Console]::Error.Write('${NO_PAYLOAD_MARK}');[Environment]::Exit(${NO_PAYLOAD})};$s=$t.Result`;
/** The remote script gave up waiting for its stdin payload before doing anything, so the call can be made again. */
const noPayload = (r: RunResult) => r.code === NO_PAYLOAD && r.stderr.includes(NO_PAYLOAD_MARK);
/** PowerShell: decodes $s into $bytes, refusing a payload that is not exactly `n` bytes. */
const psDecode = (n: number) => `try{$bytes=[Convert]::FromBase64String($s)}catch{exit ${INCOMPLETE}};if($bytes.Length -ne ${n}){exit ${INCOMPLETE}}`;
/** sh: true when the file holds exactly `n` bytes, else exit status 6. A connection cut mid-transfer ends stdin early. */
const shWhole = (file: string, n: number) => `{ [ "$(wc -c < ${file} | tr -d ' ')" = ${n} ] || (exit ${INCOMPLETE}); }`;

function incomplete(what: string): Error {
  return new Error(`${what} failed: the connection dropped before everything arrived, so nothing was written or run`);
}

// No leading "-" so neither field can be parsed as an ssh option.
const HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const nodeExec: SshExec = (file, args, options, callback) => execFile(file, args, options, callback);

/** POSIX single-quote escaping: the result is one shell word with no expansion. */
export function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export function parseSettings(settings: Record<string, unknown>): SshSettings {
  const { host, user, port, identityFile, shell } = settings;
  if (typeof host !== "string" || host.length > 253 || !HOST_RE.test(host)) {
    throw new Error("host must be a hostname, IP address, or ssh config alias (letters, digits, . _ : % -), not starting with -");
  }
  if (typeof user !== "string" || user.length > 64 || !USER_RE.test(user)) {
    throw new Error("user must start with a letter or _ and contain only letters, digits, . _ -");
  }
  const out: SshSettings = { host, user };
  if (port !== undefined && port !== null && port !== "") {
    const n = typeof port === "string" && /^\d+$/.test(port) ? Number(port) : port;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error("port must be an integer between 1 and 65535");
    }
    out.port = n;
  }
  if (identityFile !== undefined && identityFile !== null && identityFile !== "") {
    if (typeof identityFile !== "string" || !isAbsolute(identityFile)) {
      throw new Error("identityFile must be an absolute path");
    }
    out.identityFile = identityFile;
  }
  if (shell !== undefined && shell !== "sh" && shell !== "powershell") throw new Error("shell must be sh or powershell");
  if (shell === "powershell") out.shell = shell;
  return out;
}

function connectArgs(s: SshSettings): string[] {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  if (s.port !== undefined) args.push("-p", String(s.port));
  if (s.identityFile !== undefined) args.push("-i", s.identityFile);
  return args;
}

/** `shared`: options that reach the computer's shared connection (see Mux), or none for a connection of its own. */
export function sshArgs(s: SshSettings, remoteCommand: string, shared: string[] = []): string[] {
  return [...connectArgs(s), ...shared, `${s.user}@${s.host}`, remoteCommand];
}

// ---------- One connection per computer, at most SESSION_SLOTS commands at a time ----------
// Windows OpenSSH turns a new connection away while 10 others are still in their handshake (MaxStartups 10:30:100)
// and refuses an 11th session on one connection (MaxSessions 10). A source overview's ~20 parallel git calls, or a few
// agents at once, got "kex_exchange_identification: read: Connection reset by peer" (3 of 14 parallel calls to the
// PC, 2026-12-08). So each computer has one queue of SESSION_SLOTS commands, and on a POSIX core one OpenSSH
// ControlMaster connection they all share (Ansible's default for the same reason): no handshake per command to refuse,
// and 0.27 s -> 0.06 s a command to the PC. A command makes its own connection while the shared one is not up.
const SESSION_SLOTS = 8;
const MUX_IDLE_MS = 5 * 60_000;
const MUX_START_MS = 12_000;
const MUX_RETRY_MS = 30_000;

/**
 * The computer's shared connection: an `ssh -N` this process owns, reached through its control socket. `open` is
 * injectable so a test can stand in an already-up connection without a real ssh (`testHost`).
 */
// eslint-disable-next-line complexity
class Mux {
  private up: Promise<boolean> | null = null;
  private child: ChildProcess | null = null;
  private idle: NodeJS.Timeout | undefined;
  private retryAt = 0;
  constructor(
    private readonly s: SshSettings,
    private readonly path: string,
    private readonly open: (args: string[]) => ChildProcess | null = (args) => spawn("ssh", args, { stdio: "ignore", windowsHide: true }),
    /** Already up (a test): the connection is there without an `ssh -N` to open. */
    private readonly ready = false,
  ) {}

  /** ssh options that use the shared connection once it is up; none while it cannot start. */
  async options(): Promise<string[]> {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), MUX_IDLE_MS);
    this.idle.unref();
    if (!this.up && Date.now() >= this.retryAt) this.up = this.start();
    return (await this.up) ? ["-o", "ControlMaster=no", "-o", `ControlPath=${this.path}`] : [];
  }

  private async start(): Promise<boolean> {
    const ok = await this.connect().catch(() => false);
    if (!ok) {
      this.up = null;
      this.retryAt = Date.now() + MUX_RETRY_MS;
    }
    return ok;
  }

  private async connect(): Promise<boolean> {
    if (this.ready) return true;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // One left by an earlier plugin process is shared as it is; a dead one's socket is cleared.
    if (existsSync(this.path)) {
      if (await this.control("check")) return true;
      rmSync(this.path, { force: true });
    }
    const child = this.open([...connectArgs(this.s), "-N", "-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-o", `ControlPath=${this.path}`,
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", `${this.s.user}@${this.s.host}`]);
    if (!child) return false;
    this.child = child;
    let gone = false;
    const kill = () => child.kill();
    process.once("exit", kill);
    child.once("error", () => { gone = true; });
    child.once("exit", () => {
      gone = true;
      process.removeListener("exit", kill);
      if (this.child === child) { this.child = null; this.up = null; }
    });
    // OpenSSH opens the control socket once the connection is authenticated.
    const deadline = Date.now() + MUX_START_MS;
    while (!gone && Date.now() < deadline) {
      if (existsSync(this.path)) return true;
      await sleep(25);
    }
    child.kill();
    return false;
  }

  private control(op: "check" | "exit"): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    execFile("ssh", ["-o", `ControlPath=${this.path}`, "-O", op, `${this.s.user}@${this.s.host}`], { timeout: 5_000, windowsHide: true }, (err) => resolve(!err));
    return promise;
  }

  /** Idle: the connection closes, and the next command opens it again. */
  close(): void {
    clearTimeout(this.idle);
    this.up = null;
    void this.control("exit");
  }
}

/** A computer's command queue: at most SESSION_SLOTS commands at a time, the rest waiting their turn. */
class Host {
  private busy = 0;
  private readonly queue: (() => void)[] = [];
  private readonly release: () => void;

  constructor(readonly mux: Mux | null) {
    // One place ends a command and starts the next waiting one.
    this.release = () => {
      this.busy--;
      this.queue.shift()?.();
    };
  }

  /** A slot, or null when `signal` stopped the call while it waited for one. */
  acquire(signal?: AbortSignal): Promise<(() => void) | null> {
    if (this.busy < SESSION_SLOTS) {
      this.busy++;
      return Promise.resolve(this.release);
    }
    const { promise, resolve } = Promise.withResolvers<(() => void) | null>();
    const drop = () => {
      const i = this.queue.indexOf(grant);
      if (i >= 0) this.queue.splice(i, 1);
      resolve(null);
    };
    const grant = () => {
      signal?.removeEventListener("abort", drop);
      this.busy++;
      resolve(this.release);
    };
    signal?.addEventListener("abort", drop, { once: true });
    this.queue.push(grant);
    return promise;
  }
}

const hosts = new Map<string, Host>();

export function hostOf(exec: SshExec, s: SshSettings): Host {
  const key = `${s.user}@${s.host}:${s.port ?? 22}:${s.identityFile ?? ""}`;
  let h = hosts.get(key);
  if (!h) {
    // Windows' OpenSSH client has no ControlMaster; a socket path past ~104 bytes cannot be bound.
    const path = join(process.env.APOLLO_HOME || join(homedir(), ".apollo"), "ssh", createHash("sha256").update(key).digest("hex").slice(0, 16));
    const mux = exec === nodeExec && process.platform !== "win32" && path.length <= 100
      ? new Mux(s, path, (args) => spawn("ssh", args, { stdio: "ignore", windowsHide: true }))
      : null;
    hosts.set(key, (h = new Host(mux)));
  }
  return h;
}

/**
 * Tests: this computer's slots and a shared connection that is already up, so no real ssh runs and no command waits on
 * a connection that cannot open. The connection closes when the test's `resetHosts` runs.
 */
export function testHost(s: SshSettings): Host {
  const path = join(tmpdir(), `apollo-test-${createHash("sha256").update(`${s.user}@${s.host}`).digest("hex").slice(0, 16)}.sock`);
  const h = new Host(new Mux(s, path, () => null, true));
  hosts.set(`${s.user}@${s.host}:${s.port ?? 22}:${s.identityFile ?? ""}`, h);
  return h;
}

/** For tests: forget a computer's connection and slots, so each starts with its own. */
export function resetHosts(): void {
  for (const h of hosts.values()) h.mux?.close();
  hosts.clear();
}

interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  overflow: boolean;
  /** Set when the caller's signal stopped ssh. */
  interrupted?: boolean;
  /** Set when ssh itself could not be started (e.g. not installed). */
  spawnError?: string;
}

function start(s: SshSettings, remoteCommand: string, shared: string[]): ChildProcess {
  return spawn("ssh", sshArgs(s, remoteCommand, shared), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

async function run(
  exec: SshExec,
  s: SshSettings,
  remoteCommand: string,
  opts: { timeoutMs: number; maxBuffer: number; stdin?: string; signal?: AbortSignal },
): Promise<RunResult> {
  // Wait for one of the computer's slots; a signal that stops ssh while waiting never starts it.
  const host = hostOf(exec, s);
  const release = await host.acquire(opts.signal);
  if (!release) return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false, interrupted: true };
  try {
    const shared = host.mux ? await host.mux.options() : [];
    // Stopped before its turn: nothing was sent, and the runner reports the stop instead of a success.
    if (opts.signal?.aborted) return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false, interrupted: true };
    // A shared connection this process owns, started here so tests' exec is never bypassed.
    const { promise, resolve } = Promise.withResolvers<RunResult>();
    const result = (err: ExecFileException | null, stdout: Buffer, stderr: Buffer): RunResult => {
      const overflow = err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      if (opts.signal?.aborted) return { code: null, stdout, stderr, timedOut: false, overflow: false, interrupted: true };
      return {
        code: err == null ? 0 : typeof err.code === "number" ? err.code : null,
        stdout,
        stderr,
        timedOut: !overflow && err?.killed === true,
        overflow,
        spawnError: err && typeof err.code === "string" && !overflow ? err.message : undefined,
      };
    };
    let child: ChildProcess | { stdin: Writable | null };
    if (host.mux) {
      // The connection this core owns; the child's own pipes are read here, since execFile's options do not apply.
      const proc = start(s, remoteCommand, shared);
      child = proc;
      let failed: ExecFileException | null = null, killed = false, truncated = false;
      const out: Buffer[] = [], errOut: Buffer[] = [];
      const kill = () => { killed = true; proc.kill(); };
      opts.signal?.addEventListener("abort", kill, { once: true });
      const timer = setTimeout(() => { killed = true; proc.kill(); }, opts.timeoutMs);
      timer.unref();
      // Past the limit the streams stay unread: ssh keeps writing to its own buffer and exits, and the caller sees overflow.
      const collect = (stream: NodeJS.ReadableStream | null, into: Buffer[], limit: number) => stream?.on("data", (chunk: Buffer) => {
        into.push(chunk);
        if (Buffer.concat(into).length > limit) { truncated = true; kill(); }
      });
      collect(proc.stdout, out, opts.maxBuffer);
      collect(proc.stderr, errOut, opts.maxBuffer);
      proc.once("error", (e) => { failed = e as ExecFileException; });
      proc.once("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", kill);
        resolve(truncated ? result(Object.assign(new Error("max buffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), Buffer.concat(out), Buffer.concat(errOut))
          : failed ? result(failed, Buffer.concat(out), Buffer.concat(errOut))
            : killed ? result(Object.assign(new Error("killed"), { code, killed }), Buffer.concat(out), Buffer.concat(errOut))
              : code === null ? result(null, Buffer.concat(out), Buffer.concat(errOut))
                : result(Object.assign(new Error(`code ${code}`), { code }), Buffer.concat(out), Buffer.concat(errOut)));
      });
    } else {
      // execFile itself: timeout, buffer limit and signal as before.
      child = exec("ssh", sshArgs(s, remoteCommand), {
        timeout: opts.timeoutMs, maxBuffer: opts.maxBuffer, encoding: "buffer", windowsHide: true, ...(opts.signal ? { signal: opts.signal } : {}),
      }, (err, stdout, stderr) => resolve(result(err, stdout ?? Buffer.alloc(0), stderr ?? Buffer.alloc(0))));
    }
    // ssh may exit before reading stdin; the exit status reports the failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdin);
    return await promise;
  } finally {
    release();
  }
}

/** Last few meaningful stderr lines as one bounded line, else why ssh failed. */
function failure(r: RunResult): string {
  const lines = r.stderr
    .toString()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("Warning: Permanently added"));
  const text = lines.slice(-3).join(" | ");
  if (text) return text.length > 300 ? `${text.slice(0, 297)}...` : text;
  return r.spawnError ?? (r.timedOut ? "timed out" : `ssh exited with code ${r.code}`);
}

function check(r: RunResult, what: string): void {
  if (r.code !== 0) throw new Error(`${what} failed: ${failure(r)}`);
}

// ---------- Captured exec (keep: "head_tail" or fullLog) on POSIX hosts ----------
// The command's complete output goes to files on the remote host; only a bounded head+tail excerpt crosses ssh, so a
// long log never overflows ssh's buffer. The remote shell records its own pid and start identity, so a timeout or Stop
// stops the remote process tree by that identity in a second ssh call instead of only killing the local ssh client.
const LOG_BASE = `b="\${XDG_STATE_HOME:-$HOME/.local/state}/apollo/command-logs"`;
const NORM = `tr -s ' ' | sed 's/^ //;s/ $//'`;
/**
 * Prints the bounded excerpt of "$d/stdout" to stdout and of "$d/stderr" to stderr, then the `@@apollo-out` trailer.
 * The directory survives only for a truncated run that asked for its full log.
 */
function emitScript(max: number, keepLog: boolean): string {
  return `on=$(wc -c < "$d/stdout" 2>/dev/null | tr -d ' '); on=\${on:-0}
en=$(wc -c < "$d/stderr" 2>/dev/null | tr -d ' '); en=\${en:-0}
M=${max}
if [ $((on + en)) -le $M ]; then ob=$on; eb=$en; else q=$((M / 4)); [ $((M - on)) -gt $q ] && q=$((M - on)); eb=$en; [ $eb -gt $q ] && eb=$q; ob=$((M - eb)); [ $ob -gt $on ] && ob=$on; fi
emit() { [ -f "$1" ] || return 0; if [ "$2" -ge "$3" ]; then cat "$1"; else h=$(($2 / 4)); head -c $h "$1"; printf '\n…[%s bytes of %s omitted]…\n' $(($3 - $2)) "$4"; tail -c $(($2 - h)) "$1"; fi; }
emit "$d/stdout" $ob $on stdout
emit "$d/stderr" $eb $en stderr >&2
if [ ${keepLog ? 1 : 0} = 1 ] && [ $((on + en)) -gt $M ]; then keep="$d"; else rm -rf "$d"; keep=-; fi
printf '\n@@apollo-out %s %s %s\n' "$on" "$en" "$keep" >&2`;
}

/**
 * Runs the script read from stdin with output captured under the log directory `stamp`. With `scriptBytes`, a script
 * that arrived cut short is not run (exit 6).
 */
export function captureScript(stamp: string, max: number, keepLog: boolean, scriptBytes?: number): string {
  return `${LOG_BASE}; d="$b/${stamp}"
(umask 077; mkdir -p "$d") || { echo "apollo: cannot create $d" >&2; exit 125; }
find "$b" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null
cat > "$d/cmd.sh"${scriptBytes === undefined ? "" : `\n${shWhole('"$d/cmd.sh"', scriptBytes)} || { rm -rf "$d"; echo "apollo: the command did not arrive whole; nothing was run" >&2; exit ${INCOMPLETE}; }`}
ps -o lstart= -p $$ 2>/dev/null | ${NORM} > "$d/ident"
echo $$ > "$d/pid"
/bin/sh "$d/cmd.sh" </dev/null >"$d/stdout" 2>"$d/stderr" &
wait $!
rc=$?
# A stop in progress owns the directory: it reads what was written, then removes it.
[ -f "$d/stopping" ] && exit $rc
rm -f "$d/cmd.sh"
${emitScript(max, keepLog)}
exit $rc`;
}

/** Stops the process tree recorded under `stamp` (checking its start identity), then prints what it had written. */
export function stopScript(stamp: string, max: number, keepLog: boolean): string {
  return `${LOG_BASE}; d="$b/${stamp}"
[ -d "$d" ] || { echo "@@apollo-stop missing" >&2; exit 0; }
: > "$d/stopping"
pid=$(tr -cd '0-9' < "$d/pid" 2>/dev/null); want=$(cat "$d/ident" 2>/dev/null)
same() { kill -0 "$pid" 2>/dev/null || return 1; case "$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')" in Z*) return 1;; esac; [ -n "$want" ] || return 3; [ "$(ps -o lstart= -p "$pid" 2>/dev/null | ${NORM})" = "$want" ] && return 0; return 2; }
tree() { { ps -A -o pid= -o ppid= 2>/dev/null || ps -o pid= -o ppid=; } | awk -v root="$1" '{ kids[$2] = kids[$2] " " $1 } END { n = 1; q[1] = root; for (i = 1; i <= n; i++) { m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] } for (i = 1; i <= n; i++) printf "%s ", q[i] }'; }
rm -f "$d/cmd.sh"
r=gone
v=1; [ -n "$pid" ] && { same; v=$?; }
# No recorded start identity: never signal a pid on its own.
[ $v -eq 3 ] && r=unverified
if [ $v -eq 0 ]; then
  procs=$(tree "$pid")
  for p in $procs; do kill -s TERM "$p" 2>/dev/null; done
  i=0; live=1
  while [ $i -lt 15 ] && [ $live = 1 ]; do live=0; for p in $procs; do kill -0 "$p" 2>/dev/null && live=1; done; [ $live = 1 ] && { sleep 0.2 2>/dev/null || sleep 1; }; i=$((i + 1)); done
  if [ $live = 1 ]; then for p in $procs; do kill -s KILL "$p" 2>/dev/null; done; sleep 0.3 2>/dev/null || sleep 1; if same; then r=survived; else r=killed; fi; else r=terminated; fi
fi
${emitScript(max, keepLog)}
echo "@@apollo-stop $r" >&2`;
}

const TRAILER = /\n?@@apollo-out (\d+) (\d+) (.+)\n?(?:@@apollo-stop ([a-z]+)\n?)?$/;
const STOP_ONLY = /\n?@@apollo-stop ([a-z]+)\n?$/;

/** Splits a captured run's stderr into the command's own text, totals, the kept log directory and any stop result. */
export function parseCapture(stderr: string): { stderr: string; totals: { stdout: number; stderr: number } | null; logDir: string | null; stop: string | null } {
  const m = TRAILER.exec(stderr);
  if (m) {
    const logDir = m[3]!.trim();
    return { stderr: stderr.slice(0, m.index), totals: { stdout: Number(m[1]), stderr: Number(m[2]) }, logDir: logDir === "-" ? null : logDir, stop: m[4] ?? null };
  }
  const s = STOP_ONLY.exec(stderr);
  return { stderr: s ? stderr.slice(0, s.index) : stderr, totals: null, logDir: null, stop: s ? s[1]! : null };
}

const STOP_NOTE: Record<string, string> = {
  terminated: "apollo: stopped the remote process tree (SIGTERM)",
  killed: "apollo: force-stopped the remote process tree (SIGKILL or taskkill /F)",
  survived: "apollo: the remote process is still running after SIGKILL or taskkill /F",
  unverified: "apollo: the remote process has no recorded start identity, so Apollo did not signal it; it may still be running",
  gone: "apollo: the remote process had already ended",
  missing: "apollo: no remote record of this command; it may never have started",
};

// ---------- Captured exec on Windows (PowerShell) hosts ----------
// Same contract as the POSIX capture: the command script arrives base64 on stdin and runs as its own powershell.exe
// child with output redirected to files under %LOCALAPPDATA%\Apollo\command-logs\<stamp>; only the head+tail excerpt
// crosses ssh. The session's and the child's pid + start ticks are recorded, and a timeout or Stop runs a second ssh call
// that taskkills only an identity-verified tree. Source-only until run against a Windows OpenSSH host.
// The scripts must stay under cmd.exe's 8191-character command line for Windows OpenSSH once `psCommand` wraps them.
const PS_LOG_BASE = `$b=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Apollo\\command-logs'`;

function psEmitScript(max: number, keepLog: boolean): string {
  return `$fo=Join-Path $d 'stdout';$fe=Join-Path $d 'stderr'
$len={param($f)if(Test-Path -LiteralPath $f){(Get-Item -LiteralPath $f).Length}else{0}}
$on=[long](& $len $fo);$en=[long](& $len $fe);$M=[long]${max}
if($on+$en -le $M){$ob=$on;$eb=$en}else{$q=[long][math]::Floor($M/4);if($M-$on -gt $q){$q=$M-$on};$eb=[math]::Min($en,$q);$ob=[math]::Min($on,$M-$eb)}
$emit={param($f,$k,$n,$name,$out)
if($n -le 0){return}
$fs=[IO.File]::Open($f,'Open','Read','ReadWrite,Delete')
try{
$cp={param($o,$l)if($l -le 0){return};$null=$fs.Seek($o,'Begin');$u=[byte[]]::new(65536);while($l -gt 0){$r=$fs.Read($u,0,[int][math]::Min($l,65536));if($r -le 0){break};$out.Write($u,0,$r);$l-=$r}}
if($n -le $k){& $cp 0 $n}else{$h=[long][math]::Floor($k/4);& $cp 0 $h;$m=[Text.Encoding]::UTF8.GetBytes("\`n…[$($n-$k) bytes of $name omitted]…\`n");$out.Write($m,0,$m.Length);& $cp ($n-($k-$h)) ($k-$h)}
}finally{$fs.Dispose()}}
[Console]::Out.Flush();$so=[Console]::OpenStandardOutput();$se=[Console]::OpenStandardError()
& $emit $fo $ob $on 'stdout' $so;$so.Flush()
& $emit $fe $eb $en 'stderr' $se
if(${keepLog ? "$true" : "$false"} -and $on+$en -gt $M){$keep=$d}else{Remove-Item -LiteralPath $d -Recurse -Force -EA SilentlyContinue;$keep='-'}
$t=[Text.Encoding]::UTF8.GetBytes("\`n@@apollo-out $on $en $keep\`n");$se.Write($t,0,$t.Length);$se.Flush()`;
}

/** PowerShell counterpart of `captureScript`: stdin is the base64 UTF-8 command script on one line. */
export function psCaptureScript(stamp: string, max: number, keepLog: boolean, scriptBytes?: number): string {
  return `${psReadStdin(base64Chars(scriptBytes ?? 0))}
${scriptBytes === undefined ? "$bytes=[Convert]::FromBase64String($s)" : psDecode(scriptBytes)}
${PS_LOG_BASE};$d=Join-Path $b '${stamp}'
$null=New-Item -ItemType Directory -Force -Path $d
Get-ChildItem -LiteralPath $b -Directory -EA SilentlyContinue|?{$_.LastWriteTime -lt (Get-Date).AddDays(-7)}|Remove-Item -Recurse -Force -EA SilentlyContinue
$c=Join-Path $d 'cmd.ps1'
[IO.File]::WriteAllText($c,[Text.Encoding]::UTF8.GetString($bytes),[Text.UTF8Encoding]::new($true))
$me=Get-Process -Id $PID
[IO.File]::WriteAllText((Join-Path $d 'ident'),[string]$me.StartTime.ToUniversalTime().Ticks);[IO.File]::WriteAllText((Join-Path $d 'pid'),[string]$PID)
$p=Start-Process -FilePath powershell.exe -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$c+'"') -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $d 'stdout') -RedirectStandardError (Join-Path $d 'stderr')
$null=$p.Handle;[IO.File]::WriteAllText((Join-Path $d 'cpid'),[string]$p.Id);try{[IO.File]::WriteAllText((Join-Path $d 'cident'),[string]$p.StartTime.ToUniversalTime().Ticks)}catch{}
$p.WaitForExit();$rc=$p.ExitCode
if(Test-Path -LiteralPath (Join-Path $d 'stopping')){exit $rc}
Remove-Item -LiteralPath $c -Force -EA SilentlyContinue
${psEmitScript(max, keepLog)}
exit $rc`;
}

/** PowerShell counterpart of `stopScript`: taskkill /T /F only for a recorded pid whose start ticks still match. */
export function psStopScript(stamp: string, max: number, keepLog: boolean): string {
  return `${PS_LOG_BASE};$d=Join-Path $b '${stamp}'
if(-not(Test-Path -LiteralPath $d)){[Console]::Error.Write("@@apollo-stop missing\`n");exit 0}
[IO.File]::WriteAllText((Join-Path $d 'stopping'),'')
$rd={param($n)$x=Join-Path $d $n;if(Test-Path -LiteralPath $x){[IO.File]::ReadAllText($x).Trim()}else{''}}
$same={param($pt,$w)if($pt -notmatch '^\\d+$'){return 0};$g=Get-Process -Id ([int]$pt) -EA SilentlyContinue;if(-not $g){0}elseif($w -eq ''){3}elseif([string]$g.StartTime.ToUniversalTime().Ticks -eq $w){1}else{2}}
$ErrorActionPreference='Continue';$hit=$false;$unv=$false
foreach($k in @('','c')){$pt=& $rd "$($k)pid";$v=& $same $pt (& $rd "$($k)ident");if($v -eq 3){$unv=$true};if($v -eq 1){$hit=$true;$null=& taskkill.exe /PID ([int]$pt) /T /F 2>&1}}
$r='gone'
if($hit){Start-Sleep -Milliseconds 500;$r='killed';foreach($k in @('','c')){if((& $same (& $rd "$($k)pid") (& $rd "$($k)ident")) -eq 1){$r='survived'}}}
if($unv){$r='unverified'}
Remove-Item -LiteralPath (Join-Path $d 'cmd.ps1') -Force -EA SilentlyContinue
${psEmitScript(max, keepLog)}
[Console]::Error.Write("@@apollo-stop $r\`n")`;
}

// ---------- Live output of a captured exec (ExecOptions.onOutput) ----------
// The captured command writes only to files on the remote host, so its ssh stream carries nothing until the end. With
// `onOutput`, Apollo reads the new bytes of those files in a separate short ssh call every `outputPollMs` (default
// 2.5 s, first after one interval, so short commands cost nothing). Each poll reads at most SSH_OUTPUT_POLL_BYTES per
// stream; a larger backlog is skipped to its latest bytes with a marker. Polls never overlap, back off after failures,
// and stop when the command ends. Each poll is a new ssh connection: no ControlMaster or other ssh config change.
// Best effort: the final result's head+tail excerpt is authoritative; the last poll may miss the final bytes.
export const SSH_OUTPUT_POLL_MS = 2500;
export const SSH_OUTPUT_POLL_BYTES = 16 * 1024;
const SSH_OUTPUT_POLL_MAX_DELAY_MS = 30_000;

/** POSIX poll: for each stream its size, the offset the chunk starts at, then the chunk (base64, at most `n` bytes). */
export function pollScript(stamp: string, from: { stdout: number; stderr: number }, n: number): string {
  return `${LOG_BASE}; d="$b/${stamp}"
[ -d "$d" ] || { echo missing=1; exit 0; }
N=${n}
part() { f="$d/$1"; s=0; [ -f "$f" ] && s=$(wc -c < "$f" | tr -d ' '); st=$2; [ $((s - st)) -gt $N ] && st=$((s - N)); [ $st -gt $s ] && st=$s; echo "$1=$s $st"; echo @@chunk; [ $s -gt $st ] && tail -c +$((st + 1)) "$f" | head -c $N | base64 | tr -d '\\n'; echo; }
part stdout ${Math.max(0, Math.floor(from.stdout))}
part stderr ${Math.max(0, Math.floor(from.stderr))}`;
}

/** PowerShell counterpart of `pollScript`. */
export function psPollScript(stamp: string, from: { stdout: number; stderr: number }, n: number): string {
  return `${PS_LOG_BASE};$d=Join-Path $b '${stamp}'
if(-not(Test-Path -LiteralPath $d)){[Console]::Out.Write('missing=1');exit 0}
$N=[long]${n};$o=[Collections.Generic.List[string]]::new()
foreach($q in @(@('stdout',[long]${Math.max(0, Math.floor(from.stdout))}),@('stderr',[long]${Math.max(0, Math.floor(from.stderr))}))){$f=Join-Path $d $q[0];$s=[long]0;if(Test-Path -LiteralPath $f){$s=(Get-Item -LiteralPath $f).Length};$st=[long]$q[1];if($s-$st -gt $N){$st=$s-$N};if($st -gt $s){$st=$s};$o.Add("$($q[0])=$s $st");$o.Add('@@chunk');$t='';if($s -gt $st){$fs=[IO.File]::Open($f,'Open','Read','ReadWrite,Delete');try{$null=$fs.Seek($st,'Begin');$u=[byte[]]::new([int][math]::Min($N,$s-$st));$k=0;while($k -lt $u.Length){$r=$fs.Read($u,$k,$u.Length-$k);if($r -le 0){break};$k+=$r};$t=[Convert]::ToBase64String($u,0,$k)}finally{$fs.Dispose()}};$o.Add($t)}
[Console]::Out.Write(($o -join "\`n"))`;
}

export interface PollPart { size: number; start: number; chunk: Buffer }
/** Parses a poll answer; null when the log directory is gone. */
export function parsePoll(text: string): { stdout: PollPart; stderr: PollPart } | null {
  const lines = text.replace(/\r/g, "").split("\n");
  if (lines.includes("missing=1")) return null;
  const out: Partial<Record<"stdout" | "stderr", PollPart>> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^(stdout|stderr)=(\d+) (\d+)$/.exec(lines[i]!);
    if (!m || lines[i + 1] !== "@@chunk") continue;
    out[m[1] as "stdout" | "stderr"] = { size: Number(m[2]), start: Number(m[3]), chunk: Buffer.from((lines[i + 2] ?? "").trim(), "base64") };
    i += 2;
  }
  return out.stdout && out.stderr ? { stdout: out.stdout, stderr: out.stderr } : null;
}

/** Turns successive poll answers into whole-character text for `onOutput`, marking skipped backlog. */
export class PollFeed {
  readonly offset = { stdout: 0, stderr: 0 };
  private dec = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  constructor(private emit: (stream: "stdout" | "stderr", text: string) => void) {}

  apply(parts: { stdout: PollPart; stderr: PollPart }): void {
    for (const stream of ["stdout", "stderr"] as const) {
      const p = parts[stream];
      let chunk = p.chunk;
      let text = "";
      if (p.start > this.offset[stream]) {
        // Backlog beyond one poll: restart decoding at the latest bytes, never mid-character.
        this.dec[stream] = new StringDecoder("utf8");
        let skip = 0;
        while (skip < chunk.length && skip < 3 && (chunk[skip]! & 0xc0) === 0x80) skip++;
        text = `\n…[${p.start + skip - this.offset[stream]} bytes of ${stream} skipped]…\n`;
        chunk = chunk.subarray(skip);
        this.offset[stream] = p.start + skip;
      } else if (p.start < this.offset[stream]) {
        // The file shrank (it never should): continue from where the remote host says.
        this.dec[stream] = new StringDecoder("utf8");
        this.offset[stream] = p.start;
      }
      text += this.dec[stream].write(chunk);
      this.offset[stream] += chunk.length;
      if (!text) continue;
      try {
        this.emit(stream, text);
      } catch {
        // A failing observer never affects the command.
      }
    }
  }
}

/** Polls a captured run's remote logs until `stop()`. */
function livePoller(exec: SshExec, s: SshSettings, build: (from: { stdout: number; stderr: number }) => string, onOutput: NonNullable<ExecOptions["onOutput"]>, pollMs: number): { stop(): void } {
  const feed = new PollFeed(onOutput);
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = pollMs;
  const schedule = () => {
    if (ctrl.signal.aborted) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  };
  const tick = async () => {
    timer = null;
    let ok = false;
    try {
      const r = await run(exec, s, build(feed.offset), { timeoutMs: OP_TIMEOUT_MS, maxBuffer: Math.ceil((2 * SSH_OUTPUT_POLL_BYTES * 4) / 3) + 4096, signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      const parts = r.code === 0 ? parsePoll(r.stdout.toString("utf8")) : null;
      if (parts) {
        feed.apply(parts);
        ok = true;
      }
    } catch {
      // Treated as a failed poll.
    }
    delay = ok ? pollMs : Math.min(delay * 2, SSH_OUTPUT_POLL_MAX_DELAY_MS);
    schedule();
  };
  schedule();
  return {
    stop() {
      ctrl.abort();
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

export interface SshRunnerOptions {
  /** Live output poll interval for captured execs with `onOutput`. Default SSH_OUTPUT_POLL_MS. */
  outputPollMs?: number;
}

const newStamp = () => `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;

/** Runs a captured exec (`start`), and on a timeout or Stop the identity-checked `stop`; parses the bounded result. */
async function capturedRun(
  exec: SshExec,
  s: SshSettings,
  c: { start: string; stop: string; stdin: string; sep: "/" | "\\"; poll: (from: { stdout: number; stderr: number }) => string; pollMs: number },
  max: number,
  opts: ExecOptions,
): Promise<ExecResult> {
  // The excerpt is bounded remotely; the slack covers the omission markers and the trailer.
  const maxBuffer = max + 64 * 1024;
  const live = opts.onOutput ? livePoller(exec, s, c.poll, opts.onOutput, c.pollMs) : null;
  let r: RunResult;
  try {
    // A remote that never received the script ran nothing: ask again.
    for (let attempt = 1; ; attempt++) {
      r = await run(exec, s, c.start, { timeoutMs: opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, maxBuffer, stdin: c.stdin, signal: opts.signal });
      if (!noPayload(r) || attempt >= STDIN_ATTEMPTS || opts.signal?.aborted) break;
    }
  } finally {
    live?.stop();
  }
  if (r.spawnError) throw new Error(`ssh failed: ${r.spawnError}`);
  const stopped = r.timedOut || r.interrupted === true;
  let stopNote = "";
  if (stopped) {
    // Killing ssh does not reliably stop the remote command: stop its recorded tree, and collect what it wrote.
    const st = await run(exec, s, c.stop, { timeoutMs: OP_TIMEOUT_MS, maxBuffer });
    if (st.code === 0) r = { ...r, stdout: st.stdout, stderr: st.stderr };
    else stopNote = `apollo: could not confirm the remote command stopped: ${failure(st)}`;
  }
  const cap = parseCapture(r.stderr.toString("utf8").replace(/\r\n/g, "\n"));
  if (cap.stop) stopNote = STOP_NOTE[cap.stop] ?? `apollo: remote stop result ${cap.stop}`;
  const stderr = cap.stderr + (stopNote ? `${cap.stderr && !cap.stderr.endsWith("\n") ? "\n" : ""}${stopNote}\n` : "");
  const truncated = r.overflow || (cap.totals !== null && cap.totals.stdout + cap.totals.stderr > max);
  return {
    exitCode: stopped ? null : r.code,
    stdout: r.stdout.toString("utf8"),
    stderr,
    truncated,
    timedOut: r.timedOut,
    ...(r.interrupted ? { interrupted: true } : {}),
    ...(cap.totals && { totalBytes: cap.totals }),
    ...(opts.fullLog && cap.logDir && { logFiles: { stdout: `${cap.logDir}${c.sep}stdout`, stderr: `${cap.logDir}${c.sep}stderr` } }),
  };
}

/** sh test: the file at `q` (shq-quoted) has SHA-256 `expect`, or is absent for null. Exits 4 when not, 5 without a hash tool. */
export function posixExpect(q: string, expect: string | null): string {
  if (expect === null) return `{ [ ! -e ${q} ] || exit 4; }`;
  return `{ [ -f ${q} ] || exit 4; h=$( (sha256sum ${q} 2>/dev/null || shasum -a 256 ${q} 2>/dev/null || openssl dgst -sha256 -r ${q} 2>/dev/null) | cut -c1-64); [ -n "$h" ] || exit 5; [ "$h" = ${expect} ] || exit 4; }`;
}

function kindOf(type: string): "dir" | "file" | "other" {
  const t = type.trim().toLowerCase();
  if (t === "d" || t.includes("directory")) return "dir";
  if (t === "f" || t.includes("regular")) return "file";
  return "other";
}

function createRunner(exec: SshExec, s: SshSettings, o: SshRunnerOptions = {}): Runner {
  const pollMs = o.outputPollMs ?? SSH_OUTPUT_POLL_MS;
  if (s.shell === "powershell") return createPowerShellRunner(exec, s, pollMs);
  // Every op runs under `sh` whatever the remote login shell is.
  const op = (script: string, maxBuffer: number, stdin?: string) =>
    run(exec, s, `sh -c ${shq(script)}`, { timeoutMs: OP_TIMEOUT_MS, maxBuffer, stdin });

  /** The command script goes over stdin, so it is never quoted into the ssh command line a second time. */
  function captured(script: string, max: number, opts: ExecOptions): Promise<ExecResult> {
    const stamp = newStamp();
    const keep = opts.fullLog === true;
    const poll = (from: { stdout: number; stderr: number }) => `sh -c ${shq(pollScript(stamp, from, SSH_OUTPUT_POLL_BYTES))}`;
    return capturedRun(exec, s, { start: `sh -c ${shq(captureScript(stamp, max, keep, Buffer.byteLength(script, "utf8")))}`, stop: `sh -c ${shq(stopScript(stamp, max, keep))}`, stdin: script, sep: "/", poll, pollMs }, max, opts);
  }

  return {
    async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
      const max = opts.maxOutputBytes ?? DEFAULT_MAX_BYTES;
      let script = "";
      for (const [k, v] of Object.entries(opts.env ?? {})) {
        if (!ENV_RE.test(k)) throw new Error(`invalid environment variable name: ${k}`);
        script += `export ${k}=${shq(v)}; `;
      }
      if (opts.cwd) script += `cd ${shq(opts.cwd)} && `;
      script += opts.args === undefined ? command : [command, ...opts.args].map(shq).join(" ");
      if (opts.keep === "head_tail" || opts.fullLog) return captured(script, max, opts);
      const r = await run(exec, s, `sh -c ${shq(script)}`, {
        timeoutMs: opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: max + 1,
        signal: opts.signal,
      });
      if (r.spawnError) throw new Error(`ssh failed: ${r.spawnError}`);
      let { stdout, stderr } = r;
      let truncated = r.overflow;
      if (stdout.length + stderr.length > max) {
        truncated = true;
        stdout = stdout.subarray(0, max);
        stderr = stderr.subarray(0, max - stdout.length);
      }
      return {
        exitCode: r.timedOut ? null : r.code,
        stdout: stdout.toString("utf8") + (truncated ? `\n[output truncated at ${max} bytes]` : ""),
        stderr: stderr.toString("utf8"),
        truncated,
        timedOut: r.timedOut,
        ...(r.interrupted ? { interrupted: true } : {}),
      };
    },

    async readFile(path: string, opts?: { maxBytes?: number; encoding?: "utf8" | "base64" }) {
      if (opts?.encoding !== undefined && opts.encoding !== "utf8" && opts.encoding !== "base64") throw new Error("encoding must be utf8 or base64");
      const max = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
      if (!Number.isSafeInteger(max) || max < 1 || max > 16 * MiB) throw new Error("maxBytes must be 1–16777216");
      const q = shq(path);
      const r = await op(
        `test -f ${q} || { echo "not a regular file: "${q} >&2; exit 1; }; head -c ${max + 1} ${q} | base64`,
        Math.ceil(((max + 1) / 3) * 4 * (77 / 76)) + 4096,
      );
      check(r, `read ${path}`);
      const buf = Buffer.from(r.stdout.toString("ascii"), "base64");
      return { text: buf.subarray(0, max).toString(opts?.encoding ?? "utf8"), truncated: buf.length > max };
    },

    async writeFile(path: string, text: string, opts: WriteFileOptions = {}) {
      const expect = checkExpectation(opts.expectSha256);
      const q = shq(path);
      const tmp = shq(`${path}.apollo-${randomBytes(4).toString("hex")}.tmp`);
      // The decoded file must have the byte count sent (exit 6): a connection cut mid-transfer ends stdin early, and
      // base64 -d accepts a cut that falls on a 4-character boundary, which would replace the file with a short one.
      const whole = shWhole(tmp, Buffer.byteLength(text, "utf8"));
      // With a precondition: the hash is compared before writing and again just before the rename (exit 4: stale,
      // exit 5: no sha256 tool on the host, so the precondition cannot be honoured and nothing is written).
      const script = expect === undefined
        ? `base64 -d > ${tmp} && ${whole} && mv -f ${tmp} ${q} || { rc=$?; rm -f ${tmp}; [ $rc -eq ${INCOMPLETE} ] && exit $rc; exit 1; }`
        : `(${posixExpect(q, expect)}) || exit $?; base64 -d > ${tmp} && ${whole} && (${posixExpect(q, expect)}) && mv -f ${tmp} ${q} || { rc=$?; rm -f ${tmp}; [ $rc -ge 4 ] && exit $rc; exit 1; }`;
      const r = await op(
        script,
        MiB,
        Buffer.from(text, "utf8").toString("base64"),
      );
      if (r.code === 4) throw staleWriteError(path, expect ?? null);
      if (r.code === INCOMPLETE) throw incomplete(`write ${path}`);
      if (r.code === 5) throw new Error(`write ${path} refused: the host has no sha256sum, shasum or openssl to check that the file is unchanged`);
      check(r, `write ${path}`);
    },

    async stat(path: string) {
      const q = shq(path);
      const r = await op(`test -e ${q} || exit 3; stat -L -c '%F %s' ${q} 2>/dev/null || stat -L -f '%HT %z' ${q}`, MiB);
      if (r.code === 3) return null;
      check(r, `stat ${path}`);
      const line = r.stdout.toString("utf8").trim();
      const i = line.lastIndexOf(" ");
      return { kind: kindOf(line.slice(0, i)), size: Number(line.slice(i + 1)) };
    },

    async listDir(path: string): Promise<DirEntry[]> {
      // GNU find has -printf; BSD/macOS falls back to stat -f per entry.
      const r = await op(
        `cd ${shq(path)} || exit 1; ` +
          `if find . -maxdepth 0 -printf '' >/dev/null 2>&1; ` +
          `then find . -mindepth 1 -maxdepth 1 -printf '%Y\\t%s\\t%f\\n'; ` +
          `else find . -mindepth 1 -maxdepth 1 -exec stat -L -f '%HT%t%z%t%N' {} +; fi`,
        16 * MiB,
      );
      check(r, `list ${path}`);
      return r.stdout
        .toString("utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((line) => {
          const [type = "", size = "", ...rest] = line.split("\t");
          const kind = kindOf(type);
          return { name: rest.join("\t").replace(/^\.\//, ""), kind, size: kind === "file" ? Number(size) : null };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },

    async home() {
      const r = await op("echo ~", MiB);
      check(r, "home");
      return r.stdout.toString("utf8").trim();
    },
  };
}
/** Apollo's own PowerShell prelude: UTF-8 output, stop on errors, and no progress records (nothing can show them). */
const PS_PRELUDE = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'`;
const psWrap = (script: string) => `${PS_PRELUDE}; try { ${script} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;

/**
 * Windows OpenSSH often starts cmd.exe. The script travels as base64 UTF-8 inside one fixed double-quoted `-Command`
 * bootstrap, so cmd.exe (or a PowerShell login shell) sees no quoting or injection surface. Not `-EncodedCommand`:
 * Windows PowerShell 5.1 then takes its parent for PowerShell and, with stderr redirected, writes progress (its own
 * "Preparing modules for first use."), warnings, verbose, information and non-terminating errors to stderr as
 * `#< CLIXML` batched at exit, even with `-OutputFormat Text`. `-Command` keeps the plain text console host.
 */
export function psCommand(script: string): string {
  const b64 = Buffer.from(psWrap(script), "utf8").toString("base64");
  return `powershell.exe -NoProfile -NonInteractive -Command ". ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))))"`;
}

const psq = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** One argument as Windows programs parse their command line (CommandLineToArgvW / the C runtime). */
export const windowsArg = (s: string) => (/^[^\s"]+$/.test(s) ? s : `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`);

/**
 * A program run with literal arguments. Not `& prog 'arg'`: Windows PowerShell 5.1 hands a native program its arguments
 * without escaping embedded quotes, so a grep for `a "b" c` reached rg as several words. The command line is built
 * here and the program started directly; its output streams through unchanged, and a program that is not installed
 * exits 9009 with PowerShell's own wording, as the shell probes expect.
 */
export const nativeCall = (program: string, args: string[]) =>
  `$psi = [Diagnostics.ProcessStartInfo]::new(${psq(program)}, ${psq(args.map(windowsArg).join(" "))}); $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.WorkingDirectory = (Get-Location).ProviderPath; ` +
  `try { $p = [Diagnostics.Process]::Start($psi) } catch { if ($_.Exception.InnerException.NativeErrorCode -eq 2) { [Console]::Error.WriteLine(${psq(`'${program}' is not recognized as the name of a cmdlet, function, script file, or operable program.`)}); exit 9009 }; throw }; ` +
  `$err = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError()); $p.StandardOutput.BaseStream.CopyTo([Console]::OpenStandardOutput()); $err.Wait(); $p.WaitForExit(); $global:LASTEXITCODE = $p.ExitCode`;

function createPowerShellRunner(exec: SshExec, s: SshSettings, pollMs: number): Runner {
  const op = (script: string, maxBuffer: number, stdin?: string) =>
    run(exec, s, psCommand(script), { timeoutMs: OP_TIMEOUT_MS, maxBuffer, stdin });
  return {
    async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
      const max = opts.maxOutputBytes ?? DEFAULT_MAX_BYTES;
      let script = "";
      for (const [k, v] of Object.entries(opts.env ?? {})) {
        if (!ENV_RE.test(k)) throw new Error(`invalid environment variable name: ${k}`);
        script += `[Environment]::SetEnvironmentVariable(${psq(k)}, ${psq(v)}, 'Process'); `;
      }
      if (opts.cwd) script += `Set-Location -LiteralPath ${psq(opts.cwd)}; `;
      if (opts.args !== undefined) command = nativeCall(command, opts.args);
      script += `$global:LASTEXITCODE = 0; & { ${command} }; if ($global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }`;
      if (opts.keep === "head_tail" || opts.fullLog) {
        // Captured on the remote host, as on POSIX: the script runs from a file, so it is only encoded once.
        const stamp = newStamp();
        const keep = opts.fullLog === true;
        const body = psWrap(script);
        const poll = (from: { stdout: number; stderr: number }) => psCommand(psPollScript(stamp, from, SSH_OUTPUT_POLL_BYTES));
        return capturedRun(exec, s, { start: psCommand(psCaptureScript(stamp, max, keep, Buffer.byteLength(body, "utf8"))), stop: psCommand(psStopScript(stamp, max, keep)), stdin: `${Buffer.from(body, "utf8").toString("base64")}\n`, sep: "\\", poll, pollMs }, max, opts);
      }
      const r = await run(exec, s, psCommand(script), { timeoutMs: opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, maxBuffer: max + 1, signal: opts.signal });
      if (r.spawnError) throw new Error(`ssh failed: ${r.spawnError}`);
      let { stdout, stderr } = r;
      let truncated = r.overflow;
      if (stdout.length + stderr.length > max) {
        truncated = true;
        stdout = stdout.subarray(0, max);
        stderr = stderr.subarray(0, max - stdout.length);
      }
      return { exitCode: r.timedOut ? null : r.code, stdout: stdout.toString("utf8") + (truncated ? `\n[output truncated at ${max} bytes]` : ""), stderr: stderr.toString("utf8"), truncated, timedOut: r.timedOut, ...(r.interrupted ? { interrupted: true } : {}) };
    },
    async readFile(path: string, opts?: { maxBytes?: number; encoding?: "utf8" | "base64" }) {
      if (opts?.encoding !== undefined && opts.encoding !== "utf8" && opts.encoding !== "base64") throw new Error("encoding must be utf8 or base64");
      const max = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
      if (!Number.isSafeInteger(max) || max < 1 || max > 16 * MiB) throw new Error("maxBytes must be 1–16777216");
      const p = psq(path);
      const r = await op(`if (-not [IO.File]::Exists(${p})) { throw 'not a regular file' }; $f = [IO.File]::OpenRead(${p}); try { $b = [byte[]]::new(${max + 1}); $n = $f.Read($b, 0, $b.Length); [Console]::Out.Write([Convert]::ToBase64String($b, 0, $n)) } finally { $f.Dispose() }`, Math.ceil((max + 1) / 3) * 4 + 4096);
      check(r, `read ${path}`);
      const buf = Buffer.from(r.stdout.toString("ascii"), "base64");
      return { text: buf.subarray(0, max).toString(opts?.encoding ?? "utf8"), truncated: buf.length > max };
    },
    async writeFile(path: string, text: string, opts: WriteFileOptions = {}) {
      const expect = checkExpectation(opts.expectSha256);
      const p = psq(path);
      const tmp = psq(`${path}.apollo-${randomBytes(4).toString("hex")}.tmp`);
      // Precondition (exit 4: stale), checked before writing and again just before the replace.
      const want = expect === undefined ? "" : `$want = '${expect ?? "none"}'; $cur = { if ([IO.File]::Exists($path)) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() } else { 'none' } }; if ((& $cur) -ne $want) { exit 4 }; `;
      const recheck = expect === undefined ? "" : `if ((& $cur) -ne $want) { exit 4 }; `;
      const script = `$tmp = ${tmp}; $path = ${p}; ${want}${psReadStdin(base64Chars(Buffer.byteLength(text, "utf8")))}; ${psDecode(Buffer.byteLength(text, "utf8"))}; try { [IO.File]::WriteAllBytes($tmp, $bytes); ${recheck}if ([IO.File]::Exists($path)) { [IO.File]::Replace($tmp, $path, [NullString]::Value) } else { [IO.File]::Move($tmp, $path) } } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }`;
      const payload = `${Buffer.from(text, "utf8").toString("base64")}\n`;
      let r = await op(script, MiB, payload);
      // Nothing was written when the payload never arrived, so the write is made again.
      for (let attempt = 1; noPayload(r) && attempt < STDIN_ATTEMPTS; attempt++) r = await op(script, MiB, payload);
      if (r.code === 4) throw staleWriteError(path, expect ?? null);
      if (r.code === INCOMPLETE || r.code === NO_PAYLOAD) throw incomplete(`write ${path}`);
      check(r, `write ${path}`);
    },
    async stat(path: string) {
      const p = psq(path);
      const r = await op(`$i = Get-Item -LiteralPath ${p} -Force -ErrorAction SilentlyContinue; if ($null -eq $i) { exit 3 }; if ($i -is [IO.DirectoryInfo]) { [Console]::Out.Write('directory 0') } elseif ($i -is [IO.FileInfo]) { [Console]::Out.Write('regular file ' + $i.Length) } else { [Console]::Out.Write('other 0') }`, MiB);
      if (r.code === 3) return null;
      check(r, `stat ${path}`);
      const line = r.stdout.toString("utf8").trim();
      const i = line.lastIndexOf(" ");
      return { kind: kindOf(line.slice(0, i)), size: Number(line.slice(i + 1)) };
    },
    async listDir(path: string): Promise<DirEntry[]> {
      const script = `foreach ($i in (Get-ChildItem -LiteralPath ${psq(path)} -Force)) { $t = if ($i.PSIsContainer) { 'd' } elseif ($i -is [IO.FileInfo]) { 'f' } else { 'l' }; $size = if ($t -eq 'f') { $i.Length } else { 0 }; [Console]::Out.WriteLine($t + [char]9 + $size + [char]9 + $i.Name) }`;
      const r = await op(script, 16 * MiB);
      check(r, `list ${path}`);
      return r.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => {
        const [type = "", size = "", ...rest] = line.replace(/\r$/, "").split("\t");
        const kind = kindOf(type);
        return { name: rest.join("\t"), kind, size: kind === "file" ? Number(size) : null };
      }).sort((a, b) => a.name.localeCompare(b.name));
    },
    async home() {
      const r = await op("[Console]::Out.Write($HOME)", MiB);
      check(r, "home");
      return r.stdout.toString("utf8").trim();
    },
  };
}

export function createSshRunnerProvider(exec: SshExec = nodeExec, options: SshRunnerOptions = {}): RunnerProvider {
  return {
    async validateSettings(kind: ConnectionKind, settings: Record<string, unknown>) {
      if (kind !== "ssh") throw new Error(`ssh-connections cannot run connections of kind ${kind}`);
      parseSettings(settings);
    },

    async test(connection: Connection): Promise<ConnectionTestResult> {
      let s: SshSettings;
      try {
        s = parseSettings(connection.settings);
      } catch (e) {
        return { ok: false, latencyMs: null, detail: (e as Error).message };
      }
      const start = performance.now();
      const r = await run(exec, s, s.shell === "powershell" ? psCommand("[Console]::Out.Write('apollo-ok')") : `sh -c ${shq("printf apollo-ok")}`, { timeoutMs: TEST_TIMEOUT_MS, maxBuffer: 64 * 1024 });
      const latencyMs = Math.round(performance.now() - start);
      if (r.code === 0 && r.stdout.toString("utf8").includes("apollo-ok")) {
        return { ok: true, latencyMs, detail: `Connected to ${s.user}@${s.host} in ${latencyMs} ms` };
      }
      return { ok: false, latencyMs: null, detail: failure(r) };
    },

    createRunner(connection: Connection): Runner {
      return createRunner(exec, parseSettings(connection.settings), options);
    },
  };
}
