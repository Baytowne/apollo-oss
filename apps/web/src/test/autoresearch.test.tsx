// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Autoresearch, ExperimentRun, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext, type AppApi } from "../context";
import { Composer } from "../views/Composer";
import { ExperimentPanel } from "../views/ExperimentPanel";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const thread: Thread = {
  id: "t1", title: "Work", projectRoot: "/repo", projectLabel: "repo", connectionId: "local", model: "litellm/gpt-sol",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};

async function mount(node: ReactNode, results: Record<string, unknown> = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "profile/skills") return { skills: [] };
    if (method in results) return results[method];
    return { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({ models: [{ id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000 }], defaultModel: "litellm/gpt-sol" });
  store.setThreads([thread]);
  const api: AppApi = { call, store, openSettings: () => {}, newChat: () => {}, openPalette: () => {}, openThread: () => {} };
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={api}>{node}</AppContext>));
  const area = () => el.querySelector("textarea")!;
  const run = async (value: string) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area(), value);
      area().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  return { el, calls, run, render: (n: ReactNode) => act(async () => root!.render(<AppContext value={api}>{n}</AppContext>)) };
}

it("/autoresearch calls thread/autoresearch with start, resume and stop, and shows the core's notice", async () => {
  const ui = await mount(<Composer thread={thread} />, { "thread/autoresearch": { thread, notice: "On new branch autoresearch/faster-builds-20261012." } });
  await ui.run("/autoresearch faster builds");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/autoresearch", params: { threadId: "t1", op: "start", text: "faster builds" } });
  expect(ui.el.querySelector(".slash-card")!.textContent).toContain("On new branch autoresearch/faster-builds-20261012.");
  await ui.run("/autoresearch");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/autoresearch", params: { threadId: "t1", op: "start" } });
  await ui.run("/autoresearch resume");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/autoresearch", params: { threadId: "t1", op: "resume" } });
  await ui.run("/autoresearch stop");
  expect(ui.calls.at(-1)).toEqual({ method: "thread/autoresearch", params: { threadId: "t1", op: "stop" } });
  expect(ui.calls.filter((c) => c.method === "thread/prompt")).toEqual([]);
});

const run = (id: number, over: Partial<ExperimentRun>): ExperimentRun => ({
  id, segment: 0, startedAt: "2026-01-01T00:00:00Z", durationMs: 1000, exitCode: 0, timedOut: false, parsedPrimary: null, parsedMetrics: null, parsedAsi: null,
  preRunDirtyPaths: [], status: "keep", description: `run ${id}`, metric: 100, metrics: {}, asi: null, commit: null, confidence: null,
  modifiedPaths: [], scopeDeviations: [], justification: null, flagged: false, flaggedReason: null, loggedAt: "2026-01-01T00:00:01Z", ...over,
});

const research: Autoresearch = {
  status: "active", goal: "faster builds", branch: "autoresearch/faster-builds-20261012", running: null, stopReason: null, nextRunId: 9, createdAt: "2026-01-01",
  session: {
    name: "build speed", primaryMetric: "build_ms", metricUnit: "ms", direction: "lower", secondaryMetrics: [], scopePaths: [], offLimits: [], constraints: [],
    maxIterations: 20, segment: 0, branch: "autoresearch/faster-builds-20261012", baselineCommit: "abc", notes: "", createdAt: "2026-01-01",
  },
  runs: [
    run(1, { metric: 1200, description: "baseline" }),
    run(2, { metric: 1100, status: "discard", description: "parallel tsc" }),
    run(3, { metric: 900, description: "cache deps" }),
    run(4, { metric: 600, description: "skipped tests", flagged: true, flaggedReason: "reward hack" }),
    run(5, { metric: 1300, status: "crash", description: "swc" }),
    run(6, { metric: 950, status: "checks_failed", description: "drop types" }),
    run(7, { metric: 880, description: "incremental" }),
    run(8, { status: null, description: null, metric: null, parsedPrimary: 870, loggedAt: null }),
  ],
};

it("the experiment panel shows the metric, best kept result, attempts and the latest logged runs", async () => {
  const ui = await mount(<ExperimentPanel thread={{ ...thread, autoresearch: research }} />);
  const head = ui.el.querySelector(".experiment-panel .run-panel-head")!;
  expect(head.querySelector(".experiment-state")!.textContent).toBe("on");
  expect(head.querySelector(".experiment-metric")!.textContent).toBe("build_ms (lower is better)");
  // The flagged 600ms run does not count; best kept is #7 against the #1 baseline.
  expect(head.querySelector(".experiment-best")!.textContent).toBe("best 880ms (-26.7%)");
  expect(head.querySelector(".experiment-count")!.textContent).toBe("7/20 runs");
  const rows = [...ui.el.querySelectorAll(".experiment-run")].map((li) => [...li.querySelectorAll("span")].map((s) => s.textContent).join(" | "));
  expect(rows).toEqual([
    "#3 | kept | 900ms | cache deps",
    "#4 | kept | 600ms | skipped tests (flagged)",
    "#5 | crashed | 1,300ms | swc",
    "#6 | checks failed | 950ms | drop types",
    "#7 | kept | 880ms | incremental",
    "#8 | not logged | 870ms | passed",
  ]);
  expect(ui.el.querySelector(".run-best .run-desc")!.textContent).toBe("incremental");

  // Collapses to its summary line; a stopped loop says why; a chat that never started one shows nothing.
  await act(async () => (head as HTMLButtonElement).click());
  expect(ui.el.querySelector(".experiment-list")).toBeNull();
  await act(async () => (head as HTMLButtonElement).click());
  await ui.render(<ExperimentPanel thread={{ ...thread, status: "running", autoresearch: { ...research, status: "off", stopReason: "Maximum experiments reached (20).", running: { runId: 9, startedAt: "x" } } }} />);
  expect(ui.el.querySelector(".experiment-state")!.textContent).toBe("running #9");
  expect(ui.el.querySelector(".experiment-note")!.textContent).toBe("Maximum experiments reached (20).");
  await ui.render(<ExperimentPanel thread={{ ...thread, autoresearch: { ...research, session: null, runs: [] } }} />);
  expect(ui.el.querySelector(".experiment-state")!.textContent).toBe("setting up");
  expect(ui.el.querySelector(".experiment-note")!.textContent).toBe("Building the benchmark for: faster builds");
  await ui.render(<ExperimentPanel thread={thread} />);
  expect(ui.el.querySelector(".experiment-panel")).toBeNull();
});
