// @vitest-environment jsdom
// The unified Pure Codex rail: Chat and Work threads share one list in project folders (General last), search spans
// every thread, agents stay nested under their chat, and Organize switches between project folders and one Recents list.
// The calm pass: no pin icons, twisties only where agents nest, Recents capped with Show more, Working only while
// something runs, and the footer's Usage, Artifacts and Redzone as one row of icons.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@apollo/protocol";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { PINS_SHOWN, RAIL_PINS_EXPANDED_KEY, RAIL_WORK_GROUP_KEY, RECENTS_SHOWN, SessionRail, type RailLink, type Unseen } from "../views/SessionRail";
import { comparePins, movePin, pinOrderWrites } from "../views/desk/pins";
import { railSurfaceOf } from "../views/surface";
import { presentationParent, presentationChild, presentationSnapshot as snap } from "./fixtures/presentation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

const now = new Date().toISOString();
const thread = (id: string, title: string, extra: Partial<Thread> = {}): Thread => ({ ...presentationParent, id, title, updatedAt: now, ...extra });

const workChat = thread("work-1", "Fix the build");
const chatChat = thread("chat-1", "Dinner ideas", { surface_v1: "chat", projectRoot: null });

function setup(threads: Thread[]) {
  const store = new Store();
  store.patch({ connState: "open" });
  for (const t of threads) store.applySnapshot(snap(t, []));
  return store;
}

async function mount(store: Store, props: { activeId?: string; links?: RailLink[]; footer?: ReactNode; unseen?: Unseen; call?: (method: string, params: unknown) => Promise<unknown> } = {}) {
  const onNew = vi.fn();
  const call = vi.fn(props.call ?? (async () => ({})));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(
    <AppContext value={{ store, call: call as unknown as Call, openSettings: () => {} }}>
      <SessionRail activeId={props.activeId ?? null} unseen={props.unseen ?? new Map()} onOpen={() => {}} onNew={onNew} footer={props.footer ?? null} links={props.links} />
    </AppContext>,
  ));
  const titles = () => [...el.querySelectorAll(".session .session-title")].map((n) => n.textContent);
  const groups = () => [...el.querySelectorAll<HTMLElement>(".rail-list .group")].map((g) => g.getAttribute("aria-label") ?? g.querySelector(".rail-section")?.textContent);
  return { el, onNew, call, titles, groups };
}

async function search(el: HTMLElement, text: string) {
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Search chats"]')!.click());
  const input = el.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

describe("unified rail", () => {
  it("has no Chat | Work switch: New session and Search lead, then one Recents list by default", async () => {
    const { el, onNew } = await mount(setup([workChat, chatChat]));
    expect(el.querySelector('[role="radiogroup"]')).toBeNull();
    expect(el.querySelector('[role="radio"]')).toBeNull();
    const nav = [...el.querySelectorAll<HTMLButtonElement>(".rail-nav .rail-nav-btn")];
    expect(nav.map((b) => b.querySelector(".rail-nav-btn-left")?.textContent)).toEqual(["New session", "Search"]);
    await act(async () => nav[0]!.click());
    expect(onNew).toHaveBeenCalledOnce();
    expect(el.querySelector(".rail-threads-label")!.textContent).toBe("Recents");
    expect(el.querySelector('section.rail-recents[aria-label="Recents"]')).not.toBeNull();
    expect(el.querySelector(".rail-project-group")).toBeNull();
    expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBeNull();
  });

  it("lists Chat and Work threads together, each in its project folder with No folder last", async () => {
    localStorage.setItem(RAIL_WORK_GROUP_KEY, "projects");
    const { titles, groups } = await mount(setup([workChat, chatChat]));
    expect(titles().sort()).toEqual(["Dinner ideas", "Fix the build"]);
    expect(groups().at(-1)).toBe("No folder");
  });

  it("search covers every thread, and Escape closes it", async () => {
    const both = [thread("w", "Plan trip code"), thread("c", "Plan trip", { surface_v1: "chat" }), thread("x", "Unrelated")];
    const { el, titles } = await mount(setup(both));
    const input = await search(el, "plan");
    expect(titles().sort()).toEqual(["Plan trip", "Plan trip code"]);
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(el.querySelector('input[aria-label="Search chats"]')).toBeNull();
    expect(titles()).toHaveLength(3);
  });

  it("a running thread lists under Working, once", async () => {
    const running = thread("chat-run", "Writing a poem", { surface_v1: "chat", status: "running" });
    const { el, titles } = await mount(setup([running, workChat]));
    expect(el.querySelector('section[aria-label="Working"]')?.textContent).toContain("Writing a poem");
    expect(titles().filter((t) => t === "Writing a poem")).toHaveLength(1);
  });

  it("a Chat thread's subagent is never a row of its own", async () => {
    const parent = thread("parent", "Trip planner", { surface_v1: "chat" });
    const child = presentationChild("helper-agent", { updatedAt: now });
    const store = setup([parent, child]);
    expect(railSurfaceOf(child, store.getState().threads)).toBe("chat");
    const { titles } = await mount(store);
    expect(titles()).toEqual(["Trip planner"]);
  });

  it("shows one empty state", async () => {
    const { el } = await mount(setup([]));
    expect(el.querySelector(".rail-empty")!.textContent).toBe("No sessions yet. Start one with New session.");
  });

  it("lists a former Juno thread as an ordinary row", async () => {
    const former = thread("home-1", "Juno", { surface_v1: "chat" });
    const { el, titles } = await mount(setup([former, workChat]));
    expect(titles()).toContain("Juno");
    expect(el.querySelector(".juno-row")).toBeNull();
  });

  it("Organize is a small header menu: By project groups by folder, Recent first returns to Recents, each remembered", async () => {
    const { el, groups } = await mount(setup([workChat, chatChat]));
    expect(el.querySelector(".rail-group-bar")).toBeNull();
    expect(groups()).toEqual(["Recents"]);
    const organize = el.querySelector<HTMLButtonElement>(".rail-threads-head button.rail-organize")!;
    expect(organize.getAttribute("aria-haspopup")).toBe("menu");
    const items = () => [...el.querySelectorAll<HTMLButtonElement>('.rail-organize-menu [role="menuitemradio"]')];
    await act(async () => organize.click());
    expect(organize.getAttribute("aria-expanded")).toBe("true");
    expect(items().map((b) => [b.textContent, b.getAttribute("aria-checked")])).toEqual([["By project", "false"], ["Recent first", "true"]]);
    // No Working-only filter: the Working section already lists what runs.
    expect(el.querySelector(".rail-organize-menu")!.textContent).not.toMatch(/working/i);
    await act(async () => items()[0]!.click());
    expect(el.querySelector(".rail-organize-menu")).toBeNull();
    expect(groups().at(-1)).toBe("No folder");
    expect(el.querySelector(".rail-threads-label")!.textContent).toBe("Sessions");
    expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBe("projects");
    // Escape closes the menu without choosing.
    await act(async () => organize.click());
    await act(async () => el.querySelector(".rail-organize-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(el.querySelector(".rail-organize-menu")).toBeNull();
    expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBe("projects");
    await act(async () => organize.click());
    await act(async () => items()[1]!.click());
    expect(groups()).toEqual(["Recents"]);
    expect(localStorage.getItem(RAIL_WORK_GROUP_KEY)).toBe("recent");
  });
});

describe("calm sidebar", () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const many = (n: number) => Array.from({ length: n }, (_, i) => thread(`r${i}`, `Session ${i}`, { updatedAt: minutesAgo(i) }));

  it("Recents shows the newest eight, then Show N more and Show less; search shows every match", async () => {
    const { el, titles } = await mount(setup(many(12)));
    expect(RECENTS_SHOWN).toBe(8);
    expect(titles()).toEqual(Array.from({ length: 8 }, (_, i) => `Session ${i}`));
    const more = el.querySelector<HTMLButtonElement>('section[aria-label="Recents"] .rail-show-more')!;
    expect(more.textContent).toBe("Show 4 more");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await act(async () => more.click());
    expect(titles()).toHaveLength(12);
    expect(more.textContent).toBe("Show less");
    await act(async () => more.click());
    expect(titles()).toHaveLength(8);
    await search(el, "session 1");
    expect(titles().sort()).toEqual(["Session 1", "Session 10", "Session 11"]);
    expect(el.querySelector(".rail-show-more")).toBeNull();
  });

  it("Recents keeps the open session in view past the cap and counts only what it hides", async () => {
    const { el, titles } = await mount(setup(many(10)), { activeId: "r9" });
    expect(titles()).toEqual([...Array.from({ length: 8 }, (_, i) => `Session ${i}`), "Session 9"]);
    expect(el.querySelector(".rail-show-more")!.textContent).toBe("Show 1 more");
  });

  it("By project keeps every folder and row; no row carries a pin icon", async () => {
    localStorage.setItem(RAIL_WORK_GROUP_KEY, "projects");
    const pinned = thread("pin", "Pinned one", { pinned: true });
    const { el, groups } = await mount(setup([...many(10), pinned]));
    expect(groups()[0]).toBe("Pinned");
    expect(groups()).toHaveLength(2);
    expect(el.querySelectorAll(".rail-project-group .session")).toHaveLength(10);
    expect(el.querySelector(".rail-show-more")).toBeNull();
    expect(el.querySelector(".session-pin")).toBeNull();
    expect(el.querySelector(".rail-pinned .rail-section")!.textContent).toBe("Pinned");
  });

  it("orders sections Needs you, Working, Pinned, then Recents, each chat once; Working disappears when nothing runs", async () => {
    const store = setup([
      thread("q", "Quiet", { updatedAt: minutesAgo(4) }),
      thread("pn", "Pinned quiet", { pinned: true, updatedAt: minutesAgo(3) }),
      thread("run", "Running", { status: "running", updatedAt: minutesAgo(2) }),
      thread("ask", "Asking", { status: "waiting_approval", updatedAt: minutesAgo(1) }),
    ]);
    const { el, groups, titles } = await mount(store);
    expect(groups()).toEqual(["Needs you", "Working", "Pinned", "Recents"]);
    expect(titles()).toEqual(["Asking", "Running", "Pinned quiet", "Quiet"]);
    await act(async () => store.setThreads(Object.values(store.getState().threads).map((v) => (v.thread.id === "run" ? { ...v.thread, status: "idle" as const } : v.thread))));
    expect(groups()).toEqual(["Needs you", "Pinned", "Recents"]);
    expect(el.querySelector('section[aria-label="Working"]')).toBeNull();
    // The finished chat returns to Recents; still each chat once.
    expect([...el.querySelectorAll('section[aria-label="Recents"] .session-title')].map((n) => n.textContent)).toEqual(["Running", "Quiet"]);
    expect(titles()).toHaveLength(4);
  });

  it("a pinned chat stays in Pinned while it runs or waits; Working and Needs you list only unpinned chats", async () => {
    const store = setup([
      thread("pr", "Pinned running", { pinned: true, status: "running", updatedAt: minutesAgo(1) }),
      thread("pw", "Pinned waiting", { pinned: true, status: "waiting_approval", updatedAt: minutesAgo(2) }),
      thread("pa", "Pinned with agents", { pinned: true, updatedAt: minutesAgo(3) }),
      presentationChild("pa-kid", { parentThreadId: "pa", status: "running", updatedAt: now }),
      thread("ur", "Unpinned running", { status: "running" }),
    ]);
    const { el, groups, titles } = await mount(store);
    expect(groups()).toEqual(["Working", "Pinned"]);
    expect([...el.querySelectorAll('section[aria-label="Working"] .session-title')].map((n) => n.textContent)).toEqual(["Unpinned running"]);
    expect([...el.querySelectorAll(".rail-pinned .session-title")].map((n) => n.textContent)).toEqual(["Pinned running", "Pinned waiting", "Pinned with agents"]);
    // The dots still say what each pin is doing.
    const dot = (title: string) => [...el.querySelectorAll(".rail-pinned .session")].find((r) => r.querySelector(".session-title")?.textContent === title)!.querySelector(".session-dot")!.className;
    expect(dot("Pinned running")).toContain("running");
    expect(dot("Pinned waiting")).toContain("needs");
    expect(dot("Pinned with agents")).toContain("running");
    expect(titles().filter((t) => t?.startsWith("Pinned"))).toHaveLength(3);
  });

  it("Working lists only what runs; a chat whose agents are only paused stays in its folder, and Needs you still shows", async () => {
    localStorage.setItem(RAIL_WORK_GROUP_KEY, "projects");
    const paused = thread("pp", "Paused agents chat");
    const pausedKid = presentationChild("pk", { parentThreadId: "pp", status: "running", agentPaused: true, updatedAt: now });
    const waiting = thread("ww", "Waiting chat", { status: "waiting_approval" });
    const { el } = await mount(setup([paused, pausedKid, waiting]));
    expect(el.querySelector('section[aria-label="Working"]')).toBeNull();
    expect(el.querySelector('section[aria-label="Needs you"]')!.textContent).toContain("Waiting chat");
    expect(el.querySelector(".rail-project-group")!.textContent).toContain("Paused agents chat");
  });

  it("the footer is one row of icon buttons, each named and still pressing its view", async () => {
    const usage = vi.fn();
    const links: RailLink[] = [
      { label: "Usage", icon: "usage", onClick: usage, title: "Usage and limits" },
      { label: "Artifacts", icon: "stack", onClick: () => {}, pressed: true },
      { label: "Redzone", icon: "pulse", onClick: () => {} },
    ];
    const { el } = await mount(setup([workChat]), { links, footer: <button type="button" className="dk-acct">Settings</button> });
    const row = el.querySelector('.rail-foot .rail-links[role="group"]')!;
    const buttons = [...row.querySelectorAll<HTMLButtonElement>("button.rail-link")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Usage", "Artifacts", "Redzone"]);
    expect(buttons.every((b) => b.querySelector(".sr-only") && b.querySelector("svg, .icon"))).toBe(true);
    expect(buttons.map((b) => b.title)).toEqual(["Usage · Usage and limits", "Artifacts", "Redzone"]);
    expect(buttons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(row.querySelector(".rail-nav-btn")).toBeNull();
    await act(async () => buttons[0]!.click());
    expect(usage).toHaveBeenCalledOnce();
    // The account row follows, untouched.
    expect(el.querySelector(".rail-foot")!.lastElementChild!.textContent).toBe("Settings");
  });

  it("renders no footer icon row when there is nothing to open", async () => {
    const { el } = await mount(setup([workChat]));
    expect(el.querySelector(".rail-links")).toBeNull();
  });
});

describe("Pinned order, cap and reorder", () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  /** Pins p0…p(n-1), p0 newest, none ordered yet. */
  const pins = (n: number, extra: (i: number) => Partial<Thread> = () => ({})) =>
    Array.from({ length: n }, (_, i) => thread(`p${i}`, `Pin ${i}`, { pinned: true, updatedAt: minutesAgo(i), ...extra(i) }));
  const pinTitles = (el: HTMLElement) => [...el.querySelectorAll(".rail-pinned .session.pin-row .session-title")].map((n) => n.textContent);
  const pinRow = (el: HTMLElement, title: string) => [...el.querySelectorAll<HTMLElement>(".rail-pinned .session.pin-row")].find((r) => r.querySelector(".session-title")?.textContent === title)!;
  const openMenu = async (el: HTMLElement, title: string) => act(async () => pinRow(el, title).querySelector<HTMLButtonElement>(".row-more")!.click());
  const menuLabels = (el: HTMLElement) => [...el.querySelectorAll('.row-menu [role="menuitem"]')].map((b) => b.textContent?.replace(/F2$/, ""));
  const menuItem = (el: HTMLElement, label: string) => [...el.querySelectorAll<HTMLButtonElement>('.row-menu [role="menuitem"]')].find((b) => b.textContent === label)!;
  const updates = (call: ReturnType<typeof vi.fn>) => call.mock.calls.filter((c) => c[0] === "thread/update").map((c) => c[1]);

  it("comparePins puts ordered pins first, lowest first, then unordered ones newest first", () => {
    const t = (id: string, updatedAt: string, pinOrder_v1?: number | null) => ({ id, updatedAt, pinOrder_v1 });
    const list = [t("old", "2026-01-01"), t("two", "2026-01-02", 2), t("new", "2026-01-05", null), t("zero", "2026-01-03", 0)];
    expect([...list].sort(comparePins).map((x) => x.id)).toEqual(["zero", "two", "new", "old"]);
    expect(movePin(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(movePin(["a", "b", "c"], "a", null)).toEqual(["b", "c", "a"]);
    expect(movePin(["a", "b"], "x", "a")).toEqual(["a", "b"]);
    // Only pins whose number changes are written.
    expect(pinOrderWrites(["a", "b", "c"], (id) => ({ id, updatedAt: "", pinOrder_v1: id === "a" ? 0 : id === "b" ? 5 : null })))
      .toEqual([{ threadId: "b", pinOrder_v1: 1 }, { threadId: "c", pinOrder_v1: 2 }]);
  });

  it("lists ordered pins by pinOrder_v1, then unordered pins in today's newest-first order", async () => {
    const { el } = await mount(setup(pins(4, (i) => ({ pinOrder_v1: i === 3 ? 0 : i === 1 ? 1 : null }))));
    expect(pinTitles(el)).toEqual(["Pin 3", "Pin 1", "Pin 0", "Pin 2"]);
  });

  it("shows exactly the first five pins, then a quiet Show N more that opens the rest inline and is remembered", async () => {
    expect(PINS_SHOWN).toBe(5);
    const store = setup(pins(7));
    // The open session past the cap stays behind Show more; the button says so.
    const first = await mount(store, { activeId: "p6" });
    expect(pinTitles(first.el)).toEqual(["Pin 0", "Pin 1", "Pin 2", "Pin 3", "Pin 4"]);
    const more = first.el.querySelector<HTMLButtonElement>(".rail-pinned .rail-pins-more")!;
    expect(more.textContent).toBe("Show 2 more");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(more.classList.contains("holds-active")).toBe(true);
    await act(async () => more.click());
    expect(pinTitles(first.el)).toHaveLength(7);
    expect(more.textContent).toBe("Show less");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem(RAIL_PINS_EXPANDED_KEY)).toBe("true");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const again = await mount(store);
    expect(pinTitles(again.el)).toHaveLength(7);
    await act(async () => again.el.querySelector<HTMLButtonElement>(".rail-pins-more")!.click());
    expect(pinTitles(again.el)).toHaveLength(5);
    expect(localStorage.getItem(RAIL_PINS_EXPANDED_KEY)).toBe("false");
    // Search shows every matching pin and no Show more.
    await search(again.el, "pin");
    expect(pinTitles(again.el)).toHaveLength(7);
    expect(again.el.querySelector(".rail-pins-more")).toBeNull();
  });

  it("five pins or fewer show no Show more", async () => {
    const { el } = await mount(setup(pins(5)));
    expect(pinTitles(el)).toHaveLength(5);
    expect(el.querySelector(".rail-pins-more")).toBeNull();
  });

  it("Show more carries the strongest dot of the pins it hides, agents included; running only when nothing else", async () => {
    const dotOf = (el: HTMLElement) => el.querySelector(".rail-pins-more .session-dot")?.className.replace("session-dot ", "") ?? null;
    // Hidden: one unread, one running.
    const unseen: Unseen = new Map([["p5", "completed"]]);
    let m = await mount(setup(pins(7, (i) => (i === 6 ? { status: "running" } : {}))), { unseen });
    expect(dotOf(m.el)).toBe("unread");
    expect(m.el.querySelector(".rail-pins-more .session-dot")!.getAttribute("aria-label")).toBe("New activity");
    act(() => root?.unmount());
    // Only running hidden.
    m = await mount(setup(pins(6, (i) => (i === 5 ? { status: "running" } : {}))));
    expect(dotOf(m.el)).toBe("running");
    act(() => root?.unmount());
    // A hidden pin's agent waiting on the owner outranks a hidden failure.
    const failed: Unseen = new Map([["p5", "error"]]);
    const kid = presentationChild("kid", { parentThreadId: "p6", status: "waiting_approval", updatedAt: now });
    m = await mount(setup([...pins(7), kid]), { unseen: failed });
    expect(dotOf(m.el)).toBe("needs");
    act(() => root?.unmount());
    // Nothing to say: no dot; and none once the rest is shown.
    m = await mount(setup(pins(7)));
    expect(dotOf(m.el)).toBeNull();
    localStorage.setItem(RAIL_PINS_EXPANDED_KEY, "true");
    act(() => root?.unmount());
    m = await mount(setup(pins(7)), { unseen });
    expect(dotOf(m.el)).toBeNull();
  });

  it("the row menu moves a pin up or down, renumbering every pin, and gives focus back to the moved row", async () => {
    const { el, call } = await mount(setup(pins(3)));
    expect(pinTitles(el)).toEqual(["Pin 0", "Pin 1", "Pin 2"]);
    // The first pin has no Move up and the last no Move down.
    await openMenu(el, "Pin 0");
    expect(menuLabels(el).slice(0, 3)).toEqual(["Unpin", "Move down", "Rename"]);
    await act(async () => el.querySelector(".row-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await openMenu(el, "Pin 2");
    expect(menuLabels(el).slice(0, 3)).toEqual(["Unpin", "Move up", "Rename"]);
    await act(async () => menuItem(el, "Move up").click());
    expect(el.querySelector(".row-menu")).toBeNull();
    expect(updates(call)).toEqual([
      { threadId: "p0", pinOrder_v1: 0 },
      { threadId: "p2", pinOrder_v1: 1 },
      { threadId: "p1", pinOrder_v1: 2 },
    ]);
    // Shown at once, before the threads come back.
    expect(pinTitles(el)).toEqual(["Pin 0", "Pin 2", "Pin 1"]);
    expect(document.activeElement).toBe(pinRow(el, "Pin 2").querySelector(".row-more"));
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(el.querySelector('[aria-live="polite"]')!.textContent).toBe("Pin 2 moved to 2 of 3 in Pinned");
    // Keyboard only: the menu opens from ⋯ with Enter and its items are reachable with arrows.
    await openMenu(el, "Pin 0");
    expect(document.activeElement?.textContent).toBe("Unpin");
    await act(async () => el.querySelector(".row-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement?.textContent).toBe("Move down");
  });

  it("a moved pin keeps its place when the core's updates arrive, and a later pin joins after it", async () => {
    const store = setup(pins(2));
    const { el } = await mount(store, {});
    await openMenu(el, "Pin 1");
    await act(async () => menuItem(el, "Move up").click());
    expect(pinTitles(el)).toEqual(["Pin 1", "Pin 0"]);
    const saved = (id: string, order: number) => ({ ...store.getState().threads[id]!.thread, pinOrder_v1: order });
    await act(async () => store.setThreads([saved("p1", 0), saved("p0", 1)]));
    expect(pinTitles(el)).toEqual(["Pin 1", "Pin 0"]);
    // A newly pinned chat (no order yet) lists after the ordered pins, even though it is newest.
    await act(async () => store.setThreads([saved("p1", 0), saved("p0", 1), thread("fresh", "Fresh pin", { pinned: true })]));
    expect(pinTitles(el)).toEqual(["Pin 1", "Pin 0", "Fresh pin"]);
  });

  it("a failed reorder says so and the list returns to the saved order", async () => {
    const { el } = await mount(setup(pins(3)), { call: async () => { throw new Error("core said no"); } });
    await openMenu(el, "Pin 1");
    await act(async () => menuItem(el, "Move down").click());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(el.querySelector('.rail-error[role="alert"]')!.textContent).toBe("Reorder failed: core said no");
    expect(pinTitles(el)).toEqual(["Pin 0", "Pin 1", "Pin 2"]);
  });

  it("dragging a pin by its grip drops it before or after another pin; a drop in place writes nothing", async () => {
    const { el, call } = await mount(setup(pins(4)));
    const data = { effectAllowed: "", dropEffect: "", setData: vi.fn(), setDragImage: vi.fn() };
    const drag = (type: string, target: Element, clientY = 0) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      Object.defineProperty(e, "dataTransfer", { value: data });
      target.dispatchEvent(e);
      return e;
    };
    // Every pin row is 20px tall, stacked from y=0.
    [...el.querySelectorAll<HTMLElement>(".rail-pinned .session.pin-row")].forEach((r, i) => {
      r.getBoundingClientRect = () => ({ top: i * 20, bottom: i * 20 + 20, height: 20, left: 0, right: 200, width: 200, x: 0, y: i * 20, toJSON() {} });
    });
    const grip = pinRow(el, "Pin 0").querySelector(".pin-grip")!;
    expect(grip.getAttribute("draggable")).toBe("true");
    expect(grip.getAttribute("aria-hidden")).toBe("true");
    await act(async () => void drag("dragstart", grip, 5));
    expect(data.setData).toHaveBeenCalledWith("text/plain", "Pin 0");
    expect(pinRow(el, "Pin 0").classList.contains("pin-dragging")).toBe(true);
    expect(el.querySelector(".rail-pinned")!.classList.contains("pin-drag-active")).toBe(true);
    // Over its own lower half, or the next pin's upper half, nothing would change: no marker.
    let over = await act(async () => drag("dragover", pinRow(el, "Pin 1"), 22));
    expect(over.defaultPrevented).toBe(true);
    expect(el.querySelector(".pin-drop-before, .pin-drop-after")).toBeNull();
    // Over Pin 2's lower half: the marker sits after it.
    over = await act(async () => drag("dragover", pinRow(el, "Pin 2"), 55));
    expect(pinRow(el, "Pin 2").classList.contains("pin-drop-after")).toBe(true);
    await act(async () => void drag("drop", pinRow(el, "Pin 2"), 55));
    await act(async () => void drag("dragend", grip));
    expect(pinTitles(el)).toEqual(["Pin 1", "Pin 2", "Pin 0", "Pin 3"]);
    expect(updates(call)).toEqual([
      { threadId: "p1", pinOrder_v1: 0 },
      { threadId: "p2", pinOrder_v1: 1 },
      { threadId: "p0", pinOrder_v1: 2 },
      { threadId: "p3", pinOrder_v1: 3 },
    ]);
    expect(el.querySelector(".pin-dragging, .pin-drop-before, .pin-drop-after, .pin-drag-active")).toBeNull();
    // A drop in place writes nothing.
    const before = updates(call).length;
    const grip3 = pinRow(el, "Pin 3").querySelector(".pin-grip")!;
    await act(async () => void drag("dragstart", grip3, 65));
    await act(async () => void drag("dragover", pinRow(el, "Pin 3"), 62));
    await act(async () => void drag("drop", pinRow(el, "Pin 3"), 62));
    expect(updates(call)).toHaveLength(before);
    // Only Pinned rows drag; Recents rows have no grip.
    expect(el.querySelector('section[aria-label="Recents"] .pin-grip')).toBeNull();
  });

  it("an unpinned chat's menu offers no Move up or Move down", async () => {
    const { el } = await mount(setup([...pins(2), thread("u", "Unpinned")]));
    const row = [...el.querySelectorAll<HTMLElement>(".session")].find((r) => r.querySelector(".session-title")?.textContent === "Unpinned")!;
    await act(async () => row.querySelector<HTMLButtonElement>(".row-more")!.click());
    expect(menuLabels(el)).not.toContain("Move up");
    expect(menuLabels(el)).not.toContain("Move down");
  });
});
