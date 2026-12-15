// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@apollo/protocol";
import { App } from "../App";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { loadSettings, type AuthStatus, type CoreSettings } from "../settings";
import { Settings } from "../views/Settings";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
/** Node's own global localStorage can shadow jsdom's and lack methods; give each test a clean in-memory one. */
class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(k: string) {
    return this.items.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.items.set(k, String(v));
  }
  removeItem(k: string) {
    this.items.delete(k);
  }
  key(i: number) {
    return [...this.items.keys()][i] ?? null;
  }
}

let root: Root | null = null;
beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "apollo");
  vi.unstubAllGlobals();
});

const ID_TOKEN = "eyJ.sign-in-token.sig";
const MANUAL_TOKEN = "manual-dev-token";
const CORE = "ws://127.0.0.1:7345/rpc";
const REMOTE_CORE = "wss://apollo.example.com/rpc";
const SIGNED_IN: AuthStatus = { signedIn: true, pending: false, subject: "owner-1", name: "Alex", roles: ["owner"], permissions: [], expiresAt: Date.now() + 3_600_000 };
const flush = () => act(async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  await promise;
});

async function mount(current: CoreSettings) {
  const saved: CoreSettings[] = [];
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  // The Account section needs no RPC; settings/get just never answers.
  const call = (() => Promise.withResolvers<never>().promise) as Call;
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><Settings current={current} initialSection="account" onSaved={(s) => saved.push(s)} onClose={() => {}} /></AppContext>));
  await flush();
  return { el, saved };
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text);
const click = async (b: HTMLButtonElement | undefined) => { await act(async () => b!.click()); await flush(); };

/** `provider`: what the desktop main process says the core offers; "none" omits the lookup (an older desktop shell). */
function desktop(status: AuthStatus, settings: CoreSettings, provider: { name: string } | null | "none" = { name: "Example ID" }) {
  const signIn = Promise.withResolvers<AuthStatus>();
  const bridge = {
    getSettings: vi.fn(async () => settings),
    setSettings: vi.fn(async (patch: Partial<CoreSettings>) => ({ ...settings, ...patch })),
    onDeepLink: () => () => {},
    onOpenSettings: () => () => {},
    notify: async () => {},
    signIn: vi.fn(() => signIn.promise),
    signOut: vi.fn(async (): Promise<AuthStatus> => ({ signedIn: false, pending: false })),
    authStatus: vi.fn(async () => status),
    ...(provider !== "none" && { authProvider: vi.fn(async () => provider) }),
  };
  Reflect.set(window, "apollo", bridge);
  return { bridge, signIn };
}

function remoteWeb(routes: Record<string, () => Response>) {
  const assign = vi.fn();
  vi.stubGlobal("location", { protocol: "https:", hostname: "apollo.example.com", host: "apollo.example.com:8443", assign });
  // The core runs the browser sign-in unless a test says otherwise.
  const all: Record<string, () => Response> = { "/auth/provider": json({ name: "Example ID", issuer: "https://id.example.com/oidc", scope: "openid", clients: { web: "apollo-web" }, web: true }), ...routes };
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => all[path]?.() ?? new Response("not found", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  return { assign, fetch };
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const coreSockets: CoreSocket[] = [];
const expiredTokens = new Set<unknown>();
/** A core for the whole App: answers its reads, and refuses every call on a socket whose `hello` token has expired. */
class CoreSocket {
  readyState = 0;
  token: unknown;
  after: unknown;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    coreSockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(raw: string) {
    const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
    this.sent.push(method);
    if (method === "hello") this.token = params.token;
    if (method === "subscribe") this.after = params.after;
    const result =
      method === "hello" ? { serverVersion: "test", protocolVersion: PROTOCOL_VERSION, plugins: [], seq: 0 }
      : method === "thread/list" ? { threads: [] }
      : method === "models/list" ? { models: [], default: null }
      : method === "connections/list" ? { connections: [] }
      : { seq: 0 };
    const reply = method !== "hello" && expiredTokens.has(this.token)
      ? { error: { code: -32000, message: "call hello with a valid token first", data: { code: "unauthorized" } } }
      : { result };
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...reply }) }));
  }
  close() {
    this.readyState = 3;
  }
  push(env: unknown) {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "event", params: env }) });
  }
}

it("standalone desktop asks its main process for a sign-in, which answers null for an owner build on a local core", async () => {
  const { bridge } = desktop({ signedIn: false, pending: false }, { coreUrl: CORE, token: MANUAL_TOKEN }, null);
  const { el } = await mount({ coreUrl: CORE, token: MANUAL_TOKEN });
  await flush();
  // A public build answers {name: "Bay ID"} here and the sign-in screen appears; an owner build answers null.
  expect(bridge.authProvider).toHaveBeenCalled();
  expect(el.textContent).not.toContain("Sign in with");
});

it("standalone desktop whose bridge offers a sign-in waits for it, even on its own local core", async () => {
  // A public build offers Bay ID although its local core needs no account: being signed in is what proves access.
  const { bridge } = desktop({ signedIn: false, pending: false }, { coreUrl: CORE, token: MANUAL_TOKEN });
  const { el } = await mount({ coreUrl: CORE, token: MANUAL_TOKEN });
  await flush();
  // It asks the main process, and the session it reads decides the gate (the sign-in screen itself is covered in
  // ui-shell.test.tsx and verified in the packaged build).
  await vi.waitFor(async () => { await flush(); expect(bridge.authStatus).toHaveBeenCalled(); }, { timeout: 3000 });
  expect(el.textContent).toContain("Sign in with Example ID");
});

it("desktop: signs in through the bridge, disables while pending, reconnects with the new auth, never renders the token", async () => {
  const { bridge, signIn } = desktop({ signedIn: false, pending: false }, { coreUrl: REMOTE_CORE, token: ID_TOKEN });
  const { el, saved } = await mount({ coreUrl: REMOTE_CORE, token: MANUAL_TOKEN });
  expect(el.textContent).toContain("Not signed in");
  expect(el.querySelector('input[aria-label="Token"]')).not.toBeNull();

  await click(button(el, "Sign in with Example ID"));
  expect(bridge.signIn).toHaveBeenCalledOnce();
  expect(button(el, "Waiting for Example ID…")!.disabled).toBe(true);
  expect(saved).toEqual([]);

  await act(async () => signIn.resolve(SIGNED_IN));
  await flush();
  expect(saved).toEqual([{ coreUrl: REMOTE_CORE, token: ID_TOKEN }]);
  expect(el.innerHTML).not.toContain(ID_TOKEN);
  expect(el.textContent).not.toContain(MANUAL_TOKEN);
});

it("desktop: shows the signed-in owner without the token field, signs out, and saves without echoing the ID token", async () => {
  const { bridge } = desktop(SIGNED_IN, { coreUrl: REMOTE_CORE, token: null });
  const { el, saved } = await mount({ coreUrl: REMOTE_CORE, token: ID_TOKEN });
  expect(el.textContent).toContain("Signed in as Alex");
  expect(el.querySelector('input[aria-label="Token"]')).toBeNull();
  expect(el.innerHTML).not.toContain(ID_TOKEN);

  await click(button(el, "Save & reconnect"));
  expect(bridge.setSettings).toHaveBeenLastCalledWith({ coreUrl: REMOTE_CORE });

  await click(button(el, "Sign out"));
  expect(bridge.signOut).toHaveBeenCalledOnce();
  expect(saved.at(-1)).toEqual({ coreUrl: REMOTE_CORE, token: null });
  expect(el.innerHTML).not.toContain(ID_TOKEN);
});

it("desktop: a failed sign-in shows the error, re-enables the button and keeps the connection", async () => {
  const { signIn } = desktop({ signedIn: false, pending: false }, { coreUrl: REMOTE_CORE, token: null });
  const { el, saved } = await mount({ coreUrl: REMOTE_CORE, token: null });
  await click(button(el, "Sign in with Example ID"));
  await act(async () => signIn.reject(new Error("sign-in failed (access_denied)")));
  await flush();
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("access_denied");
  expect(button(el, "Sign in with Example ID")!.disabled).toBe(false);
  expect(el.textContent).not.toContain("Signed in as");
  expect(saved).toEqual([]);
});

it("web: defaults to the core origin, navigates to /auth/start, shows the cookie session owner and logs out same-origin", async () => {
  const { assign } = remoteWeb({ "/auth/status": json({ authenticated: false }) });
  const current = await loadSettings();
  expect(current).toEqual({ coreUrl: "wss://apollo.example.com:8443/rpc", token: null });

  let { el } = await mount(current);
  expect(el.textContent).toContain("Not signed in");
  await click(button(el, "Sign in with Example ID"));
  expect(assign).toHaveBeenCalledWith("/auth/start");
  expect(button(el, "Waiting for Example ID…")!.disabled).toBe(true);
  act(() => root!.unmount());

  const owner = { subject: "owner-1", username: "alex", name: "Alex", email: null, permissions: [], expiresAt: Date.now() + 3_600_000 };
  const { fetch } = remoteWeb({ "/auth/status": json({ authenticated: true, owner }), "/auth/logout": json({ ok: true, revoked: true }) });
  const mounted = await mount(current);
  el = mounted.el;
  expect(el.textContent).toContain("Signed in as Alex");
  await click(button(el, "Sign out"));
  const logout = fetch.mock.calls.find(([path]) => path === "/auth/logout")!;
  expect(logout[1]).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(mounted.saved).toEqual([{ coreUrl: "wss://apollo.example.com:8443/rpc", token: null }]);
  expect(localStorage.length).toBe(0);
});

it("hosted web ignores stale manual credentials and offers only the core's sign-in", async () => {
  remoteWeb({ "/auth/status": json({ authenticated: false }) });
  localStorage.setItem("apollo.coreUrl", "ws://127.0.0.1:7345/rpc");
  localStorage.setItem("apollo.token", MANUAL_TOKEN);
  const current = await loadSettings();
  expect(current).toEqual({ coreUrl: "wss://apollo.example.com:8443/rpc", token: null });
  const { el } = await mount(current);
  expect(button(el, "Sign in with Example ID")).toBeDefined();
  expect(el.querySelector('[aria-label="Core URL"], [aria-label="Token"]')).toBeNull();
  expect(button(el, "Save & reconnect")).toBeUndefined();
});

it("web: an unavailable or malformed /auth/status never shows a signed-in owner", async () => {
  remoteWeb({ "/auth/status": json({ error: "issuer unavailable" }, 503) });
  let { el } = await mount({ coreUrl: "wss://apollo.example.com:8443/rpc", token: null });
  expect(el.textContent).toContain("Not signed in");
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("503");
  expect(button(el, "Sign out")).toBeUndefined();
  act(() => root!.unmount());

  remoteWeb({ "/auth/status": json({ authenticated: true, owner: { name: "Alex" } }) });
  ({ el } = await mount({ coreUrl: "wss://apollo.example.com:8443/rpc", token: null }));
  expect(el.textContent).toContain("Not signed in");
  expect(el.textContent).not.toContain("Signed in as");
});

it("loopback web keeps the manual core URL and token without a sign-in", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await loadSettings()).toEqual({ coreUrl: CORE, token: null });
  const { el } = await mount({ coreUrl: CORE, token: MANUAL_TOKEN });
  expect(el.textContent).not.toContain("Sign in");
  expect(el.querySelector('input[aria-label="Token"]')).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("desktop: an expired session re-authenticates with the bridge's refreshed token and keeps its place", async () => {
  coreSockets.length = 0;
  expiredTokens.clear();
  vi.stubGlobal("WebSocket", CoreSocket);
  const { bridge } = desktop(SIGNED_IN, { coreUrl: CORE, token: "id-1" });
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<App />));
  await flush();
  await flush();
  expect(coreSockets[0]?.sent).toContain("connections/list");

  // The ID token behind the open socket expires; the bridge already holds a refreshed one.
  expiredTokens.add("id-1");
  bridge.getSettings.mockResolvedValue({ coreUrl: CORE, token: "id-2" });
  // A connections change makes App read them again, which the core refuses.
  await act(async () => coreSockets[0]!.push({ seq: 1, threadId: null, at: "2026-01-01T00:00:00.000Z", event: { type: "connections/changed" } }));
  await flush();
  await flush();

  expect(coreSockets.map((s) => s.token)).toEqual(["id-1", "id-2"]);
  // Same client and store: the cursor survives, and the refused read goes out again before anything else.
  expect(coreSockets[1]!.after).toBe(1);
  expect(coreSockets[1]!.sent.filter((m) => m !== "dictation/status").slice(0, 3)).toEqual(["hello", "subscribe", "connections/list"]);
});

it("a core that offers no sign-in shows no sign-in button: desktop gets the token field, hosted web a plain note", async () => {
  const { bridge } = desktop({ signedIn: false, pending: false }, { coreUrl: REMOTE_CORE, token: MANUAL_TOKEN }, null);
  let { el } = await mount({ coreUrl: REMOTE_CORE, token: MANUAL_TOKEN });
  expect(bridge.authProvider).toHaveBeenCalled();
  expect(bridge.authStatus).not.toHaveBeenCalled();
  expect([...el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Sign in"))).toBe(false);
  expect(el.querySelector('input[aria-label="Token"]')).not.toBeNull();
  act(() => root!.unmount());
  Reflect.deleteProperty(window, "apollo");

  const { fetch } = remoteWeb({ "/auth/provider": json({ error: "no sign-in" }, 404) });
  ({ el } = await mount({ coreUrl: "wss://apollo.example.com:8443/rpc", token: null }));
  expect([...el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Sign in"))).toBe(false);
  expect(el.textContent).toContain("no browser sign-in");
  expect(fetch.mock.calls.some(([path]) => path === "/auth/status")).toBe(false);
});

it("an older desktop shell without the provider lookup still offers an unnamed sign-in for a remote core", async () => {
  desktop({ signedIn: false, pending: false }, { coreUrl: REMOTE_CORE, token: null }, "none");
  const { el } = await mount({ coreUrl: REMOTE_CORE, token: null });
  expect(button(el, "Sign in")).toBeDefined();
});
