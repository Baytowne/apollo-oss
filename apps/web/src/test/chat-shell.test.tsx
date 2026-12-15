// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { PROTOCOL_VERSION, type ArtifactSummary, type Connection, type Thread } from "@apollo/protocol";
import { App } from "../App";
import { openArtifact } from "../views/artifactLinks";
import { RAIL_SURFACE_KEY } from "../views/surface";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const thread = (id: string, title: string, extra: Partial<Thread> = {}): Thread => ({
  id,
  title,
  projectRoot: null,
  projectLabel: null,
  connectionId: "local",
  model: "m",
  mode: "normal",
  autonomy: "low",
  status: "idle",
  createdAt: "2026-01-01",
  updatedAt: `2026-01-0${id.charCodeAt(0) - 96}`,
  usage: null,
  ...extra,
});

const artifact = (id: string, threadId: string, title: string): ArtifactSummary => ({
  id,
  threadId,
  title,
  versions: [{
    id,
    threadId,
    publishedBy: threadId,
    title,
    version: 1,
    bytes: 128,
    sha256: "a".repeat(64),
    at: "2026-01-01T00:00:00.000Z",
    path: "/work/index.html",
    external: [],
  }],
});

let fixture: {
  threads: Thread[];
  connections: Connection[];
  artifacts?: Record<string, ArtifactSummary[]>;
};
const calls: { method: string; params: Record<string, unknown> }[] = [];
const sockets: FakeSocket[] = [];
let seqCounter = 1;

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
    let updated: Thread | null = null;
    if (method === "thread/update" && t) {
      updated = { ...t, ...(params as Partial<Thread>) };
      if ("projectRoot" in params) {
        const rootPath = params.projectRoot as string | null;
        updated.projectLabel = rootPath ? rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? null : null;
      }
      fixture.threads = fixture.threads.map((x) => (x.id === t.id ? updated! : x));
    }
    const result =
      method === "hello" ? { serverVersion: "test", protocolVersion: PROTOCOL_VERSION, plugins: [], seq: 0 }
      : method === "subscribe" ? { seq: 0 }
      : method === "thread/list" ? { threads: fixture.threads }
      : method === "subagents/list" ? { threads: [] }
      : method === "thread/activity" ? { activity: [] }
      : method === "thread/read" ? { threadId: params.threadId, readSeq: params.throughSeq, replySeq: params.throughSeq, status: "completed" }
      : method === "models/list" ? { models: [], default: null }
      : method === "connections/list" ? { connections: fixture.connections }
      : method === "plugin/git-workspaces/changes" ? { files: [] }
      : method === "artifact/list" ? { artifacts: fixture.artifacts?.[params.threadId as string] ?? [] }
      : method === "artifact/get" ? (() => {
          const a = Object.values(fixture.artifacts ?? {}).flat().find((x) => x.id === params.id)!;
          return { artifact: a.versions.at(-1), versions: a.versions, html: `<p>${a.title}</p>` };
        })()
      : method === "thread/get" ? { thread: t, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 0 }
      : method === "thread/update" ? { thread: updated }
      : method === "connections/listDir" ? { path: params.path ?? "C:/work", entries: [{ name: "repo", kind: "dir" }] }
      : method.endsWith("/auth/status") ? { phase: "signed_out" }
      : {};
    setTimeout(() => {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
      if (updated) {
        this.push(seqCounter++, { type: "thread/updated", thread: updated });
      }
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

class MemoryStorage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(k: string) { return this.items.get(k) ?? null; }
  setItem(k: string, v: string) { this.items.set(k, String(v)); }
  removeItem(k: string) { this.items.delete(k); }
  key(i: number) { return [...this.items.keys()][i] ?? null; }
}

let root: Root | null = null;
let el: HTMLDivElement;
let consoleError: MockInstance<typeof console.error>;

const flush = () =>
  act(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 30);
    return promise;
  });
const key = (k: string, mods: KeyboardEventInit = {}) =>
  act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, ctrlKey: true, bubbles: true, ...mods })));
const stored = (k: string) => JSON.parse(localStorage.getItem(k) ?? "null") as unknown;
const $ = <T extends Element = HTMLElement>(sel: string) => el.querySelector<T>(sel)!;
/** The views the activity panel's Views menu opens (Terminal, Changes, Artifacts, the Work tabs); none without the menu. */
const headButtons = () => {
  const trigger = el.querySelector<HTMLButtonElement>(".dk-panel .dk-views-btn");
  if (!trigger) return [];
  act(() => trigger.click());
  const labels = [...el.querySelectorAll('.dk-menu[aria-label="Views"] .dk-mi-l')].map((b) => b.textContent?.trim() ?? "");
  act(() => trigger.click());
  return labels;
};
const openContext = () => {
  if (!el.querySelector(".dk-panel")) act(() => $<HTMLButtonElement>('[aria-label="Activity panel"]').click());
  const group = el.querySelector<HTMLButtonElement>(".dk-panel .dk-details-head")!;
  if (group.getAttribute("aria-expanded") !== "true") act(() => group.click());
  const head = el.querySelector<HTMLButtonElement>('.dk-panel .dk-ps[aria-label="Context"] .dk-ps-head')!;
  if (head.getAttribute("aria-expanded") !== "true") act(() => head.click());
};
const tabOf = (title: string) =>
  [...el.querySelectorAll<HTMLElement>(".tab")].find((s) => s.querySelector(".tab-title")?.textContent === title)!.querySelector<HTMLButtonElement>(".tab-main")!;
const menuItems = () => [...el.querySelectorAll<HTMLButtonElement>('.menu [role^="menuitem"]')];

async function mount() {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<App />));
  await vi.waitFor(async () => {
    await flush();
    expect(sockets.at(-1)?.replies).toEqual(expect.arrayContaining(["thread/list", "models/list", "connections/list"]));
  }, { timeout: 3000 });
}

async function remount(change: () => void) {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  change();
  await mount();
}

beforeEach(async () => {
  seqCounter = 1;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("localStorage", new MemoryStorage());
  consoleError = vi.spyOn(console, "error");
  calls.length = 0;
  sockets.length = 0;
  fixture = {
    threads: [
      thread("c1", "Chat 1", { surface_v1: "chat", projectRoot: null }),
      thread("w1", "Work 1", { surface_v1: "work", projectRoot: "C:/work/repo", projectLabel: "repo" }),
    ],
    connections: [{ id: "local", name: "This PC", kind: "local", status: "connected" } as unknown as Connection],
    artifacts: {
      c1: [artifact("art_c1", "c1", "Chat page")],
      w1: [artifact("art_w1", "w1", "Work page")],
    },
  };
  localStorage.setItem("apollo.tabs", JSON.stringify(["c1", "w1"]));
  localStorage.setItem("apollo.activeTab", JSON.stringify("c1"));
  localStorage.setItem("apollo.tabBar", JSON.stringify("show"));
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  await mount();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  const keyWarnings = consoleError.mock.calls.filter((args) => args.some((a) => String(a).includes("same key")));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(keyWarnings).toEqual([]);
});

describe("Chat mode shell", () => {
  it("hides Work-only views and details on a Chat thread and keeps them on a Work thread", async () => {
    // Chat thread c1 is open. Work/Chat details are reachable from the closed-by-default panel.
    act(() => $<HTMLButtonElement>('[aria-label="Activity panel"]').click());
    expect($(".thread-title").textContent).toBe("Chat 1");
    expect(el.querySelector('.view-switch[aria-label="Thread view"]')).toBeNull();
    expect(headButtons()).not.toContain("Changes");
    expect(headButtons()).not.toContain("Artifacts");
    openContext();
    expect(el.querySelector(".status-line")).toBeNull();
    expect(el.querySelector(".dk-mode")).not.toBeNull();
    expect(el.querySelector('.run-chip[aria-label="Model"]')).not.toBeNull();

    // Ctrl+O does not toggle density, and palette omits Transcript view.
    key("o");
    await flush();
    expect((stored("apollo.density") as Record<string, unknown> | null)?.c1).toBeUndefined();
    key("k");
    const paletteText = el.querySelector('[role="dialog"][aria-label="Command palette"]')?.textContent
      ?? el.querySelector(".palette")?.textContent
      ?? "";
    expect(paletteText).not.toContain("Transcript view");
    key("k");

    // Artifact links / cards still open the Artifacts pane even with the header button hidden.
    act(() => openArtifact({ id: "art_c1" }));
    await flush();
    expect(el.querySelector(".artifacts-shell")).not.toBeNull();
    expect(headButtons()).not.toContain("Artifacts");

    // Switch to Work thread w1: Work controls render as before.
    act(() => tabOf("Work 1").click());
    await flush();
    expect($(".thread-title").textContent).toBe("Work 1");
    // Work views live in the title menu, not a header switch.
    expect(el.querySelector(".view-switch")).toBeNull();
    act(() => $<HTMLButtonElement>(".thread-title").click());
    act(() => menuItems().find((b) => b.textContent === "Subagents")!.click());
    const workSubbar = el.querySelector('.work-subbar[aria-label="Work sections"]');
    expect(workSubbar).not.toBeNull();
    expect(workSubbar!.textContent).toContain("Subagents");
    expect(workSubbar!.textContent).toContain("Trajectory");
    expect(workSubbar!.textContent).toContain("Source");
    act(() => [...workSubbar!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Thread"))!.click());
    expect(el.querySelector(".work-subbar")).toBeNull();
    expect(headButtons()).toContain("Changes");
    expect(headButtons()).toContain("Artifacts");
    openContext();
    expect(el.querySelector(".dk-panel .status-line")).not.toBeNull();
    expect(el.querySelector(".dk-mode")).not.toBeNull();
    expect(el.querySelector('.run-chip[aria-label="Model"]')).not.toBeNull();
  });

  it("replaces project and transcript-view items in Chat ThreadMenu with Move to Work and the permission mode", async () => {
    act(() => $<HTMLButtonElement>(".thread-title").click());
    const labels = menuItems().map((b) => b.textContent ?? "");
    expect(labels.some((l) => l.startsWith("Move to Work…"))).toBe(true);
    expect(labels.some((l) => l.startsWith("Choose a project") || l.startsWith("Change project"))).toBe(false);
    expect(el.querySelector(".menu")?.textContent).not.toContain("Transcript view");
    expect(el.querySelector(".menu")?.textContent).toContain("Permission mode");

    const radios = [...el.querySelectorAll<HTMLButtonElement>('.menu [role="menuitemradio"]')];
    expect(radios.some((r) => r.textContent?.includes("Normal") || r.textContent?.includes("Verbose"))).toBe(false);
    expect(radios.find((r) => r.textContent?.startsWith("Accept edits"))?.getAttribute("aria-checked")).toBe("true");

    // Choosing a mode sends one thread/update with both fields.
    act(() => radios.find((r) => r.textContent?.startsWith("Auto"))!.click());
    await flush();
    expect(calls.filter((c) => c.method === "thread/update").at(-1)).toEqual({
      method: "thread/update",
      params: { threadId: "c1", mode: "normal", autonomy: "medium" },
    });

    // Move to Work opens ProjectBrowser with allowNone and sends thread/update { surface_v1: "work", ... }.
    act(() => $<HTMLButtonElement>(".thread-title").click());
    act(() => menuItems().find((b) => b.textContent?.startsWith("Move to Work…"))!.click());
    await flush();
    const browser = $('[role="dialog"][aria-label="Move this chat to Work"]');
    expect(browser.textContent).toContain("moves to the Work side with its history");
    expect([...browser.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent === "No project")).toBe(true);
    act(() => [...browser.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Use this folder")!.click());
    await flush();

    expect(calls.filter((c) => c.method === "thread/update").at(-1)).toEqual({
      method: "thread/update",
      params: { threadId: "c1", surface_v1: "work", connectionId: "local", projectRoot: "C:/work" },
    });
    // The moved thread now shows Work details, and its title menu offers the work views.
    openContext();
    expect(el.querySelector(".dk-panel .status-line")).not.toBeNull();
    act(() => $<HTMLButtonElement>(".thread-title").click());
    expect(menuItems().some((b) => b.textContent === "Trajectory")).toBe(true);
  });

  it("lists Chat and Work threads in one rail, and New thread shows and switches its kind in the project menu", async () => {
    // One rail: no Chat | Work switch, both threads listed.
    expect(el.querySelector(".rail-surface, .rail [role='radiogroup']")).toBeNull();
    const railTitles = () => [...el.querySelectorAll(".rail .session-title")].map((n) => n.textContent);
    expect(railTitles().sort()).toEqual(["Chat 1", "Work 1"]);

    // New thread from a Work thread starts as Work, and says so in the project menu.
    await remount(() => {
      localStorage.setItem(RAIL_SURFACE_KEY, JSON.stringify("work"));
      localStorage.setItem("apollo.activeTab", JSON.stringify("w1"));
    });
    const newThread = () => [...el.querySelectorAll<HTMLButtonElement>(".rail-nav-btn")].find((b) => b.textContent?.includes("New session"))!;
    act(() => newThread().click());
    await flush();
    expect($(".new-task-head h1").textContent).toBe("What's on your mind?");
    expect($(".project-trigger").textContent).toBe("No folder");

    // Choosing Chat in the project menu turns it into a Chat thread and remembers that.
    act(() => $<HTMLButtonElement>(".project-trigger").click());
    act(() => [...el.querySelectorAll<HTMLButtonElement>(".project-menu [role='menuitem']")].find((b) => b.textContent?.startsWith("Chat"))!.click());
    expect($(".new-task-head h1").textContent).toBe("What's on your mind?");
    expect($(".project-trigger").textContent).toBe("Chat");
    expect(stored(RAIL_SURFACE_KEY)).toBe("chat");

    // Picking a project from the same menu goes back to Work in that project.
    act(() => $<HTMLButtonElement>(".project-trigger").click());
    act(() => [...el.querySelectorAll<HTMLButtonElement>(".project-menu [role='menuitem']")].find((b) => b.textContent?.startsWith("repo"))!.click());
    expect($(".new-task-head h1").textContent).toBe("What's on your mind?");
    expect($(".project-trigger").textContent).toBe("repo");
    expect(stored(RAIL_SURFACE_KEY)).toBe("work");

    // Opening a Chat thread makes the next New thread default to Chat.
    act(() => tabOf("Chat 1").click());
    await flush();
    act(() => newThread().click());
    await flush();
    expect($(".project-trigger").textContent).toBe("Chat");

    // An invalid stored kind falls back to Work.
    await remount(() => {
      localStorage.setItem(RAIL_SURFACE_KEY, JSON.stringify("bogus"));
      localStorage.setItem("apollo.activeTab", JSON.stringify(null));
    });
    // Both kinds share the heading; the project menu says which one it is.
    expect($(".new-task-head h1").textContent).toBe("What's on your mind?");
    expect($(".project-trigger").textContent).toBe("No folder");
  });
});
