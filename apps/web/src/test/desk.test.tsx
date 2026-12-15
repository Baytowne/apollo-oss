// @vitest-environment jsdom
// Desk (docs/design/claude-code-desk/SPEC.md): the permission-mode mapping and Shift+Tab cycle, sidebar nesting of
// agent sessions, the activity panel's order, Session details group, notices and Views menu, and the composer's dictation wiring against a fake Dictation.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, useStore } from "../client/store";
import { AppContext, useApp } from "../context";
import { PERMISSION_MODES, nextPermissionMode, permissionModeOf, permissionPatch } from "../views/desk/modes";
import { childSessions, descendants, flattenTree, ownDot, strongerDot } from "../views/desk/sessionTree";
import { joinDictated } from "../views/desk/useComposerDictation";
import { fastPair } from "../views/desk/Chin";
import { ActivityPanel, NESTED_SHOWN, shownConnector } from "../views/desk/ActivityPanel";
import { SessionRail } from "../views/SessionRail";
import type { Dictation, DictationMode, DictationOptions } from "../views/Dictation";

// A fake Dictation with the placeholder's exact API: the test drives its state and callbacks.
const fake = vi.hoisted(() => ({
  state: "idle" as "idle" | "listening" | "finishing" | "unavailable",
  mode: "hold" as "hold" | "toggle",
  level: 0,
  error: null as string | null,
  options: null as null | { onPartial: (t: string) => void; onEnd: (t: string | null, end: "final" | "empty" | "failed" | "canceled") => void },
  calls: [] as string[],
  rerender: () => {},
}));
vi.mock("../views/Dictation", async (importOriginal) => {
  const { useState } = await import("react");
  return {
    ...await importOriginal<typeof import("../views/Dictation")>(),
    useDictation: (options: DictationOptions): Dictation => {
      const [, tick] = useState(0);
      fake.options = options;
      fake.rerender = () => tick((n) => n + 1);
      return {
        state: fake.state, mode: fake.mode, level: fake.level, error: fake.error, notice: null,
        start: (m: DictationMode) => { fake.calls.push(`start:${m}`); fake.state = "listening"; fake.mode = m; fake.rerender(); },
        stop: () => { fake.calls.push("stop"); },
        cancel: () => { fake.calls.push("cancel"); fake.state = "idle"; fake.rerender(); },
      };
    },
    MicButton: ({ dictation }: { dictation: Dictation }) => (
      <button type="button" className="mic-button" aria-pressed={dictation.state === "listening"} disabled={dictation.state === "unavailable"} title={dictation.error ?? "Dictate"}>mic</button>
    ),
  };
});
// Imported after the mock so the composer gets the fake.
const { Composer } = await import("../views/Composer");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
beforeEach(() => { fake.state = "idle"; fake.mode = "hold"; fake.level = 0; fake.error = null; fake.calls = []; });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

const at = "2026-01-01T00:00:00.000Z";
const base: Thread = { id: "t1", title: "Work", projectRoot: "/repo", projectLabel: "repo", connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
const t = (id: string, over: Partial<Thread> = {}): Thread => ({ ...base, id, title: id, ...over });

async function mount(node: ReactNode, setup?: (s: Store) => void, answer: (m: string, p: unknown) => unknown = () => ({ ok: true })) {
  const store = new Store();
  store.patch({ connState: "open", connections: [{ id: "local", kind: "local", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  setup?.(store);
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return answer(method, params); }) as unknown as Call;
  const opened: string[] = [];
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, openThread: (id) => void opened.push(id) }}>{node}</AppContext>));
  return { el, store, calls, opened };
}

describe("permission modes", () => {
  it("maps each mode to one thread/update of mode and autonomy, as the SPEC's table says", () => {
    expect(PERMISSION_MODES.map((m) => [m.label, permissionPatch(m.id)])).toEqual([
      ["Ask before edits", { mode: "normal", autonomy: "off" }],
      ["Accept edits", { mode: "normal", autonomy: "low" }],
      ["Plan mode", { mode: "plan" }],
      ["Auto", { mode: "normal", autonomy: "medium" }],
      ["Full access", { mode: "normal", autonomy: "high" }],
    ]);
    // Orchestrate is a way of working, not a permission: access modes keep it; Plan replaces it.
    expect(permissionPatch("full", { mode: "orchestrate" })).toEqual({ mode: "orchestrate", autonomy: "high" });
    expect(permissionPatch("plan", { mode: "orchestrate" })).toEqual({ mode: "plan" });
  });

  it("reads a thread's mode back: Plan whenever planning, otherwise its access", () => {
    expect(permissionModeOf({ mode: "plan", autonomy: "high" })).toBe("plan");
    expect(permissionModeOf({ mode: "normal", autonomy: "off" })).toBe("ask");
    expect(permissionModeOf({ mode: "orchestrate", autonomy: "medium" })).toBe("auto");
    expect(permissionModeOf({ mode: "normal", autonomy: "high" })).toBe("full");
  });

  it("Shift+Tab cycles Ask → Accept edits → Plan → Auto → Full access and around", () => {
    const seen = ["ask" as const];
    for (let i = 0; i < 5; i++) seen.push(nextPermissionMode(seen.at(-1)!) as never);
    expect(seen).toEqual(["ask", "edits", "plan", "auto", "full", "ask"]);
  });

  it("cycles in the composer with one update per press, leaving other keys alone", async () => {
    const ui = await mount(<Composer thread={base} />);
    const area = ui.el.querySelector("textarea")!;
    const press = async (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, ...init });
      await act(async () => void area.dispatchEvent(e));
      return e.defaultPrevented;
    };
    expect(await press({ shiftKey: true })).toBe(true);
    expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "plan" } });
    expect(await press({ shiftKey: true, ctrlKey: true })).toBe(false);
    expect(await press({})).toBe(false);
    expect(ui.calls).toHaveLength(1);
  });

  it("the menu shows every mode with its words, checks the current one and sends both fields", async () => {
    const ui = await mount(<Composer thread={{ ...base, autonomy: "high" }} />);
    const chip = ui.el.querySelector<HTMLButtonElement>("button.dk-mode")!;
    expect(chip.textContent).toBe("Full access");
    expect(chip.getAttribute("aria-label")).toBe("Permission mode: Full access");
    await act(async () => chip.click());
    const items = [...ui.el.querySelectorAll<HTMLButtonElement>('.dk-menu [role="menuitemradio"]')];
    expect(items.map((b) => b.querySelector(".dk-mi-l")!.textContent)).toEqual(["Ask before edits", "Accept edits", "Plan mode", "Auto", "Full access"]);
    expect(items.find((b) => b.getAttribute("aria-checked") === "true")!.textContent).toContain("Settings → Permissions");
    await act(async () => items[0]!.click());
    expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "normal", autonomy: "off" } });
    expect(ui.el.querySelector(".dk-menu")).toBeNull();
  });
});

describe("sidebar nesting", () => {
  const parent = t("p", { updatedAt: "2026-01-03T00:00:00.000Z" });
  const kidA = t("a", { lineageKind: "subagent", parentThreadId: "p", updatedAt: "2026-01-02T00:00:00.000Z" });
  const kidB = t("b", { lineageKind: "subagent", parentThreadId: "p", updatedAt: "2026-01-04T00:00:00.000Z" });
  const grand = t("g", { lineageKind: "subagent", parentThreadId: "a" });
  const fork = t("f", { lineageKind: "fork", parentThreadId: "p" });

  it("nests agent sessions under their parent, newest first, at every depth; forks stay their own sessions", () => {
    const kids = childSessions([parent, kidA, kidB, grand, fork]);
    expect(kids.get("p")!.map((x) => x.id)).toEqual(["b", "a"]);
    expect(kids.get("a")!.map((x) => x.id)).toEqual(["g"]);
    expect(descendants("p", kids).map((x) => x.id).sort()).toEqual(["a", "b", "g"]);
    const open = flattenTree(parent, kids, () => true).map((r) => [r.thread.id, r.depth, r.hasChildren]);
    expect(open).toEqual([["p", 0, true], ["b", 1, false], ["a", 1, true], ["g", 2, false]]);
    expect(flattenTree(parent, kids, () => false).map((r) => r.thread.id)).toEqual(["p"]);
  });

  it("dots: needs you beats failed beats running beats unread", () => {
    expect(ownDot(t("x", { status: "waiting_approval" }), new Map())).toBe("needs");
    expect(ownDot(t("x", { status: "running" }), new Map())).toBe("running");
    expect(ownDot(t("x"), new Map([["x", "completed"]]))).toBe("unread");
    expect(ownDot(t("x"), new Map([["x", "error"]]))).toBe("failed");
    expect(ownDot(t("x"), new Map())).toBeNull();
    expect(strongerDot("unread", "running")).toBe("running");
    expect(strongerDot("needs", "failed")).toBe("needs");
  });

  it("renders the twisty: closed by default even while an agent runs, opened by the owner per level, indented, remembered", async () => {
    const running = { ...grand, status: "running" as const };
    const ui = await mount(<SessionRail activeId={null} unseen={new Map([["b", "completed"]])} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB, running]));
    const row = (id: string) => [...ui.el.querySelectorAll<HTMLElement>(".session")].find((r) => r.querySelector(".session-title")!.textContent === id);
    const titles = () => [...ui.el.querySelectorAll(".session-title")].map((n) => n.textContent);
    // An agent two levels down runs: the parent stays closed, its twisty live, and its dot speaks for the agent.
    expect(titles()).toEqual(["p"]);
    expect(row("p")!.classList.contains("agents-live")).toBe(true);
    expect(row("p")!.querySelector(".session-dot.running")).not.toBeNull();
    const twist = () => row("p")!.querySelector<HTMLButtonElement>(".session-twist")!;
    expect(twist().getAttribute("aria-label")).toBe("Show agent sessions of p");
    await act(async () => twist().click());
    expect(titles()).toEqual(["p", "b", "a"]);
    expect(row("b")!.querySelector(".session-dot.unread")).not.toBeNull();
    expect(row("a")!.querySelector(".session-dot.running")).not.toBeNull();
    await act(async () => row("a")!.querySelector<HTMLButtonElement>(".session-twist")!.click());
    expect(titles()).toEqual(["p", "b", "a", "g"]);
    expect(row("g")!.style.getPropertyValue("--depth")).toBe("2");
    expect(row("g")!.querySelector(".session-dot.running")).not.toBeNull();
    // Closing the parent hides its agents again; its dot speaks for them.
    expect(twist().getAttribute("aria-label")).toBe("Hide agent sessions of p");
    await act(async () => twist().click());
    expect(titles()).toEqual(["p"]);
    expect(row("p")!.querySelector(".session-dot.running")).not.toBeNull();
    expect(JSON.parse(localStorage.getItem("apollo.railOpenParents")!)).toEqual({ p: false, a: true });
  });

  it("opens the chain down to the open agent session on its own; the owner's saved choice still wins", async () => {
    const ui = await mount(<SessionRail activeId="g" unseen={new Map()} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB, grand]));
    expect([...ui.el.querySelectorAll(".session-title")].map((n) => n.textContent)).toEqual(["p", "b", "a", "g"]);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    localStorage.setItem("apollo.railOpenParents", JSON.stringify({ p: false }));
    const closed = await mount(<SessionRail activeId="g" unseen={new Map()} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB, grand]));
    expect([...closed.el.querySelectorAll(".session-title")].map((n) => n.textContent)).toEqual(["p"]);
  });

  it("a closed parent is not lit by its finished agents' replies, only by a failed one", async () => {
    const quiet = await mount(<SessionRail activeId={null} unseen={new Map([["a", "completed"], ["b", "completed"]])} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB]));
    expect([...quiet.el.querySelectorAll(".session-title")].map((n) => n.textContent)).toEqual(["p"]);
    expect(quiet.el.querySelector(".session .session-dot")).toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const failed = await mount(<SessionRail activeId={null} unseen={new Map([["a", "completed"], ["b", "error"]])} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB]));
    expect(failed.el.querySelector(".session .session-dot.failed")).not.toBeNull();
  });

  it("renders a twisty only on rows with agents, marked open and live for CSS; a closed parent's dot speaks for live agents below", async () => {
    const lone = t("lone", { updatedAt: "2026-01-05T00:00:00.000Z" });
    const waitingGrand = { ...grand, status: "waiting_approval" as const };
    localStorage.setItem("apollo.railOpenParents", JSON.stringify({ p: false }));
    const ui = await mount(<SessionRail activeId={null} unseen={new Map()} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([lone, parent, kidA, kidB, waitingGrand]));
    const row = (id: string) => [...ui.el.querySelectorAll<HTMLElement>(".session")].find((r) => r.querySelector(".session-title")!.textContent === id)!;
    // No twisty and no spacer on a row with nothing nested.
    expect(row("lone").querySelector(".session-twist, .session-twist-sp")).toBeNull();
    expect(row("lone").classList.contains("has-agents")).toBe(false);
    // The closed parent: twisty present, not open, live (an agent two levels down waits), and its dot says so.
    // Its waiting agent also lifts it into Needs you, above the quiet row.
    expect([...ui.el.querySelectorAll(".session-title")].map((n) => n.textContent)).toEqual(["p", "lone"]);
    expect(ui.el.querySelector('section[aria-label="Needs you"]')!.textContent).toContain("p");
    const p = row("p");
    expect(p.querySelector(".session-twist")!.getAttribute("aria-expanded")).toBe("false");
    expect([...p.classList].filter((c) => c.startsWith("has-") || c.startsWith("agents-"))).toEqual(["has-agents", "agents-live"]);
    expect(p.querySelector(".session-dot.needs")).not.toBeNull();
    // Opened: the parent's dot is its own again (none), and the agents carry theirs.
    await act(async () => p.querySelector<HTMLButtonElement>(".session-twist")!.click());
    expect(row("p").classList.contains("agents-open")).toBe(true);
    expect(row("p").querySelector(".session-dot")).toBeNull();
    expect(row("a").classList.contains("has-agents")).toBe(true);
    expect(row("b").querySelector(".session-twist")).toBeNull();
  });

  it("a parent whose agents are all idle has a twisty but is not live", async () => {
    const ui = await mount(<SessionRail activeId={null} unseen={new Map()} onOpen={() => {}} onNew={() => {}} footer={null} />, (s) => s.setThreads([parent, kidA, kidB]));
    const p = ui.el.querySelector<HTMLElement>(".session.has-agents")!;
    expect(p.querySelector(".session-title")!.textContent).toBe("p");
    expect(p.classList.contains("agents-live")).toBe(false);
    expect(p.classList.contains("agents-open")).toBe(false);
  });
});

describe("activity panel", () => {
  function Panel(props: Partial<Parameters<typeof ActivityPanel>[0]>) {
    const { store } = useApp();
    const view = useStore(store, (s) => s.threads.t1);
    return view ? <ActivityPanel view={view} branch="main" onReview={() => {}} review={false} onArtifact={() => {}} artifacts={[]} tab="chat" onTab={() => {}} redzone={false} terminal={{ open: false, toggle: () => {} }} onClose={() => {}} {...props} /> : null;
  }
  const edit = { id: "e1", threadId: "t1", turnId: "u1", createdAt: at, kind: "tool_call" as const, toolCallId: "c", name: "edit_file", title: "edit", tier: "write" as const, status: "completed" as const, input: {}, content: [{ type: "diff" as const, path: "/repo/src/app.ts", oldText: "a\n", newText: "b\nc\n" }], locations: [], output: null, error: null, startedAt: at, endedAt: at };

  const settings = { mcpServers: [{ name: "fal", transport: "stdio", state: "ready", error: null }, { name: "studio", transport: "stdio", state: "error", error: "spawn failed" }], plugins: [{ id: "git-workspaces", version: "1", state: "active", error: null, panels: [], permissions: [], settingsSchema: null }] };
  const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 1, cacheReadTokens: 0, contextWindow: 200_000, costUsd: null, modelId: "m" });
  const groupHead = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".dk-details-head")!;
  const tops = (el: HTMLElement) => [...el.querySelectorAll(".dk-panel > section")].map((s) => s.getAttribute("aria-label"));

  it("leads with Nested sessions and Outputs, then Session details (collapsed) holding Environment, Context, Instructions and Connectors, each remembered", async () => {
    const reviews: unknown[] = [];
    const ui = await mount(<Panel onReview={(f) => void reviews.push(f)} />, (s) => {
      s.patch({ models: [{ id: "m", provider: "p", contextWindow: 200_000 }] });
      s.setThreads([{ ...base, usage: usage(118_000) }, t("kid", { lineageKind: "subagent", parentThreadId: "t1", status: "running" })]);
      s.applySnapshot({ thread: { ...base, usage: usage(118_000) }, turns: [], items: [edit], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    }, (m) => (m === "settings/get" ? { mcpServers: [settings.mcpServers[0]], plugins: settings.plugins } : m === "thread/workspace" ? { branch: "main", worktreePath: null, repositoryRoot: "/repo", staged: 0, unstaged: 1, untracked: 0, pr: null } : { ok: true }));
    expect(tops(ui.el)).toEqual(["Nested sessions", "Outputs", "Session details"]);
    // Collapsed by default: none of its sections render, and nothing urgent is raised.
    expect(groupHead(ui.el).getAttribute("aria-expanded")).toBe("false");
    expect(groupHead(ui.el).textContent).toBe("Session details");
    expect(ui.el.querySelector(".dk-ps-head")).toBeNull();
    expect(ui.el.querySelector(".dk-notices")).toBeNull();
    expect([...ui.el.querySelectorAll('[aria-label="Nested sessions"] .dk-out .t')].map((n) => n.textContent)).toEqual(["kid"]);
    await act(async () => ui.el.querySelector<HTMLButtonElement>('[aria-label="Nested sessions"] .dk-out')!.click());
    expect(ui.opened).toEqual(["kid"]);
    const out = ui.el.querySelector<HTMLButtonElement>('[aria-label="Outputs"] .dk-out')!;
    expect(out.textContent).toBe("app.ts+2−1");
    await act(async () => out.click());
    expect(reviews).toEqual([{ path: "/repo/src/app.ts", diffs: [expect.objectContaining({ path: "/repo/src/app.ts", added: 2, removed: 1 })] }]);

    await act(async () => groupHead(ui.el).click());
    expect(JSON.parse(localStorage.getItem("apollo.activitySections")!).details).toBe(true);
    const heads = () => [...ui.el.querySelectorAll<HTMLButtonElement>(".dk-ps-head")];
    expect(heads().map((h) => h.firstChild!.textContent)).toEqual(["Environment", "Context", "Instructions", "Connectors"]);
    // This mock core answers instructions/list with nothing it knows: the section says so instead of breaking.
    expect(heads().map((h) => h.querySelector(".dk-ps-val")!.textContent)).toEqual(["repo", "59%", "Unavailable", "2 connected"]);
    expect(heads().every((h) => h.getAttribute("aria-expanded") === "false")).toBe(true);
    await act(async () => heads()[0]!.click());
    expect([...ui.el.querySelectorAll('.dk-ps[aria-label="Environment"] .dk-kv')].map((k) => k.textContent)).toEqual(["ComputerMac mini", "Folder/repo", "Branchmain", "WorktreeMain checkout"]);
    expect(JSON.parse(localStorage.getItem("apollo.activitySections")!)).toEqual({ details: true, env: true, ctx: false, conn: false, ins: false });

    // Shown again (another session, a restart): the group and Environment come back open.
    act(() => root?.unmount());
    const again = await mount(<Panel />, (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(groupHead(again.el).getAttribute("aria-expanded")).toBe("true");
    expect(again.el.querySelector('.dk-ps[aria-label="Environment"] .dk-ps-head')!.getAttribute("aria-expanded")).toBe("true");
    await act(async () => groupHead(again.el).click());
    expect(again.el.querySelector(".dk-ps-head")).toBeNull();
    expect(JSON.parse(localStorage.getItem("apollo.activitySections")!).details).toBe(false);
  });

  it("a session with no agents and no outputs shows one quiet line, not empty sections", async () => {
    const ui = await mount(<Panel />, (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(tops(ui.el)).toEqual(["Session details"]);
    expect(ui.el.querySelector(".dk-quiet")!.textContent).toBe("Agents and outputs from this session show up here.");
    expect(ui.el.querySelector("h4")).toBeNull();
    // Agents but no outputs: Nested sessions only, no Outputs heading and no quiet line.
    act(() => root?.unmount());
    const kids = await mount(<Panel />, (s) => {
      s.setThreads([base, t("kid", { lineageKind: "subagent", parentThreadId: "t1" })]);
      s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    }, (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(tops(kids.el)).toEqual(["Nested sessions", "Session details"]);
    expect(kids.el.querySelector(".dk-quiet")).toBeNull();
    // Outputs but no agents: Outputs only.
    act(() => root?.unmount());
    const outs = await mount(<Panel />, (s) => s.applySnapshot({ thread: base, turns: [], items: [edit], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(tops(outs.el)).toEqual(["Outputs", "Session details"]);
  });

  it("the Views menu in the header holds the work views, walks with the arrow keys and closes on Escape", async () => {
    const tabs: string[] = [];
    let terminal = 0;
    const reviews: unknown[] = [];
    const ui = await mount(<Panel onTab={(x) => void tabs.push(x)} onReview={(f) => void reviews.push(f)} terminal={{ open: true, toggle: () => void terminal++ }} />,
      (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    // The old Views section is gone from the body.
    expect(ui.el.querySelector('section[aria-label="Views"]')).toBeNull();
    const trigger = ui.el.querySelector<HTMLButtonElement>(".dk-panel-head .dk-views-btn")!;
    expect(trigger.textContent).toBe("Views");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    await act(async () => trigger.click());
    const menu = ui.el.querySelector('[role="menu"][aria-label="Views"]')!;
    const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
    expect(items().map((b) => b.querySelector(".dk-mi-l")!.textContent)).toEqual(["Terminal", "Changes", "Agents", "Trajectory", "Source control"]);
    // The open terminal is checked and takes focus first; Ctrl J is its hint.
    expect(items()[0]!.getAttribute("aria-checked")).toBe("true");
    expect(items()[0]!.textContent).toContain("Ctrl J");
    expect(document.activeElement).toBe(items()[0]);
    const key = (k: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
    await key("ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    await key("ArrowUp");
    await key("ArrowUp");
    expect(document.activeElement!.textContent).toContain("Source control");
    await key("Escape");
    expect(ui.el.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // Each item does what its old button did, and closes the menu.
    const pick = async (label: string) => {
      await act(async () => trigger.click());
      await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>('[role="menu"] [role^="menuitem"]')].find((b) => b.querySelector(".dk-mi-l")!.textContent === label)!.click());
      expect(ui.el.querySelector('[role="menu"]')).toBeNull();
    };
    await pick("Trajectory");
    await pick("Terminal");
    await pick("Changes");
    expect(tabs).toEqual(["trajectory"]);
    expect(terminal).toBe(1);
    expect(reviews).toEqual([null]);
  });

  it("the Views menu marks the open view and offers Artifacts and Redzone only when there are some", async () => {
    const tabs: string[] = [];
    const artifacts: unknown[] = [];
    const ui = await mount(<Panel tab="trajectory" redzone onTab={(x) => void tabs.push(x)} onArtifact={(r) => void artifacts.push(r)} terminal={null}
      artifacts={[{ id: "a1", title: "Report", threadId: "t1", createdAt: at, updatedAt: at, versions: 1 } as never]} />,
      (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".dk-views-btn")!.click());
    const items = [...ui.el.querySelectorAll<HTMLButtonElement>('[role="menu"] [role^="menuitem"]')];
    expect(items.map((b) => b.querySelector(".dk-mi-l")!.textContent)).toEqual(["Changes", "Artifacts", "Agents", "Trajectory", "Source control", "Redzone"]);
    const trajectory = items[3]!;
    expect(trajectory.getAttribute("aria-checked")).toBe("true");
    expect(trajectory.textContent).toContain("Open");
    expect(document.activeElement).toBe(items[0]);
    expect(items[1]!.textContent).toContain("1");
    await act(async () => trajectory.click());
    expect(tabs).toEqual(["chat"]);
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".dk-views-btn")!.click());
    await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>('[role="menu"] [role^="menuitem"]')][1]!.click());
    expect(artifacts).toEqual([null]);
    // A Chat session has no work views and no artifacts pane: no Views button at all.
    act(() => root?.unmount());
    const chat = await mount(<Panel chat onTab={null} onReview={null} onArtifact={null} terminal={null} />,
      (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(chat.el.querySelector(".dk-views-btn")).toBeNull();
  });

  it("raises a notice above the collapsed group for a failing connector and for context at 80 % or more; each opens its section", async () => {
    const ui = await mount(<Panel />, (s) => {
      s.patch({ models: [{ id: "m", provider: "p", contextWindow: 200_000 }] });
      s.applySnapshot({ thread: { ...base, usage: usage(160_000) }, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    }, (m) => (m === "settings/get" ? settings : { ok: true }));
    const notices = () => [...ui.el.querySelectorAll<HTMLButtonElement>('[aria-label="Needs attention"] .dk-notice')];
    expect(notices().map((n) => [n.textContent, n.className])).toEqual([["Context 80% full", "dk-notice warn"], ["Connector failed: studio", "dk-notice error"]]);
    // The notices sit above everything else in the body.
    expect(ui.el.querySelector(".dk-panel-head")!.nextElementSibling!.classList.contains("dk-notices")).toBe(true);
    expect(groupHead(ui.el).getAttribute("aria-expanded")).toBe("false");
    await act(async () => notices()[1]!.click());
    expect(groupHead(ui.el).getAttribute("aria-expanded")).toBe("true");
    const conn = ui.el.querySelector<HTMLButtonElement>('.dk-ps[aria-label="Connectors"] .dk-ps-head')!;
    expect(conn.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(conn);
    expect(ui.el.querySelector('.dk-ps[aria-label="Connectors"] [aria-label="Failed: spawn failed"]')).not.toBeNull();
    expect(ui.el.querySelector('.dk-ps[aria-label="Context"] .dk-ps-head')!.getAttribute("aria-expanded")).toBe("false");
    expect(JSON.parse(localStorage.getItem("apollo.activitySections")!)).toMatchObject({ details: true, conn: true });
    await act(async () => notices()[0]!.click());
    expect(ui.el.querySelector('.dk-ps[aria-label="Context"] .dk-ps-head')!.getAttribute("aria-expanded")).toBe("true");
    expect(ui.el.textContent).toContain("Compact now");
    // Two connectors failing are counted; 79 % raises nothing.
    act(() => root?.unmount());
    localStorage.clear();
    const calm = await mount(<Panel />, (s) => {
      s.patch({ models: [{ id: "m", provider: "p", contextWindow: 200_000 }] });
      s.applySnapshot({ thread: { ...base, usage: usage(158_000) }, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    }, (m) => (m === "settings/get" ? { mcpServers: [...settings.mcpServers, { name: "other", transport: "stdio", state: "error", error: "x" }], plugins: [] } : { ok: true }));
    expect([...calm.el.querySelectorAll(".dk-notice")].map((n) => n.textContent)).toEqual(["2 connectors failed"]);
  });

  it("raises a notice for a worktree with conflicts or a blocked apply, opening Environment at the Worktree block", async () => {
    const worktree = { id: "t1-abc", branch: "apollo/session-t1-abc", worktree: "/wt/repo", repoRoot: "/repo", checkoutRoot: "/repo", baseHead: "abcdef1234567", baseTree: "tree0", carried: 0, excluded: [], excludedCount: 0, ignoredCount: 0, createdAt: at, applied: null };
    const status = (over: Record<string, unknown> = {}) => ({ worktree, state: "ready", files: 2, added: 1, modified: 1, deleted: 0, conflicts: ["src/a.ts"], blocked: [], notes: [], unapplied: true, ...over });
    let answer = status();
    const thread = { ...base, worktree_v1: worktree } as Thread;
    const ui = await mount(<Panel />, (s) => s.applySnapshot({ thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }),
      (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : m === "thread/worktree/status" ? answer : { ok: true }));
    const notice = () => ui.el.querySelector<HTMLButtonElement>(".dk-notice");
    expect(notice()!.textContent).toBe("Worktree conflict: a.ts also changed in your checkout");
    // The collapsed panel read the status once; opening the block reads it there, never two at a time.
    expect(ui.calls.filter((c) => c.method === "thread/worktree/status")).toHaveLength(1);
    answer = status({ conflicts: [], blocked: ["src/b.ts was changed in the checkout too"] });
    await act(async () => notice()!.click());
    expect(ui.el.querySelector('.dk-ps[aria-label="Environment"] .dk-ps-head')!.getAttribute("aria-expanded")).toBe("true");
    expect(ui.el.querySelector('[role="group"][aria-label="Worktree"]')).not.toBeNull();
    expect(ui.calls.filter((c) => c.method === "thread/worktree/status")).toHaveLength(2);
    // The open block reports what it read, so the notice follows it.
    expect(notice()!.textContent).toBe("Worktree can't apply: src/b.ts was changed in the checkout too");
    act(() => root?.unmount());
    const clean = await mount(<Panel />, (s) => s.applySnapshot({ thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }),
      (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : m === "thread/worktree/status" ? status({ conflicts: [] }) : { ok: true }));
    expect(clean.el.querySelector(".dk-notice")).toBeNull();
  });

  it("the context ring's focus opens Session details at Context without remembering it", async () => {
    const ui = await mount(<Panel contextFocus={1} />, (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(groupHead(ui.el).getAttribute("aria-expanded")).toBe("true");
    const ctx = ui.el.querySelector<HTMLButtonElement>('.dk-ps[aria-label="Context"] .dk-ps-head')!;
    expect(ctx.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(ctx);
    expect(localStorage.getItem("apollo.activitySections")).toBeNull();
  });

  it("Nested sessions lists every live agent plus the five newest, and counts the rest behind Show N more", async () => {
    const min = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, 60 - m)).toISOString();
    // Ten agents, newest first k0…k9: k7 runs, k8 failed unseen, k9 is idle but its own agent waits on the owner.
    const kids = Array.from({ length: 10 }, (_, i) => t(`k${i}`, { lineageKind: "subagent", parentThreadId: "t1", updatedAt: min(i) }));
    kids[7] = { ...kids[7]!, status: "running" };
    kids[8] = { ...kids[8]!, status: "error" };
    const deep = t("deep", { lineageKind: "subagent", parentThreadId: "k9", status: "waiting_approval", updatedAt: min(30) });
    const ui = await mount(<Panel />, (s) => {
      s.setThreads([base, ...kids, deep]);
      s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
      s.patch({ activity: { k8: { threadId: "k8", status: "error", replySeq: 2, readSeq: 1 } } as never });
    }, (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    const shown = () => [...ui.el.querySelectorAll('[aria-label="Nested sessions"] .dk-out')].map((b) => [b.querySelector(".t")!.textContent, b.querySelector(".session-dot")?.getAttribute("aria-label") ?? null]);
    expect(NESTED_SHOWN).toBe(5);
    expect(shown()).toEqual([["k0", null], ["k1", null], ["k2", null], ["k3", null], ["k4", null], ["k7", "Running"], ["k8", "Failed, not seen yet"], ["k9", "Needs you"]]);
    expect(ui.el.querySelectorAll('[aria-label="Nested sessions"] .dk-out.live')).toHaveLength(3);
    const more = ui.el.querySelector<HTMLButtonElement>('[aria-label="Nested sessions"] .dk-more')!;
    expect(more.textContent).toBe("Show 2 more");
    await act(async () => more.click());
    expect(shown().map(([k]) => k)).toEqual(["k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9"]);
    expect(more.textContent).toBe("Show less");
  });

  it("Nested sessions shows no Show more when nothing is hidden", async () => {
    const kids = Array.from({ length: NESTED_SHOWN }, (_, i) => t(`k${i}`, { lineageKind: "subagent", parentThreadId: "t1" }));
    const ui = await mount(<Panel />, (s) => {
      s.setThreads([base, ...kids]);
      s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    }, (m) => (m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true }));
    expect(ui.el.querySelectorAll('[aria-label="Nested sessions"] .dk-out')).toHaveLength(NESTED_SHOWN);
    expect(ui.el.querySelector('[aria-label="Nested sessions"] .dk-more')).toBeNull();
  });

  it("Connectors lists MCP servers, the plugins you added (on or off) and any failing plugin; what comes with Apollo stays in Settings", async () => {
    const plugin = (id: string, over: Record<string, unknown> = {}) => ({ id, version: "1", state: "active", error: null, panels: [], permissions: [], settingsSchema: null, ...over });
    const settingsAsked: (string | undefined)[] = [];
    const store = new Store();
    store.patch({ connState: "open", connections: [{ id: "local", kind: "local", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
    store.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    const call = (async (m: string) => (m === "settings/get" ? {
      mcpServers: [{ name: "fal", transport: "stdio", state: "ready", error: null }],
      plugins: [
        plugin("model-ollama", { builtin: true, origin_v1: "core", title: "Ollama" }),
        plugin("model-litellm", { builtin: true, origin_v1: "core", state: "error", error: "bad key", title: "LiteLLM" }),
        plugin("git-workspaces", { origin_v1: "bundled", title: "Git workspaces" }),
        plugin("agent-tools", { origin_v1: "bundled", title: "Agent tools" }),
        plugin("phone-call", { origin_v1: "bundled", state: "disabled", title: "Phone calls" }),
        plugin("roblox-studio", { origin_v1: "owner", title: "Roblox Studio" }),
        plugin("my-notes", { origin_v1: "owner", state: "disabled", title: "My notes" }),
      ],
    } : {})) as unknown as Call;
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<AppContext value={{ call, store, openSettings: (s) => void settingsAsked.push(s) }}><Panel /></AppContext>));
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-details-head")!.click());
    const head = [...el.querySelectorAll<HTMLButtonElement>(".dk-ps-head")].find((h) => h.firstChild!.textContent === "Connectors")!;
    expect(head.querySelector(".dk-ps-val")!.textContent).toBe("2 connected · 1 failed");
    await act(async () => head.click());
    const rows = [...el.querySelectorAll('.dk-ps[aria-label="Connectors"] .dk-kv')];
    expect(rows.map((r) => r.firstElementChild!.textContent)).toEqual(["fal", "LiteLLM", "Roblox Studio", "My notes"]);
    // The owner's switched-off plugin stays, marked Off.
    expect(rows[3]!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Off");
    expect(rows[3]!.textContent).toBe("My notesOff");
    const note = el.querySelector('.dk-ps[aria-label="Connectors"] .dk-empty')!;
    expect(note.textContent).toBe("4 plugins that come with Apollo not shown. All plugins");
    await act(async () => note.querySelector("button")!.click());
    expect(settingsAsked).toEqual(["plugins"]);
    expect(shownConnector({ state: "disabled", origin_v1: "owner" })).toBe(true);
    expect(shownConnector({ state: "active", origin_v1: "bundled" })).toBe(false);
    expect(shownConnector({ state: "error", origin_v1: "bundled" })).toBe(true);
  });

  it("Connectors on an older core (no origin_v1): built-in and switched-off plugins stay in Settings", async () => {
    const plugin = (id: string, over: Record<string, unknown> = {}) => ({ id, version: "1", state: "active", error: null, panels: [], permissions: [], settingsSchema: null, ...over });
    const settingsAsked: (string | undefined)[] = [];
    const store = new Store();
    store.patch({ connState: "open", connections: [{ id: "local", kind: "local", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
    store.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    const call = (async (m: string) => (m === "settings/get" ? {
      mcpServers: [{ name: "fal", transport: "stdio", state: "ready", error: null }],
      plugins: [plugin("model-ollama", { builtin: true, title: "Ollama" }), plugin("model-litellm", { builtin: true, state: "error", error: "bad key", title: "LiteLLM" }), plugin("model-anthropic", { builtin: true, state: "disabled" }), plugin("git-workspaces", { title: "Git workspaces" }), plugin("phone-call", { state: "disabled", title: "Phone calls" })],
    } : {})) as unknown as Call;
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<AppContext value={{ call, store, openSettings: (s) => void settingsAsked.push(s) }}><Panel /></AppContext>));
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-details-head")!.click());
    const head = [...el.querySelectorAll<HTMLButtonElement>(".dk-ps-head")].find((h) => h.firstChild!.textContent === "Connectors")!;
    expect(head.querySelector(".dk-ps-val")!.textContent).toBe("2 connected · 1 failed");
    await act(async () => head.click());
    const rows = [...el.querySelectorAll('.dk-ps[aria-label="Connectors"] .dk-kv > span:first-child')].map((n) => n.textContent);
    expect(rows).toEqual(["fal", "LiteLLM", "Git workspaces"]);
    const note = el.querySelector('.dk-ps[aria-label="Connectors"] .dk-empty')!;
    expect(note.textContent).toBe("3 built-in or switched-off plugins not shown. All plugins");
    await act(async () => note.querySelector("button")!.click());
    expect(settingsAsked).toEqual(["plugins"]);
  });

  it("Compact now asks first, then compacts, and says so when it fails", async () => {
    const ui = await mount(<Panel />, (s) => s.applySnapshot({ thread: base, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 }), (m) => {
      if (m === "thread/compact") throw new Error("nothing to compact");
      return m === "settings/get" ? { mcpServers: [], plugins: [] } : { ok: true };
    });
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".dk-details-head")!.click());
    await act(async () => ui.el.querySelector<HTMLButtonElement>('.dk-ps[aria-label="Context"] .dk-ps-head')!.click());
    await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Compact now")!.click());
    expect(ui.calls.some((c) => c.method === "thread/compact")).toBe(false);
    expect(ui.el.textContent).toContain("Summarize older context?");
    await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Compact")!.click());
    expect(ui.calls.filter((c) => c.method === "thread/compact")).toEqual([{ method: "thread/compact", params: { threadId: "t1" } }]);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Compact failed: nothing to compact");
  });
});

describe("composer chin", () => {
  it("offers Fast only for a model the catalog also offers as a fast variant, and switches between the two", () => {
    const models = [{ id: "c/composer[fast=true]", provider: "c", contextWindow: null }, { id: "c/composer", provider: "c", contextWindow: null }, { id: "c/other", provider: "c", contextWindow: null }];
    expect(fastPair(models, "c/composer")).toEqual({ on: false, other: "c/composer[fast=true]" });
    expect(fastPair(models, "c/composer[fast=true]")).toEqual({ on: true, other: "c/composer" });
    expect(fastPair(models, "c/other")).toBeNull();
  });
});

describe("dictation wiring", () => {
  it("joins heard words to what was typed with one space", () => {
    expect(joinDictated("", "hello there")).toBe("hello there");
    expect(joinDictated("fix this ", " and that")).toBe("fix this and that");
    expect(joinDictated("keep", "   ")).toBe("keep");
  });

  it("shows partial words live in italics, keeps the final text to edit, and draws the waveform while listening", async () => {
    const ui = await mount(<Composer thread={base} />);
    const area = () => ui.el.querySelector("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), "Fix"); area().dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { fake.state = "listening"; fake.level = 0.6; fake.rerender(); });
    await act(async () => fake.options!.onPartial("the mic"));
    expect(area().value).toBe("Fix the mic");
    expect(area().readOnly).toBe(true);
    expect(ui.el.querySelector(".kw-field.dictating")).not.toBeNull();
    expect(ui.el.querySelector(".dk-box.rec")).not.toBeNull();
    expect(ui.el.querySelector('.dk-chin-left .dk-wave[aria-label="Listening"]')).not.toBeNull();
    expect(ui.el.querySelectorAll(".dk-wave i")).toHaveLength(24);
    await act(async () => { fake.state = "idle"; fake.options!.onEnd("the mic button", "final"); });
    expect(area().value).toBe("Fix the mic button");
    expect(area().readOnly).toBe(false);
    expect(ui.el.querySelector(".dk-wave")).toBeNull();
    // Nothing heard, or a canceled take: the box keeps what was typed.
    await act(async () => fake.options!.onEnd(null, "canceled"));
    expect(area().value).toBe("Fix the mic button");
  });

  it("Ctrl+Space held starts hold-to-talk and its release stops it; Esc cancels without stopping the run", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const ui = await mount(<Composer thread={{ ...base, status: "running" }} />);
    const escSeen = vi.fn();
    window.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented) escSeen(); });
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", ctrlKey: true, bubbles: true, cancelable: true })));
    expect(fake.calls).toEqual(["start:hold"]);
    // Key repeat while held does not start again.
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", ctrlKey: true, repeat: true, bubbles: true, cancelable: true })));
    now += 800;
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keyup", { code: "Space", key: " ", bubbles: true })));
    expect(fake.calls).toEqual(["start:hold", "stop"]);
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(fake.calls).toEqual(["start:hold", "stop", "cancel"]);
    vi.restoreAllMocks();
    expect(escSeen).not.toHaveBeenCalled();
    expect(ui.el.querySelector(".dk-dict-note")!.textContent).toBe("Dictation canceled");
    expect(ui.calls.some((c) => c.method === "thread/abort")).toBe(false);
  });

  it("an unavailable mic is disabled and says why; a failed take shows its reason in the chin", async () => {
    fake.state = "unavailable";
    fake.error = "Dictation isn't set up yet.";
    const ui = await mount(<Composer thread={base} />);
    const mic = ui.el.querySelector<HTMLButtonElement>(".mic-button")!;
    expect(mic.disabled).toBe(true);
    expect(mic.title).toBe("Dictation isn't set up yet.");
    await act(async () => { fake.state = "idle"; fake.error = "The microphone is busy."; fake.rerender(); });
    expect(ui.el.querySelector(".dk-dict-note")!.textContent).toBe("The microphone is busy.");
  });
});
