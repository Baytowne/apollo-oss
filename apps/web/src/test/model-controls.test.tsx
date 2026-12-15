// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ModelInfo, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { NewChat } from "../views/NewChat";
import { StatusLine } from "../views/StatusLine";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const MODELS: ModelInfo[] = [
  { id: "litellm/claude-opus", provider: "litellm", contextWindow: 200_000, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000, thinkingLevels: ["none", "low", "medium", "high", "xhigh"] },
  { id: "litellm/deepseek-flash", provider: "litellm", contextWindow: 128_000, thinkingLevels: ["low", "medium", "high"] },
  { id: "litellm/local-fast", provider: "litellm", contextWindow: null },
  { id: "litellm/or-kimi-k2", provider: "litellm", contextWindow: 262_144 },
];
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/gpt-sol",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};

async function mount(node: ReactNode, setup: (store: Store) => void = () => {}) {
  const calls: { method: string; params: unknown }[] = [];
  const settings: (string | undefined)[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return method === "thread/create" ? { thread: { id: "created" } } : { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({ models: MODELS, defaultModel: "litellm/claude-opus", connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  setup(store);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: (section) => settings.push(section) }}>{n}</AppContext>));
  await render(node);
  const open = (label: string) => act(async () => el.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  const rows = () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  const names = () => rows().map((o) => o.querySelector("span")!.textContent);
  const choose = (name: string) => act(async () => rows().find((o) => o.querySelector("span")!.textContent === name)!.click());
  const select = (label: string) => [...el.querySelectorAll<HTMLLabelElement>(".sheet-field")].find((f) => f.querySelector("span")!.textContent === label)?.querySelector("select") ?? null;
  const levels = () => [...(select("Thinking effort")?.options ?? [])].map((o) => o.textContent);
  const set = (label: string, value: string) => act(async () => {
    const s = select(label)!;
    s.value = value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const pick = (level: string) => set("Thinking effort", level);
  // The chin: the model chip, then its own effort chip.
  const chip = () => {
    const model = el.querySelector(".run-chip .chip-value")!.textContent;
    const effort = el.querySelector('button[aria-label^="Effort: "]');
    return effort ? `${model} · ${effort.textContent} effort` : model;
  };
  return { el, calls, settings, render, open, rows, names, choose, select, levels, set, pick, chip };
}

it("lists the current provider's models by name, marks the current one, closes on a pick and keeps providers one step away", async () => {
  const ui = await mount(<Composer thread={thread} />);
  expect(ui.chip()).toBe("GPT Sol · Auto effort");
  await ui.open("Model");
  expect(ui.select("Provider")!.value).toBe("litellm");
  expect(ui.names()).toEqual(["Claude Opus", "DeepSeek Flash", "GPT Sol", "Kimi K2 via OpenRouter", "Local Fast"]);
  expect(ui.rows()[0]!.querySelector("small")!.textContent).toBe("Default · 200K context");
  expect(ui.rows().filter((o) => o.querySelector(".icon")).map((o) => o.title)).toEqual(["litellm/gpt-sol"]);
  expect(ui.el.querySelector(".sheet")!.textContent).not.toContain("litellm");
  await ui.choose("Claude Opus");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", model: "litellm/claude-opus" } });
  expect(ui.el.querySelector(".sheet")).toBeNull();
  // Providers & Models is one step away: the sheet closes onto its chip and the chat stays as it is.
  await ui.open("Model");
  const manage = ui.el.querySelector<HTMLButtonElement>(".sheet .actions button")!;
  expect(manage.textContent).toBe("Manage providers");
  await act(async () => manage.click());
  expect(ui.settings).toEqual(["providers"]);
  expect(ui.el.querySelector(".sheet")).toBeNull();
  expect(document.activeElement).toBe(ui.el.querySelector(".run-chip"));
  expect(ui.calls).toHaveLength(1);
});

it("keeps subscriptions apart from API routes and folds route variants without losing them", async () => {
  const models: ModelInfo[] = [
    { id: "codex/gpt-5.6-sol", provider: "codex", contextWindow: 272_000, thinkingLevels: ["low", "medium", "high"] },
    { id: "claude/opus", provider: "claude", contextWindow: 200_000, displayName: "Opus 5.5" },
    { id: "claude/haiku", provider: "claude", contextWindow: 200_000, displayName: "Haiku 5.5" },
    { id: "claude/claude-haiku-4-5-20251001", provider: "claude", contextWindow: 200_000, displayName: "Haiku 4.5" },
    { id: "grok/grok-4.7", provider: "grok", contextWindow: 256_000, displayName: "Grok 4.7" },
    { id: "cursor/gpt-5.6-sol[context=272k,reasoning=medium,fast=false]", provider: "cursor", contextWindow: null },
    { id: "cursor/gpt-5.6-sol[context=1m,reasoning=high,fast=true]", provider: "cursor", contextWindow: null },
    { id: "anthropic/claude-opus-5-5", provider: "anthropic", contextWindow: 1_000_000 },
    { id: "openrouter/openai/gpt-5.6-sol:batch", provider: "openrouter", contextWindow: 272_000 },
    { id: "openrouter/openai/gpt-5.6-sol", provider: "openrouter", contextWindow: 272_000 },
    { id: "openrouter/openai/gpt-5.6-sol-pro", provider: "openrouter", contextWindow: 272_000 },
    { id: "ollama/qwen3:8b", provider: "ollama", contextWindow: 65_536, displayName: "qwen3:8b" },
  ];
  const ui = await mount(<Composer thread={{ ...thread, model: "codex/gpt-5.6-sol" }} />, (store) => store.patch({ models, defaultModel: null }));
  await ui.open("Model");
  const provider = ui.select("Provider")!;
  expect([...provider.querySelectorAll("optgroup")].map((g) => [g.label, [...g.querySelectorAll("option")].map((o) => o.textContent)])).toEqual([
    // Grok, Cursor and X are one plan: one row here, and its models list together under it.
    ["Subscriptions", ["ChatGPT subscription", "Claude subscription", "X Subscription"]],
    // Models on this computer sit between plans and keys: no account, no bill.
    ["Local", ["This Mac (Ollama)"]],
    ["API keys and servers", ["Claude API (billed separately)", "OpenRouter"]],
  ]);
  expect(provider.value).toBe("codex");
  expect(ui.names()).toEqual(["GPT 5.6 Sol"]);
  expect(ui.levels()).toEqual(["Auto", "Low", "Medium", "High"]);
  await ui.set("Provider", "claude");
  // A runtime catalog's rows are distinct models: a dated id never folds into an alias.
  expect(ui.names()).toEqual(["Haiku 4.5", "Haiku 5.5", "Opus 5.5"]);
  expect(ui.el.querySelector(".sheet-check")).toBeNull();

  // One X Subscription group holds the Grok models and the Cursor ones; each Cursor row says it came through Cursor.
  await ui.set("Provider", "grok");
  expect(ui.names()).toEqual(["GPT 5.6 Sol via Cursor", "Grok 4.7"]);
  expect(ui.rows()[0]!.title).toBe("cursor/gpt-5.6-sol[context=272k,reasoning=medium,fast=false]");
  expect(ui.rows()[0]!.querySelector("small")!.textContent).toBe("X Subscription · Cursor · 272K context · Reasoning medium · Fast off");
  expect(ui.rows()[1]!.querySelector("small")!.textContent).toBe("X Subscription · 256K context");
  const every = ui.el.querySelector<HTMLInputElement>(".sheet-check input")!;
  expect(every.parentElement!.textContent).toBe("Show every variant (1 more)");
  await act(async () => every.click());
  expect(ui.rows().map((o) => o.querySelector("small")!.textContent)).toEqual([
    "X Subscription · Cursor · 272K context · Reasoning medium · Fast off",
    "X Subscription · Cursor · 1M context · Reasoning high · Fast",
    "X Subscription · 256K context",
  ]);

  await ui.set("Provider", "openrouter");
  expect(ui.names()).toEqual(["GPT 5.6 Sol Pro via OpenRouter", "GPT 5.6 Sol via OpenRouter"]);
  const search = ui.el.querySelector<HTMLInputElement>(".picker-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "sol via");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // A typed search spans every provider, each match under its provider's heading, plans first.
  expect(ui.names()).toEqual(["GPT 5.6 Sol via Cursor", "GPT 5.6 Sol via OpenRouter"]);
  expect([...ui.el.querySelectorAll('[role="group"]')].map((g) => g.getAttribute("aria-label"))).toEqual(["X Subscription", "OpenRouter"]);
  await ui.choose("GPT 5.6 Sol via OpenRouter");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", model: "openrouter/openai/gpt-5.6-sol" } });
  expect(ui.el.querySelector(".sheet")).toBeNull();
});

it("offers provider default plus native levels and allows next-turn settings during a run", async () => {
  const ui = await mount(<Composer thread={{ ...thread, model: "litellm/claude-opus" }} />);
  expect(ui.chip()).toBe("Claude Opus · Auto effort");
  // No mode picker: Normal shows nothing, the other modes come from slash commands.
  expect(ui.el.querySelector('[aria-label="Mode"], .mode-tag')).toBeNull();
  await ui.open("Model");
  expect(ui.select("Mode")).toBeNull();
  expect(ui.levels()).toEqual(["Auto", "Low", "Medium", "High", "Extra high", "Max"]);
  await ui.pick("max");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", thinking: "max" } });

  // A run keeps the model and level it started with; the mode can still change.
  await ui.render(<Composer thread={{ ...thread, model: "litellm/claude-opus", thinking: "max", mode: "plan", status: "running" }} />);
  expect(ui.chip()).toBe("Claude Opus · Max effort");
  expect(ui.rows().some((o) => o.disabled)).toBe(false);
  expect(ui.el.querySelector(".sheet")!.textContent).toContain("Changes apply to the next turn");
  expect(ui.el.querySelector<HTMLButtonElement>(".sheet .actions button")!.disabled).toBe(false);
  expect(ui.select("Thinking effort")!.disabled).toBe(false);
  // Plan is a permission mode now: leaving it for Auto during the run is one update of both fields.
  const modeChip = ui.el.querySelector<HTMLButtonElement>("button.dk-mode")!;
  expect(modeChip.textContent).toBe("Plan");
  expect(modeChip.disabled).toBe(false);
  await act(async () => modeChip.click());
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>('.dk-menu [role="menuitemradio"]')].find((b) => b.textContent!.startsWith("Auto"))!.click());
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "normal", autonomy: "medium" } });

  // A level the model stopped offering is shown as such, never passed off as supported.
  await ui.render(<Composer thread={{ ...thread, thinking: "max" }} />);
  expect(ui.levels()).toEqual(["Auto", "Off", "Low", "Medium", "High", "Extra high"]);
  expect(ui.el.querySelector(".sheet")!.textContent).toContain("Max is not offered by this model.");

  await ui.render(<Composer thread={{ ...thread, model: "litellm/local-fast" }} />);
  expect(ui.levels()).toEqual([]);
  expect(ui.chip()).toBe("Local Fast");
});

it("starts a new chat with the chosen thinking level, falling back to Auto when the model changes to one without it", async () => {
  const ui = await mount(<NewChat onOpen={() => {}} />);
  await ui.open("Model");
  expect(ui.select("Mode")).toBeNull();
  await ui.pick("max");
  await ui.choose("GPT Sol");
  expect(ui.chip()).toBe("GPT Sol · Auto effort");
  await ui.open("Model");
  await ui.pick("high");
  expect(ui.chip()).toBe("GPT Sol · High effort");
  const area = ui.el.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Plan the migration");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());
  expect(ui.calls.find((c) => c.method === "thread/create")).toEqual({ method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/gpt-sol", thinking: "high", title: "Plan the migration" } });
});

it("shows context use only from the current model's last request, against that model's provider-reported window", async () => {
  const usage = { inputTokens: 100_000, outputTokens: 900, cacheReadTokens: 0, contextWindow: 200_000, costUsd: null };
  const ui = await mount(<StatusLine thread={{ ...thread, usage: { ...usage, modelId: "litellm/claude-opus" } }} />);
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  const strip = () => ui.el.querySelector(".seg-stats")?.textContent ?? "";
  // Another model's request says nothing about this one: only GPT Sol's own window shows, with no meter.
  expect(strip()).toContain("400K");
  expect(strip()).not.toContain("100K");
  expect(ui.el.querySelector(".meter")).toBeNull();
  await ui.render(<StatusLine thread={{ ...thread, usage: { ...usage, modelId: "litellm/gpt-sol" } }} />);
  expect(strip()).toBe("50.0%/200K");
  expect(ui.el.querySelector<HTMLElement>(".meter > span")!.style.width).toBe("50%");
  expect(ui.el.textContent).not.toContain("cost");
  // An unknown window is never made up: nothing before use, and use without a meter after.
  await ui.render(<StatusLine thread={{ ...thread, model: "litellm/local-fast" }} />);
  expect(strip()).toBe("Context unknown");
  await ui.render(<StatusLine thread={{ ...thread, model: "litellm/local-fast", usage: { ...usage, contextWindow: null, modelId: "litellm/local-fast" } }} />);
  expect(strip()).toBe("100K/?");
  expect(ui.el.querySelector(".meter")).toBeNull();
});


it("retains the complete identity of a long selected model in its tooltip and picker", async () => {
  const id = "openrouter/~deepseek/deepseek-flash-latest";
  const displayName = "DeepSeek Flash Latest via OpenRouter";
  const ui = await mount(<Composer thread={{ ...thread, model: id, thinking: "high" }} />, store => store.patch({ models: [{ id, displayName, provider: "openrouter", contextWindow: 1000000, thinkingLevels: ["low", "high"] }] }));
  const trigger = ui.el.querySelector<HTMLButtonElement>(".run-chip")!;
  expect(trigger.title).toBe(`${displayName} · High effort (${id})`);
  expect(ui.el.querySelector(".chip-model")!.textContent).toBe(displayName);
  expect(ui.el.querySelector(".chip-effort")).toBeNull();
  expect(ui.el.querySelector('button[aria-label="Effort: High"]')!.textContent).toBe("High");
  await ui.open("Model");
  expect(ui.names()).toContain(displayName);
  expect(ui.select("Thinking effort")!.value).toBe("high");
});

it("lists OpenCode pay-as-you-go and Go models together, so a Go chat still sees the free models", async () => {
  const open: ModelInfo[] = [
    { id: "opencode/deepseek-v4-flash-free", provider: "opencode", contextWindow: 128_000, displayName: "DeepSeek V4 Flash Free" },
    { id: "opencode/muse-spark-1.3-contributor-free", provider: "opencode", contextWindow: null, displayName: "Muse Spark 1.3 Contributor Free" },
    { id: "opencode-go/glm-5.3", provider: "opencode-go", contextWindow: 200_000, displayName: "GLM-5.3" },
  ];
  const ui = await mount(<Composer thread={{ ...thread, model: "opencode-go/glm-5.3" }} />, (s) => s.patch({ models: [...MODELS, ...open] }));
  await ui.open("Model");
  expect(ui.select("Provider")!.value).toBe("opencode");
  expect([...ui.select("Provider")!.options].map((o) => o.textContent)).not.toContain("OpenCode Go");
  expect(ui.names()).toEqual(["DeepSeek V4 Flash Free", "Muse Spark 1.3 Contributor Free", "GLM-5.3"]);
  expect(ui.rows().map((o) => o.querySelector("small")!.textContent!.split(" · ")[0])).toEqual(["OpenCode pay-as-you-go", "OpenCode pay-as-you-go", "OpenCode Go plan"]);
  await ui.choose("DeepSeek V4 Flash Free");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", model: "opencode/deepseek-v4-flash-free" } });
});

it("opens the new-session model sheet without scrolling the page or any pane around it", async () => {
  const ui = await mount(<NewChat onOpen={() => {}} />);
  // A browser's focus() and scrollIntoView() scroll every scrollable ancestor unless focus is told preventScroll;
  // jsdom scrolls nothing, so this stands in for it.
  const focus = HTMLElement.prototype.focus;
  const scroll = (from: Element) => { for (let p = from.parentElement; p; p = p.parentElement) p.scrollTop += 200; };
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) { if (!options?.preventScroll) scroll(this); focus.call(this, options); };
  Element.prototype.scrollIntoView = function (this: Element) { scroll(this); };
  try {
    const scrollers = [ui.el.querySelector(".new-chat")!, ui.el, document.body, document.documentElement];
    await ui.open("Model");
    expect(ui.el.querySelector('.sheet[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(ui.el.querySelector('[aria-label="Search model"]'));
    expect(scrollers.map((s) => s.scrollTop)).toEqual([0, 0, 0, 0]);
  } finally {
    HTMLElement.prototype.focus = focus;
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});
