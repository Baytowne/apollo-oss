import { describe, expect, it } from "vitest";
import type { Item, ModelInfo, ModelRequestItem, Thread, Turn } from "@apollo/protocol";
import { agentRun, runModelText, runTitle } from "../views/agentRun";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const thread: Thread = {
  id: "child", title: "Agent", projectRoot: null, projectLabel: null, connectionId: "local", model: "provider/primary",
  thinking: "high", mode: "normal", autonomy: "low", status: "running", createdAt: at(0), updatedAt: at(0), usage: null,
};
const turn: Turn = { id: "turn", threadId: thread.id, index: 0, status: "running", startedAt: at(1), endedAt: null, error: null };
const req = (over: Partial<ModelRequestItem> = {}): ModelRequestItem => ({
  id: "request", kind: "model_request", threadId: thread.id, turnId: turn.id, createdAt: at(2), model: thread.model,
  thinking: "high", startedAt: at(2), firstTokenAt: null, endedAt: null, inputTokens: null, outputTokens: null,
  cacheReadTokens: null, toolCalls: 0, error: null, ...over,
});
const catalog: ModelInfo[] = [{ id: "provider/primary", displayName: "Primary", provider: "provider", contextWindow: 100000 }];

describe("agent request identity", () => {
  it("labels configuration before dispatch, Auto included", () => {
    const run = agentRun({ ...thread, thinking: "auto" }, [], catalog, [turn]);
    expect(run).toMatchObject({ model: thread.model, measured: false, source: "configured", contextPct: null, spentUsd: null, fellBack: false, role: null });
    expect(runModelText(run)).toBe("Primary · Auto");
    expect(runTitle(run)).toBe("Configured: provider/primary · Auto effort");
  });

  it("shows the real Auto state of a request and the role it ran on", () => {
    const scout = { ...thread, thinking: "auto" as const, role: "fast_scout" };
    const adaptive = agentRun(scout, [req({ thinking: "auto", autoEffort: "adaptive", effortCap: "high" })], catalog, [turn]);
    expect(adaptive).toMatchObject({ effort: "Auto · adaptive (≤ high)", role: "fast_scout" });
    expect(runModelText(adaptive)).toBe("Primary · Auto · adaptive (≤ high)");
    expect(runTitle(adaptive)).toBe("Current request: provider/primary · Auto · adaptive (≤ high) effort · role fast_scout");
    expect(agentRun(scout, [req({ thinking: "auto", autoEffort: "adaptive" })], catalog, [turn]).effort).toBe("Auto · adaptive (no cap)");
    expect(agentRun(scout, [req({ thinking: "medium", autoEffort: "picked" })], catalog, [turn]).effort).toBe("Auto → medium");
    expect(agentRun(scout, [req({ thinking: "max" })], catalog, [turn]).effort).toBe("Max");
    expect(agentRun(scout, [req({ thinking: null })], catalog, [turn]).effort).toBe("Auto");
  });

  it("keeps the recorded model and effort when next-turn settings change during a run or while idle", () => {
    const changed = { ...thread, model: "provider/next", thinking: "low" as const };
    const request = req({ inputTokens: 20000, contextWindow: 100000, costUsd: 0.002 });
    const running = agentRun(changed, [request], catalog, [turn]);
    expect(running).toMatchObject({ model: thread.model, effort: "High", source: "current", fellBack: false, contextPct: 20, spentUsd: 0.002 });
    const idle = agentRun({ ...changed, status: "idle" }, [{ ...request, endedAt: at(3) }], catalog, [{ ...turn, status: "completed", endedAt: at(3) }]);
    expect(idle).toMatchObject({ model: thread.model, effort: "High", source: "latest", fellBack: false });
    expect(runTitle(idle)).toBe("Latest request: provider/primary at High effort");
  });

  it("does not attribute an old request or its usage to a new turn, even on the same model", () => {
    const stale = req({ endedAt: at(3), inputTokens: 80000 });
    const next = { ...turn, id: "next", index: 1, startedAt: at(4) };
    const t = { ...thread, usage: { modelId: thread.model, inputTokens: 80000, outputTokens: 12, cacheReadTokens: 0, contextWindow: 100000, costUsd: 0.3 } };
    expect(agentRun(t, [stale], catalog, [{ ...turn, status: "completed", endedAt: at(3) }, next])).toMatchObject({ measured: false, source: "configured", contextPct: null });
    expect(agentRun({ ...t, status: "idle" }, [stale], catalog, [{ ...turn, status: "completed", endedAt: at(3) }, next])).toMatchObject({ measured: false, source: "configured", contextPct: null });
    expect(agentRun(t, [stale], catalog)).toMatchObject({ measured: false, contextPct: null });
    expect(agentRun(t, [stale, req({ id: "new-request", turnId: next.id, startedAt: at(5) })], catalog, [next])).toMatchObject({ measured: true, contextPct: null });
  });

  it("marks a fallback only when its turn has a matching recorded notice, including after it goes idle", () => {
    const fallback = req({ id: "fallback", model: "provider/fallback", thinking: "max", startedAt: at(4) });
    const notice: Item = { kind: "notice", id: "switch", threadId: thread.id, turnId: turn.id, createdAt: at(3), level: "warning", text: "Provider fallback: provider/primary (effort: high) → provider/fallback (effort: max); retryable provider failure before any output or tool call." };
    for (const status of ["running", "idle"] as const) {
      expect(agentRun({ ...thread, status }, [notice, fallback], [], [turn])).toMatchObject({ model: fallback.model, effort: "Max", fellBack: true });
      expect(agentRun({ ...thread, status }, [fallback], [], [turn]).fellBack).toBe(false);
      expect(agentRun({ ...thread, status }, [{ ...notice, turnId: "previous" }, fallback], [], [turn]).fellBack).toBe(false);
      expect(agentRun({ ...thread, status }, [notice, { ...fallback, thinking: "high" }], [], [turn]).fellBack).toBe(false);
    }
    expect(agentRun(thread, [notice, fallback], [], [{ ...turn, id: "next" }])).toMatchObject({ measured: false, fellBack: false });
  });

  it("shows only reported telemetry, including zero values, without borrowing a previous request's input", () => {
    const stale = req({ endedAt: at(3), inputTokens: 80000, costUsd: 0.2 });
    expect(agentRun(thread, [stale, req({ id: "new", inputTokens: 0, costUsd: 0 })], catalog, [turn])).toMatchObject({ contextPct: 0, spentUsd: 0.2 });
    expect(agentRun(thread, [stale, req({ id: "new" })], catalog, [turn]).contextPct).toBeNull();
  });
});
