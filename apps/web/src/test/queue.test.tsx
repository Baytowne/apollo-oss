// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { QueuedMessage, Thread } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local",
  model: "litellm/test", mode: "normal", autonomy: "low", status: "running", createdAt: at, updatedAt: at, usage: null,
};
const queued = (id: string, text: string, attachmentIds?: string[]): QueuedMessage => ({ id, text, createdAt: at, ...(attachmentIds ? { attachmentIds } : {}) });

async function mount(node: ReactNode, handler: (method: string, params: unknown) => unknown = () => ({ ok: true })) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return handler(method, params);
  }) as unknown as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{n}</AppContext>));
  await render(node);
  const type = async (value: string) => {
    const area = el.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const button = (label: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  return { el, calls, render, type, button };
}

const enter = (el: HTMLElement, init: KeyboardEventInit = {}) =>
  act(async () => el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })));

describe("message queue", () => {
  it("while a run is active, Enter steers the run and Ctrl+Enter queues for after it; Stop stays beside Send", async () => {
    const ui = await mount(<Composer thread={thread} />, (m) => (m === "thread/queue/add" ? { queued: queued("q1", "then lint"), turnId: null } : { itemId: "u1" }));
    expect(ui.el.querySelector("textarea")!.placeholder).toBe("Enter to steer · Ctrl+Enter to queue");
    expect(ui.el.textContent).toContain("Enter sends this into the running turn, Ctrl+Enter queues it for after");
    expect(ui.el.querySelector(".queue-chips")).toBeNull();
    // An empty box offers Stop; typing adds Send beside it, never hiding Stop while the run is active.
    expect(ui.button("Stop")).not.toBeNull();
    expect(ui.button("Send into the running turn")).toBeNull();
    await ui.type("run the tests");
    expect(ui.button("Stop")).not.toBeNull();
    expect(ui.button("Send into the running turn")).not.toBeNull();
    expect([...ui.el.querySelectorAll(".dk-right .dk-cbtn")].map((b) => b.getAttribute("aria-label"))).toEqual(["Stop", "Send into the running turn"]);
    await enter(ui.el);
    expect(ui.calls).toEqual([{ method: "thread/steer", params: { threadId: "t1", text: "run the tests" } }]);
    expect(ui.el.querySelector("textarea")!.value).toBe("");
    await ui.type("then lint");
    await enter(ui.el, { ctrlKey: true });
    expect(ui.calls.at(-1)).toEqual({ method: "thread/queue/add", params: { threadId: "t1", text: "then lint" } });
    await ui.type("and on a Mac");
    await enter(ui.el, { metaKey: true });
    expect(ui.calls.at(-1)).toEqual({ method: "thread/queue/add", params: { threadId: "t1", text: "and on a Mac" } });
    // Shift+Enter is a new line: nothing is sent.
    await ui.type("a line");
    await enter(ui.el, { shiftKey: true });
    expect(ui.calls).toHaveLength(3);
  });

  it("an idle chat sends with Enter and with Ctrl+Enter alike", async () => {
    const ui = await mount(<Composer thread={{ ...thread, status: "idle" }} />, () => ({ turnId: "x" }));
    expect(ui.el.querySelector("textarea")!.placeholder).toBe("Reply");
    expect(ui.button("Stop")).toBeNull();
    await ui.type("hello");
    await enter(ui.el);
    expect(ui.calls).toEqual([{ method: "thread/prompt", params: { threadId: "t1", text: "hello" } }]);
    await ui.type("again");
    await enter(ui.el, { ctrlKey: true });
    expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "again" } });
  });

  it("a steer or queue that fails puts the words back and says why", async () => {
    const ui = await mount(<Composer thread={thread} />, (m) => { throw new Error(m === "thread/steer" ? "The run already ended." : "Queue is full."); });
    await ui.type("run the tests");
    await enter(ui.el);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Not sent into the run: The run already ended. Your message is back in the composer.");
    expect(ui.el.querySelector("textarea")!.value).toBe("run the tests");
    await enter(ui.el, { ctrlKey: true });
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Not queued: Queue is full. Your message is back in the composer.");
    expect(ui.el.querySelector("textarea")!.value).toBe("run the tests");
    await act(async () => ui.button("Dismiss")!.click());
    expect(ui.el.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows queued messages above the box with Send now and remove", async () => {
    const ui = await mount(<Composer thread={{ ...thread, queue: [queued("q1", "run the tests"), queued("q2", "then lint", ["a1"])] }} />);
    const chips = [...ui.el.querySelectorAll(".queue-chip")];
    expect(chips.map((c) => c.querySelector(".queue-chip-text")!.textContent)).toEqual(["run the tests", "then lint · 1 file"]);
    expect(chips[0]!.querySelector(".queue-chip-steer")!.textContent).toBe("Send now");
    await act(async () => ui.button("Send now: run the tests")!.click());
    expect(ui.calls.at(-1)).toEqual({ method: "thread/queue/steer", params: { threadId: "t1", queuedId: "q1" } });
    await act(async () => ui.button("Remove: then lint")!.click());
    expect(ui.calls.at(-1)).toEqual({ method: "thread/queue/remove", params: { threadId: "t1", queuedId: "q2" } });
    await ui.render(<Composer thread={{ ...thread, queue: [] }} />);
    expect(ui.el.querySelector(".queue-chips")).toBeNull();
  });

  it("clicking a chip's text takes it out of the queue and back into the box with its files", async () => {
    const ui = await mount(<Composer thread={{ ...thread, queue: [queued("q1", "then lint", ["a1"])] }} />, (m) =>
      m === "attachment/info" ? { id: "a1", name: "notes.txt", mimeType: "text/plain", size: 5 } : { ok: true },
    );
    await ui.type("draft");
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".queue-chip-text")!.click());
    expect(ui.calls).toEqual([
      // Metadata only, so a queued video is never fetched whole.
      { method: "attachment/info", params: { id: "a1" } },
      { method: "thread/queue/remove", params: { threadId: "t1", queuedId: "q1" } },
    ]);
    expect(ui.el.querySelector("textarea")!.value).toBe("then lint\n\ndraft");
    expect(ui.el.querySelector(".attachment-chip")!.textContent).toContain("notes.txt");
  });

  it("Send now on a message the run already started is delivered, not an error", async () => {
    const ui = await mount(<Composer thread={{ ...thread, queue: [queued("q1", "run the tests")] }} />, (m) => {
      if (m === "thread/queue/steer") throw new RpcError("queued message not found: q1", "not_found");
      return { ok: true };
    });
    await act(async () => ui.button("Send now: run the tests")!.click());
    expect(ui.el.querySelector('[role="alert"]')).toBeNull();
  });

  it("the + menu adds files, opens the slash menu or the Commands screen, and has no Discard control", async () => {
    const ui = await mount(<Composer thread={{ ...thread, status: "idle" }} />);
    await ui.type("half a thought");
    expect(ui.button("Discard draft")).toBeNull();
    await act(async () => ui.button("Add files or commands")!.click());
    const items = [...ui.el.querySelectorAll<HTMLButtonElement>('.dk-menu [role="menuitem"]')];
    expect(items.map((b) => b.querySelector(".dk-mi-l")!.textContent)).toEqual(["Add files or images", "Run a command", "Commands…"]);
    await act(async () => items[1]!.click());
    expect(ui.el.querySelector("textarea")!.value).toBe("/half a thought");
    expect(ui.el.querySelector(".dk-menu")).toBeNull();
  });
});
