// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { HarnessSettings, MemoryPrivacyStatus, RpcMethods } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Settings } from "../views/Settings";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const SCOPE = "Controls new automatic memory writes Apollo-wide.";
const policy = (over: Partial<MemoryPrivacyStatus> = {}): MemoryPrivacyStatus =>
  ({ version: 1, automatic: { app: true, imessage: false, call: false }, blockedAfterForget: false, available: true, scope: SCOPE, ...over });

type Handlers = { [M in keyof RpcMethods]?: (params: RpcMethods[M]["params"]) => RpcMethods[M]["result"] };
/** A core with memory on. */
function mockCore(overrides: Handlers = {}) {
  const calls: { method: string; params: unknown }[] = [];
  let current = policy();
  const settings: HarnessSettings = {
    defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true,
    disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true,
  };
  const plugins = [{ id: "hindsight-memory", version: "0.1.0", state: "active" as const, error: null, panels: [{ id: "memory", title: "Memory", kind: "memory" as const }], permissions: [], settingsSchema: null }];
  const handlers: Handlers = {
    "settings/get": () => ({ settings, plugins, skills: [], rules: [], tools: [], mcpServers: [] }),
    "claude/key/status": () => ({ configured: false }),
    "memory/privacy/get": () => current,
    "memory/privacy/save": ({ patch }) => (current = { ...current, automatic: { ...current.automatic, ...patch.automatic } }),
    ...overrides,
  };
  const call = (async (method: keyof RpcMethods, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method] as ((p: unknown) => unknown) | undefined;
    if (!handler) throw new Error(`unexpected ${method}`);
    return handler(params);
  }) as Call;
  return { calls, call };
}

async function openMemory(call: Call) {
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><Settings current={{ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }} onSaved={() => {}} onClose={() => {}} /></AppContext>));
  await flush();
  await act(async () => [...el.querySelector(".settings-nav")!.querySelectorAll("button")].find((b) => b.textContent === "Memory")!.click());
  await flush();
  return el;
}
const toggle = (el: HTMLElement, label: string) => el.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="Automatic memory: ${label}"]`)!;
const group = (el: HTMLElement) => el.querySelector<HTMLElement>('section[aria-label="Automatic memory"]')!;

it("shows Apollo's automatic memory policy in Settings → Memory with only the App conversations toggle, and saves through memory/privacy", async () => {
  const core = mockCore();
  const el = await openMemory(core.call);
  expect(group(el).querySelectorAll('input[role="switch"]')).toHaveLength(1);
  expect(group(el).textContent).toContain(SCOPE);
  expect(toggle(el, "App conversations").checked).toBe(true);
  expect(toggle(el, "App conversations").disabled).toBe(false);
  expect(core.calls.map((c) => c.method)).toContain("memory/privacy/get");

  await act(async () => toggle(el, "App conversations").click());
  await flush();
  expect(core.calls.filter((c) => c.method === "memory/privacy/save").map((c) => c.params)).toEqual([{ patch: { automatic: { app: false } } }]);
  expect(toggle(el, "App conversations").checked).toBe(false);
});

it("a legacy blockedAfterForget flag no longer locks the switch; the owner can turn saving back on", async () => {
  const core = mockCore({
    "memory/privacy/get": () => policy({ blockedAfterForget: true, automatic: { app: false, imessage: false, call: false } }),
    "memory/privacy/save": () => policy({ automatic: { app: true, imessage: false, call: false } }),
  });
  const el = await openMemory(core.call);
  expect(toggle(el, "App conversations").checked).toBe(false);
  expect(toggle(el, "App conversations").disabled).toBe(false);
  expect(el.textContent).not.toContain("stays off");
  expect(el.textContent).not.toContain("forgotten");
  await act(async () => toggle(el, "App conversations").click());
  await flush();
  expect(core.calls.filter((c) => c.method === "memory/privacy/save").map((c) => c.params)).toEqual([{ patch: { automatic: { app: true } } }]);
  expect(toggle(el, "App conversations").checked).toBe(true);
});

it("an unreadable policy is reported as blocked and nothing can be switched", async () => {
  const core = mockCore({ "memory/privacy/get": () => policy({ available: false, blockedAfterForget: true, automatic: { app: false, imessage: false, call: false } }) });
  const el = await openMemory(core.call);
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("The memory policy can't be read, so automatic saving is blocked.");
  expect(toggle(el, "App conversations").disabled).toBe(true);
});

it("a refused save keeps the confirmed value and says it was not saved", async () => {
  const core = mockCore({ "memory/privacy/save": () => { throw new Error("policy file is read-only"); } });
  const el = await openMemory(core.call);
  await act(async () => toggle(el, "App conversations").click());
  await flush();
  expect(toggle(el, "App conversations").checked).toBe(true);
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("Not saved: policy file is read-only");
});

it("a failed load offers a retry instead of showing switches as if they were off", async () => {
  let fail = true;
  const core = mockCore({ "memory/privacy/get": () => { if (fail) throw new Error("core restarting"); return policy(); } });
  const el = await openMemory(core.call);
  const alert = el.querySelector<HTMLElement>('[role="alert"]')!;
  expect(alert.textContent).toContain("Could not load automatic memory: core restarting");
  expect(toggle(el, "App conversations").disabled).toBe(true);
  fail = false;
  await act(async () => alert.querySelector("button")!.click());
  await flush();
  expect(toggle(el, "App conversations").checked).toBe(true);
  expect(toggle(el, "App conversations").disabled).toBe(false);
});

const withSnapshot = (memory_v1: RpcMethods["settings/get"]["result"]["memory_v1"], over: { memoryEnabled?: boolean; plugins?: RpcMethods["settings/get"]["result"]["plugins"] } = {}) => {
  const settings: HarnessSettings = {
    defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: over.memoryEnabled ?? true,
    disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true,
  };
  return mockCore({ "settings/get": () => ({ settings, plugins: over.plugins ?? [], skills: [], rules: [], tools: [], mcpServers: [], ...(memory_v1 && { memory_v1 }) }) });
};

it("with no memory plugin the core's built-in memory is named, with no plugin hint and no memory bank field", async () => {
  const el = await openMemory(withSnapshot({ backend: "builtin" }).call);
  expect(el.textContent).toContain("Built-in · this install");
  expect(el.textContent).not.toContain("No memory plugin is loaded");
  expect(el.textContent).not.toContain("Memory is off");
  expect(el.querySelector('input[aria-label="Memory bank"]')).toBeNull();
  expect(el.textContent).toContain("Saved in this Apollo's own database; there is no service to run.");
});

it("a memory plugin in use is named with its version and state, and keeps the memory bank field", async () => {
  const plugins = [{ id: "hindsight-memory", version: "0.2.0", state: "active" as const, error: null, panels: [{ id: "memory", title: "Memory", kind: "memory" as const }], permissions: [], settingsSchema: null }];
  const el = await openMemory(withSnapshot({ backend: "plugin", pluginId: "hindsight-memory" }, { plugins }).call);
  expect(el.textContent).toContain("hindsight-memory v0.2.0");
  expect(el.textContent).not.toContain("Built-in");
  expect(el.querySelector('input[aria-label="Memory bank"]')).not.toBeNull();
});

it("an enabled memory plugin that is not running says memory waits for it", async () => {
  const plugins = [{ id: "hindsight-memory", version: "0.2.0", state: "error" as const, error: "spawn failed", panels: [], permissions: [], settingsSchema: null }];
  const el = await openMemory(withSnapshot({ backend: "unavailable", pluginId: "hindsight-memory" }, { plugins }).call);
  expect(el.textContent).toContain("hindsight-memory v0.2.0 · spawn failed · memory is unavailable until it runs");
  expect(el.textContent).not.toContain("Built-in");
});

it("says memory is off only when it is switched off", async () => {
  const el = await openMemory(withSnapshot({ backend: "off" }, { memoryEnabled: false }).call);
  expect(el.textContent).toContain("Memory is off.");
  expect(el.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Use memory"]')!.checked).toBe(false);
  expect(el.querySelector('input[aria-label="Memory bank"]')).toBeNull();
});

it("turning memory off updates the status from the core's answer", async () => {
  const core = withSnapshot({ backend: "builtin" });
  const settings: HarnessSettings = {
    defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: false,
    disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true,
  };
  const call = (async (method: keyof RpcMethods, params: unknown) =>
    method === "settings/update" ? { settings, plugins: [], memory_v1: { backend: "off" } } : core.call(method as never, params as never)) as Call;
  const el = await openMemory(call);
  expect(el.textContent).toContain("Built-in · this install");
  await act(async () => el.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Use memory"]')!.click());
  await flush();
  expect(el.textContent).toContain("Memory is off.");
  expect(el.textContent).not.toContain("Built-in · this install");
});
