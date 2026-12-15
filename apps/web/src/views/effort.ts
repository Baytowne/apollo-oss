import type { KeyboardEvent } from "react";
import type { ModelInfo, ThinkingLevel } from "@apollo/protocol";

export const THINKING: Record<ThinkingLevel, string> = { auto: "Auto", none: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent (up to 24 h)" };
export const effortLevels = (model: ModelInfo | undefined): ThinkingLevel[] => {
  const levels = [...new Set(model?.thinkingLevels ?? [])];
  return levels.length ? ["auto", ...levels] : [];
};

export const NO_EFFORT_LEVELS = "This model reports no thinking levels to cycle through yet.";

/**
 * Called only by the main composer textarea. Native options are shared with the picker. `current` must be the value the
 * composer shows right now (its local draft), not the last server echo, so rapid presses advance one step each. With
 * nothing to cycle the key is still consumed and `unavailable` says why; it never moves focus out of the box.
 */
export function cycleEffort(e: KeyboardEvent<HTMLTextAreaElement>, model: ModelInfo | undefined, current: ThinkingLevel, change: (level: ThinkingLevel) => void, unavailable?: (message: string) => void): boolean {
  if (e.key !== "Tab" || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat || e.nativeEvent.isComposing) return false;
  const levels = effortLevels(model);
  e.preventDefault();
  if (levels.length < 2) {
    unavailable?.(NO_EFFORT_LEVELS);
    return true;
  }
  change(levels[(levels.indexOf(current) + 1) % levels.length]!);
  return true;
}
