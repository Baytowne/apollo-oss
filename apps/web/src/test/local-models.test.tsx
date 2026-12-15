// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ModelInfo, PluginSummary, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { LocalProviderCard } from "../views/LocalProviderCard";
import { ctxLabel } from "../views/common";
import { fitLabel, FullyLocalButton, type LocalReport } from "../views/localModels";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const GB = 1e9;
const MODELS: ModelInfo[] = [
  { id: "codex/gpt-6-astra", provider: "codex", contextWindow: 828_400, displayName: "GPT-6 Astra" },
  { id: "openrouter/openai/gpt-5.6-sol", provider: "openrouter", contextWindow: 272_000 },
  { id: "ollama/flint-abliterated:12g", provider: "ollama", contextWindow: 65_536, displayName: "flint-abliterated:12g", inputModalities: ["text"], thinkingLevels: ["none"] },
  { id: "ollama/qwen-vision-unrestricted:2b", provider: "ollama", contextWindow: 4096, displayName: "qwen-vision-unrestricted:2b", inputModalities: ["text", "image"] },
  { id: "ollama/qwen36-uncensored:35b", provider: "ollama", contextWindow: 65_536, displayName: "qwen36-uncensored:35b", thinkingLevels: ["none"] },
];
const host = { id: "local", name: "This Mac", baseUrl: "http://127.0.0.1:11434", reachable: true, error: null, budgetBytes: 22.9 * GB, budgetSource: "default 2/3 of RAM", totalRamBytes: 34.4 * GB, loadedBytes: 12.16 * GB, kvCacheType: "q8_0", maxLoaded: 1 };
const REPORT: LocalReport = {
  host, hosts: [host],
  models: [
    { id: "ollama/flint-abliterated:12g", host: "local", name: "flint-abliterated:12g", family: "flint", parameterSize: "39.8B", quantization: "BF16", sizeBytes: 11.99 * GB, contextLength: 65_536, capabilities: ["tools", "thinking", "completion"],
      loaded: { sizeBytes: 12.16 * GB, vramBytes: 12.16 * GB, contextLength: 65_536, expiresAt: "2026-11-05T04:48:02-06:00" }, speed: { last: 57, avg: 57.4, samples: 2 },
      fit: { state: "fits", needBytes: 12.16 * GB, budgetBytes: 22.9 * GB, measured: true, unloads: [] } },
    { id: "ollama/qwen-vision-unrestricted:2b", host: "local", name: "qwen-vision-unrestricted:2b", family: "qwen3vl", parameterSize: "2.1B", quantization: "Q4_K_M", sizeBytes: 1.93 * GB, contextLength: 4096, capabilities: ["completion", "vision", "tools"],
      loaded: null, speed: null, fit: { state: "fits_unloads", needBytes: 2.18 * GB, budgetBytes: 22.9 * GB, measured: false, unloads: ["flint-abliterated:12g"] } },
    { id: "ollama/qwen36-uncensored:35b", host: "local", name: "qwen36-uncensored:35b", family: "qwen35moe", parameterSize: "34.7B", quantization: "Q4_K_M", sizeBytes: 21.17 * GB, contextLength: 65_536, capabilities: ["completion", "tools", "thinking"],
      loaded: null, speed: null, fit: { state: "too_big", needBytes: 24.02 * GB, budgetBytes: 22.9 * GB, measured: false, unloads: [] } },
  ],
};
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "ollama/flint-abliterated:12g",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};

async function mount(node: ReactNode, answer: (method: string) => unknown) {
  const calls: string[] = [];
  const call = (async (method: string) => {
    calls.push(method);
    const v = answer(method);
    if (v instanceof Error) throw v;
    return v;
  }) as Call;
  const store = new Store();
  store.patch({ models: MODELS, defaultModel: null, connState: "open" });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{node}</AppContext>));
  const rows = () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  const provider = () => [...el.querySelectorAll<HTMLLabelElement>(".sheet-field")].find((f) => f.querySelector("span")!.textContent === "Provider")!.querySelector("select")!;
  return { el, calls, rows, provider, open: () => act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click()) };
}

it("lists Ollama under its own Local group between subscriptions and API keys", async () => {
  const ui = await mount(<Composer thread={thread} />, (m) => (m === "plugin/model-ollama/local/models" ? REPORT : {}));
  await ui.open();
  expect([...ui.provider().querySelectorAll("optgroup")].map((g) => [g.label, [...g.querySelectorAll("option")].map((o) => [o.value, o.textContent])])).toEqual([
    ["Subscriptions", [["codex", "ChatGPT subscription"]]],
    ["Local", [["ollama", "This Mac (Ollama)"]]],
    ["API keys and servers", [["openrouter", "OpenRouter"]]],
  ]);
  expect(ui.provider().value).toBe("ollama");
});

it("shows each local model's size, quant, context, badges, speed, loaded state and memory fit", async () => {
  const ui = await mount(<Composer thread={thread} />, (m) => (m === "plugin/model-ollama/local/models" ? REPORT : {}));
  await ui.open();
  expect(ui.calls).toContain("plugin/model-ollama/local/models");
  expect(ui.el.querySelector(".local-host")!.textContent).toBe("GPU budget 22.9 GB (default 2/3 of RAM) · 12.2 GB loaded");
  // No account behind it, so no usage line that would never resolve.
  expect(ui.el.querySelector(".usage-glance")).toBeNull();
  const rows = ui.rows();
  expect(rows.map((r) => r.querySelector("span")!.textContent)).toEqual(["flint-abliterated:12g", "qwen-vision-unrestricted:2b", "qwen36-uncensored:35b"]);
  const read = (r: HTMLElement) => ({
    facts: r.querySelector(".local-facts")!.textContent,
    badges: [...r.querySelectorAll(".local-badge")].map((b) => b.textContent),
    fit: r.querySelector(".fit-chip")!.textContent,
    fitClass: r.querySelector(".fit-chip")!.className,
  });
  expect(read(rows[0]!)).toEqual({ facts: "12.0 GB · BF16 · 64K context · 57 tok/s", badges: ["loaded", "tools", "thinking"], fit: "Fits", fitClass: "fit-chip fit-fits" });
  expect(read(rows[1]!)).toEqual({ facts: "1.93 GB · Q4_K_M · 4K context", badges: ["tools", "vision"], fit: "Fits, unloads flint-abliterated:12g · est.", fitClass: "fit-chip fit-fits_unloads fit-est" });
  expect(read(rows[2]!)).toEqual({ facts: "21.2 GB · Q4_K_M · 64K context", badges: ["tools", "thinking"], fit: "Too big · est.", fitClass: "fit-chip fit-too_big fit-est" });
  expect(rows[2]!.querySelector(".fit-chip")!.getAttribute("title")).toBe("Needs 24.0 GB of the 22.9 GB GPU budget (estimated from the weights and KV cache).");
  expect(rows[1]!.querySelector(".fit-chip")!.getAttribute("title")).toContain("Ollama unloads flint-abliterated:12g first");
  // The current model keeps its check mark beside the stats.
  expect(rows[0]!.getAttribute("aria-selected")).toBe("true");
  // Search still matches the stats text.
  const search = ui.el.querySelector<HTMLInputElement>(".picker-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "vision");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(ui.rows().map((r) => r.querySelector("span")!.textContent)).toEqual(["qwen-vision-unrestricted:2b"]);
});

it("falls back to plain rows and says why when the local report is unavailable; other providers never ask for it", async () => {
  const ui = await mount(<Composer thread={thread} />, (m) => (m === "plugin/model-ollama/local/models" ? new Error("plugin model-ollama is not running") : {}));
  await ui.open();
  expect(ui.el.querySelector(".local-host")!.textContent).toBe("Couldn't read local model stats: plugin model-ollama is not running");
  expect(ui.rows()[0]!.querySelector("small")!.textContent).toBe("66K context");
  expect(ui.el.querySelector(".fit-chip")).toBeNull();
  const asked = ui.calls.filter((c) => c.endsWith("local/models")).length;
  await act(async () => {
    const s = ui.provider();
    s.value = "codex";
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(ui.el.querySelector(".local-host")).toBeNull();
  expect(ui.calls.filter((c) => c.endsWith("local/models")).length).toBe(asked);
});

it("labels fit states with their measurement", () => {
  const fit = { needBytes: 1, budgetBytes: 2, unloads: ["huihui_ai/qwen3:8b", "b"] };
  expect(fitLabel({ ...fit, state: "fits_unloads", measured: true })).toBe("Fits, unloads qwen3:8b +1");
  expect(fitLabel({ ...fit, state: "fits", measured: false, unloads: [] })).toBe("Fits · est.");
});

const plugin: PluginSummary = { id: "model-ollama", version: "0.1.0", state: "active", error: null, panels: [], permissions: ["network"], settingsSchema: null };

it("Settings' Local card says whether Ollama answers and what it offers", async () => {
  const ui = await mount(<div className="settings-shell"><LocalProviderCard plugin={plugin} models={16} connState="open" enabled onEnable={null} onChanged={() => {}} /></div>, (m) => (m === "plugin/model-ollama/local/models" ? REPORT : {}));
  const card = ui.el.querySelector(".provider-card")!;
  expect(card.querySelector("h4")!.textContent).toBe("Ollama");
  expect(card.querySelector(".provider-state")!.textContent!.trim()).toBe("Running");
  expect(card.querySelector(".provider-models")!.textContent).toBe("16 models · GPU budget 22.9 GB · 12.2 GB loaded");
  expect(card.textContent).not.toMatch(/API key|Sign in/);
});

it("Settings' Local card reports a stopped server and a turned-off plugin", async () => {
  const down = { ...REPORT, host: { ...host, reachable: false, error: "Ollama is not reachable at http://127.0.0.1:11434 (ECONNREFUSED). Start the Ollama app on this computer and try again." }, models: [] };
  const ui = await mount(<div className="settings-shell"><LocalProviderCard plugin={plugin} models={0} connState="open" enabled onEnable={null} onChanged={() => {}} /></div>, () => down);
  expect(ui.el.querySelector(".provider-state")!.textContent!.trim()).toBe("Not running");
  expect(ui.el.querySelector(".provider-note")!.textContent).toMatch(/Start the Ollama app/);
  act(() => root?.unmount());
  const enabled: boolean[] = [];
  const off = await mount(<LocalProviderCard plugin={{ ...plugin, state: "disabled" }} models={0} connState="open" enabled={false} onEnable={async () => { enabled.push(true); return true; }} onChanged={() => {}} />, () => REPORT);
  expect(off.el.querySelector(".provider-state")!.textContent!.trim()).toBe("Turned off");
  await act(async () => off.el.querySelector<HTMLButtonElement>(".provider-actions button")!.click());
  expect(enabled).toEqual([true]);
  expect(off.calls).not.toContain("plugin/model-ollama/local/models");
});

it("context sizes read as they are set, in the list and the status line alike", () => {
  expect(ctxLabel(65536)).toBe("64K");
  expect(ctxLabel(131072)).toBe("128K");
  expect(ctxLabel(200000)).toBe("200K");
  expect(ctxLabel(1048576)).toBe("1M");
});

it("the Fully local button shows only on a local model, reads the setting and saves it", async () => {
  const answer = (method: string) => (method === "settings/get" ? { settings: { localOnly_v1: false } } : method === "settings/update" ? { settings: {}, plugins: [] } : undefined);
  const spy = (method: string) => answer(method);
  const ui = await mount(<FullyLocalButton model="ollama/flint-abliterated:12g" />, spy);
  await act(async () => {});
  const button = ui.el.querySelector<HTMLButtonElement>(".fully-local")!;
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(button.textContent).toBe("Local + helper");
  await act(async () => button.click());
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(button.textContent).toBe("Fully local");
  expect(ui.calls).toContain("settings/update");
  const cloud = await mount(<FullyLocalButton model="codex/gpt-6-astra" />, answer);
  await act(async () => {});
  expect(cloud.el.querySelector(".fully-local")).toBeNull();
  const tag = await mount(<FullyLocalButton model="ollama/kimi-k3:cloud" />, answer);
  await act(async () => {});
  expect(tag.el.querySelector(".fully-local")).toBeNull();
});
