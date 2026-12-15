// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { AppContext } from "../context";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import type { HarnessSettings } from "@apollo/protocol";
import { Settings } from "../views/Settings";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const click = async (el: HTMLElement, label: string) => { const b = [...el.querySelectorAll("button")].find(b => b.textContent === label)!; expect(b).toBeDefined(); await act(async () => b.click()); await flush(); };
const type = async (el: HTMLElement, label: string, value: string) => {
  const input = [...el.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")].find(e => e.closest("label")?.firstChild?.textContent === label)!;
  expect(input).toBeDefined();
  const prototype = input.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
async function mount() {
  const calls: { method: string; params: any }[] = [];
  const settings: HarnessSettings = { defaultModel: "codex/owner-choice", defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true };
  const plugins = [{ id: "model-litellm", state: "active", version: "0.1.0", permissions: [], panels: [], error: null, settingsSchema: null }];
  let connections = [{ id: "custom-one", name: "First server", baseUrl: "https://first.test/v1", hasKey: true, modelIds: ["manual-one"], format: "openai-chat-completions", modelPrefix: "custom-one/" }];
  let failSave = false;
  const call = (async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "settings/get") return { settings, plugins, tools: [], skills: [], rules: [], mcpServers: [] };
    if (method === "models/list") return { models: [], default: settings.defaultModel };
    if (method.endsWith("/key/status")) return { configured: false };
    if (method.endsWith("/auth/status")) throw new Error("unknown rpc: auth/status");
    if (method.endsWith("connections/list")) return { connections };
    if (method.endsWith("connections/save")) {
      if (failSave) throw new Error("Connection could not be saved.");
      const old = connections.find(c => c.id === params.id);
      const saved = { ...params, id: params.id ?? "custom-two", hasKey: params.apiKey === undefined ? old?.hasKey ?? false : !!params.apiKey, format: "openai-chat-completions", modelPrefix: (params.id ?? "custom-two") + "/" };
      delete saved.apiKey;
      connections = old ? connections.map(c => c.id === old.id ? saved : c) : [...connections, saved];
      return saved;
    }
    if (method.endsWith("connections/delete")) { connections = connections.filter(c => c.id !== params.id); return { deleted: true }; }
    if (method.endsWith("connections/test")) return { ok: false, message: "Model listing returned HTTP 404. Inference was not tested." };
    throw new Error("unexpected " + method);
  }) as Call;
  const store = new Store(); store.patch({ connState: "open", models: [], modelsLoaded: true });
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root.render(<AppContext value={{ store, call, openSettings: () => {} }}><Settings current={{ coreUrl: "ws://localhost:7345/rpc", token: null }} onSaved={() => {}} onClose={() => {}} /></AppContext>));
  await flush();
  return { el, calls, settings, connections: () => connections, fail: () => { failSave = true; } };
}
it("adds a second API with manual models, edits without returning keys, and removes only the selected connection", async () => {
  const c = await mount();
  expect(c.el.querySelector(".model-roster")).toBeNull();
  await click(c.el, "Add custom API");
  await type(c.el, "Connection name", "Second server");
  await type(c.el, "Base URL", "http://localhost:1234/v1");
  await type(c.el, "API key (optional)", "synthetic-key-only");
  await type(c.el, "Model IDs (optional)", "my/model\nother");
  await act(async () => c.el.querySelector('form[aria-label="Add custom API"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  expect(c.connections()).toHaveLength(2);
  expect(c.connections()[1].modelIds).toEqual(["my/model", "other"]);
  expect(c.el.innerHTML).not.toContain("synthetic-key-only");
  const first = c.el.querySelector<HTMLElement>(".custom-api-row")!;
  await click(first, "Edit First server");
  expect(c.el.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  await type(c.el, "Connection name", "Renamed server");
  await act(async () => c.el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  const saves = c.calls.filter(x => x.method.endsWith("connections/save"));
  expect(saves[1].params).not.toHaveProperty("apiKey");
  expect(c.connections()[1].name).toBe("Second server");
  await click(c.el.querySelector<HTMLElement>(".custom-api-row")!, "Remove Renamed server");
  await click(c.el, "Remove connection");
  expect(c.connections().map(x => x.id)).toEqual(["custom-two"]);
  expect(c.settings.defaultModel).toBe("codex/owner-choice");
  expect(c.calls.some(x => x.method === "settings/update")).toBe(false);
});
it("keeps failed drafts editable and reports precisely what connection testing checked", async () => {
  const c = await mount();
  await click(c.el.querySelector<HTMLElement>(".custom-api-row")!, "Test connection First server");
  expect(c.el.textContent).toContain("Model listing returned HTTP 404. Inference was not tested.");
  await click(c.el, "Add custom API");
  await type(c.el, "Connection name", "Unsaved");
  await type(c.el, "Base URL", "https://example.test/v1");
  c.fail();
  await act(async () => c.el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  expect(c.el.querySelector('[role="alert"]')!.textContent).toContain("Connection could not be saved");
  expect(c.el.querySelector('form[aria-label="Add custom API"]')).not.toBeNull();
  expect(c.connections()).toHaveLength(1);
});
