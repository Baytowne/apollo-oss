// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Item, ToolCallItem } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { AgentGroup } from "../views/TaskCard";
import { SubagentPanel } from "../views/RunPanels";
import { toEntries, withWorkHistory, workingSteps } from "../views/Trajectory";
import {
  instant, presentationChild as child, presentationParent as parent, presentationRequest,
  presentationSnapshot as snapshot, presentationTask as task, presentationTurn as turn,
} from "./fixtures/presentation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

async function mount(node: ReactNode, store: Store, handler: (method: string, params: any) => unknown = () => null) {
  store.patch({ connState: "open" });
  const call = vi.fn(async (method: string, params: unknown) => handler(method, params));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = async (next: ReactNode) => {
    await act(async () => root!.render(<AppContext value={{ store, call: call as Call, openSettings: () => {}, openThread: () => {} }}>{next}</AppContext>));
  };
  await render(node);
  return { el, call, render, click: async (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click()) };
}

describe("parent-turn presentation", () => {
  it("groups agents across intervening text and tools, keeps distinct parent turns and original items", () => {
    const a = task("a"), b = task("b"), c = task("c", { turnId: "next" });
    const narration: Item = { ...a, id: "narration", kind: "assistant_message", text: "Both areas need inspection.", complete: true };
    const tool = { ...task("read"), name: "read_file" };
    const items = [a, narration, tool, b, c];
    const original = JSON.stringify(items);
    const entries = toEntries(items, "normal", new Set());
    const groups = entries.filter((entry) => entry.kind === "agents");
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([["a", "b"], ["c"]]);
    expect(groups.map((group) => group.id)).toEqual(["agents:parent-turn", "agents:next"]);
    expect(entries.some((entry) => entry.id === "narration")).toBe(true);
    expect(JSON.stringify(items)).toBe(original);
  });

  it("folds only timed finished work, retaining answer, agents, warnings, failures and owner controls", () => {
    const work = task("read", { name: "read_file" });
    const base = { threadId: "parent", turnId: "parent-turn", createdAt: instant(1) };
    const items: Item[] = [
      { ...base, id: "user", kind: "user_message", text: "Inspect it" },
      { ...base, id: "step", kind: "assistant_message", text: "I found the first issue", complete: true },
      work,
      task("a"),
      task("failed", { name: "bash", status: "failed", error: "Command failed" }),
      { ...base, id: "question", kind: "question_request", requestId: "q", question: "Which one?", options: ["First", "Second"], answer: "First" },
      { ...base, id: "approval", kind: "approval_request", requestId: "approval", toolCallId: "approved", toolName: "bash", tier: "exec", title: "Command", content: [], decision: "allow_once", expiresAt: instant(5) },
      { ...base, id: "warning", kind: "notice", level: "warning", text: "Provider fallback: recorded change" },
      { ...base, id: "answer", kind: "assistant_message", text: "The verified answer.", complete: true },
    ];
    const entries = toEntries(items, "normal", new Set());
    const presented = withWorkHistory(entries, [turn("parent")]);
    const history = presented.find((entry) => entry.kind === "work_history");
    expect(history?.kind).toBe("work_history");
    if (history?.kind !== "work_history") return;
    expect(history.elapsed).toBe(60_000);
    expect(history.entries.map((entry) => entry.id)).toEqual(["step", "read"]);
    expect(presented.filter((entry) => entry.kind !== "work_history").map((entry) => entry.id)).toEqual([
      "user", "agents:parent-turn", "failed", "question", "approval", "warning", "answer",
    ]);
    expect(withWorkHistory(entries, [turn("parent", { endedAt: null })])).toEqual(entries);
    expect(withWorkHistory(entries, [turn("parent", { endedAt: "invalid" })])).toEqual(entries);
    expect(withWorkHistory(entries, [turn("parent", { status: "running", endedAt: null })])).toEqual(entries);
  });

  it("a reply followed only by a memory save and a short note stays the answer; real work after it still folds it", () => {
    const base = { threadId: "parent", turnId: "parent-turn", createdAt: instant(1) };
    const reply: Item = { ...base, id: "reply", kind: "assistant_message", text: "The full reply.", complete: true };
    const note: Item = { ...base, id: "note", kind: "assistant_message", text: "I've noted that for future chats.", complete: true };
    const think: Item = { ...base, id: "think", kind: "reasoning", text: "save it", complete: true };
    const items: Item[] = [
      { ...base, id: "user", kind: "user_message", text: "How bad is it?" },
      task("read", { name: "read_file" }),
      { ...base, id: "step", kind: "assistant_message", text: "Checking the logs", complete: true },
      task("grep", { name: "bash" }),
      reply, task("remember", { name: "memory" }), task("tick", { name: "todo" }), think, note,
    ];
    for (const density of ["normal", "thinking"] as const) {
      const presented = withWorkHistory(toEntries(items, density, new Set()), [turn("parent")]);
      const history = presented.find((entry) => entry.kind === "work_history");
      if (history?.kind !== "work_history") throw new Error("no work history");
      expect(history.entries.flatMap((e) => (e.kind === "tool_group" ? e.items.map((t) => t.id) : [e.id]))).toEqual(["read", "step", "grep", "remember", "tick"]);
      expect(presented.filter((e) => e.kind === "assistant_message").map((e) => e.id)).toEqual(["reply", "note"]);
    }
    expect([...workingSteps(items)]).toEqual(["step"]);
    // Real work between the two messages makes the first one a working step again.
    const worked = [...items.slice(0, 5), task("edit", { name: "edit_file" }), note];
    expect(withWorkHistory(toEntries(worked, "normal", new Set()), [turn("parent")]).filter((e) => e.kind === "assistant_message").map((e) => e.id)).toEqual(["note"]);
    expect([...workingSteps(worked)]).toEqual(["step", "reply"]);
  });

  it("protects substantive replies and pre-wakeup replies from folding into work_history", () => {
    const base = { threadId: "parent", turnId: "parent-turn", createdAt: instant(1) };
    const preWakeup: Item = { ...base, id: "pre", kind: "assistant_message", text: "Finished the first pass and verified tests.", complete: true };
    const wakeup: Item = { ...base, id: "wake", kind: "notice", level: "info", text: "Detached task j1 completed. This is a tool result, not a new user instruction.\nAgent thread c1 completed.\n\ndone", context: { source: "owner-job", speaker: "tool" } };
    const agentMsg: Item = { ...base, id: "msg", kind: "user_message", text: "Command job j2 ended (exit code 0).", source: "chat_send" };
    const structured: Item = { ...base, id: "report", kind: "assistant_message", text: "### Summary\n\n- Built and verified the web app\n- Built and verified the core package\n- Checked iOS tests", complete: true };
    const tail: Item = { ...base, id: "tail", kind: "assistant_message", text: "All clean.", complete: true };
    const items: Item[] = [
      { ...base, id: "user", kind: "user_message", text: "Ship it" },
      { ...base, id: "brief", kind: "assistant_message", text: "Checking build logs", complete: true },
      task("read1", { name: "read_file" }),
      preWakeup,
      wakeup,
      task("check", { name: "bash" }),
      structured,
      agentMsg,
      task("read2", { name: "read_file" }),
      tail,
    ];
    const presented = withWorkHistory(toEntries(items, "normal", new Set()), [turn("parent")]);
    expect(presented.filter((e) => e.kind === "assistant_message").map((e) => e.id)).toEqual(["pre", "report", "tail"]);
    const history = presented.find((e) => e.kind === "work_history");
    expect(history?.kind).toBe("work_history");
    if (history?.kind === "work_history") {
      expect(history.entries.map((e) => e.id)).toContain("brief");
      expect(history.entries.map((e) => e.id)).not.toContain("pre");
      expect(history.entries.map((e) => e.id)).not.toContain("report");
    }
    expect([...workingSteps(items)]).toEqual(["brief"]);
  });

  it("starts with simple rows and provider marks; details expose actual effort, tools and result", async () => {
    const store = new Store();
    const c = child("a");
    const step: ToolCallItem = task("tool", { threadId: c.id, turnId: "a-turn", name: "read_file", title: "Read source", output: "Exact source result" });
    store.setThreads([parent, c]);
    store.patch({ models: [{ id: "claude/actual", provider: "claude", displayName: "Recorded model", contextWindow: null }] });
    store.applySnapshot(snapshot(c, [presentationRequest(c.id), step]));
    const ui = await mount(<AgentGroup items={[task(c.id)]} />, store);
    expect(ui.el.querySelectorAll(".agent-group")).toHaveLength(1);
    expect(ui.el.querySelectorAll(".agent-provider-mark svg")).toHaveLength(0);
    expect(ui.el.querySelector(".agent-provider-mark")).toBeNull();
    expect(ui.el.querySelector(".agent-group-title")?.textContent).toContain("1 finished");
    expect(ui.el.querySelector(".agent-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(ui.el.querySelector(".agent-model-name")?.textContent).toBe("Recorded model · Auto → medium");
    expect(ui.el.querySelector(".agent-result")).toBeNull();
    await ui.click(".agent-toggle");
    expect(ui.el.querySelector(".agent-model-name")?.textContent).toBe("Recorded model · Auto → medium");
    expect(ui.el.querySelector(".agent-model-source")?.textContent).toBe("Latest request");
    expect(ui.el.querySelector(".tool-title")?.textContent).toBe("Read source");
    expect(ui.el.querySelector(".tool-body")).toBeNull();
    await ui.click(".tool-line");
    expect(ui.el.querySelector(".tool-body")?.textContent).toContain("Exact source result");
    expect(ui.el.querySelector(".agent-result h2")?.textContent).toBe("Result");
    expect(ui.el.querySelector(".agent-time")?.textContent).toBe("39s");
  });

  it("uses a neutral mark before a recorded request, then follows the recorded provider rather than configuration", async () => {
    const store = new Store();
    const c = child("a", { model: "codex/next" });
    store.setThreads([parent, c]);
    const ui = await mount(<AgentGroup items={[task(c.id)]} />, store);
    expect(ui.el.querySelector(".agent-provider-mark")).toBeNull();
    await act(async () => store.applySnapshot(snapshot(c, [presentationRequest(c.id)])));
    expect(ui.el.querySelector(".agent-provider-mark")).toBeNull();
    expect(ui.el.querySelector(".agent-model")?.getAttribute("title")).toContain("claude/actual");
    await ui.click(".agent-toggle");
    expect(ui.el.querySelectorAll(".agent-model")).toHaveLength(1);
    expect(ui.el.querySelector(".agent-model")?.getAttribute("title")).not.toContain("codex/next");
  });

  it("reloads an opened child after resync without resetting the row disclosure", async () => {
    const store = new Store();
    const c = child("a");
    const childSnapshot = snapshot(c, [presentationRequest(c.id)]);
    store.setThreads([parent, c]);
    store.applySnapshot(childSnapshot);
    const ui = await mount(<AgentGroup items={[task(c.id)]} />, store, (method) => method === "thread/get" ? childSnapshot : null);
    await ui.click(".agent-toggle");
    await act(async () => store.resync(2));
    expect(ui.call.mock.calls.filter(([method]) => method === "thread/get")).toHaveLength(1);
    expect(ui.el.querySelector(".agent-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(ui.el.querySelector(".agent-model-name")?.textContent).toContain("Auto → medium");
  });

  it("shows nested live work even after the original child task has ended", async () => {
    const store = new Store();
    const c = child("a"), nested = { ...child("nested", { status: "running" }), parentThreadId: c.id, depth: 2 };
    store.setThreads([parent, c, nested]);
    store.applySnapshot(snapshot(c, [presentationRequest(c.id)]));
    const ui = await mount(<AgentGroup items={[task(c.id)]} />, store);
    expect(ui.el.querySelector(".agent-nested-state")).toBeNull();
    await ui.click(".agent-toggle");
    expect(ui.el.querySelector(".agent-nested-state")?.textContent).toBe("1 nested · 1 working");
    expect(ui.el.querySelector(".agent-card")?.classList.contains("agent-done")).toBe(true);
  });

  it("main-chat panel omits linked original live tasks but retains later child turns and paged history", async () => {
    localStorage.setItem("apollo.panel.subagents", "open");
    const store = new Store();
    const a = child("a", { status: "running" }), later = child("later", { status: "running" });
    const old = Array.from({ length: 10 }, (_, i) => child(`old-${i}`));
    const children = [a, later, ...old];
    store.setThreads([parent, ...children]);
    store.applySnapshot(snapshot(parent, [task(a.id), task(later.id)]));
    store.applySnapshot(snapshot(a, [], [turn(a.id, { status: "running", endedAt: null })]));
    store.applySnapshot(snapshot(later, [], [turn(later.id), turn(later.id, { id: "later-follow-up", index: 1, status: "running", endedAt: null })]));
    const ui = await mount(<SubagentPanel thread={parent} transcriptOwnsActive />, store, (method, params) =>
      method === "subagents/list" ? { threads: children } : snapshot(children.find((thread) => thread.id === params.threadId)!, []));
    expect([...ui.el.querySelectorAll(".subagent-title")].map((el) => el.textContent)).toEqual(["later"]);
    expect(ui.el.textContent).toContain("History (10)");
    await ui.click(".subagent-history-toggle");
    expect(ui.el.querySelectorAll(".subagent-row")).toHaveLength(9);
    expect(ui.el.querySelector(".subagent-pages")?.textContent).toContain("1–8 of 10");
    await ui.click(".subagent-pages button:last-child");
    expect(ui.el.querySelectorAll(".subagent-row")).toHaveLength(3);
    expect(ui.el.querySelector(".subagent-pages")?.textContent).toContain("9–10 of 10");
    expect(store.getState().threads[a.id].loaded).toBe(true);
  });

  it("panel reloads the same visible history page after resync and does not loop on detail failure", async () => {
    localStorage.setItem("apollo.panel.subagents", "open");
    const store = new Store();
    const c = child("active", { status: "running" });
    store.setThreads([parent, c]);
    let fail = false;
    const ui = await mount(<SubagentPanel thread={parent} />, store, (method) => {
      if (method === "subagents/list") return { threads: [c] };
      if (fail) throw new Error("offline");
      return snapshot(c, [], [turn(c.id, { status: "running", endedAt: null })]);
    });
    expect(ui.call.mock.calls.filter(([method]) => method === "thread/get")).toHaveLength(1);
    fail = true;
    await act(async () => store.resync(2));
    expect(ui.call.mock.calls.filter(([method]) => method === "thread/get")).toHaveLength(2);
    expect(ui.el.textContent).toContain("Could not load some agent details.");
    fail = false;
    await ui.click(".subagent-load-error button");
    expect(ui.call.mock.calls.filter(([method]) => method === "thread/get")).toHaveLength(3);
    expect(ui.el.textContent).not.toContain("Could not load some agent details.");
  });
});
