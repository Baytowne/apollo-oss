import type { Item, ModelRequestItem } from "@apollo/protocol";

/**
 * How long a provider keeps an idle chat's prompt cached. `minutes` is the lifetime the indicator counts down from;
 * null means the provider promises none (best effort). `after` is what is known past it: "cold" when measured misses
 * confirm expiry, "unsure" when hits were still seen or nothing was measured. `source` is shown on hover.
 * Measured rows: timed probes on 2026-10-25 (one unique ~13–30k-token prompt per gap, idle, resend; checks whose prompt
 * changed between the two sends were excluded).
 */
type Lifetime = { minutes: number | null; after?: "cold" | "unsure"; source: string };
export const CACHE_LIFETIME: Record<string, Lifetime> = {
  claude: { minutes: 60, after: "cold", source: "Anthropic docs: 1-hour cache, refreshed by each hit. Measured: kept at 3–55 min idle, gone at 62 and 120 min." },
  codex: { minutes: 60, after: "unsure", source: "OpenAI docs: about 5–10 min, up to an hour. Measured: kept at 3–70 min, gone at 90, kept again at 120: best effort past an hour." },
  deepseek: { minutes: 120, after: "unsure", source: "DeepSeek docs: disk cache kept hours to days. Measured: kept at 10–120 min; longer not measured." },
  grok: { minutes: null, source: "xAI docs: automatic, best-effort caching with no stated lifetime" },
  antigravity: { minutes: null, source: "Gemini docs: implicit caching is best-effort with no stated lifetime" },
  openrouter: { minutes: null, source: "OpenRouter docs: caching depends on the routed provider" },
  "opencode-go": { minutes: null, source: "No documented cache lifetime for this route" },
};

export type CacheClock =
  | { state: "warm"; leftMs: number; source: string }
  | { state: "cold"; source: string }
  | { state: "unsure"; source: string }
  | { state: "best-effort"; source: string };

/**
 * Whether the chat's prompt is probably still in the provider's cache, from the time its latest request ended.
 * Null while nothing has finished, while a request runs (it refreshes the cache), or for a provider with no entry.
 */
export function cacheClock(items: readonly Item[], now: number): CacheClock | null {
  const last = items.findLast((i): i is ModelRequestItem => i.kind === "model_request");
  if (!last?.endedAt) return null;
  const life = CACHE_LIFETIME[last.model.split("/")[0]];
  if (!life) return null;
  if (life.minutes === null) return { state: "best-effort", source: life.source };
  const left = Date.parse(last.endedAt) + life.minutes * 60_000 - now;
  if (left > 0) return { state: "warm", leftMs: left, source: life.source };
  return { state: life.after === "unsure" ? "unsure" : "cold", source: life.source };
}
