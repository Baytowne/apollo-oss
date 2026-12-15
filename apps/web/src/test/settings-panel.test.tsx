// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ASK_RULES, type AskRule, type HarnessSettings, type PluginSummary, type ProviderAuthState, type RpcMethods } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Settings } from "../views/Settings";
import { modelLabel } from "../views/common";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
  Reflect.deleteProperty(document, "hidden");
});

const TOKEN = "s3cret-token-value";
const flush = () => act(async () => {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
    return;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  await promise;
});
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

type Handlers = { [M in keyof RpcMethods]?: (params: RpcMethods[M]["params"]) => RpcMethods[M]["result"] };
/** `host` adds plugins the core found when it started, and the ones its saved settings keep off. */
function mockCore(overrides: Handlers = {}, host: { plugins?: PluginSummary[]; disabledPlugins?: string[]; askBefore?: AskRule[] } = {}) {
  const calls: { method: string; params: unknown }[] = [];
  let settings: HarnessSettings = {
    defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true,
    disabledSkills: [], disabledRules: [], disabledPlugins: host.disabledPlugins ?? [], pluginSettings: { "hindsight-memory": { bankId: "alex" } }, notificationsEnabled: true,
    ...(host.askBefore ? { askBefore_v1: host.askBefore } : {}),
  };
  const plugins = [
    { id: "hindsight-memory", version: "0.1.0", state: "active" as const, error: null, panels: [{ id: "memory", title: "Memory", kind: "memory" as const }], permissions: [], settingsSchema: null },
    { id: "image-generate", version: "0.1.0", state: "disabled" as const, error: null, panels: [], permissions: [], settingsSchema: null },
    ...(host.plugins ?? []),
  ];
  const tools = [{ name: "read_file", description: "Read a file", tier: "read" as const, pluginId: "agent-tools", enabled: true }];
  const mcpServers = [{ name: "docs-server", transport: "stdio" as const, state: "error" as const, error: "needs secret" }];
  let imageConfigured = false;
  let claudeConfigured = false;
  const handlers: Handlers = {
    // Copies, as off the wire: a later restart never changes what an earlier read returned.
    "settings/get": () => ({ settings, plugins: plugins.map((p) => ({ ...p })), skills: [], rules: [], tools, mcpServers }),
    "settings/update": ({ patch }) => { settings = { ...settings, ...patch }; return { settings, plugins: plugins.map((p) => ({ ...p, state: settings.disabledPlugins.includes(p.id) ? "disabled" as const : "active" as const })) }; },
    "image/key/status": () => ({ configured: imageConfigured }),
    "image/key/set": () => { imageConfigured = true; settings = { ...settings, pluginSettings: { ...settings.pluginSettings, "image-generate": { provider: "apiKey", model: "gpt-image-2.5-flare" } } }; return { configured: true, plugins, settings }; },
    "claude/key/status": () => ({ configured: claudeConfigured }),
    "claude/key/set": () => { claudeConfigured = true; return { configured: true, plugins, settings }; },
    "profile/status": () => ({ imported: false, source: null, lastImportedAt: null }),
    "memory/privacy/get": () => ({ version: 1, automatic: { app: true, imessage: false, call: false }, blockedAfterForget: false, available: true, scope: "Controls new automatic memory writes Apollo-wide." }),
    "profile/skills": () => ({ skills: [{ name: "alpha", description: "Alpha skill", source: "import/skills/alpha", enabled: true }] }),
    "profile/rules": () => ({ rules: [{ name: "AGENTS.md", source: "import/AGENTS.md", sticky: true, enabled: true }] }),
    "profile/tool-catalog": () => ({ tools, mcpServers }),
    "profile/import": () => ({ skills: 2, rules: 1, mcpServers: 1, unsupported: ["hooks"], changed: true }),
    ...overrides,
  };
  const call = (async (method: keyof RpcMethods, params: unknown) => {
    calls.push({ method, params });
    // A lookup by a union key loses the per-method params/result pairing the map enforces.
    const handler = handlers[method] as ((p: unknown) => unknown) | undefined;
    if (!handler) throw new Error(`unexpected ${method}`);
    return handler(params);
  }) as Call;
  return { calls, call, methods: () => calls.map((c) => c.method) };
}

async function mount(call: Call, store = new Store(), onClose: () => void = () => {}) {
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><Settings current={{ coreUrl: "ws://127.0.0.1:7345/rpc", token: TOKEN }} onSaved={() => {}} onClose={onClose} /></AppContext>));
  await flush();
  return el;
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!;
const go = async (el: HTMLElement, section: string) => { await act(async () => button(el.querySelector(".settings-nav")!, section).click()); await flush(); };
const toggle = (el: HTMLElement, label: string) => el.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`)!;
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
/** Opens the folded disclosure around a field through its summary, as a person does. */
const unfold = async (field: HTMLElement) => {
  const disclosure = field.closest("details")!;
  expect(disclosure.open).toBe(false);
  await act(async () => disclosure.querySelector("summary")!.click());
  expect(disclosure.open).toBe(true);
};
const card = (el: HTMLElement, name: string) => [...el.querySelectorAll<HTMLElement>(".provider-card")].find((c) => c.querySelector("h4")!.textContent === name)!;
const state = (phase: ProviderAuthState["phase"], over: Partial<ProviderAuthState> = {}): ProviderAuthState => ({ phase, account: null, flow: null, message: null, ...over });
const flowOf = (over: Partial<NonNullable<ProviderAuthState["flow"]>> = {}) =>
  ({ id: "f1", url: "https://claude.com/cai/oauth/authorize?code=true&state=s1", mode: "code" as const, userCode: null, expiresAt: Date.now() + 600_000, ...over });
/** A store whose core connection is open, so the provider cards read their accounts at once. */
function openStore() {
  const store = new Store();
  store.patch({ connState: "open" });
  return store;
}

it("opens on Providers & Models, navigates sections loading each catalog from its RPC, and never shows the token", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  expect(core.methods().sort()).toEqual(["claude/key/status", "settings/get"]);
  expect(el.querySelector('[aria-current="page"]')!.textContent).toBe("Providers & Models");

  await go(el, "Account");
  expect(el.querySelector('input[aria-label="Core URL"]')!.closest("details")!.className).toBe("settings-advanced");
  expect(el.textContent).not.toContain(TOKEN);
  expect(el.textContent).toContain("A token is saved");

  await go(el, "Skills");
  expect(el.querySelector('[aria-current="page"]')!.textContent).toBe("Skills");
  expect(core.methods()).toContain("profile/skills");
  expect(core.methods()).toContain("profile/status");
  expect(el.textContent).toContain("alpha");
  expect(el.textContent).toContain("Not imported");

  await go(el, "Rules");
  expect(core.methods()).toContain("profile/rules");
  expect(el.textContent).toContain("Always applied");

  await go(el, "Tools & MCP");
  expect(core.methods()).toContain("profile/tool-catalog");
  expect(el.textContent).toContain("docs-server");
  expect(el.textContent).toContain("needs secret");

  await go(el, "Memory");
  expect(el.textContent).toContain("hindsight-memory");
  expect(el.querySelector<HTMLInputElement>('input[aria-label="Memory bank"]')!.value).toBe("alex");
  expect(el.textContent).not.toContain(TOKEN);
});

it("sends settings/update patches and reflects the server's result", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  const updates = () => core.calls.filter((c) => c.method === "settings/update").map((c) => c.params);

  await go(el, "Memory");
  expect(toggle(el, "Use memory").checked).toBe(true);
  await act(async () => toggle(el, "Use memory").click());
  await flush();
  expect(updates()).toEqual([{ patch: { memoryEnabled: false } }]);
  expect(toggle(el, "Use memory").checked).toBe(false);

  await go(el, "Skills");
  await act(async () => toggle(el, "Enable skill alpha").click());
  await flush();
  expect(updates()[1]).toEqual({ patch: { disabledSkills: ["alpha"] } });
  expect(toggle(el, "Enable skill alpha").checked).toBe(false);

  await go(el, "Chat defaults");
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Default mode"]')!.click());
  await act(async () => button(el.querySelector('[role="listbox"]')!, "Plan").click());
  await flush();
  expect(updates()[2]).toEqual({ patch: { defaultMode: "plan" } });
  expect(el.querySelector('[aria-label="Default mode"]')!.textContent).toContain("Plan");

  await go(el, "Permissions");
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Policy for read_file"]')!.click());
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) => b.textContent === "Never run")!.click());
  await flush();
  expect(updates()[3]).toEqual({ patch: { toolPolicy: { read_file: "deny" } } });
});

it("keeps the switch at the server value and shows the error when an update fails", async () => {
  const core = mockCore({ "settings/update": () => { throw new Error("thread running"); } });
  const el = await mount(core.call);
  await go(el, "Memory");
  await act(async () => toggle(el, "Use memory").click());
  await flush();
  expect(toggle(el, "Use memory").checked).toBe(true);
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("thread running");
});

it("previews a profile import as a dry run before confirming it", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  await go(el, "Skills");
  const imports = () => core.calls.filter((c) => c.method === "profile/import").map((c) => c.params);
  expect(button(el, "Preview import").disabled).toBe(true);
  await type(el.querySelector<HTMLInputElement>('input[aria-label="Import source directory"]')!, "  C:/Users/me/.omp/agent ");
  await act(async () => button(el, "Preview import").click());
  await flush();
  expect(imports()).toEqual([{ sourceDir: "C:/Users/me/.omp/agent", dryRun: true }]);
  expect(el.textContent).toContain("2 skills, 1 rules, 1 MCP servers");
  expect(el.textContent).toContain("Skipped: hooks");

  const statusBefore = core.methods().filter((m) => m === "profile/status").length;
  const skillsBefore = core.methods().filter((m) => m === "profile/skills").length;
  await act(async () => button(el, "Import now").click());
  await flush();
  expect(imports()[1]).toEqual({ sourceDir: "C:/Users/me/.omp/agent", dryRun: false });
  expect(core.methods().filter((m) => m === "profile/status").length).toBe(statusBefore + 1);
  expect(core.methods().filter((m) => m === "profile/skills").length).toBe(skillsBefore + 1);
  expect(el.textContent).toContain("Imported 2 skills");
});

it("shows an actionable error when settings cannot load, and retries", async () => {
  let fail = true;
  const core = mockCore();
  const healthy = core.call;
  const call = (async (method: string, params: unknown) => {
    if (method === "settings/get" && fail) throw new Error("core unreachable");
    return healthy(method as never, params as never);
  }) as Call;
  const el = await mount(call);
  await go(el, "Chat defaults");
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("core unreachable");
  expect(el.querySelector('[aria-label="Default mode"]')).toBeNull();
  fail = false;
  await act(async () => button(el, "Retry").click());
  await flush();
  expect(el.querySelector('[role="alert"]')).toBeNull();
  expect(el.querySelector('[aria-label="Default mode"]')).not.toBeNull();
});

it("clears the image API key input after saving without displaying the secret", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  await go(el, "Plugins");
  const input = el.querySelector<HTMLInputElement>('input[aria-label="Image API key"]')!;
  const secret = "sk-" + "z".repeat(36);
  await type(input, secret);
  await act(async () => button(el, "Connect key").click());
  await flush();
  expect(input.value).toBe("");
  expect(el.textContent).not.toContain(secret);
});

it("marks plugins built into the core as Built in, and keeps their enable toggle", async () => {
  const builtin: PluginSummary = { id: "model-builtin", version: "0.1.0", state: "active", error: null, panels: [], permissions: [], settingsSchema: null, builtin: true };
  const core = mockCore({}, { plugins: [builtin] });
  const el = await mount(core.call);
  await go(el, "Plugins");
  const rows = [...el.querySelectorAll(".settings-item")];
  const row = rows.find((r) => r.textContent?.includes("model-builtin") || r.textContent?.includes("Model builtin"))!;
  expect(row.textContent).toContain("Built in \u00b7 v0.1.0 \u00b7 active");
  expect(row.querySelector('[aria-label^="Enable "]')).not.toBeNull();
  expect(rows.filter((r) => r.textContent?.includes("Built in")).length).toBe(1);
});

it("clears the Claude API key input after saving without displaying the secret", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  await go(el, "Providers & Models");
  const input = el.querySelector<HTMLInputElement>('input[aria-label="Claude API key"]')!;
  await unfold(input);
  const secret = "sk-ant-" + "q".repeat(40);
  await type(input, secret);
  await act(async () => button(el, "Connect key").click());
  await flush();
  expect(input.value).toBe("");
  expect(el.textContent).not.toContain(secret);
});

it("lists Claude and ChatGPT sign-in without any models, and says plainly when a provider's plugin is not installed", async () => {
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => { throw new RpcError("plugin not active: codex-agent", "plugin_unavailable"); },
    "models/list": () => ({ models: [], default: null }),
  });
  const el = await mount(core.call, openStore());
  expect(el.querySelector('[aria-current="page"]')!.textContent).toBe("Providers & Models");
  const claude = card(el, "Claude");
  expect(claude.dataset.phase).toBe("signed_out");
  expect(button(claude, "Sign in").disabled).toBe(false);
  const chatgpt = card(el, "ChatGPT");
  expect(chatgpt.dataset.phase).toBe("missing");
  expect(chatgpt.textContent).toContain("ChatGPT is not installed on this Apollo host");
  expect(button(chatgpt, "Sign in")).toBeUndefined();
  expect(el.querySelector('[data-phase="connected"]')).toBeNull();
  expect(el.querySelector(".model-roster")).toBeNull();
});

it("signs in to Claude through its official page and a pasted code, clears the code, and refreshes models once connected", async () => {
  const GOOD = "abcDEF123#xyz456";
  const flow = flowOf();
  const opus = { id: "claude/opus", provider: "claude", contextWindow: 200_000 };
  let claude = state("signed_out");
  let listed: (typeof opus)[] = [];
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => claude,
    "plugin/claude-agent/auth/start": () => (claude = state("pending", { flow })),
    "plugin/claude-agent/auth/code": (params) => {
      const code = params && typeof params === "object" && "code" in params ? params.code : null;
      if (code !== GOOD) return (claude = state("pending", { flow, message: "That code does not match this sign-in. Paste the code from the Claude page again." }));
      listed = [opus];
      return (claude = state("connected", { account: { label: "alex@example.com", plan: "max" } }));
    },
    "plugin/codex-agent/auth/status": () => state("signed_out"),
    "models/list": () => ({ models: listed, default: null }),
  });
  const store = openStore();
  const el = await mount(core.call, store);
  const claudeCard = () => card(el, "Claude");

  await act(async () => button(claudeCard(), "Sign in").click());
  await flush();
  const link = claudeCard().querySelector<HTMLAnchorElement>("a.provider-continue")!;
  expect(link.href).toBe(flow.url);
  expect(link.target).toBe("_blank");
  expect(link.rel).toContain("noopener");
  expect(document.activeElement).toBe(link);
  expect(claudeCard().textContent).toMatch(/Link expires in \d+:\d\d/);

  const field = () => claudeCard().querySelector<HTMLInputElement>('input[aria-label="Claude authorization code"]')!;
  await type(field(), "wrong-code");
  await act(async () => button(claudeCard(), "Submit code").click());
  await flush();
  expect(field().value).toBe("");
  expect(claudeCard().dataset.phase).toBe("pending");
  expect(claudeCard().textContent).toContain("does not match this sign-in");

  await type(field(), `  ${GOOD} `);
  await act(async () => button(claudeCard(), "Submit code").click());
  await flush();
  expect(core.calls.filter((c) => c.method === "plugin/claude-agent/auth/code").map((c) => c.params)).toEqual([{ id: "f1", code: "wrong-code" }, { id: "f1", code: GOOD }]);
  expect(el.querySelector('input[aria-label="Claude authorization code"]')).toBeNull();
  expect(el.textContent).not.toContain(GOOD);
  expect(claudeCard().dataset.phase).toBe("connected");
  expect(claudeCard().textContent).toContain("alex@example.com · Max");
  expect(store.getState().models).toEqual([opus]);
  expect(claudeCard().textContent).toContain("Connected");
});

it("restores a pending ChatGPT device sign-in, polls it only while pending and visible, and stops once connected", async () => {
  vi.useFakeTimers();
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const flow = { id: "d1", url: "https://auth.openai.com/codex/device", mode: "device" as const, userCode: "WXYZ-1234", expiresAt: Date.now() + 900_000 };
  let codex = state("pending", { flow });
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => codex,
    "models/list": () => ({ models: [], default: null }),
  });
  const polls = () => core.methods().filter((m) => m === "plugin/codex-agent/auth/status").length;
  const lists = () => core.methods().filter((m) => m === "models/list").length;
  const store = openStore();
  let el = await mount(core.call, store);
  const chatgpt = () => card(el, "ChatGPT");
  expect(chatgpt().dataset.phase).toBe("pending");
  expect(chatgpt().querySelector(".provider-code code")!.textContent).toBe("WXYZ-1234");
  expect(chatgpt().querySelector('button[aria-label="Copy code"]')).not.toBeNull();
  expect(chatgpt().querySelector<HTMLAnchorElement>("a.provider-continue")!.href).toBe(flow.url);
  // A sign-in restored on open does not take focus.
  expect(document.activeElement).not.toBe(chatgpt().querySelector("a.provider-continue"));
  expect(polls()).toBe(1);

  await tick(3000);
  expect(polls()).toBe(2);
  hidden = true;
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await tick(30_000);
  expect(polls()).toBe(2);
  hidden = false;
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await flush();
  expect(polls()).toBe(3);

  // A reconnect reads the server's state again.
  await act(async () => store.patch({ connState: "closed" }));
  await act(async () => store.patch({ connState: "open" }));
  await flush();
  expect(polls()).toBe(4);

  // Closing Settings stops polling; reopening restores the same sign-in from the server.
  act(() => root!.unmount());
  await tick(30_000);
  expect(polls()).toBe(4);
  el = await mount(core.call, store);
  expect(polls()).toBe(5);
  expect(chatgpt().querySelector(".provider-code code")!.textContent).toBe("WXYZ-1234");

  codex = state("connected", { account: { label: "alex@example.com", plan: "plus" } });
  const before = lists();
  await tick(3000);
  expect(polls()).toBe(6);
  expect(chatgpt().dataset.phase).toBe("connected");
  expect(chatgpt().textContent).toContain("alex@example.com · Plus");
  expect(lists()).toBe(before + 1);
  await tick(60_000);
  expect(polls()).toBe(6);
});

it("restarts an expired sign-in, refuses a link off the provider's own hosts, and cancels exactly the flow on screen", async () => {
  const flows = [flowOf({ id: "f1", expiresAt: Date.now() - 1 }), flowOf({ id: "f2", url: "https://claude.com.evil.example/cai/oauth/authorize" })];
  let claude = state("signed_out");
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => claude,
    "plugin/claude-agent/auth/start": () => (claude = state("pending", { flow: flows.shift()! })),
    "plugin/claude-agent/auth/cancel": () => (claude = state("signed_out")),
    "plugin/codex-agent/auth/status": () => state("signed_out"),
    "models/list": () => ({ models: [], default: null }),
  });
  const el = await mount(core.call, openStore());
  const claudeCard = () => card(el, "Claude");
  await act(async () => button(claudeCard(), "Sign in").click());
  await flush();
  expect(claudeCard().textContent).toContain("This sign-in expired");
  expect(el.querySelector("a.provider-continue")).toBeNull();

  await act(async () => button(claudeCard(), "Start again").click());
  await flush();
  expect(claudeCard().textContent).toContain("will not open it");
  expect(el.querySelector("a.provider-continue")).toBeNull();

  await act(async () => button(claudeCard(), "Cancel").click());
  await flush();
  expect(core.calls.filter((c) => c.method === "plugin/claude-agent/auth/cancel").map((c) => c.params)).toEqual([{ id: "f1" }, { id: "f2" }]);
  expect(core.methods().filter((m) => m === "plugin/claude-agent/auth/start")).toHaveLength(2);
  expect(claudeCard().dataset.phase).toBe("signed_out");
  expect(button(claudeCard(), "Sign in")).toBeDefined();
});

it("turns provider failures into one readable line with a retry, and never shows a malformed answer or a model list as connected", async () => {
  let starts = 0;
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/claude-agent/auth/start": () => {
      if (++starts === 1) throw new Error('Claude Code exited: {"type":"error","error":{"type":"overloaded_error"}}\n    at ChildProcess.exithandler (node:child_process:422:12)');
      return state("pending", { flow: flowOf() });
    },
    "plugin/codex-agent/auth/status": () => ({ phase: "connected", account: "alex@example.com" }),
    "models/list": () => ({ models: [{ id: "codex/gpt-5.1", provider: "codex", contextWindow: 400_000 }], default: null }),
  });
  const el = await mount(core.call, openStore());
  const chatgpt = card(el, "ChatGPT");
  expect(chatgpt.dataset.phase).toBe("failed");
  expect(chatgpt.querySelector('[role="alert"]')!.textContent).toContain("could not read");

  const claudeCard = () => card(el, "Claude");
  await act(async () => button(claudeCard(), "Sign in").click());
  await flush();
  const alert = claudeCard().querySelector('[role="alert"]')!.textContent!;
  expect(alert).toContain("Claude Code exited");
  expect(alert).not.toMatch(/[{}]|node:child_process|exithandler/);
  expect(claudeCard().dataset.phase).toBe("signed_out");
  await act(async () => button(claudeCard(), "Retry").click());
  await flush();
  expect(starts).toBe(2);
  expect(claudeCard().dataset.phase).toBe("pending");
  expect(claudeCard().querySelector('[role="alert"]')).toBeNull();
});

it("signs out of Claude only after its shared-host warning is confirmed, then refreshes models", async () => {
  let claude = state("connected", { account: { label: "alex@example.com", plan: "max" } });
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => claude,
    "plugin/claude-agent/auth/logout": () => (claude = state("signed_out")),
    "plugin/codex-agent/auth/status": () => { throw new Error("unknown rpc: auth/status"); },
    "models/list": () => ({ models: [], default: null }),
  });
  const el = await mount(core.call, openStore());
  const claudeCard = () => card(el, "Claude");
  const logouts = () => core.calls.filter((c) => c.method === "plugin/claude-agent/auth/logout");
  expect(claudeCard().dataset.phase).toBe("connected");
  expect(card(el, "ChatGPT").textContent).toContain("too old to sign in");

  await act(async () => button(claudeCard(), "Sign out").click());
  expect(claudeCard().textContent).toContain("Sign out of Claude on this host?");
  expect(claudeCard().textContent).toContain("deletes the saved sign-in that every Claude Code app on the host shares");
  expect(document.activeElement).toBe(button(claudeCard(), "Keep signed in"));
  await act(async () => button(claudeCard(), "Keep signed in").click());
  expect(claudeCard().textContent).not.toContain("Sign out of Claude on this host?");
  expect(logouts()).toHaveLength(0);

  await act(async () => button(claudeCard(), "Sign out").click());
  const lists = core.methods().filter((m) => m === "models/list").length;
  await act(async () => button(claudeCard(), "Sign out of Claude").click());
  await flush();
  expect(logouts().map((c) => c.params)).toEqual([{}]);
  expect(claudeCard().dataset.phase).toBe("signed_out");
  expect(core.methods().filter((m) => m === "models/list").length).toBe(lists + 1);
});


it("reads plugin states again on every reconnect, so a provider shows how a restarted core started it without reopening Settings", async () => {
  // Turned on, so the core starts it at its next restart.
  const codex: PluginSummary = { id: "codex-agent", version: "0.1.0", state: "disabled", error: null, panels: [], permissions: [], settingsSchema: null };
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => {
      if (codex.state !== "active") throw new RpcError("plugin not active: codex-agent", "plugin_unavailable");
      return state("signed_out");
    },
    "models/list": () => ({ models: [], default: null }),
  }, { plugins: [codex] });
  const store = openStore();
  const el = await mount(core.call, store);
  const chatgpt = () => card(el, "ChatGPT");
  const reads = () => core.methods().filter((m) => m === "settings/get").length;
  // The core restarts and starts the plugin as given; the app then connects and signs in again.
  const restart = async (started: Pick<PluginSummary, "state" | "error">) => {
    Object.assign(codex, started);
    await act(async () => store.patch({ connState: "closed" }));
    await act(async () => store.patch({ connState: "open" }));
    await flush();
  };
  const draft = el.querySelector<HTMLInputElement>('input[aria-label="Claude API key"]')!;
  await unfold(draft);
  await type(draft, "sk-ant-draft");

  await restart({ state: "error", error: "exited with code 1" });
  expect(reads()).toBe(2);
  expect(chatgpt().dataset.phase).toBe("missing");
  expect(chatgpt().textContent).toContain("exited with code 1");
  expect(button(chatgpt(), "Turn on ChatGPT")).toBeUndefined();
  expect(button(chatgpt(), "Check again").disabled).toBe(false);
  // Reading settings again keeps what was typed.
  expect(el.querySelector('input[aria-label="Claude API key"]')).toBe(draft);
  expect(draft.value).toBe("sk-ant-draft");

  await restart({ state: "active", error: null });
  expect(reads()).toBe(3);
  expect(chatgpt().dataset.phase).toBe("signed_out");
  expect(button(chatgpt(), "Sign in").disabled).toBe(false);
});

it("shows a signed-in ChatGPT account Apollo can't use, with its plan and reason, and offers another account or a confirmed sign-out", async () => {
  const RUNNING = "A ChatGPT request is running; change the sign-in after it finishes.";
  const flow = { id: "d2", url: "https://auth.openai.com/codex/device", mode: "device" as const, userCode: "ABCD-9876", expiresAt: Date.now() + 900_000 };
  let codex = state("error", {
    account: { label: "alex@work.example", plan: "self_serve_business_usage_based" },
    message: "Apollo supports personal ChatGPT plans only. Sign in with a personal account.",
  });
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => codex,
    // A ChatGPT request is running: the plugin keeps the account and says why.
    "plugin/codex-agent/auth/logout": () => ({ ...codex, message: RUNNING }),
    "plugin/codex-agent/auth/start": () => (codex = state("pending", { flow })),
    "models/list": () => ({ models: [], default: null }),
  });
  const el = await mount(core.call, openStore());
  const chatgpt = () => card(el, "ChatGPT");
  expect(chatgpt().dataset.phase).toBe("error");
  expect(chatgpt().querySelector(".provider-state")!.textContent).toContain("Can't use this account");
  expect(chatgpt().querySelector(".provider-name small")!.textContent).toBe("alex@work.example · Self serve business usage based");
  expect(chatgpt().querySelector(".provider-message")!.textContent).toContain("personal ChatGPT plans only");
  expect(chatgpt().querySelector(".provider-note")).toBeNull();
  expect(button(chatgpt(), "Reconnect")).toBeUndefined();

  await act(async () => button(chatgpt(), "Sign out").click());
  expect(chatgpt().textContent).toContain("Sign out of ChatGPT in Apollo?");
  expect(button(chatgpt(), "Use another account")).toBeUndefined();
  await act(async () => button(chatgpt(), "Sign out of ChatGPT").click());
  await flush();
  expect(core.calls.filter((c) => c.method === "plugin/codex-agent/auth/logout").map((c) => c.params)).toEqual([{}]);
  expect(chatgpt().textContent).not.toContain("Sign out of ChatGPT in Apollo?");
  expect(chatgpt().querySelector(".provider-message")!.textContent).toBe(RUNNING);
  expect(chatgpt().querySelector(".provider-name small")!.textContent).toContain("alex@work.example");

  await act(async () => button(chatgpt(), "Use another account").click());
  await flush();
  expect(core.methods()).toContain("plugin/codex-agent/auth/start");
  expect(chatgpt().dataset.phase).toBe("pending");
  expect(chatgpt().querySelector(".provider-code code")!.textContent).toBe("ABCD-9876");
  expect(chatgpt().querySelector(".provider-name small")!.textContent).toBe("ChatGPT subscription");
});

it("names the model Automatic starts new chats on, and reads the default again after each choice", async () => {
  const listed = [{ id: "codex/gpt-5.1", provider: "codex", contextWindow: 400_000 }, { id: "claude/opus", provider: "claude", contextWindow: 200_000 }];
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => state("signed_out"),
    // As the core answers: the chosen default, else the first subscription model.
    "models/list": () => ({ models: listed, default: chosen() ?? "codex/gpt-5.1" }),
  });
  const updates = () => core.calls.filter((c) => c.method === "settings/update").map((c) => c.params);
  const chosen = () => {
    const p = updates().at(-1);
    return p && typeof p === "object" && "patch" in p && p.patch && typeof p.patch === "object" && "defaultModel" in p.patch && typeof p.patch.defaultModel === "string" ? p.patch.defaultModel : null;
  };
  const store = openStore();
  const el = await mount(core.call, store);
  const value = () => el.querySelector(".model-select .picker-value")!.textContent;
  const choose = async (pick: (label: string) => boolean) => {
    await act(async () => el.querySelector<HTMLButtonElement>('.model-select [aria-label="Default model"]')!.click());
    await act(async () => el.querySelector<HTMLButtonElement>(".model-select .picker-more")?.click());
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>('.model-select [role="option"]')].find((o) => pick(o.querySelector("span")!.textContent!))!.click());
    await flush();
  };
  expect(value()).toContain(modelLabel("codex/gpt-5.1"));
  await choose((label) => label === modelLabel("claude/opus"));
  expect(updates().at(-1)).toEqual({ patch: { defaultModel: "claude/opus" } });
  // New chats follow at once: the local default is read again, not left at the old one.
  expect(store.getState().defaultModel).toBe("claude/opus");
  // Back to the automatic choice: the one entry that is no model.
  await choose((label) => !listed.some((m) => modelLabel(m.id) === label));
  expect(updates().at(-1)).toEqual({ patch: { defaultModel: null } });
  expect(store.getState().defaultModel).toBe("codex/gpt-5.1");
  expect(value()).toContain(modelLabel("codex/gpt-5.1"));
});

it("shows every destination in labeled sidebar groups with a way back, and nothing behind a disclosure", async () => {
  const core = mockCore();
  let closed = 0;
  const el = await mount(core.call, undefined, () => closed++);
  expect(el.querySelector(".settings-nav-more")).toBeNull();
  const groups = [...el.querySelectorAll(".settings-nav-group")].map(g => [g.querySelector("h4")!.textContent, [...g.querySelectorAll("button")].map(b => b.textContent)]);
  expect(groups).toEqual([
    ["General", ["Appearance & keyboard", "Account"]],
    ["AI & chats", ["Providers & Models", "Usage", "Analytics", "Chat defaults", "Memory"]],
    ["Advanced", ["Permissions", "Plugins", "Skills", "Commands", "Rules", "Tools & MCP"]],
  ]);
  expect(el.querySelectorAll(".settings-nav-group button svg")).toHaveLength(13);
  await go(el, "Skills");
  expect(el.querySelector(".settings-section-heading h3")!.textContent).toBe("Skills");
  expect(el.querySelector(".settings-section-heading p")).toBeNull();
  await act(async () => el.querySelector<HTMLButtonElement>(".settings-back")!.click());
  expect(closed).toBe(1);
  expect(core.methods()).not.toContain("settings/update");
});

it("offers every available destination in the narrow section menu without advertising unavailable setup", async () => {
  const core = mockCore();
  const el = await mount(core.call);
  const menu = el.querySelector<HTMLSelectElement>('[aria-label="Settings section"]')!;
  expect([...menu.options].map(o => o.value)).toEqual(["providers", "usage", "analytics", "chats", "appearance", "account", "permissions", "memory", "plugins", "skills", "commands", "rules", "tools"]);
  await act(async () => { menu.value = "chats"; menu.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(el.querySelector(".settings-section-heading h3")!.textContent).toBe("Chat defaults");
  expect(el.querySelector('[aria-current="page"]')!.textContent).toBe("Chat defaults");
  expect(core.methods()).not.toContain("settings/update");
});

it("puts the saved model before account setup and preserves it while additional providers stay available", async () => {
  const core = mockCore({
    "settings/get": () => ({ settings: { defaultModel: "grok/owner-choice", defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true }, plugins: [], tools: [], skills: [], rules: [], mcpServers: [] }),
    "models/list": () => ({ models: [], default: null }),
  });
  const el = await mount(core.call, openStore());
  const model = el.querySelector('[aria-label="Default model"]')!;
  expect(model.textContent).toContain(modelLabel("grok/owner-choice"));
  // Above the accounts on screen and first in the document, so keyboard focus follows what the owner sees.
  expect(model.compareDocumentPosition(el.querySelector(".provider-grid")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(el.querySelector<HTMLInputElement>(".provider-search input")).not.toBeNull();
  // Grok, Cursor and X are one plan and one card; Cursor no longer has its own card.
  expect(card(el, "X Subscription")).toBeDefined();
  expect(card(el, "Cursor")).toBeUndefined();
  expect(card(el, "Grok / X")).toBeUndefined();
  expect(card(el, "OpenCode")).toBeDefined();
  expect(el.querySelector(".settings-models")).toBeNull();
  expect(core.methods()).not.toContain("settings/update");
});

it("shows a folded-in sign-in whose plugin is switched off as Off, without asking its plugin or offering sign-in", async () => {
  const core = mockCore({}, { disabledPlugins: ["cursor-agent"] });
  const el = await mount(core.call, openStore());
  const x = card(el, "X Subscription");
  const part = [...x.querySelectorAll<HTMLElement>(".provider-part")].find((p) => p.querySelector("strong")!.textContent === "Cursor")!;
  expect(part.querySelector(".provider-state")!.textContent).toBe("Off");
  expect(part.textContent).toContain("Settings → Plugins");
  expect(part.querySelector("button")).toBeNull();
});

it("lists the core's API-key provider catalog beside the built-in providers, plans with subscriptions, and searches it", async () => {
  const { setCatalog } = await import("../views/providerAuth");
  const specs = setCatalog({ providers: [
    { id: "groq", name: "Groq", plan: false, keyUrl: "https://console.groq.com/keys", hosts: ["console.groq.com"], models: 20 },
    { id: "zai", name: "Z.AI (GLM Coding Plan)", plan: true, keyUrl: "https://z.ai/manage-apikey/apikey-list", hosts: ["z.ai"], models: 18 },
    { id: "opencode", name: "Shadow of a built-in provider", plan: false, keyUrl: null, hosts: [], models: 1 },
    { id: "../bad", name: "Bad id", plan: false, keyUrl: null, hosts: [], models: 1 },
    { id: "evil", name: "Bad link", plan: false, keyUrl: "javascript:alert(1)", hosts: [], models: 1 },
  ] });
  expect(specs.map((s) => s.id)).toEqual(["groq", "zai", "evil"]);
  expect(specs[2]!.keyUrl).toBeUndefined();
  try {
    const core = mockCore({ "models/list": () => ({ models: [], default: null }) });
    const el = await mount(core.call, openStore());
    const groupOf = (name: string) => card(el, name).closest(".settings-group")!.getAttribute("aria-label");
    expect(card(el, "Groq").textContent).toContain("API key · pay-as-you-go · 20 models");
    expect(card(el, "Z.AI (GLM Coding Plan)").textContent).toContain("Plan · API key");
    expect(groupOf("Z.AI (GLM Coding Plan)")).toBe("Subscriptions");
    expect(groupOf("Claude")).toBe("Subscriptions");
    expect(groupOf("Groq")).toBe("API keys");
    await type(el.querySelector<HTMLInputElement>('input[placeholder="Search providers"]')!, "groq");
    expect([...el.querySelectorAll(".provider-card h4")].map((h) => h.textContent)).toEqual(["Groq"]);
  } finally {
    act(() => void setCatalog({ providers: [] }));
  }
});

it("shows one OpenCode login that covers the Go plan and never asks for a separate Go key", async () => {
  const core = mockCore({
    "plugin/model-openrouter/auth/status": () => state("connected"),
    "models/list": () => ({ models: [{ id: "opencode/a", provider: "opencode", contextWindow: null }, { id: "opencode-go/b", provider: "opencode-go", contextWindow: null }], default: null }),
  });
  const el = await mount(core.call, openStore());
  const names = [...el.querySelectorAll(".provider-card h4")].map((h) => h.textContent);
  expect(names.filter((n) => n?.startsWith("OpenCode"))).toEqual(["OpenCode"]);
  expect(card(el, "OpenCode").textContent).toContain("pay-as-you-go and Go plan");
  expect(core.calls.filter((c) => c.method.startsWith("plugin/model-openrouter/auth/")).every((c) => (c.params as { provider?: string }).provider !== "opencode-go")).toBe(true);
});

const DESIGN_PLUGINS: PluginSummary[] = ["claude-agent", "mcp-bridge"].map((id) => ({ id, version: "0.1.0", state: "active" as const, error: null, panels: [], permissions: [], settingsSchema: null }));
const DESIGN = "Claude Design & artifacts";
const CLOSING = "The standalone Claude Design site and its connection close on December 14, 2026.";
const designRow = (el: HTMLElement) => card(el, DESIGN).querySelector<HTMLElement>(".design-row")!;
const paramsOf = (core: ReturnType<typeof mockCore>, method: string) => core.calls.filter((c) => c.method === method).map((c) => c.params);
/** Pins the clock the card reads for the December 14, 2026 closing of standalone Claude Design. */
const pinDate = (d: Date) => { const spy = vi.spyOn(Date, "now").mockReturnValue(d.getTime()); return () => spy.mockRestore(); };

it("lists one searchable Claude Design & artifacts card after Claude with only the Claude chats sign-in, and says plainly when its plugin is missing", async () => {
  const unpin = pinDate(new Date(2026, 10, 11, 12));
  try {
    const core = mockCore({
      "plugin/claude-agent/auth/status": () => state("signed_out"),
      "plugin/codex-agent/auth/status": () => state("signed_out"),
      "models/list": () => ({ models: [], default: null }),
    }, { plugins: [DESIGN_PLUGINS[1]!] });
    const el = await mount(core.call, openStore());
    const design = card(el, DESIGN);
    expect(design.closest(".settings-group")!.getAttribute("aria-label")).toBe("Subscriptions");
    expect(card(el, "Claude").nextElementSibling).toBe(design);
    expect(design.querySelector(".provider-name small")!.textContent).toBe("Claude subscription");
    expect(design.textContent).toContain("Claude chats use Claude Code’s own Claude Design and artifacts sign-in.");
    expect(design.textContent).toContain("Other models reach artifacts through Apollo’s artifact tool, not this sign-in.");
    expect([...design.querySelectorAll(".design-row strong")].map((s) => s.textContent)).toEqual(["Claude chats"]);
    expect(design.textContent).not.toContain("Other models use");
    expect(designRow(el).dataset.phase).toBe("missing");
    expect(designRow(el).textContent).toContain("The Claude plugin is not installed on this Apollo host");
    expect(design.querySelector(".design-closing")!.textContent).toBe(CLOSING);
    expect(button(design, "Sign in")).toBeUndefined();
    expect(button(design, "Sign out")).toBeUndefined();
    // The core said the Claude plugin does not run, so it was not asked, and Apollo's own MCP sign-in is never read.
    expect(core.methods().filter((m) => m.includes("/design/") || m.includes("/oauth/"))).toEqual([]);

    const search = el.querySelector<HTMLInputElement>('input[placeholder="Search providers"]')!;
    await type(search, "Claude Design");
    expect([...el.querySelectorAll(".provider-card h4")].map((h) => h.textContent)).toEqual([DESIGN]);
    await type(search, "artifacts");
    expect([...el.querySelectorAll(".provider-card h4")].map((h) => h.textContent)).toEqual([DESIGN]);
    await type(search, "claude");
    expect([...el.querySelectorAll(".provider-card h4")].map((h) => h.textContent)).toEqual(["Claude", DESIGN]);
    await type(search, "groq");
    expect(el.querySelector(".claude-design")).toBeNull();
    expect(core.methods()).not.toContain("settings/update");
  } finally { unpin(); }
});

it("signs Claude chats in to Claude Design with a pasted code, clears the code, and offers revoking at claude.ai until December 14 instead of a sign-out", async () => {
  const unpin = pinDate(new Date(2026, 10, 11, 12));
  try {
    const GOOD = "design-CODE-9876#state";
    const flow = flowOf({ id: "d1", url: "https://claude.ai/oauth/authorize?code=true&state=design" });
    let chats = state("signed_out");
    const core = mockCore({
      "plugin/claude-agent/auth/status": () => state("connected", { account: { label: "alex@example.com", plan: "max" } }),
      "plugin/codex-agent/auth/status": () => state("signed_out"),
      "plugin/claude-agent/design/status": () => chats,
      "plugin/claude-agent/design/start": () => (chats = state("pending", { flow })),
      "plugin/claude-agent/design/code": (params) => {
        const code = params && typeof params === "object" && "code" in params ? params.code : null;
        if (code !== GOOD) return (chats = state("pending", { flow, message: "That code does not match this sign-in." }));
        return (chats = state("connected", { account: { label: "alex@example.com", plan: null } }));
      },
      "models/list": () => ({ models: [], default: null }),
    }, { plugins: DESIGN_PLUGINS });
    const el = await mount(core.call, openStore());
    const row = () => designRow(el);
    expect(row().dataset.phase).toBe("signed_out");
    expect(row().textContent).toContain("Not signed in");

    await act(async () => button(row(), "Sign in").click());
    await flush();
    const link = row().querySelector<HTMLAnchorElement>("a.provider-continue")!;
    expect(link.href).toBe(flow.url);
    expect(link.rel).toContain("noopener");
    expect(document.activeElement).toBe(link);
    const field = () => row().querySelector<HTMLInputElement>('input[aria-label="Claude Design for Claude chats authorization code"]')!;
    expect(field().placeholder).toBe("Paste the code");

    await type(field(), "wrong");
    await act(async () => button(row(), "Submit code").click());
    await flush();
    expect(field().value).toBe("");
    expect(row().textContent).toContain("does not match");

    await type(field(), ` ${GOOD} `);
    await act(async () => button(row(), "Submit code").click());
    await flush();
    expect(paramsOf(core, "plugin/claude-agent/design/start")).toEqual([{}]);
    expect(paramsOf(core, "plugin/claude-agent/design/code")).toEqual([{ id: "d1", code: "wrong" }, { id: "d1", code: GOOD }]);
    expect(el.querySelector('input[aria-label="Claude Design for Claude chats authorization code"]')).toBeNull();
    expect(el.textContent).not.toContain(GOOD);
    expect(el.innerHTML).not.toContain(GOOD);
    expect(row().dataset.phase).toBe("connected");
    expect(row().textContent).toContain("Connected · alex@example.com");
    expect(button(row(), "Sign out")).toBeUndefined();
    expect(row().textContent).toContain("To revoke this access, use claude.ai/design/settings until December 14, 2026, then Claude’s settings.");
    const revoke = [...row().querySelectorAll<HTMLAnchorElement>(".provider-note a[href]")];
    expect(revoke.map((a) => a.href)).toEqual(["https://claude.ai/design/settings", "https://claude.ai/settings"]);
    expect(revoke.every((a) => a.target === "_blank" && a.rel.includes("noopener"))).toBe(true);
    // Apollo's own Claude Design MCP sign-in is gone: nothing reads or starts it.
    expect(core.methods().filter((m) => m.startsWith("plugin/mcp-bridge/"))).toEqual([]);
    expect(core.methods().filter((m) => m.startsWith("plugin/claude-agent/auth/") && m !== "plugin/claude-agent/auth/status")).toEqual([]);
  } finally { unpin(); }
});

it("drops the closing notice and the claude.ai/design revoke link after December 14, 2026", async () => {
  const unpin = pinDate(new Date(2026, 11, 15, 0, 0, 1));
  try {
    const core = mockCore({
      "plugin/claude-agent/auth/status": () => state("signed_out"),
      "plugin/codex-agent/auth/status": () => state("signed_out"),
      "plugin/claude-agent/design/status": () => state("connected", { account: { label: "alex@example.com", plan: null } }),
      "models/list": () => ({ models: [], default: null }),
    }, { plugins: DESIGN_PLUGINS });
    const el = await mount(core.call, openStore());
    const design = card(el, DESIGN);
    expect(design.querySelector(".design-closing")).toBeNull();
    expect(design.textContent).not.toContain("December 14");
    expect(designRow(el).dataset.phase).toBe("connected");
    expect(designRow(el).textContent).toContain("To revoke this access, use Claude’s settings.");
    expect([...designRow(el).querySelectorAll<HTMLAnchorElement>(".provider-note a[href]")].map((a) => a.href)).toEqual(["https://claude.ai/settings"]);
  } finally { unpin(); }
  const { standaloneOpen } = await import("../views/ClaudeDesignCard");
  expect(standaloneOpen(new Date(2026, 11, 14, 23, 59).getTime())).toBe(true);
  expect(standaloneOpen(new Date(2026, 11, 15).getTime())).toBe(false);
});

it("never shows a malformed Claude Design answer, an off-host link or an older plugin as signed in", async () => {
  let reads = 0;
  const core = mockCore({
    "plugin/claude-agent/auth/status": () => state("signed_out"),
    "plugin/codex-agent/auth/status": () => state("signed_out"),
    "plugin/claude-agent/design/status": () => (++reads === 1 ? { phase: "connected", account: "alex@example.com" } : reads === 2 ? { phase: "signed_in" } : state("signed_out")) as unknown as ProviderAuthState,
    "plugin/claude-agent/design/start": () => state("pending", { flow: flowOf({ id: "x1", url: "https://claude.ai.evil.example/oauth/authorize" }) }),
    "plugin/claude-agent/design/cancel": () => { throw new Error("unknown rpc: design/cancel"); },
    "models/list": () => ({ models: [], default: null }),
  }, { plugins: DESIGN_PLUGINS });
  const el = await mount(core.call, openStore());
  const chats = () => designRow(el);
  expect(chats().dataset.phase).toBe("failed");
  expect(chats().querySelector('[role="alert"]')!.textContent).toContain("could not read");
  await act(async () => button(chats(), "Retry").click());
  await flush();
  expect(chats().dataset.phase).toBe("failed");
  expect(chats().textContent).not.toContain("alex@example.com");

  await act(async () => button(chats(), "Retry").click());
  await flush();
  expect(chats().dataset.phase).toBe("signed_out");
  await act(async () => button(chats(), "Sign in").click());
  await flush();
  expect(chats().textContent).toContain("will not open it");
  expect(chats().querySelector("a.provider-continue")).toBeNull();
  await act(async () => button(chats(), "Cancel").click());
  await flush();
  expect(chats().dataset.phase).toBe("missing");
  expect(chats().textContent).toContain("The Claude plugin on this Apollo host is too old for Claude Design");
  expect(card(el, DESIGN).querySelector('[data-phase="connected"]')).toBeNull();
  expect(core.methods().filter((m) => m.startsWith("plugin/mcp-bridge/"))).toEqual([]);
});

it("assigns model roles: unset roles say so, a model choice resets an unsupported effort, roles can be added and removed", async () => {
  type Role = NonNullable<HarnessSettings["modelRoles_v1"]>[number];
  let roles: Role[] = [
    { name: "fast_scout", description: "Searching.", model: null, thinking: "auto" },
    { name: "builder", description: "Implementing.", model: "codex/gpt-sol", thinking: "high" },
  ];
  const sent: Role[][] = [];
  const base = mockCore({
    "models/list": () => ({ models: [
      { id: "codex/gpt-sol", provider: "codex", contextWindow: null, thinkingLevels: ["low", "high"] },
      { id: "codex/gpt-mini", provider: "codex", contextWindow: null, thinkingLevels: ["low"] },
    ], default: null }),
  });
  const call = (async (method: string, params: unknown) => {
    const r = await base.call(method as never, params as never) as Record<string, unknown>;
    if (method === "settings/update") {
      const patch = (params as { patch: { modelRoles_v1?: Role[] } }).patch;
      if (patch.modelRoles_v1) { sent.push(patch.modelRoles_v1); roles = patch.modelRoles_v1; }
    }
    if (method === "settings/get" || method === "settings/update") return { ...r, settings: { ...(r.settings as object), modelRoles_v1: roles } };
    return r;
  }) as Call;
  const el = await mount(call, openStore());
  // The page shows a one-line-per-role summary; the editor opens over it.
  expect(el.querySelector('[aria-label="Model roles"]')).toBeNull();
  await act(async () => el.querySelector<HTMLButtonElement>('.setup-roles button.text-button')!.click());
  await flush();
  const group = () => el.querySelector<HTMLElement>('[aria-label="Model roles"]')!;
  expect([...group().querySelectorAll(".role-name")].map((n) => n.textContent)).toEqual(["fast_scout", "builder"]);
  expect(group().querySelector('[aria-label="fast_scout model"]')!.textContent).toContain("Not set");
  expect(group().querySelector<HTMLSelectElement>('[aria-label="fast_scout effort"]')!.disabled).toBe(true);
  expect(group().textContent).toContain("or name a model themselves");
  // builder: high is not offered by gpt-mini, so it falls back to Provider default.
  await act(async () => group().querySelector<HTMLButtonElement>('[aria-label="builder model"]')!.click());
  const more = group().querySelector<HTMLButtonElement>(".picker-more");
  if (more) await act(async () => more.click());
  await act(async () => [...group().querySelectorAll<HTMLButtonElement>('[role="option"]')].find((o) => o.title === "codex/gpt-mini")!.click());
  await flush();
  expect(sent.at(-1)!.find((r) => r.name === "builder")).toEqual({ name: "builder", description: "Implementing.", model: "codex/gpt-mini", thinking: "auto" });
  // Add a custom role; a bad name is refused before anything is sent.
  await act(async () => button(group(), "Add role").click());
  const name = group().querySelector<HTMLInputElement>('[aria-label="Role name"]')!;
  await type(name, "Bad Name");
  expect(button(group(), "Add").disabled).toBe(true);
  await type(name, "writer");
  await type(group().querySelector<HTMLInputElement>('[aria-label="Role description"]')!, "Docs");
  await act(async () => button(group(), "Add").click());
  await flush();
  expect(sent.at(-1)!.at(-1)).toEqual({ name: "writer", description: "Docs", model: null, thinking: "auto" });
  await act(async () => group().querySelector<HTMLButtonElement>('[aria-label="Remove fast_scout"]')!.click());
  await flush();
  expect(sent.at(-1)!.map((r) => r.name)).toEqual(["builder", "writer"]);
});

it("edits a role's fallbacks with the chat fallback editor, and clearing the role's model drops them", async () => {
  type Role = NonNullable<HarnessSettings["modelRoles_v1"]>[number];
  let roles: Role[] = [{ name: "builder", description: "Implementing.", model: "codex/gpt-sol", thinking: "auto" }];
  const sent: Role[][] = [];
  const models = [
    { id: "codex/gpt-sol", provider: "codex", contextWindow: null, thinkingLevels: ["low", "high"] as ("low" | "high")[] },
    { id: "codex/gpt-mini", provider: "codex", contextWindow: null, thinkingLevels: ["low"] as "low"[] },
  ];
  const base = mockCore({ "models/list": () => ({ models, default: null }) });
  const call = (async (method: string, params: unknown) => {
    const r = await base.call(method as never, params as never) as Record<string, unknown>;
    if (method === "settings/update") {
      const patch = (params as { patch: { modelRoles_v1?: Role[] } }).patch;
      if (patch.modelRoles_v1) { sent.push(patch.modelRoles_v1); roles = patch.modelRoles_v1; }
    }
    if (method === "settings/get" || method === "settings/update") return { ...r, settings: { ...(r.settings as object), modelRoles_v1: roles } };
    return r;
  }) as Call;
  const store = openStore();
  store.patch({ models, modelsLoaded: true });
  const el = await mount(call, store);
  await act(async () => el.querySelector<HTMLButtonElement>('.setup-roles button.text-button')!.click());
  await flush();
  const fallbacks = () => el.querySelector<HTMLElement>('[aria-label="builder fallbacks"]')!;
  await act(async () => button(fallbacks(), "Configure fallback models").click());
  await act(async () => button(fallbacks(), "Add fallback").click());
  const options = [...fallbacks().querySelectorAll<HTMLButtonElement>('[role="option"]')];
  expect(options.map((o) => o.querySelector("span")!.textContent)).not.toContain("GPT Sol");
  await act(async () => options[0]!.click());
  await act(async () => button(fallbacks(), "Save fallbacks").click());
  await flush();
  expect(sent.at(-1)).toEqual([{ name: "builder", description: "Implementing.", model: "codex/gpt-sol", thinking: "auto", fallbacks: [{ model: "codex/gpt-mini" }] }]);
  expect(button(fallbacks(), "Fallback models · 1")).toBeDefined();
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="builder model"]')!.click());
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>('[aria-label="Model roles"] [role="option"]')].find((o) => o.querySelector("span")!.textContent === "Not set")!.click());
  await flush();
  expect(sent.at(-1)).toEqual([{ name: "builder", description: "Implementing.", model: null, thinking: "auto" }]);
  expect(el.querySelector('[aria-label="builder fallbacks"]')).toBeNull();
});

it("shows the compaction controls with sane defaults, and saves a lower trigger and a kept tail", async () => {
  const core = mockCore();
  const el = await mount(core.call, openStore());
  await go(el, "Chat defaults");
  // Unset settings fall back to summarizing at half the window, keeping 20K tokens, idle compaction on.
  expect(el.querySelector('[aria-label="Summarize at"]')!.textContent).toContain("50%");
  expect(el.querySelector('[aria-label="Keep recent context"]')!.textContent).toContain("20K tokens");
  expect(toggle(el, "Summarize while idle").checked).toBe(true);

  const pick = async (label: string, option: string) => {
    await act(async () => el.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    const rows = [...el.querySelectorAll('[role="option"]')];
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b !== el.querySelector(".settings-nav") && (rows.includes(b) || b.textContent === option))!.click());
    await flush();
  };
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Summarize at"]')!.click());
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) => b.textContent?.startsWith("30%"))!.click());
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Keep recent context"]')!.click());
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) => b.textContent?.startsWith("40K"))!.click());
  await act(async () => toggle(el, "Summarize while idle").click());
  const patches = core.methods().filter((m) => m === "settings/update").length;
  expect(patches).toBe(3);
  expect(el.querySelector('[aria-label="Summarize at"]')!.textContent).toContain("30%");
});

it("Permissions edits the gates Apollo always asks before: add, remove and restore the defaults", async () => {
  const core = mockCore({}, { askBefore: DEFAULT_ASK_RULES.map((r) => ({ ...r })) });
  const el = await mount(core.call);
  await go(el, "Permissions");
  const group = () => el.querySelector<HTMLElement>('section[aria-label="Always ask before"]')!;
  expect(group().textContent).toContain("Make a commit");
  expect(group().textContent).toContain("git commit");
  expect(button(group(), "Restore defaults")).toBeUndefined();
  const patches = () => core.calls.filter((c) => c.method === "settings/update").map((c) => (c.params as { patch: { askBefore_v1?: AskRule[] } }).patch.askBefore_v1);

  await type(group().querySelector<HTMLInputElement>('input[aria-label="Command words"]')!, "release.sh publish");
  await type(group().querySelector<HTMLInputElement>('input[aria-label="What the card says"]')!, "Publish an Apollo release");
  await act(async () => button(group(), "Add").click());
  await flush();
  expect(patches().at(-1)).toEqual([...DEFAULT_ASK_RULES, { match: "release.sh publish", say: "Publish an Apollo release" }]);
  expect(group().textContent).toContain("Publish an Apollo release");

  await act(async () => group().querySelector<HTMLButtonElement>('button[aria-label="Remove Make a commit"]')!.click());
  await flush();
  expect(patches().at(-1)!.some((r) => r.match === "git commit")).toBe(false);

  await act(async () => button(group(), "Restore defaults").click());
  await flush();
  expect(patches().at(-1)).toEqual(DEFAULT_ASK_RULES);
  expect(button(group(), "Restore defaults")).toBeUndefined();
});

it("an older core without gates shows no Always ask before group", async () => {
  const el = await mount(mockCore().call);
  await go(el, "Permissions");
  expect(el.querySelector('section[aria-label="Always ask before"]')).toBeNull();
  expect(el.querySelector('section[aria-label="Tool approvals"]')).not.toBeNull();
});
