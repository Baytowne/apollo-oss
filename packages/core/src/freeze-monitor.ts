// Notices when the core's main thread stops running. While it is stuck nothing in it can look around, so a worker
// thread watches a shared heartbeat, records the machine's state and a stack sample during the freeze, and the main
// thread logs what the stall cost once it runs again. Diagnosis only: nothing here stops or changes any work.
import { mkdirSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

const TICK_MS = 250;
const DEFAULT_THRESHOLD_MS = 5_000;
/** One snapshot per this long at most, and only this many kept (each is a text file plus its stack sample). */
const SNAPSHOT_COOLDOWN_MS = 5 * 60_000;
const SNAPSHOTS_KEPT = 24;

export interface Stall {
  stalledMs: number;
  cpuMs: number;
  gcMs: number;
  majorFaults: number;
  /** How late the watcher thread itself ran during the stall: large means the whole process or machine was stuck. */
  watcherLagMs: number;
}

/** Tells apart the three causes the numbers can separate. */
export function stallCause(s: Stall): string {
  if (s.gcMs >= s.stalledMs / 2) return "garbage collection";
  if (s.cpuMs >= s.stalledMs / 2) return "the core itself was busy";
  if (s.watcherLagMs >= s.stalledMs / 2) return "the whole process was stuck, most likely on memory or disk";
  if (s.majorFaults >= 100) return "waiting on memory read back from disk";
  return "the main thread was blocked, not running";
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

// CommonJS and self-contained, so it needs no file of its own next to the build output.
const WATCHER = String.raw`
const { workerData: { beat, dir, pid, thresholdMs, cooldownMs, kept, inspect } } = require("node:worker_threads");
const { execFile } = require("node:child_process");
const { readdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const os = require("node:os");
const view = new Int32Array(beat);
const run = (cmd, args) => new Promise((done) => execFile(cmd, args, { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, out) =>
  done("$ " + cmd + " " + args.join(" ") + "\n" + (out || "") + (err ? "[failed: " + err.message + "]\n" : "") + "\n")));
async function snapshot(stalledMs) {
  const name = "freeze-" + new Date().toISOString().replace(/[:.]/g, "-");
  const head = "main thread silent for " + Math.round(stalledMs) + " ms when this was taken\nfree " + os.freemem() + " of " + os.totalmem() + " bytes, load " + os.loadavg().join(" ") + "\n\n";
  const parts = inspect && process.platform === "darwin" ? await Promise.all([
    run("ps", ["-M", "-p", String(pid)]),
    run("sysctl", ["-n", "vm.swapusage"]),
    run("memory_pressure", ["-Q"]),
    run("vm_stat", []),
    run("top", ["-l", "1", "-o", "mem", "-n", "14", "-stats", "pid,command,mem,cmprs,cpu,state"]),
    run("sample", [String(pid), "2", "-mayDie", "-file", join(dir, name + ".sample.txt")]),
  ]) : [];
  writeFileSync(join(dir, name + ".txt"), head + parts.join(""), { mode: 0o600 });
  const old = readdirSync(dir).filter((f) => f.startsWith("freeze-") && f.endsWith(".txt") && !f.endsWith(".sample.txt")).sort().slice(0, -kept);
  for (const f of old) for (const g of [f, f.replace(/\.txt$/, ".sample.txt")]) rmSync(join(dir, g), { force: true });
}
let seen = Atomics.load(view, 0), changed = performance.now(), tick = changed, taken = false, lastTaken = -Infinity;
setInterval(() => {
  const now = performance.now();
  Atomics.add(view, 1, Math.max(0, Math.round(now - tick - 1000))); // running total, so a reader can take a difference
  tick = now;
  const current = Atomics.load(view, 0);
  if (current !== seen) { seen = current; changed = now; taken = false; return; }
  if (taken || now - changed < thresholdMs || now - lastTaken < cooldownMs) return;
  taken = true;
  lastTaken = now;
  snapshot(now - changed).catch((e) => console.error("[apollo:core] freeze snapshot failed: " + e.message));
}, 1000);
`;

export function startFreezeMonitor(opts: { dir: string; log: (message: string) => void; thresholdMs?: number; cooldownMs?: number; inspect?: boolean }): () => void {
  const thresholdMs = opts.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const beat = new SharedArrayBuffer(8);
  const view = new Int32Array(beat);
  const worker = new Worker(WATCHER, {
    eval: true,
    workerData: { beat, dir: opts.dir, pid: process.pid, thresholdMs, cooldownMs: opts.cooldownMs ?? SNAPSHOT_COOLDOWN_MS, kept: SNAPSHOTS_KEPT, inspect: opts.inspect ?? true },
    resourceLimits: { maxOldGenerationSizeMb: 32 },
  });
  // A broken watcher costs the snapshots, never the core; the main thread's own log line keeps working.
  worker.on("error", (e) => opts.log(`freeze watcher stopped: ${e.message}`));
  worker.unref();
  let gcTotal = 0;
  const gc = new PerformanceObserver((list) => { for (const entry of list.getEntries()) gcTotal += entry.duration; });
  gc.observe({ entryTypes: ["gc"] });
  let last = process.hrtime.bigint();
  let usage = process.resourceUsage();
  let gcAtTick = 0;
  let lagAtTick = 0;
  const timer = setInterval(() => {
    Atomics.add(view, 0, 1);
    const at = process.hrtime.bigint();
    const stalledMs = Number(at - last) / 1e6;
    const now = process.resourceUsage();
    if (stalledMs >= thresholdMs) {
      const before = usage;
      const gcBefore = gcAtTick;
      const lagBefore = lagAtTick;
      // GC entries arrive just after the stall ends, and the watcher writes its lag about once a second.
      setTimeout(() => {
        const stall: Stall = {
          stalledMs,
          cpuMs: (now.userCPUTime - before.userCPUTime + now.systemCPUTime - before.systemCPUTime) / 1000,
          gcMs: gcTotal - gcBefore,
          majorFaults: now.majorPageFault - before.majorPageFault,
          watcherLagMs: Atomics.load(view, 1) - lagBefore,
        };
        const memory = process.memoryUsage();
        opts.log(`freeze: main thread stalled ${seconds(stalledMs)} (${stallCause(stall)}; cpu ${seconds(stall.cpuMs)}, gc ${seconds(stall.gcMs)}, ${stall.majorFaults} major page faults, watcher ${seconds(stall.watcherLagMs)} late, rss ${megabytes(memory.rss)}, heap ${megabytes(memory.heapUsed)}, free ${megabytes(freemem())} of ${megabytes(totalmem())}); snapshots in ${opts.dir}`);
      }, 1100).unref();
    }
    last = at;
    usage = now;
    gcAtTick = gcTotal;
    lagAtTick = Atomics.load(view, 1);
  }, TICK_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    gc.disconnect();
    void worker.terminate();
  };
}
