import type { ModelInfo } from "@apollo/protocol";
import { tokenCount } from "./common";

/**
 * What the picker can say about a model, the provider's own report first and the bundled models.dev catalog
 * (`catalog_v1`) only where the provider said nothing.
 */
export interface ModelFacts { context: number | null; inPrice: number | null; outPrice: number | null; reasoning: boolean; vision: boolean; tools: boolean; open: boolean; free: boolean }

/** Plans (set by the picker's provider registry) bill no per-token price, so catalog prices never show for them. */
let isPlan: (provider: string) => boolean = () => false;
export function setPlanCheck(check: (provider: string) => boolean): void { isPlan = check; }

export function modelFacts(m: ModelInfo): ModelFacts {
  const c = m.catalog_v1;
  const plan = isPlan(m.provider);
  const inPrice = plan ? null : c?.inputPerMTok ?? null, outPrice = plan ? null : c?.outputPerMTok ?? null;
  return {
    context: m.contextWindow ?? c?.contextWindow ?? null,
    inPrice, outPrice,
    reasoning: (m.thinkingLevels?.length ?? 0) > 0 || m.adaptiveThinking === true || c?.reasoning === true,
    // Advertised modalities are the provider's word; the catalog speaks only when they are missing.
    vision: m.inputModalities?.length ? m.inputModalities.some((x) => x.startsWith("image")) : c?.vision === true,
    tools: c?.tools === true,
    open: c?.openWeights === true,
    free: (inPrice === 0 && outPrice === 0) || /(^|[-:_/ ])free($|[-:_/ )])/i.test(m.id),
  };
}

/** "$0.15" / "$3" / "$15": short price per million tokens. */
const dollars = (n: number) => `$${n >= 10 ? Math.round(n) : n >= 1 ? +n.toFixed(2) : +n.toFixed(3)}`;
/** "$3 / $15 per 1M", "Free", or "" when the catalog has no price. */
export function priceLabel(f: ModelFacts): string {
  if (f.inPrice === null || f.outPrice === null) return "";
  if (f.inPrice === 0 && f.outPrice === 0) return "Free";
  return `${dollars(f.inPrice)} / ${dollars(f.outPrice)} per 1M`;
}

type Tag = "vision" | "reasoning" | "tools" | "free" | "open";
const TAGS: Record<string, Tag> = { vision: "vision", image: "vision", images: "vision", reasoning: "reasoning", thinking: "reasoning", reasoner: "reasoning", tools: "tools", tool: "tools", free: "free", open: "open", "open-weights": "open", oss: "open" };

/** `words[i]` is what was typed for `tags[i]`: a model named with that word matches too ("…-vision", "…-free"). */
export interface ModelQuery { text: string; tags: Tag[]; words: string[]; minContext: number | null }

/** Tag words ("vision", "free", "1M"…) become filters; the rest is matched as one phrase. */
export function parseQuery(raw: string): ModelQuery {
  const tags: Tag[] = [], tagWords: string[] = [];
  let minContext: number | null = null;
  const words: string[] = [];
  for (const w of raw.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const size = /^(\d+(?:\.\d+)?)([km])(?:\+|\s*context)?$/.exec(w);
    if (Object.hasOwn(TAGS, w)) { tags.push(TAGS[w]!); tagWords.push(w); }
    else if (size) minContext = Math.max(minContext ?? 0, Number(size[1]) * (size[2] === "m" ? 1e6 : 1e3) * 0.97);
    else words.push(w);
  }
  return { text: words.join(" "), tags, words: tagWords, minContext };
}

/**
 * How well a row matches (0 = not at all): its label from the start beats a word start beats anywhere, then the id
 * and detail; a match on the provider's name keeps every row of that provider. Tags and sizes must all hold.
 */
export function matchScore(m: ModelInfo, label: string, detail: string, providerName: string, q: ModelQuery): number {
  const f = modelFacts(m);
  const named = `${label} ${m.id}`.toLowerCase();
  for (const [i, t] of q.tags.entries()) if (!f[t] && !named.includes(q.words[i]!)) return 0;
  if (q.minContext !== null && (f.context ?? 0) < q.minContext) return 0;
  if (!q.text) return 1;
  const l = label.toLowerCase();
  if (l.startsWith(q.text)) return 5;
  if (new RegExp(`(^|[\\s(/._-])${q.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(l)) return 4;
  if (l.includes(q.text)) return 3;
  if (`${m.id} ${detail} ${m.catalog_v1?.name ?? ""}`.toLowerCase().includes(q.text)) return 2;
  if (providerName.toLowerCase().includes(q.text)) return 1;
  return 0;
}

/** Context, then price, as the row's muted stats; the reasoning and vision marks are drawn beside them. */
export function statsLabel(f: ModelFacts): string[] {
  return [f.context ? `${tokenCount(f.context)} context` : "", priceLabel(f)].filter(Boolean);
}
