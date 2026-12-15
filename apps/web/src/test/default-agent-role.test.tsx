// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { HarnessSettings, ModelInfo } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ModelRoles } from "../views/ModelRoles";

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const models: ModelInfo[] = [{ id: "claude/haiku", provider: "claude", contextWindow: null }];
const base: HarnessSettings = {
  defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [],
  disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true,
  modelRoles_v1: [
    { name: "fast_scout", description: "Searching.", model: "claude/haiku", thinking: "auto" },
    { name: "plan", description: "Planning.", model: null, thinking: "auto" },
  ],
};

function render(settings: HarnessSettings, sent: Partial<HarnessSettings>[]) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  act(() => root!.render(<AppContext value={{ store: new Store(), call: (async () => ({})) as unknown as Call, openSettings: () => {} }}><ModelRoles settings={settings} models={models} busy={false} update={async (patch) => { sent.push(patch); return true; }} /></AppContext>));
  return el.querySelector<HTMLSelectElement>('select[aria-label="Default agent role"]');
}

it("the default agent role starts at None, offers only roles with a model, and saves the owner's choice", async () => {
  const sent: Partial<HarnessSettings>[] = [];
  const select = render({ ...base, defaultAgentRole_v1: null }, sent)!;
  expect(select.value).toBe("");
  expect([...select.options].map((o) => o.textContent)).toEqual(["None: use the chat's model", "fast_scout"]);
  await act(async () => { select.value = "fast_scout"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(sent).toEqual([{ defaultAgentRole_v1: "fast_scout" }]);
});

it("a default role without a model says so, and None clears it to null", async () => {
  const sent: Partial<HarnessSettings>[] = [];
  const select = render({ ...base, defaultAgentRole_v1: "plan" }, sent)!;
  expect(select.value).toBe("plan");
  expect(select.selectedOptions[0]!.textContent).toBe("plan (no model set)");
  await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(sent).toEqual([{ defaultAgentRole_v1: null }]);
});

it("an older core without the setting shows no control", () => {
  expect(render(base, [])).toBeNull();
});
