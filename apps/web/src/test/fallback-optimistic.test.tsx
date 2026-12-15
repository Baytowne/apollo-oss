// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { HarnessSettings, ModelInfo, Thread } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { FallbackEditor, confirmFallbacks, type FallbackEntry } from "../views/FallbackEditor";
import { ModelRoles } from "../views/ModelRoles";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  root = null;
});

const models: ModelInfo[] = [
  { id: "primary/model", provider: "primary", displayName: "Primary Model", contextWindow: 200_000, thinkingLevels: ["low", "high"] },
  { id: "route/alpha", provider: "route", displayName: "Alpha Model", contextWindow: 128_000, thinkingLevels: ["low", "medium", "high"] },
  { id: "route/beta", provider: "route", displayName: "Beta Model", contextWindow: 128_000, thinkingLevels: ["low"] },
  { id: "route/gamma", provider: "route", displayName: "Gamma Model", contextWindow: 128_000, thinkingLevels: ["low", "high"] },
  { id: "route/delta", provider: "route", displayName: "Delta Model", contextWindow: 128_000 },
];

const thread: Thread = {
  id: "t1",
  title: "Chat",
  model: "primary/model",
  thinking: "high",
  projectRoot: null,
  projectLabel: null,
  connectionId: "local",
  mode: "normal",
  autonomy: "low",
  status: "idle",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  usage: null,
};

async function mount(node: ReactNode, answer: (m: string, p: unknown) => unknown = () => ({ ok: true }), list: ModelInfo[] = models) {
  const store = new Store();
  store.patch({
    models: list,
    defaultModel: "primary/model",
    connState: "open",
    connections: [{ id: "local", name: "Local Mac", kind: "local", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }],
  });
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return answer(method, params);
  }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = async (n: ReactNode) => {
    await act(async () => root!.render(<AppContext value={{ store, call, openSettings: () => {} }}>{n}</AppContext>));
  };
  await render(node);
  const click = async (selector: string) => {
    await act(async () => el.querySelector<HTMLButtonElement>(selector)!.click());
  };
  return { el, store, calls, render, click };
}

const button = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!;
async function clickButton(el: HTMLElement, text: string) {
  await act(async () => button(el, text).click());
}
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("edits a fallback row model in place, preserves its index, resets unsupported effort to auto, and filters duplicates and primary", async () => {
  const saved: FallbackEntry[][] = [];
  const initial: FallbackEntry[] = [
    { model: "route/alpha", thinking: "high" },
    { model: "route/beta", thinking: "low" },
    { model: "route/gamma", thinking: "high" },
  ];
  const ui = await mount(
    <FallbackEditor
      primary="primary/model"
      value={initial}
      save={async (chain) => {
        saved.push(chain);
        confirmFallbacks(chain, chain);
      }}
    />,
  );
  await ui.click(".fallback-trigger");

  const triggers = () => [...ui.el.querySelectorAll<HTMLButtonElement>(".fallback-model-trigger")];
  expect(triggers().map((t) => t.getAttribute("aria-expanded"))).toEqual(["false", "false", "false"]);

  // Edit row 1 (index 0) in place from Alpha ("high") to Beta (only offers "low"): resets effort to "auto".
  await act(async () => triggers()[0]!.click());
  expect(triggers()[0]!.getAttribute("aria-expanded")).toBe("true");
  const row1Choices = [...ui.el.querySelectorAll<HTMLButtonElement>('.fallback-row-picker [role="option"]')].map((o) => o.title || o.textContent);
  // Primary and other rows' models (Beta, Gamma) — wait: Beta is row 2 so Beta is filtered out too; check Delta is offered and Primary/Gamma are filtered out!
  expect(row1Choices.some((c) => c.includes("primary/model"))).toBe(false);
  expect(row1Choices.some((c) => c.includes("route/beta"))).toBe(false);
  expect(row1Choices.some((c) => c.includes("route/gamma"))).toBe(false);
  expect(row1Choices.some((c) => c.includes("route/alpha"))).toBe(true);
  expect(row1Choices.some((c) => c.includes("route/delta"))).toBe(true);

  // Escape closes row 1's picker and returns focus to row 1's trigger without closing the FallbackEditor.
  const pickerWrap = ui.el.querySelector(".fallback-row-picker")!;
  await act(async () => {
    pickerWrap.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(ui.el.querySelector(".fallback-editor")).not.toBeNull();
  expect(triggers()[0]!.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(triggers()[0]);

  // Edit row 3 (Gamma, "high") -> Delta (no thinking levels): effort resets to "auto", index stays 2.
  await act(async () => triggers()[2]!.click());
  const deltaOpt = [...ui.el.querySelectorAll<HTMLButtonElement>('.fallback-row-picker [role="option"]')].find((o) => o.title === "route/delta")!;
  await act(async () => deltaOpt.click());
  expect(document.activeElement).toBe(triggers()[2]);
  expect(ui.el.querySelector<HTMLSelectElement>('select[aria-label="Effort for fallback 3"]')!.value).toBe("auto");

  // Edit row 1 (Alpha, "high") -> Gamma (supports "high"): effort stays "high", index stays 0.
  await act(async () => triggers()[0]!.click());
  const gammaOpt = [...ui.el.querySelectorAll<HTMLButtonElement>('.fallback-row-picker [role="option"]')].find((o) => o.title === "route/gamma")!;
  await act(async () => gammaOpt.click());
  expect(ui.el.querySelector<HTMLSelectElement>('select[aria-label="Effort for fallback 1"]')!.value).toBe("high");

  await clickButton(ui.el, "Save fallbacks");
  expect(saved).toEqual([[
    { model: "route/gamma", thinking: "high" },
    { model: "route/beta", thinking: "low" },
    { model: "route/delta" },
  ]]);
});

it("model role changes are optimistic, show inline Saving per row without locking other rows, and roll back with one inline error on refusal", async () => {
  let resolveFirst!: (ok: boolean) => void;
  let callIndex = 0;
  const settings: HarnessSettings = {
    defaultModel: null,
    defaultMode: "normal",
    defaultAutonomy: "low",
    toolPolicy: {},
    memoryEnabled: true,
    disabledSkills: [],
    disabledRules: [],
    disabledPlugins: [],
    pluginSettings: {},
    notificationsEnabled: true,
    modelRoles_v1: [
      { name: "fast_scout", description: "Search", model: "route/alpha", thinking: "high" },
      { name: "builder", description: "Build", model: "route/beta", thinking: "low" },
    ],
    defaultAgentRole_v1: null,
  };
  const ui = await mount(
    <ModelRoles
      settings={settings}
      models={models}
      busy={false}
      update={(_patch, opts) => {
        callIndex++;
        if (callIndex === 1) {
          return new Promise<boolean>((resolve) => {
            resolveFirst = (ok) => {
              if (!ok) opts?.onError?.("Role model rejected by server.");
              resolve(ok);
            };
          });
        }
        return Promise.resolve(true);
      }}
    />,
  );

  // Change fast_scout model: applies optimistically immediately while pending, shows inline "Saving…" on fast_scout only,
  // and keeps builder completely interactive.
  await ui.click('[aria-label="fast_scout model"]');
  const more = ui.el.querySelector<HTMLButtonElement>(".picker-more");
  if (more) await act(async () => more.click());
  const gammaOpt = [...ui.el.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.title === "route/gamma")!;
  await act(async () => gammaOpt.click());

  expect(ui.el.querySelector('[aria-label="fast_scout model"]')!.textContent).toContain("Gamma Model");
  const rows = [...ui.el.querySelectorAll(".role-row")];
  expect(rows[0]!.textContent).toContain("Saving…");
  expect(rows[0]!.querySelector<HTMLButtonElement>('[aria-label="fast_scout model"]')!.disabled).toBe(true);
  // Other row stays enabled and shows no Saving…
  expect(rows[1]!.textContent).not.toContain("Saving…");
  expect(rows[1]!.querySelector<HTMLButtonElement>('[aria-label="builder model"]')!.disabled).toBe(false);
  expect(rows[1]!.querySelector<HTMLButtonElement>('[aria-label="Remove builder"]')!.disabled).toBe(false);

  // Server refuses fast_scout update: rolls back to Alpha Model and shows inline error once.
  await act(async () => {
    resolveFirst(false);
  });
  expect(ui.el.querySelector('[aria-label="fast_scout model"]')!.textContent).toContain("Alpha Model");
  const alerts = ui.el.querySelectorAll('[role="alert"]');
  expect(alerts.length).toBe(1);
  expect(alerts[0]!.textContent).toContain("Role model rejected by server.");
});

it("composer model switch is optimistic, does not block sending, and rolls back with a visible error on thread/update failure", async () => {
  let rejectUpdate!: (e: Error) => void;
  const ui = await mount(<Composer thread={thread} />, (method) => {
    if (method === "thread/update") {
      return new Promise((_, reject) => {
        rejectUpdate = reject;
      });
    }
    return { ok: true };
  });

  // Switch model in RunSettings to route/beta (only supports "low"; thread had "high", so effort optimistically resets to "auto").
  await ui.click(".run-chip");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "Beta");
  const betaOpt = [...ui.el.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.title === "route/beta")!;
  await act(async () => betaOpt.click());

  // Immediately visible in chip before thread/update resolves!
  expect(ui.el.querySelector(".chip-model")!.textContent).toBe("Beta Model");
  expect(ui.el.querySelector('button[aria-label^="Effort: "]')!.textContent).toBe("Auto");

  // Pending thread/update does NOT block sending a prompt!
  const area = ui.el.querySelector<HTMLTextAreaElement>("textarea")!;
  await type(area, "hello right away");
  await ui.click('[aria-label="Send"]');
  expect(ui.calls.some((c) => c.method === "thread/prompt")).toBe(true);

  // When thread/update rejects afterward, model (and effort) roll back and error is visibly reported.
  await act(async () => {
    rejectUpdate(new Error("thread/update rejected"));
  });
  expect(ui.el.querySelector(".chip-model")!.textContent).toBe("Primary Model");
  expect(ui.el.querySelector('button[aria-label^="Effort: "]')!.textContent).toBe("High");
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("thread/update rejected");
});

it("Refresh calls models/refresh without blocking the picker and falls back to models/list on unknown-method errors", async () => {
  const freshModel: ModelInfo = { id: "route/fresh", provider: "route", displayName: "Fresh Model", contextWindow: 128_000 };
  let mode: "refresh" | "unknown" = "refresh";
  let releaseRefresh!: () => void;

  const ui = await mount(<Composer thread={thread} />, (method) => {
    if (method === "models/refresh") {
      if (mode === "unknown") return Promise.reject(new RpcError("method not found: models/refresh", "not_found", -32601));
      return new Promise((resolve) => {
        releaseRefresh = () => resolve({ models: [...models, freshModel], default: "primary/model" });
      });
    }
    if (method === "models/list") {
      return Promise.resolve({ models: [...models, freshModel], default: "primary/model" });
    }
    return { ok: true };
  });

  await ui.click(".run-chip");
  // Cached models are shown immediately; clicking Refresh starts models/refresh without disabling cached options.
  await ui.click('[aria-label="Refresh models"]');
  expect(ui.calls.some((c) => c.method === "models/refresh")).toBe(true);
  expect(ui.el.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);

  await act(async () => {
    releaseRefresh();
  });
  // Fresh model appears in place in the open picker (search across all providers finds it immediately).
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "Fresh");
  expect([...ui.el.querySelectorAll<HTMLButtonElement>('[role="option"]')].some((o) => o.title === "route/fresh")).toBe(true);

  // Older core returns unknown-method (-32601): falls back cleanly to models/list without showing an error.
  mode = "unknown";
  await ui.click('[aria-label="Refresh models"]');
  expect(ui.calls.some((c) => c.method === "models/list")).toBe(true);
  expect(ui.el.querySelector('[role="alert"]')).toBeNull();
});

it("ModelRoles Refresh calls models/refresh without disabling roles and falls back to models/list when unknown", async () => {
  const freshModel: ModelInfo = { id: "route/fresh-role", provider: "route", displayName: "Fresh Role Model", contextWindow: 128_000 };
  let mode: "refresh" | "unknown" = "refresh";
  const settings: HarnessSettings = {
    defaultModel: null,
    defaultMode: "normal",
    defaultAutonomy: "low",
    toolPolicy: {},
    memoryEnabled: true,
    disabledSkills: [],
    disabledRules: [],
    disabledPlugins: [],
    pluginSettings: {},
    notificationsEnabled: true,
    modelRoles_v1: [
      { name: "fast_scout", description: "Search", model: "route/alpha", thinking: "high" },
    ],
    defaultAgentRole_v1: null,
  };
  const ui = await mount(
    <ModelRoles settings={settings} models={models} busy={false} update={async () => true} />,
    (method) => {
      if (method === "models/refresh") {
        if (mode === "unknown") return Promise.reject(new Error("unknown method: models/refresh"));
        return Promise.resolve({ models: [...models, freshModel], default: "primary/model" });
      }
      if (method === "models/list") {
        return Promise.resolve({ models: [...models, freshModel], default: "primary/model" });
      }
      return { ok: true };
    },
  );
  await clickButton(ui.el, "Refresh models");
  expect(ui.calls.some((c) => c.method === "models/refresh")).toBe(true);
  await ui.click('[aria-label="fast_scout model"]');
  const more = ui.el.querySelector<HTMLButtonElement>(".picker-more");
  if (more) await act(async () => more.click());
  expect([...ui.el.querySelectorAll<HTMLButtonElement>('[role="option"]')].some((o) => o.title === "route/fresh-role")).toBe(true);

  mode = "unknown";
  await clickButton(ui.el, "Refresh models");
  expect(ui.calls.some((c) => c.method === "models/list")).toBe(true);
  expect(ui.el.querySelector('[role="alert"]')).toBeNull();
});

it("keeps search across 900 cached models responsive without blocking keystrokes", async () => {
  const bigCatalog: ModelInfo[] = Array.from({ length: 900 }, (_, i) => ({
    id: `prov${i % 6}/model-${i}`,
    provider: `prov${i % 6}`,
    displayName: `Model ${i}`,
    contextWindow: 128_000,
    thinkingLevels: ["low", "high"],
  }));
  const ui = await mount(<Composer thread={{ ...thread, model: "prov0/model-0" }} />, () => ({ ok: true }), bigCatalog);
  await ui.click(".run-chip");
  const search = ui.el.querySelector<HTMLInputElement>(".picker-search")!;
  const t0 = performance.now();
  await type(search, "m");
  await type(search, "mo");
  await type(search, "mod");
  await type(search, "model-899");
  const elapsed = performance.now() - t0;
  expect([...ui.el.querySelectorAll<HTMLButtonElement>('[role="option"]')].some((o) => o.title === "prov5/model-899")).toBe(true);
  expect(elapsed).toBeLessThan(2000);
});
