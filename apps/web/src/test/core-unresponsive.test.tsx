// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcClient } from "../client/rpc";
import { RESCUE_PORT, rescueUrlFor, silentFor } from "../client/rescue";
import { ConnBanner, unresponsiveSince } from "../views/CoreUnresponsive";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("rescue URL", () => {
  it("is the core's host on the rescue port, from the one helper", () => {
    expect(RESCUE_PORT).toBe(8444);
    expect(rescueUrlFor("wss://studio-mac.tailnet.example.com:8443/rpc")).toBe("https://studio-mac.tailnet.example.com:8444/");
    expect(rescueUrlFor("https://mac.tailnet.example.com/rpc")).toBe("https://mac.tailnet.example.com:8444/");
    expect(rescueUrlFor("ws://127.0.0.1:7345/rpc")).toBe("http://127.0.0.1:7346/");
    expect(rescueUrlFor("ws://localhost:7345/rpc")).toBe("http://127.0.0.1:7346/");
    expect(rescueUrlFor("ws://192.0.2.5:7345/rpc")).toBeNull();
    expect(rescueUrlFor("not a url")).toBeNull();
    expect(rescueUrlFor(null)).toBeNull();
  });

  it("formats how long the core has been silent", () => {
    expect(silentFor(12_400)).toBe("12 s");
    expect(silentFor(9 * 60_000 + 39_000)).toBe("9 min");
    expect(silentFor(65 * 60_000)).toBe("1 h 5 min");
  });
});

describe("unresponsiveSince", () => {
  it("waits 10 s, ignores a refused credential and follows the open socket's stall", () => {
    expect(unresponsiveSince("connecting", 0, null, 9_999)).toBeNull();
    expect(unresponsiveSince("connecting", 0, null, 10_000)).toBe(0);
    expect(unresponsiveSince("closed", 5, null, 20_000)).toBe(5);
    expect(unresponsiveSince("unauthorized", 0, null, 60_000)).toBeNull();
    expect(unresponsiveSince("open", 0, null, 60_000)).toBeNull();
    expect(unresponsiveSince("open", null, 1_000, 12_000)).toBe(1_000);
  });
});

/** A socket that opens but whose core answers only what `answer` allows, like a frozen main thread. */
class QuietSocket {
  static all: QuietSocket[] = [];
  static answer = (_method: string) => true;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    QuietSocket.all.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string) {
    const msg = JSON.parse(data) as { id: number; method: string };
    if (!QuietSocket.answer(msg.method)) return;
    const result = msg.method === "hello" ? { serverVersion: "t", protocolVersion: 1, plugins: [], seq: 0 } : {};
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) }));
  }
  close() {
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.());
  }
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("RpcClient liveness", () => {
  it("reports an open socket whose core stopped answering, and Retry opens a new socket", async () => {
    QuietSocket.all = [];
    QuietSocket.answer = () => true;
    const client = new RpcClient({ url: "wss://mac.tailnet.example.com:8443/rpc", token: "t", getAfter: () => 0, onEvent: () => {}, WebSocketImpl: QuietSocket as unknown as { new (url: string): WebSocket } });
    await flush();
    expect(client.state).toBe("open");
    expect(client.stalledSince(Date.now() + 60_000)).toBeNull(); // nothing waiting
    QuietSocket.answer = () => false; // the core freezes
    const t0 = Date.now();
    const stuck = client.call("thread/list", {}).catch((e: Error) => e.message);
    expect(client.stalledSince(t0 + 5_000)).toBeNull();
    expect(client.stalledSince(t0 + 11_000)).not.toBeNull();
    client.retryNow();
    expect(await stuck).toBe("disconnected");
    expect(QuietSocket.all.length).toBe(2);
    client.close();
  });
});

describe("ConnBanner", () => {
  it("turns 'Connecting' into 'core isn't responding' after 10 s with Retry and the rescue link", () => {
    vi.useFakeTimers();
    const retryNow = vi.fn();
    const client = { stalledSince: () => null, retryNow } as unknown as RpcClient;
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    act(() => root!.render(<ConnBanner connState="connecting" connText="Connecting" text="Connecting to Apollo…" coreUrl="wss://mac.tailnet.example.com:8443/rpc" client={() => client} onAccount={() => {}} />));
    expect(el.textContent).toContain("Connecting to Apollo…");
    act(() => vi.advanceTimersByTime(9_000));
    expect(el.textContent).not.toContain("isn't responding");
    act(() => vi.advanceTimersByTime(3_000));
    expect(el.textContent).toContain("Apollo's core isn't responding");
    expect(el.textContent).toContain("no answer for 12 s");
    const link = el.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://mac.tailnet.example.com:8444/");
    expect(link.getAttribute("target")).toBe("_blank");
    act(() => el.querySelector("button")!.click());
    expect(retryNow).toHaveBeenCalledOnce();
    act(() => root!.render(<ConnBanner connState="open" connText="Connected" text={undefined} coreUrl="wss://mac.tailnet.example.com:8443/rpc" client={() => client} onAccount={() => {}} />));
    expect(el.textContent).toBe("");
  });

  it("never shows it for a refused credential", () => {
    vi.useFakeTimers();
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    act(() => root!.render(<ConnBanner connState="unauthorized" connText="Unauthorized" text="Apollo refused this client's credentials." coreUrl="wss://mac.tailnet.example.com:8443/rpc" client={() => null} onAccount={() => {}} />));
    act(() => vi.advanceTimersByTime(60_000));
    expect(el.textContent).toContain("refused");
    expect(el.textContent).not.toContain("isn't responding");
  });
});
