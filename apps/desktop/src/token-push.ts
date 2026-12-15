// Hands this app's account sign-in access token (the release channel's) to its own local core (`bayid/token/set`), so models shared with this account
// list in the picker. Only for a core on this machine, over its loopback socket with the core's own hello token; a
// remote core never gets it. The core keeps it in memory only, so this sends it again whenever it changes (sign-in,
// refresh, sign-out) and after the core restarts or a send fails. A failed send is tried again within seconds: a core
// that was just started is not listening yet, and waiting for the next check left shared models missing for 15 s.

export interface AccessSession {
  token: string;
  expiresAt: number;
}

export interface TokenPushOptions {
  /** The current access token (refreshed when near expiry), or null while signed out. */
  session(): Promise<AccessSession | null>;
  /** Sends `bayid/token/set` to the local core; resolves false when there is no local core to send to. */
  send(params: { token: string | null; expiresAt?: number }): Promise<boolean>;
  log(message: string): void;
  /** How often the token is checked for a change (default 15 s). */
  everyMs?: number;
  /** The wait between quick retries of a failed send (default 300 ms). */
  retryMs?: number;
  /** The core took a token (or its removal): the models it offers may have changed. */
  onDelivered?: () => void;
}

/**
 * Quick retries after a failed send, 300 ms apart (about 15 s); after them the regular check takes over. A starting
 * core listens within a couple of seconds and the window asks it for models as soon as it connects, so the token has
 * to be there by then: with doubling waits it arrived seconds late and the window showed "Connect a provider".
 */
const QUICK_RETRIES = 50;

export class TokenPush {
  /** What the core holds now, as far as this app knows: undefined until a send succeeds (or after `reset`). */
  private sent: string | null | undefined = undefined;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failing = false;
  private retries = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: TokenPushOptions) {}

  /** Sends the token when it differs from what the core holds. One at a time; never throws. */
  push(): Promise<void> {
    this.running ??= this.once().finally(() => (this.running = null));
    return this.running;
  }

  /** The core restarted (or another core took the port): it holds nothing now. */
  reset(): Promise<void> {
    this.sent = undefined;
    this.retries = 0;
    return this.push();
  }

  start(): () => void {
    void this.push();
    this.timer ??= setInterval(() => void this.push(), this.opts.everyMs ?? 15_000);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
    };
  }

  private async once(): Promise<void> {
    let session: AccessSession | null;
    try {
      session = await this.opts.session();
    } catch {
      session = null;
    }
    const token = session?.token ?? null;
    if (token === this.sent) return;
    try {
      const delivered = await this.opts.send(session ? { token: session.token, expiresAt: session.expiresAt } : { token: null });
      if (!delivered) return;
      this.sent = token;
      if (this.failing) this.opts.log("shared models: the local core has the account sign-in again");
      this.failing = false;
      this.retries = 0;
      this.opts.onDelivered?.();
    } catch (e) {
      // An older core without shared models: nothing to hand over until the token changes again.
      if (e instanceof Error && /method not found/.test(e.message)) {
        this.sent = token;
        return;
      }
      // The core may be starting or restarting; the next check sends it again. Logged once, never the token.
      if (!this.failing) this.opts.log(`shared models: could not hand the account sign-in to the local core (${e instanceof Error ? e.message.replace(/\s+/g, " ").slice(0, 200) : "unknown error"}); retrying`);
      this.failing = true;
      if (this.retries < QUICK_RETRIES && !this.retry) {
        this.retry = setTimeout(() => {
          this.retry = null;
          void this.push();
        }, this.opts.retryMs ?? 300);
        this.retries++;
        this.retry.unref?.();
      }
    }
  }
}

type Socket = Pick<WebSocket, "send" | "close" | "addEventListener">;

/**
 * One JSON-RPC call to the core at `coreUrl`: hello with `helloToken`, then `method`, then close. Uses the WebSocket
 * global of Electron's Node unless a test passes another.
 */
export async function coreCall(coreUrl: string, helloToken: string | null, method: string, params: unknown, opts: { timeoutMs?: number; WebSocket?: new (url: string) => Socket } = {}): Promise<unknown> {
  const Ws = opts.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string) => Socket);
  const ws = new Ws(coreUrl);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let failed: Error | null = null;
  const fail = (e: Error) => {
    failed ??= e;
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`could not reach ${coreUrl}`)), { once: true });
      setTimeout(() => reject(new Error(`could not reach ${coreUrl}`)), timeoutMs).unref?.();
    });
    ws.addEventListener("message", (ev) => {
      let m: { id?: unknown; result?: unknown; error?: { message?: string } };
      try {
        m = JSON.parse(String((ev as MessageEvent).data));
      } catch {
        return;
      }
      if (typeof m.id !== "number") return;
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message ?? "core error"));
      else p?.resolve(m.result);
    });
    ws.addEventListener("close", () => fail(new Error("the core closed the connection")));
    let next = 0;
    const call = (name: string, p: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        if (failed) return reject(failed);
        const id = ++next;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: name, params: p }));
      });
    await call("hello", { protocolVersion: 1, ...(helloToken ? { token: helloToken } : {}) });
    return await call(method, params);
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}
