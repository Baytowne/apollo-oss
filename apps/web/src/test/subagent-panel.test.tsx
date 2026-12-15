// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Item, Thread, ThreadSnapshot, ToolCallItem, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { SubagentPanel } from "../views/RunPanels";
import { subagentActivity } from "../views/subagentActivity";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
beforeEach(() => { localStorage.clear(); localStorage.setItem("apollo.panel.subagents", "open"); });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const at = (n = 0) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const parent: Thread = { id: "parent", title: "Parent", projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "running", createdAt: at(), updatedAt: at(), usage: null };
const child = (n: number, status: Thread["status"] = "idle"): Thread => ({ ...parent, id: `child-${n}`, title: `Assignment ${n}`, parentThreadId: parent.id, lineageKind: "subagent", status, createdAt: at(n), updatedAt: at(n) });
const turn = (t: Thread, id = "turn"): Turn => ({ id, threadId: t.id, index: 0, status: t.status === "idle" ? "completed" : "running", startedAt: at(), endedAt: t.status === "idle" ? at(1) : null, error: null });
const task = (t: Thread, text = "Inspect the login regression and verify the fix", turnId = "turn"): Item => ({ kind: "user_message", id: "task", threadId: t.id, turnId, createdAt: at(), text });
const tool = (t: Thread, over: Partial<ToolCallItem> = {}): ToolCallItem => ({ kind: "tool_call", id: "tool", toolCallId: "call", threadId: t.id, turnId: "turn", createdAt: at(), name: "bash", title: "Run login tests", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: at(), endedAt: null, ...over });
const snapshot = (t: Thread, items: Item[] = [task(t)], turns: Turn[] = [turn(t)]): ThreadSnapshot => ({ thread: t, turns, items, pendingApprovals: [], pendingQuestions: [], seq: 1 });

async function mount(threads: Thread[], answer?: (method: string, params: { threadId: string }) => unknown) {
  const calls: { method: string; params: { threadId: string } }[] = [];
  const opened: string[] = [];
  const store = new Store();
  store.patch({ connState: "open" });
  store.setThreads([parent, ...threads]);
  const call = (async (method: string, params: { threadId: string }) => {
    calls.push({ method, params });
    if (answer) return answer(method, params);
    if (method === "subagents/list") return { threads: threads.filter((t) => t.parentThreadId === params.threadId) };
    const t = threads.find((t) => t.id === params.threadId);
    return t ? snapshot(t) : null;
  }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = async (t = parent) => { await act(async () => root!.render(<AppContext value={{ store, call, openSettings: () => {}, openThread: (id) => opened.push(id) }}><SubagentPanel thread={t} /></AppContext>)); };
  await render();
  const click = async (selector: string) => { await act(async () => el.querySelector<HTMLButtonElement>(selector)!.click()); };
  const titles = () => [...el.querySelectorAll(".subagent-title")].map((e) => e.textContent);
  return { el, store, calls, opened, click, titles, render };
}

it("keeps 53 historical runs collapsed, loads only visible transcripts, and pages every older run without deleting history", async () => {
  const children = Array.from({ length: 54 }, (_, i) => child(i, i === 53 ? "running" : "idle"));
  const ui = await mount(children);
  expect(ui.titles()).toEqual(["Assignment 53"]);
  expect(ui.el.textContent).toContain("Subagents · 1 running");
  expect(ui.el.textContent).toContain("History (53)");
  expect(ui.calls.filter((c) => c.method === "thread/get").map((c) => c.params.threadId)).toEqual(["child-53"]);
  await ui.click(".subagent-history-toggle");
  expect(ui.titles()).toEqual(["Assignment 53", ...Array.from({ length: 8 }, (_, i) => `Assignment ${52 - i}`)]);
  expect(ui.calls.filter((c) => c.method === "thread/get")).toHaveLength(9);
  const seen = new Set(ui.titles());
  for (let page = 1; page < 7; page++) {
    await ui.click(".subagent-pages button:last-child");
    expect(ui.el.querySelectorAll(".subagent-row").length).toBeLessThanOrEqual(9);
    ui.titles().forEach((title) => seen.add(title));
  }
  expect(seen.size).toBe(54);
  expect(ui.el.querySelector<HTMLButtonElement>(".subagent-pages button:last-child")!.disabled).toBe(true);
  expect(Object.keys(ui.store.getState().threads)).toHaveLength(55);
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>(".subagent-row")].at(-1)!.click());
  expect(ui.opened).toEqual(["child-0"]);
  await ui.click(".subagent-history-toggle");
  expect(ui.titles()).toEqual(["Assignment 53"]);
});

it("prioritizes requests for input and shows recorded task and current activity, then follows live events", async () => {
  const waiting = child(1, "waiting_approval"), running = child(2, "running");
  const ui = await mount([running, waiting], (m, p) => m === "subagents/list" ? { threads: [running, waiting] } : snapshot(p.threadId === waiting.id ? waiting : running, [task(running), tool(running)]));
  expect(ui.titles()).toEqual(["Assignment 1", "Assignment 2"]);
  expect(ui.el.textContent).toContain("Subagents · 1 running · 1 needs input");
  expect(ui.el.textContent).toContain("Waiting for approval");
  expect(ui.el.textContent).toContain("Inspect the login regression and verify the fix");
  expect(ui.el.textContent).toContain("Tool: Run login tests");
  await act(async () => ui.store.apply({ seq: 2, threadId: running.id, at: at(), event: { type: "item/delta", threadId: running.id, itemId: "tool", delta: { type: "tool_status", status: "in_progress", title: "Check the repaired login flow" } } }));
  expect(ui.el.textContent).toContain("Tool: Check the repaired login flow");
  await act(async () => ui.store.apply({ seq: 3, threadId: running.id, at: at(), event: { type: "thread/updated", thread: { ...running, status: "idle" } } }));
  expect(ui.titles()).toEqual(["Assignment 1"]);
  expect(ui.el.textContent).toContain("History (1)");
});

it("never treats a previous turn's tool as current, and uses a follow-up assignment instead of the original task", () => {
  const t = child(1, "running"), store = new Store();
  store.applySnapshot(snapshot(t, [task(t), tool(t), { ...task(t, "Verify the password reset", "next"), id: "follow-up" }], [turn(t), turn(t, "next")]));
  const activity = subagentActivity(t, store.getState().threads[t.id]);
  expect(activity.task).toBe("Verify the password reset");
  expect(activity.activity).toBe("No activity recorded for this turn yet");
  expect(activity.activity).not.toMatch(/Run login tests|Thinking/);
});

it("reads assistant updates and pending questions from real state", () => {
  const t = child(1, "running"), store = new Store();
  const snap = snapshot(t, [task(t), { kind: "assistant_message", id: "update", threadId: t.id, turnId: "turn", createdAt: at(), text: "The failure is in the session cookie.", complete: true }]);
  store.applySnapshot(snap);
  expect(subagentActivity(t, store.getState().threads[t.id]).activity).toBe("Latest update: The failure is in the session cookie.");
  store.applySnapshot({ ...snap, pendingQuestions: [{ kind: "question_request", id: "question", threadId: t.id, turnId: "turn", createdAt: at(), requestId: "request", question: "Which browser?", options: ["Safari", "Chrome"], answer: null }] });
  expect(subagentActivity(t, store.getState().threads[t.id])).toMatchObject({ activity: "Waiting for your answer", waiting: true });
});

it("resets history and rejects late list responses after switching parent chats", async () => {
  let resolveList!: (value: unknown) => void;
  const old = child(1);
  const ui = await mount([old], (method) => method === "subagents/list" ? new Promise((resolve) => { resolveList = resolve; }) : snapshot(old));
  await ui.click(".subagent-history-toggle");
  const next = { ...parent, id: "another" };
  await ui.render(next);
  await act(async () => resolveList({ threads: [old] }));
  expect(ui.el.querySelector(".subagent-panel")).toBeNull();
  await ui.render(parent);
  expect(ui.el.querySelector(".subagent-history-toggle")?.getAttribute("aria-expanded")).toBe("false");
  expect(ui.titles()).toEqual([]);
});

it("offers retry on detail failure without inventing progress or fetching old transcripts", async () => {
  const running = child(1, "running"), old = child(2);
  let fail = true;
  const ui = await mount([running, old], (m) => {
    if (m === "subagents/list") return { threads: [running, old] };
    if (fail) return Promise.reject(new Error("offline"));
    return snapshot(running);
  });
  expect(ui.el.textContent).toContain("Could not load some agent details.");
  expect(ui.el.textContent).toContain("Activity not loaded yet");
  fail = false;
  await ui.click(".subagent-load-error button");
  expect(ui.el.textContent).not.toContain("Could not load");
  expect(ui.el.textContent).toContain("Inspect the login regression");
  expect(ui.calls.filter((c) => c.method === "thread/get").every((c) => c.params.threadId === running.id)).toBe(true);
});

it("keeps failed and stopped agents in inspectable history, and hides all rows while the panel is closed", async () => {
  const failed = child(1, "error"), stopped = { ...child(2, "running"), vibeWorker: { cli: "good" as const, name: "worker", killed: true } };
  const ui = await mount([failed, stopped]);
  expect(ui.titles()).toEqual([]);
  expect(ui.el.textContent).toContain("History (2)");
  expect(ui.el.textContent).not.toContain("1 failed");
  expect(ui.calls.some((c) => c.method === "thread/get")).toBe(false);
  await ui.click(".subagent-history-toggle");
  expect(ui.el.textContent).toContain("Stopped");
  expect(ui.el.textContent).toContain("Failed");
  await ui.click(".subagent-panel > .run-panel-head");
  expect(ui.el.querySelector(".subagent-content")).toBeNull();
});


it("shows actual model, effort and reported telemetry on every row, keeps fallback provenance, and resets for a new turn", async () => {
  const t = { ...child(3, "running"), model: "provider/next", thinking: "low" as const };
  const request: Item = { kind: "model_request", id: "request", threadId: t.id, turnId: "turn", createdAt: at(), model: "provider/actual", thinking: "max", startedAt: at(), firstTokenAt: null, endedAt: at(1), inputTokens: 20000, outputTokens: 10, cacheReadTokens: null, contextWindow: 100000, costUsd: 0.004, toolCalls: 1, error: null };
  const notice: Item = { kind: "notice", id: "fallback", threadId: t.id, turnId: "turn", createdAt: at(), level: "warning", text: "Provider fallback: provider/primary (effort: high) → provider/actual (effort: max); retryable provider failure before any output or tool call." };
  const ui = await mount([t], (m) => m === "subagents/list" ? { threads: [t] } : snapshot(t, [task(t), notice, request, tool(t)]));
  await act(async () => ui.store.patch({ models: [{ id: "provider/actual", displayName: "Actual Model", provider: "provider", contextWindow: null }] }));
  expect(ui.el.querySelector(".agent-model")?.textContent).toBe("Actual Model · Max Fallback");
  expect(ui.el.querySelector(".agent-model")?.getAttribute("title")).toBe("Current request: provider/actual at Max effort (fallback)");
  expect(ui.el.textContent).toContain("20.0% context");
  expect(ui.el.textContent).toContain("$0.0040");
  expect(ui.el.textContent).toContain("20K tok");
  expect(ui.el.textContent).toContain("1 tool");
  expect(ui.el.textContent).not.toContain("Provider default");
  await act(async () => ui.store.apply({ seq: 2, threadId: t.id, at: at(2), event: { type: "turn/started", turn: { ...turn(t, "next"), index: 1, startedAt: at(2) } } }));
  expect(ui.el.querySelector(".agent-model")?.textContent).toContain("Low Configured");
  expect(ui.el.querySelector(".agent-model")?.getAttribute("title")).toBe("Configured: provider/next at Low effort");
  expect(ui.el.textContent).not.toContain("20.0% context");
  expect(ui.el.textContent).not.toContain("Fallback");
});

it("counts a blocked request separately from working and keeps the owner question above its checklist step", async () => {
 const blocked=child(1,"running"),waiting=child(2,"waiting_approval");
 const ui=await mount([blocked,waiting],(method,p)=> {
  if(method==="subagents/list")return {threads:[blocked,waiting]};
  const t=p.threadId===blocked.id?blocked:waiting;
  const items:Item[]=t.id===blocked.id?[{kind:"model_request",id:"failed-request",threadId:t.id,turnId:"turn",createdAt:at(),model:"m",thinking:null,startedAt:at(),firstTokenAt:null,endedAt:at(1),error:"429 rate limited",inputTokens:null,outputTokens:null,cacheReadTokens:null,toolCalls:0}]:[{...tool(t),name:"todo",status:"completed",output:"Todos (0/1 done):\n1. [~] Implement feature",endedAt:at(1)}];
  return snapshot(t,items);
 });
 expect(ui.el.querySelector('.run-panel-head')?.textContent).toContain('1 blocked');
 expect(ui.el.querySelector('.run-panel-head')?.textContent).not.toContain('running');
 expect(ui.el.querySelector('.run-panel-head')?.textContent).toContain('1 needs input');
 const row=[...ui.el.querySelectorAll('.subagent-row')].find(row=>row.textContent?.includes('Assignment 2'))!;
 expect(row.querySelector('.subagent-activity')?.textContent).toBe('Waiting for approval');
});
