// Built-in memory: the backend every install has with zero setup, kept in the core's own SQLite store (`memories_v1`).
// A memory plugin, when one runs, always wins (`PluginRegistry.memoryBackend`). No model calls and no network: recall
// is keyword overlap then recency, mental models are the newest explicit notes. Scope is enforced by the store's SQL
// filters (global rows always, project rows only for the exact tag), never by asking the model to ignore notes.
import { randomUUID } from "node:crypto";
import { MEMORY_SCOPE_VERSION, type MemoryBackend, type MemoryInvalidateResult, type MemoryRecallRequest, type MemoryRecord, type MemoryRetainRequest } from "@apollo/plugin-sdk";
import type { MemoryRow, Store } from "./store.js";

/** The global tag the Hindsight backend writes too, so `scopeLabel` reads both backends' notes the same way. */
const GLOBAL_TAG = "scope:global";
const PROJECT_TAG = /^project:.+/;
const KINDS = ["world", "experience", "observation"] as const;
type Kind = (typeof KINDS)[number];
const DEFAULT_TYPES: Kind[] = ["world", "experience"];
/** ~4 characters per token, the estimate recall budgets with. */
const CHARS_PER_TOKEN = 4;
/** Rows scored per recall; the newest matching ones win when more match. */
const CANDIDATES = 500;
const MAX_TERMS = 32;
/** One stored note at most; a longer retained exchange keeps its head. */
export const MAX_NOTE_CHARS = 8_000;
export const MENTAL_MODELS_CHARS = 6_000;
const MENTAL_LINE_CHARS = 400;
/** Retention channels of whole conversation exchanges: recalled per turn, kept out of the standing mental models. */
const EXCHANGE_CHANNELS = new Set(["app"]);
const TRUNCATED = " …[truncated]";

const STOPWORDS = new Set(
  ("a an and are as at be but by can could did do does for from had has have he her his how i if in into is it its me my " +
    "no not of on or our she so than that the their them then there these they this to too us was we were what when where " +
    "which who why will with would you your yours i'm it's don't let just about also any all some")
    .split(" "),
);

/** Lowercase search terms of a query: letters and digits, two or more characters, no stopwords, deduplicated. */
export function terms(query: string): string[] {
  const out = new Set<string>();
  for (const t of query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? []) {
    const w = t.replace(/^['_-]+|['_-]+$/g, "");
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    out.add(w);
    if (out.size >= MAX_TERMS) break;
  }
  return [...out];
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - TRUNCATED.length)).trimEnd()}${TRUNCATED}`);
const kindOf = (v: unknown): Kind => (KINDS.includes(v as Kind) ? (v as Kind) : "experience");

type MemoryStore = Pick<Store, "putMemory" | "listMemories" | "searchMemories" | "archiveMemories">;

export class LocalMemory implements MemoryBackend {
  readonly scopeVersion = MEMORY_SCOPE_VERSION;

  constructor(
    private readonly store: MemoryStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async recall(req: MemoryRecallRequest): Promise<MemoryRecord[]> {
    const scope = req.scope;
    if (scope.projectTag !== null && !PROJECT_TAG.test(scope.projectTag)) throw new Error(`invalid project tag: ${scope.projectTag}`);
    if (scope.only === "project" && scope.projectTag === null) throw new Error("no current project to read");
    const types = new Set<string>(req.types?.length ? req.types : DEFAULT_TYPES);
    const words = terms(req.query ?? "");
    const rows = this.store.searchMemories(scope, words, CANDIDATES).filter((r) => types.has(r.kind ?? "experience"));
    // Most distinct query terms present wins; ties go to the newer note (rows arrive newest first, and the sort is stable).
    const ranked = words.length
      ? rows
          .map((r) => {
            const hay = `${r.text}\n${r.context ?? ""}`.toLowerCase();
            return { r, score: words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) };
          })
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((s) => s.r)
      : rows;
    return budgeted(ranked, req.maxTokens).map(toRecord);
  }

  async retain(req: MemoryRetainRequest): Promise<void> {
    const content = (req.content ?? "").trim();
    if (!content || !req.documentId?.trim()) return;
    const scope = req.scope;
    if (scope.kind === "project" && !PROJECT_TAG.test(scope.projectTag)) throw new Error("invalid memory write scope");
    const channel = req.metadata?.channel;
    this.store.putMemory({
      id: randomUUID(),
      documentId: req.documentId,
      scope: scope.kind === "project" ? "project" : "global",
      projectTag: scope.kind === "project" ? scope.projectTag : null,
      text: clip(content, MAX_NOTE_CHARS),
      context: req.context?.trim() || null,
      kind: kindOf(req.metadata?.kind),
      channel: typeof channel === "string" && channel ? channel : null,
      at: this.now().toISOString(),
    });
  }

  async invalidate(ids: string[], _reason: string): Promise<MemoryInvalidateResult[]> {
    try {
      const found = this.store.archiveMemories(ids, this.now().toISOString());
      return ids.map((id) => (found.has(id) ? { id, ok: true } : { id, ok: false, error: "no such memory" }));
    } catch (e) {
      return ids.map((id) => ({ id, ok: false, error: (e as Error).message }));
    }
  }

  async mentalModels(projectTag: string | null): Promise<string | null> {
    if (projectTag !== null && !PROJECT_TAG.test(projectTag)) return null;
    const close = "\n</mental_models>";
    let out = "<mental_models>\n# Notes saved in Apollo's built-in memory, newest first";
    let lines = 0;
    for (const r of this.store.listMemories({ projectTag }, CANDIDATES)) {
      if (r.channel && EXCHANGE_CHANNELS.has(r.channel)) continue;
      const where = r.scope === "project" ? r.projectTag : "global";
      const line = `\n- [${r.kind ?? "experience"}] ${clip(r.text.replace(/\s+/g, " ").trim(), MENTAL_LINE_CHARS)} (scope: ${where})`;
      if (out.length + line.length + close.length > MENTAL_MODELS_CHARS) break;
      out += line;
      lines++;
    }
    return lines ? out + close : null;
  }
}

/** Ranked rows that fit `maxTokens` (~4 chars each); when even the first does not fit, its head alone. */
function budgeted(rows: MemoryRow[], maxTokens: number): MemoryRow[] {
  const budget = Math.max(0, Math.floor(maxTokens)) * CHARS_PER_TOKEN;
  const out: MemoryRow[] = [];
  let used = 0;
  for (const r of rows) {
    if (used + r.text.length <= budget) {
      out.push(r);
      used += r.text.length;
    }
    if (budget - used < 16) break;
  }
  if (!out.length && rows.length && budget >= 16) out.push({ ...rows[0], text: clip(rows[0].text, budget) });
  return out;
}

function toRecord(r: MemoryRow): MemoryRecord {
  return {
    id: r.id,
    text: r.text,
    type: r.kind ?? "experience",
    tags: r.scope === "project" && r.projectTag ? [r.projectTag] : [GLOBAL_TAG],
    date: r.updatedAt,
    source: [r.context, r.documentId].filter(Boolean).join(", "),
  };
}
