// WebSocket JSON-RPC client for an Apollo core. Adapted from apps/web/src/client/rpc.ts:
// hello, subscribe with history-gap replay, reconnect with backoff, one re-auth attempt on refusal.
import {
  PROTOCOL_VERSION,
  type ClientInfo_v1,
  type EventEnvelope,
  type JsonRpcResponse,
  type RpcErrorCode,
  type RpcMethodName,
  type RpcMethods,
  type ServerInfo,
} from "./protocol.ts";

export type Params<M extends RpcMethodName> = RpcMethods[M]["params"];
export type Result<M extends RpcMethodName> = RpcMethods[M]["result"];
export type ConnState = "connecting" | "open" | "closed" | "unauthorized";

export class RpcError extends Error {
  constructor(message: string, readonly rpcCode: RpcErrorCode | null, readonly code = -32000) {
    super(message);
    this.name = "RpcError";
  }
}

export interface RpcClientOptions {
  url: string;
  /** For `hello`. A function is asked again before every connect and re-hello, so a refreshed sign-in replaces an expired one. */
  token: string | null | (() => Promise<string | null>);
  client?: ClientInfo_v1;
  /** Highest seq folded, for `subscribe { after }` on every (re)connect. */
  getAfter: () => number;
  onEvent: (env: EventEnvelope) => void;
  onState?: (state: ConnState) => void;
  onReady?: (info: ServerInfo) => void;
  /** The core cannot serve our cursor: drop folded state and continue from `seq`. */
  onResync?: (seq: number) => void;
  /** Stop reconnecting after this many failed attempts in a row (print mode, probes). */
  maxAttempts?: number;
  backoffMs?: { min: number; max: number };
}

interface Waiter { resolve: (v: unknown) => void; reject: (e: unknown) => void }

const REPLAY_PAGE = 500;

export class RpcClient {
  state: ConnState = "connecting";
  info: ServerInfo | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Waiter>();
  private queue: Array<{ send: () => void; reject: (e: unknown) => void }> = [];
  private ready = false;
  private closed = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private denied: RpcError | null = null;
  /** Token the current socket's hello carried, and the one a refused hello carried (one retry with a fresh token). */
  private helloToken: string | null = null;
  private refusedToken: string | null | undefined = undefined;
  private connects = 0;
  private readyWaiters: Array<{ resolve: (i: ServerInfo) => void; reject: (e: unknown) => void }> = [];

  constructor(private readonly opts: RpcClientOptions) {
    void this.connect();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Resolves once hello + subscribe finished; rejects when the core refuses us or attempts run out. */
  whenReady(): Promise<ServerInfo> {
    if (this.ready && this.info) return Promise.resolve(this.info);
    if (this.denied) return Promise.reject(this.denied);
    return new Promise((resolve, reject) => this.readyWaiters.push({ resolve, reject }));
  }

  call<M extends RpcMethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.closed) return Promise.reject(new RpcError("client closed", null));
    if (this.denied) return Promise.reject(this.denied);
    return new Promise<Result<M>>((resolve, reject) => {
      const send = () => void this.send(method, params).then(resolve, reject);
      if (this.ready) send();
      else this.queue.push({ send, reject });
    });
  }

  /** Says hello again on the open socket with a fresh token (before the current one expires). Refusal ends the session. */
  async rehello(): Promise<void> {
    const ws = this.ws;
    if (!ws || !this.ready || this.closed) return;
    const token = await this.freshToken();
    if (this.ws !== ws) return;
    try {
      await this.send("hello", { protocolVersion: PROTOCOL_VERSION, ...(token ? { token } : {}), ...(this.opts.client ? { client: this.opts.client } : {}) });
      this.helloToken = token;
    } catch (e) {
      if (this.ws === ws && e instanceof RpcError && e.rpcCode === "unauthorized") this.deny(e);
    }
  }

  /** After a sign-in: forget a refusal and connect again with the current token. */
  reauth(): void {
    if (this.closed) return;
    this.denied = null;
    this.refusedToken = undefined;
    this.attempt = 0;
    clearTimeout(this.timer);
    this.detach();
    void this.connect();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    const err = new RpcError("client closed", null);
    for (const q of this.queue.splice(0)) q.reject(err);
    for (const w of this.readyWaiters.splice(0)) w.reject(err);
    this.detach();
  }

  private setState(s: ConnState): void {
    if (this.state === s) return;
    this.state = s;
    this.opts.onState?.(s);
  }

  private async freshToken(): Promise<string | null> {
    const t = this.opts.token;
    if (typeof t !== "function") return t;
    try {
      return await t();
    } catch {
      return null;
    }
  }

  private async connect(): Promise<void> {
    this.timer = undefined;
    this.setState("connecting");
    // Only the newest connect proceeds after its token arrives (reauth can start one while another waits).
    const gen = ++this.connects;
    const token = await this.freshToken();
    if (this.closed || this.denied || gen !== this.connects) return;
    this.helloToken = token;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url);
    } catch {
      return this.lost();
    }
    this.ws = ws;
    ws.onopen = () => { if (this.ws === ws) void this.handshake(ws); };
    ws.onmessage = (e) => { if (this.ws === ws) this.onMessage(String(e.data)); };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.detach();
      this.lost();
    };
  }

  private detach(): void {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    const err = new RpcError("disconnected", null);
    for (const w of this.pending.values()) w.reject(err);
    this.pending.clear();
    try { ws?.close(); } catch { /* already closed */ }
  }

  private lost(): void {
    if (this.closed || this.denied) return;
    this.setState("closed");
    if (this.opts.maxAttempts !== undefined && this.attempt >= this.opts.maxAttempts) {
      const err = new RpcError(`cannot reach ${this.opts.url}`, null);
      for (const w of this.readyWaiters.splice(0)) w.reject(err);
      for (const q of this.queue.splice(0)) q.reject(err);
      this.closed = true;
      return;
    }
    const { min, max } = this.opts.backoffMs ?? { min: 500, max: 15_000 };
    const base = Math.min(max, min * 2 ** this.attempt++);
    this.timer = setTimeout(() => void this.connect(), base / 2 + Math.random() * (base / 2));
  }

  private deny(error: RpcError): void {
    this.denied = error;
    this.setState("unauthorized");
    for (const q of this.queue.splice(0)) q.reject(error);
    for (const w of this.readyWaiters.splice(0)) w.reject(error);
    this.detach();
  }

  private async handshake(ws: WebSocket): Promise<void> {
    try {
      const token = this.helloToken;
      const info = await this.send("hello", {
        protocolVersion: PROTOCOL_VERSION,
        ...(token ? { token } : {}),
        ...(this.opts.client ? { client: this.opts.client } : {}),
      });
      if (this.ws !== ws) return;
      this.info = info;
      await this.subscribe(info);
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.refusedToken = undefined;
      this.ready = true;
      this.setState("open");
      for (const q of this.queue.splice(0)) q.send();
      for (const w of this.readyWaiters.splice(0)) w.resolve(info);
      this.opts.onReady?.(info);
    } catch (e) {
      if (this.ws !== ws) return;
      if (e instanceof RpcError && e.rpcCode === "unauthorized") this.refuse(e);
      else ws.close();
    }
  }

  /** A refused token: connect once more when the token source now gives a different one (a refresh), else stop. */
  private refuse(error: RpcError): void {
    if (typeof this.opts.token !== "function" || this.refusedToken !== undefined) return this.deny(error);
    this.refusedToken = this.helloToken;
    this.detach();
    void this.freshToken().then((next) => {
      if (this.closed) return;
      if (next === this.refusedToken) return this.deny(error);
      void this.connect();
    });
  }

  private async subscribe(info: ServerInfo): Promise<void> {
    for (let i = 0; i < 5; i++) {
      let after = this.opts.getAfter();
      // A client that has folded nothing starts at the head, as the web client does: what the screen shows is read
      // with thread/list and thread/get. From 0 a long-lived core replays its whole log first (910,000 events on one
      // Mac, 2026-12-02: no answer within 9 s, so every connect timed out).
      if (after === 0 && info.seq > 0) {
        this.opts.onResync?.(info.seq);
        after = info.seq;
      }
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
      for (let cursor = after; ;) {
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

  private send<M extends RpcMethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new RpcError("disconnected", null));
    const id = this.nextId++;
    return new Promise<Result<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private onMessage(raw: string): void {
    let msg: (JsonRpcResponse & { method?: string; params?: unknown }) | null;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "event") {
      this.opts.onEvent(msg.params as EventEnvelope);
      return;
    }
    const w = this.pending.get(Number(msg.id));
    if (!w) return;
    this.pending.delete(Number(msg.id));
    if (!msg.error) return w.resolve(msg.result);
    const err = new RpcError(msg.error.message, msg.error.data?.code ?? null, msg.error.code);
    w.reject(err);
    if (err.rpcCode === "unauthorized" && this.ready) this.refuse(err);
  }
}
