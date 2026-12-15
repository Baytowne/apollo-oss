// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RedzoneAgent, RedzoneFeed, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { RedzoneTab } from "../views/Redzone";
import { HOLD_MS, countsLine, modelTag, newDirector, observe, pinAgent, swarmMixLine, swipe, tick, togglePin } from "../views/redzoneModel";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.useRealTimers(); });

const agent = (id: string, extra: Partial<RedzoneAgent> = {}): RedzoneAgent => ({ id, name: id.toUpperCase(), title: id, status: "running", activity: `${id} working`, needs: null, done: null, total: null, startedAt: "2026-11-09T10:00:00.000Z", endedAt: null, content: { id: `${id}-c0`, kind: "message", caption: `${id} says` }, ...extra });
const pic = (id: string, n: number) => ({ content: { id: `${id}-p${n}`, kind: "picture" as const, caption: `${id} picture ${n}`, picture: { id: `${id}-p${n}`, agentId: id, agentName: id.toUpperCase(), caption: `${id} picture ${n}`, name: "a.png", at: "2026-11-09T10:00:00.000Z", attachment: { id: `${id}-p${n}`, name: "a.png", mimeType: "image/png", size: 1 } } } });

it("opens on who needs the owner, otherwise a picture, and then holds the screen", () => {
  expect(observe(newDirector(), [agent("a"), agent("b", pic("b", 1))], 0).mainId).toBe("b");
  expect(observe(newDirector(), [agent("a", pic("a", 1)), agent("b", { status: "waiting" })], 0).mainId).toBe("b");
});

it("waits out the hold, then cuts in the agreed order: needs, failed, picture, finished, update", () => {
  const one = [agent("m"), agent("u"), agent("d"), agent("p"), agent("f")];
  let d = observe(newDirector(), one, 0);
  expect(d.mainId).toBe("m");
  d = observe(d, [agent("m"), agent("u", { content: { id: "u2", kind: "message", caption: "more" } }), agent("d", { status: "done" }), agent("p", pic("p", 1)), agent("f", { status: "failed" })], 1000);
  expect(d.mainId).toBe("m");
  expect(tick(d, HOLD_MS - 1).mainId).toBe("m");
  const order: (string | null)[] = [];
  let t = HOLD_MS;
  for (let i = 0; i < 4; i++) { d = tick(d, t); order.push(d.mainId); t += HOLD_MS; }
  expect(order).toEqual(["f", "p", "d", "u"]);
  expect(tick(d, t)).toBe(d);
});

it("needing the owner cuts at once and plays its moment, unless the owner has pinned", () => {
  let d = observe(newDirector(), [agent("a"), agent("b")], 0);
  const need = [agent("a"), agent("b", { status: "waiting" })];
  const cut = observe(d, need, 100);
  expect(cut.mainId).toBe("b");
  expect(cut.moment?.kind).toBe("needs");
  d = togglePin(d, 100);
  const pinned = observe(d, need, 200);
  expect(pinned.mainId).toBe("a");
  expect(tick(pinned, 10 * HOLD_MS).mainId).toBe("a");
  const back = togglePin(pinned, 300);
  expect(back.pinned).toBe(false);
  expect(tick(back, 300 + 1500).mainId).toBe("b");
});

it("steady updates on screen do not hold it there for ever", () => {
  let d = observe(newDirector(), [agent("a"), agent("b")], 0);
  d = observe(d, [agent("a"), agent("b", pic("b", 1))], 1000);
  d = observe(d, [agent("a", { content: { id: "a2", kind: "message", caption: "x" } }), agent("b", pic("b", 1))], HOLD_MS - 500);
  expect(tick(d, HOLD_MS).mainId).toBe("b");
});

it("a tile or swipe pins; an agent leaving the feed frees the screen", () => {
  const list = [agent("a"), agent("b"), agent("c")];
  let d = observe(newDirector(), list, 0);
  d = pinAgent(d, "c", 10);
  expect([d.mainId, d.pinned]).toEqual(["c", true]);
  d = swipe(d, list, 1, 20);
  expect([d.mainId, d.pinned]).toEqual(["a", true]);
  d = swipe(d, list, -1, 30);
  expect(d.mainId).toBe("c");
  d = observe(d, [agent("a"), agent("b")], 40);
  expect([d.mainId, d.pinned]).toEqual(["a", false]);
});

it("counts what is live and what needs the owner", () => {
  expect(countsLine([agent("a"), agent("b", { status: "waiting" }), agent("c", { status: "failed" }), agent("d", { status: "done" })])).toBe("2 live · 1 needs you · 1 failed · 1 done");
});

const thread = { id: "t1", title: "Province", projectRoot: null, projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "low", status: "running", createdAt: "2026-11-09T10:00:00.000Z", updatedAt: "2026-11-09T10:00:00.000Z", usage: null } as Thread;
async function mount(node: ReactNode, answer: (m: string, p: unknown) => unknown) {
  const calls: { method: string; params: unknown }[] = [];
  const opened: string[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return answer(method, params); }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {}, openThread: (id) => opened.push(id) }}>{node}</AppContext>));
  await act(async () => {});
  return { el, calls, opened };
}

it("the tab shows the main agent, tiles, highlights and needs bar, opens the agent's chat and asks only for changes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const main = agent("patrol", { status: "waiting", needs: "question", activity: "Publish to dev?", done: 6, total: 10, content: { id: "c", kind: "terminal", caption: "Tests pass", heading: "$ run", lines: [{ kind: "err", text: "FAIL npc_cap" }] } });
  const feed: RedzoneFeed = { version: 7, agents: [main, agent("camps", pic("camps", 1))], highlights: [{ id: "h", agentId: "camps", agentName: "CAMPS", caption: "Hill camp", name: "a.png", at: "2026-11-09T10:00:00.000Z", path: "/x/a.png" }] };
  const ui = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? feed : m === "attachment/get" ? { dataBase64: "AA==" } : m === "media/info" ? { mimeType: "image/png", size: 1, modifiedAt: 1 } : { dataBase64: "AA==" }));
  expect(ui.el.querySelector(".rz-who")!.textContent).toContain("PATROL");
  expect(ui.el.querySelector(".rz-caption")!.textContent).toBe("Tests pass");
  expect(ui.el.querySelector(".rz-line.is-err")!.textContent).toBe("FAIL npc_cap");
  expect(ui.el.querySelector(".rz-need")!.textContent).toContain("Publish to dev?");
  expect(ui.el.querySelector(".rz-counts")!.textContent).toBe("2 live · 1 needs you");
  expect(ui.el.querySelector(".rz-tile")!.getAttribute("aria-label")).toBe("Show CAMPS on the main screen");
  expect(ui.el.querySelector(".rz-frame em")!.textContent).toBe("CAMPS");
  expect(ui.el.querySelectorAll(".rz-cell").length).toBe(2);
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".rz-need button")!.click());
  expect(ui.opened).toEqual(["patrol"]);
  await act(async () => { vi.advanceTimersByTime(3_000); });
  const feeds = ui.calls.filter((c) => c.method === "redzone/feed").map((c) => c.params);
  expect(feeds).toEqual([{ threadId: "t1" }, { threadId: "t1", knownVersion: 7 }]);
});

it("swiping across the main picture moves to the next agent and does not open the viewer", async () => {
  const feed: RedzoneFeed = { version: 1, agents: [agent("a", pic("a", 1)), agent("b")], highlights: [] };
  Object.assign(URL, { createObjectURL: () => "blob:x" });
  const ui = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? feed : { dataBase64: "AA==" }));
  await act(async () => {});
  const stage = ui.el.querySelector<HTMLElement>(".rz-stage")!;
  const open = () => ui.el.querySelector<HTMLButtonElement>(".rz-pic-open")!;
  expect(open()).not.toBeNull();
  await act(async () => {
    stage.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 300 }));
    stage.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 100 }));
    open().click();
  });
  expect(ui.el.querySelector(".rz-lightbox")).toBeNull();
  expect(ui.el.querySelector(".rz-who")!.textContent).toContain("B");
  expect(ui.el.querySelector(".rz-live")!.textContent).toBe("PINNED");
});

it("a click on the main picture still opens the viewer", async () => {
  const feed: RedzoneFeed = { version: 1, agents: [agent("a", pic("a", 1))], highlights: [] };
  Object.assign(URL, { createObjectURL: () => "blob:x" });
  const ui = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? feed : { dataBase64: "AA==" }));
  await act(async () => {});
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".rz-pic-open")!.click());
  expect(ui.el.querySelector(".rz-lightbox")).not.toBeNull();
});

it("a pinned tile stays, and no agents or a turned-off plugin say so plainly", async () => {
  const ui = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? { version: 1, agents: [], highlights: [] } : undefined));
  expect(ui.el.textContent).toContain("No agents working right now");
  act(() => root?.unmount());
  const off = await mount(<RedzoneTab thread={thread} />, () => { throw new Error("Redzone is turned off in Settings → Plugins"); });
  expect(off.el.textContent).toBe("Redzone is turned off in Settings → Plugins");
});

it("lanes: a chat with a project asks for its repository's branches, shows them with their agents, and a moved lane pulses", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const lanes = { repo: "D:/Projects/Pompeii", base: "main", epoch: 4, error: null, lanes: [
    { branch: "props", head: "bbbbbbb", subject: "bowl in hand", when: "2026-11-11T07:30:00Z", ahead: 3, behind: 0, files: 5, agentId: "props", agentName: "PROPS", moved: true, base: false },
    { branch: "main", head: "aaaaaaa", subject: "added cards", when: "2026-11-01T07:30:00Z", ahead: 0, behind: 0, files: null, agentId: null, agentName: null, moved: false, base: true },
  ] };
  const feed: RedzoneFeed = { version: 3, agents: [agent("props", { branch: "props" }), agent("tags")], highlights: [], lanes };
  const withProject = { ...thread, projectRoot: "D:/Projects/Pompeii", connectionId: "pc" } as Thread;
  const ui = await mount(<RedzoneTab thread={withProject} />, (m) => (m === "redzone/feed" ? feed : undefined));
  expect(ui.calls[0]!.params).toEqual({ threadId: thread.id, repo: { connectionId: "pc", projectRoot: "D:/Projects/Pompeii" } });
  const strip = ui.el.querySelector(".rz-lanes")!;
  expect(strip.textContent).toContain("LANES · over main");
  const props = strip.querySelector(".rz-lane.is-moved")!;
  expect(props.textContent).toContain("props · PROPS");
  expect(props.textContent).toContain("+3 · 5 files");
  expect(strip.querySelector(".rz-lane.is-base")!.textContent).toContain("main");
  expect(ui.el.querySelector(".rz-stat")!.textContent).toContain("⎇ props");
  await act(async () => { vi.advanceTimersByTime(3_000); await Promise.resolve(); });
  expect(ui.calls.at(-1)!.params).toEqual({ threadId: thread.id, knownVersion: 3, repo: { connectionId: "pc", projectRoot: "D:/Projects/Pompeii" }, knownLanes: 4 });
  act(() => root?.unmount());
  // Without a project and without a chosen repository, no lanes are asked for.
  const plain = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? { version: 1, agents: [agent("a")], highlights: [] } : undefined));
  expect(plain.calls[0]!.params).toEqual({ threadId: thread.id });
  expect(plain.el.querySelector(".rz-lanes")).toBeNull();
});

it("shows model/tier chips, local vs cloud mix, and supports inline steering and stop/stop-all", async () => {
  expect(modelTag("ollama/@mini/Local-Fast", "fast_scout")).toEqual({ label: "Local-Fast · $0", kind: "local" });
  expect(modelTag("custom-9dafafa1/deepseek-v4.1-flash-abliterated")).toEqual({ label: "deepseek-v4.1-flash · ablit", kind: "abliterated" });
  expect(modelTag("grok/grok-4.7", "builder")).toEqual({ label: "grok-4.7 · builder", kind: "cloud" });
  expect(swarmMixLine([agent("a", { model: "ollama/@mini/Local-Fast" }), agent("b", { model: "grok/grok-4.7" })])).toBe("1 local ($0) · 1 cloud");

  const feed: RedzoneFeed = {
    version: 2,
    agents: [
      agent("lane1", { model: "ollama/@mini/Local-Fast", role: "fast_scout" }),
      agent("lane2", { model: "custom-9dafafa1/deepseek-v4.1-flash-abliterated" }),
    ],
    highlights: [],
  };
  const ui = await mount(<RedzoneTab thread={thread} />, (m) => (m === "redzone/feed" ? feed : { ok: true, itemId: "i1" }));
  expect(ui.el.querySelector(".rz-model.is-local")!.textContent).toBe("Local-Fast · $0");
  expect(ui.el.querySelector(".rz-counts")!.textContent).toContain("1 local ($0) · 1 cloud");

  // Inline quick-steer sends thread/steer directly to the main agent.
  const input = ui.el.querySelector<HTMLInputElement>(".rz-steer input")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, "Check auth.ts next");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    ui.el.querySelector<HTMLFormElement>(".rz-steer")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(ui.calls.find((c) => c.method === "thread/steer")?.params).toEqual({ threadId: "lane1", text: "Check auth.ts next" });

  // Stop all aborts all live workers.
  const stopAll = ui.el.querySelector<HTMLButtonElement>(".rz-round.is-danger")!;
  expect(stopAll.textContent).toBe("Stop all");
  await act(async () => stopAll.click());
  const aborts = ui.calls.filter((c) => c.method === "thread/abort").map((c) => (c.params as { threadId: string }).threadId).sort();
  expect(aborts).toEqual(["lane1", "lane2"]);
});
