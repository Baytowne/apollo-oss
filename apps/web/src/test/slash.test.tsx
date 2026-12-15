// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelInfo, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext, type AppApi } from "../context";
import { Composer } from "../views/Composer";
import { NewChat } from "../views/NewChat";
import { COMMANDS, matchModel, TITLE_PROMPT } from "../views/slash";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const MODELS: ModelInfo[] = [
  { id: "litellm/claude-opus", provider: "litellm", contextWindow: 200_000, thinkingLevels: ["low", "medium", "high", "max"] },
  { id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000, thinkingLevels: ["none", "low", "medium", "high", "xhigh"] },
  { id: "litellm/deepseek-flash", provider: "litellm", contextWindow: 128_000 },
];
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/gpt-sol",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02",
  usage: { inputTokens: 50_000, outputTokens: 1_200, cacheReadTokens: 30_000, contextWindow: 400_000, modelId: "litellm/gpt-sol", costUsd: null },
};
const SKILLS = [
  { name: "unlazy", description: "Anti-laziness discipline", source: "omp", enabled: true },
  { name: "ponytail", description: "Laziest working solution", source: "omp", enabled: false },
];

async function mount(node: ReactNode, results: Record<string, unknown> = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const nav: string[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "profile/skills") return { skills: SKILLS };
    if (method === "thread/create") return { thread: { id: "created", autonomy: "low", mode: "normal" } };
    if (method in results) return results[method];
    return { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({ models: MODELS, defaultModel: "litellm/claude-opus", connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  store.setThreads([thread]);
  const api: AppApi = {
    call, store,
    openSettings: (section) => void nav.push(`settings:${section ?? ""}`),
    newChat: () => void nav.push("new"),
    openPalette: () => void nav.push("palette"),
    openThread: (id) => void nav.push(`open:${id}`),
  };
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={api}>{node}</AppContext>));
  const area = () => el.querySelector("textarea")!;
  const type = async (value: string) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area(), value);
      area().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const press = async (key: string) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => void area().dispatchEvent(e));
    return e;
  };
  const names = () => [...el.querySelectorAll(".slash-item .slash-name")].map((n) => n.textContent);
  const active = () => el.querySelector(".slash-item.active .slash-name")?.textContent;
  const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
  return { el, calls, nav, area, type, press, names, active, sent, store };
}

it("opens on a leading slash in the owner's order, filters, and walks with the keyboard", async () => {
  const ui = await mount(<Composer thread={thread} />);
  expect(ui.el.querySelector(".slash-menu")).toBeNull();
  await ui.type("/");
  expect(ui.names().slice(0, 12)).toEqual(["/switch", "/btw", "/new", "/clear", "/mcp", "/plan", "/compact", "/resume", "/models", "/goal", "/vibe", "/advisor"]);
  // Enabled skills follow the built-ins; disabled ones are left out.
  expect(ui.names().at(-1)).toBe("/unlazy");
  expect(ui.names()).not.toContain("/ponytail");
  const first = ui.el.querySelector(".slash-item")!;
  expect(first.querySelector(".slash-args")!.textContent).toBe("[model]");
  expect(first.querySelector(".slash-desc")!.textContent).toContain("Switch model");

  await ui.type("/pl");
  expect(ui.names()).toEqual(["/plan", "/plan-review", "/guided-plan"]);
  expect(ui.active()).toBe("/plan");
  await ui.press("ArrowDown");
  expect(ui.active()).toBe("/plan-review");
  await ui.press("ArrowUp");
  await ui.press("ArrowUp");
  expect(ui.active()).toBe("/guided-plan");
  // Tab completes the name and leaves the arguments to type.
  await ui.press("Tab");
  expect(ui.area().value).toBe("/guided-plan ");
  expect(ui.el.querySelector(".slash-menu")).toBeNull();
});

it("Escape closes the menu without reaching the window's stop-the-run handler", async () => {
  const ui = await mount(<Composer thread={{ ...thread, status: "running" }} />);
  const seen: boolean[] = [];
  const listener = (e: KeyboardEvent) => { if (e.key === "Escape") seen.push(e.defaultPrevented); };
  window.addEventListener("keydown", listener);
  try {
    await ui.type("/co");
    expect(ui.el.querySelector(".slash-menu")).not.toBeNull();
    const e = await ui.press("Escape");
    expect(e.defaultPrevented).toBe(true);
    expect(seen).toEqual([true]);
    expect(ui.el.querySelector(".slash-menu")).toBeNull();
    expect(ui.area().value).toBe("/co");
    expect(ui.sent("thread/abort")).toEqual([]);
  } finally {
    window.removeEventListener("keydown", listener);
  }
});

it("runs commands with the right RPCs", async () => {
  const ui = await mount(<Composer thread={thread} />, { "thread/fork": { thread: { ...thread, id: "fork1" } } });
  const run = async (text: string) => { await ui.type(text); await ui.press("Enter"); };

  await run("/switch opus");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", model: "litellm/claude-opus" } });
  await run("/model deepseek:high");
  expect(ui.el.querySelector(".slash-error")!.textContent).toContain("doesn't offer high effort");
  await run("/effort xhigh");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", thinking: "xhigh" } });
  await run("/effort max");
  expect(ui.el.querySelector(".slash-error")!.textContent).toContain("GPT Sol offers auto, none, low, medium, high, xhigh");
  await run("/plan");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "plan" } });
  await run("/orchestrate");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "orchestrate" } });
  await run("/goal Ship the slash menu");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/goal", params: { threadId: "t1", op: "set", objective: "Ship the slash menu" } });
  await run("/goal pause");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/goal", params: { threadId: "t1", op: "pause" } });
  await run("/queue then run the tests");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/queue/add", params: { threadId: "t1", text: "then run the tests" } });
  await run("/guided-plan");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "(no idea yet)", directive: "guided-plan" } });
  await run("/guided-goal faster builds");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "faster builds", directive: "guided-goal" } });
  await run("/rename Slash work");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", title: "Slash work" } });
  await run("/pin");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", pinned: true } });
  await run("/compact");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/compact", params: { threadId: "t1" } });
  await run("/fork");
  expect(ui.nav.at(-1)).toBe("open:fork1");
  await run("/unlazy finish it all");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "Use the unlazy skill. finish it all" } });
  await run("/mcp");
  await run("/resume");
  await run("/new");
  // In a chat, /new resets it in place on the first Enter. It does not open a new chat or ask first.
  expect(ui.nav.slice(-2)).toEqual(["settings:tools", "palette"]);
  expect(ui.sent("thread/reset")).toEqual([{ threadId: "t1" }]);
  expect(ui.el.querySelector('[aria-label="Clear chat"]')).toBeNull();
  expect(ui.area().value).toBe("");
});

it("clears the open chat on the first Enter and does not open a new chat", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.type("/clear");
  await ui.press("Enter");
  expect(ui.sent("thread/reset")).toEqual([{ threadId: "t1" }]);
  expect(ui.nav).not.toContain("new");
  expect(ui.el.querySelector(".composer-confirm")).toBeNull();
  expect(ui.area().value).toBe("");
});

it("on a new chat, /clear opens a fresh draft instead of resetting a thread", async () => {
  const ui = await mount(<NewChat onOpen={() => {}} />);
  await ui.type("/clear");
  await ui.press("Enter");
  expect(ui.sent("thread/reset")).toEqual([]);
  expect(ui.nav).toContain("new");
  expect(ui.el.querySelector(".composer-confirm")).toBeNull();
});

it("asks before deleting or handing off", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.type("/delete");
  await ui.press("Enter");
  expect(ui.sent("thread/delete")).toEqual([]);
  const confirm = ui.el.querySelector('[aria-label="Delete"]')!;
  expect(confirm.textContent).toContain("no undo");
  await act(async () => confirm.querySelector<HTMLButtonElement>("button.danger")!.click());
  expect(ui.sent("thread/delete")).toEqual([{ threadId: "t1" }]);
  await ui.type("/handoff");
  await ui.press("Enter");
  expect(ui.sent("thread/compact")).toEqual([]);
  await act(async () => ui.el.querySelector<HTMLButtonElement>('[aria-label="Hand off"] button')!.click());
  expect(ui.sent("thread/compact")).toEqual([{ threadId: "t1" }]);
});

it("shows a btw answer in a dismissible card without touching the chat, and generates a title", async () => {
  const ui = await mount(<Composer thread={thread} />, { "thread/btw": { answer: "**Paris**, as before." } });
  await ui.type("/btw which city?");
  await ui.press("Enter");
  expect(ui.sent("thread/btw")).toEqual([{ threadId: "t1", text: "which city?" }]);
  expect(ui.sent("thread/prompt")).toEqual([]);
  const card = ui.el.querySelector(".slash-card")!;
  expect(card.querySelector("h2")!.textContent).toBe("btw: which city?");
  expect(card.querySelector(".prose strong")!.textContent).toBe("Paris");
  await act(async () => card.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
  expect(ui.el.querySelector(".slash-card")).toBeNull();

  await ui.type("/rename");
  await ui.press("Enter");
  expect(ui.sent("thread/btw").at(-1)).toEqual({ threadId: "t1", text: TITLE_PROMPT });
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", title: "Paris, as before" } });
});

it("shows usage with context percent and no cost when none was reported", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.type("/usage");
  await ui.press("Enter");
  const text = ui.el.querySelector(".slash-card")!.textContent!;
  expect(text).toContain("Input: 50K");
  expect(text).toContain("Cache read: 30K");
  expect(text).toContain("Context: 13% of 400K");
  expect(text).not.toContain("Cost");
});

it("sends an unknown /word or a path as an ordinary message", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.type("/Users/x/notes.md please read");
  expect(ui.el.querySelector(".slash-menu")).toBeNull();
  await ui.press("Enter");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "/Users/x/notes.md please read" } });
  await ui.type("/frobnicate");
  expect(ui.el.querySelector(".slash-menu")).toBeNull();
  await ui.press("Enter");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "/frobnicate" } });
});

it("on a new chat, sets the draft model and disables commands that need a thread", async () => {
  const ui = await mount(<NewChat onOpen={() => {}} />);
  await ui.type("/btw");
  const btw = ui.el.querySelector(".slash-item.disabled")!;
  expect(btw.querySelector(".slash-name")!.textContent).toBe("/btw");
  expect(btw.querySelector(".slash-desc")!.textContent).toBe("Send a first message to start this chat");
  await ui.type("/btw hi");
  await ui.press("Enter");
  expect(ui.el.querySelector(".slash-error")!.textContent).toContain("Send a first message");
  expect(ui.sent("thread/btw")).toEqual([]);

  await ui.type("/switch sol:low");
  await ui.press("Enter");
  expect(ui.store.getState().newChat).toMatchObject({ model: "litellm/gpt-sol", thinking: "low" });
  expect(ui.el.querySelector(".run-chip .chip-value")!.textContent).toBe("GPT Sol");
  expect(ui.el.querySelector('button[aria-label="Effort: Low"]')).not.toBeNull();
  await ui.type("/plan");
  await ui.press("Enter");
  expect(ui.store.getState().newChat).toMatchObject({ mode: "plan" });

  await ui.type("/guided-goal faster CI");
  await ui.press("Enter");
  await vi.waitFor(() => expect(ui.sent("thread/prompt")).toEqual([{ threadId: "created", text: "faster CI", directive: "guided-goal" }]));
});

it("copies the transcript and jumps to the latest plan", async () => {
  const ui = await mount(<Composer thread={thread} />);
  const base = { threadId: "t1", turnId: "u1", createdAt: "2026-01-02" };
  act(() => ui.store.applySnapshot({
    thread, turns: [], pendingApprovals: [], seq: 0,
    items: [
      { ...base, id: "i1", kind: "user_message", text: "Plan it" },
      { ...base, id: "i2", kind: "plan_proposal", title: "Do it", text: "1. step", decision: null },
      { ...base, id: "i3", kind: "assistant_message", text: "Here is the plan.", complete: true },
    ],
  }));
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await ui.type("/dump");
  await ui.press("Enter");
  expect(writeText).toHaveBeenCalledWith("# Work\n\n## User\n\nPlan it\n\n## Plan: Do it\n\n1. step\n\n## Assistant\n\nHere is the plan.\n");
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("Copied 2 messages");
  const revealed: unknown[] = [];
  const listener = (e: Event) => revealed.push((e as CustomEvent).detail);
  window.addEventListener("apollo:reveal-item", listener);
  await ui.type("/plan-review");
  await ui.press("Enter");
  window.removeEventListener("apollo:reveal-item", listener);
  expect(revealed).toEqual(["i2"]);
});

it("without an argument the model commands open the existing picker", async () => {
  const ui = await mount(<Composer thread={thread} />);
  await ui.type("/models");
  await ui.press("Enter");
  expect(ui.el.querySelector('.sheet[aria-label="Model and thinking effort"]')).not.toBeNull();
});

it("fuzzy-matches models and keeps the documented order", () => {
  expect(matchModel(MODELS, "opus")?.id).toBe("litellm/claude-opus");
  expect(matchModel(MODELS, "GPT Sol")?.id).toBe("litellm/gpt-sol");
  expect(matchModel(MODELS, "dsflash")?.id).toBe("litellm/deepseek-flash");
  expect(matchModel(MODELS, "zzz")).toBeNull();
  expect(COMMANDS.slice(0, 12).map((c) => c.name)).toEqual(["switch", "btw", "new", "clear", "mcp", "plan", "compact", "resume", "models", "goal", "vibe", "advisor"]);
});
