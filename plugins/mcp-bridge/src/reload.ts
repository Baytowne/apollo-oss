// Live reload of the MCP config file: a watch on its directory (so editors' atomic renames count) debounced into one
// re-read, plus a cheap stat poll for filesystems where watching misses events. A good file is diffed into the bridge
// by server name; a malformed or unreadable one keeps the last good servers and is reported until a good file arrives.
// A file that vanishes after a good read (an editor deleting and rewriting it) keeps the servers until a re-check
// RELOAD_MISSING_GRACE_MS later still finds it missing; only then does it mean "no servers". Missing at startup is none.
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { readConfigFile, rpcList, type McpBridge, type McpConfigChanges, type McpListResult } from "./mcp.js";

export const RELOAD_DEBOUNCE_MS = 300;
export const RELOAD_POLL_MS = 5_000;
export const RELOAD_MISSING_GRACE_MS = 2_000;

export interface McpConfigReloaderOptions {
  debounceMs?: number;
  pollMs?: number;
  missingGraceMs?: number;
  log?(level: "info" | "warn" | "error", message: string): void;
}

export class McpConfigReloader {
  /** What `list` reports: the config file and its current read error (null once a good file is applied). */
  readonly config: { path: string; error: string | null };
  private watcher: FSWatcher | null = null;
  private poller: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private seen: string;
  /** A good file has been applied since the last "no servers": a vanished file is first given a grace re-check. */
  private hadGoodFile: boolean;
  /** When the file was first found missing after a good read, and the re-check that confirms it. */
  private missingSince: number | null = null;
  private recheck: NodeJS.Timeout | null = null;

  constructor(
    private readonly bridge: McpBridge,
    path: string,
    initialError: string | null,
    private readonly opts: McpConfigReloaderOptions = {},
  ) {
    this.config = { path, error: initialError };
    this.seen = this.signature();
    this.hadGoodFile = initialError === null && existsSync(path);
  }

  start(): this {
    this.watchDir();
    this.poller = setInterval(() => this.poll(), this.opts.pollMs ?? RELOAD_POLL_MS);
    this.poller.unref();
    return this;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.recheck) clearTimeout(this.recheck);
    this.recheck = null;
    if (this.poller) clearInterval(this.poller);
    this.watcher?.close();
    this.timer = this.poller = this.watcher = null;
  }

  /** Re-reads the file now. Returns the applied changes, or null when the file was rejected (old servers kept). */
  reload(): McpConfigChanges | null {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Taken before reading, so a write landing during the read is still seen by the next poll.
    this.seen = this.signature();
    const file = readConfigFile(this.config.path);
    if (file.missing && this.hadGoodFile && this.missingGrace()) return null;
    if (!file.missing) this.clearMissing();
    if (file.error) {
      if (file.error !== this.config.error) this.opts.log?.("error", `${file.error}; keeping the last good MCP servers`);
      this.config.error = file.error;
      return null;
    }
    if (this.config.error) this.opts.log?.("info", `MCP config ${this.config.path} is valid again`);
    this.config.error = null;
    this.clearMissing();
    this.hadGoodFile = !file.missing;
    const changes = this.bridge.update(file.servers);
    const parts = (["added", "removed", "changed"] as const).filter((k) => changes[k].length).map((k) => `${k} ${changes[k].join(", ")}`);
    if (parts.length) this.opts.log?.("info", `MCP config reloaded: ${parts.join("; ")}`);
    return changes;
  }

  /**
   * The file is missing after a good read. True (keep the servers) until it has stayed missing for the grace period;
   * the first miss arms a re-check, and a later event or poll within the grace keeps waiting for it.
   */
  private missingGrace(): boolean {
    const grace = this.opts.missingGraceMs ?? RELOAD_MISSING_GRACE_MS;
    if (this.missingSince === null) {
      this.missingSince = Date.now();
      this.opts.log?.("warn", `MCP config ${this.config.path} is missing; keeping the last good MCP servers while it is re-checked`);
    }
    if (Date.now() - this.missingSince >= grace) return false;
    if (!this.recheck) {
      this.recheck = setTimeout(() => {
        this.recheck = null;
        this.reload();
      }, grace - (Date.now() - this.missingSince));
      this.recheck.unref();
    }
    return true;
  }

  private clearMissing(): void {
    if (this.recheck) clearTimeout(this.recheck);
    this.recheck = null;
    this.missingSince = null;
  }

  /** Coalesces a burst of events (editors often write, rename and chmod) into one re-read. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reload(), this.opts.debounceMs ?? RELOAD_DEBOUNCE_MS);
    this.timer.unref();
  }

  private signature(): string {
    try {
      const st = statSync(this.config.path);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (e) {
      return `missing:${(e as NodeJS.ErrnoException).code ?? "?"}`;
    }
  }

  private poll(): void {
    if (!this.watcher) this.watchDir();
    const sig = this.signature();
    if (sig === this.seen) return;
    this.seen = sig;
    this.schedule();
  }

  /** Watches the directory, not the file: an atomic rename replaces the file a file watch would be holding. */
  private watchDir(): void {
    const name = basename(this.config.path);
    try {
      this.watcher = watch(dirname(this.config.path), { persistent: false }, (_event, file) => {
        if (!file || file === name) this.schedule();
      });
    } catch {
      this.watcher = null; // directory missing for now: the poll re-arms the watch once it exists
      return;
    }
    this.watcher.on("error", () => {
      this.watcher?.close();
      this.watcher = null;
    });
  }
}

/** Owner RPC `reload`: re-reads the config now and answers like `list` (`params.refresh` also rediscovers tools). */
export function rpcReload(bridge: McpBridge, reloader: McpConfigReloader, params: unknown): Promise<McpListResult> {
  reloader.reload();
  return rpcList(bridge, reloader.config, params);
}
