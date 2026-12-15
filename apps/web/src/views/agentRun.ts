import type { Item, ModelInfo, ModelRequestItem, Thread, Turn } from "@apollo/protocol";
import { modelLabel } from "./common";
import { effortState } from "./effortState";
import { chatSpend } from "./runStats";

/** Recorded request identity and telemetry; configuration is explicitly separate before dispatch. */
export interface AgentRun {
  model: string;
  name: string;
  /** The real effort state: "Auto · adaptive (≤ high)", "Auto → medium", an explicit level, or "Auto" before a request. */
  effort: string;
  /** Subagents only: the owner's model role it ran on (fast_scout, builder, ...). */
  role: string | null;
  /** A recorded fallback notice identifies this request, never a mismatch with next-turn settings. */
  fellBack: boolean;
  contextPct: number | null;
  spentUsd: number | null;
  measured: boolean;
  source: "configured" | "current" | "latest";
}

export function agentRun(t: Thread, items: readonly Item[] | undefined, models: readonly ModelInfo[], turns: readonly Turn[] = []): AgentRun {
  const latestTurn = turns.reduce<Turn | null>((latest, turn) => !latest || turn.index > latest.index ? turn : latest, null);
  const active = latestTurn?.status === "running" ? latestTurn : null;
  const busy = t.status === "running" || t.status === "waiting_approval" || !!active;
  // A new turn must not borrow the previous turn's request, even when it uses the same model.
  const request = items?.findLast((i): i is ModelRequestItem =>
    i.kind === "model_request" && (!busy || (active ? i.turnId === active.id : i.endedAt === null)),
  ) ?? null;
  const model = request?.model ?? t.model;
  const thinking = request ? request.thinking ?? "auto" : t.thinking ?? "auto";
  const info = models.find((m) => m.id === model);
  // UsageSnapshot has no request/turn id: it cannot safely fill a fresh request's missing telemetry.
  const input = request?.inputTokens ?? null;
  const window = request?.contextWindow ?? info?.contextWindow ?? null;
  const requestIndex = request && items ? items.indexOf(request) : -1;
  const fallback = request && items?.slice(0, requestIndex).findLast((i) =>
    i.kind === "notice" && i.turnId === request.turnId && i.level === "warning" && i.text.startsWith("Provider fallback: "),
  );
  return {
    model,
    name: info?.displayName ?? modelLabel(model),
    effort: effortState(thinking, request),
    role: t.role ?? null,
    fellBack: !!(request && fallback?.kind === "notice" && fallback.text.includes(` → ${model} (effort: ${thinking});`)),
    contextPct: input !== null && window && window > 0 ? Math.min(100, (input / window) * 100) : null,
    spentUsd: items ? chatSpend(items) : null,
    measured: !!request,
    source: request ? busy ? "current" : "latest" : "configured",
  };
}

export const runModelText = (r: AgentRun) => `${r.name} · ${r.effort}`;

// "at High effort" reads for an explicit level; Auto states already say what they are.
export const runTitle = (r: AgentRun) =>
  `${r.source === "configured" ? "Configured" : r.source === "current" ? "Current request" : "Latest request"}: ${r.model}${r.effort.startsWith("Auto") ? ` · ${r.effort} effort` : ` at ${r.effort} effort`}${r.fellBack ? " (fallback)" : ""}${r.role ? ` · role ${r.role}` : ""}`;

export const money = (usd: number) => `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
