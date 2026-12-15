// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, ApolloEvent, ModelRequestItem, Thread, ThreadSnapshot, ToolCallItem, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, useStore } from "../client/store";
import { AppContext, useApp } from "../context";
import { AgentHeader } from "../views/AgentView";
import { Composer } from "../views/Composer";
import { Trajectory } from "../views/Trajectory";
import { SubagentPanel } from "../views/RunPanels";
import { agentModel, groupSummary, linkChildren } from "../views/agentModel";
import { agentsAtWork } from "../views/agentsAtWork";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout; give the virtualizer a viewport so it renders rows.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 });
});
afterAll(() => {
  sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const parent: Thread = {
  id: "t1", title: "Fix the build", projectRoot: null, projectLabel: null, connectionId: "local", model: "m",
  mode: "normal", autonomy: "low", status: "running", createdAt: at(0), updatedAt: at(0), usage: null,
};
const child = (id: string, title: string, extra: Partial<Thread> = {}): Thread => ({
  ...parent, id, title, parentThreadId: "t1", depth: 1, lineageKind: "subagent", createdAt: at(2), status: "running", ...extra,
});
const base = { threadId: "t1", turnId: "u1", createdAt: at(1) };
const task = (id: string, input: Record<string, unknown>, extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
  ...base, id, kind: "tool_call", toolCallId: `tc-${id}`, name: "task", title: `task: ${String(input.task).split("\n")[0]}`, tier: "exec",
  status: "in_progress", input, content: [], locations: [], output: null, error: null, startedAt: at(1), endedAt: null, ...extra,
});
const userMsg: Item = { ...base, id: "m0", kind: "user_message", text: "fix it" };
const thinking: Item = { ...base, id: "r0", kind: "reasoning", text: "delegate", complete: true };
const turn = (threadId: string, status: Turn["status"] = "running"): Turn => ({ id: `${threadId}-turn`, threadId, index: 0, status, startedAt: at(2), endedAt: status === "running" ? null : at(62), error: null });
const childItems = (threadId: string): Item[] => [
  { id: `${threadId}-u`, threadId, turnId: `${threadId}-turn`, createdAt: at(2), kind: "user_message", text: "Find every failing test\nand list them." },
  { id: `${threadId}-g`, threadId, turnId: `${threadId}-turn`, createdAt: at(3), kind: "tool_call", toolCallId: "g", name: "grep", title: "grep FAIL", tier: "read", status: "completed", input: {}, content: [], locations: [], output: "", error: null, startedAt: at(3), endedAt: at(4) },
  { id: `${threadId}-b`, threadId, turnId: `${threadId}-turn`, createdAt: at(5), kind: "tool_call", toolCallId: "b", name: "bash", title: "npm test", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: at(5), endedAt: null },
  { id: `${threadId}-q`, threadId, turnId: `${threadId}-turn`, createdAt: at(5), kind: "model_request", model: "m", thinking: null, startedAt: at(2), firstTokenAt: at(2), endedAt: at(3), inputTokens: 9000, outputTokens: 600, cacheReadTokens: null, toolCalls: 2, error: null },
];
const snap = (t: Thread, items: Item[], turns: Turn[], seq = 1): ThreadSnapshot => ({ thread: t, turns, items, pendingApprovals: [], seq });

let seq = 100;
const emit = (store: Store, event: ApolloEvent) => act(async () => void store.apply({ seq: ++seq, threadId: null, at: at(70), event }));

async function mount(node: ReactNode, setup: (s: Store) => void, handler: (m: string, p: any) => unknown = () => ({ ok: true })) {
  const calls: { method: string; params: any }[] = [];
  const opened: string[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return handler(method, params);
  }) as unknown as Call;
  const store = new Store();
  store.patch({ connState: "open" });
  setup(store);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, openThread: (id) => void opened.push(id) }}>{node}</AppContext>));
  return { el, calls, opened, store };
}

function Live() {
  const { store } = useApp();
  const v = useStore(store, (s) => s.threads.t1);
  // The full agent cards are the Verbose view; Normal and Thinking show the compact agents card (chat-transcript.test).
  return v ? <Trajectory items={v.items} density="verbose" view={v} /> : null;
}

describe("agent cards", () => {
  it("a task call renders as an agent card, not a tool line or a thinking block", async () => {
    const items: Item[] = [userMsg, thinking, task("k1", { task: "Find every failing test\nand list them.", title: "Failing tests" })];
    const { el } = await mount(<Live />, (s) => {
      s.setThreads([parent, child("c1", "Failing tests")]);
      s.applySnapshot(snap(parent, items, [turn("t1")]));
    });
    const card = el.querySelector(".agent-card")!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".agent-title")!.textContent).toBe("Failing tests");
    expect(card.classList.contains("agent-running")).toBe(true);
    expect(card.querySelector(".agent-badge")).toBeNull();
    expect(card.querySelector(".agent-row-dot .agent-dot.agent-running")).not.toBeNull();
    expect(card.querySelector(".agent-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(card.querySelector(".agent-model")).not.toBeNull();
    expect(el.querySelector(".tool-group")).toBeNull();
    expect(el.querySelector(".tool-line")).toBeNull();
    expect(el.querySelector(".reasoning .agent-card")).toBeNull();
  });

  it("keeps the row compact while following recorded activity and results inside its disclosure", async () => {
    const k1 = task("k1", { task: "Find every failing test\nand list them." });
    const { el, store, calls } = await mount(<Live />, (s) => {
      s.setThreads([parent, child("c1", "Subagent: Find every failing test")]);
      s.applySnapshot(snap(parent, [userMsg, k1], [turn("t1")]));
    }, (m) => (m === "thread/get" ? snap(child("c1", "Subagent: Find every failing test"), childItems("c1"), [turn("c1")]) : { ok: true }));
    // Running: load once while folded; the disclosure shows the recorded step and counts.
    await act(async () => {});
    expect(calls.filter((c) => c.method === "thread/get")).toHaveLength(1);
    const card = () => el.querySelector(".agent-card")!;
    expect(card().querySelector(".agent-title")!.textContent).toBe("Find every failing test");
    expect(card().querySelector(".agent-body")).toBeNull();
    await act(async () => card().querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(card().querySelector(".agent-current-step")!.textContent).toBe("npm test");
    expect([...card().querySelectorAll(".agent-stats .agent-stat")].map((s) => s.textContent).slice(1)).toEqual(["10K tok", "2 tools"]);
    expect(card().querySelector(".agent-preview")).toBeNull();

    await emit(store, { type: "item/completed", item: { ...k1, status: "completed", endedAt: at(62), output: "Subagent thread c1 completed.\n\n**3 failing**\n- a.test\n- b.test\n- c.test\n- d.test" } });
    expect(card().classList.contains("agent-done")).toBe(true);
    expect(card().querySelector(".agent-row-dot .agent-dot.agent-done")).not.toBeNull();
    expect(card().querySelector(".agent-current-step")).toBeNull();
    expect(card().querySelector(".agent-result strong")!.textContent).toBe("3 failing");
    expect([...card().querySelectorAll(".agent-result li")].map((item) => item.textContent)).toEqual(["a.test", "b.test", "c.test", "d.test"]);
    expect(card().querySelector(".agent-time")!.textContent).toBe("1m 01s");

    // Completion stays compact when collapsed; expanding retains the task, steps and full Markdown result.
    await act(async () => card().querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(card().querySelector(".agent-result")).toBeNull();
    expect(card().querySelector(".agent-preview")).toBeNull();
    await act(async () => card().querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(card().querySelector(".agent-prompt")!.textContent).toBe("Find every failing test\nand list them.");
    expect([...card().querySelectorAll(".agent-steps .tool-title")].map((s) => s.textContent)).toEqual(["grep FAIL", "npm test"]);
    expect(card().querySelector(".agent-result strong")!.textContent).toBe("3 failing");
    expect(card().querySelectorAll(".agent-result li")).toHaveLength(4);
  });

  it("several agents in one round stack under a group header with counts", async () => {
    const items: Item[] = [
      userMsg,
      task("k1", { task: "one" }, { status: "completed", output: "Subagent thread c1 completed.\n\nok", endedAt: at(9) }),
      task("k2", { task: "two" }),
      task("k3", { task: "three" }),
    ];
    const { el } = await mount(<Live />, (s) => {
      s.setThreads([parent, child("c1", "one", { status: "idle" }), child("c2", "two"), child("c3", "three")]);
      s.applySnapshot(snap(parent, items, [turn("t1")]));
    });
    const group = el.querySelector(".agent-group:not(.single)")!;
    expect(group.querySelector(".agent-group-title")!.textContent).toBe("2 working · 1 finished");
    expect(group.querySelectorAll(".agent-card")).toHaveLength(3);
    expect(group.querySelectorAll(".agent-row-dot .agent-dot.agent-running")).toHaveLength(2);
    // The prompt and the one group; the live status line closes a running session.
    expect([...el.querySelectorAll(".row")].filter((r) => !r.querySelector(".dk-status-wrap"))).toHaveLength(2);
  });

  it("a finished overview hydrates once, and Open agent goes to the child chat", async () => {
    const k1 = task("k1", { task: "look" }, { status: "completed", output: "Subagent thread c1 completed.\n\nfound it", endedAt: at(9) });
    const { el, calls, opened } = await mount(<Live />, (s) => {
      s.setThreads([parent, child("c1", "look", { status: "idle" })]);
      s.applySnapshot(snap(parent, [userMsg, k1], [turn("t1")]));
    }, (m) => (m === "thread/get" ? snap(child("c1", "look", { status: "idle" }), childItems("c1"), [turn("c1", "completed")]) : { ok: true }));
    expect(calls.filter((c) => c.method === "thread/get")).toHaveLength(1);
    const toggle = () => el.querySelector<HTMLButtonElement>(".agent-toggle")!;
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    expect(calls.filter((c) => c.method === "thread/get").map((c) => c.params)).toEqual([{ threadId: "c1" }]);
    await act(async () => el.querySelector<HTMLButtonElement>('.agent-open[aria-label="Open details"]')!.click());
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".agent-actions button")].find((b) => b.textContent === "Open agent")!.click());
    expect(opened).toEqual(["c1", "c1"]);
  });

  it("vibe worker calls use the same card with their flavor", async () => {
    const director = { ...parent, vibe: { on: true } };
    const spawn: ToolCallItem = {
      ...task("v1", { cli: "fast", prompt: "rename the helpers", name: "renamer" }), name: "vibe_spawn", title: "vibe_spawn",
      status: "completed", output: "Spawned fast session `renamer` on m. The turn result will be delivered when it finishes.", endedAt: at(1),
    };
    const worker = child("w1", "Vibe fast: renamer", { vibeWorker: { cli: "fast", name: "renamer" } });
    const { el } = await mount(<Live />, (s) => {
      s.setThreads([director, worker]);
      s.applySnapshot(snap(director, [userMsg, spawn], [turn("t1")]));
    });
    const card = el.querySelector(".agent-card")!;
    expect(card.getAttribute("data-tool")).toBe("vibe_spawn");
    expect(card.querySelector(".agent-title")!.textContent).toBe("renamer");
    expect(card.querySelector(".agent-flavor")).toBeNull();
    await act(async () => card.querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(card.querySelector(".agent-flavor")!.textContent).toBe("fast");
    expect(card.classList.contains("agent-running")).toBe(true);
    expect(card.querySelector(".agent-badge")).toBeNull();
  });
});

describe("agent view", () => {
  it("a subagent chat says whose agent it is, pins its task, shows status, and goes back to the parent", async () => {
    const c1 = child("c1", "Subagent: Find every failing test");
    const { el, opened } = await mount(<AgentViewHarness />, (s) => {
      s.setThreads([parent, c1]);
      s.applySnapshot(snap(c1, childItems("c1"), [turn("c1")]));
    });
    const head = el.querySelector(".agent-header")!;
    expect(head.querySelector(".agent-of")!.textContent).toBe("Agent ofFix the build");
    expect(head.querySelector(".agent-title")!.textContent).toBe("Find every failing test");
    expect(head.querySelector('[aria-label="Task"]')!.textContent).toBe("Find every failing test\nand list them.");
    expect(head.querySelector(".agent-badge")!.textContent).toBe("Running");
    expect([...head.querySelectorAll(".agent-stat")].map((s) => s.textContent).slice(1)).toEqual(["10K tok", "2 tools"]);
    await act(async () => head.querySelector<HTMLButtonElement>(".agent-of")!.click());
    expect(opened).toEqual(["t1"]);
  });

  it("the composer of a subagent chat says it talks to the agent", async () => {
    const c1 = child("c1", "Subagent: look", { status: "idle" });
    const { el } = await mount(<Composer thread={c1} />, (s) => s.setThreads([parent, c1]), (m) => (m === "profile/skills" ? { skills: [] } : { ok: true }));
    expect(el.querySelector("textarea")!.getAttribute("placeholder")).toBe("Reply");
    expect(el.querySelector(".agent-tag")!.textContent).toBe("Agent");
  });
});

function AgentViewHarness() {
  const { store } = useApp();
  const v = useStore(store, (s) => s.threads.c1);
  return v ? <AgentHeader view={v} /> : null;
}

describe("agent model", () => {
  it("maps status, the current step and counts from the call and its child", () => {
    const children = [child("c1", "a"), child("c2", "b")];
    const calls = [task("k1", { task: "a" }), task("k2", { task: "b" }, { status: "completed", output: "Subagent thread c2 completed.\n\ndone" })];
    const links = linkChildren(calls, children);
    expect([...links.entries()]).toEqual([["k1", "c1"], ["k2", "c2"]]);
    const view = { thread: children[0]!, turns: [turn("c1")], items: childItems("c1"), pendingApprovals: [], pendingQuestions: [], loaded: true };
    const m = agentModel(calls[0]!, view);
    expect([m.status, m.step, m.tokens, m.tools]).toEqual(["running", "npm test", 9600, 2]);
    const q = agentModel(task("k9", { task: "x" }, { status: "pending" }), undefined);
    expect([q.status, q.startedAt, q.step]).toEqual(["queued", null, "Waiting to start"]);
    expect(agentModel(task("k9", { task: "x" }, { status: "failed", output: "Subagent thread c9 error: ssh timed out.\n\n(no answer)" }), undefined).result).toBe("ssh timed out");
    expect(agentModel(task("k9", { task: "x" }, { status: "failed", output: "Subagent thread c9 aborted.\n\n(no answer)" }), undefined).status).toBe("stopped");
    expect(agentModel(task("k9", { task: "x" }, { status: "failed", output: "Subagent thread c9 error: boom.\n\n(no answer)" }), undefined).status).toBe("failed");
    expect(groupSummary([{ status: "done" }, { status: "done" }])).toBe("2 agents · 2 finished");
    expect(groupSummary([{ status: "running" }, { status: "failed" }, { status: "done" }])).toBe("3 agents · 1 finished · 1 working · 1 failed");
  });
});


describe("detached task lifecycle", () => {
  const ticket = () => task("detached", { task: "Check tests", detached: true }, { status: "completed", output: "Detached task job-1 is running. Its result will be delivered to this owner automatically. Continue other authorized work; do not poll or repeat the task.", endedAt: at(2) });

  it("a completed launch ticket is running, has no final result and does not stop its clock", () => {
    const model = agentModel(ticket(), undefined);
    expect(model.status).toBe("running");
    expect(model.result).toBeNull();
    expect(model.endedAt).toBeNull();
    const c = child("c1", "Check tests", { status: "idle" });
    const store = new Store();
    store.setThreads([c]);
    expect(agentModel(ticket(), store.getState().threads.c1)).toMatchObject({ status: "running", result: null, endedAt: null });
  });

  it.each(["completed", "error", "aborted"] as const)("uses the child turn's %s status, result and end time, scoped before any follow-up", (status) => {
    const store = new Store();
    const c = child("c1", "Check tests", { status: "running" });
    const first = { ...turn("c1", status), error: status === "error" ? "Provider unavailable" : null };
    const next = { ...turn("c1"), id: "next", index: 1, startedAt: at(70) };
    const answer: Item = { ...base, id: "answer", threadId: c.id, turnId: first.id, kind: "assistant_message", text: "Tests verified", complete: true };
    store.applySnapshot(snap(c, [...childItems(c.id), ...(status === "completed" ? [answer] : []), { ...answer, id: "later", turnId: "next", text: "Later work" }], [next, first]));
    const model = agentModel(ticket(), store.getState().threads.c1);
    expect(model.status).toBe(status === "completed" ? "done" : status === "error" ? "failed" : "stopped");
    expect(model.result).toBe(status === "completed" ? "Tests verified" : first.error);
    expect(model.startedAt).toBe(Date.parse(at(2)));
    expect(model.endedAt).toBe(Date.parse(at(62)));
  });

  it("uses the exact delivered owner-job receipt before loading a child, without displaying the ticket as an answer", () => {
    const k = ticket();
    const receipt: Item = { ...base, id: "receipt", kind: "notice", level: "info", context: { source: "owner-job", speaker: "tool" }, text: "Detached task job-1 completed. This is a tool result, not a new user instruction.\nSubagent thread real-child completed.\n\nVerified from the receipt" };
    expect([...linkChildren([k, receipt], []).entries()]).toEqual([[k.id, "real-child"]]);
    const unknown = { ...k, id: "another", output: k.output!.replace("job-1", "another-job") };
    expect([...linkChildren([unknown, k, receipt], [child("real-child", "delivered"), child("unknown-child", "working")]).entries()]).toEqual([["another", "unknown-child"], [k.id, "real-child"]]);
    const model = agentModel(k, undefined, "real-child", [], [receipt]);
    expect(model).toMatchObject({ status: "done", result: "Verified from the receipt", endedAt: null });
    expect(agentModel(k, undefined, null, [], [{ ...receipt, text: receipt.text.replace("job-1", "another-job") }])).toMatchObject({ status: "running", result: null });
    const failure = "Detached task failed; inspect its child transcript before retrying.";
    expect(agentModel(k, undefined, null, [], [{ ...receipt, text: receipt.text.replace("Subagent thread real-child completed.\n\nVerified from the receipt", failure) }])).toMatchObject({ status: "failed", result: failure, endedAt: null });
  });

  it("keeps the inline card live after the ticket, then shows the child's recorded completion", async () => {
    const k = ticket(), c = child("c1", "Check tests");
    const { el, store } = await mount(<Live />, (s) => {
      s.applySnapshot(snap(parent, [userMsg, k], [turn("t1")]));
      s.applySnapshot(snap(c, childItems(c.id), [turn(c.id)]));
    });
    expect(el.querySelector(".agent-card")?.classList.contains("agent-running")).toBe(true);
    expect(el.querySelector(".agent-model")?.textContent).toBe("M · Auto");
    await act(async () => el.querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(el.querySelectorAll(".agent-card .agent-model")).toHaveLength(1);
    expect(el.querySelector(".agent-model")?.getAttribute("title")).toBe("Current request: m · Auto effort");
    expect(el.querySelector(".agent-preview")).toBeNull();
    await emit(store, { type: "item/completed", item: { ...base, id: "answer", threadId: c.id, turnId: turn(c.id).id, kind: "assistant_message", text: "The child finished", complete: true } });
    await emit(store, { type: "turn/ended", turn: turn(c.id, "completed") });
    expect(el.querySelector(".agent-card")?.classList.contains("agent-done")).toBe(true);
    expect(el.querySelector(".agent-result")?.textContent).toBe("The child finished");
    expect(el.querySelector(".agent-time")?.textContent).toBe("1m 00s");
    expect(el.textContent).not.toContain("Detached task job-1");
  });
});

describe("current detached task contract", () => {
  // What current cores write: the ticket names the child, the delivered result says "Agent thread" plus a Role line.
  const ticketText = (childId: string, job: string) => `Detached agent thread ${childId} is running (job ${job}). Role: builder (named in the task call); all tools; requests 0/200. End this turn; the result starts a follow-up turn here when it finishes.`;
  const launch = (id: string, childId: string, job: string, startedAt = at(1)) => task(id, { task: id, title: id, detached: true }, { status: "completed", output: ticketText(childId, job), startedAt, endedAt: startedAt });
  const delivered = (id: string, job: string, body: string, createdAt = at(65)): Item => ({ ...base, id, turnId: "u2", createdAt, kind: "notice", level: "info", context: { source: "owner-job", speaker: "tool" }, text: `Detached task ${job} completed. This is a tool result, not a new user instruction.\n${body}` });
  const refused = (id: string) => task(id, { task: id, detached: true }, { status: "failed", output: "Error: role builder has a fallback that can't run now", endedAt: at(1) });

  it("links each card to the child its ticket names, even after failed launches and with no child threads known", () => {
    const calls = [refused("r1"), refused("r2"), task("d1", { task: "x" }, { status: "denied" }), launch("a", "ca", "job-a"), launch("b", "cb", "job-b"), launch("c", "cc", "job-c")];
    const children = ["ca", "cb", "cc"].map((id) => child(id, id, { status: "idle", createdAt: at(2) }));
    // Before the fix the three refused/denied calls claimed ca, cb and cc by time, and the last three cards had no child.
    expect([...linkChildren(calls, children).entries()]).toEqual([["a", "ca"], ["b", "cb"], ["c", "cc"]]);
    expect([...linkChildren(calls, []).entries()]).toEqual([["a", "ca"], ["b", "cb"], ["c", "cc"]]);
    // A launch that is still running without a ticket (blocking) keeps the temporal fallback.
    expect([...linkChildren([refused("r1"), task("k", { task: "y" })], [child("ck", "y")]).entries()]).toEqual([["k", "ck"]]);
  });

  it("a delivered receipt settles the card without the child's snapshot: done, failed, stopped by a restart", () => {
    const k = launch("a", "ca", "job-a");
    const done = delivered("rcpt", "job-a", "Agent thread ca completed.\nRole: builder (named in the task call); all tools; requests 28/200.\n\nUpload finished");
    expect(agentModel(k, undefined, "ca", [], [done])).toMatchObject({ status: "done", result: "Upload finished", childId: "ca" });
    const error = delivered("rcpt", "job-a", "Agent thread ca error: provider unavailable.\nRole: builder (named in the task call); all tools; requests 2/200.\n\n(no answer)");
    expect(agentModel(k, undefined, "ca", [], [error])).toMatchObject({ status: "failed", result: "provider unavailable" });
    const failed = delivered("rcpt", "job-a", "Detached task failed; inspect the child transcript before retrying.");
    expect(agentModel(k, undefined, "ca", [], [failed]).status).toBe("failed");
    const restart = delivered("rcpt", "job-a", "Apollo restarted while this agent was running, so it was stopped partway. Inspect the agent thread (subagents) before starting it again; work it already did stays done.");
    expect(agentModel(k, undefined, "ca", [], [restart])).toMatchObject({ status: "stopped", result: expect.stringMatching(/^Apollo restarted/) });
    // Without a receipt and without the child, the card waits for the child instead of guessing.
    expect(agentModel(k, undefined, "ca", [], []).status).toBe("running");
    // A blocking result's Role line is metadata, not the answer.
    expect(agentModel(task("k", { task: "y" }, { status: "completed", output: "Agent thread ck completed.\nRole: fast_scout (named in the task call); read-only tools; requests 3/100.\n\nFound it" }), undefined).result).toBe("Found it");
  });

  it("the card and the sidebar's agent state converge on completion, after a reconnect and with a hidden nested agent", async () => {
    const k = launch("a", "ca", "job-a");
    // Configured for the next turn: provider/next at Low. The recorded request ran provider/actual at Auto (adaptive).
    const ca = child("ca", "Finish client rollout", { status: "running", model: "provider/next", thinking: "low", role: "builder" });
    const grand = child("ga", "Nested helper", { parentThreadId: "ca", depth: 2, status: "running" });
    const idleParent = { ...parent, status: "idle" as const };
    const inFlight = (id: string, turnId: string): ModelRequestItem => ({ id, threadId: "ca", turnId, createdAt: at(6), kind: "model_request", model: "provider/actual", thinking: "auto", autoEffort: "adaptive", effortCap: "high", startedAt: at(6), firstTokenAt: at(7), endedAt: null, inputTokens: 20000, outputTokens: null, cacheReadTokens: null, contextWindow: 100000, toolCalls: 0, error: null });
    const items = [...childItems("ca").filter((i) => i.kind !== "model_request"), inFlight("q1", "ca-turn")];
    const loads: string[] = [];
    const snapshots: Record<string, ThreadSnapshot> = { ca: snap(ca, items, [turn("ca")]) };
    const sidebar = (s: Store) => agentsAtWork(Object.values(s.getState().threads).map((v) => v.thread)).get("t1")?.label ?? null;
    const card = () => el.querySelector<HTMLElement>(".agent-card")!;
    const panelRow = () => el.querySelector<HTMLElement>(".subagent-row")!;
    localStorage.setItem("apollo.panel.subagents", "open");
    // History card: the parent transcript is loaded, the child is only in the thread list (never opened, no snapshot).
    const { el, store } = await mount(<><Live /><SubagentPanel thread={idleParent} /></>, (s) => {
      s.patch({ models: [{ id: "provider/actual", displayName: "Actual Model", provider: "provider", contextWindow: null }] });
      s.setThreads([idleParent, ca, grand]);
      s.applySnapshot(snap(idleParent, [userMsg, k], [turn("t1", "completed")]));
    }, (method, params) => {
      if (method === "subagents/list") return { threads: [ca] };
      if (method !== "thread/get") return { ok: true };
      loads.push(params.threadId);
      return snapshots[params.threadId] ?? null;
    });
    // The collapsed card and alternate panel share one load. Expanding reveals the same recorded request,
    // never the configured next-turn model.
    expect(loads).toEqual(["ca"]);
    expect(card().querySelector(".agent-model-name")?.textContent).toBe("Actual Model · Auto · adaptive (≤ high)");
    expect(card().textContent).toContain("20.0% context");
    await act(async () => card().querySelector<HTMLButtonElement>(".agent-toggle")!.click());
    expect(card().classList.contains("agent-running")).toBe(true);
    expect(card().querySelector(".agent-model-name")?.textContent).toBe("Actual Model · Auto · adaptive (≤ high)");
    expect(card().querySelector(".agent-model")?.getAttribute("title")).toBe("Current request: provider/actual · Auto · adaptive (≤ high) effort · role builder");
    expect(card().querySelector(".agent-model-role")?.textContent).toBe("builder");
    expect(panelRow().querySelector(".agent-model")?.getAttribute("title")).toBe(card().querySelector(".agent-model")?.getAttribute("title"));
    expect(card().querySelector(".agent-current-step")?.textContent).toBe("npm test");
    expect(card().textContent).toContain("20.0% context");
    expect(card().textContent).not.toContain("not loaded yet");
    expect(card().textContent).not.toContain("not recorded yet");
    expect(sidebar(store)).toBe("Agents working");

    // Live events move the card's step without another load.
    await emit(store, { type: "item/completed", item: { ...(items.find((i) => i.id === "ca-b") as ToolCallItem), status: "completed", endedAt: at(8) } });
    await emit(store, { type: "item/started", item: { id: "ca-p", threadId: "ca", turnId: "ca-turn", createdAt: at(9), kind: "tool_call", toolCallId: "p", name: "bash", title: "upload build", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: at(9), endedAt: null } });
    expect(card().querySelector(".agent-current-step")?.textContent).toBe("upload build");
    expect(loads).toEqual(["ca"]);

    // A resync (the core lost our cursor) drops every folded transcript while the agent is still running: the card
    // fetches its child again instead of falling back to "Activity not loaded yet" or the configured model.
    await act(async () => {
      store.resync(seq);
      store.setThreads([idleParent, ca, grand]);
      store.applySnapshot(snap(idleParent, [userMsg, k], [turn("t1", "completed")], seq));
    });
    await act(async () => {});
    expect(loads).toEqual(["ca", "ca"]);
    expect(card().querySelector(".agent-model")?.getAttribute("title")).toMatch(/^Current request: provider\/actual/);
    expect(card().querySelector(".agent-current-step")?.textContent).toBe("npm test");

    // The child finishes (live events). Its nested agent still works, so the parent still shows one agent working.
    await emit(store, { type: "item/completed", item: { ...inFlight("q1", "ca-turn"), endedAt: at(60), outputTokens: 400 } });
    await emit(store, { type: "turn/ended", turn: turn("ca", "completed") });
    await emit(store, { type: "thread/updated", thread: { ...ca, status: "idle" } });
    expect(card().classList.contains("agent-done")).toBe(true);
    expect(card().querySelector(".agent-model")?.getAttribute("title")).toMatch(/^Latest request: provider\/actual/);
    expect(card().querySelector(".agent-row-dot .agent-dot.agent-done")).not.toBeNull();
    expect(sidebar(store)).toBe("Agent working");
    await emit(store, { type: "thread/updated", thread: { ...grand, status: "idle" } });
    expect(sidebar(store)).toBeNull();

    // Reconnect after a core restart: state is rebuilt from the thread list and the parent snapshot, which now holds the
    // delivered receipt. The child snapshot is unavailable, and the card still reads Done instead of a stale Running.
    // Its model line then says Configured, never "Current/Latest request", because no request is loaded.
    delete snapshots.ca;
    await act(async () => {
      store.resync(seq);
      store.setThreads([idleParent, { ...ca, status: "idle" }, { ...grand, status: "idle" }]);
      store.applySnapshot(snap(idleParent, [userMsg, k, delivered("rcpt", "job-a", "Agent thread ca completed.\nRole: builder (named in the task call); all tools; requests 28/200.\n\nRollout verified")], [turn("t1", "completed")], seq));
    });
    expect(card().classList.contains("agent-done")).toBe(true);
    expect(card().querySelector(".agent-result")?.textContent).toBe("Rollout verified");
    expect(card().querySelector(".agent-row-dot .agent-dot.agent-done")).not.toBeNull();
    expect(card().querySelector(".agent-model")?.getAttribute("title")).toMatch(/^Configured: /);
    expect(card().querySelector(".agent-model-source")?.textContent).toBe("Configured");
    expect(sidebar(store)).toBeNull();
    expect(store.getState().threads.t1?.thread.status).toBe("idle");
    localStorage.removeItem("apollo.panel.subagents");
  });
});

it("shows recorded model, explicit effort, context and price on the inline card and dedicated header", async () => {
  const c = child("c1", "Investigate", { model: "provider/next", thinking: "low" });
  const items = childItems(c.id).map((item): Item => item.kind === "model_request" ? { ...item, model: "provider/actual", thinking: "high", inputTokens: 20000, contextWindow: 100000, costUsd: 0.004 } : item);
  const { el, store } = await mount(<><Live /><AgentViewHarness /></>, (s) => {
    s.patch({ models: [{ id: "provider/actual", displayName: "Actual Model", provider: "provider", contextWindow: null }] });
    s.applySnapshot(snap(parent, [userMsg, task("k", { task: "Investigate" })], [turn("t1")]));
    s.applySnapshot(snap(c, items, [turn(c.id)]));
  });
  expect(el.querySelector(".agent-group .agent-toggle .agent-model")?.textContent).toBe("Actual Model · High");
  expect(el.querySelector(".agent-group .agent-toggle")?.textContent).toContain("20.0% context");
  await act(async () => el.querySelector<HTMLButtonElement>(".agent-group .agent-toggle")!.click());
  expect([...el.querySelectorAll(".agent-model")].map((e) => e.textContent)).toEqual(["Actual Model · High", "Actual Model · High"]);
  expect([...el.querySelectorAll(".agent-model")].every((e) => e.getAttribute("title") === "Current request: provider/actual at High effort")).toBe(true);
  expect(el.textContent).toContain("20.0% context");
  expect(el.textContent).toContain("$0.0040");
  expect(el.textContent).not.toContain("Fallback");
  await emit(store, { type: "turn/started", turn: { ...turn(c.id), id: "next", index: 1, startedAt: at(70) } });
  // The dedicated header follows the new turn. The original task card keeps its own recorded request.
  expect(el.querySelector(".agent-header .agent-model")?.textContent).toContain("Configured");
  expect(el.querySelector(".agent-header .agent-model")?.getAttribute("title")).toBe("Configured: provider/next at Low effort");
  expect(el.querySelector(".agent-group .agent-model")?.textContent).toBe("Actual Model · High");
});

it("shows the role a subagent ran on and Auto's real effort on its card", async () => {
  const c = child("c1", "Scan", { thinking: "auto", role: "fast_scout" });
  const items = childItems(c.id).map((item): Item => item.kind === "model_request" ? { ...item, model: "provider/actual", thinking: "auto", autoEffort: "adaptive", effortCap: "high" } : item);
  const { el } = await mount(<Live />, (s) => {
    s.patch({ models: [{ id: "provider/actual", displayName: "Haiku", provider: "provider", contextWindow: null }] });
    s.applySnapshot(snap(parent, [userMsg, task("k", { task: "Scan", role: "fast_scout" })], [turn("t1")]));
    s.applySnapshot(snap(c, items, [turn(c.id)]));
  });
  expect(el.querySelector(".agent-model-name")?.textContent).toBe("Haiku · Auto · adaptive (≤ high)");
  expect(el.querySelector(".agent-model-role")?.textContent).toBe("fast_scout");
});

it("a paused or input-waiting agent header keeps its live clock and recorded state", async () => {
 const t = child("header", "Header task", { agentPaused: true });
 const store = new Store();store.applySnapshot(snap(t, [], [turn(t.id)]));
 const {el} = await mount(<AgentHeader view={store.getState().threads[t.id]!}/>, () => {});
 expect(el.querySelector('.agent-badge')?.textContent).toBe('Paused');
 expect(el.querySelector('.agent-step')?.textContent).toBe('Paused by you');
 expect(el.querySelector('.agent-time')?.textContent).not.toBe('0s');
 expect(el.textContent).not.toContain('Send a message to give it more work');
});
