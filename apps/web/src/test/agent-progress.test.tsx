// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Item, ToolCallItem } from "@apollo/protocol";
import { Store, useStore } from "../client/store";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { AgentGroup } from "../views/TaskCard";
import { agentModel, groupSummary, nestedAgentSummary, overviewTurn, viewAgentStatus } from "../views/agentModel";
import { checklistProgress } from "../views/agentProgress";
import { instant as at, presentationChild as child, presentationParent as parent, presentationTask as task, presentationTurn as turn, presentationSnapshot as snap, presentationRequest as request } from "./fixtures/presentation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });
const receipt = (output: string, extra: Partial<ToolCallItem> = {}): ToolCallItem => task("todo", { threadId: "a", turnId: "a-turn", name: "todo", output, ...extra });
const list = (done: number, total: number) => `Todos (${done}/${total} done):\n` + Array.from({ length: total }, (_, i) => `${i + 1}. [${i < done ? "x" : i === done ? "~" : " "}] Step ${i + 1}`).join("\n");
function model(items: Item[], status: "running" | "completed" | "error" = "running", extra = {}) {
 const c = child("a", { status: status === "completed" ? "idle" : status === "error" ? "error" : "running", ...extra });
 const s = new Store(); s.applySnapshot(snap(c, items, [turn("a", { status, endedAt: status === "running" ? null : at(60), error: status === "error" ? "Rate limit exceeded" : null })]));
 return agentModel(task("a", { status: status === "running" ? "in_progress" : "completed", output: status === "running" ? null : `Agent thread a ${status}.` }), s.getState().threads.a);
}

describe("agent checklist progress", () => {
 it.each([[0, 4], [2, 4], [4, 4]])("records %s/%s steps independently of elapsed time", (done, total) => {
  expect(checklistProgress([receipt(list(done, total))], "a-turn")).toMatchObject({ completed: done, total });
 });
 it("takes the newest changed total and explicit empty list, ignores failed operations", () => {
  const before = receipt(list(1, 3));
  const after = receipt(list(2, 5), { id: "next" });
  expect(checklistProgress([before, after], "a-turn")).toMatchObject({ completed: 2, total: 5 });
  expect(checklistProgress([before, receipt(list(3, 3), { status: "failed" })], "a-turn")).toMatchObject({ completed: 1, total: 3 });
  expect(checklistProgress([before, receipt("Todo list is empty.")], "a-turn")).toBeNull();
  expect(checklistProgress([before, receipt("", { output: null })], "a-turn")).toBeNull();
  expect(checklistProgress([before, receipt("Todos (1/3 done):\n1. [x] Truncated")], "a-turn")).toBeNull();
 });
 it("does not borrow prior-turn or malformed/truncated checklists", () => {
  expect(checklistProgress([receipt(list(2, 3))], "later-turn")).toBeNull();
  expect(checklistProgress([receipt("Todos (1/3 done):\n1. [x] Truncated")], "a-turn")).toBeNull();
  expect(model([]).progress).toBeNull();
  const m = model([receipt(list(1, 3))]);
  expect(m.progress).toMatchObject({ completed: 1, total: 3 });
  expect(m.step).toBe("Step 2");
 });
 it("finishing does not complete unfinished todos, and failed turns are not working", () => {
  expect(model([receipt(list(1, 3))], "completed")).toMatchObject({ status: "done", progress: { completed: 1, total: 3 } });
  expect(model([], "error")).toMatchObject({ status: "failed", step: "Rate limit exceeded" });
 });
 it("shows a task returned at a budget pause as paused while the child is parked, then follows its turn", () => {
  const paused = (extra: object) => {
   const c = child("a", { status: "running", ...extra });
   const s = new Store(); s.applySnapshot(snap(c, [], [turn("a", { status: "running", endedAt: null })]));
   return agentModel(task("a", { status: "completed", output: "Subagent thread a paused: Paused at budget (201 requests; stalled: the same bash call 40 times). Resume with resume_subagent or inject_subagent 'continue'.\nRole: none (no role; this chat's model); all tools; requests 201/200 (paused at budget).\n\nCheckpoint: next run the tests." }), s.getState().threads.a);
  };
  const parked = paused({ agentPaused: true, task_v1: { roleSource: "inherited", tools: "all", requestLimit: 200, requestsUsed: 201, budgetStopped: true, budgetPaused: true, budgetPauseReason: "stalled: the same bash call 40 times" } });
  expect(parked).toMatchObject({ status: "paused", step: "Paused at budget: stalled: the same bash call 40 times", result: "Checkpoint: next run the tests." });
  expect(paused({ agentPaused: false }).status).toBe("running");
 });
 it("uses paused/input/rate-limit state and clears a blocked request on a real new request", () => {
  expect(model([], "running", { agentPaused: true }).status).toBe("paused");
  expect(model([], "running", { status: "waiting_approval", agentPaused: true }).status).toBe("waiting");
  const failed = { ...request("a"), error: "429 rate limited" };
  expect(model([failed])).toMatchObject({ status: "blocked", step: "429 rate limited" });
  expect(model([failed, { ...request("a"), id: "retry", endedAt: null, error: null }]).status).toBe("running");
 });
 it("reports all summary states with no checklist percentage", () => {
  expect(groupSummary(["done", "done", "done", "running", "running", "running", "running", "waiting"].map(status => ({ status: status as ReturnType<typeof model>["status"] })))).toBe("8 agents · 3 finished · 4 working · 1 blocked");
  expect(groupSummary([{ status: "paused" }, { status: "failed" }, { status: "blocked" }])).toBe("3 agents · 1 blocked · 1 paused · 1 failed");
 });
 it("keeps a historical task's original checklist when the child starts another turn", () => {
  const c = child("a", { status: "running", agentPaused: true });
  const store = new Store();
  store.applySnapshot(snap(c, [receipt(list(1, 3)), receipt(list(4, 4), { turnId: "next", id: "later" })], [turn("a"), turn("a", { id: "next", index: 1, status: "running", endedAt: null })]));
  const m = agentModel(task("a"), store.getState().threads.a);
  expect(m).toMatchObject({ status: "done", progress: { completed: 1, total: 3 } });
 });
});

it("updates a folded overview through durable events and reconnects without polling or resetting disclosure", async () => {
 const store = new Store(), c = child("a", { status: "running" });
 store.patch({ connState: "open" });
 const callItem = task("a", { status: "in_progress", output: null });
 store.setThreads([parent, c]);
 const childSnap = snap(c, [receipt(list(0, 4))], [turn("a", { status: "running", endedAt: null })]);
 const call = vi.fn(async () => childSnap);
 function Live() { useStore(store, s => s.threads); return <AgentGroup items={[callItem]} />; }
 const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
 await act(async () => root!.render(<AppContext value={{ store, call: call as Call, openSettings: () => {} }}><Live /></AppContext>));
 const bar = () => el.querySelector("progress")!;
 expect(bar().value).toBe(0); expect(bar().max).toBe(4);
 expect(bar().getAttribute("aria-label")).toBe("a: steps completed");
 expect(el.querySelector(".agent-toggle")?.getAttribute("aria-label")).toContain("0/4 steps completed");
 expect(el.querySelector(".agent-toggle")?.getAttribute("aria-label")).not.toContain("activity");
 expect(el.textContent).toContain("0/4 steps completed"); expect(el.textContent).toContain("Step 1");
 await act(async () => store.apply({ seq: 2, threadId: "a", at: at(45), event: { type: "item/completed", item: receipt(list(2, 5), { id: "update", createdAt: at(45), endedAt: at(45) }) } }));
 expect(bar().value).toBe(2); expect(bar().max).toBe(5); expect(el.textContent).toContain("Step 3");
 expect(call).toHaveBeenCalledTimes(1);
 await act(async () => el.querySelector<HTMLButtonElement>(".agent-toggle")!.click());
 await act(async () => { store.resync(3); store.setThreads([parent, c]); });
 expect(call).toHaveBeenCalledTimes(2); expect(el.querySelector(".agent-toggle")?.getAttribute("aria-expanded")).toBe("true");
 expect(bar().getAttribute("aria-valuetext")).toBe("0 of 4 steps completed");
 expect(el.textContent).not.toMatch(/%|ETA/);
});

 it("counts nested states at every depth, excludes forks and deduplicates cycles", () => {
 const s = new Store();
 s.setThreads([child("a"), child("b", { parentThreadId: "a", status: "running" }), child("c", { parentThreadId: "b", status: "error" }), child("fork", { parentThreadId: "a", lineageKind: "fork", status: "running" })]);
 expect(nestedAgentSummary(s.getState().threads, "a")).toBe("2 nested · 1 working · 1 failed");
 s.setThreads([child("a", { parentThreadId: "b" }), child("b", { parentThreadId: "a", status: "running" })]);
 expect(nestedAgentSummary(s.getState().threads, "a")).toBe("1 nested · 1 working");
});

it("uses actual pending input records before a thread-status event, without borrowing old requests", () => {
 const c = child("a", { status: "running" });
 const s = new Store();
 const q = { id: "q", kind: "question_request" as const, threadId: "a", turnId: "a-turn", createdAt: at(4), requestId: "q", question: "Which device?", options: ["Phone", "Tablet"], answer: null };
 s.applySnapshot({ ...snap(c, [q], [turn("a", { status: "running", endedAt: null })]), pendingQuestions: [q] });
 expect(agentModel(task("a", { status: "in_progress", output: null }), s.getState().threads.a).status).toBe("waiting");
 s.applySnapshot({ ...snap(c, [q], [turn("a", { status: "running", endedAt: null })]), pendingQuestions: [{ ...q, turnId: "old" }] });
 const resumed = agentModel(task("a", { status: "in_progress", output: null }), s.getState().threads.a);
 expect(resumed.status).toBe("running"); expect(resumed.step).not.toBe("Needs your input");
});

 it.each(["aborted", "paused", "steered"])("intentional %s request interruption is not a blocking error", (error) => {
  expect(model([{ ...request("a"), error }]).status).toBe("running");
 });
 it("an idle unhydrated descendant never implies successful completion", () => {
  const s = new Store(); s.setThreads([child("a"), child("b", { parentThreadId: "a", status: "idle" })]);
  expect(nestedAgentSummary(s.getState().threads, "a")).toBe("1 nested · 1 result not loaded");
  s.applySnapshot(snap(child("b", { parentThreadId: "a", status: "idle" }), [], [turn("b", { status: "error", error: "Provider failed" })]));
  expect(nestedAgentSummary(s.getState().threads, "a")).toBe("1 nested · 1 failed");
 });

it("defers child hydration while connecting and rehydrates the same visible row after resync", async () => {
 const store = new Store(), c = child("a", { status: "running" });
 store.setThreads([parent, c]);
 const childSnap = snap(c, [receipt(list(0, 4))], [turn("a", { status: "running", endedAt: null })]);
 const call = vi.fn(async () => childSnap);
 const el = document.createElement("div");document.body.append(el);root=createRoot(el);
 await act(async () => root!.render(<AppContext value={{store,call:call as Call,openSettings:()=>{}}}><AgentGroup items={[task("a", { status:"in_progress", output:"Detached agent thread a is running (job j).", input:{task:"Inspect",detached:true} })]} /></AppContext>));
 expect(call).toHaveBeenCalledTimes(0);expect(el.textContent).toContain("Activity not loaded yet");
 await act(async()=>store.patch({connState:"open"}));
 expect(call).toHaveBeenCalledTimes(1);expect(el.textContent).toContain("0/4 steps completed");
 await act(async()=>{store.patch({connState:"connecting"});store.resync(3);store.setThreads([parent,c]);});
 expect(call).toHaveBeenCalledTimes(1);
 await act(async()=>store.patch({connState:"open"}));
 expect(call).toHaveBeenCalledTimes(2);expect(el.textContent).toContain("0/4 steps completed");
});

 it("a new busy thread snapshot never reuses its ended predecessor's checklist or request error", () => {
  const s = new Store();
  s.applySnapshot(snap(child("a", { status:"running", updatedAt:at(80) }), [receipt(list(2, 4)), {...request("a"), error:"old failure"}], [turn("a", {status:"error",endedAt:at(60),error:"old failure"})]));
  const view=s.getState().threads.a!;
  expect(viewAgentStatus(view)).toBe("running");
  expect(overviewTurn(view)).toBeNull();
  expect(checklistProgress(view.items, overviewTurn(view)?.id ?? null)).toBeNull();
 });
