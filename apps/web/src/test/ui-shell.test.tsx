// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { PROTOCOL_VERSION, type ApprovalRequestItem, type ArtifactSummary, type Connection, type QuestionRequestItem, type Thread, type TurnStatus } from "@apollo/protocol";
import { openArtifact } from "../views/artifactLinks";
import { App } from "../App";
import { RAIL_DEFAULT, RAIL_MAX, RAIL_MIN, RAIL_WIDTH_KEY, RAIL_WORK_GROUP_KEY, clampRail } from "../views/SessionRail";
import { stepTab, tabAt } from "../views/Tabs";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const thread = (id: string, title: string, project?: string, extra: Partial<Thread> = {}): Thread => ({
  id, title, projectRoot: project ? `C:/work/${project}` : null, projectLabel: project ?? null, connectionId: "local", model: "m", mode: "normal",
  autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: `2026-01-0${id.charCodeAt(0) - 96}`, usage: null, ...extra,
});
/** What the fake core serves; each test starts from the defaults and may change them before remounting. */
let fixture: {
  threads: Thread[]; connections: Connection[]; staleCursor?: boolean; artifacts?: Record<string, ArtifactSummary[]>; grantedPhase?: "signed_out" | "unavailable" | "connected";
  /** Pending requests the fake core still waits on, per thread: what thread/get returns and what docks above the composer. */
  pending?: Record<string, { questions?: QuestionRequestItem[]; approvals?: ApprovalRequestItem[] }>;
};
const calls: { method: string; params: Record<string, unknown> }[] = [];
const sockets: FakeSocket[] = [];

/** Minimal core, offering no models and no signed-in provider: answers the handshake and the reads App makes, and pushes events on demand. */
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
    const t = fixture.threads.find((x) => x.id === params.threadId);
    const result =
      method === "hello" ? { serverVersion: "test", protocolVersion: PROTOCOL_VERSION, plugins: [], seq: 0 }
      : method === "subscribe" ? { seq: 0 }
      : method === "thread/list" ? { threads: fixture.threads }
      : method === "subagents/list" ? { threads: fixture.threads.filter(t => t.parentThreadId === params.threadId && t.lineageKind === "subagent") }
      : method === "thread/activity" ? { activity: [] }
      : method === "thread/read" ? { threadId: params.threadId, readSeq: params.throughSeq, replySeq: params.throughSeq, status: "completed" }
      : method === "models/list" ? { models: [], default: null }
      : method === "connections/list" ? { connections: fixture.connections }
      : method === "plugin/git-workspaces/changes" ? { files: [] }
      : method === "plugin/terminal-sessions/open" ? { token: "tok1", connectionId: params.connectionId, cols: 80, rows: 24 }
      : method === "plugin/terminal-sessions/read" ? { events: [], cursor: 0, reset: false, exited: true, exitCode: 0 }
      : method === "plugin/terminal-sessions/close" ? { ok: true }
      : method === "artifact/list" ? { artifacts: fixture.artifacts?.[params.threadId as string] ?? [] }
      : method === "artifact/get" ? (() => { const a = Object.values(fixture.artifacts ?? {}).flat().find((x) => x.id === params.id)!; return { artifact: a.versions.at(-1), versions: a.versions, html: `<p>${a.title}</p>` }; })()
      : method === "thread/get" ? { thread: t, turns: [], items: [], pendingApprovals: fixture.pending?.[t!.id]?.approvals ?? [], pendingQuestions: fixture.pending?.[t!.id]?.questions ?? [], seq: 0 }
      : method === "thread/update" ? { thread: { ...t, ...params } }
      : method === "connections/listDir" ? { path: params.path ?? "C:/work", entries: params.path ? [] : [{ name: "repo", kind: "dir" }, { name: "notes.txt", kind: "file" }] }
      : method === "plugin/model-bayuniverse/auth/status" ? { phase: fixture.grantedPhase ?? "signed_out", account: null, flow: null, message: null }
      : method.endsWith("/auth/status") ? { phase: "signed_out" }
      : {};
    if (method === "subscribe" && fixture.staleCursor) {
      fixture.staleCursor = false;
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "cursor lost", data: { code: "stale_cursor" } } }) }));
      return;
    }
    // The core refuses this one folder, as it does for a root that is not a directory on the connection.
    const refused = method === "thread/update" && params.projectRoot === "C:/work/repo";
    setTimeout(() => {
      this.onmessage?.({ data: JSON.stringify(refused
        ? { jsonrpc: "2.0", id, error: { code: -32602, message: "projectRoot is not a directory: C:/work/repo", data: { code: "invalid_params" } } }
        : { jsonrpc: "2.0", id, result }) });
      this.replies.push(method);
    });
  }
  push(seq: number, event: unknown) {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq, threadId: null, at: "2026-01-09T00:00:00.000Z", event } }) });
  }
  close() {
    this.readyState = 3;
  }
}

/** Node's own global localStorage can shadow jsdom's and lack methods; give each test a clean in-memory one. */
class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(k: string) {
    return this.items.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.items.set(k, String(v));
  }
  removeItem(k: string) {
    this.items.delete(k);
  }
  key(i: number) {
    return [...this.items.keys()][i] ?? null;
  }
}

let root: Root | null = null;
let el: HTMLDivElement;
const flush = () =>
  act(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 30);
    return promise;
  });
const key = (k: string, mods: KeyboardEventInit = {}) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, ctrlKey: true, bubbles: true, ...mods })));
const activeTab = () => el.querySelector(".tab.active .tab-title")?.textContent;
const stored = (k: string) => JSON.parse(localStorage.getItem(k) ?? "null") as unknown;
const $ = <T extends Element = HTMLElement>(sel: string) => el.querySelector<T>(sel)!;
/** Persisted tab ids, after checking they are unique and match the rendered tabs. */
const tabIds = () => {
  const ids = stored("apollo.tabs") as string[];
  expect(new Set(ids).size).toBe(ids.length);
  expect(el.querySelectorAll(".tab")).toHaveLength(ids.length);
  return ids;
};
/** The sidebar row and the tab of the chat titled `title`. */
const rowOf = (title: string) => [...el.querySelectorAll<HTMLElement>(".session")].find((s) => s.querySelector(".session-title")?.textContent === title)!;
/** An item of the open sidebar row menu, by its visible label. */
const menuItem = (label: string) => [...el.querySelectorAll<HTMLButtonElement>(".row-menu button")].find((b) => b.textContent?.replace(/F2$/, "") === label)!;
const tabOf = (title: string) => [...el.querySelectorAll<HTMLElement>(".tab")].find((s) => s.querySelector(".tab-title")?.textContent === title)!;
const ended = (seq: number, threadId: string, status: TurnStatus) =>
  act(() => sockets.at(-1)!.push(seq, { type: "turn/ended", turn: { id: `turn-${seq}`, threadId, index: 0, status, startedAt: "2026-01-09T00:00:00.000Z", endedAt: "2026-01-09T00:01:00.000Z", error: status === "error" ? "boom" : null } }));
let consoleError: MockInstance<typeof console.error>;

async function mount() {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<App />));
  // Wait for this socket's initial reads, not a fixed pair of timer delays.
  // Windows workers under load can need more turns of the event loop.
  await vi.waitFor(async () => {
    await flush();
    expect(sockets.at(-1)?.replies).toEqual(expect.arrayContaining(["thread/list", "models/list", "connections/list"]));
  }, { timeout: 3000 });
}
/** A fresh App over changed fixture data or storage. */
async function remount(change: () => void) {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  change();
  await mount();
}

beforeEach(async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("localStorage", new MemoryStorage());
  consoleError = vi.spyOn(console, "error");
  calls.length = 0;
  sockets.length = 0;
  fixture = { threads: [thread("a", "Alpha"), thread("b", "Beta"), thread("c", "A very long project chat title that never fits in a narrow rail", "repo")], connections: [] };
  localStorage.setItem("apollo.tabs", JSON.stringify(["a", "b", "c"]));
  localStorage.setItem("apollo.activeTab", JSON.stringify("a"));
  localStorage.setItem("apollo.tabBar", JSON.stringify("show"));
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  await mount();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "apollo");
  // React reports duplicate sibling keys (e.g. one thread rendered twice) through console.error.
  const keyWarnings = consoleError.mock.calls.filter((args) => args.some((a) => String(a).includes("same key")));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(keyWarnings).toEqual([]);
});

it("starts with the activity panel closed and remembers title-bar and context-ring toggles", async () => {
  expect(el.querySelector(".dk-panel")).toBeNull();
  const toggle = () => $<HTMLButtonElement>('[aria-label="Activity panel"]');
  expect(toggle().getAttribute("aria-pressed")).toBe("false");
  await act(async () => toggle().click());
  expect(el.querySelector(".dk-panel")).not.toBeNull();
  expect(stored("apollo.activityPanel")).toBe(true);
  await remount(() => {});
  expect(el.querySelector(".dk-panel")).not.toBeNull();
  const ring = $<HTMLButtonElement>("button.dk-ring");
  await act(async () => ring.click());
  expect(el.querySelector(".dk-panel")).toBeNull();
  expect(stored("apollo.activityPanel")).toBe(false);
  await remount(() => {});
  expect(el.querySelector(".dk-panel")).toBeNull();
});

it("clamps rail widths and steps tabs with wraparound", () => {
  expect([clampRail(10), clampRail(512.4), clampRail(5000), clampRail(Number.NaN)]).toEqual([RAIL_MIN, 512, RAIL_MAX, RAIL_DEFAULT]);
  expect(stepTab(["a", "b", "c"], "c", 1)).toBe("a");
  expect(stepTab(["a", "b", "c"], "a", -1)).toBe("c");
  expect(stepTab([], null, 1)).toBeNull();
  expect([tabAt(["a", "b", "c"], 2), tabAt(["a", "b", "c"], 9), tabAt(["a"], 4)]).toEqual(["b", "c", null]);
});

it("resizes the rail by drag, keyboard and double-click, persists it, and Ctrl+B toggles it", async () => {
  const handle = $(".layout-handle");
  const app = $(".app");
  expect(handle.getAttribute("role")).toBe("separator");
  act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(handle.getAttribute("aria-valuenow")).toBe(String(RAIL_DEFAULT + 16));
  expect(app.style.getPropertyValue("--rail-size")).toBe(`${RAIL_DEFAULT + 16}px`);
  act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(handle.getAttribute("aria-valuenow")).toBe(String(RAIL_DEFAULT - 16));
  act(() => {
    handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 300, button: 0 }));
    handle.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 2000 }));
    handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 2000 }));
  });
  expect(handle.getAttribute("aria-valuenow")).toBe(String(RAIL_MAX));
  expect(stored(RAIL_WIDTH_KEY)).toBe(RAIL_MAX);
  act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(stored(RAIL_WIDTH_KEY)).toBe(RAIL_DEFAULT);

  key("b");
  expect(app.classList.contains("rail-hidden")).toBe(true);
  expect(el.querySelector(".layout-handle")).toBeNull();
  expect(stored("apollo.railHidden")).toBe(true);
  key("b");
  expect(app.classList.contains("rail-hidden")).toBe(false);
});

it("keeps a saved sidebar width and shows one below the minimum at the minimum without rewriting it", async () => {
  await remount(() => localStorage.setItem(RAIL_WIDTH_KEY, JSON.stringify(RAIL_MIN - 16)));
  expect($(".app").style.getPropertyValue("--rail-size")).toBe(`${RAIL_MIN}px`);
  expect(stored(RAIL_WIDTH_KEY)).toBe(RAIL_MIN - 16);

  await remount(() => localStorage.setItem(RAIL_WIDTH_KEY, JSON.stringify(RAIL_MIN + 100)));
  expect($(".app").style.getPropertyValue("--rail-size")).toBe(`${RAIL_MIN + 100}px`);
  expect(stored(RAIL_WIDTH_KEY)).toBe(RAIL_MIN + 100);
});

it("expands rail rows inline to show the full title and keeps project context in the folder header", async () => {
  await remount(() => localStorage.setItem(RAIL_WORK_GROUP_KEY, "projects"));
  const long = [...el.querySelectorAll<HTMLElement>(".session")].find((s) => s.textContent?.includes("never fits"))!;
  // Inside project folders, the folder header owns the project context so rows stay single-line and quiet.
  expect(long.querySelector(".session-project")).toBeNull();
  const folder = long.closest(".rail-project-group")!;
  expect(folder.querySelector(".rail-project-name")?.textContent).toBe("repo");
  expect(folder.querySelector(".rail-project-head")?.getAttribute("title")).toBe("C:/work/repo");
  // The full title is on the row's tooltip, and ArrowRight / ArrowLeft wrap and fold it.
  expect(long.querySelector(".session-main")!.getAttribute("title")).toContain("A very long project chat title that never fits in a narrow rail");
  expect(long.classList.contains("expanded")).toBe(false);
  act(() => void long.querySelector(".session-main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(long.classList.contains("expanded")).toBe(true);
  act(() => void long.querySelector(".session-main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(long.classList.contains("expanded")).toBe(false);
  act(() => void long.querySelector(".session-main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(long.classList.contains("expanded")).toBe(true);
});

it("pins and unpins a chat from its sidebar row, and Ctrl+Shift+O starts a new chat", async () => {
  act(() => rowOf("Beta").querySelector<HTMLButtonElement>(".row-more")!.click());
  const pin = menuItem("Pin");
  act(() => pin.click());
  expect(el.querySelector(".row-menu")).toBeNull();
  await flush();
  expect(calls.filter((c) => c.method === "thread/update").at(-1)!.params).toEqual({ threadId: "b", pinned: true });
  act(() => sockets.at(-1)!.push(1, { type: "thread/updated", thread: thread("b", "Beta", undefined, { pinned: true }) }));
  const pinnedSection = [...el.querySelectorAll(".group")].find((g) => g.querySelector(".rail-section")?.textContent === "Pinned")!;
  expect(pinnedSection.contains(rowOf("Beta"))).toBe(true);
  expect(el.querySelectorAll(".session")).toHaveLength(3);
  // Right-click opens the same menu, which now offers Unpin.
  act(() => void rowOf("Beta").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 })));
  act(() => menuItem("Unpin").click());
  await flush();
  expect(calls.filter((c) => c.method === "thread/update").at(-1)!.params).toEqual({ threadId: "b", pinned: false });

  expect(activeTab()).toBe("Alpha");
  await key("O", { shiftKey: true });
  expect(el.querySelector(".tab.active")).toBeNull();
});

it("renames a chat in place from its sidebar row: button, F2 or double-click; Escape keeps the old title", async () => {
  act(() => rowOf("Beta").querySelector<HTMLButtonElement>(".row-more")!.click());
  act(() => menuItem("Rename").click());
  const input = () => $<HTMLInputElement>(".session-rename");
  expect(input().value).toBe("Beta");
  act(() => { input().value = "Beta notes"; input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await flush();
  expect(calls.filter((c) => c.method === "thread/update").at(-1)!.params).toEqual({ threadId: "b", title: "Beta notes" });
  expect(el.querySelector(".session-rename")).toBeNull();

  const before = calls.length;
  act(() => void rowOf("Alpha").querySelector(".session-main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })));
  act(() => { input().value = "Nope"; input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush();
  expect(calls.slice(before).some((c) => c.method === "thread/update")).toBe(false);

  act(() => void rowOf("Alpha").querySelector(".session-main")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(input().value).toBe("Alpha");
});

it("deletes a chat from the sidebar menu only after confirming, and Escape closes the menu", async () => {
  act(() => void rowOf("Alpha").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
  act(() => void $(".row-menu").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(el.querySelector(".row-menu")).toBeNull();

  act(() => rowOf("Alpha").querySelector<HTMLButtonElement>(".row-more")!.click());
  act(() => menuItem("Delete").click());
  expect(calls.some((c) => c.method === "thread/delete")).toBe(false);
  act(() => menuItem("Cancel").click());
  expect(calls.some((c) => c.method === "thread/delete")).toBe(false);
  act(() => menuItem("Delete").click());
  act(() => [...el.querySelectorAll<HTMLButtonElement>(".row-menu .menu-confirm button")].find((b) => b.textContent === "Delete")!.click());
  await flush();
  expect(calls.filter((c) => c.method === "thread/delete").map((c) => c.params)).toEqual([{ threadId: "a" }]);
  expect(el.querySelector(".row-menu")).toBeNull();
});

it("keeps an idle subagent behind its parent's closed twisty, and Escape stops the open chat's run", async () => {
  await remount(() => {
    fixture.threads = [thread("a", "Alpha", undefined, { status: "running" }), thread("b", "Helper task", undefined, { lineageKind: "subagent", parentThreadId: "a", depth: 1 })];
  });
  expect(rowOf("Helper task")).toBeUndefined();
  expect(rowOf("Alpha").querySelector(".session-twist")!.getAttribute("aria-expanded")).toBe("false");
  act(() => rowOf("Alpha").querySelector<HTMLButtonElement>(".session-twist")!.click());
  expect(rowOf("Helper task").classList.contains("agent-session")).toBe(true);
  act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await flush();
  expect(calls.filter((c) => c.method === "thread/abort").map((c) => c.params)).toEqual([{ threadId: "a", pressedAt: expect.any(String) }]);
});

it("keeps a chat visibly busy while its agents work after its own turn ends, from live events and a reconnect", async () => {
  const child = thread("k", "Scout task", undefined, { lineageKind: "subagent", parentThreadId: "b", depth: 1, status: "running" });
  await remount(() => { fixture.threads = [...fixture.threads, child]; });
  // The running agent nests under its chat, which stays closed (twisty live) until opened; the chat says its agents
  // are working without claiming to run itself.
  expect(rowOf("Scout task")).toBeUndefined();
  expect(rowOf("Beta").classList.contains("agents-live")).toBe(true);
  act(() => rowOf("Beta").querySelector<HTMLButtonElement>(".session-twist")!.click());
  expect(rowOf("Scout task").classList.contains("agent-session")).toBe(true);
  expect(rowOf("Beta").querySelector(".session-state.agents_running")?.textContent).toBe("Agent working");
  expect(rowOf("Beta").querySelector(".dot-running")).toBeNull();
  expect(tabOf("Beta").querySelector(".dot-agents_running")).not.toBeNull();
  expect(rowOf("Alpha").querySelector(".session-state")).toBeNull();
  // The idle chat still sends normally instead of queueing behind its agents.
  key("2");
  await flush();
  expect(activeTab()).toBe("Beta");
  expect(el.querySelector("textarea")!.placeholder).toBe("Reply");
  expect(el.querySelector('[aria-label="Stop"]')).toBeNull();

  const push = (seq: number, event: unknown) => act(() => sockets.at(-1)!.push(seq, event));
  // A nested agent keeps the chat busy after the direct child finishes; a stop of the last one clears it.
  push(1, { type: "thread/created", thread: thread("g", "Deep scout", undefined, { lineageKind: "subagent", parentThreadId: "k", depth: 2, status: "running" }) });
  push(2, { type: "thread/updated", thread: { ...child, status: "idle" } });
  expect(rowOf("Beta").querySelector(".session-state.agents_running")?.textContent).toBe("Agent working");
  push(3, { type: "thread/updated", thread: thread("g", "Deep scout", undefined, { lineageKind: "subagent", parentThreadId: "k", depth: 2, status: "running", agentPaused: true }) });
  expect(rowOf("Beta").querySelector(".session-state.agents_paused")?.textContent).toBe("Agent paused");
  expect(tabOf("Beta").querySelector(".dot-agents_paused")).not.toBeNull();
  push(4, { type: "thread/updated", thread: thread("g", "Deep scout", undefined, { lineageKind: "subagent", parentThreadId: "k", depth: 2, status: "waiting_approval", agentPaused: true }) });
  expect(rowOf("Beta").querySelector(".session-state.agents_waiting")?.textContent).toBe("Agent needs input");
  push(5, { type: "thread/updated", thread: thread("g", "Deep scout", undefined, { lineageKind: "subagent", parentThreadId: "k", depth: 2, status: "idle", agentPaused: false }) });
  expect(rowOf("Beta").querySelector(".session-state")).toBeNull();
  expect(tabOf("Beta").querySelector(".dot-idle")).not.toBeNull();

  // A reconnect rebuilds the state from the thread list alone.
  fixture.threads = [...fixture.threads.filter((t) => t.id !== "k"), { ...child, status: "running" }];
  await act(async () => { sockets.at(-1)!.onclose?.(); await new Promise(resolve => setTimeout(resolve, 600)); });
  await flush(); await flush();
  expect(rowOf("Beta").querySelector(".session-state.agents_running")?.textContent).toBe("Agent working");
  expect(rowOf("Scout task").classList.contains("agent-session")).toBe(true);
});

it("shows a project's computer in its chat row and searches by computer", async () => {
  await remount(() => {
    localStorage.setItem(RAIL_WORK_GROUP_KEY, "projects");
    const base = { settings: {}, health: "ok", lastCheckedAt: null, lastError: null } as const;
    fixture.connections = [{ ...base, id: "studio", kind: "local", name: "Studio PC" }, { ...base, id: "mac", kind: "ssh", name: "Mac mini" }];
    fixture.threads = [
      thread("a", "Fix flaky login", "atlas", { connectionId: "studio" }),
      thread("b", "Profile render loop", "atlas", { connectionId: "mac" }),
      thread("c", "Release notes", undefined, { connectionId: "studio" }),
    ];
  });
  const macFolder = rowOf("Profile render loop").closest(".rail-project-group")!;
  const studioFolder = rowOf("Fix flaky login").closest(".rail-project-group")!;
  expect(macFolder.querySelector(".rail-project-name")?.textContent).toBe("atlas");
  expect(macFolder.querySelector(".rail-project-where")?.textContent).toBe("Mac mini");
  expect(studioFolder.querySelector(".rail-project-name")?.textContent).toBe("atlas");
  expect(studioFolder.querySelector(".rail-project-where")?.textContent).toBe("Studio PC");
  expect(rowOf("Profile render loop").querySelector(".session-project")).toBeNull();

  act(() => $<HTMLButtonElement>('button[aria-label="Search chats"]').click());
  const search = $<HTMLInputElement>('input[aria-label="Search chats"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "mac");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect([...el.querySelectorAll(".session-title")].map((t) => t.textContent)).toEqual(["Profile render loop"]);
});

it("lists one Recents list by default; By project from the header menu groups by folder, and both are remembered", async () => {
  const at = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  await remount(() => {
    fixture.threads = [
      thread("a", "Hour", "alpha", { updatedAt: at(0.5) }),
      thread("b", "Day", undefined, { updatedAt: at(5) }),
      thread("c", "Three newer", "alpha", { updatedAt: at(30) }),
      thread("d", "Three older", undefined, { updatedAt: at(50) }),
      thread("e", "Seven", undefined, { updatedAt: at(100) }),
      thread("f", "Thirty", undefined, { updatedAt: at(300) }),
      thread("g", "Older", undefined, { updatedAt: at(800) }),
      thread("h", "Pinned", undefined, { updatedAt: at(900), pinned: true }),
    ];
  });
  const groupLabels = () => [...el.querySelectorAll<HTMLElement>(".rail-list .group")].map((g) => g.getAttribute("aria-label") ?? g.querySelector(".rail-section")?.textContent);
  const groupTitles = () => [...el.querySelectorAll<HTMLElement>(".rail-list .group")].map((g) => [...g.querySelectorAll(".session-title")].map((t) => t.textContent));
  const choose = (label: string) => {
    act(() => $<HTMLButtonElement>(".rail-threads-head .rail-organize").click());
    const item = [...el.querySelectorAll<HTMLButtonElement>('.rail-organize-menu [role="menuitemradio"]')].find((b) => b.textContent === label)!;
    expect(item.getAttribute("aria-checked")).toBe("false");
    act(() => item.click());
    expect(el.querySelector(".rail-organize-menu")).toBeNull();
  };
  // With no saved choice: Pinned, then one Recents list, newest first.
  expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBeNull();
  expect(groupLabels()).toEqual(["Pinned", "Recents"]);
  expect(groupTitles()).toEqual([["Pinned"], ["Hour", "Day", "Three newer", "Three older", "Seven", "Thirty", "Older"]]);
  expect($(".rail-threads-label").textContent).toBe("Recents");
  expect(el.querySelector(".rail-show-more")).toBeNull();

  // The header's small Organize menu switches to project folders (Pinned still above), and that is remembered.
  choose("By project");
  expect(groupLabels()).toEqual(["Pinned", "alpha", "No folder"]);
  expect(groupTitles()).toEqual([["Pinned"], ["Hour", "Three newer"], ["Day", "Three older", "Seven", "Thirty", "Older"]]);
  expect($(".rail-threads-label").textContent).toBe("Sessions");
  expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBe("projects");
  await remount(() => {});
  expect(groupLabels()).toEqual(["Pinned", "alpha", "No folder"]);

  // And back to Recents.
  choose("Recent first");
  expect(groupLabels()).toEqual(["Pinned", "Recents"]);
  expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBe("recent");
  // Search opens from the rail's Search button, Codex-style.
  act(() => $<HTMLButtonElement>('button[aria-label="Search chats"]').click());
  const search = $<HTMLInputElement>('input[aria-label="Search chats"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Three newer");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect([...el.querySelectorAll('section[aria-label="Recents"] .session-title')].map((t) => t.textContent)).toEqual(["Three newer"]);
});

it("runs the tab keyboard lifecycle and expands the active title", async () => {
  expect(activeTab()).toBe("Alpha");
  key("Tab");
  expect(activeTab()).toBe("Beta");
  key("Tab", { shiftKey: true });
  expect(activeTab()).toBe("Alpha");
  key("9");
  expect(activeTab()).toMatch(/^A very long/);
  key("2");
  expect(activeTab()).toBe("Beta");

  key("w");
  expect(tabIds()).toEqual(["a", "c"]);
  expect(activeTab()).toMatch(/^A very long/);
  key("T", { shiftKey: true });
  expect(tabIds()).toEqual(["a", "c", "b"]);
  // Reopen with nothing closed, close two tabs, reopen in LIFO order, then close/reopen the same tab again.
  key("T", { shiftKey: true });
  key("w");
  key("1");
  key("w");
  expect(tabIds()).toEqual(["c"]);
  key("T", { shiftKey: true });
  key("T", { shiftKey: true });
  key("T", { shiftKey: true });
  expect(tabIds()).toEqual(["c", "a", "b"]);
  key("3");
  key("Tab");
  key("Tab");
  key("Tab");
  key("w");
  key("T", { shiftKey: true });
  key("T", { shiftKey: true });
  expect(tabIds()).toEqual(["c", "a", "b"]);
  expect(activeTab()).toBe("Beta");

  const expand = $<HTMLButtonElement>(".tab.active .tab-expand");
  act(() => expand.click());
  expect(el.querySelector(".tab.active.tab-expanded")).not.toBeNull();
  expect(expand.getAttribute("aria-expanded")).toBe("true");
});

it("closing a running chat's tab leaves its run going and the sidebar still shows it running", async () => {
  await remount(() => {
    fixture.threads[1] = thread("b", "Beta", undefined, { status: "running" });
  });
  expect(tabOf("Beta").querySelector(".dot-running")).not.toBeNull();
  expect(rowOf("Beta").querySelector(".session-state.running")).not.toBeNull();

  act(() => tabOf("Beta").querySelector<HTMLButtonElement>(".tab-close")!.click());
  await flush();
  expect(tabIds()).toEqual(["a", "c"]);
  expect(calls.some((c) => c.method === "thread/abort" || c.method === "thread/update")).toBe(false);
  expect(rowOf("Beta").querySelector(".session-state.running")).not.toBeNull();
  expect(activeTab()).toBe("Alpha");
});

it("marks a run that ends out of view on its tab and sidebar row until the chat is opened", async () => {
  ended(1, "b", "completed");
  ended(2, "c", "error");
  ended(3, "a", "completed");
  await flush();
  expect(tabOf("Beta").querySelector(".dot-done")).not.toBeNull();
  expect(rowOf("Beta").querySelector(".session-state.done")).not.toBeNull();
  expect(rowOf("A very long project chat title that never fits in a narrow rail").querySelector(".session-state.failed")).not.toBeNull();
  // The chat in view finished in view: nothing to point at.
  expect(tabOf("Alpha").querySelector(".dot-idle")).not.toBeNull();
  expect(rowOf("Alpha").querySelector(".session-state")).toBeNull();

  key("2");
  await flush();
  await flush();
  expect(activeTab()).toBe("Beta");
  expect(tabOf("Beta").querySelector(".dot-done")).toBeNull();
  expect(rowOf("Beta").querySelector(".session-state")).toBeNull();
  key("1");
  expect(tabOf("Beta").querySelector(".dot-done")).toBeNull();
  expect(rowOf("A very long project chat title that never fits in a narrow rail").querySelector(".session-state.failed")).not.toBeNull();
});

it("desktop: open chats sit in the title bar beside working window controls", async () => {
  const controls = {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => true),
    isMaximized: vi.fn(async () => false),
    close: vi.fn(async () => {}),
    onMaximizeChanged: vi.fn(() => () => {}),
  };
  await remount(() => Reflect.set(window, "apollo", {
    windowControls: controls,
    getSettings: async () => ({ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }),
    onDeepLink: () => () => {},
    onOpenSettings: () => () => {},
    notify: async () => {},
  }));
  expect([...el.querySelectorAll('.dk-tabs-row [role="tab"] .tab-title')].map((t) => t.textContent)).toEqual(["Alpha", "Beta", "A very long project chat title that never fits in a narrow rail"]);
  expect(el.querySelector(".tab-bar")).toBeNull();
  expect(el.querySelector("main .tabs")).toBeNull();

  const button = (label: string) => $<HTMLButtonElement>(`.titlebar-controls button[aria-label="${label}"]`);
  act(() => button("Minimize Apollo").click());
  await act(async () => button("Maximize Apollo").click());
  expect(button("Restore Apollo")).not.toBeNull();
  act(() => button("Close Apollo").click());
  expect([controls.minimize, controls.toggleMaximize, controls.close].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);

  // Full-window Settings covers the title bar: it carries its own drag strip and window controls, and Back to app
  // returns to the chat.
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".rail-item")].find((b) => b.textContent?.includes("Settings"))!.click());
  const page = () => document.querySelector(".settings-shell");
  expect(page()).not.toBeNull();
  expect(document.querySelectorAll('.settings-titlebar .titlebar-controls button[aria-label="Close Apollo"]').length).toBe(1);
  await act(async () => document.querySelector<HTMLButtonElement>(".settings-back")!.click());
  expect(page()).toBeNull();
});

it("cycles per-thread transcript view with Ctrl+O and renames the thread from its menu", async () => {
  const view = () => el.querySelector<HTMLElement>(".trajectory")?.dataset.density;
  expect(view()).toBe("normal");
  key("o");
  expect(view()).toBe("thinking");
  key("o");
  key("o");
  key("o");
  expect(view()).toBe("thinking");
  expect(stored("apollo.density")).toEqual({ a: "thinking" });
  key("Tab");
  expect(view()).toBe("normal");
  key("Tab", { shiftKey: true });

  const menuItem = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(label))!;
  expect($("h1 .thread-title").textContent).toBe("Alpha");
  act(() => $<HTMLButtonElement>(".thread-title").click());
  expect([...el.querySelectorAll('[role^="menuitem"]')].some((b) => b.textContent?.includes("Computers"))).toBe(false);
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  key("k");
  const command = $<HTMLInputElement>('[aria-label="Command"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(command, "Connect a computer");
    command.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => void command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(el.querySelector('[role="dialog"][aria-label="Computers"]')).not.toBeNull();
  // The menu holds two radio sets: View (Thread) and Transcript view (Thinking).
  expect([...el.querySelectorAll('[role="menuitemradio"][aria-checked="true"]')].map((b) => b.textContent)).toEqual([
    "Thread", expect.stringContaining("Thinking"),
  ]);
  act(() => menuItem("Verbose").click());
  expect(view()).toBe("verbose");
  act(() => menuItem("Rename").click());
  const input = $<HTMLInputElement>(".thread-title-edit");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  Renamed chat ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await flush();
  expect(calls.filter((c) => c.method === "thread/update")).toEqual([{ method: "thread/update", params: { threadId: "a", title: "Renamed chat" } }]);
  expect(el.querySelector(".thread-title-edit")).toBeNull();

  act(() => $<HTMLButtonElement>(".thread-title").click());
  act(() => menuItem("Rename").click());
  act(() => void $(".thread-title-edit").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await flush();
  expect(calls.filter((c) => c.method === "thread/update")).toHaveLength(1);
});

it("pins and deletes the open chat from its menu through thread/update and thread/delete", async () => {
  const menuItem = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(label))!;
  act(() => $<HTMLButtonElement>(".thread-title").click());
  act(() => menuItem("Pin").click());
  await flush();
  expect(calls.filter((c) => c.method === "thread/update").at(-1)).toEqual({ method: "thread/update", params: { threadId: "a", pinned: true } });

  act(() => $<HTMLButtonElement>(".thread-title").click());
  act(() => menuItem("Delete chat").click());
  expect(calls.some((c) => c.method === "thread/delete")).toBe(false);
  const confirm = [...el.querySelectorAll<HTMLButtonElement>(".menu-confirm button")].find((b) => b.textContent === "Delete")!;
  act(() => confirm.click());
  await flush();
  expect(calls.filter((c) => c.method === "thread/delete")).toEqual([{ method: "thread/delete", params: { threadId: "a" } }]);
});

it("keeps the project browser open with the core's reason when it refuses a folder", async () => {
  act(() => $<HTMLButtonElement>(".thread-title").click());
  act(() => [...el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === "Choose a project…")!.click());
  await flush();
  const browser = $('[role="dialog"][aria-label="Project for this chat"]');
  expect(browser.textContent).toContain("Approvals allowed for this chat are cleared");
  act(() => [...browser.querySelectorAll<HTMLButtonElement>(".browser-list button")].find((b) => b.textContent === "repo")!.click());
  await flush();
  act(() => [...browser.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Use this folder")!.click());
  await flush();
  expect(browser.querySelector('[role="alert"]')!.textContent).toBe("projectRoot is not a directory: C:/work/repo");
  expect(el.querySelector('[aria-label="Project for this chat"]')).not.toBeNull();
  act(() => void browser.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(el.querySelector('[aria-label="Project for this chat"]')).toBeNull();
});

it("leads from an empty Model sheet to provider sign-in in Settings and back to the same chat, model and draft", async () => {
  const area = $<HTMLTextAreaElement>(".composer textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Keep this draft");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const chip = $(".run-chip").textContent;
  act(() => $<HTMLButtonElement>(".run-chip").click());
  // Nothing to choose from: the sheet offers the way to connect a provider instead, focused for the keyboard.
  const connect = $<HTMLButtonElement>(".sheet .actions button");
  expect(el.querySelector('.sheet [role="listbox"]')).toBeNull();
  await flush();
  expect($(".sheet").textContent).toContain("Sign in with Bay ID to use the models shared with you.");
  expect([connect.textContent, connect.disabled]).toEqual(["Connect a provider", false]);
  expect(document.activeElement).toBe(connect);

  act(() => connect.click());
  await flush();
  expect(el.querySelector(".sheet")).toBeNull();
  const settings = $('[role="dialog"][aria-label="Settings"]');
  expect(document.activeElement).toBe(settings);
  expect(settings.querySelector('.settings-nav [aria-current="page"]')!.textContent).toBe("Providers & Models");
  // Settings only reads each sign-in's status; none starts until the user picks one.

  // A browser turns Escape into a cancel event on the dialog; jsdom has no close requests.
  act(() => void settings.dispatchEvent(new Event("cancel", { cancelable: true })));
  expect(el.querySelector('[role="dialog"][aria-label="Settings"]')).toBeNull();
  expect(activeTab()).toBe("Alpha");
  expect($(".run-chip").textContent).toBe(chip);
  expect(area.value).toBe("Keep this draft");
  expect(calls.filter((c) => c.method === "thread/update")).toEqual([]);
});

it("tells a signed-in account with no Apollo access where to request an invite, instead of naming providers", async () => {
  fixture.grantedPhase = "unavailable";
  try {
    await remount(() => {});
    act(() => $<HTMLButtonElement>(".run-chip").click());
    await flush();
    expect($(".sheet").textContent).toContain("Your Bay ID account has no Apollo access yet. Request an invite at bayuniverse.com/apollo.");
    expect($(".sheet").textContent).not.toContain("Sign in to a provider");
  } finally {
    fixture.grantedPhase = undefined;
  }
});

it("Escape in the chat-title menu of a running chat closes the menu without stopping the run", async () => {
  await remount(() => {
    fixture.threads[0] = thread("a", "Alpha", undefined, { status: "running" });
  });
  act(() => $<HTMLButtonElement>(".thread-title").click());
  const menu = $('.thread-menu [role="menu"]');
  const item = menu.querySelector<HTMLElement>('[role^="menuitem"]')!;
  const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  // Bubbles from the focused item up through the menu to the window listener that would stop the run.
  act(() => void item.dispatchEvent(esc));
  await flush();
  expect(esc.defaultPrevented).toBe(true);
  expect(el.querySelector('.thread-menu [role="menu"]')).toBeNull();
  expect(calls.some((c) => c.method === "thread/abort")).toBe(false);
});

it("opening a chat to look doesn't give it a tab; sending in it does", async () => {
  await remount(() => localStorage.setItem("apollo.tabs", JSON.stringify(["a"])));
  act(() => rowOf("Beta").querySelector<HTMLElement>(".session-main")!.click());
  await flush();
  expect(tabIds()).toEqual(["a"]);
  const area = $<HTMLTextAreaElement>(".composer textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "hi");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => $<HTMLButtonElement>(".send-button").click());
  await flush();
  expect(calls.some((c) => c.method === "thread/prompt" && c.params.threadId === "b")).toBe(true);
  expect(tabIds()).toEqual(["a", "b"]);
});

it("desktop alerts only for main-agent settlement/input, with replay dedup and focused-chat suppression", async () => {
  const notify = vi.fn(async () => {});
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await remount(() => {
    fixture.threads.push(thread("child", "Worker", undefined, { parentThreadId: "a", lineageKind: "subagent" }));
    fixture.threads.push(thread("fork", "Fork", undefined, { parentThreadId: "a", lineageKind: "fork" }));
    Reflect.set(window, "apollo", {
      getSettings: async () => ({ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }),
      onDeepLink: () => () => {}, onOpenSettings: () => () => {}, notify,
    });
  });
  let seq = 100;
  const send = (event: unknown) => act(() => sockets.at(-1)!.push(++seq, event));
  const turn = (threadId: string, status: TurnStatus = "completed") => ({ id: "t", threadId, status, index: 0, startedAt: "2026-01-01", endedAt: "2026-01-01", error: "private provider text" });
  const request = (threadId: string) => ({ id: "q", requestId: "q", threadId, turnId: "t", kind: "question_request", question: "Which branch?", options: ["main", "dev"], answer: null });
  send({ type: "turn/ended", turn: turn("a") });
  send({ type: "run/settled", turn: turn("child"), needsInput: false });
  send({ type: "question/requested", request: request("child") });
  send({ type: "approval/requested", request: { ...request("child"), kind: "approval_request", title: "Run tests" } });
  // Routed by the core: the phone's work, and turns nobody is waiting on, stay off the PC.
  send({ type: "run/settled", turn: turn("a"), needsInput: false, alert: "phone" });
  send({ type: "run/settled", turn: turn("a"), needsInput: false });
  send({ type: "question/requested", request: request("a"), alert: "phone" });
  expect(notify).not.toHaveBeenCalled();
  const settled = { type: "run/settled", turn: turn("a"), needsInput: false, alert: "desktop" };
  send(settled);
  act(() => sockets.at(-1)!.push(seq, settled));
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0]).toEqual([{ threadId: "a", title: "Alpha: finished", body: "The agent finished its work." }]);
  send({ type: "question/requested", request: request("a"), alert: "desktop" });
  send({ type: "approval/requested", request: { ...request("a"), kind: "approval_request", title: "Run tests" }, alert: "both" });
  send({ type: "run/settled", turn: turn("a"), needsInput: true, alert: "desktop" });
  send({ type: "run/settled", turn: turn("fork"), needsInput: false, alert: "desktop" });
  expect(notify).toHaveBeenCalledTimes(5);
  send({ type: "run/settled", turn: turn("a", "error"), needsInput: false, alert: "desktop" });
  send({ type: "run/settled", turn: turn("a", "aborted"), needsInput: false, alert: "desktop" });
  expect(notify).toHaveBeenCalledTimes(7);
  expect(JSON.stringify(notify.mock.calls)).not.toContain("private provider text");
  focus.mockReturnValue(true);
  send(settled);
  expect(notify).toHaveBeenCalledTimes(7);
  focus.mockRestore();
});

it("a mobile read receipt clears desktop badges but an older receipt cannot clear a new reply", async () => {
  ended(1, "b", "completed");
  expect(tabOf("Beta").querySelector(".dot-done")).not.toBeNull();
  act(() => sockets.at(-1)!.push(2, { type: "thread/read", threadId: "b", throughSeq: 1 }));
  expect(tabOf("Beta").querySelector(".dot-done")).toBeNull();
  expect(rowOf("Beta").querySelector(".session-state")).toBeNull();
  ended(3, "b", "completed");
  act(() => sockets.at(-1)!.push(4, { type: "thread/read", threadId: "b", throughSeq: 1 }));
  expect(tabOf("Beta").querySelector(".dot-done")).not.toBeNull();
});

it("a background desktop conversation waits for foreground focus before acknowledging", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  ended(10, "a", "completed");
  await flush();
  expect(calls.filter(c => c.method === "thread/read")).toEqual([]);
  expect(tabOf("Alpha").querySelector(".dot-done")).not.toBeNull();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  act(() => window.dispatchEvent(new Event("focus")));
  await flush();
  expect(calls.some(c => c.method === "thread/read" && c.params.threadId === "a" && c.params.throughSeq === 10)).toBe(true);
  expect(tabOf("Alpha").querySelector(".dot-done")).toBeNull();
});

it("lists no agents above the composer; an agent opens in one click from Nested sessions, with its live step", async () => {
  await remount(() => {
    fixture.threads.push(
      thread("alpha-worker", "Inspect Alpha", undefined, { parentThreadId: "a", lineageKind: "subagent", status: "running" }),
      thread("beta-worker", "Inspect Beta", undefined, { parentThreadId: "b", lineageKind: "subagent", status: "running" }),
    );
  });
  await flush();
  // Owner decision, 11 Dec 2026: the strip above the composer is for background commands only.
  expect(el.querySelector(".live-work-strip")).toBeNull();
  expect(el.querySelector(".live-work-toggle")).toBeNull();
  await act(async () => $<HTMLButtonElement>('[aria-label="Activity panel"]').click());
  const nested = () => [...el.querySelectorAll<HTMLButtonElement>('section[aria-label="Nested sessions"] .dk-out')];
  expect(nested().map((b) => b.textContent)).toEqual(["Inspect Alpha"]);
  await act(async () => nested()[0]!.click());
  await flush();
  expect($(".thread-title").textContent).toBe("Inspect Alpha");
  expect(calls.some(c => c.method === "thread/get" && c.params.threadId === "alpha-worker")).toBe(true);
  expect($(".agent-header .agent-step")).not.toBeNull();
});

it("the Artifacts button shows only for a chat with artifacts; the pane opens beside the chat, rereads on publish and shares the column with Changes", async () => {
  const art = (id: string, title: string, threadId: string, n = 1): ArtifactSummary => ({ id, threadId, title, versions: Array.from({ length: n }, (_, i) => ({ id, threadId, publishedBy: threadId, title, version: i + 1, bytes: 10, sha256: "a".repeat(64), at: "2026-01-09T00:00:00.000Z", path: "/w/index.html", external: [] })) });
  await remount(() => { fixture.artifacts = { c: [art("art_0123456789abcdef", "Sales dashboard", "c")] }; });
  // The sidebar's Artifacts row, shown while the open session has artifacts.
  const button = () => [...el.querySelectorAll<HTMLButtonElement>(".rail-link")].find((b) => b.textContent === "Artifacts");
  expect(button()).toBeUndefined();
  expect(calls.some((c) => c.method === "artifact/list" && c.params.threadId === "a")).toBe(true);
  await act(async () => tabOf("A very long project chat title that never fits in a narrow rail").querySelector<HTMLButtonElement>(".tab-main")!.click());
  await flush();
  expect(button()).toBeDefined();
  await act(async () => button()!.click());
  await flush();
  expect($(".app").classList.contains("artifacts-open")).toBe(true);
  expect($(".artifacts-shell .artifact-title").textContent).toBe("Sales dashboard");
  expect($(".artifacts-shell iframe").getAttribute("sandbox")).toBe("allow-scripts");
  expect(calls.filter((c) => c.method === "artifact/get").at(-1)!.params).toEqual({ id: "art_0123456789abcdef" });

  // A publish in this chat rereads its list.
  const lists = () => calls.filter((c) => c.method === "artifact/list" && c.params.threadId === "c").length;
  const before = lists();
  fixture.artifacts!.c = [art("art_0123456789abcdef", "Sales dashboard", "c", 2)];
  act(() => sockets.at(-1)!.push(50, { type: "artifact/published", ...fixture.artifacts!.c[0]!.versions[1] }));
  await flush();
  expect(lists()).toBe(before + 1);

  // Changes and Artifacts take turns in the one side column; opening the activity panel gives access to Changes.
  await act(async () => $<HTMLButtonElement>('[aria-label="Activity panel"]').click());
  await act(async () => $<HTMLButtonElement>(".dk-panel .dk-views-btn").click());
  const changes = () => [...el.querySelectorAll<HTMLButtonElement>('.dk-menu[aria-label="Views"] [role^="menuitem"]')].find((b) => b.querySelector(".dk-mi-l")!.textContent === "Changes")!;
  await act(async () => changes().click());
  await flush();
  expect(el.querySelector(".artifacts-shell")).toBeNull();
  expect(el.querySelectorAll(".review-shell")).toHaveLength(1);
  // A card or link opens the Stage overlay on its artifact (closing Changes); Dock moves it beside chat in .review-shell.
  await act(async () => openArtifact({ id: "art_0123456789abcdef", version: 1 }));
  await flush();
  expect(el.querySelector(".artifacts-backdrop")).not.toBeNull();
  expect(el.querySelector(".artifacts-shell")).not.toBeNull();
  expect(calls.filter((c) => c.method === "artifact/get").at(-1)!.params).toEqual({ id: "art_0123456789abcdef", version: 1 });
  await act(async () => $<HTMLButtonElement>("button[aria-label='Dock to side']").click());
  await flush();
  expect(el.querySelector(".artifacts-backdrop")).toBeNull();
  expect(el.querySelectorAll(".review-shell")).toHaveLength(1);
  expect(el.querySelector(".artifacts-shell")).not.toBeNull();
  await act(async () => $<HTMLButtonElement>(".artifacts-shell .review-close").click());
  expect(el.querySelector(".artifacts-shell")).toBeNull();
  expect($(".app").classList.contains("artifacts-open")).toBe(false);
});

const pendingQuestion = (threadId: string, question = "Which database?"): QuestionRequestItem => ({
  id: `item-q-${threadId}`, threadId, turnId: "u1", createdAt: "2026-01-09T00:00:00.000Z", kind: "question_request",
  requestId: `req-${threadId}`, question, options: ["Postgres", "SQLite"], answer: null,
});
const pendingApproval = (threadId: string): ApprovalRequestItem => ({
  id: `item-a-${threadId}`, threadId, turnId: "u1", createdAt: "2026-01-09T00:00:00.000Z", kind: "approval_request",
  requestId: `req-a-${threadId}`, toolCallId: "call-1", toolName: "bash", tier: "exec", title: "npm test",
  content: [{ type: "text", text: "npm test" }], decision: null, expiresAt: "2026-01-09T00:10:00.000Z",
});

it("ranks chats by state above Recents and lists each chat in exactly one place", async () => {
  await remount(() => {
    fixture.threads = [
      thread("a", "Needs an answer", undefined, { status: "waiting_approval", updatedAt: "2026-01-09T12:00:00.000Z" }),
      thread("b", "Agents at work", undefined, { status: "idle", updatedAt: "2026-01-09T11:30:00.000Z" }),
      thread("d", "Worker of b", undefined, { status: "running", parentThreadId: "b", lineageKind: "subagent", depth: 1, updatedAt: "2026-01-09T11:31:00.000Z" }),
      thread("c", "Quiet chat", undefined, { status: "idle", updatedAt: "2026-01-09T11:00:00.000Z" }),
    ];
    fixture.pending = { a: { questions: [pendingQuestion("a")] } };
  });
  // The pending question arrives after the first lists; under a loaded suite it can take longer than one flush.
  await vi.waitFor(async () => {
    await flush();
    expect(el.querySelector(".rail-state.needs .session-sub")?.textContent).toBe("Question: Which database?");
  }, { timeout: 3000 });
  const sections = [...el.querySelectorAll<HTMLElement>(".rail-state")];
  expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual(["Needs you", "Working"]);
  const needs = $(".rail-state.needs");
  const working = $(".rail-state.working");
  // What is waiting says so under the title, not just that something is.
  expect(needs.textContent).toContain("Needs an answer");
  expect(needs.querySelector(".session-sub")!.textContent).toBe("Question: Which database?");
  // The chat whose agent is running sits in Working, closed with its twisty live; the agent nests under it once opened.
  expect(working.textContent).toContain("Agents at work");
  expect(working.querySelector(".agent-session")).toBeNull();
  expect(working.querySelector(".session.agents-live .session-dot.running")).not.toBeNull();
  act(() => working.querySelector<HTMLButtonElement>(".session-twist")!.click());
  expect(working.querySelector(".agent-session .session-title")!.textContent).toBe("Worker of b");
  expect(working.textContent).not.toContain("Quiet chat");
  // The state sections take a chat out of Recents rather than repeating it, and a subagent shows once, nested.
  const titles = [...el.querySelectorAll(".session-title")].map((n) => n.textContent);
  expect(titles.filter((t) => t === "Needs an answer")).toHaveLength(1);
  expect(titles.filter((t) => t === "Agents at work")).toHaveLength(1);
  expect(titles.filter((t) => t === "Worker of b")).toHaveLength(1);
  // A state section lists its newest first, and the quiet chat stays in Recents.
  expect([...needs.querySelectorAll(".session-title")].map((n) => n.textContent)).toEqual(["Needs an answer"]);
  expect(el.querySelector(".rail-list")!.textContent).toContain("Quiet chat");
});

it("keeps a pinned chat that needs you in Pinned with its amber dot, without a pin mark, and lists it only once", async () => {
  await remount(() => {
    fixture.threads = [
      thread("a", "Pinned and waiting", undefined, { status: "waiting_approval", pinned: true, updatedAt: "2026-01-09T12:00:00.000Z" }),
      thread("b", "Pinned and quiet", undefined, { status: "idle", pinned: true, updatedAt: "2026-01-09T11:00:00.000Z" }),
      thread("c", "Ordinary chat", undefined, { status: "idle", updatedAt: "2026-01-09T10:00:00.000Z" }),
    ];
    fixture.pending = { a: { questions: [pendingQuestion("a")] } };
  });
  // Needs you lists only unpinned chats; the pin's dot says it waits.
  expect(el.querySelector(".rail-state.needs")).toBeNull();
  expect(rowOf("Pinned and waiting").querySelector(".session-dot")!.getAttribute("aria-label")).toBe("Needs you");
  // Rows carry no pin icons; the Pinned header says it.
  expect(el.querySelector(".session-pin")).toBeNull();
  const pinnedSection = [...el.querySelectorAll(".rail-section")].find((h) => h.textContent?.startsWith("Pinned"))!;
  const pinnedTitles = [...pinnedSection.parentElement!.querySelectorAll(".session-title")].map((n) => n.textContent?.trim());
  expect(pinnedTitles).toEqual(["Pinned and waiting", "Pinned and quiet"]);
  const all = [...el.querySelectorAll(".session-title")].map((n) => n.textContent?.trim());
  expect(all.filter((x) => x === "Pinned and waiting")).toHaveLength(1);
});

it("docks an open question above the composer, with its approvals, while the transcript keeps its record", async () => {
  await remount(() => {
    fixture.threads = [thread("a", "Needs an answer", undefined, { status: "waiting_approval" })];
    fixture.pending = { a: { questions: [pendingQuestion("a", "Publish this build?")], approvals: [pendingApproval("a")] } };
  });
  // The question arrives with the open chat's thread/get, which mount() does not wait for; loaded workers need longer.
  await vi.waitFor(async () => {
    await flush();
    expect(el.querySelector(".pending-questions")).not.toBeNull();
  }, { timeout: 3000 });
  const dock = $(".pending-questions");
  expect(dock.textContent).toContain("Publish this build?");
  expect(dock.querySelector(".question.docked")).not.toBeNull();
  expect(dock.querySelector("button, input")).not.toBeNull();
  // Questions come before approvals in the stack above the composer.
  const order = [...document.querySelectorAll(".pending-questions, .pending-approvals")].map((n) => n.className.split(" ")[0]);
  expect(order).toEqual(["pending-questions", "pending-approvals"]);
});

it("shell diet: hides the browser tab bar by default (auto), keeps views in the title menu, and returns with ← Thread", async () => {
  await remount(() => {
    localStorage.removeItem("apollo.tabBar");
  });
  expect(el.querySelector(".tab-bar")).toBeNull();
  // No view switch in the header: Subagents, Trajectory and Source control live in the thread title menu.
  expect(el.querySelector(".view-switch")).toBeNull();
  expect(el.querySelector(".work-subbar")).toBeNull();
  act(() => $<HTMLButtonElement>(".thread-title").click());
  const views = () => [...el.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Chat"] [role="menuitemradio"]')]
    .filter((b) => !b.querySelector("small"));
  expect(views().map((b) => b.textContent)).toEqual(["Thread", "Subagents", "Trajectory", "Source control"]);
  act(() => views().find((b) => b.textContent === "Source control")!.click());
  expect(el.querySelector('[role="menu"][aria-label="Chat"]')).toBeNull();

  // A work view shows the quiet sub-strip with a way back to the thread.
  const sub = $('.work-subbar[aria-label="Work sections"]');
  expect([...sub.querySelectorAll('[role="tab"]')].map((b) => b.textContent)).toEqual(["Subagents", "Trajectory", "Source"]);
  expect(sub.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Source");
  act(() => [...sub.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Thread"))!.click());
  expect(el.querySelector(".work-subbar")).toBeNull();
  act(() => $<HTMLButtonElement>(".thread-title").click());
  expect(views().find((b) => b.getAttribute("aria-checked") === "true")?.textContent).toBe("Thread");
});

it("opens live agents directly from the title bar, including one under a finished parent", async () => {
  await remount(() => {
    localStorage.setItem("apollo.activeTab", JSON.stringify("c"));
    const agent = (id: string, parentThreadId: string, status: Thread["status"]) =>
      thread(id, id, "repo", { parentThreadId, lineageKind: "subagent", status });
    fixture.threads.push(agent("finished", "c", "idle"), agent("nested", "finished", "running"),
      agent("waiting", "c", "waiting_approval"), { ...agent("paused", "c", "running"), agentPaused: true });
  });
  const link = $<HTMLButtonElement>(".dk-agents-link");
  expect(link.getAttribute("aria-label")).toBe("Agents, 1 running · 1 waiting · 1 paused");
  await act(async () => link.click());
  const rows = [...el.querySelectorAll<HTMLButtonElement>(".work-agent-row")];
  expect(rows.filter(r => r.title === "Open nested")).toHaveLength(1);
  expect(rows[0]?.title).toBe("Open waiting");
  expect(el.querySelector(".run-panel-head")?.textContent).toContain("1 running");
  await act(async () => rows.find(r => r.title === "Open nested")!.click());
  expect($(".thread-title-text").textContent).toBe("nested");
});

it("Ctrl+J toggles the bottom terminal drawer for Work chats with a connection", async () => {
  await remount(() => {
    fixture.connections = [{ id: "local", name: "This PC", kind: "local", status: "connected" } as unknown as Connection];
    localStorage.setItem("apollo.activeTab", JSON.stringify("c"));
  });
  expect(el.querySelector(".terminal-drawer")).toBeNull();
  await act(async () => $<HTMLButtonElement>('[aria-label="Activity panel"]').click());
  await act(async () => $<HTMLButtonElement>(".dk-panel .dk-views-btn").click());
  const btn = [...el.querySelectorAll<HTMLButtonElement>('.dk-menu[aria-label="Views"] [role^="menuitem"]')].find((b) => b.textContent?.includes("Terminal"));
  expect(btn).toBeDefined();
  await act(async () => $<HTMLButtonElement>(".dk-panel .dk-views-btn").click());
  key("j");
  await flush();
  expect(el.querySelector(".terminal-drawer")).not.toBeNull();
  expect(el.querySelector(".terminal-drawer-cwd")?.textContent).toBe("repo");
  expect(calls.some((c) => c.method === "plugin/terminal-sessions/open" && c.params.cwd === "C:/work/repo")).toBe(true);
  key("j");
  expect(el.querySelector(".terminal-drawer")).toBeNull();
});

it("desktop: hides the tab bar by default and places window controls in the one 40px title bar", async () => {
  const controls = {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => true),
    isMaximized: vi.fn(async () => false),
    close: vi.fn(async () => {}),
    onMaximizeChanged: vi.fn(() => () => {}),
  };
  await remount(() => {
    localStorage.removeItem("apollo.tabBar");
    Reflect.set(window, "apollo", {
      windowControls: controls,
      getSettings: async () => ({ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }),
      onDeepLink: () => () => {},
      onOpenSettings: () => () => {},
      notify: async () => {},
    });
  });
  expect(el.querySelectorAll(".titlebar")).toHaveLength(1);
  expect(el.querySelector(".tab-bar, .dk-tabs-row")).toBeNull();
  expect(el.querySelector(".workspace-surface")).not.toBeNull();
  expect(el.querySelector('.dk-tbar .titlebar-controls button[aria-label="Close Apollo"]')).not.toBeNull();
});

it("goes back and forward through the threads opened in this window, Codex-style", async () => {
  const title = () => $(".thread-title").textContent;
  const back = () => $<HTMLButtonElement>('.rail-head button[aria-label="Back"]');
  const forward = () => $<HTMLButtonElement>('.rail-head button[aria-label="Forward"]');
  expect(title()).toBe("Alpha");
  expect(back().disabled).toBe(true);
  expect(forward().disabled).toBe(true);
  act(() => rowOf("Beta").querySelector<HTMLElement>(".session-main")!.click());
  expect(title()).toBe("Beta");
  expect(back().disabled).toBe(false);
  act(() => back().click());
  expect(title()).toBe("Alpha");
  expect(forward().disabled).toBe(false);
  act(() => forward().click());
  expect(title()).toBe("Beta");
  // Opening another thread after going back drops the forward history, as a browser does.
  act(() => back().click());
  act(() => rowOf("A very long project chat title that never fits in a narrow rail").querySelector<HTMLElement>(".session-main")!.click());
  expect(forward().disabled).toBe(true);
});

it("Ctrl+K with nothing typed lists pinned chats first in their saved order; typing filters without reordering", async () => {
  await remount(() => {
    fixture.threads = [
      thread("a", "Unpinned newest", undefined, { updatedAt: "2026-01-09T12:00:00.000Z" }),
      thread("b", "Second pin", undefined, { pinned: true, pinOrder_v1: 1, updatedAt: "2026-01-09T09:00:00.000Z" }),
      thread("c", "First pin", undefined, { pinned: true, pinOrder_v1: 0, updatedAt: "2026-01-09T08:00:00.000Z" }),
      thread("d", "Unordered pin", undefined, { pinned: true, updatedAt: "2026-01-09T11:00:00.000Z" }),
    ];
  });
  key("k");
  const command = $<HTMLInputElement>('[aria-label="Command"]');
  const options = () => [...el.querySelectorAll('.palette [role="option"]')].map((o) => o.textContent);
  // Ordered pins by pinOrder_v1, then the unordered pin, then every other command in its usual place.
  expect(options().slice(0, 3)).toEqual(["Open: First pin", "Open: Second pin", "Open: Unordered pin"]);
  expect(options()[3]).toBe("New chat");
  expect(options()).toContain("Open: Unpinned newest");
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(command, text);
    command.dispatchEvent(new Event("input", { bubbles: true }));
  });
  type("open:");
  const typed = options();
  expect(typed).toHaveLength(4);
  expect(typed[0]).not.toBe("Open: First pin");
  type("pin");
  expect(options()).toEqual(typed.filter((o) => o!.toLowerCase().includes("pin")));
});
