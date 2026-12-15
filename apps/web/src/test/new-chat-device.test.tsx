// @vitest-environment jsdom
// New work from the desktop app defaults to the computer the app is on; an owner's choice always wins, a browser keeps
// the existing defaults, and nothing here moves an existing chat.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { RpcMethods, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { NewChat } from "../views/NewChat";
import { parseNewWork, type NewWorkTarget } from "../settings";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "apollo");
});

const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
const project = (id: string, connectionId: string, projectRoot: string, updatedAt: string): Thread => ({
  id, title: id, projectRoot, projectLabel: projectRoot.split(/[\\/]/).pop()!, connectionId, model: "litellm/test", mode: "normal", autonomy: "low",
  status: "idle", createdAt: "2026-01-01", updatedAt, usage: null,
});
const MAC_PROJECT = project("mac-chat", "local", "/Users/alex/site", "2026-01-03");
const PC_PROJECT = project("pc-chat", "pc", "D:\\Projects\\Game", "2026-01-02");
const matched: NewWorkTarget = { status: "matched", hostname: "WORKPC", connectionId: "pc", connectionName: "Windows PC" };

async function mount(opts: { desktop: boolean; target?: NewWorkTarget | Promise<unknown> | Error; threads?: Thread[]; failFirstPrompt?: boolean }) {
  let prompts = 0;
  if (opts.desktop) Reflect.set(window, "apollo", { getSettings: async () => ({ coreUrl: "ws://x/rpc", token: null }) });
  const calls: { method: string; params: unknown }[] = [];
  const store = new Store();
  store.patch({
    connState: "open",
    connections: [
      { id: "local", kind: "local", name: "This Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
      { id: "pc", kind: "ssh", name: "Windows PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
    ],
    models: [{ id: "litellm/test", provider: "litellm", contextWindow: null }],
    defaultModel: "litellm/test",
  });
  const threads = opts.threads ?? [MAC_PROJECT, PC_PROJECT];
  store.setThreads(threads.map((t) => ({ ...t })));
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "client/newWork") {
      const t = opts.target;
      if (t instanceof Error) throw t;
      return t instanceof Promise ? t : { target: t };
    }
    if (method === "thread/create") {
      const p = params as RpcMethods["thread/create"]["params"];
      return { thread: { ...project("created", p.connectionId ?? "", p.projectRoot ?? "", "2026-01-05"), projectRoot: p.projectRoot } };
    }
    if (method === "thread/prompt") {
      if (opts.failFirstPrompt && prompts++ === 0) throw new Error("prompt rejected");
      return { turnId: "turn" };
    }
    return {};
  }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><NewChat onOpen={() => {}} /></AppContext>));
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const click = (selector: string, text?: string) =>
    act(async () => [...el.querySelectorAll<HTMLElement>(selector)].find((b) => text === undefined || b.textContent!.includes(text))!.click());
  const send = async (text: string) => {
    const area = el.querySelector("textarea")!;
    await act(async () => { setText.call(area, text); area.dispatchEvent(new Event("input", { bubbles: true })); });
    await click('button[aria-label="Start chat"]');
  };
  const created = () => calls.find((c) => c.method === "thread/create")?.params as { connectionId: string; projectRoot: string | null } | undefined;
  const note = () => el.querySelector(".new-chat-where")?.textContent ?? null;
  const shown = () => el.querySelector(".project-trigger")!.textContent;
  return { el, calls, store, threads, click, send, created, note, shown };
}

it("the Windows desktop app starts new work on Windows PC with no project, and says why", async () => {
  const ui = await mount({ desktop: true, target: matched });
  // A remembered folder can be gone (an unmounted drive): a new chat starts on no project until the owner picks one.
  expect(ui.shown()).toContain("No folder");
  expect(ui.el.querySelector(".connection-select .picker-value")!.textContent).toBe("Windows PC");
  expect(ui.note()).toBe("Runs on Windows PC, the computer this app is on (WORKPC).");
  await ui.send("Build the Windows installer");
  expect(ui.created()).toMatchObject({ connectionId: "pc", projectRoot: null });
});

it("with no project on the app's computer yet, new work starts there without a project rather than on the Mac", async () => {
  const ui = await mount({ desktop: true, target: matched, threads: [MAC_PROJECT] });
  expect(ui.shown()).toContain("No folder");
  await ui.send("Check the GPU driver");
  expect(ui.created()).toMatchObject({ connectionId: "pc", projectRoot: null });
});

it("the owner's choice of project or computer wins over the app's computer", async () => {
  const byProject = await mount({ desktop: true, target: matched });
  await byProject.click(".project-trigger");
  await byProject.click('.project-menu [role="menuitem"]', "site");
  expect(byProject.note()).toBeNull();
  await byProject.send("Fix the site");
  expect(byProject.created()).toMatchObject({ connectionId: "local", projectRoot: "/Users/alex/site" });
  act(() => root?.unmount());

  const byComputer = await mount({ desktop: true, target: matched });
  await byComputer.click('[aria-label="Computer"]');
  await byComputer.click('.connection-select [role="option"]', "This Mac");
  // A project's paths belong to its own computer: choosing another computer starts without one.
  expect(byComputer.shown()).toContain("No folder");
  await byComputer.send("Tidy Downloads");
  expect(byComputer.created()).toMatchObject({ connectionId: "local", projectRoot: null });
});

it("while the core is still checking which computer the app is on, a default send waits", async () => {
  const pending = Promise.withResolvers<unknown>();
  const ui = await mount({ desktop: true, target: pending.promise });
  expect(ui.note()).toBe("Checking which computer this app is on…");
  await ui.send("Start");
  expect(ui.created()).toBeUndefined();
  expect(ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.title).toBe("Checking which computer this app is on");
  await act(async () => pending.resolve({ target: matched }));
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.created()).toMatchObject({ connectionId: "pc" });
});

it("an unmatched machine assumes no computer: the owner must choose one before the chat starts", async () => {
  const ui = await mount({ desktop: true, target: { status: "unmatched", hostname: "WORKPC", unverified: [{ id: "pc", name: "Windows PC", error: "Connection refused" }] } });
  expect(ui.note()).toBe(
    "This app is on WORKPC, and no computer connected to Apollo is verified as WORKPC (Windows PC could not be checked). Choose the computer or project for this chat, or connect this one with Connect a computer in the command palette.",
  );
  expect(ui.el.querySelector('[role="status"].new-chat-where')).not.toBeNull();
  expect(ui.shown()).toContain("No folder");
  expect(ui.el.querySelector(".connection-select .picker-value")!.textContent).toBe("Choose a computer");
  const start = () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!;
  await ui.send("Do the thing");
  expect(start().disabled).toBe(true);
  expect(start().title).toBe("Choose a computer for this chat first");
  // Enter does not slip past the disabled button either.
  await act(async () => ui.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("Choose the computer or project for this chat first.");
  expect(ui.created()).toBeUndefined();
  await ui.click('[aria-label="Computer"]');
  await ui.click('.connection-select [role="option"]', "This Mac");
  expect(ui.note()).toBeNull();
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.created()).toMatchObject({ connectionId: "local", projectRoot: null });
});

it("an ambiguous machine also needs an explicit choice, and picking a project counts as one", async () => {
  const ui = await mount({ desktop: true, target: { status: "ambiguous", hostname: "WORKPC", connections: [{ id: "pc", name: "Windows PC" }, { id: "local", name: "This Mac" }] } });
  expect(ui.note()).toBe("This app is on WORKPC, which more than one computer reaches: Windows PC, This Mac. Choose the computer or project for this chat.");
  await ui.send("Do the thing");
  expect(ui.created()).toBeUndefined();
  await ui.click(".project-trigger");
  const browse = Array.from(ui.el.querySelectorAll<HTMLButtonElement>('.project-menu [role="menuitem"]')).find((button) => button.textContent?.includes("Browse for a folder"))!;
  expect(browse.disabled).toBe(true);
  expect(browse.title).toBe("Choose a computer before browsing for a folder");
  await ui.click('.project-menu [role="menuitem"]', "Game");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.created()).toMatchObject({ connectionId: "pc", projectRoot: "D:\\Projects\\Game" });
});

it("with only the core's Mac connected and the app elsewhere, the Mac must still be chosen deliberately", async () => {
  const ui = await mount({ desktop: true, target: { status: "unmatched", hostname: "WORKPC", unverified: [] }, threads: [] });
  ui.store.patch({ connections: [ui.store.getState().connections[0]!] });
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  expect(ui.el.querySelector(".connection-select .picker-value")!.textContent).toBe("Choose a computer");
  await ui.send("Hello");
  expect(ui.created()).toBeUndefined();
  await ui.click('[aria-label="Computer"]');
  await ui.click('.connection-select [role="option"]', "This Mac");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.created()).toMatchObject({ connectionId: "local" });
});

it("a discarded draft created on the automatic default goes back to the default, not to a remembered owner choice", async () => {
  const ui = await mount({ desktop: true, target: matched, failFirstPrompt: true });
  await ui.send("Build");
  expect(ui.created()).toMatchObject({ connectionId: "pc", projectRoot: null });
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("prompt rejected");
  const draft = ui.store.getState().newChat!;
  expect(draft.created?.where).toMatchObject({ connectionId: "pc" });
  expect([draft.picked, draft.chosenConnection]).toEqual([undefined, ""]);
  // The created thread goes away: the draft is unlocked, still on the default, and says so again.
  await act(async () => void ui.store.apply({ seq: 1, threadId: "created", at: "2026-01-05T00:00:00Z", event: { type: "thread/deleted", threadId: "created" } }));
  const after = ui.store.getState().newChat!;
  expect([after.created, after.picked, after.chosenConnection]).toEqual([null, undefined, ""]);
  expect(ui.note()).toBe("Runs on Windows PC, the computer this app is on (WORKPC).");
  expect(ui.shown()).toContain("No folder");
});

it("a deliberate computer choice does persist on the draft", async () => {
  const ui = await mount({ desktop: true, target: matched });
  await ui.click('[aria-label="Computer"]');
  await ui.click('.connection-select [role="option"]', "This Mac");
  expect([ui.store.getState().newChat!.chosenConnection, ui.store.getState().newChat!.picked]).toEqual(["local", null]);
});

it("a browser keeps the existing default and never asks the core which machine it is on", async () => {
  const ui = await mount({ desktop: false, target: matched });
  expect(ui.calls.some((c) => c.method === "client/newWork")).toBe(false);
  expect(ui.shown()).toContain("No folder");
  expect(ui.note()).toBeNull();
  await ui.send("Hello");
  expect(ui.created()).toMatchObject({ connectionId: "local", projectRoot: null });
});

it("a desktop app on an older core, or one reported unknown, keeps the existing default without a note", async () => {
  const old = await mount({ desktop: true, target: new Error("method not found: client/newWork") });
  expect(old.note()).toBeNull();
  await old.send("Hello");
  expect(old.created()).toMatchObject({ connectionId: "local" });
  act(() => root?.unmount());
  const unknown = await mount({ desktop: true, target: { status: "unknown", app: "desktop" } });
  expect(unknown.note()).toBeNull();
});

it("choosing where new work goes changes no existing chat", async () => {
  const ui = await mount({ desktop: true, target: matched });
  await ui.send("Build");
  expect(ui.calls.map((c) => c.method).filter((m) => m !== "settings/get" && m !== "dictation/status")).toEqual(["client/newWork", "thread/create", "thread/prompt"]);
  expect(ui.calls.some((c) => (c.params as { threadId?: string } | null)?.threadId === MAC_PROJECT.id || (c.params as { threadId?: string } | null)?.threadId === PC_PROJECT.id)).toBe(false);
  expect(ui.store.getState().threads[MAC_PROJECT.id]!.thread).toMatchObject({ connectionId: "local", projectRoot: "/Users/alex/site" });
  expect(ui.store.getState().threads[PC_PROJECT.id]!.thread).toMatchObject({ connectionId: "pc", projectRoot: "D:\\Projects\\Game" });
});

it("parseNewWork accepts only the shapes the core sends", () => {
  expect(parseNewWork({ target: matched })).toEqual(matched);
  expect(parseNewWork({ target: { status: "matched", hostname: "WORKPC" } })).toBeNull();
  expect(parseNewWork({ target: { status: "ambiguous", hostname: "WORKPC", connections: [{ id: "pc" }] } })).toBeNull();
  expect(parseNewWork({ target: { status: "teleport" } })).toBeNull();
  expect(parseNewWork(null)).toBeNull();
});
