import {
  PROTOCOL_VERSION,
  type ClientInfo_v1,
  type EventEnvelope,
  type JsonRpcResponse,
  type RpcErrorCode,
  type RpcMethodName,
  type RpcMethods,
  type ServerInfo,
} from "@apollo/protocol";

export type Params<M extends RpcMethodName> = RpcMethods[M]["params"];
export type Result<M extends RpcMethodName> = RpcMethods[M]["result"];
export type Call = <M extends RpcMethodName>(method: M, params: Params<M>) => Promise<Result<M>>;
export type ConnState = "connecting" | "open" | "closed" | "unauthorized";

export class RpcError extends Error {
  constructor(
    message: string,
    readonly rpcCode: RpcErrorCode | null,
    readonly code = -32000,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export interface RpcClientOptions {
  url: string;
  /** For `hello`. A function is asked again before every connect, so a refreshed credential replaces an expired one. */
  token: string | null | (() => Promise<string | null>);
  /** Highest seq the caller has folded; used for `subscribe { after }` on every (re)connect. */
  getAfter: () => number;
  onEvent: (env: EventEnvelope) => void;
  onState?: (state: ConnState) => void;
  /** What this client is, sent with every hello for the core's device context. */
  client?: () => Promise<ClientInfo_v1> | ClientInfo_v1;
  /** After hello, before subscribe. */
  onHello?: (info: ServerInfo) => void;
  /** The core cannot serve our cursor; caller must drop its folded state and restart from `seq`. */
  onResync?: (seq: number) => void;
  /** Handshake finished (hello + subscribe); queued calls have been sent. */
  onReady?: (info: ServerInfo) => void;
  WebSocketImpl?: { new (url: string): WebSocket };
  backoffMs?: { min: number; max: number };
}

interface Queued {
  send: () => void;
  reject: (e: unknown) => void;
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  /** Queue entry that sends a caller's call once more after re-authenticating; absent on that second attempt. */
  retry?: Queued;
  /** When it was sent (Date.now()). */
  at: number;
}

const REPLAY_PAGE = 500;

export class RpcClient {
  state: ConnState = "connecting";
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Waiter>();
  private queue: Queued[] = [];
  private ready = false;
  private closed = false;
  private attempt = 0;
  private timer: number | undefined;
  /** Token the current socket's `hello` carries. */
  private helloToken: string | null = null;
  /** A refusal no call has succeeded since: its token is never offered again, and another refusal is final. */
  private refusal: { token: string | null; error: RpcError } | null = null;
  /** The final refusal: every call fails with it, and only a new client (an explicit sign-in) connects again. */
  private denied: RpcError | null = null;
  /** When the core last sent this client anything (a reply or an event). */
  private lastInbound = 0;
  private readonly onOnline = () => {
    if (!this.closed && !this.denied && this.state === "closed") this.retryNow();
  };
  private readonly onVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible" && !this.closed && !this.denied && this.state === "closed") {
      this.retryNow();
    }
  };

  constructor(private readonly opts: RpcClientOptions) {
    if (typeof window !== "undefined") window.addEventListener("online", this.onOnline);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
    void this.connect();
  }

  call<M extends RpcMethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.closed) return Promise.reject(new RpcError("client closed", null));
    if (this.denied) return Promise.reject(this.denied);
    const { promise, resolve, reject } = Promise.withResolvers<Result<M>>();
    // The core checks the session before running a method, so a call refused as unauthorized never ran:
    // it is sent once more after re-authenticating.
    const retry: Queued = { send: () => void this.send(method, params).then(resolve, reject), reject };
    const first: Queued = { send: () => void this.send(method, params, retry).then(resolve, reject), reject };
    if (this.ready) first.send();
    else this.queue.push(first);
    return promise;
  }

  /**
   * An open socket whose core went quiet: since when a call has waited with nothing at all arriving, once that lasted
   * `graceMs`; else null. A core whose main thread is frozen keeps the socket open but answers nothing.
   */
  stalledSince(now = Date.now(), graceMs = 10_000): number | null {
    if (this.state !== "open" || this.pending.size === 0) return null;
    let oldest = Infinity;
    for (const w of this.pending.values()) oldest = Math.min(oldest, w.at);
    const since = Math.max(oldest, this.lastInbound);
    return now - since >= graceMs ? since : null;
  }

  /** The owner's Retry: drop the current socket (and its unanswered calls) and connect again at once. */
  retryNow(): void {
    if (this.closed || this.denied) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.attempt = 0;
    this.detach();
    void this.connect();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    if (typeof window !== "undefined") window.removeEventListener("online", this.onOnline);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibility);
    for (const q of this.queue.splice(0)) q.reject(new RpcError("client closed", null));
    this.detach();
  }

  private setState(s: ConnState): void {
    if (this.state === s) return;
    this.state = s;
    this.opts.onState?.(s);
  }

  private async connect(): Promise<void> {
    this.timer = undefined;
    let token = this.opts.token;
    if (typeof token === "function") {
      this.setState("connecting");
      try {
        token = await token();
      } catch {
        return this.lost();
      }
      if (this.closed) return;
    }
    if (this.refusal && token === this.refusal.token) return this.deny(this.refusal.error);
    this.setState("connecting");
    let ws: WebSocket;
    try {
      ws = new (this.opts.WebSocketImpl ?? WebSocket)(this.opts.url);
    } catch {
      return this.lost();
    }
    this.ws = ws;
    this.helloToken = token;
    // A socket acts only while it is current: nothing a dropped or replaced one delivers reaches the caller.
    ws.onopen = () => {
      if (this.ws === ws) void this.handshake(ws);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws === ws) this.onMessage(String(e.data));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.detach();
      this.lost();
    };
  }

  /** Forgets the current socket. Its unanswered calls fail: they may or may not have run, so they are never re-sent. */
  private detach(): void {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    const err = new RpcError("disconnected", null);
    for (const w of this.pending.values()) w.reject(err);
    this.pending.clear();
    ws?.close();
  }

  private lost(): void {
    if (this.closed) return;
    this.setState("closed");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.timer) return;
    const { min, max } = this.opts.backoffMs ?? { min: 500, max: 15_000 };
    const base = Math.min(max, min * 2 ** this.attempt++);
    this.timer = setTimeout(() => void this.connect(), base / 2 + Math.random() * (base / 2)) as unknown as number;
  }

  /** The core refused this socket's token, at `hello` or on a live call: connect once more with a fresh token, else stop. */
  private refuse(error: RpcError): void {
    this.detach();
    this.setState("unauthorized");
    if (this.refusal) return this.deny(error);
    this.refusal = { token: this.helloToken, error };
    void this.connect();
  }

  private deny(error: RpcError): void {
    this.denied = error;
    this.setState("unauthorized");
    for (const q of this.queue.splice(0)) q.reject(error);
  }

  private async handshake(ws: WebSocket): Promise<void> {
    try {
      const token = this.helloToken;
      const client = await Promise.resolve(this.opts.client?.()).catch(() => undefined);
      const info = await this.send("hello", { protocolVersion: PROTOCOL_VERSION, ...(token ? { token } : {}), ...(client ? { client } : {}) });
      if (this.ws !== ws) return;
      this.opts.onHello?.(info);
      await this.subscribe(info);
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.ready = true;
      this.setState("open");
      for (const q of this.queue.splice(0)) q.send();
      this.opts.onReady?.(info);
    } catch (e) {
      if (this.ws !== ws) return;
      if (e instanceof RpcError && e.rpcCode === "unauthorized") this.refuse(e);
      else ws.close();
    }
  }

  /** subscribe { after: lastSeq }; on history_gap page through events/replay and try again. */
  private async subscribe(info: ServerInfo): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const after = this.opts.getAfter();
      try {
        await this.send("subscribe", { after });
        return;
      } catch (e) {
        const code = e instanceof RpcError ? e.rpcCode : null;
        if (code === "stale_cursor") this.opts.onResync?.(info.seq);
        else if (code === "history_gap") await this.replay(after, info.seq);
        else throw e;
      }
    }
    throw new RpcError("could not attach to the event stream", "history_gap");
  }

  private async replay(after: number, resyncSeq: number): Promise<void> {
    try {
      for (let cursor = after; ; ) {
        const page = await this.send("events/replay", { after: cursor, limit: REPLAY_PAGE });
        for (const env of page.events) this.opts.onEvent(env);
        if (page.done || page.nextAfter <= cursor) return;
        cursor = page.nextAfter;
      }
    } catch (e) {
      const code = e instanceof RpcError ? e.rpcCode : null;
      if (code === "history_gap" || code === "stale_cursor") this.opts.onResync?.(resyncSeq);
      else throw e;
    }
  }

  private send<M extends RpcMethodName>(method: M, params: Params<M>, retry?: Queued): Promise<Result<M>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new RpcError("disconnected", null));
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<Result<M>>();
    this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, retry, at: Date.now() });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return promise;
  }

  private onMessage(raw: string): void {
    let msg: (JsonRpcResponse & { method?: string; params?: unknown }) | null;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    this.lastInbound = Date.now();
    if (msg.method === "event") {
      this.opts.onEvent(msg.params as EventEnvelope);
      return;
    }
    const w = this.pending.get(Number(msg.id));
    if (!w) return;
    this.pending.delete(Number(msg.id));
    if (!msg.error) {
      // A call worked on this session, so its token is good: a later refusal may re-authenticate again.
      if (this.ready) this.refusal = null;
      w.resolve(msg.result);
      return;
    }
    const err = new RpcError(msg.error.message, msg.error.data?.code ?? null, msg.error.code);
    if (err.rpcCode !== "unauthorized" || !this.ready) {
      w.reject(err);
      return;
    }
    // The live session's token expired or was revoked.
    if (w.retry) this.queue.push(w.retry);
    else w.reject(err);
    this.refuse(err);
  }
}
