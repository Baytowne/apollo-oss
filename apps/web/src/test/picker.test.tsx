// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { Picker } from "../views/Picker";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

it("chooses access with styled options rather than a native select", async () => {
  const selected: string[] = [];
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const options = [
    { value: "low", label: "Ask before commands", detail: "Commands need approval" },
    { value: "off", label: "Ask before edits", detail: "Edits and commands need approval" },
  ];
  await act(async () => root!.render(<Picker label="Access" value="low" options={options} onChange={(v) => selected.push(v)} />));
  expect(el.querySelector("select")).toBeNull();
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Access"]')!.click());
  expect(el.querySelector('[role="listbox"]')).not.toBeNull();
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')][1]!.click());
  expect(selected).toEqual(["off"]);
  expect(el.querySelector('[role="listbox"]')).toBeNull();
});

it("searches models and supports arrow, enter and escape", async () => {
  const selected: string[] = [];
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const options = [{ value: "a", label: "Local Fast" }, { value: "b", label: "Claude Haiku" }, { value: "c", label: "Claude Sonnet" }];
  await act(async () => root!.render(<Picker label="Model" value="a" options={options} searchable onChange={(v) => selected.push(v)} />));
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  const input = el.querySelector<HTMLInputElement>('[aria-label="Search model"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, "claude"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(el.querySelectorAll('[role="option"]')).toHaveLength(2);
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(selected).toEqual(["c"]);
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  await act(async () => el.querySelector<HTMLInputElement>('[aria-label="Search model"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(el.querySelector('[role="listbox"]')).toBeNull();
});

it("lists suggestions first and keeps every option reachable through show-all and search", async () => {
  const selected: string[] = [];
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const options = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map((label) => ({ value: `p/${label.toLowerCase()}`, label }));
  await act(async () => root!.render(<Picker label="Model" value="p/charlie" options={options} suggested={["p/echo", "p/charlie", "p/gone"]} moreLabel="All models" searchable onChange={(v) => selected.push(v)} />));
  const names = () => [...el.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  const key = (k: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  expect(names()).toEqual(["Echo", "Charlie"]);
  // The current value is active; one step down is the show-all row.
  await key("ArrowDown");
  await key("Enter");
  expect(names()).toEqual(["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
  expect(document.activeElement).toBe(el.querySelector('[aria-label="Search model"]'));
  await key("Escape");
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  expect(names()).toEqual(["Echo", "Charlie"]);
  const input = el.querySelector<HTMLInputElement>('[aria-label="Search model"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, "p/del"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(names()).toEqual(["Delta"]);
  await key("Enter");
  expect(selected).toEqual(["p/delta"]);
});

/**
 * A browser's focus() and scrollIntoView() scroll every scrollable ancestor, clipped panes included, unless focus is
 * told preventScroll. jsdom scrolls nothing, so this stands in for that, the bug that pushed the new-session page off
 * screen when its model picker opened.
 */
function scrollingAncestors() {
  const focus = HTMLElement.prototype.focus;
  const had = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  const scroll = (from: Element) => { for (let p = from.parentElement; p; p = p.parentElement) p.scrollTop += 200; };
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) { if (!options?.preventScroll) scroll(this); focus.call(this, options); };
  Element.prototype.scrollIntoView = function (this: Element) { scroll(this); };
  return () => {
    HTMLElement.prototype.focus = focus;
    if (had) Object.defineProperty(Element.prototype, "scrollIntoView", had);
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  };
}

const box = (top: number, height: number, left = 0, width = 300) => ({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON() { return this; } }) as DOMRect;

it("opens and moves through a long list by scrolling only the list, never the page around it", async () => {
  // A 200px list of 40px rows at y=100: a row's box follows its index and the list's own scrollTop.
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.getAttribute("role") === "listbox") return box(100, 200);
    const list = this.closest('[role="listbox"]');
    if (list && this.getAttribute("role") === "option") return box(100 + [...list.querySelectorAll('[role="option"]')].indexOf(this) * 40 - list.scrollTop, 40);
    return box(0, 0);
  };
  const restore = scrollingAncestors();
  try {
    const page = document.createElement("div"); page.style.overflow = "hidden"; document.body.append(page);
    const el = document.createElement("div"); page.append(el); root = createRoot(el);
    const options = Array.from({ length: 30 }, (_, i) => ({ value: `m${i}`, label: `Model ${i}` }));
    await act(async () => root!.render(<Picker label="Model" value="m25" options={options} searchable onChange={() => {}} />));
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
    const list = el.querySelector<HTMLElement>('[role="listbox"]')!;
    const outside = () => [page.scrollTop, document.body.scrollTop, document.documentElement.scrollTop];
    expect(document.activeElement).toBe(el.querySelector('[aria-label="Search model"]'));
    expect(outside()).toEqual([0, 0, 0]);
    // The chosen row (25: 1100–1140) is brought to the list's bottom edge (300).
    expect(list.scrollTop).toBe(840);
    const key = (k: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
    await key("ArrowDown");
    expect(list.querySelector(".active")!.textContent).toBe("Model 26");
    expect(list.scrollTop).toBe(880);
    await key("ArrowUp"); await key("ArrowUp"); await key("ArrowUp"); await key("ArrowUp"); await key("ArrowUp"); await key("ArrowUp");
    // Row 20 sits at 100 + 800 - 880 = 20, above the list: it scrolls up to the top edge.
    expect(list.querySelector(".active")!.textContent).toBe("Model 20");
    expect(list.scrollTop).toBe(800);
    for (let i = 0; i < 10; i++) await key("ArrowDown");
    expect(list.querySelector(".active")!.textContent).toBe("Model 0");
    expect(list.scrollTop).toBe(0);
    expect(outside()).toEqual([0, 0, 0]);
  } finally {
    restore();
    Element.prototype.getBoundingClientRect = rect;
  }
});

it("flips a menu with no room above to below its anchor, caps it to the room there and slides it inside the window", async () => {
  const style = document.createElement("style");
  style.textContent = ".picker { position: relative; } .picker-menu { position: absolute; bottom: calc(100% + 8px); }";
  document.head.append(style);
  const rect = Element.prototype.getBoundingClientRect;
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
  // The window is 1024×768 (jsdom). The picker sits 40px from the top at x=900, so its 340px menu overhangs the right.
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.classList.contains("picker")) return box(40, 30, 900, 120);
    if (this.classList.contains("picker-menu")) {
      const shift = parseFloat((this as HTMLElement).style.translate) || 0;
      return (this as HTMLElement).style.top ? box(78, 400, 900 + shift, 340) : box(-368, 400, 900 + shift, 340);
    }
    return box(0, 0);
  };
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return this.classList.contains("picker-menu") ? 400 : 0; } });
  Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get(this: Element) { return this.classList.contains("picker-menu") ? 900 : 0; } });
  try {
    const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
    await act(async () => root!.render(<Picker label="Access" value="a" options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} onChange={() => {}} />));
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Access"]')!.click());
    const menu = el.querySelector<HTMLElement>(".picker-menu")!;
    expect(menu.style.top).toBe("calc(100% + 8px)");
    expect(menu.style.bottom).toBe("auto");
    // Below: 768 - 70 - 8 gap - 8 edge = 682px of room; the menu's content is taller, so it scrolls inside.
    expect(menu.style.maxHeight).toBe("682px");
    expect(menu.style.overflowY).toBe("auto");
    // Its right edge (1240) comes back to 1016, 8px inside the window.
    expect(menu.style.translate).toBe("-224px 0");
  } finally {
    style.remove();
    Element.prototype.getBoundingClientRect = rect;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", height);
    Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
  }
});

it("opens a list at a whole first visible row when its height is not a row multiple", async () => {
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    if (this.getAttribute("role") === "listbox") return box(100, 185);
    const list = this.closest('[role="listbox"]');
    if (list && this.getAttribute("role") === "option") return box(100 + [...list.querySelectorAll('[role="option"]')].indexOf(this) * 40 - list.scrollTop, 40);
    return box(0, 0);
  };
  try {
    const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
    await act(async () => root!.render(<Picker label="Model" value="m25" options={Array.from({ length: 30 }, (_, i) => ({ value: `m${i}`, label: `Model ${i}` }))} searchable onChange={() => {}} />));
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
    const list = el.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(list.scrollTop).toBe(880);
    const visible = [...list.querySelectorAll('[role="option"]')].filter((row) => row.getBoundingClientRect().bottom > 100);
    expect(visible[0]!.getBoundingClientRect().top).toBe(100);
    expect(list.querySelector('.active')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(285);
  } finally { Element.prototype.getBoundingClientRect = rect; }
});
