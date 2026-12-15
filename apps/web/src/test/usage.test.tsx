// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { UsageReport } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { UsageSection } from "../views/Usage";
import { UsageGlance, existingCredits } from "../views/UsagePanel";
import { setCatalog } from "../views/providerAuth";
import { useProviderUsage } from "../views/useProviderUsage";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.replaceChildren(); setCatalog({ providers: [] }); vi.restoreAllMocks(); });
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const report = (provider: string, over: Partial<UsageReport> = {}): UsageReport => ({ provider, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: Date.now(), error: null, ...over });
const catalog = [{ id: "deepseek", name: "DeepSeek", plan: false, hosts: [], models: 2 }, { id: "abliteration", name: "Abliteration with a very long account provider name", plan: false, hosts: [], models: 2 }];
async function mount(connected: string[], read: (provider: string) => unknown = id => report(id), extra?: (method: string) => unknown, sheetProvider?: string, custom: { id: string; name: string }[] = [], offPlugins: string[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = (async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params });
    if (offPlugins.includes(method.split("/")[1]!)) throw new Error(`plugin ${method.split("/")[1]} is disabled`);
    if (method.endsWith("/catalog/list")) return { providers: catalog };
    if (method.endsWith("/connections/list")) return { connections: custom };
    const provider = params.provider as string ?? ({ "claude-agent": "claude", "codex-agent": "codex", "image-fal": "fal", "model-openrouter": "openrouter", "cursor-agent": "cursor", "grok-agent": "grok", "model-antigravity": "antigravity" }[method.split("/")[1]!]);
    if (method.endsWith("/auth/status")) return { phase: connected.includes(provider) ? "connected" : "signed_out", account: connected.includes(provider) ? { label: provider === "claude" ? "owner@long-organization.example.test" : null, plan: provider === "claude" ? "max" : null } : null, flow: null, message: null };
    if (method.endsWith("/usage")) return read(provider);
    return extra?.(method) ?? {};
  }) as Call;
  const store = new Store(); store.patch({ connState: "open" });
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const openSettings = vi.fn();
  function Sheet() { const r = useProviderUsage(sheetProvider!, true); return <p>{r?.balance?.label}</p>; }
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings }}>{sheetProvider ? <Sheet /> : <UsageSection />}</AppContext>));
  await flush(); await flush();
  return { el, calls, store, openSettings };
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find(b => b.textContent === text)!;

it("groups connected subscriptions and catalog balances, preserves zero and currency, and hides signed-out accounts", async () => {
  const { el, calls, openSettings } = await mount(["claude", "openrouter", "deepseek", "abliteration"], id => report(id, id === "claude" ? { plan: "max", windows: [{ id: "5h", label: "5 hour", usedFraction: .14, status: "ok" }] } : { balance: { label: id === "deepseek" ? "CNY 0.00 left" : id === "abliteration" ? "USD 12.40 left" : "$17.50 left" } }));
  const groups = el.querySelectorAll(".usage-section");
  expect(groups[0]?.getAttribute("aria-label")).toBe("Subscriptions");
  expect(groups[1]?.getAttribute("aria-label")).toBe("Pay-as-you-go");
  expect(el.textContent).toContain("86% left"); expect(el.textContent).toContain("CNY 0.00 left");
  expect(el.textContent).toContain("USD 12.40 left"); expect(el.textContent).toContain("very long account provider name");
  expect(el.textContent).toContain("owner@long-organization.example.test"); expect(el.textContent).toContain("Max");
  expect(el.querySelector('[aria-label="fal"]')).toBeNull();
  expect(calls.filter(c => c.method.endsWith("/usage")).length).toBe(4);
  await act(async () => button(el, "Analytics").click()); expect(openSettings).toHaveBeenCalledWith("analytics");
});

it("shows one useful empty state without a catalog of disconnected cards", async () => {
  const { el } = await mount([]);
  expect(el.textContent).toContain("No connected accounts");
  expect(el.querySelectorAll(".usage-account-row")).toHaveLength(0);
  expect(el.querySelectorAll(".usage-section")).toHaveLength(0);
});

it("shows loading while a connected balance read is pending and settles with a real zero", async () => {
  let resolve!: (r: UsageReport) => void;
  const deferred = new Promise<UsageReport>(r => { resolve = r; });
  const { el } = await mount(["deepseek"], () => deferred);
  expect(el.textContent).toContain("Checking balance");
  expect(button(el, "Refreshing…").disabled).toBe(true);
  await act(async () => resolve(report("deepseek", { balance: { usd: 0, label: "$0.00 left" } }))); await flush();
  expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).toContain("$0.00 left"); expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).not.toContain("Not provided");
});

it("distinguishes unsupported balance reports from failed reads and retries only that account", async () => {
  let fail = true;
  const { el, calls } = await mount(["openrouter", "deepseek"], id => {
    if (id === "deepseek" && fail) throw new Error("DeepSeek balance HTTP 503");
    return report(id);
  });
  expect(el.querySelector('[aria-label="OpenRouter"]')?.textContent).toContain("Not provided");
  expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).toContain("Unavailable");
  expect(el.textContent).toContain("Check failed");
  const before = calls.filter(c => c.method.endsWith("/usage")).length; fail = false;
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Retry DeepSeek"]')!.click()); await flush();
  expect(calls.filter(c => c.method.endsWith("/usage")).length).toBe(before + 1);
  expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).toContain("Not provided");
});

it("retains the last known value and check time after a refresh error and clears stale on recovery", async () => {
  let fail = false;
  const checked = Date.now() - 30_000;
  const { el } = await mount(["deepseek"], () => fail ? report("deepseek", { error: "Try again later" }) : report("deepseek", { balance: { label: "CNY 23.10 left" }, fetchedAt: checked }));
  const initial = el.querySelector("time")!.dateTime; fail = true;
  await act(async () => button(el, "Refresh all").click()); await flush(); await flush();
  expect(el.textContent).toContain("CNY 23.10 left"); expect(el.textContent).toContain("Stale · last checked");
  expect(el.querySelector("time")!.dateTime).toBe(initial);
  fail = false;
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Retry DeepSeek"]')!.click()); await flush();
  expect(el.textContent).not.toContain("Stale"); expect(el.textContent).not.toContain("Try again later");
});

it("labels old snapshots stale and disables refresh while disconnected", async () => {
  const { el, store } = await mount(["openrouter"], () => report("openrouter", { fetchedAt: Date.now() - 600_000, balance: { label: "$9.00 left" } }));
  expect(el.textContent).toContain("Stale");
  await act(async () => store.patch({ connState: "closed" }));
  expect(button(el, "Refresh all").disabled).toBe(true); expect(el.textContent).toContain("Disconnected");
});

it("requires owner confirmation before spending a saved reset", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { el, calls } = await mount(["claude"], () => report("claude", { resets: [{ id: "weekly", label: "Weekly reset", usable: 1 }] }));
  await act(async () => button(el, "Reset").click());
  expect(confirm).toHaveBeenCalled(); expect(calls.some(c => c.method.endsWith("/usage/redeem"))).toBe(false);
  confirm.mockReturnValue(true);
  await act(async () => button(el, "Reset").click()); await flush();
  expect(calls.some(c => c.method.endsWith("/usage/redeem"))).toBe(true);
});

it("shows saved custom endpoints and unsupported subscriptions without querying fictional balance APIs", async () => {
  const { el, calls } = await mount(["grok"], () => report("grok", { plan: "premium", windows: [], resets: [] }), undefined, undefined, [{ id: "custom-local", name: "Local endpoint" }]);
  expect(el.textContent).toContain("Limits: Not provided");
  expect(calls.some(c => c.method === "plugin/cursor-agent/usage")).toBe(false);
  expect(el.querySelector('[aria-label="Cursor"]')).toBeNull();
  expect(el.querySelector('[aria-label="Local endpoint"]')?.textContent).toContain("Not provided");
  expect(calls.some(c => c.method === "plugin/model-litellm/usage")).toBe(false);
});

it("reads a custom API's balance when its plugin says that host supports the read, and leaves the others as Not provided", async () => {
  const accounts = { accounts: [{ id: "custom-r", name: "Refuseless", params: { provider: "custom-r" }, plan: "pay-as-you-go", usage: "supported" }, { id: "custom-local", name: "Local endpoint", params: { provider: "custom-local" }, plan: "pay-as-you-go", usage: "unsupported" }] };
  const { el, calls } = await mount(["grok"], id => id === "custom-r" ? report("custom-r", { plan: "pay-as-you-go", balance: { usd: 0.83, label: "$0.83 available · $14.05 spent on this key" }, status: "ok" }) : report(id), method => method.endsWith("/usage/accounts") ? accounts : undefined, undefined, [{ id: "custom-r", name: "Refuseless" }, { id: "custom-local", name: "Local endpoint" }]);
  expect(el.querySelector('[aria-label="Refuseless"]')?.textContent).toContain("$0.83 available");
  expect(el.querySelector('[aria-label="Local endpoint"]')?.textContent).toContain("Not provided");
  expect(calls.filter(c => c.method === "plugin/model-litellm/usage").map(c => c.params)).toEqual([{ provider: "custom-r" }]);
});

it("reads catalog provider usage in the model sheet", async () => {
  setCatalog({ providers: catalog });
  const { el } = await mount(["deepseek"], id => report(id, { balance: { label: "CNY 1.20 left" } }), undefined, "deepseek");
  expect(el.textContent).toBe("CNY 1.20 left");
});


it("treats disconnected status as a reconnectable read error and unsupported status as absent data", async () => {
  const { el } = await mount(["deepseek", "openrouter"], id => report(id, id === "deepseek" ? { status: "disconnected", error: null } : { status: "unsupported" }));
  expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).toContain("Reconnect this provider");
  expect(el.querySelector('[aria-label="DeepSeek"]')?.textContent).toContain("Not connected");
  expect(button(el, "Open Providers & Models")).toBeDefined();
  expect(el.querySelector('[aria-label="OpenRouter"]')?.textContent).toContain("Not provided");
});


it("does not manufacture check times or stale status for unsupported custom endpoints", async () => {
  const { el } = await mount(["grok"], () => report("grok", { windows: [], resets: [], balance: null }), undefined, undefined, [{ id: "custom", name: "Custom API" }]);
  // The custom endpoint has no check time; the real provider beside it keeps its own.
  const custom = el.querySelector('.usage-account-row[aria-label="Custom API"]')!;
  expect(custom.querySelector("time")).toBeNull(); expect(custom.textContent).not.toContain("Stale");
});

it("preserves label-only Abliteration credits and usage with no currency derivation", async () => {
  const label = "$1.0002 credits · $0.0312 used";
  const { el } = await mount(["abliteration"], id => report(id, { balance: { label } }));
  expect(el.querySelector(".usage-balance strong")?.textContent).toBe(label);
  expect(el.textContent).not.toContain("remaining"); expect(el.textContent).not.toContain("left");
});

it("clears pending flags when reconnect removes an account during its read", async () => {
  const connected = ["deepseek"];
  const { el, store } = await mount(connected, () => new Promise(() => {}));
  expect(button(el, "Refreshing…").disabled).toBe(true);
  connected.pop();
  await act(async () => store.patch({ connState: "closed" }));
  await act(async () => store.patch({ connState: "open" })); await flush(); await flush();
  expect(button(el, "Refresh all").disabled).toBe(false);
  expect(el.querySelectorAll(".usage-account-row")).toHaveLength(0);
});

it("replaces a previous balance with unsupported data rather than retaining stale credit", async () => {
  let supported = true;
  const { el } = await mount(["deepseek"], id => report(id, supported ? { balance: { label: "CNY 4.00 left" } } : { status: "unsupported" }));
  supported = false;
  await act(async () => button(el, "Refresh all").click()); await flush(); await flush();
  expect(el.querySelector(".usage-balance strong")?.textContent).toBe("Not provided");
  expect(el.querySelector("time")).toBeNull();
});

// Synthetic ChatGPT reports: a used-up 7-day plan window beside each credit state the plugin can report.
const weekOut = { id: "7d", label: "7 days", usedFraction: 1, status: "exhausted" as const, resetsAt: Date.now() + 2 * 86_400_000 };
const fiveOpen = { id: "5h", label: "5 hours", usedFraction: .2, status: "ok" as const };
const held = { credits: 7533.460442, usdEstimate: 301.34, label: "7,533 credits · ≈ $301.34 est. · used after the plan limit" };
function glance(r: UsageReport | null) {
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  act(() => root!.render(<UsageGlance report={r} now={Date.now()} />));
  return el;
}

it("reads only a finite positive credit count the provider did not call unusable as existing credits", () => {
  expect(existingCredits(report("codex", { balance: held }))).toBe(7533.460442);
  expect(existingCredits(report("codex", { balance: { credits: 0, usdEstimate: 0, label: "0 credits" } }))).toBeNull();
  expect(existingCredits(report("codex", { balance: { label: "Unlimited credits · not an existing balance, so Apollo stops at the plan limit" } }))).toBeNull();
  expect(existingCredits(report("codex", { balance: { ...held, usable: false } }))).toBeNull();
  expect(existingCredits(report("codex", { balance: { credits: Number.NaN, label: "?" } }))).toBeNull();
  expect(existingCredits(report("codex"))).toBeNull();
  expect(existingCredits(null)).toBeNull();
});

it("says the plan allowance is used up, not out of usage, when the account holds credits", async () => {
  const { el, calls } = await mount(["codex"], id => report(id, { plan: "prolite", windows: [fiveOpen, weekOut], balance: held }));
  const card = el.querySelector('[aria-label="ChatGPT"]') ?? el.querySelector(".usage-account-row")!;
  const notice = card.querySelector(".usage-out")!;
  expect(notice.textContent).toContain("Plan allowance used up");
  expect(notice.textContent).toContain("7 days · back in");
  expect(notice.textContent).toContain("7,533 existing credits left");
  expect(notice.hasAttribute("data-credits")).toBe(true);
  expect(card.textContent).not.toContain("Out of usage");
  expect(card.classList.contains("usage-account-blocked")).toBe(false);
  // The provider's own label stays as reported, and the window itself still reads used up.
  expect(card.textContent).toContain(held.label); expect(card.textContent).toContain("Used up");
  expect(calls.some(c => c.method.endsWith("/usage/redeem"))).toBe(false);
});

it("keeps out of usage when the credits are zero, unknown, unlimited or called unusable", async () => {
  for (const balance of [{ credits: 0, usdEstimate: 0, label: "0 credits · ≈ $0.00 est. · used after the plan limit" }, null, { label: "Unlimited credits · not an existing balance, so Apollo stops at the plan limit" }, { ...held, usable: false }]) {
    const { el } = await mount(["codex"], id => report(id, { windows: [weekOut], balance }));
    const card = el.querySelector(".usage-account-row")!;
    expect(card.querySelector(".usage-out")?.textContent).toContain("Out of usage");
    expect(card.textContent).not.toContain("Plan allowance used up");
    expect(card.querySelector("[data-credits]")).toBeNull();
    expect(card.classList.contains("usage-account-blocked")).toBe(true);
    act(() => root?.unmount()); root = null; document.body.replaceChildren();
  }
});

it("marks credits from a stale report as the last check, not as left now", async () => {
  const { el } = await mount(["codex"], id => report(id, { windows: [weekOut], balance: held, fetchedAt: Date.now() - 600_000 }));
  const notice = el.querySelector(".usage-out")!;
  expect(notice.textContent).toContain("7,533 existing credits at last check");
  expect(notice.textContent).not.toContain("credits left");
});

it("shows no plan notice while the plan allowance remains, credits or not", async () => {
  const { el } = await mount(["codex"], id => report(id, { windows: [fiveOpen], balance: held }));
  expect(el.querySelector(".usage-out")).toBeNull();
  expect(el.textContent).toContain("80% left");
});

it("keeps a model-scoped limit scoped and never credits it while the plan is open", async () => {
  const scoped = { id: "weekly_scoped:Fable", label: "7 day, Fable", scope: "Fable", usedFraction: 1, status: "exhausted" as const };
  const { el } = await mount(["codex"], id => report(id, { windows: [fiveOpen, scoped], balance: held }));
  const notices = [...el.querySelectorAll(".usage-out")].map(n => n.textContent);
  expect(notices).toHaveLength(1); expect(notices[0]).toContain("Fable is out of usage");
  expect(el.textContent).not.toContain("Plan allowance used up");
});

it("gives the model picker the same plan, credit and scope wording", () => {
  let el = glance(report("codex", { windows: [fiveOpen, weekOut], balance: held }));
  expect(el.textContent).toContain("Plan allowance used up"); expect(el.textContent).toContain("7,533 existing credits left"); expect(el.textContent).not.toContain("Out of usage");
  act(() => root?.unmount()); document.body.replaceChildren();
  for (const balance of [null, { credits: 0, label: "0 credits" }, { label: "Unlimited credits · not an existing balance, so Apollo stops at the plan limit" }, { ...held, usable: false }]) {
    el = glance(report("codex", { windows: [weekOut], balance }));
    expect(el.textContent).toContain("Out of usage"); expect(el.textContent).not.toContain("Plan allowance used up");
    act(() => root?.unmount()); document.body.replaceChildren();
  }
  el = glance(report("codex", { windows: [fiveOpen, { id: "s", label: "7 day, Fable", scope: "Fable", usedFraction: 1, status: "exhausted" }], balance: held }));
  expect(el.textContent).toContain("Fable is out of usage"); expect(el.textContent).not.toContain("Plan allowance used up");
  act(() => root?.unmount()); document.body.replaceChildren();
  // A failed read shows the last balance as stale with the error, never a fresh plan verdict.
  el = glance(report("codex", { windows: [weekOut], balance: held, error: "ChatGPT usage HTTP 503" }));
  expect(el.textContent).toContain("Stale"); expect(el.textContent).not.toContain("Plan allowance used up"); expect(el.textContent).not.toContain("Out of usage");
  act(() => root?.unmount()); document.body.replaceChildren();
  // A successful but old report keeps the plan verdict and marks its credits as the last check, as the Usage card does.
  el = glance(report("codex", { windows: [weekOut], balance: held, fetchedAt: Date.now() - 600_000 }));
  expect(el.textContent).toContain("Plan allowance used up"); expect(el.textContent).toContain("7,533 existing credits at last check"); expect(el.textContent).not.toContain("credits left");
  act(() => root?.unmount()); document.body.replaceChildren();
  el = glance(report("codex", { windows: [fiveOpen], balance: held }));
  expect(el.textContent).toContain("5 hours · 80% left"); expect(el.querySelector(".usage-out")).toBeNull();
});

it("shows the X Subscription as one account with its shared plan, listing Cursor under it", async () => {
  const { el, calls } = await mount(["grok", "cursor"], id => report(id, { plan: "premium", windows: [{ id: "week", label: "Weekly", usedFraction: .4, status: "ok" }] }));
  const row = el.querySelector('[aria-label="X Subscription"]')!;
  expect(row).not.toBeNull();
  // The plan name is omitted for the combined card; the account identity still names the plan.
  expect(row.textContent).toContain("Premium");
  expect(el.querySelector('[aria-label="Cursor"]')).toBeNull();
  expect(el.querySelector('[aria-label="Grok / X"]')).toBeNull();
  expect(row.textContent).toContain("Models from other providers are billed separately");
  expect(row.textContent).toContain("60% left");
  // One shared pool: the card reads the plan's usage once, and Cursor is never asked for a balance it does not have.
  expect(calls.filter(c => c.method === "plugin/grok-agent/usage")).toHaveLength(1);
  expect(calls.some(c => c.method === "plugin/cursor-agent/usage")).toBe(false);
});

it("keeps the X Subscription and its usage when the Cursor plugin is switched off", async () => {
  const { el } = await mount(["grok"], id => report(id, { plan: "premium", windows: [{ id: "week", label: "Weekly", usedFraction: .4, status: "ok" }] }), undefined, undefined, [], ["cursor-agent"]);
  const row = el.querySelector('[aria-label="X Subscription"]')!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("60% left");
  expect(el.textContent).not.toContain("Could not check");
});

it("keeps the X Subscription on screen when only Cursor is signed in", async () => {
  const { el } = await mount(["cursor"], id => report(id, { plan: "premium", windows: [], resets: [] }));
  expect(el.querySelector('[aria-label="X Subscription"]')).not.toBeNull();
});

it("shows Antigravity limits as not provided without calling an unsupported usage RPC", async () => {
  const { el, calls } = await mount(["antigravity"]);
  const row = el.querySelector('[aria-label="Antigravity"]')!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Limits: Not provided");
  expect(row.textContent).not.toContain("unknown rpc");
  expect(calls.some(c => c.method === "plugin/model-antigravity/usage")).toBe(false);
});
