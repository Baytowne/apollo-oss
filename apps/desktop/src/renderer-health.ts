// Keeps the main window alive and its failures on record. A renderer that dies (out of memory, a GPU or V8 crash) left
// the window on its bare background colour with nothing on it and no record of why; now the window reloads itself
// (bounded, so a page that crashes on load cannot loop) and every crash, hang and page error is appended to
// <logs>/renderer.log, which the owner or an agent can read afterwards.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { WebContents } from "electron";

const MAX_LOG_BYTES = 1_000_000;
/** At most this many automatic reloads within `RELOAD_WINDOW_MS`; past it the window stays put and says so in the log. */
export const MAX_RELOADS = 3;
export const RELOAD_WINDOW_MS = 60_000;

/** Whether a crash at `now` may reload, given earlier automatic reloads (pruned in place to the window). */
export function mayReload(recent: number[], now: number, max = MAX_RELOADS, windowMs = RELOAD_WINDOW_MS): boolean {
  while (recent.length && now - recent[0]! > windowMs) recent.shift();
  if (recent.length >= max) return false;
  recent.push(now);
  return true;
}

/** One line per event, rotated at about 1 MB (one `.old` kept). Never throws: logging must not take the app down. */
export function appendLog(file: string, line: string, now = new Date()): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) renameSync(file, `${file}.old`);
    appendFileSync(file, `${now.toISOString()} ${line.replace(/\s+$/, "")}\n`, { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

/** Electron 35+ passes one event object to console-message; older versions passed (event, level, message, line, source). */
export function consoleError(args: unknown[]): string | null {
  const [ev, level, message, line, source] = args as [Record<string, unknown> | undefined, unknown, unknown, unknown, unknown];
  if (ev && typeof ev.message === "string") {
    if (ev.level !== "error" && ev.level !== 3) return null;
    return `${ev.message}${typeof ev.sourceId === "string" && ev.sourceId ? ` (${ev.sourceId}:${String(ev.lineNumber ?? "?")})` : ""}`;
  }
  if (level !== 3 || typeof message !== "string") return null;
  return `${message}${typeof source === "string" && source ? ` (${source}:${String(line ?? "?")})` : ""}`;
}

export function watchRenderer(contents: WebContents, file: string, log: (message: string) => void): void {
  const reloads: number[] = [];
  contents.on("render-process-gone", (_event, details) => {
    const what = `renderer gone: ${details.reason} (exit code ${details.exitCode})`;
    if (details.reason === "clean-exit") return appendLog(file, what);
    if (!mayReload(reloads, Date.now())) {
      appendLog(file, `${what}; not reloading: ${MAX_RELOADS} automatic reloads in the last minute`);
      log(`${what}; reload limit reached`);
      return;
    }
    appendLog(file, `${what}; reloading the window`);
    log(`${what}; reloading the window`);
    contents.reload();
  });
  contents.on("unresponsive", () => appendLog(file, "renderer unresponsive"));
  contents.on("responsive", () => appendLog(file, "renderer responsive again"));
  contents.on("preload-error", (_event, path, error) => appendLog(file, `preload ${path} failed: ${error.message}`));
  contents.on("console-message", (...args: unknown[]) => {
    const text = consoleError(args);
    if (text) appendLog(file, `page error: ${text.slice(0, 4000)}`);
  });
}
