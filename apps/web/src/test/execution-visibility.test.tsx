// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ModelInfo, ModelRequestItem, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { Store } from "../client/store";
import { ToolCard, ToolGroup } from "../views/ToolCard";
import { toEntries } from "../views/Trajectory";
import { FallbackEditor } from "../views/FallbackEditor";
import { Composer } from "../views/Composer";
import { StatusLine } from "../views/StatusLine";
import { NewChat } from "../views/NewChat";
import { ActivityPanel } from "../views/desk/ActivityPanel";
import { useStore } from "../client/store";
import { useApp } from "../context";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; root = null; localStorage.clear(); });

/** The activity panel, where request details and the fallback editor live (Session details → Context → Request details). */
function Panel({ id }: { id: string }) {
  const { store } = useApp();
  const view = useStore(store, (s) => s.threads[id]);
  return view ? <ActivityPanel view={view} branch={null} onReview={null} review={false} onArtifact={null} artifacts={null} tab="chat" onTab={null} redzone={false} terminal={null} onClose={() => {}} /> : null;
}
const withThread = (t: Thread) => (s: Store) => s.applySnapshot({ thread: t, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], seq: 1 });
/** Opens Session details, then its Context section; the request details stay behind their own toggle. */
async function openContext(ui: { el: HTMLElement; click: (sel: string) => Promise<void> }) {
  await ui.click(".dk-details-head");
  await ui.click('.dk-ps[aria-label="Context"] .dk-ps-head');
}
/** Picks a thinking level from the chin's Effort chip. */
async function pickEffort(ui: { el: HTMLElement }, label: string) {
  await act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label^="Effort: "]')!.click());
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>('.dk-menu [role="menuitemradio"]')].find((b) => b.querySelector(".dk-mi-l")!.textContent === label)!.click());
}
const effortChip = (el: HTMLElement) => el.querySelector('button[aria-label^="Effort: "]')!.textContent;
const thread: Thread = { id: "visibility", title: "Work", model: "primary/model", thinking: "high", projectRoot: null, projectLabel: null, connectionId: "local", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-01", usage: null };
const models: ModelInfo[] = [
  { id: "primary/model", provider: "primary", displayName: "Primary model", contextWindow: 200_000, thinkingLevels: ["low", "high"] },
  { id: "opaque-id", provider: "codex", displayName: "Fallback model", contextWindow: 400_000, thinkingLevels: ["low", "medium", "high"] },
  ...Array.from({ length: 5 }, (_, i) => ({ id: `route/model-${i}`, provider: "route", contextWindow: null })),
];
const tool = (over: Partial<ToolCallItem> = {}): ToolCallItem => ({ id: "tool", threadId: thread.id, turnId: "turn", kind: "tool_call", createdAt: "2026-01-01", toolCallId: "call", name: "read_file", title: "Read source", tier: "read", status: "in_progress", input: { path: "/project/src/file.ts", offset: 40, limit: 3 }, content: [], locations: ["/project/src/file.ts"], output: null, error: null, startedAt: "2026-01-01", endedAt: null, ...over });
async function mount(node: ReactNode, answer: (m: string, p: unknown) => unknown = () => ({ ok: true }), setup?: (s: Store) => void) {
  const store = new Store();
  store.patch({ models, defaultModel: "primary/model", connState: "open", connections: [{ id: "local", name: "Local Mac", kind: "local", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  setup?.(store);
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return answer(method, params); }) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const render = async (n: ReactNode) => { await act(async () => root!.render(<AppContext value={{ store, call, openSettings: () => {} }}>{n}</AppContext>)); };
  await render(node);
  const click = async (selector: string) => { await act(async () => el.querySelector<HTMLButtonElement>(selector)!.click()); };
  return { el, store, calls, render, click };
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text)!;
async function clickButton(el: HTMLElement, text: string) { await act(async () => button(el, text).click()); }
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("expands real active tools, compacts completion and retains manual history expansion across updates", async () => {
  const ui = await mount(<ToolCard item={tool()} />);
  expect(ui.el.querySelector(".tool-body")).not.toBeNull();
  expect(ui.el.querySelector(".tool-live")!.textContent).toBe("LIVE");
  expect(ui.el.querySelector(".tool-title")!.textContent).toContain("project/src/file.ts");
  const done = tool({ status: "completed", output: "    40\tconst a = 1;\n    41\tconst b = 2;" });
  await ui.render(<ToolCard item={done} />);
  expect(ui.el.querySelector(".tool-body")).toBeNull();
  await ui.click(".tool-line");
  expect(ui.el.querySelector(".numbered-file")!.textContent).toContain("40\tconst a = 1");
  await ui.render(<ToolCard item={{ ...done }} />);
  expect(ui.el.querySelector(".tool-body")).not.toBeNull();
  await ui.click(".tool-line");
  await ui.render(<ToolCard item={{ ...done, endedAt: "2026-01-01T00:01:00Z" }} />);
  expect(ui.el.querySelector(".tool-body")).toBeNull();
});

it("keeps live groups open without opening completed children, and preserves failures, diffs and denied tools", async () => {
  const done = tool({ id: "edit", status: "completed", name: "edit_file", input: {}, content: [{ type: "diff", path: "/project/src/file.ts", oldText: "old\nkept", newText: "new\nkept" }] });
  const failed = tool({ id: "failed", status: "failed", error: "Permission failed" });
  const denied = tool({ id: "denied", status: "denied", error: "Owner declined" });
  const ui = await mount(<ToolGroup items={[done, failed, denied, tool()]} />);
  expect(ui.el.querySelector(".group-body")).not.toBeNull();
  expect(ui.el.querySelectorAll(".tool-body")).toHaveLength(1);
  expect(ui.el.textContent).toContain("+1−1");
  expect(ui.el.textContent).toContain("Permission failed");
  expect(ui.el.textContent).toContain("Owner declined");
  await ui.render(<ToolGroup items={[done, failed, denied, tool({ status: "completed" })]} />);
  expect(ui.el.querySelector(".group-body")).toBeNull();
  await ui.click(".group-line");
  expect(ui.el.querySelectorAll(".tool-card")).toHaveLength(4);
  await ui.render(<ToolGroup items={[done, failed, denied]} />);
  expect(ui.el.querySelector(".group-body")).not.toBeNull();
});

it("preserves completed tool history in ordinary Chat and keeps explicit verbose expansion", async () => {
  const done = tool({ status: "completed", output: "x".repeat(10000) });
  expect(toEntries([done], "normal", new Set())).toHaveLength(1);
  const ui = await mount(<ToolCard item={done} expanded />);
  expect(ui.el.querySelector("pre")!.textContent!.length).toBeLessThan(10000);
  expect(ui.el.textContent).toContain("Show full output");
  await clickButton(ui.el, "Show full output (1 lines)");
  expect(ui.el.textContent).toContain("x".repeat(10000));
});

it("keeps fallback drafts unsaved on server rejection, searches full IDs and supports effort and reordering", async () => {
  let fail = true;
  const saved: unknown[] = [];
  const save = async (v: unknown) => { saved.push(v); if (fail) throw new Error("server rejected route"); };
  const ui = await mount(<FallbackEditor value={[]} save={save} />);
  await ui.click(".fallback-trigger");
  expect(ui.el.textContent).toContain("No fallback models");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>('input[aria-label="Search fallback model"]')!, "opaque");
  await ui.click('[role="option"]');
  const select = ui.el.querySelector<HTMLSelectElement>('select[aria-label="Effort for fallback 1"]')!;
  expect([...select.options].map(o => o.value)).toEqual(["auto", "low", "medium", "high"]);
  await act(async () => { select.value = "medium"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await clickButton(ui.el, "Add fallback");
  await ui.click('[role="option"]');
  await ui.click('[aria-label="Move fallback 2 up"]');
  await clickButton(ui.el, "Save fallbacks");
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("server rejected route");
  expect(ui.el.querySelector(".fallback-trigger")!.textContent).toBe("Configure fallback models");
  expect(saved[0]).toEqual([{ model: "primary/model" }, { model: "opaque-id", thinking: "medium" }]);
  fail = false;
  await clickButton(ui.el, "Save fallbacks");
  expect(ui.el.querySelector(".fallback-editor")).toBeNull();
});

it("caps fallbacks at five and removal enables another explicit choice", async () => {
  const ui = await mount(<FallbackEditor value={models.slice(0, 5).map(m => ({ model: m.id }))} save={async () => {}} />);
  await ui.click(".fallback-trigger");
  expect(button(ui.el, "Add fallback").disabled).toBe(true);
  await ui.click('[aria-label="Remove fallback 2"]');
  expect(button(ui.el, "Add fallback").disabled).toBe(false);
});

it("Shift+Tab cycles the permission mode from the main composer textarea, ignoring IME, repeats and other fields", async () => {
  const ui = await mount(<Composer thread={thread} />);
  const area = ui.el.querySelector("textarea")!;
  const key = async (target: Element, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Tab", shiftKey: true, ...init });
    await act(async () => { target.dispatchEvent(e); });
    return e;
  };
  expect((await key(area)).defaultPrevented).toBe(true);
  // Accept edits (normal, low) → Plan mode, which keeps the access level for later.
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: thread.id, mode: "plan" } });
  const before = ui.calls.length;
  expect((await key(area, { repeat: true })).defaultPrevented).toBe(false);
  expect((await key(area, { isComposing: true })).defaultPrevented).toBe(false);
  await ui.click('[aria-label="Model"]');
  const search = ui.el.querySelector(".picker-search")!;
  expect((await key(search)).defaultPrevented).toBe(false);
  expect(ui.calls).toHaveLength(before);
});

it("uses request model/effort and catalog provider identity during fallback, with next-turn settings and unknown occupancy", async () => {
  const running = { ...thread, status: "running" as const };
  const turn: Turn = { id: "turn", threadId: thread.id, index: 0, status: "running", startedAt: "2026-01-01", endedAt: null, error: null };
  const request: ModelRequestItem = { id: "request", threadId: thread.id, turnId: turn.id, kind: "model_request", model: "opaque-id", thinking: "medium", createdAt: "2026-01-01", startedAt: "2026-01-01", endedAt: null, firstTokenAt: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCalls: 0, error: null };
  const ui = await mount(<StatusLine thread={running} />, m => m === "plugin/codex-agent/auth/status" ? { phase: "connected", account: { label: "owner@example.test", plan: "pro" } } : { ok: true }, s => {
    s.applySnapshot({ thread: running, turns: [turn], items: [request, tool()], pendingApprovals: [], pendingQuestions: [], seq: 1 });
  });
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-model")!.textContent).toBe("[Medium] Fallback model");
  expect(ui.el.querySelector(".seg-ran")).toBeNull();
  expect(ui.el.querySelector(".status-summary")!.textContent).not.toMatch(/Running|Provider default|Medium/);
  expect(ui.el.querySelector(".seg-next")).toBeNull();
  expect(ui.el.querySelector(".seg-provider")!.textContent).toBe("codex · owner@example.test · pro");
  expect(ui.el.querySelector(".seg-stats")!.textContent).toBe("Context unknown · 400K capacity");
  expect(ui.el.querySelector(".meter")).toBeNull();
  expect(ui.el.querySelector(".seg-activity")!.textContent).toContain("1 tool running");
  expect(ui.calls.some(c => c.method === "plugin/codex-agent/auth/status")).toBe(true);
});

it("does not claim a subscription or active model before measurement, and preserves full paths", async () => {
  const path = "/very/long/project/path/".repeat(8);
  const project = { ...thread, projectRoot: path, status: "running" as const };
  const ui = await mount(<StatusLine thread={project} />, m => m === "thread/workspace" ? { repositoryRoot: "/repo", worktreePath: path, branch: "feature/very-long-branch", staged: 0, unstaged: 0, untracked: 0, pr: null } : { ok: true });
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-model")!.textContent).toContain("Model unknown");
  expect(ui.el.querySelector(".seg-stats")!.textContent).toBe("Context unknown");
  expect(ui.el.querySelector(".seg-provider")!.textContent).toContain("billing unknown");
  expect(ui.el.querySelector(".seg-path")!.textContent).toBe(path);
  expect(ui.el.querySelector(".seg-worktree")!.textContent).toBe(path);
  expect(ui.el.querySelector(".status-field-worktree dt")!.textContent).toBe("Worktree");
});

it("sends the explicit fallback draft when creating a new chat", async () => {
  const ui = await mount(<NewChat onOpen={() => {}} />, m => m === "thread/create" ? { thread: { ...thread, fallbackChain_v1: [{ model: "opaque-id" }] } } : { ok: true });
  // Fallback models live in the model picker: its row opens the same editor in the sheet.
  await ui.click("button.run-chip");
  await ui.click(".sheet-fallback-row");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "opaque");
  await ui.click('[role="option"]');
  await clickButton(ui.el, "Save fallbacks");
  await type(ui.el.querySelector("textarea")!, "Work on this");
  await ui.click('[aria-label="Start chat"]');
  expect(ui.calls.find(c => c.method === "thread/create")?.params).toMatchObject({ fallbackChain_v1: [{ model: "opaque-id" }] });
});


it("previews the actual edit with its original line numbers when a change is deep in a file", async () => {
  const prefix = Array.from({ length: 100 }, (_, i) => `unchanged ${i}`).join("\n");
  const ui = await mount(<ToolCard expanded item={tool({ status: "completed", content: [{ type: "diff", path: "/file.ts", oldText: `${prefix}\nold`, newText: `${prefix}\nnew` }] })} />);
  expect(ui.el.querySelector(".numbered-diff")!.textContent).toContain("old");
  expect(ui.el.querySelector(".numbered-diff")!.textContent).toContain("new");
  expect(ui.el.querySelector(".numbered-diff")!.textContent).toContain("101");
  expect(ui.el.querySelectorAll(".numbered-diff > div").length).toBeLessThan(32);
  expect(ui.el.textContent).toContain("+1−1");
});

it("uses the existing-chat update RPC and leaves the saved chain unchanged on rejection", async () => {
  const ui = await mount(<Panel id={thread.id} />, method => { if (method === "thread/update") throw new Error("Route unavailable"); return { ok: true }; }, withThread(thread));
  await openContext(ui);
  await ui.click(".status-toggle");
  await ui.click(".fallback-trigger");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "opaque");
  await ui.click('[role="option"]');
  await clickButton(ui.el, "Save fallbacks");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: thread.id, fallbackChain_v1: [{ model: "opaque-id" }] } });
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("Route unavailable");
  expect(ui.el.querySelector(".fallback-trigger")!.textContent).toBe("Configure fallback models");
});

it("reports billing unknown when the real provider auth reply is unavailable or malformed", async () => {
  const ui = await mount(<StatusLine thread={{ ...thread, model: "opaque-id" }} />, () => ({ phase: "connected", account: { label: 42 } }));
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-provider")!.textContent).toBe("codex · billing unknown");
  expect(ui.calls).toContainEqual({ method: "plugin/codex-agent/auth/status", params: {} });
});


it("retains the actual fallback and its measured usage after completion", async () => {
  const request: ModelRequestItem = { id: "last", threadId: thread.id, turnId: "turn", kind: "model_request", model: "opaque-id", thinking: "medium", createdAt: "2026-01-01", startedAt: "2026-01-01", endedAt: "2026-01-01T00:00:01Z", firstTokenAt: null, inputTokens: 4000, outputTokens: 2, cacheReadTokens: 0, toolCalls: 0, error: null };
  const ui = await mount(<StatusLine thread={thread} />, () => ({ ok: true }), s => {
    s.applySnapshot({ thread, turns: [], items: [request], pendingApprovals: [], pendingQuestions: [], seq: 1 });
  });
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-model")!.textContent).toBe("[Medium] Fallback model");
  expect(ui.el.querySelector(".seg-model")!.getAttribute("title")).toContain("Last request");
  expect(ui.el.querySelector(".seg-stats")!.textContent).toContain("1.0%/400K");
  expect(ui.el.querySelector(".seg-ran")).toBeNull();
  expect(ui.el.querySelector(".status-summary")!.textContent).not.toMatch(/Last ran|Medium/);
});

it("keeps an existing fallback draft when an older server silently ignores the field", async () => {
  const ui = await mount(<Panel id={thread.id} />, m => m === "thread/update" ? { thread } : { ok: true }, withThread(thread));
  await openContext(ui);
  await ui.click(".status-toggle");
  await ui.click(".fallback-trigger");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "opaque");
  await ui.click('[role="option"]');
  await clickButton(ui.el, "Save fallbacks");
  expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("server did not confirm");
  expect(ui.el.querySelector(".fallback-editor")).not.toBeNull();
  expect(ui.el.querySelector(".fallback-list")!.textContent).toContain("Fallback model");
});

it("does not send without confirmed new-chat fallbacks and reuses its created thread on retry", async () => {
  let supports = false;
  const ui = await mount(<NewChat onOpen={() => {}} />, m => ["thread/create", "thread/update"].includes(m)
    ? { thread: { ...thread, ...(supports ? { fallbackChain_v1: [{ model: "opaque-id" }] } : {}) } } : { ok: true });
  // Fallback models live in the model picker: its row opens the same editor in the sheet.
  await ui.click("button.run-chip");
  await ui.click(".sheet-fallback-row");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "opaque");
  await ui.click('[role="option"]');
  await clickButton(ui.el, "Save fallbacks");
  await type(ui.el.querySelector("textarea")!, "Keep this draft");
  await ui.click('[aria-label="Start chat"]');
  expect(ui.calls.filter(c => c.method === "thread/prompt")).toHaveLength(0);
  expect(ui.el.textContent).toContain("server did not confirm");
  expect(ui.el.querySelector("textarea")!.value).toBe("Keep this draft");
  supports = true;
  await ui.click('[aria-label="Start chat"]');
  expect(ui.calls.filter(c => c.method === "thread/create")).toHaveLength(1);
  expect(ui.calls.filter(c => c.method === "thread/prompt")).toHaveLength(1);
});


it("lets disclosure buttons change live cards and resets to compact on completion", async () => {
  const ui = await mount(<ToolGroup items={[tool()]} />);
  await ui.click(".tool-card .tool-line");
  expect(ui.el.querySelector(".tool-body")).toBeNull();
  await ui.click(".tool-card .tool-line");
  expect(ui.el.querySelector(".tool-body")).not.toBeNull();
  await ui.click(".group-line");
  expect(ui.el.querySelector(".group-body")).toBeNull();
  await ui.click(".group-line");
  expect(ui.el.querySelector(".group-body")).not.toBeNull();
  await ui.render(<ToolGroup items={[tool({ status: "completed" })]} />);
  expect(ui.el.querySelector(".group-body")).toBeNull();
});


it("keeps account, raw commands and next settings out of the activity panel's request details until opened", async () => {
  const running = { ...thread, status: "running" as const };
  const active = { id: "turn", threadId: thread.id, index: 0, status: "running" as const, startedAt: "2026-01-01", endedAt: null, error: null };
  const command = "$ ls -al; grep -n -i private-source very-long-command";
  const ui = await mount(<Panel id={thread.id} />, () => ({ thread: running }), s => {
    s.applySnapshot({ thread: running, turns: [active], items: [tool({ name: "bash", title: command })], pendingApprovals: [], pendingQuestions: [], seq: 1 });
  });
  await openContext(ui);
  const footer = ui.el.querySelector(".status-line")!;
  expect(footer.textContent).not.toContain(command);
  expect(footer.textContent).not.toContain("Next:");
  expect(ui.el.querySelector<HTMLElement>(".status-details")!.hidden).toBe(true);
  expect(ui.el.querySelector(".seg-provider")).toBeNull();
  expect(ui.calls.some(c => c.method.endsWith("/auth/status"))).toBe(false);
  await ui.click(".status-toggle");
  expect(footer.textContent).toContain("1 tool running");
  expect(footer.textContent).not.toContain(command);
  expect(footer.textContent).toContain("Configure fallback models");
  await ui.click(".status-toggle");
  expect(ui.el.querySelector<HTMLElement>(".status-details")!.hidden).toBe(true);
});

it("does not present old unfinished tools as currently running after the turn ends", async () => {
  const ui = await mount(<StatusLine thread={thread} />, () => ({ ok: true }), s => {
    s.applySnapshot({ thread, turns: [], items: [tool()], pendingApprovals: [], pendingQuestions: [], seq: 1 });
  });
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-activity")).toBeNull();
});


it("retains unsaved fallback edits when status details are collapsed and reopened", async () => {
  const ui = await mount(<Panel id={thread.id} />, undefined, withThread(thread));
  await openContext(ui);
  await ui.click(".status-toggle");
  await ui.click(".fallback-trigger");
  await clickButton(ui.el, "Add fallback");
  await type(ui.el.querySelector<HTMLInputElement>(".picker-search")!, "opaque");
  await ui.click('[role="option"]');
  await ui.click(".status-toggle");
  expect(ui.el.querySelector<HTMLElement>(".status-details")!.hidden).toBe(true);
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".fallback-list")!.textContent).toContain("Fallback model");
});


it("uses a request's runtime context ahead of a stale catalog window", async () => {
  const record: ModelRequestItem = { id: "request", threadId: thread.id, turnId: "turn", kind: "model_request", model: "primary/model", thinking: "high", createdAt: "2026-01-01", startedAt: "2026-01-01", endedAt: "2026-01-01", firstTokenAt: null, inputTokens: 82840, outputTokens: 1, cacheReadTokens: 0, toolCalls: 0, error: null, contextWindow: 828400 };
  const ui = await mount(<StatusLine thread={thread} />, () => ({ ok: true }), s => s.applySnapshot({ thread, turns: [], items: [record], pendingApprovals: [], pendingQuestions: [], seq: 1 }));
  expect(ui.el.querySelector(".status-toggle")!.textContent).toBe("10%");
  await ui.click(".status-toggle");
  expect(ui.el.querySelector(".seg-stats")!.textContent).toBe("10.0%/828K");
});


it("advances one effort step per pick at once and coalesces the server updates", async () => {
  let release: (() => void) | null = null;
  const ui = await mount(<Composer thread={thread} />, (m) => m === "thread/update" && !release ? new Promise(ok => { release = () => ok({ ok: true }); }) : { ok: true });
  // high → auto → low → high, shown immediately while the first update is still on its way.
  await pickEffort(ui, "Auto");
  expect(effortChip(ui.el)).toBe("Auto");
  await pickEffort(ui, "Low");
  await pickEffort(ui, "High");
  expect(effortChip(ui.el)).toBe("High");
  expect(ui.calls.filter(c => c.method === "thread/update")).toEqual([{ method: "thread/update", params: { threadId: thread.id, thinking: "auto" } }]);
  await act(async () => { release!(); });
  expect(ui.calls.filter(c => c.method === "thread/update").map(c => (c.params as { thinking: string }).thinking)).toEqual(["auto", "high"]);
  expect(effortChip(ui.el)).toBe("High");
});

it("leaves the effort chip out for a model with no levels, and reverts a rejected pick with the reason", async () => {
  const unknown = { ...thread, model: "route/unlisted" };
  const ui = await mount(<Composer thread={unknown} />);
  expect(ui.el.querySelector('button[aria-label^="Effort: "]')).toBeNull();

  const rejecting = await mount(<Composer thread={thread} />, (m) => { if (m === "thread/update") throw new Error("effort not supported"); return { ok: true }; });
  await pickEffort(rejecting, "Low");
  expect(effortChip(rejecting.el)).toBe("High");
  expect(rejecting.el.textContent).toContain("effort not supported");
});

it("keeps request details and the fallback editor in the activity panel, not under the composer", async () => {
  const ui = await mount(<><Composer thread={thread} /><Panel id={thread.id} /></>, undefined, withThread(thread));
  const composer = ui.el.querySelector(".composer")!;
  expect(composer.querySelector(".status-line")).toBeNull();
  await openContext(ui);
  const footer = ui.el.querySelector(".dk-panel .status-line")!;
  await ui.click(".status-toggle");
  expect(footer.contains(ui.el.querySelector(".status-details"))).toBe(true);
  expect(footer.contains(ui.el.querySelector(".fallback-trigger"))).toBe(true);
});

it("saves the last locally selected effort before a prompt can start", async () => {
  let release: (() => void) | undefined;
  const ui = await mount(<Composer thread={thread} />, m => m === "thread/update" && !release ? new Promise(resolve => { release = () => resolve({ ok: true }); }) : { ok: true });
  const area = ui.el.querySelector<HTMLTextAreaElement>("textarea")!;
  await type(area, "check this");
  await pickEffort(ui, "Auto");
  await pickEffort(ui, "Low");
  await ui.click('[aria-label="Send"]');
  expect(ui.calls.some(c => c.method === "thread/prompt")).toBe(false);
  await act(async () => { release!(); });
  expect(ui.calls.filter(c => c.method === "thread/update" || c.method === "thread/prompt").map(c => c.method === "thread/update" ? (c.params as { thinking: string }).thinking : "prompt")).toEqual(["auto", "low", "prompt"]);
});

it("renders native command and diff views in ToolCard and keeps raw JSON behind the Raw toggle", async () => {
  const bashCall = tool({ id: "b1", name: "bash", title: "Run tests", status: "completed", input: { command: "npm test", timeoutMs: 30000 }, output: "all green" });
  const ui = await mount(<ToolCard item={bashCall} expanded />);
  expect(ui.el.querySelector(".embed-cmd-text")!.textContent).toContain("npm test");
  expect(ui.el.textContent).toContain("all green");
  expect(ui.el.querySelector(".tool-raw-block")).toBeNull();
  await ui.click(".tool-raw-toggle");
  expect(ui.el.querySelector(".tool-raw-block")!.textContent).toContain("timeoutMs");
});
