// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { SOURCE_REPO_KEY, SourceControlTab, type SourceOverview } from "../views/SourceControl";
import { ViewSwitch, WorkSubbar } from "../views/TrajectoryLedger";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers(); });

const thread: Thread = { id: "t", title: "Pompeii", projectRoot: "D:/Projects/Pompeii", projectLabel: "Pompeii", connectionId: "pc", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-11-11T07:00:00Z", updatedAt: "2026-11-11T07:00:00Z" } as Thread;
const overview: SourceOverview = {
  repo: true, root: "D:/Projects/Pompeii", branch: "main",
  head: { sha: "2b2eadd0000000000000000000000000000000ab", subject: "added cards", when: new Date(Date.now() - 12 * 86_400_000).toISOString() },
  upstream: { name: "origin/main", ahead: 0, behind: 0 },
  files: [
    { path: "src/server/Core/ArrestManager/ArrestModule.luau", status: "modified", staged: false, unstaged: true, additions: 4, deletions: 1 },
    { path: "src/private/Webhooks.luau", status: "modified", staged: true, unstaged: false, additions: 1, deletions: 1 },
    { path: "CREDITS.md", status: "untracked", staged: false, unstaged: true, additions: 0, deletions: 0 },
  ],
  worktrees: [{ path: "D:/Projects/Pompeii", branch: "main", head: "2b2eadd", main: true, locked: false }, { path: "D:/Projects/Pompeii-wt/legion", branch: "agent/legion", head: "c0ffee1", main: false, locked: false }],
  base: "main",
  branches: [
    { name: "agent/legion", head: "c0ffee1", subject: "legion about-face", when: new Date().toISOString(), ahead: 3, behind: 0, worktree: "D:/Projects/Pompeii-wt/legion", current: false },
    { name: "main", head: "2b2eadd", subject: "added cards", when: new Date().toISOString(), ahead: 0, behind: 0, worktree: "D:/Projects/Pompeii", current: true },
  ],
  truncated: false,
};

async function mount(call: Call) {
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><SourceControlTab thread={thread} /></AppContext>));
  await act(async () => { await Promise.resolve(); });
  return el;
}
const buttons = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === text);

it("shows the branch, the working tree in staged / changes / untracked groups, every worktree and every branch against the base", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return method.endsWith("/overview") ? overview : { diff: "", files: [] }; }) as Call;
  const el = await mount(call);
  expect(calls[0]).toEqual({ method: "plugin/git-workspaces/source/overview", params: { connectionId: "pc", projectRoot: "D:/Projects/Pompeii" } });
  expect(el.querySelector(".source-branch")!.textContent).toContain("main");
  expect(el.querySelector(".source-branch")!.textContent).toContain("in sync");
  expect(el.querySelector(".source-branch")!.textContent).toContain("2b2eadd added cards");
  const groupText = (name: string) => el.querySelector(`[aria-label="${name}"]`)!.textContent;
  expect(groupText("Staged")).toContain("src/private/Webhooks.luau");
  expect(groupText("Changes")).toContain("ArrestModule.luau");
  expect(groupText("Changes")).toContain("+4");
  expect(groupText("Untracked")).toContain("CREDITS.md");
  expect(groupText("Worktrees")).toContain("../Pompeii-wt/legion");
  expect(groupText("Worktrees")).toContain("agent/legion");
  expect(groupText("Branches")).toContain("compared with main");
  const legion = [...el.querySelectorAll(".source-branch-row")].find((r) => r.textContent?.includes("agent/legion"))!;
  expect(legion.classList.contains("is-agent")).toBe(true);
  expect(legion.textContent).toContain("+3");
  expect(el.textContent).toContain("Commits and pushes stay with the chat");
});

it("stages, unstages and discards through the plugin, and discard asks first", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return method.endsWith("/overview") ? overview : { action: "ok" }; }) as Call;
  const el = await mount(call);
  await act(async () => buttons(el, "Stage")[0]!.click());
  expect(calls.find((c) => c.method === "plugin/git-workspaces/source/stage")?.params).toEqual({ connectionId: "pc", projectRoot: "D:/Projects/Pompeii", action: "stage", paths: ["src/server/Core/ArrestManager/ArrestModule.luau"] });
  expect(calls.filter((c) => c.method.endsWith("/overview")).length).toBe(2); // refreshed after the action
  await act(async () => buttons(el, "Unstage")[0]!.click());
  expect(calls.at(-2)?.params).toEqual({ connectionId: "pc", projectRoot: "D:/Projects/Pompeii", action: "unstage", paths: ["src/private/Webhooks.luau"] });
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
  const before = calls.length;
  await act(async () => buttons(el, "Discard")[1]!.click());
  expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("Discard changes to CREDITS.md?"));
  expect(calls.length).toBe(before);
  confirmSpy.mockReturnValue(true);
  await act(async () => buttons(el, "Discard")[1]!.click());
  expect(calls.find((c) => c.method.endsWith("/stage") && (c.params as { action: string }).action === "discard")?.params).toEqual({ connectionId: "pc", projectRoot: "D:/Projects/Pompeii", action: "discard", paths: ["CREDITS.md"] });
});

it("opens a file's diff and a branch's diff against the base on request, and reports a failed action", async () => {
  const call = (async (method: string, params: Record<string, unknown>) => {
    if (method.endsWith("/overview")) return overview;
    if (method.endsWith("/diff")) return params.branch ? { diff: "diff --git a/legion.luau b/legion.luau\n+about face", files: [{ path: "legion.luau", additions: 1, deletions: 0 }] } : { diff: `diff --git a/${params.path} b/${params.path}\n+arrested${params.staged === true ? " staged" : ""}`, files: [] };
    throw new Error("index.lock exists");
  }) as Call;
  const el = await mount(call);
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".source-file-main")].find((b) => b.textContent?.includes("Webhooks"))!.click());
  await act(async () => { await Promise.resolve(); });
  expect(el.querySelector(".source-diff")!.textContent).toContain("src/private/Webhooks.luau (staged)");
  expect(el.querySelector(".source-diff .diff")!.textContent).toContain("+arrested staged");
  await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".source-file-main")].find((b) => b.textContent?.includes("agent/legion"))!.click());
  await act(async () => { await Promise.resolve(); });
  expect(el.querySelector(".source-diff")!.textContent).toContain("main…agent/legion");
  expect(el.querySelector(".source-diff")!.textContent).toContain("1 file: legion.luau");
  expect(el.querySelector(".source-diff .diff")!.textContent).toContain("+about face");
  expect(([...el.querySelectorAll<HTMLButtonElement>(".source-file-main")].find((b) => b.textContent?.startsWith("main"))!).disabled).toBe(true);
  await act(async () => buttons(el, "Stage")[0]!.click());
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("Stage failed: index.lock exists");
});

it("the Source tab is offered under Work for every chat, after Redzone", () => {
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  act(() => root!.render(<ViewSwitch tab="chat" onTab={() => {}} redzone />));
  expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Chat", "Work"]);
  act(() => root!.render(<WorkSubbar tab="source" onTab={() => {}} redzone />));
  expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Subagents", "Trajectory", "Redzone", "Source"]);
  act(() => root!.render(<WorkSubbar tab="source" onTab={() => {}} />));
  expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Subagents", "Trajectory", "Source"]);
});

it("a chat without a project shows a repository chosen in the tab, remembered per chat on this device", async () => {
  localStorage.setItem(SOURCE_REPO_KEY, JSON.stringify({ p: { connectionId: "mac", projectRoot: "/Users/alex/Workspace/thing", label: "thing" } }));
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return method.endsWith("/overview") ? { ...overview, root: "/Users/alex/Workspace/thing" } : { diff: "", files: [] }; }) as Call;
  const store = new Store();
  store.patch({ connections: [{ id: "mac", kind: "local", name: "This computer", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  const plain = { ...thread, id: "p", projectRoot: null, projectLabel: null } as Thread;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><SourceControlTab thread={plain} /></AppContext>));
  await act(async () => { await Promise.resolve(); });
  expect(calls[0]).toEqual({ method: "plugin/git-workspaces/source/overview", params: { connectionId: "mac", projectRoot: "/Users/alex/Workspace/thing" } });
  expect(el.querySelector(".source-root")!.textContent).toContain("/Users/alex/Workspace/thing on This computer · chosen here");
  localStorage.removeItem(SOURCE_REPO_KEY);
  const el2 = document.createElement("div"); document.body.append(el2); const r2 = createRoot(el2);
  await act(async () => r2.render(<AppContext value={{ call, store, openSettings: () => {} }}><SourceControlTab thread={{ ...plain, id: "q" } as Thread} /></AppContext>));
  expect(el2.textContent).toContain("Choose repository");
  act(() => r2.unmount());
});
