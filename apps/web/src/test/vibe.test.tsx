// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext, type AppApi } from "../context";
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
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "m",
  mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null,
};
const worker = (id: string, cli: "fast" | "good", killed = false): Thread => ({
  ...thread, id, title: `Vibe ${cli}: ${cli}-1`, parentThreadId: "t1", depth: 1, lineageKind: "subagent", vibeWorker: { cli, name: `${cli}-1`, ...(killed ? { killed } : {}) },
  status: killed ? "idle" : "running",
});

async function mount(node: ReactNode, threads: Thread[] = []) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "profile/skills") return { skills: [] };
    if (method === "subagents/list") return { threads };
    return { ok: true };
  }) as Call;
  const store = new Store();
  store.setThreads([thread, ...threads]);
  const api: AppApi = { call, store, openSettings: () => {} };
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={api}>{node}</AppContext>));
  const area = () => el.querySelector("textarea")!;
  const run = async (value: string) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area(), value);
      area().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  return { el, calls, run };
}

it("/vibe toggles vibe mode and is refused in plan mode", async () => {
  const off = await mount(<Composer thread={thread} />);
  await off.run("/vibe");
  expect(off.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", vibe: true } });
  act(() => root?.unmount());

  const on = await mount(<Composer thread={{ ...thread, vibe: { on: true } }} />);
  await on.run("/vibe");
  expect(on.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", vibe: false } });
  act(() => root?.unmount());

  const plan = await mount(<Composer thread={{ ...thread, mode: "plan" }} />);
  await plan.run("/vibe");
  expect(plan.calls.some((c) => c.method === "thread/update")).toBe(false);
  expect(plan.el.querySelector(".slash-error")!.textContent).toContain("Exit plan mode first");
});

it("a Vibe tag shows while vibe mode is on and × leaves it", async () => {
  const off = await mount(<Composer thread={thread} />);
  expect(off.el.querySelector(".mode-vibe")).toBeNull();
  act(() => root?.unmount());

  const ui = await mount(<Composer thread={{ ...thread, vibe: { on: true } }} />);
  const tag = ui.el.querySelector(".mode-tag.mode-vibe")!;
  expect(tag.textContent).toBe("Vibe");
  await act(async () => tag.querySelector<HTMLButtonElement>('button[aria-label="Leave vibe mode"]')!.click());
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", vibe: false } });
});

it("keeps vibe workers, running or stopped, out of the composer", async () => {
  // Owner decision, 11 Dec 2026: only background commands sit above the composer. Workers show in the chat's agents
  // card and the activity panel's Nested sessions; stopped ones in the Subagents tab.
  const ui = await mount(<Composer thread={{ ...thread, vibe: { on: true } }} />, [worker("w1", "fast"), worker("w2", "good", true)]);
  expect(ui.el.querySelector(".live-work-strip")).toBeNull();
  expect(ui.el.textContent).not.toContain("fast-1");
  expect(ui.el.querySelector(".subagent-panel")).toBeNull();
});
