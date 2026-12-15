import { Cancelled, type Session } from "./session.js";

export interface RegistryOptions {
  /** A server unused this long is shut down. */
  idleMs: number;
  /** Most servers running at once; starting another shuts down the least recently used idle one. */
  maxServers: number;
  now?: () => number;
}

interface Entry {
  key: string;
  starting: Promise<Session>;
  session: Session | null;
  busy: number;
  lastUsed: number;
  startedAt: number;
  startMs: number | null;
  timer: NodeJS.Timeout | null;
}

/** What one call did: whether it started the server, and how long that took. */
export interface Use<T> {
  value: T;
  session: Session;
  startedMs: number | null;
}

/** Resolves when `signal` aborts, as a rejection; the shared work it races keeps going for other callers. */
const abortable = <T>(p: Promise<T>, signal: AbortSignal): Promise<T> =>
  signal.aborted
    ? Promise.reject(new Cancelled())
    : new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new Cancelled());
        signal.addEventListener("abort", onAbort, { once: true });
        p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });

/**
 * Language servers by workspace key, started on first use only (nothing is preloaded), shut down after `idleMs` without
 * a call, at most `maxServers` at once. A failed start is not cached, so the next call tries again.
 */
export class Registry {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(private readonly opts: RegistryOptions) {
    this.now = opts.now ?? Date.now;
  }

  async use<T>(key: string, start: () => Promise<Session>, fn: (s: Session) => Promise<T>, signal: AbortSignal): Promise<Use<T>> {
    let entry = this.entries.get(key);
    if (entry?.session?.exited) {
      this.drop(entry);
      entry = undefined;
    }
    const created = !entry;
    if (!entry) {
      this.makeRoom();
      const t0 = this.now();
      const fresh: Entry = { key, starting: start(), session: null, busy: 0, lastUsed: t0, startedAt: t0, startMs: null, timer: null };
      entry = fresh;
      this.entries.set(key, fresh);
      fresh.starting.then(
        (s) => {
          fresh.session = s;
          fresh.startMs = this.now() - t0;
        },
        () => {
          if (this.entries.get(key) === fresh) this.entries.delete(key);
        },
      );
    }
    const e = entry;
    e.busy++;
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    try {
      const session = await abortable(e.starting, signal);
      const value = await fn(session);
      return { value, session, startedMs: created ? e.startMs : null };
    } finally {
      e.busy--;
      e.lastUsed = this.now();
      this.schedule(e);
    }
  }

  private schedule(e: Entry): void {
    if (e.busy > 0 || this.entries.get(e.key) !== e) return;
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      if (e.busy === 0 && this.entries.get(e.key) === e) void this.shutdown(e);
    }, this.opts.idleMs);
    // An idle server never keeps the plugin process alive.
    e.timer.unref();
  }

  /** Synchronous, so two calls can never both start a server for one key; the evicted server stops in the background. */
  private makeRoom(): void {
    while (this.entries.size >= this.opts.maxServers) {
      const idle = [...this.entries.values()].filter((e) => e.busy === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) throw new Error(`${this.entries.size} language servers are busy (limit ${this.opts.maxServers}); try again when a call finishes`);
      void this.shutdown(idle);
    }
  }

  private drop(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    if (this.entries.get(e.key) === e) this.entries.delete(e.key);
  }

  private async shutdown(e: Entry): Promise<void> {
    this.drop(e);
    const s = await e.starting.catch(() => null);
    await s?.close().catch(() => {});
  }

  /** One line per server: workspace, server, state, uptime and idle time. */
  status(): string[] {
    const t = this.now();
    return [...this.entries.values()].map((e) => {
      const state = e.session ? (e.session.exited ? "exited" : e.busy ? "busy" : "idle") : "starting";
      const idleLeft = e.busy || !e.session ? "" : `, shuts down in ${Math.max(0, Math.round((this.opts.idleMs - (t - e.lastUsed)) / 1000))} s`;
      return `${e.session?.label ?? "starting"} for ${e.session?.root ?? e.key}: ${state}, up ${Math.round((t - e.startedAt) / 1000)} s${e.startMs !== null ? `, started in ${e.startMs} ms` : ""}${idleLeft}`;
    });
  }

  get size(): number {
    return this.entries.size;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => this.shutdown(e)));
  }
}
