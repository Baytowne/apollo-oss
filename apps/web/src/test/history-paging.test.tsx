// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type ApolloEvent, type Item, type Thread, type ThreadSnapshot, type Turn, type UserMessageItem } from "@apollo/protocol";
import { App } from "../App";
import { HISTORY_PAGE, openParams } from "../client/history";
import { Store, hasOlder } from "../client/store";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const chat: Thread = {
  id: "a", title: "Long chat", projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal",
  autonomy: "low", status: "idle", createdAt: at(0), updatedAt: at(0), usage: null,
};
const turnOf = (n: number, extra: Partial<Turn> = {}): Turn => ({ id: `turn-${n}`, threadId: "a", index: n, status: "completed", startedAt: at(n), endedAt: at(n), error: null, ...extra });
const ask = (n: number, text = `question ${n}`): UserMessageItem => ({ id: `q${n}`, threadId: "a", turnId: `turn-${n}`, createdAt: at(n), kind: "user_message", text });

/** The core's paging (`windowFold`) over a chat of whole turns: the newest `turnLimit_v1`, or those before `beforeTurnIndex_v1`. */
function pageOf(turns: Turn[], items: Item[], p: Record<string, unknown>, seq: number): ThreadSnapshot {
  const limit = p.turnLimit_v1 as number | undefined;
  if (!limit) return { thread: chat, turns, items, pendingApprovals: [], pendingQuestions: [], seq };
  const before = p.beforeTurnIndex_v1 as number | undefined;
  const from = p.fromTurnIndex_v1 as number | undefined;
  const eligible = before === undefined ? turns : turns.filter((t) => t.index < before);
  let lo = eligible.at(-limit)?.index ?? 0;
  if (before === undefined && from !== undefined) lo = Math.min(lo, from);
  const held = turns.filter((t) => t.index >= lo && t.index < (before ?? Infinity));
  const ids = new Set(held.map((t) => t.id));
  const complete = lo === turns[0]!.index;
  return {
    thread: chat, turns: held, items: items.filter((i) => ids.has(i.turnId)), pendingApprovals: [], pendingQuestions: [], seq,
    history_v1: { complete, beforeTurnIndex: complete ? null : lo, olderTurns: turns.filter((t) => t.index < lo).length, latestPlanId: null },
  };
}

const turnsUpTo = (n: number) => Array.from({ length: n }, (_, i) => turnOf(i));
const asksUpTo = (n: number) => Array.from({ length: n }, (_, i) => ask(i));

// ---------- Store ----------

describe("paged store", () => {
  const env = (seq: number, event: ApolloEvent) => ({ seq, threadId: "a", at: at(0), event });
  function opened(total: number, limit: number, seq = 10) {
    const store = new Store();
    store.apply(env(1, { type: "thread/created", thread: chat }));
    const generation = store.beginLoad("a");
    store.applySnapshot(pageOf(turnsUpTo(total), asksUpTo(total), { turnLimit_v1: limit }, seq), generation);
    return store;
  }
  const ids = (store: Store) => store.getState().threads.a!.items.map((i) => i.id);
  const older = (store: Store, total: number, limit: number, seq: number) => {
    const begun = store.beginOlder("a")!;
    expect(begun).not.toBeNull();
    return { begun, page: pageOf(turnsUpTo(total), asksUpTo(total), { turnLimit_v1: limit, beforeTurnIndex_v1: begun.before }, seq) };
  };

  it("holds the latest page, then puts each older page in front once, until the start", () => {
    const store = opened(7, 3);
    expect(ids(store)).toEqual(["q4", "q5", "q6"]);
    expect(hasOlder(store.getState().threads.a)).toBe(true);
    let { begun, page } = older(store, 7, 3, 10);
    expect(begun.before).toBe(4);
    expect(store.getState().threads.a!.loadingOlder).toBe(true);
    // A second ask while one is on its way starts nothing.
    expect(store.beginOlder("a")).toBeNull();
    expect(store.applyOlder(page, begun.token)).toBe(true);
    expect(ids(store)).toEqual(["q1", "q2", "q3", "q4", "q5", "q6"]);
    expect(store.getState().threads.a!.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5, 6]);
    // The same reply again is stale: nothing doubles.
    expect(store.applyOlder(page, begun.token)).toBe(false);
    ({ begun, page } = older(store, 7, 3, 10));
    expect(begun.before).toBe(1);
    store.applyOlder(page, begun.token);
    expect(ids(store)).toEqual(["q0", "q1", "q2", "q3", "q4", "q5", "q6"]);
    expect(hasOlder(store.getState().threads.a)).toBe(false);
    expect(store.beginOlder("a")).toBeNull();
  });

  it("adds nothing for a live event about an older turn it does not hold, and folds one that crossed the page once", () => {
    const store = opened(6, 2);
    expect(ids(store)).toEqual(["q4", "q5"]);
    // A late update to a finished older turn: no phantom message at the end.
    store.apply(env(11, { type: "item/completed", item: ask(1, "question 1 (edited)") }));
    store.apply(env(12, { type: "turn/ended", turn: turnOf(1) }));
    expect(ids(store)).toEqual(["q4", "q5"]);
    expect(store.getState().threads.a!.turns.map((t) => t.index)).toEqual([4, 5]);

    const { begun, page } = older(store, 6, 2, 12);
    // While the page is on its way: a delta for a message the page brings, and one for a message already held.
    store.apply(env(13, { type: "item/delta", threadId: "a", itemId: "q3", delta: { type: "text", text: " +late" } }));
    store.apply(env(14, { type: "item/delta", threadId: "a", itemId: "q5", delta: { type: "text", text: " +live" } }));
    expect(store.getState().threads.a!.items.find((i) => i.id === "q5")).toMatchObject({ text: "question 5 +live" });
    store.applyOlder(page, begun.token);
    const items = store.getState().threads.a!.items as UserMessageItem[];
    expect(items.map((i) => i.id)).toEqual(["q2", "q3", "q4", "q5"]);
    expect(items.map((i) => i.text)).toEqual(["question 2", "question 3 +late", "question 4", "question 5 +live"]);
  });

  it("does not refold an event the page already includes", () => {
    const store = opened(4, 2);
    const { begun } = older(store, 4, 2, 0);
    store.apply(env(13, { type: "item/delta", threadId: "a", itemId: "q1", delta: { type: "text", text: " +x" } }));
    const page = pageOf(turnsUpTo(4), [ask(0), ask(1, "question 1 +x"), ask(2), ask(3)], { turnLimit_v1: 2, beforeTurnIndex_v1: 2 }, 13);
    store.applyOlder(page, begun.token);
    expect(store.getState().threads.a!.items.find((i) => i.id === "q1")).toMatchObject({ text: "question 1 +x" });
  });

  it("appends a new turn as before, and keeps a whole snapshot unpaged", () => {
    const store = opened(4, 2);
    store.apply(env(11, { type: "turn/started", turn: turnOf(4, { status: "running", endedAt: null }) }));
    store.apply(env(12, { type: "item/started", item: ask(4) }));
    expect(ids(store)).toEqual(["q2", "q3", "q4"]);
    const whole = new Store();
    whole.apply(env(1, { type: "thread/created", thread: chat }));
    whole.applySnapshot(pageOf(turnsUpTo(3), asksUpTo(3), {}, 5), whole.beginLoad("a"));
    expect(whole.getState().threads.a!.history).toBeUndefined();
    expect(hasOlder(whole.getState().threads.a)).toBe(false);
    whole.apply(env(6, { type: "item/completed", item: { ...ask(9), turnId: "elsewhere" } }));
    expect(whole.getState().threads.a!.items).toHaveLength(4);
  });

  it("records a failure for Retry, and treats a page that does not move back as a failure, never as the whole chat", () => {
    const store = opened(5, 2);
    let begun = store.beginOlder("a")!;
    store.failOlder("a", "disconnected", begun.token);
    expect(store.getState().threads.a).toMatchObject({ loadingOlder: false, olderError: "disconnected" });
    expect(hasOlder(store.getState().threads.a)).toBe(true);
    begun = store.beginOlder("a")!;
    expect(store.getState().threads.a!.olderError).toBeUndefined();
    const stuck = pageOf(turnsUpTo(5), asksUpTo(5), { turnLimit_v1: 2 }, 10);
    expect(store.applyOlder(stuck, begun.token)).toBe(false);
    expect(store.getState().threads.a!.olderError).toMatch(/unexpected page/);
    expect(hasOlder(store.getState().threads.a)).toBe(true);
    expect(ids(store)).toEqual(["q3", "q4"]);
  });

  it("drops an older reply that crosses a resync, and reloads after it as far back as was shown", () => {
    const store = opened(9, 3);
    const first = older(store, 9, 3, 10);
    store.applyOlder(first.page, first.begun.token);
    expect(store.getState().threads.a!.turns[0]!.index).toBe(3);
    const crossing = older(store, 9, 3, 10);
    store.resync(100);
    expect(store.applyOlder(crossing.page, crossing.begun.token)).toBe(false);
    expect(openParams(store, "a", false)).toEqual({ threadId: "a", turnLimit_v1: HISTORY_PAGE, fromTurnIndex_v1: 3 });
    expect(openParams(store, "a", true)).toEqual({ threadId: "a" });
    store.apply(env(101, { type: "thread/created", thread: chat }));
    store.applySnapshot(pageOf(turnsUpTo(9), asksUpTo(9), { turnLimit_v1: HISTORY_PAGE, fromTurnIndex_v1: 3 }, 101), store.beginLoad("a"));
    expect(openParams(store, "a", false)).toEqual({ threadId: "a", turnLimit_v1: HISTORY_PAGE });
    store.clear();
    expect(store.reachBack("a")).toBeUndefined();
  });
});

// ---------- App ----------

let fixture: { turns: Turn[]; items: Item[]; seq: number; failOlder: number; hold: boolean; staleCursor: boolean };
const calls: { method: string; params: Record<string, unknown> }[] = [];
const sockets: FakeSocket[] = [];
const held: (() => void)[] = [];

class FakeSocket {
  readonly replies: string[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    sockets.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(raw: string) {
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
    calls.push({ method, params });
    const reply = (body: object) => setTimeout(() => {
      if (this.readyState !== 1) return;
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      this.replies.push(method);
    });
    if (method === "subscribe" && fixture.staleCursor) {
      fixture.staleCursor = false;
      return reply({ error: { code: -32000, message: "cursor lost", data: { code: "stale_cursor" } } });
    }
    const olderPage = method === "thread/get" && params.beforeTurnIndex_v1 !== undefined;
    if (olderPage && fixture.failOlder > 0) {
      fixture.failOlder--;
      return reply({ error: { code: -32000, message: "the core is busy", data: { code: "internal" } } });
    }
    const result =
      method === "hello" ? { serverVersion: "test", protocolVersion: PROTOCOL_VERSION, plugins: [], seq: fixture.seq }
      : method === "subscribe" ? { seq: fixture.seq }
      : method === "thread/list" ? { threads: [chat] }
      : method === "thread/activity" ? { activity: [] }
      : method === "models/list" ? { models: [], default: null }
      : method === "connections/list" ? { connections: [] }
      : method === "thread/get" ? pageOf(fixture.turns, fixture.items, params, fixture.seq)
      : method.endsWith("/auth/status") ? { phase: "signed_out" }
      : {};
    if (olderPage && fixture.hold) held.push(() => reply({ result }));
    else reply({ result });
  }
  push(seq: number, event: ApolloEvent) {
    fixture.seq = Math.max(fixture.seq, seq);
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq, threadId: null, at: at(0), event } }) });
  }
  close() {
    this.readyState = 3;
  }
}

class MemoryStorage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(k: string) { return this.items.get(k) ?? null; }
  setItem(k: string, v: string) { this.items.set(k, String(v)); }
  removeItem(k: string) { this.items.delete(k); }
  key(i: number) { return [...this.items.keys()][i] ?? null; }
}

// jsdom has no layout: a tall viewport so every row renders, and rows 100 px high so offsets mean something.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const originalSize = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
const originalRect = HTMLElement.prototype.getBoundingClientRect;
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get() { return (this as HTMLElement).classList.contains("row") ? 100 : 20000; } });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const height = this.classList.contains("row") ? 100 : 20000;
    return { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: height, width: 800, height, toJSON: () => ({}) } as DOMRect;
  };
});
afterAll(() => {
  sizeProps.forEach((p, i) => (originalSize[i] ? Object.defineProperty(HTMLElement.prototype, p, originalSize[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
  HTMLElement.prototype.getBoundingClientRect = originalRect;
});

let root: Root | null = null;
let el: HTMLDivElement;
const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
const texts = () => [...el.querySelectorAll(".msg.user .bubble")].map((b) => b.textContent);
const earlierButton = () => el.querySelector<HTMLButtonElement>(".history-button");
const thread = () => calls.filter((c) => c.method === "thread/get");

async function mount() {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<App />));
  await vi.waitFor(async () => {
    await flush();
    expect(texts().length).toBeGreaterThan(0);
  }, { timeout: 3000 });
}

beforeEach(async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("localStorage", new MemoryStorage());
  calls.length = 0;
  sockets.length = 0;
  held.length = 0;
  fixture = { turns: turnsUpTo(45), items: asksUpTo(45), seq: 50, failOlder: 0, hold: false, staleCursor: false };
  localStorage.setItem("apollo.activeTab", JSON.stringify("a"));
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("long chats in the web client", () => {
  it("opens on the latest page and loads each earlier page in front, without duplicates, until the start", async () => {
    await mount();
    expect(thread()).toEqual([{ method: "thread/get", params: { threadId: "a", turnLimit_v1: HISTORY_PAGE } }]);
    expect(texts()).toEqual(Array.from({ length: 20 }, (_, i) => `question ${i + 25}`));
    expect(el.querySelector(".history-count")?.textContent).toBe("25 earlier turns not shown");

    await act(async () => earlierButton()!.click());
    await vi.waitFor(() => expect(texts()).toHaveLength(40));
    expect(thread().at(-1)!.params).toEqual({ threadId: "a", turnLimit_v1: HISTORY_PAGE, beforeTurnIndex_v1: 25 });
    expect(texts()).toEqual(Array.from({ length: 40 }, (_, i) => `question ${i + 5}`));

    await act(async () => earlierButton()!.click());
    await vi.waitFor(() => expect(texts()).toHaveLength(45));
    expect(thread().at(-1)!.params).toEqual({ threadId: "a", turnLimit_v1: HISTORY_PAGE, beforeTurnIndex_v1: 5 });
    expect(texts()).toEqual(Array.from({ length: 45 }, (_, i) => `question ${i}`));
    expect(new Set(texts()).size).toBe(45);
    // Nothing older: the control is gone.
    expect(el.querySelector(".history-earlier")).toBeNull();
  });

  it("has no control when the whole chat fits in the first page", async () => {
    fixture = { ...fixture, turns: turnsUpTo(5), items: asksUpTo(5) };
    await mount();
    expect(texts()).toHaveLength(5);
    expect(el.querySelector(".history-earlier")).toBeNull();
  });

  it("keeps the row the reader was looking at in the same place when a page goes in front", async () => {
    await mount();
    const scroller = el.querySelector<HTMLElement>(".trajectory")!;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
    scroller.scrollTo = ((o: ScrollToOptions) => { if (typeof o?.top === "number") top = o.top; }) as typeof scroller.scrollTo;
    const offsetOf = (text: string) => {
      const row = [...el.querySelectorAll<HTMLElement>(".row")].find((r) => r.querySelector(".bubble")?.textContent === text)!;
      return Number(/translateY\(([-\d.]+)px\)/.exec(row.style.transform)![1]) - top;
    };
    top = 0;
    act(() => void scroller.dispatchEvent(new Event("scroll")));
    await flush();
    const before = offsetOf("question 25");
    await act(async () => earlierButton()!.click());
    // Rows above the restored position leave the virtual window, so wait for the restore rather than a row count.
    await vi.waitFor(() => expect(top).toBeGreaterThan(0));
    await flush();
    expect(texts()).toContain("question 25");
    expect(offsetOf("question 25")).toBe(before);
  });

  it("shows a failed page as an error, keeps the chat marked partial, and Retry loads it", async () => {
    fixture.failOlder = 1;
    await mount();
    await act(async () => earlierButton()!.click());
    await vi.waitFor(() => expect(el.querySelector(".history-error")).not.toBeNull());
    expect(el.querySelector(".history-error")!.getAttribute("role")).toBe("alert");
    expect(el.querySelector(".history-error")!.textContent).toContain("the core is busy");
    expect(texts()).toHaveLength(20);
    await act(async () => el.querySelector<HTMLButtonElement>(".history-error button")!.click());
    await vi.waitFor(() => expect(texts()).toHaveLength(40));
    expect(el.querySelector(".history-error")).toBeNull();
    expect(earlierButton()).not.toBeNull();
  });

  it("applies live events once while a page is on its way and after it lands, with no phantom for an older turn", async () => {
    fixture.hold = true;
    await mount();
    await act(async () => earlierButton()!.click());
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(earlierButton()!.textContent).toContain("Loading earlier messages");
    const socket = sockets.at(-1)!;
    // A new turn, an edit to a message the page brings, and an update to an even older one it does not.
    act(() => {
      socket.push(51, { type: "turn/started", turn: turnOf(45, { status: "running", endedAt: null }) });
      socket.push(52, { type: "item/started", item: ask(45) });
      socket.push(53, { type: "item/delta", threadId: "a", itemId: "q10", delta: { type: "text", text: " (edited)" } });
      socket.push(54, { type: "item/completed", item: ask(2, "question 2 (late)") });
    });
    expect(texts().at(-1)).toBe("question 45");
    expect(texts()).toHaveLength(21);
    // The page was read (seq 50) before those events.
    await act(async () => held.shift()!());
    await vi.waitFor(() => expect(texts()).toHaveLength(41));
    expect(texts().filter((t) => t === "question 45")).toHaveLength(1);
    expect(texts()).toContain("question 10 (edited)");
    expect(texts()).not.toContain("question 10 (edited) (edited)");
    expect(texts()).not.toContain("question 2 (late)");
    act(() => socket.push(55, { type: "item/delta", threadId: "a", itemId: "q45", delta: { type: "text", text: "!" } }));
    expect(texts().at(-1)).toBe("question 45!");
    expect(texts().indexOf("question 5")).toBe(0);
  });

  it("keeps loaded pages across a reconnect, and reloads as far back as was shown after the core lost the cursor", async () => {
    await mount();
    await act(async () => earlierButton()!.click());
    await vi.waitFor(() => expect(texts()).toHaveLength(40));
    const gets = thread().length;
    // A dropped socket: the client resubscribes after its cursor, and the held pages stay as they are.
    act(() => { const s = sockets.at(-1)!; s.readyState = 3; s.onclose?.(); });
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    await vi.waitFor(async () => { await flush(); expect(sockets[1]!.replies).toContain("subscribe"); }, { timeout: 3000 });
    act(() => sockets[1]!.push(51, { type: "item/started", item: ask(44, "question 44") }));
    await flush();
    expect(thread()).toHaveLength(gets);
    expect(texts()).toHaveLength(40);
    expect(texts()[0]).toBe("question 5");

    // The core lost the cursor: a full reload, which still reaches back to the oldest turn that was shown.
    fixture.staleCursor = true;
    act(() => { const s = sockets.at(-1)!; s.readyState = 3; s.onclose?.(); });
    await vi.waitFor(async () => { await flush(); expect(thread().length).toBeGreaterThan(gets); }, { timeout: 3000 });
    expect(thread().at(-1)!.params).toEqual({ threadId: "a", turnLimit_v1: HISTORY_PAGE, fromTurnIndex_v1: 5 });
    await vi.waitFor(() => expect(texts()).toHaveLength(40));
    expect(texts()[0]).toBe("question 5");
    expect(new Set(texts()).size).toBe(40);
  });
});
