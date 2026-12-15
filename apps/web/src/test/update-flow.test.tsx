// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../client/store";
import { UPDATED_MS, UpdateFlow, releaseLabel, type CoreUpdateStatus } from "../client/updates";
import type { UpdateState } from "../settings";
import { AppContext } from "../context";
import { BLANK } from "../views/NewChat";
import { UpdateFlowContext, UpdatePill, UpdatesSection } from "../views/Updates";
import { RELOAD_KEY, clearReloadState, drafts, hasUnsentText, persistForReload, resetRestoreForTest, restoreAfterReload, takeRestoredNewChat } from "../views/drafts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
let flow: UpdateFlow | null = null;
beforeEach(() => {
  resetRestoreForTest();
  drafts.clear();
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  flow?.dispose();
  flow = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "apollo");
});

const core = (p: Partial<CoreUpdateStatus> = {}): CoreUpdateStatus => ({ current: "20261016T090000-core", staged: null, applying: false, blockedBy: [], error: null, ...p });
const app = (p: Partial<UpdateState> = {}): UpdateState => ({ current: "20261016T090000-core", status: "up-to-date", available: null, progress: null, lastCheckedAt: null, error: null, apply: null, ...p });

/** A desktop bridge: `check` returns `onCheck`'s state after emitting it, as the main process does. */
function bridge(initial: UpdateState = app()) {
  const listeners = new Set<(s: UpdateState) => void>();
  const send = (s: UpdateState) => { for (const l of listeners) l(s); };
  const emit = (s: UpdateState) => act(() => send(s));
  const ctl = { onCheck: initial as UpdateState };
  const updates = {
    state: vi.fn(async () => initial),
    check: vi.fn(async () => { send(ctl.onCheck); return ctl.onCheck; }),
    restart: vi.fn(async (_opts?: { reloadOnly?: boolean }) => ({ applied: "reload" as const })),
    onChange: vi.fn((cb: (s: UpdateState) => void) => { listeners.add(cb); return () => void listeners.delete(cb); }),
  };
  Reflect.set(window, "apollo", { updates, getSettings: async () => ({ coreUrl: "ws://x/rpc", token: null }) });
  return { updates, emit, ctl };
}

/** A core whose update/status answers `status`; update/apply is recorded and (like the real one) cut off by the restart. */
function coreRpc(status: () => unknown) {
  const calls: string[] = [];
  const call = vi.fn(async (method: string) => {
    calls.push(method);
    if (method === "update/status") return status();
    if (method === "update/apply") throw new Error("disconnected");
    throw new Error(`unexpected ${method}`);
  });
  return { call, calls };
}

function makeFlow(o: { call: (m: string, p: unknown) => Promise<unknown>; store?: Store; withBridge?: boolean }) {
  const store = o.store ?? new Store();
  const reloadPage = vi.fn();
  const persist = vi.fn(() => persistForReload(store));
  flow = new UpdateFlow({ call: o.call, bridge: o.withBridge === false ? undefined : window.apollo?.updates, hasUnsentText: () => hasUnsentText(store), persist, reloadPage });
  return { flow, store, reloadPage, persist };
}

async function render(f: UpdateFlow, node: React.ReactNode = <UpdatePill />) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<UpdateFlowContext value={f}>{node}</UpdateFlowContext>));
  await act(async () => {});
  return el;
}
const pill = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".update-pill");
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const R2 = releaseLabel("20261016T120000-core");

it("the pill names the staged core release, says what happens, and shows Installing … while the core applies", async () => {
  bridge();
  let status = core();
  const { call } = coreRpc(() => status);
  const { flow } = makeFlow({ call });
  const el = await render(flow);
  await act(() => flow.refresh());
  expect(pill(el)).toBeNull();
  status = core({ staged: "20261016T120000-core", blockedBy: ['"Harness Edits" is working'] });
  await act(() => flow.refresh());
  expect(R2).toMatch(/ build$/);
  expect(pill(el)!.textContent).toBe(`Update to ${R2}`);
  expect(pill(el)!.title).toMatch(/Restart Apollo into .+ build \(20261016T120000-core\).*matching update.*waiting on: "Harness Edits" is working/);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("");
  act(() => flow.onCoreStatus(core({ staged: "20261016T120000-core", applying: true })));
  const p = pill(el)!;
  expect(p.textContent).toBe(`Installing ${R2}…`);
  expect(p.disabled).toBe(true);
  expect(p.getAttribute("aria-busy")).toBe("true");
  expect(p.classList.contains("installing")).toBe(true);
  expect(p.querySelector(".update-pill-spin")).not.toBeNull();
  const live = el.querySelector('[role="status"]')!;
  expect(live.getAttribute("aria-live")).toBe("polite");
  expect(live.textContent).toBe(`Installing ${R2}…`);
});

it("click: the core restarts, the reconnect checks the app at once, and a reload update applies with no prompt", async () => {
  const { updates, ctl } = bridge();
  let status = core({ staged: "20261016T120000-core" });
  const { call, calls } = coreRpc(() => status);
  const { flow } = makeFlow({ call });
  flow.onHello({ serverVersion: "0.1.0" });
  const el = await render(flow);
  await act(() => flow.refresh());
  await act(async () => pill(el)!.click());
  expect(calls).toContain("update/apply");
  expect(pill(el)!.textContent).toBe(`Installing ${R2}…`);
  expect(updates.check).not.toHaveBeenCalled();
  // The core comes back on the staged release; the client reconnects by itself.
  status = core({ current: "20261016T120000-core" });
  ctl.onCheck = app({ status: "ready", available: "20261016T120000-core", apply: "reload" });
  flow.onHello({ serverVersion: "0.1.0" });
  await act(() => flow.refresh());
  await settle();
  expect(updates.check).toHaveBeenCalledTimes(1);
  expect(updates.restart).toHaveBeenCalledTimes(1);
  expect(updates.restart.mock.calls[0]![0]).toBeUndefined();
});

it("click: a relaunch update relaunches after the core restarts; with no app update the flow just ends", async () => {
  const { updates, ctl } = bridge();
  let status = core({ staged: "r2" });
  const { call } = coreRpc(() => status);
  const { flow } = makeFlow({ call });
  const el = await render(flow);
  await act(() => flow.refresh());
  await act(async () => pill(el)!.click());
  status = core({ current: "r2" });
  ctl.onCheck = app({ status: "ready", available: "r2", apply: "relaunch" });
  await act(() => flow.refresh());
  await settle();
  expect(updates.restart).toHaveBeenCalledTimes(1);
  expect(updates.restart.mock.calls[0]![0]).toBeUndefined(); // may relaunch: the click consented

  // Next release: the core changed but the app has nothing new.
  updates.restart.mockClear();
  status = core({ current: "r2", staged: "r3" });
  await act(() => flow.refresh());
  await act(async () => pill(el)!.click());
  status = core({ current: "r3" });
  ctl.onCheck = app({ status: "up-to-date" });
  await act(() => flow.refresh());
  await settle();
  expect(updates.restart).not.toHaveBeenCalled();
  expect(pill(el)!.textContent).toBe("Updated to r3");
});

it("a refused update/apply turns the pill into Update failed · Retry, and a click retries", async () => {
  bridge();
  const call = vi.fn(async (m: string) => {
    if (m === "update/status") return core({ staged: "r2" });
    throw new Error("owner only");
  });
  const { flow } = makeFlow({ call });
  const el = await render(flow);
  await act(() => flow.refresh());
  await act(async () => pill(el)!.click());
  expect(pill(el)!.textContent).toBe("Update failed · Retry");
  expect(pill(el)!.classList.contains("failed")).toBe(true);
  expect(pill(el)!.title).toBe("owner only");
  expect(pill(el)!.disabled).toBe(false);
  await act(async () => pill(el)!.click());
  expect(call.mock.calls.filter(([m]) => m === "update/apply")).toHaveLength(2);
});

it("a desktop-only ready update: the pill names reload or relaunch and clicking applies it", async () => {
  const { updates, emit } = bridge();
  const { flow } = makeFlow({ call: coreRpc(() => core()).call });
  const el = await render(flow);
  emit(app({ status: "ready", available: "v2", apply: "reload" }));
  expect(pill(el)!.title).toMatch(/Load v2 into this window.*keeps running/);
  emit(app({ status: "ready", available: "v2", apply: "relaunch" }));
  expect(pill(el)!.title).toBe("Restart the app into v2");
  await act(async () => pill(el)!.click());
  expect(updates.restart).toHaveBeenCalledTimes(1);
});

it("after an automatic core update, a reload update applies by itself only while no composer has unsent text", async () => {
  const { updates, ctl } = bridge();
  let status = core();
  const { flow, persist } = makeFlow({ call: coreRpc(() => status).call });
  const el = await render(flow);
  await act(() => flow.refresh());

  // Unsent text: the pill waits.
  drafts.set("t1", "half a thought");
  status = core({ current: "r2" });
  ctl.onCheck = app({ status: "ready", available: "r2", apply: "reload" });
  await act(() => flow.refresh());
  await settle();
  expect(updates.check).toHaveBeenCalledTimes(1);
  expect(updates.restart).not.toHaveBeenCalled();
  expect(pill(el)!.textContent).toBe("Update to r2");

  // Nothing unsent: the next automatic update reloads in place, reload-only, drafts saved first.
  drafts.clear();
  status = core({ current: "r3" });
  ctl.onCheck = app({ status: "ready", available: "r3", apply: "reload" });
  await act(() => flow.refresh());
  await settle();
  expect(persist).toHaveBeenCalled();
  expect(updates.restart).toHaveBeenCalledWith({ reloadOnly: true });

  // Never an automatic relaunch.
  updates.restart.mockClear();
  status = core({ current: "r4" });
  ctl.onCheck = app({ status: "ready", available: "r4", apply: "relaunch" });
  await act(() => flow.refresh());
  await settle();
  expect(updates.restart).not.toHaveBeenCalled();
  expect(pill(el)!.title).toBe("Restart the app into r4");
});

it("a changed serverVersion on reconnect or an update/changed event triggers the app's check now", async () => {
  const { updates } = bridge();
  const { flow } = makeFlow({ call: coreRpc(() => core()).call });
  flow.onHello({ serverVersion: "0.1.0" });
  flow.onHello({ serverVersion: "0.1.0" });
  expect(updates.check).not.toHaveBeenCalled();
  flow.onHello({ serverVersion: "0.2.0" });
  expect(updates.check).toHaveBeenCalledTimes(1);
  flow.onCoreStatus(core({ current: "a" }));
  flow.onCoreStatus(core({ current: "a", staged: "b" }));
  expect(updates.check).toHaveBeenCalledTimes(1);
  flow.onCoreStatus(core({ current: "b" }));
  expect(updates.check).toHaveBeenCalledTimes(2);
  await settle();
});

it("plain browser: the pill is the core's part, and a core update reloads the page with drafts kept", async () => {
  let status = core({ staged: "r2" });
  const store = new Store();
  const { flow, reloadPage } = makeFlow({ call: coreRpc(() => status).call, store, withBridge: false });
  const el = await render(flow);
  await act(() => flow.refresh());
  expect(pill(el)!.title).toMatch(/this page then reloads with your drafts kept/);
  drafts.set("t1", "keep me");
  await act(async () => pill(el)!.click());
  status = core({ current: "r2" });
  await act(() => flow.refresh());
  expect(reloadPage).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem(RELOAD_KEY)!).drafts).toEqual([["t1", "keep me"]]);
});

it("plain browser: an automatic core update reloads only with nothing unsent; otherwise the pill offers it", async () => {
  let status = core();
  const { flow, reloadPage } = makeFlow({ call: coreRpc(() => status).call, withBridge: false });
  const el = await render(flow);
  await act(() => flow.refresh());
  drafts.set("t1", "typing");
  status = core({ current: "r2" });
  await act(() => flow.refresh());
  expect(reloadPage).not.toHaveBeenCalled();
  expect(pill(el)!.title).toMatch(/Reload this page for Apollo r2/);
  await act(async () => pill(el)!.click());
  expect(reloadPage).toHaveBeenCalledTimes(1);
});

it("Settings → Updates shows the core and app versions and what is pending", async () => {
  const { emit } = bridge(app({ current: "20261016T090000-app" }));
  const { flow } = makeFlow({ call: coreRpc(() => core({ staged: "20261016T120000-core", blockedBy: ['"A" is working', "a phone call"] })).call });
  const el = await render(flow, <UpdatesSection />);
  await act(() => flow.refresh());
  expect(el.textContent).toContain(`Core versionRunning ${releaseLabel("20261016T090000-core")} · 20261016T090000-core`);
  expect(el.textContent).toContain(`${R2} (20261016T120000-core) is staged; it installs by itself once nothing blocks it (waiting on: "A" is working; a phone call)`);
  expect(el.textContent).toContain(`App versionRunning ${releaseLabel("20261016T090000-app")} · 20261016T090000-app`);
  emit(app({ current: "20261016T090000-app", status: "ready", available: "v9", apply: "reload" }));
  expect(el.textContent).toContain("v9 is ready; loads into this window without restarting the app");
});

it("drafts, the new chat and the open tabs survive an in-place reload, once", () => {
  const store = new Store();
  store.patch({ newChat: { ...BLANK, text: "new idea", model: "m1", attachments: [{ key: 3, name: "a.png", size: 9, id: "att1", preview: "blob:x" }, { key: 4, name: "b.png", size: 9, id: null }] } });
  drafts.set("t1", "draft one");
  drafts.set("t2", "");
  localStorage.setItem("apollo.tabs", JSON.stringify(["t1", "t3"]));
  localStorage.setItem("apollo.activeTab", JSON.stringify("t3"));
  expect(hasUnsentText(store)).toBe(true);
  persistForReload(store);

  // The new page: fresh module state, the same session.
  drafts.clear();
  localStorage.clear();
  expect(restoreAfterReload()).toBe(true);
  expect([...drafts]).toEqual([["t1", "draft one"]]);
  expect(JSON.parse(localStorage.getItem("apollo.tabs")!)).toEqual(["t1", "t3"]);
  expect(JSON.parse(localStorage.getItem("apollo.activeTab")!)).toBe("t3");
  const nc = takeRestoredNewChat()!;
  expect(nc.text).toBe("new idea");
  expect(nc.model).toBe("m1");
  expect(nc.attachments).toEqual([{ key: -1, name: "a.png", size: 9, id: "att1" }]);
  expect(nc.busy).toBeUndefined();
  expect(takeRestoredNewChat()).toBeNull();
  // A later plain reload does not bring them back.
  drafts.clear();
  resetRestoreForTest();
  expect(restoreAfterReload()).toBe(false);
  expect(drafts.size).toBe(0);
});

it("in the desktop app the snapshot outlives a swap that times out: the previous page restores it too, once each", () => {
  const store = new Store();
  drafts.set("t1", "draft one");
  persistForReload(store);

  // The new bundle's page restores while its swap is still on trial: the snapshot stays.
  drafts.clear();
  expect(restoreAfterReload(true)).toBe(true);
  expect([...drafts]).toEqual([["t1", "draft one"]]);
  expect(sessionStorage.getItem(RELOAD_KEY)).not.toBeNull();
  // Run again in the same page, nothing doubles.
  expect(restoreAfterReload(true)).toBe(false);
  expect([...drafts]).toEqual([["t1", "draft one"]]);

  // The trial timed out and the previous web app loaded back: a fresh page finds the drafts again.
  resetRestoreForTest();
  drafts.clear();
  expect(restoreAfterReload(true)).toBe(true);
  expect([...drafts]).toEqual([["t1", "draft one"]]);

  // The main process clears it once that page is showing; a later plain reload brings nothing back.
  clearReloadState();
  resetRestoreForTest();
  drafts.clear();
  expect(restoreAfterReload(true)).toBe(false);
  expect(drafts.size).toBe(0);
});

it("a desktop restart that is refused while this page stays forgets the saved snapshot", async () => {
  const { updates, emit } = bridge();
  updates.restart.mockRejectedValueOnce(new Error("could not swap"));
  const store = new Store();
  drafts.set("t1", "keep typing");
  const persist = vi.fn(() => persistForReload(store));
  flow = new UpdateFlow({ call: coreRpc(() => core()).call, bridge: window.apollo?.updates, hasUnsentText: () => false, persist, forget: clearReloadState, reloadPage: vi.fn() });
  const el = await render(flow);
  emit(app({ status: "ready", available: "v2", apply: "reload" }));
  await act(async () => pill(el)!.click());
  await settle();
  expect(pill(el)!.title).toContain("could not swap");
  expect(updates.restart).toHaveBeenCalled();
  expect(persist).toHaveBeenCalled();
  expect(sessionStorage.getItem(RELOAD_KEY)).toBeNull();
  expect(drafts.get("t1")).toBe("keep typing");
});

it("nothing unsent: empty or whitespace drafts and a blank new chat", () => {
  const store = new Store();
  expect(hasUnsentText(store)).toBe(false);
  drafts.set("t1", "   ");
  store.patch({ newChat: { ...BLANK } });
  expect(hasUnsentText(store)).toBe(false);
  store.patch({ newChat: { ...BLANK, attachments: [{ key: 1, name: "a", size: 1, id: "x" }] } });
  expect(hasUnsentText(store)).toBe(true);
});

it("releaseLabel: a core release id reads as its local build time; semver and anything unparsable pass through", () => {
  const us = { locale: "en-US", timeZone: "America/Chicago" };
  expect(releaseLabel("20261118T012907-consumer", us)).toBe("Nov 17, 7:29 PM build");
  expect(releaseLabel("20261118T012907", { locale: "en-US", timeZone: "UTC" })).toBe("Nov 18, 1:29 AM build");
  expect(releaseLabel("1.0.2", us)).toBe("1.0.2");
  expect(releaseLabel("v2.3.4-beta.1", us)).toBe("v2.3.4-beta.1");
  expect(releaseLabel("development", us)).toBe("development");
  expect(releaseLabel("20261340T250000-x", us)).toBe("20261340T250000-x");
  expect(releaseLabel("r2", us)).toBe("r2");
  // The browser's own locale and zone by default.
  expect(releaseLabel("20261118T012907-consumer")).toMatch(/ build$/);
});

it("the app's download shows as a busy pill with its version and progress, then Update to <version>", async () => {
  const { emit } = bridge();
  const { flow } = makeFlow({ call: coreRpc(() => core()).call });
  const el = await render(flow);
  emit(app({ status: "downloading", available: "1.0.2", progress: 0.4 }));
  expect(pill(el)!.textContent).toBe("Downloading 1.0.2 · 40%");
  expect(pill(el)!.disabled).toBe(true);
  expect(pill(el)!.getAttribute("aria-busy")).toBe("true");
  emit(app({ status: "downloading", available: "1.0.2", progress: null }));
  expect(pill(el)!.textContent).toBe("Downloading 1.0.2");
  emit(app({ status: "ready", available: "1.0.2", apply: "install" }));
  expect(pill(el)!.textContent).toBe("Update to 1.0.2");
  expect(pill(el)!.disabled).toBe(false);
});

it("after the core moves to another release the pill says Updated to <release> for 8 s, then goes", async () => {
  vi.useFakeTimers();
  try {
    bridge();
    let status = core({ current: "20261016T090000-core" });
    const { flow } = makeFlow({ call: coreRpc(() => status).call });
    const el = await render(flow);
    await act(() => flow.refresh());
    expect(pill(el)).toBeNull();
    status = core({ current: "20261016T120000-core" });
    await act(() => flow.refresh());
    expect(pill(el)!.textContent).toBe(`Updated to ${R2}`);
    expect(pill(el)!.disabled).toBe(true);
    expect(el.querySelector('[role="status"]')!.textContent).toBe(`Updated to ${R2}`);
    act(() => vi.advanceTimersByTime(UPDATED_MS - 1));
    expect(pill(el)).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(pill(el)).toBeNull();
    expect(flow.get().justUpdated).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("the success pill outlives this page's own update reload, once", async () => {
  vi.useFakeTimers();
  try {
    let status = core({ current: "r1" });
    const first = makeFlow({ call: coreRpc(() => status).call, withBridge: false });
    await first.flow.refresh();
    status = core({ current: "r2" });
    await first.flow.refresh();
    expect(first.reloadPage).toHaveBeenCalledTimes(1);
    first.flow.dispose();
    // The reloaded page: a fresh flow says what it is now running, for the same 8 s.
    const second = new UpdateFlow({ call: coreRpc(() => status).call, hasUnsentText: () => false, persist: vi.fn(), reloadPage: vi.fn() });
    flow = second;
    expect(second.get().justUpdated).toBe("r2");
    vi.advanceTimersByTime(UPDATED_MS);
    expect(second.get().justUpdated).toBeNull();
    const third = new UpdateFlow({ call: coreRpc(() => status).call, hasUnsentText: () => false, persist: vi.fn(), reloadPage: vi.fn() });
    expect(third.get().justUpdated).toBeNull();
    third.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("a core update that failed and rolled back is loud: Update failed · Retry reinstalls it", async () => {
  bridge();
  const failure = "Installing r2 stopped before restarting (exit 1). See deploy.log";
  const { call } = coreRpc(() => core({ staged: "r2", error: failure, blockedBy: ["installing r2 failed earlier; use Restart to try again"] }));
  const { flow } = makeFlow({ call });
  const el = await render(flow);
  await act(() => flow.refresh());
  expect(pill(el)!.textContent).toBe("Update failed · Retry");
  expect(pill(el)!.title).toBe(failure);
  await act(async () => pill(el)!.click());
  expect(call.mock.calls.some(([m]) => m === "update/apply")).toBe(true);
});

it("a core failure with nothing staged opens Settings → Updates; a desktop app with updates off shows no failure", async () => {
  const { emit } = bridge();
  const { flow } = makeFlow({ call: coreRpc(() => core({ error: "Could not start installing r2: disk full" })).call });
  const openSettings = vi.fn();
  const el = await render(flow, <AppContext value={{ openSettings } as never}><UpdatePill /></AppContext>);
  await act(() => flow.refresh());
  expect(pill(el)!.textContent).toBe("Update failed · Retry");
  expect(pill(el)!.title).toBe("Could not start installing r2: disk full");
  await act(async () => pill(el)!.click());
  expect(openSettings).toHaveBeenCalledWith("updates");

  // The app's own updates are off and the core has no error: nothing to show.
  act(() => flow.onCoreStatus(core()));
  emit(app({ status: "disabled", error: "updates are off" }));
  expect(pill(el)).toBeNull();
});
