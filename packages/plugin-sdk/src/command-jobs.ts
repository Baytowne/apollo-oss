// On-connection protocol for background command jobs, built only on `Runner.exec` and `Runner.writeFile`, so it runs
// unchanged through the local runner, runner plugins (ssh) and the plugin IPC bridge.
//
// Each job owns a private directory on the connection:
//   cmd.sh | cmd.txt | cmd.ps1 | script.<ext>  the command text or structured script, written as a file (no quoting)
//   run.sh | run.ps1   wrapper Apollo generates; it records its own identity, runs the payload, records the exit status
//   pid, ident, pgid   written by the wrapper itself: process id, start identity (POSIX `ps -o lstart`, Windows start
//                      ticks) and process group; the identity is checked before any signal so a reused pid is never hit
//   stdout, stderr     complete output, appended as it arrives (the full log; reads use byte cursors)
//   exit               exit status, written atomically (tmp + rename) only when the payload returns
//   cancel             cancel reason, written before any signal; a wrapper that starts after it never runs the payload
//   artifacts/         $APOLLO_ARTIFACT_DIR, for files the command wants retrieved
//
// The wrapper runs detached from the exec that launched it (POSIX: nohup + its own process group; Windows: created by
// WMI outside the ssh session's job object), so ending that exec, an ssh disconnect or an Apollo restart does not stop
// it. Cancellation signals the recorded process group/tree on the connection, never only a local ssh client.
// Nothing here ever relaunches a job.
import type { CommandDialect, CommandJobCursor, CommandJobObservation, CommandJobSpec, CommandShell, ExecOptions, ExecResult, Runner } from "./types.js";

/** Bound on each protocol exec (not on the job itself). */
export const COMMAND_JOB_OP_TIMEOUT_MS = 30_000;

export interface CommandJobRange { stream: "stdout" | "stderr"; offset: number; length: number }
export interface CommandJobSnapshot { observation: CommandJobObservation; chunks: Buffer[] }

/**
 * `terminated`/`killed`: Apollo stopped it. `already_exited`: it had finished. `gone`/`missing`: not there to stop
 * (identity mismatch counts). `no_pid`: the wrapper had not started; the marker keeps it from running. `survived`:
 * still alive after SIGKILL/taskkill. `unverified`: the pid is alive but no start identity was recorded, so Apollo
 * cannot tell it is the process it started and sends no signal: the cancel is refused and the job may still run.
 */
export type CommandJobCancelResult = "terminated" | "killed" | "already_exited" | "gone" | "missing" | "no_pid" | "survived" | "unverified";

export interface CommandJobDriver {
  readonly dialect: CommandDialect;
  /** Creates the job directory (owner-only on POSIX) and returns its absolute path on the connection. */
  prepare(runner: Runner, jobId: string): Promise<string>;
  /** Writes payload + wrapper and launches the wrapper detached; returns the launcher-reported pid when given. */
  launch(runner: Runner, dir: string, spec: CommandJobSpec): Promise<{ launcherPid: number | null }>;
  /** One observation plus the requested byte ranges of the logs, in one exec. */
  snapshot(runner: Runner, dir: string, ranges?: readonly CommandJobRange[]): Promise<CommandJobSnapshot>;
  /** Writes the cancel marker, then stops the recorded process tree after checking its identity. */
  cancel(runner: Runner, dir: string, reason: string): Promise<CommandJobCancelResult>;
  /** Absolute connection path of a file in the job directory. */
  path(dir: string, name: string): string;
}

/** POSIX single-quote escaping. */
const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** PowerShell single-quote escaping. */
const psq = (s: string) => `'${s.replaceAll("'", "''")}'`;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
function checkId(id: string): string {
  if (!ID_RE.test(id)) throw new Error("job id must be letters, digits and -");
  return id;
}

function ok(r: ExecResult, what: string): string {
  if (r.exitCode !== 0) throw new Error(`${what} failed (${r.timedOut ? "timed out" : `exit ${r.exitCode ?? "none"}`}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return r.stdout;
}

/** Parses `key=value` lines up to the first `@@chunk`, then one base64 line per chunk. */
export function parseSnapshot(text: string): CommandJobSnapshot {
  const lines = text.replace(/\r/g, "").split("\n");
  const kv = new Map<string, string>();
  const chunks: Buffer[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "@@chunk") {
      chunks.push(Buffer.from((lines[i + 1] ?? "").trim(), "base64"));
      i++;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && !kv.has(line.slice(0, eq))) kv.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const int = (k: string) => (kv.has(k) && /^-?\d+$/.test(kv.get(k)!.trim()) ? Number(kv.get(k)!.trim()) : null);
  // alive: 1 ours (identity verified), 2 pid reused by another process, 3 alive but identity unverifiable, 0 gone.
  const alive = kv.get("alive");
  return {
    observation: {
      missing: kv.get("missing") === "1",
      pid: int("pid"),
      alive: alive === "1" || alive === "3",
      pidReused: alive === "2",
      identityChecked: kv.get("ident") === "1" && alive !== "3",
      exitCode: int("exit"),
      cancel: kv.has("cancel") ? kv.get("cancel")!.trim() : null,
      bytes: { stdout: int("out") ?? 0, stderr: int("err") ?? 0 },
    },
    chunks,
  };
}

function parseCancel(text: string): CommandJobCancelResult {
  const m = /result=([a-z_]+)/.exec(text);
  const v = m?.[1];
  const known: CommandJobCancelResult[] = ["terminated", "killed", "already_exited", "gone", "missing", "no_pid", "survived", "unverified"];
  if (!v || !known.includes(v as CommandJobCancelResult)) throw new Error(`cancel gave no result: ${text.trim().slice(-200)}`);
  return v as CommandJobCancelResult;
}

// ---------- POSIX ----------
const NORM = `tr -s ' ' | sed 's/^ //;s/ $//'`;

const POSIX_PREPARE = `umask 077
b="\${XDG_STATE_HOME:-$HOME/.local/state}/apollo/command-jobs"
d="$b/$1"
mkdir -p "$d/artifacts" || exit 1
find "$b" -mindepth 2 -maxdepth 2 -name exit -mtime +14 2>/dev/null | while IFS= read -r f; do rm -rf -- "\${f%/exit}"; done
cd "$d" && pwd -P`;

const POSIX_LAUNCH = `d=$1
cd "$d" || exit 1
: > stdout; : > stderr
if command -v setsid >/dev/null 2>&1; then
  nohup setsid /bin/sh "$d/run.sh" </dev/null >/dev/null 2>&1 &
else
  set -m 2>/dev/null
  nohup /bin/sh "$d/run.sh" </dev/null >/dev/null 2>&1 &
fi
echo "launched=$!"`;

/**
 * Identity check shared by snapshot and cancel. Returns 0: alive and ours (start identity matches). 1: gone, or a zombie
 * that has already exited. 2: the pid now belongs to a different process. 3: alive, but no start identity was recorded,
 * so it cannot be told apart from a reused pid. Only 0 may ever be signalled.
 */
const POSIX_SAME = `same() { kill -0 "$pid" 2>/dev/null || return 1; case "$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')" in Z*) return 1;; esac; [ -n "$want" ] || return 3; now=$(ps -o lstart= -p "$pid" 2>/dev/null | ${NORM}); [ "$now" = "$want" ] && return 0; return 2; }`;

const POSIX_SNAPSHOT = `d=$1; shift
cd "$d" 2>/dev/null || { echo missing=1; exit 0; }
pid=$(tr -cd '0-9' < pid 2>/dev/null)
want=$(cat ident 2>/dev/null)
${POSIX_SAME}
if [ -n "$pid" ]; then
  echo "pid=$pid"
  same; s=$?
  if [ $s -eq 0 ]; then echo alive=1; elif [ $s -eq 2 ]; then echo alive=2; elif [ $s -eq 3 ]; then echo alive=3; else echo alive=0; fi
  if [ -n "$want" ]; then echo ident=1; else echo ident=0; fi
fi
[ -f exit ] && echo "exit=$(head -c 32 exit | tr -cd '0-9-')"
[ -f cancel ] && echo "cancel=$(head -c 200 cancel | tr '\\n\\r' '  ')"
sz() { if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; else echo 0; fi; }
echo "out=$(sz stdout)"; echo "err=$(sz stderr)"
while [ $# -ge 3 ]; do
  f=stdout; [ "$1" = e ] && f=stderr
  echo @@chunk
  if [ -f "$f" ] && [ "$3" -gt 0 ]; then tail -c +"$(( $2 + 1 ))" "$f" | head -c "$3" | base64 | tr -d '\\n'; fi
  echo
  shift 3
done`;

const POSIX_CANCEL = `d=$1
cd "$d" 2>/dev/null || { echo result=missing; exit 0; }
printf '%s\\n' "$2" > cancel
[ -f exit ] && { echo result=already_exited; exit 0; }
pid=$(tr -cd '0-9' < pid 2>/dev/null)
[ -n "$pid" ] || { echo result=no_pid; exit 0; }
want=$(cat ident 2>/dev/null)
grp=$(tr -cd '0-9' < pgid 2>/dev/null)
${POSIX_SAME}
same; s=$?
[ $s -eq 3 ] && { echo result=unverified; exit 0; }
[ $s -eq 0 ] || { [ -f exit ] && echo result=already_exited || echo result=gone; exit 0; }
tree() { { ps -A -o pid= -o ppid= 2>/dev/null || ps -o pid= -o ppid=; } | awk -v root="$1" '{ kids[$2] = kids[$2] " " $1 } END { n = 1; q[1] = root; for (i = 1; i <= n; i++) { m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] } for (i = 1; i <= n; i++) printf "%s ", q[i] }'; }
procs=$(tree "$pid")
sig() { [ "$grp" = "$pid" ] && kill -s "$1" -- "-$pid" 2>/dev/null; for p in $procs; do kill -s "$1" "$p" 2>/dev/null; done; }
alive() { for p in $procs; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
sig TERM
i=0; while [ $i -lt 15 ] && alive; do sleep 0.2 2>/dev/null || sleep 1; i=$((i + 1)); done
alive || { echo result=terminated; exit 0; }
procs="$procs $(tree "$pid")"
sig KILL
sleep 0.3 2>/dev/null || sleep 1
same && echo result=survived || echo result=killed`;

function posixInterpreter(i: NonNullable<CommandJobSpec["script"]>["interpreter"]): string {
  switch (i) {
    case "sh": return "/bin/sh";
    case "bash": return "bash";
    case "node": return "node";
    case "python": return `"$(command -v python3 || command -v python || echo python3)"`;
    case "powershell": return "pwsh";
  }
}
// node: .js, so Node detects the syntax and both require() scripts and import scripts run (an .mjs refused require).
const EXT = { sh: "sh", bash: "sh", node: "js", python: "py", powershell: "ps1" } as const;

/** The POSIX wrapper. Only Apollo-made paths and shq-quoted values are interpolated. */
export function posixWrapper(dir: string, spec: CommandJobSpec): { payloadName: string; payload: string; wrapper: string } {
  const payloadName = spec.script ? `script.${EXT[spec.script.interpreter]}` : "cmd.sh";
  const run = spec.script
    ? [posixInterpreter(spec.script.interpreter), `"$d/${payloadName}"`, ...(spec.script.args ?? []).map(shq)].join(" ")
    : `/bin/sh "$d/cmd.sh"`;
  const wrapper = `d=${shq(dir)}
cd "$d" || exit 1
ps -o pgid= -p $$ 2>/dev/null | tr -cd '0-9' > pgid
ps -o lstart= -p $$ 2>/dev/null | ${NORM} > ident
echo $$ > pid.tmp && mv -f pid.tmp pid
[ -f cancel ] && exit 0
APOLLO_JOB_DIR="$d"; APOLLO_ARTIFACT_DIR="$d/artifacts"; export APOLLO_JOB_DIR APOLLO_ARTIFACT_DIR
[ -n "\${PYTHONUNBUFFERED+x}" ] || { PYTHONUNBUFFERED=1; export PYTHONUNBUFFERED; }
if cd -- ${shq(spec.cwd)} 2>>"$d/stderr"; then
  ${run} </dev/null >>"$d/stdout" 2>>"$d/stderr"
  rc=$?
else
  echo "apollo: cannot enter working directory" >>"$d/stderr"
  rc=126
fi
echo "$rc" > "$d/exit.tmp" && mv -f "$d/exit.tmp" "$d/exit"
`;
  return { payloadName, payload: spec.script ? spec.script.source : spec.command!, wrapper };
}

function posixDriver(): CommandJobDriver {
  const sh = (runner: Runner, script: string, args: string[], opts: ExecOptions = {}) =>
    runner.exec("/bin/sh", { ...opts, args: ["-c", script, "apollo-job", ...args], timeoutMs: COMMAND_JOB_OP_TIMEOUT_MS });
  const path = (dir: string, name: string) => `${dir.replace(/\/+$/, "")}/${name}`;
  return {
    dialect: "posix",
    path,
    async prepare(runner, jobId) {
      const out = ok(await sh(runner, POSIX_PREPARE, [checkId(jobId)]), "prepare job directory").trim().split("\n").pop()!;
      if (!out.startsWith("/")) throw new Error(`prepare job directory returned no absolute path: ${out.slice(0, 200)}`);
      return out;
    },
    async launch(runner, dir, spec) {
      const w = posixWrapper(dir, spec);
      await runner.writeFile(path(dir, w.payloadName), w.payload);
      await runner.writeFile(path(dir, "run.sh"), w.wrapper);
      // The environment rides on the launcher's own exec, so runners apply their credential rules to it and no
      // value is written to disk.
      const out = ok(await sh(runner, POSIX_LAUNCH, [dir], spec.env ? { env: spec.env } : {}), "launch job");
      const m = /launched=(\d+)/.exec(out);
      return { launcherPid: m ? Number(m[1]) : null };
    },
    async snapshot(runner, dir, ranges = []) {
      const args = [dir, ...ranges.flatMap((r) => [r.stream === "stderr" ? "e" : "o", String(Math.max(0, Math.floor(r.offset))), String(Math.max(0, Math.floor(r.length)))])];
      return parseSnapshot(ok(await sh(runner, POSIX_SNAPSHOT, args), "read job"));
    },
    async cancel(runner, dir, reason) {
      return parseCancel(ok(await sh(runner, POSIX_CANCEL, [dir, reason.replace(/[\r\n]+/g, " ").slice(0, 200)]), "cancel job"));
    },
  };
}

// ---------- Windows (PowerShell 5.1+) ----------
/** CommandLineToArgvW quoting for one argument. */
export function winArg(a: string): string {
  if (a !== "" && !/[\s"]/.test(a)) return a;
  let out = '"';
  let slashes = 0;
  for (const ch of a) {
    if (ch === "\\") slashes++;
    else if (ch === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; slashes = 0; }
    else { out += "\\".repeat(slashes) + ch; slashes = 0; }
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

const PS_FILE = `$f={param($n)Join-Path $d $n};$rd={param($n)$x=&$f $n;if(Test-Path -LiteralPath $x){[IO.File]::ReadAllText($x).Trim()}else{''}}`;
const PS_SAME = `$w=&$rd 'ident';$g=Get-Process -Id $p -EA SilentlyContinue;$s=if(-not $g){0}elseif($w -eq ''){3}elseif([string]$g.StartTime.ToUniversalTime().Ticks -eq $w){1}else{2}`;

export function windowsWrapper(dir: string, spec: CommandJobSpec): { payloadName: string; payload: string; wrapper: string } {
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `[Environment]::SetEnvironmentVariable(${psq(k)},${psq(v)},'Process')`).join("\n");
  let payloadName: string;
  let payload: string;
  let start: string;
  if (spec.script) {
    const i = spec.script.interpreter;
    payloadName = `script.${EXT[i]}`;
    payload = i === "powershell" ? `﻿${spec.script.source}` : spec.script.source;
    const exe = i === "node" ? "node.exe" : i === "python" ? "python.exe" : i === "powershell" ? "powershell.exe" : "$bash";
    const pre = i === "powershell" ? "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " : "";
    const argLine = `${pre}${winArg(`${dir}\\${payloadName}`)}${(spec.script.args ?? []).map((a) => ` ${winArg(a)}`).join("")}`;
    start = `${i === "sh" || i === "bash" ? `$bash=@("$env:ProgramFiles\\Git\\bin\\bash.exe","$env:LOCALAPPDATA\\Programs\\Git\\bin\\bash.exe")|?{Test-Path $_}|select -First 1;if(-not $bash){throw 'This job needs Bash: install Git for Windows'}\n` : ""}$exe=${exe.startsWith("$") ? exe : psq(exe)};$al=${psq(argLine)}`;
  } else if (spec.shell === "powershell") {
    payloadName = "cmd.ps1";
    payload = `﻿[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; try { $global:LASTEXITCODE = 0; & {\n${spec.command}\n}; if ($global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\n`;
    start = `$exe='powershell.exe';$al=${psq(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${winArg(`${dir}\\cmd.ps1`)}`)}`;
  } else {
    // cmd.exe semantics as Runner.exec uses them: `cmd /d /s /c "<command>"`, the text read from its file.
    payloadName = "cmd.txt";
    payload = spec.command!;
    start = `$exe=$env:ComSpec;$al='/d /s /c "'+[IO.File]::ReadAllText("$d\\cmd.txt")+'"'`;
  }
  const wrapper = `﻿$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$d=${psq(dir)}
Set-Location -LiteralPath $d
$me=Get-Process -Id $PID
[IO.File]::WriteAllText("$d\\ident",[string]$me.StartTime.ToUniversalTime().Ticks)
[IO.File]::WriteAllText("$d\\pid.tmp",[string]$PID);Move-Item -Force "$d\\pid.tmp" "$d\\pid"
if(Test-Path "$d\\cancel"){exit 0}
$env:APOLLO_JOB_DIR=$d;$env:APOLLO_ARTIFACT_DIR="$d\\artifacts";if(-not $env:PYTHONUNBUFFERED){$env:PYTHONUNBUFFERED='1'}
${env}
$rc=126
try {
${start}
$p=Start-Process -FilePath $exe -ArgumentList $al -WorkingDirectory ${psq(spec.cwd)} -NoNewWindow -PassThru -RedirectStandardOutput "$d\\stdout" -RedirectStandardError "$d\\stderr"
$null=$p.Handle;$p.WaitForExit();$rc=$p.ExitCode
} catch { [IO.File]::AppendAllText("$d\\stderr","apollo: "+$_.Exception.Message+[Environment]::NewLine) }
[IO.File]::WriteAllText("$d\\exit.tmp",[string]$rc);Move-Item -Force "$d\\exit.tmp" "$d\\exit"
`;
  return { payloadName, payload, wrapper };
}

export interface WindowsDriverOptions {
  /**
   * True when `runner.exec(command)` already interprets PowerShell (the ssh runner with `shell: "powershell"`), so
   * scripts go as the command itself; false (local Windows, cmd.exe) runs `powershell.exe -Command` with the script as
   * base64 UTF-8 (see `psBootstrap`).
   */
  nativePowerShell: boolean;
}

/**
 * `-Command` argument that runs `script` (base64 UTF-8, so no quoting). Not `-EncodedCommand`: Windows PowerShell 5.1
 * then writes progress, warnings and non-terminating errors to a redirected stderr as `#< CLIXML`.
 */
export const psBootstrap = (script: string) =>
  `. ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(script, "utf8").toString("base64")}'))))`;

/** Windows OpenSSH with a cmd.exe login shell limits a command line to 8191 characters; protocol scripts stay small. */
export const WINDOWS_OP_MAX_CHARS = 2400;

function windowsDriver(o: WindowsDriverOptions): CommandJobDriver {
  const ps = (runner: Runner, script: string) => {
    if (script.length > WINDOWS_OP_MAX_CHARS) throw new Error(`internal: Windows job script too long (${script.length})`);
    if (o.nativePowerShell) return runner.exec(script, { timeoutMs: COMMAND_JOB_OP_TIMEOUT_MS });
    const bootstrap = psBootstrap(`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';${script}`);
    return runner.exec("powershell.exe", { args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", bootstrap], timeoutMs: COMMAND_JOB_OP_TIMEOUT_MS });
  };
  const path = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, "")}\\${name.replaceAll("/", "\\")}`;
  return {
    dialect: "windows",
    path,
    async prepare(runner, jobId) {
      const script = `$b=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Apollo\\command-jobs';$d=Join-Path $b ${psq(checkId(jobId))};$null=New-Item -ItemType Directory -Force -Path (Join-Path $d 'artifacts');Get-ChildItem -LiteralPath $b -Directory|?{$e=Join-Path $_.FullName 'exit';(Test-Path $e) -and (Get-Item $e).LastWriteTime -lt (Get-Date).AddDays(-14)}|Remove-Item -Recurse -Force -EA SilentlyContinue;[Console]::Out.Write($d)`;
      const out = ok(await ps(runner, script), "prepare job directory").trim();
      if (!/^[A-Za-z]:\\|^\\\\/.test(out)) throw new Error(`prepare job directory returned no absolute path: ${out.slice(0, 200)}`);
      return out;
    },
    async launch(runner, dir, spec) {
      const w = windowsWrapper(dir, spec);
      await runner.writeFile(path(dir, w.payloadName), w.payload);
      await runner.writeFile(path(dir, "run.ps1"), w.wrapper);
      // Created by WMI so the wrapper is outside this exec's process tree and the ssh session's job object.
      const script = `$d=${psq(dir)};$null=New-Item -ItemType File -Force (Join-Path $d 'stdout'),(Join-Path $d 'stderr');$si=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0};$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+$d+'\\run.ps1"');CurrentDirectory=$d;ProcessStartupInformation=$si};if($r.ReturnValue -ne 0){throw "Win32_Process.Create returned $($r.ReturnValue)"};[Console]::Out.Write("launched=$($r.ProcessId)")`;
      const out = ok(await ps(runner, script), "launch job");
      const m = /launched=(\d+)/.exec(out);
      return { launcherPid: m ? Number(m[1]) : null };
    },
    async snapshot(runner, dir, ranges = []) {
      const list = ranges.map((r) => `@('${r.stream === "stderr" ? "e" : "o"}',${Math.max(0, Math.floor(r.offset))},${Math.max(0, Math.floor(r.length))})`).join(",");
      const script = `$d=${psq(dir)};if(-not(Test-Path -LiteralPath $d)){[Console]::Out.Write('missing=1');exit 0};${PS_FILE};$o=[Collections.Generic.List[string]]::new();$pt=&$rd 'pid';if($pt -match '^\\d+$'){$p=[int]$pt;${PS_SAME};$o.Add("pid=$p");$o.Add("alive=$s");$o.Add("ident=$([int]($w -ne ''))")};$x=&$rd 'exit';if($x -ne ''){$o.Add("exit=$x")};$c=&$rd 'cancel';if($c -ne ''){$o.Add('cancel='+($c -replace '[\\r\\n]',' '))};$sz={param($n)$y=&$f $n;if(Test-Path -LiteralPath $y){(Get-Item -LiteralPath $y).Length}else{0}};$o.Add("out=$(&$sz 'stdout')");$o.Add("err=$(&$sz 'stderr')");foreach($r in @(${list ? `${list},$null` : "$null"})){if($null -eq $r){continue};$o.Add('@@chunk');$y=&$f $(if($r[0] -eq 'e'){'stderr'}else{'stdout'});$t='';if((Test-Path -LiteralPath $y) -and $r[2] -gt 0){$fs=[IO.File]::Open($y,'Open','Read','ReadWrite,Delete');try{$null=$fs.Seek($r[1],'Begin');$b=[byte[]]::new($r[2]);$n=0;while($n -lt $b.Length){$k=$fs.Read($b,$n,$b.Length-$n);if($k -le 0){break};$n+=$k};$t=[Convert]::ToBase64String($b,0,$n)}finally{$fs.Dispose()}};$o.Add($t)};[Console]::Out.Write(($o -join "\`n"))`;
      return parseSnapshot(ok(await ps(runner, script), "read job"));
    },
    async cancel(runner, dir, reason) {
      const script = `$d=${psq(dir)};if(-not(Test-Path -LiteralPath $d)){[Console]::Out.Write('result=missing');exit 0};${PS_FILE};[IO.File]::WriteAllText((&$f 'cancel'),${psq(reason.replace(/[\r\n]+/g, " ").slice(0, 200))});if((&$rd 'exit') -ne ''){[Console]::Out.Write('result=already_exited');exit 0};$pt=&$rd 'pid';if($pt -notmatch '^\\d+$'){[Console]::Out.Write('result=no_pid');exit 0};$p=[int]$pt;${PS_SAME};if($s -eq 3){[Console]::Out.Write('result=unverified');exit 0};if($s -ne 1){[Console]::Out.Write($(if((&$rd 'exit') -ne ''){'result=already_exited'}else{'result=gone'}));exit 0};$ErrorActionPreference='Continue';$null=& taskkill.exe /PID $p /T /F 2>&1;Start-Sleep -Milliseconds 500;${PS_SAME};[Console]::Out.Write($(if($s -eq 1){'result=survived'}else{'result=killed'}))`;
      return parseCancel(ok(await ps(runner, script), "cancel job"));
    },
  };
}

/** The driver for a dialect. Windows needs to know whether the runner's exec already speaks PowerShell. */
export function commandJobDriver(dialect: CommandDialect, windows: WindowsDriverOptions = { nativePowerShell: false }): CommandJobDriver {
  return dialect === "windows" ? windowsDriver(windows) : posixDriver();
}

/**
 * What a connection speaks, from facts the core already has: local runs on the core's platform; ssh follows its
 * `shell` setting. Other runner kinds are assumed POSIX.
 */
export function commandTargetFor(connection: { kind: string; settings?: Record<string, unknown> }, localPlatform: string = process.platform): { dialect: CommandDialect; shell: CommandShell; nativePowerShell: boolean } {
  if (connection.kind === "local") return localPlatform === "win32" ? { dialect: "windows", shell: "cmd", nativePowerShell: false } : { dialect: "posix", shell: "sh", nativePowerShell: false };
  if (connection.settings?.shell === "powershell") return { dialect: "windows", shell: "powershell", nativePowerShell: true };
  return { dialect: "posix", shell: "sh", nativePowerShell: false };
}

export const encodeCursor = (c: CommandJobCursor) => `${c.stdout}:${c.stderr}`;
export function decodeCursor(s: string | undefined): CommandJobCursor {
  if (s === undefined || s === "") return { stdout: 0, stderr: 0 };
  const m = /^(\d{1,15}):(\d{1,15})$/.exec(s.trim());
  if (!m) throw new Error('cursor must be "<stdout bytes>:<stderr bytes>" as returned by an earlier read');
  return { stdout: Number(m[1]), stderr: Number(m[2]) };
}
