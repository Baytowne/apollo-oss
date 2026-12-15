// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import type { UpdateState } from "../settings";
import { Settings } from "../views/Settings";
import { releaseLabel } from "../client/updates";
import { UpdatePill } from "../views/Updates";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "apollo");
});

const base: UpdateState = { current: "20261012T105244-consumer", status: "up-to-date", available: null, progress: null, lastCheckedAt: null, error: null };

/** A desktop bridge whose update state the test drives through `emit`. */
function desktop(initial: Partial<UpdateState> = {}) {
  let listener: ((s: UpdateState) => void) | null = null;
  const updates = {
    state: vi.fn(async () => ({ ...base, ...initial })),
    check: vi.fn(async () => ({ ...base, status: "checking" as const })),
    restart: vi.fn(async () => {}),
    onChange: vi.fn((cb: (s: UpdateState) => void) => { listener = cb; return () => { listener = null; }; }),
  };
  Reflect.set(window, "apollo", { updates, getSettings: async () => ({ coreUrl: "ws://x/rpc", token: null }) });
  return { updates, emit: (s: Partial<UpdateState>) => act(() => listener?.({ ...base, ...s })) };
}

async function render(node: React.ReactNode) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await act(async () => {});
  return el;
}

const neverLoads = (() => new Promise(() => {})) as unknown as Call;
const settings = () =>
  render(
    <AppContext value={{ call: neverLoads, store: new Store(), openSettings: () => {}, newChat: () => {}, openPalette: () => {}, openThread: () => {} } as never}>
      <Settings current={{ coreUrl: "ws://x/rpc", token: null }} onSaved={() => {}} onClose={() => {}} />
    </AppContext>,
  );
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text);

it("Settings → Updates shows the version and last check, and Check for updates asks the desktop app", async () => {
  const { updates, emit } = desktop({ lastCheckedAt: Date.UTC(2026, 9, 12, 18, 0) });
  const el = await settings();
  await act(async () => button(el.querySelector(".settings-nav")!, "Updates")!.click());
  await act(async () => {});
  const panel = el.querySelector<HTMLElement>(".settings-panel")!;
  expect(panel.textContent).toContain("Running ");
  expect(panel.textContent).toContain("20261012T105244-consumer");
  expect(panel.textContent).toContain("Up to date");
  expect(panel.textContent).not.toContain("Not checked yet");
  await act(async () => button(panel, "Check for updates")!.click());
  expect(updates.check).toHaveBeenCalledTimes(1);
  emit({ status: "downloading", available: "20261012T174321-consumer", progress: 0.5 });
  expect(panel.textContent).toContain(`Downloading ${releaseLabel("20261012T174321-consumer")} (50%)`);
  expect(button(panel, "Checking…")!.disabled).toBe(true);
  emit({ status: "ready", available: "20261012T174321-consumer" });
  await act(async () => button(panel, "Restart to update")!.click());
  expect(updates.restart).toHaveBeenCalledTimes(1);
});

it("the Updates section is desktop-only", async () => {
  const el = await settings();
  expect(button(el.querySelector(".settings-nav")!, "Updates")).toBeUndefined();
});

it("the titlebar pill shows the download, then the ready update by name, and restarts into it", async () => {
  const { updates, emit } = desktop({ status: "downloading", available: "v2", progress: 0.2 });
  const el = await render(<UpdatePill />);
  expect(el.querySelector(".update-pill")!.textContent).toBe("Downloading v2 · 20%");
  expect(el.querySelector<HTMLButtonElement>(".update-pill")!.disabled).toBe(true);
  emit({ status: "error", error: "offline" });
  expect(el.querySelector(".update-pill")).toBeNull();
  emit({ status: "ready", available: "v2" });
  const pill = el.querySelector<HTMLButtonElement>(".update-pill")!;
  expect(pill.textContent).toBe("Update to v2");
  await act(async () => pill.click());
  expect(updates.restart).toHaveBeenCalledTimes(1);
});

it("no pill in a browser or in a desktop build without updates", async () => {
  let el = await render(<UpdatePill />);
  expect(el.querySelector(".update-pill")).toBeNull();
  act(() => root?.unmount());
  Reflect.set(window, "apollo", { getSettings: async () => ({ coreUrl: "ws://x/rpc", token: null }) });
  el = await render(<UpdatePill />);
  expect(el.querySelector(".update-pill")).toBeNull();
});

it("a verified channel update shows its download, then Update to <version>; clicking it installs", async () => {
  const { updates, emit } = desktop({ source: "channel", status: "idle", notice: "sign in to get updates" });
  const el = await render(<UpdatePill />);
  expect(el.querySelector(".update-pill")).toBeNull();
  emit({ source: "channel", status: "downloading", available: "1.1.0", progress: 0.4 });
  expect(el.querySelector(".update-pill")!.textContent).toBe("Downloading 1.1.0 · 40%");
  emit({ source: "channel", status: "ready", available: "1.1.0", apply: "install" });
  const pill = el.querySelector<HTMLButtonElement>(".update-pill")!;
  expect(pill.textContent).toBe("Update to 1.1.0");
  expect(pill.title).toBe("Quit Apollo, install 1.1.0 and reopen it");
  await act(async () => pill.click());
  expect(updates.restart).toHaveBeenCalledTimes(1);
  expect(updates.restart).toHaveBeenCalledWith();
});

it("Settings → Updates on the release channel signs in with Bay ID, then offers Update once ready", async () => {
  const { updates, emit } = desktop({ source: "channel", current: "1.0.0", status: "idle", notice: "sign in to get updates" });
  const signedIn = { signedIn: true as const, pending: false, subject: "u1", name: "Alex", roles: [], permissions: [], expiresAt: 1 };
  const signIn = vi.fn(async () => signedIn);
  Object.assign(window.apollo!, { authStatus: vi.fn(async () => ({ signedIn: false, pending: false })), signIn, signOut: vi.fn() });
  const el = await settings();
  await act(async () => button(el.querySelector(".settings-nav")!, "Updates")!.click());
  await act(async () => {});
  const panel = el.querySelector<HTMLElement>(".settings-panel")!;
  expect(panel.textContent).toContain("Sign in to get updates");
  expect(panel.textContent).toContain("Nothing installs until you click Update");
  await act(async () => button(panel, "Sign in with Bay ID")!.click());
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(panel.textContent).toContain("Signed in as Alex");
  expect(button(panel, "Sign out")).toBeDefined();
  emit({ source: "channel", current: "1.0.0", status: "ready", available: "1.1.0", apply: "install" });
  expect(panel.textContent).toContain("1.1.0 is ready; click Update to install it and reopen Apollo");
  await act(async () => button(panel, "Update")!.click());
  expect(updates.restart).toHaveBeenCalledTimes(1);
});
