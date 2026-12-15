// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Item, ModelRequestItem, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { RunPanels, SubagentsTab, TodoPanel } from "../views/RunPanels";
import { StatusLine } from "../views/StatusLine";
import { cacheHit, shortPath, timeSpent, tokenRate, tokenTotal, turnTime } from "../views/runStats";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const thread: Thread = {
  id: "t1", title: "Fix the login bug", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/gpt-sol", thinking: "high",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", usage: null,
};

function request(over: Partial<ModelRequestItem>): ModelRequestItem {
  return {
    id: `r${Math.random()}`, threadId: "t1", turnId: "u1", createdAt: "2026-01-01T00:00:00Z", kind: "model_request", model: "litellm/gpt-sol", thinking: null,
    startedAt: "2026-01-01T00:00:00Z", firstTokenAt: null, endedAt: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCalls: 0, error: null,
    ...over,
  };
}

const turn = (over: Partial<Turn>): Turn => ({ id: "u1", threadId: "t1", index: 0, status: "completed", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:05Z", error: null, ...over });

async function mount(node: ReactNode, opts: { setup?: (store: Store) => void; answer?: (method: string, params: unknown) => unknown } = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const opened: string[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return opts.answer?.(method, params) ?? { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({ connState: "open" });
  store.patch({ models: [{ id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000 }], connections: [{ id: "local", kind: "local", name: "Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  opts.setup?.(store);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, openThread: (id) => opened.push(id) }}>{n}</AppContext>));
  await render(node);
  const seg = (id: string) => el.querySelector(`.seg-${id}`)?.textContent ?? null;
  return { el, calls, opened, store, render, seg };
}

const snapshot = (t: Thread, items: Item[], turns: Turn[] = []) => ({ thread: t, turns, items, pendingApprovals: [], pendingQuestions: [], seq: 1 });

it("computes token total, tok/s from the first token, cache hit and time spent from recorded data only", () => {
  const items: Item[] = [
    request({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, endedAt: "2026-01-01T00:00:05Z", firstTokenAt: "2026-01-01T00:00:01Z" }),
    request({ inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1500, firstTokenAt: "2026-01-01T00:00:10Z", endedAt: "2026-01-01T00:00:16Z" }),
  ];
  expect(tokenTotal(items)).toBe(3500);
  expect(tokenRate(items)).toBe(50); // 300 tokens over the 6 s after the first token
  expect(cacheHit(items)).toBe(75);
  // A request still streaming does not change the rate; one without timings gives none.
  expect(tokenRate([...items, request({ firstTokenAt: "2026-01-01T00:00:20Z" })])).toBe(50);
  expect(tokenRate([request({ outputTokens: 10, endedAt: "2026-01-01T00:00:05Z" })])).toBeNull();
  expect(tokenRate([request({ outputTokens: 240, firstTokenAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.001Z" })])).toBeNull();
  expect(tokenTotal([])).toBeNull();
  expect(cacheHit([request({ inputTokens: 10, cacheReadTokens: 0 })])).toBeNull();
  const now = Date.parse("2026-01-01T00:10:00Z");
  expect(timeSpent([turn({}), turn({ id: "u2", status: "running", startedAt: "2026-01-01T00:09:30Z", endedAt: null })], now)).toBe(95_000);
  expect(shortPath("/Users/alex/Projects/apollo")).toBe("~/Projects/apollo");
  expect(shortPath("C:\\Users\\alex\\code")).toBe("~\\code");
  expect(shortPath("/srv/" + "x".repeat(60))).toHaveLength(40);
});

it("a running request shows Apollo's marked estimate of its size until the provider counts it", async () => {
  const busy: Thread = { ...thread, status: "running" };
  const turn = { id: "u1", threadId: "t1", index: 0, status: "running", startedAt: "2026-01-01T00:00:00Z", endedAt: null, error: null } as Turn;
  const ui = await mount(<StatusLine thread={busy} />, { setup: (s) => { s.setThreads([busy]); s.applySnapshot(snapshot(busy, [request({ endedAt: null, inputTokens: null, outputTokens: null, estimatedInputTokens: 100_000, contextWindow: 400_000 })], [turn])); } });
  expect(ui.el.querySelector(".status-toggle")!.textContent).toBe("~25%");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.seg("stats")).toContain("~25.0%/400K");
  expect(ui.seg("stats")).not.toContain("Context unknown");
});

it("shows only segments with data: quiet micro-footer at rest, full measured details when expanded", async () => {
  const ui = await mount(<StatusLine thread={thread} />);
  expect(ui.seg("model")).toBeNull(); // The picker chip already shows the configured model; the footer does not repeat it.
  expect(ui.seg("ran")).toBeNull();
  expect(ui.el.querySelector(".status-toggle")!.textContent).toBe("Details");
  expect(ui.el.querySelector(".status-summary")!.textContent).not.toMatch(/Running|Last ran|Provider default|High|Context unknown/);
  expect(ui.seg("title")).toBeNull();
  expect(ui.el.querySelector<HTMLElement>(".status-details")!.hidden).toBe(true);
  for (const id of ["mode", "stream", "path", "git", "pr", "cost", "tokens", "rate", "cache", "time", "subagents"]) expect(ui.seg(id), id).toBeNull();
  expect(ui.calls.some((c) => c.method === "thread/workspace")).toBe(false);
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.seg("stats")).toBe("Context unknown · 400K capacity");
  expect(ui.seg("model")).toBe("[High] GPT Sol");
});

it("keeps technical segments behind a disclosure and preserves measured metrics", async () => {
  const project = { ...thread, projectRoot: "/Users/alex/Projects/apollo", mode: "plan" as const, usage: { inputTokens: 100_000, outputTokens: 900, cacheReadTokens: 0, contextWindow: 400_000, modelId: "litellm/gpt-sol", costUsd: 0.4 } };
  const items: Item[] = [
    request({ inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1000, firstTokenAt: "2026-01-01T00:00:10Z", endedAt: "2026-01-01T00:00:16Z" }),
    request({ firstTokenAt: "2026-01-01T00:00:20Z" }),
  ];
  const child: Thread = { ...thread, id: "c1", title: "Child", parentThreadId: "t1", lineageKind: "subagent", status: "running" };
  const ui = await mount(<StatusLine thread={project} />, {
    setup: (s) => { s.setThreads([project, child]); s.applySnapshot(snapshot(project, items, [turn({})])); },
    answer: (m) => (m === "thread/workspace" ? { branch: "main", staged: 1, unstaged: 2, untracked: 3, pr: "https://github.com/o/r/pull/42" } : undefined),
  });
  expect(ui.calls.filter((c) => c.method === "thread/workspace")).toEqual([{ method: "thread/workspace", params: { threadId: "t1" } }]);
  expect(ui.el.querySelector<HTMLElement>(".status-details")!.hidden).toBe(true);
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  const order = [...ui.el.querySelectorAll(".status-left .seg")].map((s) => s.className.replace("seg seg-", ""));
  expect(order).toEqual(["model", "provider", "mode", "connection", "path", "git", "pr", "cost", "tokens", "subagents"]);
  expect(ui.el.querySelector(".status-left")!.textContent).not.toMatch(/cached|1m 05s/);
  expect(ui.seg("mode")).toBe("Plan");
  expect(ui.seg("stream")).toBeNull(); // Stale unended request in an idle chat is not live.
  expect(ui.seg("path")).toBe("/Users/alex/Projects/apollo");
  expect(ui.seg("git")).toBe("main +1 *2 ?3");
  expect(ui.seg("pr")).toBe("#42");
  expect(ui.seg("stats")).toBe("25.0%/400K · 50.0 tok/s · 50% cached · 1m 05s");
  expect(ui.seg("cost")).toBe("$0.40");
  expect(ui.seg("tokens")).toBe("2K total tokens");
  expect(ui.seg("rate")).toBeNull();
  expect(ui.seg("cache")).toBeNull();
  expect(ui.seg("time")).toBeNull();
  expect(ui.seg("subagents")).toBe("1 agent");
  // Refetched on window focus, not on a timer.
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(ui.calls.filter((c) => c.method === "thread/workspace")).toHaveLength(2);
});

it("starts the todo list collapsed to its done summary and current step, and remembers when it is opened", async () => {
  localStorage.removeItem("apollo.panel.todos");
  const todos = [
    { id: "1", text: "Read the code", status: "done" as const },
    { id: "2", text: "Fix it", status: "in_progress" as const },
    { id: "3", text: "Test it", status: "pending" as const },
  ];
  const ui = await mount(<TodoPanel todos={todos} />);
  expect(ui.el.querySelector(".todo-summary")!.textContent).toBe("1/3 done");
  expect(ui.el.querySelector(".todo-list")).toBeNull();
  expect(ui.el.querySelector(".todo-current")!.textContent).toBe("Fix it");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".run-panel-head")!.click());
  expect([...ui.el.querySelectorAll(".todo")].map((li) => li.className)).toEqual(["todo todo-done", "todo todo-in_progress", "todo todo-pending"]);
  // Opened stays open when the chat is closed and opened again.
  await ui.render(<TodoPanel todos={[]} />);
  await ui.render(<TodoPanel todos={todos} />);
  expect(ui.el.querySelector(".todo-list")).not.toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".run-panel-head")!.click());
  expect(ui.el.querySelector(".todo-list")).toBeNull();
  // Collapsed stays collapsed when the chat is closed and opened again.
  await ui.render(<TodoPanel todos={[]} />);
  expect(ui.el.querySelector(".todo-panel")).toBeNull();
  await ui.render(<TodoPanel todos={todos} />);
  expect(ui.el.querySelector(".todo-list")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".run-panel-head")!.click());
  expect(ui.el.querySelector(".todo-list")).not.toBeNull();
});

it("the Subagents tab lists subagents with tokens, tool calls and elapsed time, opens one on click, and the composer shows no history row", async () => {
  const child: Thread = { ...thread, id: "c1", title: "Search the repo", parentThreadId: "t1", lineageKind: "subagent", status: "idle", usage: { inputTokens: 5000, outputTokens: 100, cacheReadTokens: 0, contextWindow: null, costUsd: null } };
  const tool = { id: "i1", threadId: "c1", turnId: "u1", createdAt: "2026-01-01T00:00:00Z", kind: "tool_call", toolCallId: "x", name: "grep", title: "grep", tier: "read", status: "completed", input: {}, content: [], locations: [], output: "", error: null, startedAt: null, endedAt: null } as Item;
  const answer = (m: string, p: unknown) =>
    m === "subagents/list" ? { threads: [child] }
    : m === "thread/get" && (p as { threadId: string }).threadId === "c1" ? snapshot(child, [tool, request({ threadId: "c1", inputTokens: 6000, outputTokens: 1000 })], [turn({ threadId: "c1", endedAt: "2026-01-01T00:00:42Z" })])
    : undefined;
  const docked = await mount(<RunPanels thread={thread} />, { setup: (s) => { s.setThreads([thread]); s.applySnapshot(snapshot(thread, [{ ...tool, id: "i0", threadId: "t1", name: "task", title: "task" } as Item])); }, answer });
  await act(async () => {});
  expect(docked.el.querySelector(".subagent-panel")).toBeNull();
  // A paged chat may not hold the turn that launched its agents: the tab lists them anyway.
  const ui = await mount(<SubagentsTab thread={thread} />, {
    setup: (s) => { s.setThreads([thread]); s.applySnapshot(snapshot(thread, [])); },
    answer,
  });
  await act(async () => {});
  await act(async () => {});
  expect(ui.calls.map((c) => c.method)).toEqual(["subagents/list", "thread/get"]);
  const row = ui.el.querySelector<HTMLButtonElement>(".subagent-row")!;
  expect(row.querySelector(".subagent-title")!.textContent).toBe("Search the repo");
  expect([...row.querySelectorAll(".subagent-stat")].map((s) => s.textContent)).toEqual(["7K tok", "1 tool", "42s", "1.5% context"]);
  expect(ui.el.querySelector(".subagent-panel .run-panel-head")!.textContent).toBe("History (1)");
  await act(async () => row.click());
  expect(ui.opened).toEqual(["c1"]);
  // A chat that never delegated: the composer asks nothing, the tab says so plainly.
  const empty = await mount(<RunPanels thread={{ ...thread, id: "t9" }} />);
  expect(empty.calls).toEqual([]);
  expect(empty.el.querySelector(".subagent-panel")).toBeNull();
  const none = await mount(<SubagentsTab thread={{ ...thread, id: "t9" }} />, { answer: (m) => (m === "subagents/list" ? { threads: [] } : undefined) });
  await act(async () => {});
  expect(none.el.textContent).toBe("No subagents in this chat yet.");
});


it("the Subagents tab leaves out failed agents, whether their chat is loaded or only the core knows", async () => {
  const child = (id: string, extra: Partial<Thread> = {}): Thread => ({ ...thread, id, title: id, parentThreadId: "t1", lineageKind: "subagent", status: "idle", ...extra });
  const threads = [child("good"), child("listedFail"), child("errorStatus", { status: "error" }), child("loadedFail")];
  const answer = (m: string, p: unknown) => {
    if (m === "subagents/list") return { threads, failed_v1: ["listedFail"] };
    if (m !== "thread/get") return undefined;
    const id = (p as { threadId: string }).threadId;
    return snapshot(threads.find((t) => t.id === id)!, [], [turn({ threadId: id, status: id === "loadedFail" ? "error" : "completed", endedAt: "2026-01-01T00:00:42Z" })]);
  };
  const ui = await mount(<SubagentsTab thread={thread} />, { setup: (s) => { s.setThreads([thread]); s.applySnapshot(snapshot(thread, [])); }, answer });
  await act(async () => {});
  await act(async () => {});
  await act(async () => {});
  expect([...ui.el.querySelectorAll(".subagent-title")].map((e) => e.textContent)).toEqual(["good"]);
  expect(ui.el.querySelector(".subagent-panel .run-panel-head")!.textContent).toBe("History (1)");
  // Only failed agents: the tab says so without claiming the chat never delegated.
  const only = await mount(<SubagentsTab thread={{ ...thread, id: "t2" }} />, { answer: (m) => (m === "subagents/list" ? { threads: [child("x", { parentThreadId: "t2" })], failed_v1: ["x"] } : undefined) });
  await act(async () => {});
  expect(only.el.textContent).toBe("No current or finished subagents.");
});

it("collapses completed todos without losing their history or hiding new work", async () => {
  const todos = [{ id: "done", text: "Verified change", status: "done" as const }];
  const ui = await mount(<TodoPanel todos={todos} />);
  expect(ui.el.querySelector(".todo-list")).toBeNull();
  expect(ui.el.textContent).toContain("1/1 done");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".run-panel-head")!.click());
  expect(ui.el.querySelector(".todo-list")!.textContent).toContain("Verified change");
  await ui.render(<TodoPanel todos={[...todos, { id: "next", text: "Next step", status: "in_progress" }]} />);
  expect(ui.el.querySelector(".todo-panel")!.classList.contains("is-idle")).toBe(false);
});

it("shows subscription billing, or this chat's reported spend and the provider's balance, without estimates", async () => {
  const sub = { ...thread, model: "claude/sonnet" };
  const s1 = await mount(<StatusLine thread={sub} />, {
    setup: (s) => s.patch({ connState: "open", models: [{ id: "claude/sonnet", provider: "claude", contextWindow: 200_000 }] }),
    answer: (m) => m === "plugin/claude-agent/auth/status" ? { phase: "connected", account: { plan: "Claude Max", label: null }, flow: null, message: null } : undefined,
  });
  await act(async () => s1.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(s1.seg("billing")).toBe("Subscription");
  const paid = { ...thread, model: "openrouter/x/y" };
  const priced = [request({ model: "openrouter/x/y", endedAt: "2026-01-01T00:00:02Z", costUsd: 0.25 }), request({ model: "openrouter/x/y", endedAt: "2026-01-01T00:00:04Z", costUsd: 0.5 })];
  const s2 = await mount(<StatusLine thread={paid} />, {
    setup: (s) => { s.patch({ connState: "open", models: [{ id: "openrouter/x/y", provider: "openrouter", contextWindow: 200_000 }] }); s.applySnapshot(snapshot(paid, priced)); },
    answer: (m) => (m === "plugin/model-openrouter/auth/status" ? { phase: "connected", account: { label: "$17.50 credit left", plan: "pay-as-you-go" }, flow: null, message: null } : undefined),
  });
  await act(async () => s2.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  await act(async () => {});
  expect(s2.seg("billing")).toBe("$0.75 spent · $17.50 credit left");
  const unpriced = await mount(<StatusLine thread={paid} />, { setup: (s) => s.patch({ models: [{ id: "openrouter/x/y", provider: "openrouter", contextWindow: 200_000 }] }) });
  await act(async () => unpriced.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(unpriced.seg("billing")).toBe("Pay-as-you-go");
});


it("retains paid chat spend after switching to a subscription route", async () => {
  const current = { ...thread, model: "claude/sonnet" };
  const ui = await mount(<StatusLine thread={current} />, {
    setup: s => { s.patch({ connState: "open", models: [{ id: "claude/sonnet", provider: "claude", contextWindow: 200000 }] }); s.applySnapshot(snapshot(current, [request({ model: "openrouter/x", endedAt: "2026-01-01T00:00:02Z", costUsd: 0.25 }), request({ model: "claude/sonnet", endedAt: "2026-01-01T00:00:04Z" })])); },
    answer: m => m === "plugin/claude-agent/auth/status" ? { phase: "connected", account: { plan: "Claude Max", label: null }, flow: null, message: null } : undefined,
  });
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.seg("billing")).toBe("Subscription · $0.25 spent");
});

it("gives an agent run no speed, shows the last reply's time with the chat total in details, and keeps the meter by the context", async () => {
  const tool = (startedAt: string): ToolCallItem => ({ id: `c${startedAt}`, threadId: "t1", turnId: "u2", createdAt: startedAt, kind: "tool_call", toolCallId: "x", name: "bash", title: "bash",
    tier: "exec", status: "completed", input: {}, content: [], locations: [], output: "", error: null, startedAt, endedAt: startedAt } as ToolCallItem);
  // A Claude/Codex run is recorded as one request spanning its tools: 942 tokens over 15 minutes is not a speed.
  const run = request({ turnId: "u2", inputTokens: 100_000, outputTokens: 942, cacheReadTokens: 99_000, firstTokenAt: "2026-01-02T00:00:05Z", endedAt: "2026-01-02T00:15:10Z" });
  expect(tokenRate([run, tool("2026-01-02T00:03:00Z")])).toBeNull();
  expect(tokenRate([run, tool("2026-01-01T23:59:00Z")])).not.toBeNull(); // a tool before the request does not count
  const turns = [turn({}), turn({ id: "u2", index: 1, startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:15:12Z" })];
  expect(turnTime(turns, 0)).toBe(912_000);
  expect(turnTime([...turns, turn({ id: "u3", index: 2, status: "running", startedAt: "2026-01-03T00:00:00Z", endedAt: null })], Date.parse("2026-01-03T00:00:42Z"))).toBe(42_000);
  const ui = await mount(<StatusLine thread={thread} />, { setup: (s) => { s.setThreads([thread]); s.applySnapshot(snapshot(thread, [run, tool("2026-01-02T00:03:00Z")], turns)); } });
  expect(ui.el.querySelector(".status-toggle")!.textContent).toBe("25%");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.seg("stats")).toBe("25.0%/400K · 99% cached · 15m 12s");
  const stats = ui.el.querySelector(".seg-stats")!;
  expect(stats.childNodes[1]).toBe(stats.querySelector(".meter")); // right after the context figure
  expect(ui.seg("time")).toBe("16m 17s across 2 turns");
});

it("shows the real effort state in Status details, and the role a subagent runs on", async () => {
  const scout: Thread = { ...thread, thinking: "auto", role: "fast_scout" };
  const cases: [Partial<ModelRequestItem>, string][] = [
    [{ thinking: "auto", autoEffort: "adaptive", effortCap: "high" }, "[Auto · adaptive (≤ high)]"],
    [{ thinking: "auto", autoEffort: "adaptive" }, "[Auto · adaptive (no cap)]"],
    [{ thinking: "medium", autoEffort: "picked" }, "[Auto → medium]"],
    [{ thinking: "max" }, "[Max]"],
  ];
  for (const [over, label] of cases) {
    const ui = await mount(<StatusLine thread={scout} />, { setup: (s) => { s.setThreads([scout]); s.applySnapshot(snapshot(scout, [request({ ...over, endedAt: "2026-01-01T00:00:16Z" })], [turn({})])); } });
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
    expect(ui.el.querySelector(".seg-effort")?.textContent).toBe(label);
    expect(ui.seg("role")).toBe("fast_scout");
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
});

it("cache clock counts down from the latest finished request and says when the cache has probably expired", async () => {
  const { cacheClock } = await import("../views/cacheClock");
  const end = Date.parse("2026-01-01T00:10:00Z");
  const items: Item[] = [request({ model: "claude/opus", endedAt: "2026-01-01T00:10:00Z", inputTokens: 1000 })];
  expect(cacheClock(items, end + 15 * 60_000)).toMatchObject({ state: "warm", leftMs: 45 * 60_000 });
  expect(cacheClock(items, end + 61 * 60_000)?.state).toBe("cold");
  const codex: Item[] = [request({ model: "codex/gpt-sol", endedAt: "2026-01-01T00:10:00Z" })];
  expect(cacheClock(codex, end + 59 * 60_000)?.state).toBe("warm");
  expect(cacheClock(codex, end + 61 * 60_000)?.state).toBe("unsure"); // measured: hits and misses past an hour
  expect(cacheClock([request({ model: "deepseek/flash", endedAt: "2026-01-01T00:10:00Z" })], end + 119 * 60_000)?.state).toBe("warm");
  expect(cacheClock([request({ model: "grok/fast", endedAt: "2026-01-01T00:10:00Z" })], end)?.state).toBe("best-effort");
  expect(cacheClock([request({ model: "claude/opus" })], end)).toBeNull(); // a running request refreshes it
  expect(cacheClock([request({ model: "litellm/gpt-sol", endedAt: "2026-01-01T00:10:00Z" })], end)).toBeNull(); // no entry, no guess
});

it("status line shows the cache segment in details for an idle chat with a known provider", async () => {
  const t = { ...thread, model: "claude/opus" };
  const items: Item[] = [request({ model: "claude/opus", endedAt: new Date(Date.now() - 10 * 60_000).toISOString(), inputTokens: 1000, cacheReadTokens: 900 })];
  const ui = await mount(<StatusLine thread={t} />, { setup: (s) => { s.setThreads([t]); s.applySnapshot(snapshot(t, items, [turn({})])); } });
  expect(ui.seg("cache")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".status-toggle")!.click());
  expect(ui.seg("cache")).toBe("cache warm · ~50m");
  expect(ui.el.querySelector(".seg-cache")?.getAttribute("title")).toMatch(/next message refreshes/);
});

it("an advisor that is on shows beside the stats, naming the model its latest note recorded", async () => {
  const t = { ...thread, model: "claude/opus", advisor: { on: true } };
  const note = { id: "n1", threadId: t.id, turnId: "u1", createdAt: "2026-01-01T00:00:00Z", kind: "notice", level: "info", text: "check it", advisor: { model: "codex/gpt-sol" } } as Item;
  const ui = await mount(<StatusLine thread={t} />, { setup: (s) => { s.setThreads([t]); s.applySnapshot(snapshot(t, [note], [turn({})])); } });
  expect(ui.seg("advisor")).toContain("advisor");
  expect(ui.el.querySelector(".status-summary .seg-advisor")?.getAttribute("title")).toMatch(/reviews each round/);
  const off = await mount(<StatusLine thread={{ ...t, advisor: { on: false } }} />, { setup: (s) => { s.setThreads([{ ...t, advisor: { on: false } }]); s.applySnapshot(snapshot({ ...t, advisor: { on: false } }, [], [turn({})])); } });
  expect(off.el.querySelector(".status-summary .seg-advisor")).toBeNull();
});
