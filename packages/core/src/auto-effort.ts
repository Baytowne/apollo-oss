import type { ThinkingLevel, ThreadMode } from "@apollo/protocol";

type Level = Exclude<ThinkingLevel, "auto">;

// Words that mark work needing real reasoning, and short replies that need almost none.
const HARD = /\b(debug|debugging|bug|crash|race|deadlock|leak|regression|refactor|architect\w*|design|plan|migrat\w*|implement\w*|optimi[sz]\w*|security|vulnerab\w*|prove|proof|algorithm|investigat\w*|root cause|why (?:does|is|did|do)|review|audit|concurren\w*|performance|rewrite|integrat\w*)\b/i;
const TRIVIAL = /^\s*(?:y(?:es|ep|eah)?|no|nope|ok(?:ay)?|k|sure|thanks?|thank you|ty|go|do it|continue|proceed|deploy(?: it)?|ship it|lgtm|looks good|nice|great|cool|stop|wait|hi|hey|hello)[\s.!?]*$/i;

/**
 * Auto effort for a model without native adaptive thinking: low, medium or high from the turn's message, chosen in
 * code (no model call). Never off, extra high or max; those stay explicit choices. Undefined when the model offers
 * none of the three.
 */
export function pickEffort(text: string, levels: readonly ThinkingLevel[] | undefined, mode: ThreadMode = "normal"): Level | undefined {
  const t = text.trim();
  const code = (t.match(/```/g)?.length ?? 0) >= 2;
  let tier: 0 | 1 | 2;
  if (mode === "plan" || mode === "orchestrate") tier = 2;
  else if (TRIVIAL.test(t) || (t.length < 60 && !HARD.test(t) && !code)) tier = 0;
  else if (HARD.test(t) || code || t.length > 1200) tier = 2;
  else tier = 1;
  const order: Level[] = ["low", "medium", "high"];
  const offered = order.filter((l) => levels?.includes(l));
  if (!offered.length) return undefined;
  // The closest offered level to the wanted one, preferring the lower when tied.
  return offered.reduce((best, l) => (Math.abs(order.indexOf(l) - tier) < Math.abs(order.indexOf(best) - tier) ? l : best));
}
