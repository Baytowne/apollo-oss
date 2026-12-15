// Background app updates: asks the core which desktop bundle it serves, downloads a newer one over the authenticated
// RPC connection, verifies and installs it beside the others (see bundles.ts). Never restarts the app by itself; a
// web-only update (see inplace.ts) is applied in the open window when the renderer asks.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BAD, installBundle, isNewer, listInstalled, prune, validVersion } from "./bundles.js";
import type { ApplyMode } from "./inplace.js";

export interface UpdateManifest {
  version: string;
  sha256: string;
  size: number;
}

export interface BundleChunk {
  version: string;
  offset: number;
  size: number;
  dataBase64: string;
  done: boolean;
}

/** One connection to the core (or the signed release channel) for one check; closed afterwards. */
export interface UpdateSource {
  manifest(): Promise<UpdateManifest>;
  chunk(version: string, offset: number, limit: number): Promise<BundleChunk>;
  /**
   * A source that downloads to disk itself (the signed channel, channel.ts): fetches `m` into `<root>/<version>`, checks
   * it against the manifest and marks it VERIFIED. Used instead of `chunk` plus `install`.
   */
  fetch?(root: string, m: UpdateManifest, progress: (fraction: number) => void): Promise<void>;
  close(): void;
}

/**
 * Not a failure: why there is nothing to check right now ("sign in to get updates", "updates stale"). Shown as the
 * state's `notice`; an update that is already ready stays ready.
 */
export class UpdateNotice extends Error {}

/** How a ready update applies: in this window, by relaunching into a downloaded bundle, or by running its installer. */
export type UpdateApply = ApplyMode | "install";

export type UpdateStatus = "disabled" | "idle" | "checking" | "downloading" | "up-to-date" | "ready" | "error";

/** Mirrored in apps/web/src/settings.ts. */
export interface UpdateState {
  /** Where updates come from: the connected core (`desktop/update/*`) or the signed release channel. */
  source: "core" | "channel";
  /** The bundle whose web app the window shows ("bundled" for the installer's copy); after an in-place update, that one. */
  current: string;
  status: UpdateStatus;
  /** The version installed and waiting for a restart, or being downloaded. */
  available: string | null;
  /** 0..1 while downloading. */
  progress: number | null;
  lastCheckedAt: number | null;
  error: string | null;
  /** Why nothing could be checked, when that is not an error (see UpdateNotice). */
  notice: string | null;
  /**
   * How the ready update applies: "reload" loads its web app into this window (its main-process files equal the running
   * ones), "relaunch" restarts the app, "install" quits and runs the downloaded installer, then reopens. Null unless
   * status is "ready".
   */
  apply: UpdateApply | null;
}

export const CHECK_EVERY_MS = 30 * 60 * 1000;
export const CHUNK = 1024 * 1024;

export interface UpdaterOptions {
  /** Updates root; null disables updates (development, or an install without the loader). */
  root: string | null;
  current: string;
  /** Why updates are off, shown in Settings when root is null. */
  disabledReason?: string;
  /** Defaults to "core". */
  source?: "core" | "channel";
  connect: () => Promise<UpdateSource>;
  onChange?: (state: UpdateState) => void;
  install?: typeof installBundle;
  /** How an installed version would apply; defaults to "relaunch". */
  applyMode?: (version: string) => UpdateApply;
  /** Versions prune must keep besides the current and new ones: the bundle whose main process runs. */
  protect?: () => string[];
  now?: () => number;
  log?: (message: string) => void;
}

export class Updater {
  private state: UpdateState;
  private running: Promise<UpdateState> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: string;

  constructor(private readonly opts: UpdaterOptions) {
    this.current = opts.current;
    this.state = {
      source: opts.source ?? "core",
      current: opts.current,
      status: opts.root === null ? "disabled" : "idle",
      available: null,
      progress: null,
      lastCheckedAt: null,
      error: opts.root === null ? (opts.disabledReason ?? "updates are off") : null,
      notice: null,
      apply: null,
    };
  }

  /** The window now shows `version` (an in-place update finished): it is current, and nothing is pending. */
  adopt(version: string): void {
    this.current = version;
    this.set({ current: version, status: "up-to-date", available: null, progress: null, error: null, notice: null, apply: null });
  }

  private modeOf(version: string): UpdateApply {
    try {
      return this.opts.applyMode?.(version) ?? "relaunch";
    } catch (e) {
      this.opts.log?.(`could not compare ${version} with the running app: ${(e as Error).message}`);
      return "relaunch";
    }
  }

  get(): UpdateState {
    return { ...this.state };
  }

  /** Checks now and on every interval; the first check runs immediately. */
  start(everyMs = CHECK_EVERY_MS): void {
    if (this.opts.root === null || this.timer !== null) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check at a time: a second caller shares the one in flight. */
  check(): Promise<UpdateState> {
    if (this.opts.root === null) return Promise.resolve(this.get());
    return (this.running ??= this.run(this.opts.root).finally(() => (this.running = null)));
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.opts.onChange?.(this.get());
  }

  private async run(root: string): Promise<UpdateState> {
    const now = this.opts.now ?? Date.now;
    const prev = this.state;
    this.set({ status: "checking", error: null, progress: null, apply: null });
    let source: UpdateSource | null = null;
    try {
      source = await this.opts.connect();
      const m = await source.manifest();
      if (!validVersion(m.version) || !/^[0-9a-f]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.size) || m.size <= 0) {
        throw new Error("the core sent an invalid update manifest");
      }
      if (!isNewer(m.version, this.current)) {
        this.set({ status: "up-to-date", available: null, lastCheckedAt: now(), notice: null });
        return this.get();
      }
      if (existsSync(join(root, m.version, BAD))) {
        throw new Error(`${m.version} failed to start before; staying on ${this.current}`);
      }
      const installed = listInstalled(root).find((b) => b.version === m.version);
      if (installed && installed.sha256 === m.sha256) {
        this.set({ status: "ready", available: m.version, lastCheckedAt: now(), notice: null, apply: this.modeOf(m.version) });
        return this.get();
      }
      this.set({ status: "downloading", available: m.version, progress: 0 });
      if (source.fetch) {
        await source.fetch(root, m, (progress) => this.set({ progress }));
      } else {
        const bytes = await this.download(source, m);
        await (this.opts.install ?? installBundle)(root, m, bytes);
      }
      try {
        prune(root, [this.current, m.version, ...(this.opts.protect?.() ?? [])]);
      } catch (e) {
        this.opts.log?.(`could not prune old updates: ${(e as Error).message}`);
      }
      const apply = this.modeOf(m.version);
      this.opts.log?.(`update ${m.version} installed; ready to ${apply}`);
      this.set({ status: "ready", available: m.version, progress: null, lastCheckedAt: now(), notice: null, apply });
    } catch (e) {
      const error = (e as Error).message;
      if (e instanceof UpdateNotice) {
        this.opts.log?.(`update check: ${error}`);
        if (prev.status === "ready") this.set({ status: "ready", available: prev.available, progress: null, lastCheckedAt: now(), error: null, notice: error, apply: prev.apply });
        else this.set({ status: "idle", available: null, progress: null, lastCheckedAt: now(), error: null, notice: error });
        return this.get();
      }
      this.opts.log?.(`update check failed: ${error}`);
      // A failed later check does not hide an update that is already installed.
      if (prev.status === "ready") this.set({ status: "ready", available: prev.available, progress: null, lastCheckedAt: now(), error, apply: prev.apply });
      else this.set({ status: "error", available: null, progress: null, lastCheckedAt: now(), error, notice: null });
    } finally {
      source?.close();
    }
    return this.get();
  }

  private async download(source: UpdateSource, m: UpdateManifest): Promise<Buffer> {
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const c = await source.chunk(m.version, offset, CHUNK);
      if (c.version !== m.version || c.offset !== offset || c.size !== m.size) throw new Error("the core changed the update mid-download");
      const bytes = Buffer.from(c.dataBase64, "base64");
      offset += bytes.length;
      if (offset > m.size) throw new Error("the update is larger than its manifest says");
      parts.push(bytes);
      this.set({ progress: offset / m.size });
      if (c.done) break;
      if (bytes.length === 0) throw new Error("the core sent an empty chunk before the end");
    }
    return Buffer.concat(parts);
  }
}

interface RpcReply {
  id?: unknown;
  result?: unknown;
  error?: { message?: string };
}

/**
 * A JSON-RPC connection to the core with the desktop's own credential (the sign-in token, else the saved token),
 * the same one the window's `hello` uses. Uses the WebSocket global of Electron's Node.
 */
export async function rpcSource(coreUrl: string, token: string | null, timeoutMs = 60_000): Promise<UpdateSource> {
  const ws = new WebSocket(coreUrl);
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let next = 0;
  const failAll = (e: Error) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    pending.clear();
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`could not reach ${coreUrl}`)), timeoutMs);
    ws.addEventListener("open", () => (clearTimeout(timer), resolve()), { once: true });
    ws.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`could not reach ${coreUrl}`))), { once: true });
  });
  ws.addEventListener("message", (ev) => {
    let m: RpcReply;
    try {
      m = JSON.parse(String(ev.data)) as RpcReply;
    } catch {
      return;
    }
    if (typeof m.id !== "number") return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(m.error.message ?? "core error"));
    else p.resolve(m.result);
  });
  ws.addEventListener("close", () => failAll(new Error("the core closed the connection")));
  const call = <T>(method: string, params: unknown) =>
    new Promise<T>((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  try {
    await call("hello", { protocolVersion: 1, ...(token ? { token } : {}) });
  } catch (e) {
    ws.close();
    throw e;
  }
  return {
    manifest: () => call<UpdateManifest>("desktop/update/manifest", {}),
    chunk: (version, offset, limit) => call<BundleChunk>("desktop/update/bundle", { version, offset, limit }),
    close: () => ws.close(),
  };
}
