import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventEnvelope, ApolloEvent } from "@apollo/protocol";
import { RpcClient, RpcError, type ConnState, type RpcClientOptions } from "../client/rpc";
import { Store } from "../client/store";

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
}
type Reply = { result: unknown } | { error: { code: number; message: string; data: { code: string } } };
/** null: the core never answers, so the call stays in flight. */
type Handler = (msg: Sent, ws: FakeSocket) => Reply | null;

const sockets: FakeSocket[] = [];
let handler: Handler = () => ({ result: null });

class FakeSocket {
  readyState = 0;
  sent: Sent[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }

  send(data: string): void {
    const msg = JSON.parse(data) as Sent;
    this.sent.push(msg);
    const reply = handler(msg, this);
    if (reply) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply }) }));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.());
  }

  push(env: EventEnvelope): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "event", params: env }) });
  }
}

const at = "2026-01-01T00:00:00.000Z";
const event: ApolloEvent = { type: "connections/changed" };
const hello = { result: { serverVersion: "test", protocolVersion: 1, plugins: [], seq: 10 } };

function start(store: Store, options: Partial<RpcClientOptions> = {}): RpcClient {
  sockets.length = 0;
  return new RpcClient({
    url: "ws://core.test/rpc",
    token: "secret",
    getAfter: () => store.getState().lastSeq,
    onEvent: (env) => void store.apply(env),
    onHello: (info) => {
      if (store.getState().lastSeq === 0) store.resync(info.seq);
    },
    WebSocketImpl: FakeSocket as unknown as { new (url: string): WebSocket },
    backoffMs: { min: 1, max: 4 },
    ...options,
  });
}

const subscribes = (ws: FakeSocket | undefined) => ws?.sent.filter((m) => m.method === "subscribe").map((m) => m.params.after) ?? [];
const helloToken = (ws: FakeSocket | undefined) => ws?.sent.find((m) => m.method === "hello")?.params.token;
const methods = (ws: FakeSocket | undefined) => ws?.sent.map((m) => m.method) ?? [];
const refusal = (message: string): Reply => ({ error: { code: -32000, message, data: { code: "unauthorized" } } });

describe("rpc client", () => {
  afterEach(() => void vi.useRealTimers());

  it("re-hellos and subscribes with lastSeq after a reconnect", async () => {
    handler = (msg) => (msg.method === "hello" ? hello : { result: { seq: 0 } });
    const store = new Store();
    const client = start(store);
    await vi.waitFor(() => expect(client.state).toBe("open"));
    expect(sockets[0]!.sent[0]).toMatchObject({ method: "hello", params: { protocolVersion: 1, token: "secret" } });
    expect(subscribes(sockets[0])).toEqual([10]);

    sockets[0]!.push({ seq: 11, threadId: null, at, event });
    sockets[0]!.push({ seq: 12, threadId: null, at, event });
    sockets[0]!.close();

    await vi.waitFor(() => expect(subscribes(sockets[1])).toEqual([12]));
    expect(sockets[1]!.sent[0]!.method).toBe("hello");
    await vi.waitFor(() => expect(client.state).toBe("open"));

    // Calls queued while disconnected are sent once the handshake finishes.
    sockets[1]!.close();
    await Promise.resolve(); // let onclose run so the call is queued, not sent on the dead socket
    const pending = client.call("thread/list", {});
    await vi.waitFor(() => expect(sockets[2]?.sent.some((m) => m.method === "thread/list")).toBe(true));
    await expect(pending).resolves.toEqual({ seq: 0 });
    client.close();
  });

  it("replays through events/replay on history_gap, then subscribes from the new cursor", async () => {
    let gap = true;
    handler = (msg) => {
      if (msg.method === "hello") return hello;
      if (msg.method === "subscribe" && gap) {
        gap = false;
        return { error: { code: -32000, message: "gap", data: { code: "history_gap" } } };
      }
      if (msg.method === "events/replay") {
        const after = msg.params.after as number;
        const events = [after + 1, after + 2].map((seq) => ({ seq, threadId: null, at, event }));
        return { result: { events, nextAfter: after + 2, done: after + 2 >= 14 } };
      }
      return { result: { seq: 0 } };
    };
    const store = new Store();
    const client = start(store);
    await vi.waitFor(() => expect(client.state).toBe("open"));
    const ws = sockets[0]!;
    expect(ws.sent.map((m) => m.method)).toEqual(["hello", "subscribe", "events/replay", "events/replay", "subscribe"]);
    expect(ws.sent.filter((m) => m.method === "events/replay").map((m) => m.params.after)).toEqual([10, 12]);
    expect(subscribes(ws)).toEqual([10, 14]);
    expect(store.getState().lastSeq).toBe(14);
    client.close();
  });

  it("fails queued and later calls at once when the first hello is refused, and never offers that token again", async () => {
    vi.useFakeTimers();
    handler = (msg) => (msg.method === "hello" ? refusal("invalid token") : { result: {} });
    const states: ConnState[] = [];
    const client = start(new Store(), { onState: (s) => states.push(s) });
    const queued = client.call("thread/list", {});
    await expect(queued).rejects.toMatchObject({ rpcCode: "unauthorized" });
    expect(client.state).toBe("unauthorized");
    await expect(client.call("models/list", {})).rejects.toMatchObject({ rpcCode: "unauthorized" });
    // Nothing is scheduled either: the refused token is never offered again.
    expect(vi.getTimerCount()).toBe(0);
    expect(sockets.map(methods)).toEqual([["hello"]]);
    expect(states).toEqual(["unauthorized"]);
    client.close();
  });

  it("re-authenticates a refused live session once with a fresh token, keeping its cursor and failing only calls that may have run", async () => {
    let current = "t1";
    const token = vi.fn(async () => current);
    const expired = new Set<unknown>();
    handler = (msg, ws) => {
      if (msg.method === "hello") return hello;
      if (!expired.has(helloToken(ws))) return { result: { seq: 0 } };
      // The core refuses calls on an expired session before running them; the delete is still in flight.
      return msg.method === "thread/delete" ? null : refusal("call hello with a valid token first");
    };
    const store = new Store();
    const states: ConnState[] = [];
    const client = start(store, { token, onState: (s) => states.push(s) });
    await vi.waitFor(() => expect(client.state).toBe("open"));
    sockets[0]!.push({ seq: 11, threadId: null, at, event });
    sockets[0]!.push({ seq: 12, threadId: null, at, event });

    // The token behind the open socket expires; the desktop bridge already holds a refreshed one.
    expired.add("t1");
    current = "t2";
    const inFlight = client.call("thread/delete", { threadId: "a" });
    const refused = client.call("thread/list", {});
    await expect(inFlight).rejects.toMatchObject({ name: "RpcError", rpcCode: null });
    await expect(refused).resolves.toEqual({ seq: 0 });
    expect(states).toEqual(["open", "unauthorized", "connecting", "open"]);
    expect(sockets.map(helloToken)).toEqual(["t1", "t2"]);
    expect(subscribes(sockets[1])).toEqual([12]);
    // The refused call ran once more; the delete, which may already have run, was not re-sent.
    expect(methods(sockets[1])).toEqual(["hello", "subscribe", "thread/list"]);

    // The replaced socket no longer reaches the store or the connection.
    sockets[0]!.push({ seq: 13, threadId: null, at, event });
    sockets[0]!.onclose?.();
    expect(store.getState().lastSeq).toBe(12);
    expect(client.state).toBe("open");

    // Every connect asks for the current token: a plain drop reconnects with whatever the bridge holds now.
    current = "t3";
    sockets[1]!.close();
    await vi.waitFor(() => expect(helloToken(sockets[2])).toBe("t3"));
    await vi.waitFor(() => expect(client.state).toBe("open"));
    expect(token).toHaveBeenCalledTimes(3);
    client.close();
  });

  it("ends in unauthorized without reconnecting when a live session is refused and its token is all there is", async () => {
    vi.useFakeTimers();
    let expired = false;
    handler = (msg) => (msg.method === "hello" ? hello : expired ? refusal("call hello with a valid token first") : { result: { seq: 0 } });
    const states: ConnState[] = [];
    const client = start(new Store(), { onState: (s) => states.push(s) });
    await vi.waitFor(() => expect(client.state).toBe("open"));
    expired = true;
    await expect(client.call("thread/list", {})).rejects.toMatchObject({ rpcCode: "unauthorized" });
    expect(client.state).toBe("unauthorized");
    await expect(client.call("models/list", {})).rejects.toMatchObject({ rpcCode: "unauthorized" });
    expect(vi.getTimerCount()).toBe(0);
    expect(sockets).toHaveLength(1);
    expect(states).toEqual(["open", "unauthorized"]);
    client.close();
  });

  it("re-authenticates at most once: a fresh token the core refuses too ends in unauthorized", async () => {
    vi.useFakeTimers();
    let n = 0;
    const token = vi.fn(async () => `t${++n}`);
    // Every hello is accepted and every later call refused, so no fresh token helps.
    handler = (msg) => {
      if (msg.method === "hello") return hello;
      return msg.method === "subscribe" ? { result: { seq: 0 } } : refusal("call hello with a valid token first");
    };
    const client = start(new Store(), { token });
    await vi.waitFor(() => expect(client.state).toBe("open"));
    await expect(client.call("thread/list", {})).rejects.toMatchObject({ rpcCode: "unauthorized" });
    expect(client.state).toBe("unauthorized");
    expect(vi.getTimerCount()).toBe(0);
    expect(token).toHaveBeenCalledTimes(2);
    expect(sockets.map(methods)).toEqual([["hello", "subscribe", "thread/list"], ["hello", "subscribe", "thread/list"]]);
    client.close();

    // Refused at hello: one fresh token is tried, then it stops.
    handler = (msg) => (msg.method === "hello" ? refusal("invalid token") : { result: {} });
    const fresh = vi.fn(async () => `t${++n}`);
    const second = start(new Store(), { token: fresh });
    await expect(second.call("thread/list", {})).rejects.toMatchObject({ rpcCode: "unauthorized" });
    expect(vi.getTimerCount()).toBe(0);
    expect(second.state).toBe("unauthorized");
    expect(fresh).toHaveBeenCalledTimes(2);
    expect(sockets.map(methods)).toEqual([["hello"], ["hello"]]);
    second.close();
  });

  it("close settles queued calls and stops a connect still waiting for its token", async () => {
    const credential = Promise.withResolvers<string>();
    const states: ConnState[] = [];
    const client = start(new Store(), { token: () => credential.promise, onState: (s) => states.push(s) });
    const queued = client.call("thread/list", {});
    client.close();
    await expect(queued).rejects.toBeInstanceOf(RpcError);
    credential.resolve("t1");
    // The client's connect awaited this promise first, so it has finished by the time this await resumes.
    await credential.promise;
    expect(sockets).toHaveLength(0);
    expect(states).toEqual([]);
    await expect(client.call("models/list", {})).rejects.toBeInstanceOf(RpcError);
  });
});
