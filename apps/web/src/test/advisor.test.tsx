// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { Item, ModelInfo, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { StatusLine } from "../views/StatusLine";
import { Trajectory } from "../views/Trajectory";
import { transcriptMarkdown } from "../views/slash";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout; give the virtualizer a viewport so it renders rows.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 });
});
afterAll(() => {
  sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
});

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const MODELS: ModelInfo[] = [
  { id: "litellm/claude-opus", provider: "litellm", contextWindow: 200_000 },
  { id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000 },
];
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/gpt-sol",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};

async function mount(node: ReactNode) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "profile/skills") return { skills: [] };
    return { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({ models: MODELS, connections: [{ id: "local", kind: "local", name: "Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  store.setThreads([thread]);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{n}</AppContext>));
  await render(node);
  const run = async (text: string) => {
    const area = el.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  return { el, calls, render, run };
}

it("/advisor toggles the advisor, takes on/off, a reviewing model and status", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.run("/advisor");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", advisor: { on: true } } });
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("advisor role");
  await ui.run("/advisor opus");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", advisor: { on: true, model: "litellm/claude-opus" } } });
  await ui.run("/advisor status");
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("off");

  const on: Thread = { ...thread, advisor: { on: true, model: "litellm/claude-opus" } };
  await ui.render(<Composer thread={on} />);
  await ui.run("/advisor");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", advisor: { on: false, model: "litellm/claude-opus" } } });
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("off");
  await ui.run("/advisor on");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", advisor: { on: true, model: "litellm/claude-opus" } } });
  await ui.run("/advisor status");
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("Claude Opus");
  const before = ui.calls.length;
  await ui.run("/advisor zzzqqq");
  expect(ui.el.querySelector(".slash-error")!.textContent).toContain("No model matches");
  expect(ui.calls.length).toBe(before);
});

it("advisor notes render as their own card with severity, apart from plain notices", async () => {
  const base = { threadId: "t1", turnId: "u1", createdAt: "2026-01-01T00:00:00.000Z" };
  const items: Item[] = [
    { ...base, id: "m1", kind: "user_message", text: "fix it" },
    { ...base, id: "n1", kind: "notice", level: "info", text: "check the exit code", advisor: { severity: "concern", model: "litellm/gpt-sol" } },
    { ...base, id: "n2", kind: "notice", level: "info", text: "rename later", advisor: {} },
    { ...base, id: "n3", kind: "notice", level: "info", text: "Context compacted." },
  ];
  const ui = await mount(<Trajectory items={items} density="normal" />);
  const cards = [...ui.el.querySelectorAll(".event-note.advisor")];
  expect(cards.map((c) => c.className)).toEqual(["event-note advisor concern", "event-note advisor nit"]);
  expect(cards[0]!.getAttribute("aria-label")).toBe("Advisor note");
  expect(cards[0]!.querySelector(".note-origin")!.textContent).toBe("Advisor");
  expect(cards[0]!.querySelector(".note-severity")!.textContent).toBe("concern");
  expect(cards[0]!.querySelector(".note-text")!.textContent).toBe("check the exit code");
  const plain = [...ui.el.querySelectorAll(".event-note:not(.advisor)")];
  expect(plain.map((p) => p.textContent)).toEqual(["Context compacted."]);
  expect(transcriptMarkdown("Work", items)).toContain("> advisor (concern): check the exit code");
});

it("the status line shows Advisor only while it is on", async () => {
  const ui = await mount(<StatusLine thread={thread} />);
  expect(ui.el.querySelector(".seg-advisor")).toBeNull();
  await ui.render(<StatusLine thread={{ ...thread, advisor: { on: true } }} />);
  // Visible without opening Status details.
  expect(ui.el.querySelector(".status-summary .seg-advisor")!.textContent).toBe("advisor");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.el.querySelector(".status-details .seg-advisor")!.textContent).toBe("Advisor");
  expect(ui.el.querySelector(".status-details .seg-advisor")!.getAttribute("title")).toContain("advisor role");
  await ui.render(<StatusLine thread={{ ...thread, advisor: { on: false } }} />);
  expect(ui.el.querySelector(".seg-advisor")).toBeNull();
});
