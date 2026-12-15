// In-place (web-only) updates: when a newer bundle's main-process code is byte-identical to the running one, the main
// process stays and the window just loads the new bundle's apps/web/dist/index.html. Node builtins and ./bundles.js only.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { GOOD, startTrial, TRIAL_MS } from "./bundles.js";

/** How a ready update is applied: the window loads the new web root ("reload"), or the whole app restarts ("relaunch"). */
export type ApplyMode = "reload" | "relaunch";

/**
 * What the main and preload processes load from a bundle: every compiled file of apps/desktop/dist (main.js, preload.js
 * and the modules they require; source maps, declarations and tests excluded) and the one package main imports, jose.
 */
export const MAIN_TREES = ["apps/desktop/dist", "node_modules/jose"];
const SKIP = /(\.map|\.d\.ts|\.tsbuildinfo)$/;

function walk(dir: string, top: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      // Tests ship beside the build output but are never loaded by the app.
      if (dir === top && name === "test") continue;
      walk(path, top, out);
    } else if (!SKIP.test(name)) out.push(path);
  }
}

/** sha256 over every main-process file's path and contents. A missing tree counts as empty, so only a match is equal. */
export function mainFingerprint(appRoot: string): string {
  const h = createHash("sha256");
  for (const tree of MAIN_TREES) {
    const top = join(appRoot, tree);
    const files: string[] = [];
    if (existsSync(top)) walk(top, top, files);
    h.update(`tree ${tree} ${files.length}\n`);
    for (const f of files) {
      const rel = relative(appRoot, f).split(sep).join("/");
      h.update(`${rel}\0${createHash("sha256").update(readFileSync(f)).digest("hex")}\n`);
    }
  }
  return h.digest("hex");
}

const cache = new Map<string, string>();
/** Fingerprints are cached per directory: a verified bundle never changes in place (installBundle refuses to). */
function fingerprintOf(dir: string): string {
  let fp = cache.get(dir);
  if (fp === undefined) cache.set(dir, (fp = mainFingerprint(dir)));
  return fp;
}

/**
 * "reload" when the bundle's main-process files equal those of the code running now (`runningDir`) and the running
 * bundle has finished its own first start (else the loader is still judging it by its window); otherwise "relaunch".
 */
export function applyMode(runningDir: string, bundleDir: string, runningIsTrial = false): ApplyMode {
  if (runningIsTrial) return "relaunch";
  try {
    return fingerprintOf(runningDir) === fingerprintOf(bundleDir) ? "reload" : "relaunch";
  } catch {
    return "relaunch";
  }
}

/** The running bundle is still on its first start: a downloaded bundle without GOOD. The installer's copy never is. */
export function runningOnTrial(runningDir: string, version: string): boolean {
  return version !== "bundled" && !existsSync(join(runningDir, GOOD));
}

/** The web app's sessionStorage key for drafts saved across a reload (apps/web/src/views/drafts.ts RELOAD_KEY). */
export const RELOAD_KEY = "apollo.reloadState.v1";

export const webIndexOf = (appRoot: string) => join(appRoot, "apps/web/dist/index.html");

/** The part of a BrowserWindow the swap needs; Electron's loadFile resolves on did-finish-load, rejects on a failed load. */
export interface WebHost {
  loadFile(path: string): Promise<void>;
  /** The window was closed: a load it cut short says nothing about the bundle, and the window must not be touched. */
  isDestroyed(): boolean;
}

export interface InPlaceOptions {
  host: WebHost;
  bundle: { version: string; dir: string };
  /** The web root shown now, loaded back if the new one fails. */
  previousIndex: string;
  /** Called before each load with the index about to show, so the main process trusts that page's IPC. */
  onWebRoot?: (index: string) => void;
  /**
   * Called once the swap is settled and a page is showing: the new one marked good, or the previous one loaded back.
   * That page has restored the drafts saved before the swap, so the main process clears the snapshot now.
   */
  onSettled?: () => void;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export type InPlaceResult = { ok: true; version: string } | { ok: false; reason: string; abandoned?: true };

/**
 * Loads the bundle's web app into the existing window under the bundle trial: TRIAL is written first (a crash mid-swap
 * leaves it for the next launch to mark bad), a finished load marks it GOOD; a failed load or the timeout marks it BAD
 * and loads the previous web root back. The next launch picks a good swap through the loader's normal newest-good
 * selection. If the window is closed meanwhile the swap is abandoned: TRIAL removed, no BAD, the window left alone.
 */
export async function applyInPlace(o: InPlaceOptions): Promise<InPlaceResult> {
  const index = webIndexOf(o.bundle.dir);
  let resolve!: (r: InPlaceResult) => void;
  const promise = new Promise<InPlaceResult>((r) => (resolve = r));
  const settled = () => {
    try {
      o.onSettled?.();
    } catch (e) {
      o.log?.(`could not finish the in-place update: ${(e as Error).message}`);
    }
  };
  const abandon = {
    when: () => o.host.isDestroyed(),
    then: () => {
      o.log?.(`in-place update ${o.bundle.version} abandoned: the window was closed`);
      // No page shows; a window opened later loads the web root that was last known good.
      o.onWebRoot?.(o.previousIndex);
      resolve({ ok: false, reason: "the window was closed", abandoned: true });
    },
  };
  const trial = startTrial({ version: o.bundle.version, dir: o.bundle.dir, trial: true }, (reason) => {
    o.log?.(`in-place update ${o.bundle.version} failed: ${reason}; back to the previous web app`);
    o.onWebRoot?.(o.previousIndex);
    resolve({ ok: false, reason });
    const lost = (e: Error) => o.log?.(`could not load the previous web app back: ${e.message}`);
    try {
      if (o.host.isDestroyed()) return;
      o.host.loadFile(o.previousIndex).then(settled, lost);
    } catch (e) {
      lost(e as Error);
    }
  }, o.timeoutMs ?? TRIAL_MS, abandon);
  o.onWebRoot?.(index);
  const loaded = () => {
    if (!trial.loaded()) return;
    o.log?.(`in-place update ${o.bundle.version} loaded; marked good`);
    settled();
    resolve({ ok: true, version: o.bundle.version });
  };
  try {
    o.host.loadFile(index).then(loaded, (e: Error) => trial.failed(`the window failed to load (${e.message})`));
  } catch (e) {
    trial.failed(`the window failed to load (${(e as Error).message})`);
  }
  return promise;
}
