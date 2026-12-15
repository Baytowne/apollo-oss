import type { ModelRequestItem, ThinkingLevel } from "@apollo/protocol";
import { THINKING } from "./effort";

const lower = (level: ThinkingLevel) => THINKING[level].toLowerCase();

/**
 * The effort a request really used, or the configured choice before one is recorded: "Auto · adaptive (≤ high)" (the
 * model decides, high sent as its ceiling), "Auto · adaptive (no cap)", "Auto → medium" (the level Auto picked), or the
 * explicit level. Plain "Auto" means no level was sent and the provider's default applied, or nothing is recorded yet.
 */
export function effortState(thinking: ThinkingLevel | null | undefined, request?: Pick<ModelRequestItem, "autoEffort" | "effortCap"> | null): string {
  if (request?.autoEffort === "adaptive") return request.effortCap ? `Auto · adaptive (≤ ${lower(request.effortCap)})` : "Auto · adaptive (no cap)";
  const level = thinking ?? "auto";
  if (request?.autoEffort === "picked" && level !== "auto") return `Auto → ${lower(level)}`;
  return THINKING[level];
}
