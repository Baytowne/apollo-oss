import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CoreUpdateStatus, Thread, ThreadId } from "@apollo/protocol";
import { RpcError } from "./store.js";

/**
 * Staged core updates. The core can only update by restarting, which cuts off every running reply, so a staged,
 * canaried release installs on its own once every chat and the phone line are idle; otherwise it waits for the
 * owner's click on the update pill (`update/apply`). Before either cutover the core writes `update-restart.json`
 * naming the top-level chats that were replying; the next core resumes each of them once with a hidden turn, but the
 * candidate only after the deploy has confirmed it (its `.exit` reads 0).
 *
 * The restart also ends what the core cannot see: open terminal sessions and window-view streams (the desktop app and
 * iPhone reconnect, but a running terminal command or live window stream is cut). `blockedBy` never lists them.
 *
 * The cutover itself is `apollo-deploy-consumer.sh deploy` from the candidate release. It stops this core's launchd
 * job, so it runs as its own one-shot launchd job (a temp plist with a unique label), never as a child of the core.
 */

export const UPDATE_RESTART_ERROR = "Apollo restarted to install an update";
export const RESUME_PROMPT =
  "Apollo restarted to install an update while you were replying, so your reply was cut off. A tool call that was running may or may not have finished: check its effects before repeating it. Then continue the owner's request from where you stopped.";
/** The cut-off agent's own variant: it continues its task, not an owner request. */
export const AGENT_RESUME_PROMPT =
  "Apollo restarted to install an update while you were working, so your turn was cut off. A tool call that was running may or may not have finished: check its effects before repeating it. Then continue your task from where you stopped.";

/**
 * The resume prompt plus what survived the restart: background command jobs keep running (and report when they end),
 * and so do processes the agent started itself with nohup or &, which the core cannot see. Without this a resumed agent
 * started the same batch again or lost track of it.
 */
export function resumePrompt(base: string, jobs: readonly string[], agentsResumed: boolean): string {
  const parts = [base];
  if (jobs.length)
    parts.push(`These command jobs you started are still running and will report here when they end; do not start them again: ${jobs.join("; ")}.`);
  parts.push("Processes you started yourself in the background (nohup, &) were not stopped either: check whether they are still running (ps, their log or output files) before starting them again.");
  if (agentsResumed) parts.push("Your agents that the restart cut off were resumed automatically: check them with subagents instead of resuming or starting them again.");
  return parts.join("\n\n");
}

export const MARKER_FILE = "update-restart.json";
export const STATE_FILE = "update-state.json";
/** A marker older than this is from some earlier attempt, not the restart that just happened. */
export const MARKER_TTL_MS = 15 * 60_000;
/** How long the candidate waits for the deploy to confirm it before resuming chats. */
export const CONFIRM_TIMEOUT_MS = 10 * 60_000;
/** No `.exit` after this long: check whether the one-shot job is still loaded. */
export const WATCHDOG_MS = 15 * 60_000;
/** Still loaded after this long: say so in `error` (and keep waiting). */
export const STUCK_MS = 30 * 60_000;
export const JOB_PREFIX = "com.example.apollo.update.";
const RELEASE_ID = /^[0-9]{8}T[0-9]{6}-[a-z0-9-]+$/;
/** What `apollo-deploy-consumer.sh` gates on, plus the script itself; every plugin in the release must be built too (`pluginsBuilt`). */
const RELEASE_FILES = [
  "packages/core/dist/bin.js",
  "infra/apollo/run.sh",
  "apps/web/dist/index.html",
  "infra/apollo/deploy/apollo-deploy-consumer.sh",
];

/** Each `plugins/<id>/apollo.plugin.json` in the release names a server entry that exists. Plugins a release leaves out are not required. */
function pluginsBuilt(release: string): boolean {
  let names: string[];
  try {
    names = readdirSync(join(release, "plugins"));
  } catch {
    return true;
  }
  return names.every((name) => {
    const manifest = join(release, "plugins", name, "apollo.plugin.json");
    if (!isFile(manifest)) return true;
    try {
      const server: unknown = (JSON.parse(readFileSync(manifest, "utf8")) as { server?: unknown }).server;
      return typeof server === "string" && isFile(join(release, "plugins", name, server));
    } catch {
      return false;
    }
  });
}
const DEPLOY_SCRIPT = "infra/apollo/deploy/apollo-deploy-consumer.sh";
/** `apollo-deploy-consumer.sh` exits 2 when its owner-RPC preflight finds a busy chat (it never stopped the core). */
export const DEPLOY_BLOCKED = 2;

// ---------- Scanning ----------

/** Newest release in `releasesDir` newer than `current`, with a complete directory and `<staging>/<id>.canary-ok`. */
export function scanStaged(releasesDir: string, stagingDir: string, current: string): string | null {
  let names: string[];
  try {
    names = readdirSync(releasesDir);
  } catch {
    return null;
  }
  const candidates = names.filter((id) => RELEASE_ID.test(id) && id > current).sort().reverse();
  for (const id of candidates) {
    if (!RELEASE_FILES.every((f) => isFile(join(releasesDir, id, f))) || !pluginsBuilt(join(releasesDir, id))) continue;
    let marker = "";
    try {
      marker = readFileSync(join(stagingDir, `${id}.canary-ok`), "utf8");
    } catch {
      continue;
    }
    // apollo-stage-consumer.sh writes "CONSUMER_CANDIDATE_CANARY_OK:<id> sha256:<tarball hash>"; the deploy re-checks the hash.
    if (marker.startsWith(`CONSUMER_CANDIDATE_CANARY_OK:${id} sha256:`)) return id;
  }
  return null;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Writes `path` via a temp file and rename(2), so a reader never sees half of it. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

// ---------- Exit files and the failure record ----------

/**
 * The deploy's exit code from a `.exit` file, or null while it has not finished. The wrapper writes the file through a
 * temp file and `mv`, but anything that is not a whole integer (empty, partial, missing) still counts as not finished.
 */
export function readExitCode(path: string): number | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const m = /^\s*(-?\d+)\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

const EXIT_NAME = /^core-update-(.+)-(\d{8}T\d+Z)\.exit$/;

/**
 * Releases auto-apply must never install again: every `<home>/logs/core-update-<id>-*.exit` holding an exit code other
 * than 0 or DEPLOY_BLOCKED, plus `update-state.json`'s `failed` list (written by this core and by the cutover wrapper).
 * The exit files catch a deploy that failed after starting the candidate, when the core that comes back (the old one)
 * never saw the attempt itself.
 */
export function failedReleases(home: string): Set<string> {
  const out = new Set(readState(home).failed);
  let names: string[] = [];
  try {
    names = readdirSync(join(home, "logs"));
  } catch {
    // no logs yet
  }
  for (const name of names) {
    const m = EXIT_NAME.exec(name);
    if (!m || !RELEASE_ID.test(m[1])) continue;
    const code = readExitCode(join(home, "logs", name));
    if (code !== null && code !== 0 && code !== DEPLOY_BLOCKED) out.add(m[1]);
  }
  return out;
}

interface UpdateState {
  failed: string[];
  /** Releases this home has run as the installed core: one of them staged again means the owner moved back from it. */
  installed: string[];
  [key: string]: unknown;
}

function readState(home: string): UpdateState {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, STATE_FILE), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // absent or corrupt: start over
  }
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { ...raw, failed: strings(raw.failed), installed: strings(raw.installed) };
}

function addToState(home: string, key: "failed" | "installed", id: string): void {
  const s = readState(home);
  if (s[key].includes(id)) return;
  s[key] = [...s[key], id].slice(-20);
  writeAtomic(join(home, STATE_FILE), JSON.stringify(s));
}

/**
 * A deploy of `release` stopped the core: `apollo-deploy-consumer.sh` writes `backups/<UTC stamp>-<release>/apollo.db`
 * only after the stop (a preflight that exits 2 leaves just `core-baseline.json`, which does not count).
 */
export function backupExists(baseDir: string, release: string): boolean {
  let names: string[];
  try {
    names = readdirSync(join(baseDir, "backups"));
  } catch {
    return false;
  }
  return names.some((n) => n === `${n.slice(0, 16)}-${release}` && /^\d{8}T\d{6}Z$/.test(n.slice(0, 16)) && isFile(join(baseDir, "backups", n, "apollo.db")));
}

// ---------- Restart marker ----------

export interface RestartMarker {
  release: string;
  /** Previous release (what `current` pointed at before the cutover). */
  from: string;
  at: string;
  threads: ThreadId[];
  /** The deploy's `.exit` file: the candidate resumes chats only once it reads 0. Absent in markers from older cores. */
  exitFile?: string;
}

export function writeMarker(home: string, marker: RestartMarker): void {
  writeAtomic(join(home, MARKER_FILE), JSON.stringify(marker));
}

function readMarker(home: string): RestartMarker | null {
  try {
    const m = JSON.parse(readFileSync(join(home, MARKER_FILE), "utf8")) as Partial<RestartMarker>;
    if (typeof m.release !== "string" || typeof m.at !== "string" || !Array.isArray(m.threads)) return null;
    return {
      release: m.release,
      from: typeof m.from === "string" ? m.from : "",
      at: m.at,
      threads: m.threads.filter((t): t is string => typeof t === "string"),
      ...(typeof m.exitFile === "string" ? { exitFile: m.exitFile } : {}),
    };
  } catch {
    return null;
  }
}

function dropMarker(home: string): void {
  rmSync(join(home, MARKER_FILE), { force: true });
}

/**
 * Startup: the update-restart marker when it is fresh, i.e. this start follows the update restart it describes. The
 * marker stays on disk until `claimMarker` (the resume) takes it; a stale or corrupt one is deleted. An ordinary crash
 * leaves no marker and resumes nothing.
 */
export function readRestartMarker(home: string, now = Date.now()): RestartMarker | null {
  if (!existsSync(join(home, MARKER_FILE))) return null;
  const m = readMarker(home);
  const at = m ? Date.parse(m.at) : NaN;
  if (m && Number.isFinite(at) && now - at >= 0 && now - at < MARKER_TTL_MS) return m;
  dropMarker(home);
  return null;
}

/** Takes the marker for one resume: rename(2) succeeds for exactly one caller, so no marker resumes twice. */
export function claimMarker(home: string): boolean {
  const claimed = join(home, `${MARKER_FILE}.claimed-${process.pid}`);
  try {
    renameSync(join(home, MARKER_FILE), claimed);
  } catch {
    return false;
  }
  rmSync(claimed, { force: true });
  return true;
}

/** Top-level chats a cutover would cut off: running or waiting on the owner, not subagents or vibe workers. */
export function replyingThreads(threads: Thread[], busy: (t: Thread) => boolean): Thread[] {
  return threads.filter((t) => t.lineageKind !== "subagent" && !t.vibeWorker && (t.status === "running" || t.status === "waiting_approval" || busy(t)));
}

export interface ResumeHost {
  getThread(id: ThreadId): Thread | null;
  startHidden(id: ThreadId, prompt: string, notice: string): boolean;
  /** One line per unfinished command job the thread started (id and label). Omitted: none listed. */
  runningJobs?(id: ThreadId): string[];
  /** Told which cut-off agents were resumed, before any parent resumes (their parents' restart notes change). */
  agentsResumed?(ids: ThreadId[]): void;
}

/**
 * After an update restart: one hidden continuation per listed top-level chat, and one per subagent whose turn the
 * restart cut off (`agents`, collected at startup; owner-paused and budget-parked ones are left out there). Before this,
 * cut-off agents waited for their parent to notice and resume them. Each id is resumed at most once. Returns the
 * resumed ids.
 */
export function resumeAfterUpdate(host: ResumeHost, marker: RestartMarker, current: string, agents: readonly ThreadId[] = []): ThreadId[] {
  const notice = marker.release === current
    ? `Apollo updated to ${current} and resumed this reply.`
    : `Apollo could not install ${marker.release}, restarted on ${current} and resumed this reply.`;
  const resumed: ThreadId[] = [];
  const resumedAgents = new Set<ThreadId>();
  for (const id of new Set(agents)) {
    const t = host.getThread(id);
    if (!t || t.lineageKind !== "subagent" || t.vibeWorker) continue;
    if (host.startHidden(id, resumePrompt(AGENT_RESUME_PROMPT, host.runningJobs?.(id) ?? [], false), notice)) {
      resumed.push(id);
      resumedAgents.add(id);
    }
  }
  if (resumedAgents.size) host.agentsResumed?.([...resumedAgents]);
  const hasResumedAgent = (id: ThreadId) => [...resumedAgents].some((a) => host.getThread(a)?.parentThreadId === id);
  for (const id of new Set(marker.threads)) {
    const t = host.getThread(id);
    if (!t || t.lineageKind === "subagent" || t.vibeWorker || resumed.includes(id)) continue;
    if (host.startHidden(id, resumePrompt(RESUME_PROMPT, host.runningJobs?.(id) ?? [], hasResumedAgent(id)), notice)) resumed.push(id);
  }
  return resumed;
}

/** Polls an exit file until it holds an integer (its code) or `timeoutMs` passes (null). */
export function awaitExit(path: string, opts: { pollMs?: number; timeoutMs?: number } = {}): Promise<number | null> {
  const pollMs = opts.pollMs ?? 2000;
  const deadline = Date.now() + (opts.timeoutMs ?? CONFIRM_TIMEOUT_MS);
  return new Promise((resolve) => {
    const tick = () => {
      const code = readExitCode(path);
      if (code !== null) return resolve(code);
      if (Date.now() >= deadline) return resolve(null);
      setTimeout(tick, pollMs).unref?.();
    };
    tick();
  });
}

export interface AfterRestartHost extends ResumeHost {
  log(message: string): void;
  setError(message: string): void;
  markFailed(release: string): void;
}

/**
 * Startup with a fresh marker, once the server listens.
 * - The marker names another release: the deploy rolled back to this one. Mark that release failed, show the error
 *   and resume the listed chats with the rollback notice.
 * - It names this release: resume only after the deploy's `.exit` reads 0. A non-zero code means the deploy is rolling
 *   back; the marker stays for the old core. No code within the timeout: report it and resume nothing.
 * Returns the resumed ids, or null when nothing was resumed by design.
 */
export async function afterUpdateRestart(home: string, marker: RestartMarker, current: string, host: AfterRestartHost, opts: { pollMs?: number; timeoutMs?: number; agents?: readonly ThreadId[] } = {}): Promise<ThreadId[] | null> {
  if (marker.release !== current) {
    if (!claimMarker(home)) return null;
    host.markFailed(marker.release);
    host.setError(`Installing ${marker.release} failed and Apollo rolled back to ${current}. See ${join(home, "logs")}/core-update-${marker.release}-*.log`);
    return resumeAfterUpdate(host, marker, current, opts.agents);
  }
  if (marker.exitFile) {
    const code = await awaitExit(marker.exitFile, opts);
    if (code === null) {
      host.setError(`Apollo could not confirm that installing ${current} finished within ${Math.round((opts.timeoutMs ?? CONFIRM_TIMEOUT_MS) / 60_000)} min, so the cut-off chats were not resumed. See ${marker.exitFile.replace(/\.exit$/, ".log")}`);
      return null;
    }
    if (code !== 0) {
      host.log(`the deploy of ${current} exited ${code} after starting it; leaving the restart marker for the core it rolls back to`);
      return null;
    }
  }
  if (!claimMarker(home)) return null;
  return resumeAfterUpdate(host, marker, current, opts.agents);
}

// ---------- Launching the cutover ----------

export interface CutoverSpec {
  candidate: string;
  /** Release `current` points at now; the deploy refuses if it changed. */
  live: string;
  /** `releases/<candidate>/infra/apollo/deploy/apollo-deploy-consumer.sh` */
  script: string;
  /** `~/.apollo-staging`: the deploy reads its rollout helpers from there. */
  cwd: string;
  /** Appended with the deploy's output. */
  log: string;
  /** Gets the deploy's exit code when it finishes. */
  exitFile: string;
  /** `<home>/update-state.json`: the wrapper records the candidate as failed there on a real (not blocked) failure. */
  stateFile: string;
  /** Node binary the wrapper uses to update `stateFile`. */
  node: string;
  /** The owner chose to interrupt active chats: lets the deploy's preflight pass with busy chats. */
  allowLive: boolean;
}

/** A one-shot update job as `launchctl list` shows it; pid null when it is loaded but not running (or only its temp dir is left). */
export interface UpdateJob {
  label: string;
  pid: number | null;
}

/** The launchd side, injected so tests never touch real launchd. */
export interface Launcher {
  /** Writes and bootstraps the job; resolves with its label. */
  launch(spec: CutoverSpec): Promise<{ label: string }>;
  /** Is this label still loaded in the gui domain? */
  loaded(label: string): Promise<boolean>;
  /** Every `com.example.apollo.update.*` job loaded or left behind as a temp dir. */
  jobs(): Promise<UpdateJob[]>;
  /** Boots the job out (if loaded) and deletes its temp dir. */
  remove(label: string): Promise<void>;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Appends argv[2] to argv[1]'s `failed` list, atomically (temp file + rename). No single quotes: it sits in '…'. */
const RECORD_FAILED_JS =
  'const fs=require("fs");const [f,id]=process.argv.slice(1);let s={};try{s=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}if(!s||typeof s!=="object"||Array.isArray(s))s={};const l=Array.isArray(s.failed)?s.failed.filter(x=>typeof x==="string"):[];if(!l.includes(id))l.push(id);s.failed=l.slice(-20);const t=f+".tmp."+process.pid;fs.writeFileSync(t,JSON.stringify(s),{mode:0o600});fs.renameSync(t,f);';

/**
 * The wrapper the launchd job runs: deploy, record a real failure in update-state.json, write the exit code (temp file
 * then mv, so a reader sees all of it or nothing), remove its own files and unload its job.
 */
export const CUTOVER_WRAPPER = `#!/bin/bash
set -u
code=1
{
  echo "[apollo:update] $(date -u +%Y-%m-%dT%H:%M:%SZ) installing $APOLLO_UPDATE_CANDIDATE over $APOLLO_UPDATE_LIVE"
  cd "$APOLLO_UPDATE_CWD" && /bin/bash "$APOLLO_UPDATE_SCRIPT" deploy "$APOLLO_UPDATE_CANDIDATE" "$APOLLO_UPDATE_LIVE" --ack-restart-includes-phone-bridge
  code=$?
  echo "[apollo:update] $(date -u +%Y-%m-%dT%H:%M:%SZ) deploy exited $code"
  # A failure after the stop rolls back to a core that never saw this attempt: record it so auto-apply skips it.
  if [ "$code" != 0 ] && [ "$code" != ${DEPLOY_BLOCKED} ]; then
    "\${APOLLO_UPDATE_NODE:-node}" -e '${RECORD_FAILED_JS}' "$APOLLO_UPDATE_STATE" "$APOLLO_UPDATE_CANDIDATE" || echo "[apollo:update] could not record $APOLLO_UPDATE_CANDIDATE as failed in $APOLLO_UPDATE_STATE"
  fi
} >>"$APOLLO_UPDATE_LOG" 2>&1 </dev/null
tmp="$APOLLO_UPDATE_EXIT.tmp.$$"
printf '%s\\n' "$code" >"$tmp" && /bin/mv -f "$tmp" "$APOLLO_UPDATE_EXIT"
/bin/rm -rf "$APOLLO_UPDATE_JOBDIR"
# Last step: unload this one-shot job (launchd stops this script with it).
"\${APOLLO_UPDATE_LAUNCHCTL:-/bin/launchctl}" bootout "gui/$(/usr/bin/id -u)/$APOLLO_UPDATE_LABEL" >/dev/null 2>&1
exit "$code"
`;

/**
 * The launchd job for one cutover. It is bootstrapped into the owner's gui domain as its own job, so stopping
 * com.example.apollo (launchctl bootout, which kills the core job's process group) does not reach it. RunAtLoad starts it
 * once; KeepAlive false keeps launchd from re-running it.
 */
export function launchdJob(spec: CutoverSpec, opts: { uid: number; jobDir: string; label: string }): { plistPath: string; plist: string; wrapperPath: string; args: string[] } {
  const wrapperPath = join(opts.jobDir, "cutover.sh");
  const plistPath = join(opts.jobDir, `${opts.label}.plist`);
  const env: Record<string, string> = {
    APOLLO_UPDATE_CANDIDATE: spec.candidate,
    APOLLO_UPDATE_LIVE: spec.live,
    APOLLO_UPDATE_SCRIPT: spec.script,
    APOLLO_UPDATE_CWD: spec.cwd,
    APOLLO_UPDATE_LOG: spec.log,
    APOLLO_UPDATE_EXIT: spec.exitFile,
    APOLLO_UPDATE_STATE: spec.stateFile,
    APOLLO_UPDATE_NODE: spec.node,
    APOLLO_UPDATE_JOBDIR: opts.jobDir,
    APOLLO_UPDATE_LABEL: opts.label,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    ...(spec.allowLive ? { APOLLO_ALLOW_LIVE_CUTOVER: "1" } : {}),
  };
  const kv = Object.entries(env).map(([k, v]) => `<key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`).join("");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xmlEscape(opts.label)}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>${xmlEscape(wrapperPath)}</string></array>
<key>EnvironmentVariables</key><dict>${kv}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>AbandonProcessGroup</key><true/>
<key>ProcessType</key><string>Standard</string>
<key>Umask</key><integer>63</integer>
</dict></plist>
`;
  return { plistPath, plist, wrapperPath, args: ["bootstrap", `gui/${opts.uid}`, plistPath] };
}

const run = promisify(execFile);

/** `launchctl list` output: one `PID\tStatus\tLabel` row per job; PID is `-` when the job is not running. */
export function parseLaunchctlList(out: string): UpdateJob[] {
  const jobs: UpdateJob[] = [];
  for (const line of out.split("\n")) {
    const [pid, , label] = line.trim().split(/\t+|\s+/);
    if (!label?.startsWith(JOB_PREFIX)) continue;
    jobs.push({ label, pid: /^\d+$/.test(pid) ? Number(pid) : null });
  }
  return jobs;
}

/** Real launcher: one temp dir per job, `$TMPDIR/apollo-update-<label>` (TMPDIR is per user on macOS). */
export function launchdLauncher(opts: { uid?: number; tmp?: string } = {}): Launcher {
  const uid = opts.uid ?? process.getuid?.() ?? 501;
  const tmp = opts.tmp ?? tmpdir();
  const dirOf = (label: string) => join(tmp, `apollo-update-${label}`);
  return {
    async launch(spec) {
      const label = `${JOB_PREFIX}${spec.candidate}.${Date.now()}`;
      const jobDir = dirOf(label);
      mkdirSync(jobDir, { mode: 0o700 });
      const job = launchdJob(spec, { uid, jobDir, label });
      writeFileSync(job.wrapperPath, CUTOVER_WRAPPER, { mode: 0o700 });
      writeFileSync(job.plistPath, job.plist, { mode: 0o600 });
      try {
        await run("/bin/launchctl", job.args, { timeout: 30_000 });
      } catch (e) {
        rmSync(jobDir, { recursive: true, force: true });
        throw e;
      }
      return { label };
    },
    async loaded(label) {
      try {
        await run("/bin/launchctl", ["print", `gui/${uid}/${label}`], { timeout: 10_000 });
        return true;
      } catch {
        return false;
      }
    },
    async jobs() {
      const { stdout } = await run("/bin/launchctl", ["list"], { timeout: 10_000 });
      const jobs = parseLaunchctlList(stdout);
      let dirs: string[] = [];
      try {
        dirs = readdirSync(tmp).filter((d) => d.startsWith(`apollo-update-${JOB_PREFIX}`));
      } catch {
        // no temp dir
      }
      for (const d of dirs) {
        const label = d.slice("apollo-update-".length);
        if (!jobs.some((j) => j.label === label)) jobs.push({ label, pid: null });
      }
      return jobs;
    },
    async remove(label) {
      await run("/bin/launchctl", ["bootout", `gui/${uid}/${label}`], { timeout: 30_000 }).catch(() => undefined);
      rmSync(dirOf(label), { recursive: true, force: true });
    },
  };
}

// ---------- The manager ----------

export interface CoreUpdatesDeps {
  home: string;
  /** Running release id; null outside a release directory (updates are off). */
  current: string | null;
  /** False when this core is not the installed launchd core (dev checkout, canary, tests on a temp home). */
  enabled: boolean;
  releasesDir: string;
  stagingDir: string;
  threads(): Thread[];
  /** agent.assertIdle as a predicate: a running turn, a pending approval or question, or a compaction. */
  busy(t: Thread): boolean;
  /** What a restart-guard plugin (e.g. a phone line) says an install would cut off; empty when idle or none is installed. */
  guards(): Promise<string[]>;
  launcher: Launcher;
  /** Live-only: connected clients get it, the event log does not (a reconnecting client asks `update/status`). */
  emit(status: CoreUpdateStatus): void;
  log?(message: string): void;
  /** Error to show from the start (e.g. a failed install the previous process reported). */
  initialError?: string | null;
  quietMs?: number;
  scanMs?: number;
  /** Clock for the watchdog. */
  now?: () => number;
  /** Node binary the cutover wrapper uses to record a failure; default this process's. */
  node?: string;
}

export class CoreUpdates {
  private staged: string | null = null;
  private blockedBy: string[] = [];
  private applying = false;
  private error: string | null;
  private last = "";
  private quiet: NodeJS.Timeout | null = null;
  private scan: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private watcher: { close(): void } | null = null;
  private exitFile: string | null = null;
  /** The running one-shot job and when it was launched (watchdog). */
  private job: { label: string; at: number; candidate: string } | null = null;
  private refreshing: Promise<void> | null = null;
  private again = false;
  /** The quiet period ran out with nothing blocking: the next refresh applies if that still holds. */
  private due = false;
  private readonly quietMs: number;
  private readonly scanMs: number;
  private readonly now: () => number;
  /** releases/ lives in `<base>`, next to `backups/` and `deploy.lock`. */
  private readonly base: string;

  constructor(private readonly deps: CoreUpdatesDeps) {
    this.quietMs = deps.quietMs ?? 15_000;
    this.scanMs = deps.scanMs ?? 30_000;
    this.now = deps.now ?? Date.now;
    this.error = deps.initialError ?? null;
    this.base = dirname(deps.releasesDir);
  }

  status(): CoreUpdateStatus {
    return { current: this.deps.current ?? "development", staged: this.staged, applying: this.applying, blockedBy: [...this.blockedBy], error: this.error };
  }

  /**
   * Records this release as installed, sweeps leftover update jobs and begins the periodic re-scan (and a directory
   * watch where the platform offers one).
   */
  start(watch?: (dir: string, onChange: () => void) => { close(): void }): Promise<void> {
    if (!this.deps.enabled) return Promise.resolve();
    if (this.deps.current) {
      try {
        addToState(this.deps.home, "installed", this.deps.current);
      } catch (e) {
        this.deps.log?.(`could not record ${this.deps.current} as installed: ${(e as Error).message}`);
      }
    }
    this.scan = setInterval(() => void this.refresh(), this.scanMs);
    this.scan.unref?.();
    if (watch) {
      try {
        const handles = [this.deps.releasesDir, this.deps.stagingDir].filter((d) => existsSync(d)).map((d) => watch(d, () => this.poke()));
        this.watcher = { close: () => handles.forEach((h) => h.close()) };
      } catch (e) {
        this.deps.log?.(`update watch unavailable (${(e as Error).message}); re-scanning every ${this.scanMs / 1000} s`);
      }
    }
    return this.sweepJobs().then(() => this.refresh());
  }

  /** Startup: boots out leftover update jobs, except one still running a deploy that holds `deploy.lock`. */
  private async sweepJobs(): Promise<void> {
    let jobs: UpdateJob[];
    try {
      jobs = await this.deps.launcher.jobs();
    } catch (e) {
      this.deps.log?.(`could not list leftover update jobs: ${(e as Error).message}`);
      return;
    }
    const locked = existsSync(join(this.base, "deploy.lock"));
    for (const j of jobs) {
      if (!j.label.startsWith(JOB_PREFIX)) continue;
      if (j.pid !== null && locked) continue; // the deploy that is restarting us right now
      await this.deps.launcher.remove(j.label).catch((e: Error) => this.deps.log?.(`could not remove ${j.label}: ${e.message}`));
      this.deps.log?.(`removed leftover update job ${j.label}`);
    }
  }

  stop(): void {
    for (const t of [this.scan, this.quiet, this.soon]) if (t) clearTimeout(t);
    this.scan = this.quiet = this.soon = null;
    this.watcher?.close();
    this.watcher = null;
  }

  /** Something that may change a blocker happened (a turn started or ended, an approval): refresh shortly. */
  poke(): void {
    if (!this.deps.enabled || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.refresh();
    }, 500);
    this.soon.unref?.();
  }

  /** Re-scans, recomputes blockers, emits on change and arms or fires the auto-apply quiet period. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.again = false;
        await this.refreshOnce();
      } while (this.again);
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    if (!this.deps.enabled || !this.deps.current) return;
    this.checkExit();
    await this.watchdog();
    this.staged = scanStaged(this.deps.releasesDir, this.deps.stagingDir, this.deps.current);
    this.blockedBy = this.staged && !this.applying ? await this.blockers(this.staged) : [];
    this.changed();
    const ready = this.staged !== null && !this.applying && this.blockedBy.length === 0;
    if (!ready) {
      if (this.quiet) clearTimeout(this.quiet);
      this.quiet = null;
      this.due = false;
      return;
    }
    if (this.due) {
      this.due = false;
      this.quiet = null;
      await this.apply("auto").catch((e: Error) => this.deps.log?.(`automatic update failed to start: ${e.message}`));
      return;
    }
    if (!this.quiet) {
      // A short quiet period: a reply about to start (a queued message, a resumed goal) shows up as a blocker first.
      this.quiet = setTimeout(() => {
        this.due = true;
        void this.refresh();
      }, this.quietMs);
      this.quiet.unref?.();
    }
  }

  /**
   * Why auto-apply must not install `staged` at all (the owner's click still may): it failed before, it was installed
   * before and the owner (or a rollback) moved back from it, or a deploy holds the lock.
   */
  private history(staged: string): string | null {
    const current = this.deps.current ?? "development";
    if (failedReleases(this.deps.home).has(staged)) return `installing ${staged} failed earlier; use Restart to try again`;
    if (readState(this.deps.home).installed.includes(staged) || backupExists(this.base, staged))
      return `${staged} was installed before and Apollo is back on ${current}; use Restart to install it again`;
    if (existsSync(join(this.base, "deploy.lock"))) return "another install is in progress (deploy.lock is held)";
    return null;
  }

  /** What an install would cut off right now: chats and the phone line. */
  private async live(): Promise<string[]> {
    const out: string[] = [];
    const busy = this.deps.threads().filter((t) => t.status === "waiting_approval" || this.deps.busy(t));
    const ids = new Set(busy.map((t) => t.id));
    for (const t of busy) {
      // A busy subagent is covered by its busy parent's line.
      if (t.parentThreadId && ids.has(t.parentThreadId)) continue;
      out.push(`"${t.title}" is ${t.status === "waiting_approval" ? "waiting for you" : "working"}`);
    }
    out.push(...(await this.deps.guards().catch(() => ["a plugin that can hold an update back did not say whether it is busy"])));
    return out;
  }

  private async blockers(staged: string): Promise<string[]> {
    const h = this.history(staged);
    return [...(h ? [h] : []), ...(await this.live())];
  }

  private changed(): void {
    const s = this.status();
    const key = JSON.stringify(s);
    if (key === this.last) return;
    this.last = key;
    this.deps.emit(s);
  }

  /** Shows an error that happened outside a cutover this process started (the startup resume). */
  setError(message: string): void {
    this.error = message;
    this.changed();
  }

  /**
   * Starts the cutover now. `owner`: the owner's click; it may interrupt chats and the phone line and returns what it
   * cuts off. `auto`: only when nothing blocks. Never starts a second cutover.
   */
  async apply(by: "owner" | "auto"): Promise<{ ok: true; interrupted: string[] }> {
    if (this.applying) throw new RpcError("session_busy", "an update is already being installed");
    if (!this.deps.enabled || !this.deps.current) throw new RpcError("invalid_params", "nothing is staged");
    const candidate = scanStaged(this.deps.releasesDir, this.deps.stagingDir, this.deps.current);
    if (!candidate) {
      this.staged = null;
      this.changed();
      throw new RpcError("invalid_params", "nothing is staged");
    }
    this.applying = true; // synchronously, before any await: a concurrent click or quiet timer sees it
    try {
      const interrupted = by === "owner" ? await this.live() : [];
      if (by === "auto") {
        const blocked = await this.blockers(candidate);
        if (blocked.length) {
          this.applying = false;
          this.blockedBy = blocked;
          this.changed();
          return { ok: true, interrupted: [] };
        }
      }
      const threads = replyingThreads(this.deps.threads(), this.deps.busy).map((t) => t.id);
      const stamp = new Date(this.now()).toISOString();
      const logs = join(this.deps.home, "logs");
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      const base = join(logs, `core-update-${candidate}-${stamp.replace(/[-:.]/g, "")}`);
      this.exitFile = `${base}.exit`;
      writeMarker(this.deps.home, { release: candidate, from: this.deps.current, at: stamp, threads, exitFile: this.exitFile });
      this.staged = candidate;
      this.blockedBy = [];
      this.error = null;
      this.changed();
      this.deps.log?.(`installing ${candidate} (${by === "owner" ? "owner restart" : "all chats idle"})${interrupted.length ? `; interrupting: ${interrupted.join("; ")}` : ""}; log ${base}.log`);
      const { label } = await this.deps.launcher.launch({
        candidate,
        live: this.deps.current,
        script: join(this.deps.releasesDir, candidate, DEPLOY_SCRIPT),
        cwd: this.deps.stagingDir,
        log: `${base}.log`,
        exitFile: this.exitFile,
        stateFile: join(this.deps.home, STATE_FILE),
        node: this.deps.node ?? process.execPath,
        allowLive: by === "owner",
      });
      this.job = { label, at: this.now(), candidate };
      return { ok: true, interrupted };
    } catch (e) {
      this.applying = false;
      this.exitFile = null;
      this.job = null;
      dropMarker(this.deps.home);
      this.error = `Could not start installing ${candidate}: ${(e as Error).message}`;
      this.changed();
      throw e;
    }
  }

  /** The cutover ended without restarting this process: it was refused, blocked or failed before stopping the core. */
  private checkExit(): void {
    if (!this.applying || !this.exitFile) return;
    const code = readExitCode(this.exitFile);
    if (code === null) return; // not finished (or mid-write)
    const log = this.exitFile.replace(/\.exit$/, ".log");
    this.applying = false;
    this.exitFile = null;
    this.job = null;
    const candidate = readMarker(this.deps.home)?.release ?? this.staged;
    dropMarker(this.deps.home);
    if (code === 0) return; // the restart is coming (or happened to someone else's core); nothing to report here
    if (code === DEPLOY_BLOCKED) {
      // A reply started between our check and the deploy's preflight: not a failure; the next quiet period tries again.
      this.error = `Installing ${candidate} waited: the deploy preflight found a busy chat or phone setting. It tries again once everything is quiet. See ${log}`;
      return;
    }
    if (candidate) this.markFailed(candidate);
    this.error = `Installing ${candidate} stopped before restarting (exit ${code}). See ${log}`;
  }

  /** No `.exit` after WATCHDOG_MS: is the job gone (reset) or still running (report, keep waiting)? */
  private async watchdog(): Promise<void> {
    const job = this.job;
    const exitFile = this.exitFile;
    if (!this.applying || !job || !exitFile) return;
    const age = this.now() - job.at;
    if (age < WATCHDOG_MS) return;
    const loaded = await this.deps.launcher.loaded(job.label).catch(() => true);
    if (this.job !== job || readExitCode(exitFile) !== null) return; // settled meanwhile; checkExit handles it
    const log = exitFile.replace(/\.exit$/, ".log");
    const minutes = Math.round(age / 60_000);
    if (!loaded) {
      this.applying = false;
      this.exitFile = null;
      this.job = null;
      dropMarker(this.deps.home);
      this.markFailed(job.candidate);
      this.error = `Installing ${job.candidate} ended without recording an exit code (its update job is gone after ${minutes} min). See ${log}`;
      return;
    }
    if (age >= STUCK_MS) this.error = `Installing ${job.candidate} is still running after ${minutes} min (${job.label}). See ${log}`;
  }

  /** The restart marker never ends a cutover attempt that is still running; this marks shutdown for the resume. */
  onShutdown(): string | null {
    if (!this.applying) return null;
    const m = readMarker(this.deps.home);
    if (!m) return null;
    // A reply that started after the cutover began is cut off too: resume it as well.
    const late = replyingThreads(this.deps.threads(), this.deps.busy).map((t) => t.id);
    writeMarker(this.deps.home, { ...m, threads: [...new Set([...m.threads, ...late])] });
    return UPDATE_RESTART_ERROR;
  }

  failed(): string[] {
    return [...failedReleases(this.deps.home)];
  }

  markFailed(id: string): void {
    addToState(this.deps.home, "failed", id);
  }
}

// ---------- Wiring helpers for bin.ts ----------

/** Where the installed core lives and whether this process is it (not a dev checkout, canary or temp home). */
export function installLayout(repoRoot: string, home: string, current: string | null, env: NodeJS.ProcessEnv = process.env): { enabled: boolean; releasesDir: string; stagingDir: string } {
  const base = join(homedir(), "Library", "Application Support", "Apollo");
  const releasesDir = join(base, "releases");
  const stagingDir = join(homedir(), ".apollo-staging");
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const enabled =
    process.platform === "darwin" &&
    env.APOLLO_CORE_UPDATES !== "off" &&
    current !== null &&
    RELEASE_ID.test(current) &&
    real(repoRoot) === real(join(releasesDir, current)) &&
    real(home) === real(join(homedir(), ".apollo"));
  return { enabled, releasesDir, stagingDir };
}

/**
 * A `restart-guard` plugin's `activity` RPC as blocker reasons: `{blockers: string[]}`, worded by the plugin. No such
 * plugin running: nothing to cut off. A malformed or late answer throws, and the caller holds the update back.
 */
export async function restartBlockers(call: (() => Promise<unknown>) | null): Promise<string[]> {
  if (!call) return [];
  const r = (await Promise.race([call(), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000).unref())])) as { blockers?: unknown } | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.blockers)) throw new Error("no activity report");
  return r.blockers.filter((b): b is string => typeof b === "string" && b.trim() !== "").map((b) => b.trim());
}
