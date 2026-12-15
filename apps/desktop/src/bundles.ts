// Downloaded app bundles under <updates root>/<version>/, shared by the stable loader and the updater.
// Node builtins only: the installed loader requires this file and never gets updated itself.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Marker files inside a bundle directory. */
export const VERIFIED = "VERIFIED"; // holds the archive's sha256; written last, after the rename
export const TRIAL = "TRIAL"; // first start under way; holds the starting pid
export const GOOD = "GOOD"; // a window finished loading from this bundle
export const BAD = "BAD"; // failed to load; never selected or downloaded again

/** The version a launch without a downloaded bundle runs: the copy the installer put in resources\app. */
export const BUNDLED = "bundled";
/** Files a bundle must contain to be loadable; the main process imports jose. */
export const REQUIRED = ["apps/desktop/dist/main.js", "apps/desktop/dist/preload.js", "apps/web/dist/index.html", "node_modules/jose/package.json"];
/** Good bundles kept on disk: the newest and the one before it to fall back to. */
export const KEEP = 2;
const TMP = ".tmp-";
const STALE_TMP_MS = 60 * 60 * 1000;
const STAMP = /^(\d{8}T\d{6})/;

/** A version names a directory, so it is a single safe path segment. */
export function validVersion(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v) && v !== BUNDLED;
}

/**
 * Is `remote` an update over `current`? Release ids start with a UTC stamp (20261012T174321-consumer) and compare by it,
 * so a rolled-back core never downgrades the app; any other differing id (dev builds, the bundled copy) counts as newer,
 * because the core is the source of truth.
 */
export function isNewer(remote: string, current: string): boolean {
  if (remote === current) return false;
  const a = STAMP.exec(remote)?.[1];
  const b = STAMP.exec(current)?.[1];
  if (a !== undefined && b !== undefined) return a > b || (a === b && remote > current);
  return true;
}

/** Where downloaded bundles live: %LOCALAPPDATA%\Apollo\app-updates on Windows, beside the desktop profile elsewhere. */
export function updatesRoot(env: NodeJS.ProcessEnv, platform: string, appData: string): string {
  if (env.APOLLO_UPDATES_DIR) return env.APOLLO_UPDATES_DIR;
  if (platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "Apollo", "app-updates");
  return join(appData, "@apollo", "desktop", "app-updates");
}

const has = (dir: string, marker: string) => existsSync(join(dir, marker));
const read = (file: string) => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

/** Writes a marker atomically (temp file + rename), so a reader never sees half of it. */
export function writeMarker(dir: string, marker: string, body: string): void {
  const tmp = join(dir, `${marker}.${process.pid}.tmp`);
  writeFileSync(tmp, body);
  renameSync(tmp, join(dir, marker));
}

export function markBad(dir: string, reason: string): void {
  try {
    writeMarker(dir, BAD, reason);
  } catch {
    // The directory may already be gone; nothing else to record.
  }
}

/** Another live process is already running this bundle's first start (a second instance must not judge it). */
export function trialOwnedElsewhere(dir: string): boolean {
  const pid = Number(read(join(dir, TRIAL)));
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid);
}

export function markGood(dir: string): void {
  writeMarker(dir, GOOD, new Date().toISOString());
  rmSync(join(dir, TRIAL), { force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface InstalledBundle {
  version: string;
  dir: string;
  sha256: string;
  /** VERIFIED's mtime: install order, newest first. */
  installedAt: number;
  good: boolean;
  bad: boolean;
}

/** Bundles that finished installing (have VERIFIED), newest install first. Half-written or foreign directories are ignored. */
export function listInstalled(root: string): InstalledBundle[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: InstalledBundle[] = [];
  for (const version of names) {
    if (!validVersion(version)) continue;
    const dir = join(root, version);
    const sha256 = read(join(dir, VERIFIED));
    if (sha256 === null) continue;
    out.push({ version, dir, sha256, installedAt: statSync(join(dir, VERIFIED)).mtimeMs, good: has(dir, GOOD), bad: has(dir, BAD) });
  }
  return out.sort((a, b) => b.installedAt - a.installedAt || (a.version < b.version ? 1 : -1));
}

/**
 * The bundle to run: the newest verified one that is not bad. One whose first start never finished (TRIAL left by a
 * process that is gone, no GOOD) is marked bad and skipped. Null means run the bundled copy.
 */
export function selectBundle(root: string): InstalledBundle | null {
  for (const b of listInstalled(root)) {
    if (b.bad) continue;
    if (!b.good && has(b.dir, TRIAL) && !trialOwnedElsewhere(b.dir)) {
      markBad(b.dir, "its first start did not finish loading");
      continue;
    }
    if (REQUIRED.some((f) => !existsSync(join(b.dir, f)))) {
      markBad(b.dir, "files are missing");
      continue;
    }
    return b;
  }
  return null;
}

/**
 * Keeps the newest KEEP good-or-untried bundles plus `protect` (the running one) and deletes the rest. A bad bundle
 * keeps only its BAD marker, so the updater never downloads that version again. Stale temp dirs and dirs with no
 * VERIFIED (an install that died before finishing) go too.
 */
export function prune(root: string, protect: string[] = [], keep = KEEP): string[] {
  const removed: string[] = [];
  const installed = listInstalled(root);
  const usable = installed.filter((b) => !b.bad).map((b) => b.version);
  const kept = new Set([...usable.slice(0, keep), ...protect]);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    const dir = join(root, name);
    if (name.startsWith(TMP)) {
      if (Date.now() - statSync(dir).mtimeMs > STALE_TMP_MS) {
        rmSync(dir, { recursive: true, force: true });
        removed.push(name);
      }
      continue;
    }
    if (!validVersion(name) || kept.has(name)) continue;
    if (has(dir, BAD)) {
      // Keep only the marker.
      for (const entry of readdirSync(dir)) if (entry !== BAD) rmSync(join(dir, entry), { recursive: true, force: true });
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** Windows 10+ ships bsdtar as System32\tar.exe; prefer it over any other tar on PATH. */
export function tarCommand(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (platform === "win32") {
    const system = join(env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    if (existsSync(system)) return system;
  }
  return "tar";
}

const unpack = (tar: string, archive: string, into: string) =>
  new Promise<void>((resolve, reject) =>
    execFile(tar, ["-xzf", archive, "-C", into], { windowsHide: true, timeout: 120_000 }, (err, _out, stderr) =>
      err ? reject(new Error(`unpack failed: ${String(stderr).trim() || err.message}`)) : resolve(),
    ),
  );

/**
 * Verifies `bytes` against the manifest, unpacks into a temp dir, checks the required files, renames it to
 * <root>/<version> and only then writes VERIFIED. Any failure leaves nothing a loader would pick.
 */
export async function installBundle(
  root: string,
  m: { version: string; sha256: string; size: number },
  bytes: Buffer,
  tar: string = tarCommand(),
): Promise<string> {
  if (!validVersion(m.version)) throw new Error(`invalid version ${JSON.stringify(m.version)}`);
  if (bytes.length !== m.size) throw new Error(`size mismatch: got ${bytes.length} bytes, expected ${m.size}`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== m.sha256) throw new Error("sha256 mismatch");
  mkdirSync(root, { recursive: true });
  const tmp = join(root, `${TMP}${m.version}-${randomBytes(4).toString("hex")}`);
  const archive = `${tmp}.tar.gz`;
  const target = join(root, m.version);
  try {
    writeFileSync(archive, bytes);
    mkdirSync(tmp);
    await unpack(tar, archive, tmp);
    const missing = REQUIRED.filter((f) => !existsSync(join(tmp, f)));
    if (missing.length > 0) throw new Error(`bundle is missing ${missing.join(", ")}`);
    // A same-named directory without VERIFIED is a leftover the loader already ignores.
    if (existsSync(target)) {
      if (has(target, BAD)) throw new Error(`${m.version} is marked bad`);
      const installed = read(join(target, VERIFIED));
      if (installed === sha256) return target;
      // Never replace a verified bundle in place: it may be the one running.
      if (installed !== null) throw new Error(`${m.version} is already installed with different contents`);
      rmSync(target, { recursive: true, force: true });
    }
    renameSync(tmp, target);
    writeMarker(target, VERIFIED, sha256);
    return target;
  } finally {
    rmSync(archive, { force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface LaunchPlan {
  version: string;
  /** The app root to load: holds apps/desktop/dist/main.js and apps/web/dist. */
  dir: string;
  /** First start of this bundle: it must finish loading a window or it is marked bad. */
  trial: boolean;
}

/** What the loader runs: the newest verified bundle not marked bad, else the bundled copy. */
export function planLaunch(root: string, bundledDir: string): LaunchPlan {
  const pick = selectBundle(root);
  if (pick === null) return { version: BUNDLED, dir: bundledDir, trial: false };
  return { version: pick.version, dir: pick.dir, trial: !pick.good && !trialOwnedElsewhere(pick.dir) };
}

/** First run is judged within this long: the window must have finished loading. */
export const TRIAL_MS = 30_000;

/**
 * Watches a bundle's first start. `loaded()` marks it good; `failed()` or the timeout marks it bad and calls `onBad`
 * (the loader relaunches, which falls back to the previous good bundle or the bundled copy). Settles once.
 */
export function startTrial(
  plan: LaunchPlan,
  onBad: (reason: string) => void,
  timeoutMs = TRIAL_MS,
  /** When this holds at failure time (the window was closed), the trial is dropped instead: TRIAL removed, no BAD. */
  abandon?: { when: () => boolean; then: () => void },
) {
  let settled = !plan.trial;
  if (plan.trial) writeMarker(plan.dir, TRIAL, String(process.pid));
  const fail = (reason: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (abandon?.when()) {
      // Nothing was judged: the bundle stays untried for the next launch's own trial.
      rmSync(join(plan.dir, TRIAL), { force: true });
      abandon.then();
      return;
    }
    markBad(plan.dir, reason);
    onBad(reason);
  };
  const timer = plan.trial ? setTimeout(() => fail(`the window did not finish loading within ${Math.round(timeoutMs / 1000)}s`), timeoutMs) : undefined;
  return {
    loaded(): boolean {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      markGood(plan.dir);
      return true;
    },
    failed: fail,
  };
}
