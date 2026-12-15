import type { ModelRequestItem, ThinkingLevel } from "@apollo/protocol";

/** Auto never asks for more effort than this. Explicit choices (owner, role or ultrathink) are never capped. */
export const AUTO_EFFORT_CAP = "high" as const;

/**
 * The effort a recorded request really used, in plain words: "Auto · adaptive (≤ high)" (the model decides, high as its
 * ceiling), "Auto · adaptive (no cap)" (the model offered no level to cap at), "Auto → medium" (the level Auto picked),
 * or the explicit level. "Auto" alone is a request that sent no level, so the provider's own default applied.
 */
export function requestEffort(request: Pick<ModelRequestItem, "thinking" | "autoEffort" | "effortCap">): string {
  if (request.autoEffort === "adaptive") return request.effortCap ? `Auto · adaptive (≤ ${request.effortCap})` : "Auto · adaptive (no cap)";
  if (request.autoEffort === "picked" && request.thinking && request.thinking !== "auto") return `Auto → ${request.thinking}`;
  return request.thinking && request.thinking !== "auto" ? request.thinking : "Auto";
}

/** The saved choice for the next turn: Auto (capped at high) or the explicit level. */
export const configuredEffort = (thinking: ThinkingLevel | undefined): string =>
  (thinking ?? "auto") === "auto" ? `Auto (≤ ${AUTO_EFFORT_CAP})` : thinking!;
