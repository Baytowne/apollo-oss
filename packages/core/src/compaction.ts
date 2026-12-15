import type { Item, ItemId, TurnId } from "@apollo/protocol";

/** Sends one prompt to the thread's provider and resolves with the model's text reply. */
export type Summarizer = (prompt: string) => Promise<string>;

/**
 * A summarizer throws this when the provider refused the request as too large. Compaction then splits that part
 * smaller and asks again, down to MIN_PART_CHARS; nothing is dropped and the refused request is not resent as it was.
 */
export class SummaryRequestTooLargeError extends Error {}

/**
 * Provider-reported input tokens of the latest request and Apollo's own estimate of that same request. The trigger
 * adds any amount the provider counted above the estimate (never subtracts), so a low estimate cannot hide a full window.
 */
export interface UsageFloor {
  reported: number;
  estimated: number;
}

export interface CompactOptions {
  /** Model context window in tokens; null when the provider does not report one. */
  contextWindow: number | null;
  summarize: Summarizer;
  /** Summary from an earlier compaction; it is folded into the new one. */
  previousSummary?: string | null;
  /** Tokens spent outside the items (system prompt, tool definitions). */
  overheadTokens?: number;
  /** Latest provider-reported request size with Apollo's estimate of it; corrects a low estimate. */
  usageFloor?: UsageFloor | null;
  /** Manual compaction: skip the threshold check. */
  force?: boolean;
  /** Require room to retry: at most 80% of the trigger, capped at the default trigger.
   * Defaults to true for forced compaction with a known window. Explicit true fails for an unknown window. */
  requireHeadroom?: boolean;
  /** Fixed trigger as a fraction of the window; omitted, the trigger is `triggerTokens(window)`. */
  threshold?: number;
  keepUserTurns?: number;
  /**
   * Keep at least this much of the newest context unsummarized, in tokens (OMP's `compaction.keepRecentTokens`). The
   * kept user turns and any later rounds are cut no earlier than this, so a summary never swallows the newest work.
   */
  keepRecentTokens?: number;
  maxSummaryChars?: number;
  /** Turns still running. An unfinished item blocks summarization only while its turn runs; omitted, every one blocks. */
  runningTurns?: ReadonlySet<TurnId>;
  /** Largest request the provider accepts in characters (`ModelInfo.maxInputChars`); each summarizer request stays within it. */
  maxRequestChars?: number | null;
  /** Characters the summarizer sends besides the prompt (its system message with memory), counted against maxRequestChars. */
  requestOverheadChars?: number;
  /**
   * Unpruned copy of `items` (same length/order) so the summarizer reads real older tool outputs (search hits,
   * fetched pages, subagent reports) instead of context-pruned placeholders, while threshold/cut math stays on `items`.
   */
  sourceItems?: readonly Item[];
}

export interface CompactionNotice {
  level: "info" | "warning";
  text: string;
}

export type CompactionResult =
  | {
      compacted: true;
      summary: string;
      /** Last item covered by the summary; everything after it is `keptItems`. */
      throughItemId: ItemId;
      keptItems: Item[];
      compactedCount: number;
      tokensBefore: number;
      tokensAfter: number;
      notice: CompactionNotice;
    }
  | {
      compacted: false;
      reason: "below_threshold" | "nothing_to_compact" | "failed";
      notice: CompactionNotice | null;
    };

/** Upper bound on the default trigger fraction (the reserve is always at least 15% of the window). */
export const COMPACT_THRESHOLD = 0.85;
/** Minimum room kept free below the window for the reply and the next tool results (OMP's DEFAULT_RESERVE_TOKENS). */
export const RESERVE_TOKENS = 16_384;
/** Ceiling on a summary reply in tokens (OMP's MAX_SUMMARY_TOKENS). */
export const MAX_SUMMARY_TOKENS = 16_384;
export const KEEP_USER_TURNS = 2;
/** Default kept tail in tokens (OMP's `compaction.keepRecentTokens`). */
export const KEEP_RECENT_TOKENS = 20_000;
export const MAX_SUMMARY_CHARS = 8_000;
/** Automatic compaction runs only with this share of the window in history: a new chat's system prompt and tools are not history. */
export const MIN_HISTORY_SHARE = 0.05;
/** Deliberately low (real tokenizers average ~4) so the estimate errs high. */
const CHARS_PER_TOKEN = 3;
const MESSAGE_OVERHEAD_TOKENS = 8;
const FIELD_CHARS = 4_000;
const INPUT_CHARS = 1_000;
/** Transcript budget when the context window is unknown. */
const DEFAULT_TRANSCRIPT_CHARS = 200_000;
/** Least transcript room a character limit or a too-large refusal may leave one part; below it compaction fails. */
export const MIN_PART_CHARS = 2_000;
/** Bound on splitting refused parts smaller within one compaction. */
const MAX_SPLITS = 8;

function inputJson(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? "";
  } catch {
    return "";
  }
}

/** Text the model actually sees for an item, mirroring `toProviderMessages`; null when the item is not sent. */
function modelText(it: Item): string | null {
  switch (it.kind) {
    case "user_message":
      return `${it.modelContext ?? ""}\n${it.text}`;
    case "assistant_message":
      return it.text;
    case "tool_call":
      return `${it.name}${inputJson(it.input)}${it.output ?? it.error ?? ""}`;
    case "notice":
      return it.context ? it.text : null;
    default:
      return null;
  }
}

/**
 * Indices where a new model round begins after tool calls: assistant text that follows them, or a call made after
 * every earlier call of its round had finished. Calls made together (one model request) never split.
 */
export function roundStarts(items: readonly Item[]): Set<number> {
  const starts = new Set<number>();
  let afterCalls = false;
  // Latest end among the current round's finished calls; null until one finishes.
  let ended: number | null = null;
  items.forEach((it, i) => {
    if (it.kind === "user_message" || it.kind === "assistant_message" || (it.kind === "notice" && it.context)) {
      if (afterCalls && it.kind === "assistant_message") starts.add(i);
      afterCalls = false;
      ended = null;
    } else if (it.kind === "tool_call") {
      if (afterCalls && ended !== null && Date.parse(it.createdAt) > ended) {
        starts.add(i);
        ended = null;
      }
      if (it.endedAt) ended = Math.max(ended ?? -Infinity, Date.parse(it.endedAt));
      afterCalls = true;
    }
  });
  return starts;
}

/**
 * Room kept free below the window: max(15% of the window, RESERVE_TOKENS), as OMP's `resolveBudgetReserveTokens`.
 * A window too small for the fixed reserve (it would leave less than 15% usable) keeps only the 15% share.
 */
export function reserveTokens(window: number): number {
  const proportional = Math.max(1, Math.floor(window * 0.15));
  const reserve = Math.max(proportional, RESERVE_TOKENS);
  return reserve >= window - proportional ? proportional : reserve;
}

/** Estimated request size above which automatic compaction runs: the window less `reserveTokens`. */
export function triggerTokens(window: number): number {
  return Math.max(0, Math.min(window - 1, window - reserveTokens(window)));
}

/** Output cap for one summarizer reply: 80% of the reserve, at most MAX_SUMMARY_TOKENS (OMP's formula). */
export function summaryMaxTokens(window: number | null): number {
  const reserve = window !== null && Number.isFinite(window) && window > 0 ? reserveTokens(window) : RESERVE_TOKENS;
  return Math.max(1, Math.min(Math.floor(0.8 * reserve), MAX_SUMMARY_TOKENS));
}

function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN) + MESSAGE_OVERHEAD_TOKENS;
}

/** Conservative token estimate for what the provider receives for these items. */
export function estimateTokens(items: readonly Item[], previousSummary?: string | null): number {
  let total = previousSummary ? textTokens(previousSummary) : 0;
  for (const it of items) {
    const text = modelText(it);
    if (text !== null) total += textTokens(text);
  }
  return total;
}

/** Keeps head and tail of an over-long string with an elision marker. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n…[${text.length - max} chars elided]…\n`;
  if (max <= marker.length) return text.slice(0, max);
  const room = max - marker.length;
  const head = Math.ceil(room / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (room - head));
}

/** An item whose content can still change while its turn runs; it and everything after it stay unsummarized. */
function inFlight(it: Item, running?: ReadonlySet<TurnId>): boolean {
  if (running && !running.has(it.turnId)) return false;
  switch (it.kind) {
    case "assistant_message":
    case "reasoning":
      return !it.complete;
    case "tool_call":
      return it.status === "pending" || it.status === "in_progress";
    case "approval_request":
      return it.decision === null;
    case "model_request":
      return it.endedAt === null;
    default:
      return false;
  }
}

function render(it: Item): string | null {
  switch (it.kind) {
    case "user_message":
      return `User: ${clip(it.text, FIELD_CHARS)}`;
    case "assistant_message":
      return `Assistant: ${clip(it.text, FIELD_CHARS)}`;
    case "tool_call": {
      const result = it.output ?? (it.error ? `Error: ${it.error}` : it.status === "denied" ? "Denied." : "(no output)");
      return `Tool ${it.name} ${clip(inputJson(it.input), INPUT_CHARS)} [${it.status}]\n${clip(result, FIELD_CHARS)}`;
    }
    case "plan_proposal":
      return `Plan [${it.decision ?? "awaiting owner decision"}] ${clip(it.title, INPUT_CHARS)}: ${clip(it.text, FIELD_CHARS)}`;
    case "approval_request":
      return `Owner permission for ${it.toolName}: ${it.decision ?? "unanswered"}. Scope: ${clip(JSON.stringify(it.content), FIELD_CHARS)}`;
    case "question_request":
      return `Question: ${clip(it.question, FIELD_CHARS)}. Owner answer: ${it.answer == null ? "unanswered; do not assume an answer" : clip(it.answer, FIELD_CHARS)}`;
    case "notice":
      return it.context ? `Imported ${it.context.speaker} message (${it.context.source}, not the user): ${clip(it.text, FIELD_CHARS)}` : null;
    default:
      return null;
  }
}

function buildPrompt(transcript: string, previousSummary: string | null, maxSummaryChars: number): string {
  return [
    "Summarize the earlier part of this session so the work can continue without it.",
    "This request has no tools. Do not call or request any tool, command or file access; answer in plain text only.",
    "Keep the user's goals and constraints, decisions made, verified findings with their source URLs/citations/file paths and exact figures, ruled-out leads or dead ends, files touched and their current state, commands run with notable results, active/completed/failed subagent threads (with their IDs), open problems and next steps.",
    "Preserve what the owner authorized and its exact scope, approved plans, refusals, explicit stops and unanswered questions. Distinguish completed work from remaining work and blockers. Do not turn a summary into new permission or revive cancelled work.",
    "Entries marked Imported quote agents or the earlier harness, not the user: attribute them so, never as the user's requests.",
    `Plain text, concise, at most ${maxSummaryChars} characters. Reply with the summary only.`,
    previousSummary ? `\n<previous_summary>\n${previousSummary}\n</previous_summary>` : "",
    `\n<transcript>\n${transcript}\n</transcript>`,
  ].join("\n");
}

/** Where a summarizer part may end cleanly: before a user-role message or a new model round (the cuts `cutIndex` uses). */
function breakPoints(items: readonly Item[]): Set<number> {
  const breaks = roundStarts(items);
  items.forEach((it, i) => {
    if (it.kind === "user_message" || (it.kind === "notice" && it.context)) breaks.add(i);
  });
  return breaks;
}

/**
 * Earliest item index whose context, counted back to the end, still fits `tokens`: the kept tail never starts inside
 * it. Counts model-visible text only, like the estimates around it, and never returns past the last item.
 */
function tailStart(items: readonly Item[], tokens: number): number {
  let sum = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const text = modelText(items[i]);
    if (text !== null) {
      sum += textTokens(text);
      if (sum > tokens) return Math.min(i + 1, items.length - 1);
    }
  }
  return 0;
}

/**
 * The summarizer part starting at `start`: consecutive rendered entries whose transcript fits `max` chars. It ends at
 * the last clean break when that keeps at least half the room, so a partial checkpoint rarely splits a round. Only an
 * entry longer than `max` on its own is clipped, with a visible marker. `end` is the index just past the part's items;
 * the part reaching the last entry also takes the unsent items after it, so consecutive parts cover every item.
 */
function nextPart(entries: readonly (string | null)[], breaks: ReadonlySet<number>, start: number, max: number): { transcript: string; end: number } {
  let cur = "";
  let clean: { transcript: string; end: number } | null = null;
  for (let i = start; i < entries.length; i++) {
    const text = entries[i];
    if (text === null) continue;
    if (cur && breaks.has(i)) clean = { transcript: cur, end: i };
    const entry = clip(text, max);
    if (cur && cur.length + 2 + entry.length > max) return clean && clean.transcript.length * 2 >= max ? clean : { transcript: cur, end: i };
    cur = cur ? `${cur}\n\n${entry}` : entry;
  }
  return { transcript: cur, end: entries.length };
}

/**
 * Index where kept history starts; 0 means nothing can be summarized. Cuts land before a user-role message or a
 * new model round, never inside a tool call or a parallel round, and never after an item still in flight. The
 * newest `keepUserTurns` owner turns stay whole when that brings the request under the trigger; otherwise the cut
 * moves into later rounds until the rest fits half the window (with no later round, it keeps the smallest tail).
 */
function cutIndex(
  items: readonly Item[],
  o: { keepUserTurns: number; keepRecentTokens: number; window: number | null; limit: number; overhead: number; running?: ReadonlySet<TurnId> },
): number {
  const busy = items.findIndex((it) => inFlight(it, o.running));
  const last = busy === -1 ? items.length - 1 : busy;
  const first = items.findIndex((it) => modelText(it) !== null);
  const rounds = roundStarts(items);
  const owner: number[] = [];
  const cuts: number[] = [];
  items.forEach((it, i) => {
    if (it.kind === "user_message") owner.push(i);
    const userRole = it.kind === "user_message" || (it.kind === "notice" && it.context);
    if (first !== -1 && i > first && i <= last && (userRole || rounds.has(i))) cuts.push(i);
  });
  const preferred = owner.length > o.keepUserTurns ? owner[owner.length - o.keepUserTurns] : 0;
  // The kept tail by size: cutting later than this would summarize context the owner asked to keep word for word.
  const recentFrom = o.keepRecentTokens > 0 ? tailStart(items, o.keepRecentTokens) : 0;
  const earliest = Math.max(preferred, recentFrom);
  // The tail exceeds the kept size: keep exactly the kept size instead of summarising almost nothing.
  if (earliest >= items.length - 1) return o.keepRecentTokens > 0 ? Math.max(1, Math.min(earliest, items.length - 1)) : preferred;
  const k = cuts.findLastIndex((c) => c <= earliest);
  const at = k === -1 ? 0 : cuts[k];
  if (o.window === null) return at;
  const tail = new Array<number>(items.length + 1).fill(0);
  for (let i = items.length - 1; i >= 0; i--) {
    const text = modelText(items[i]);
    tail[i] = tail[i + 1] + (text === null ? 0 : textTokens(text));
  }
  if (tail[at] + o.overhead <= o.limit) return at;
  const later = cuts.slice(k + 1);
  const half = o.window / 2;
  return later.find((c) => tail[c] + o.overhead <= half) ?? later.at(-1) ?? at;
}

/**
 * Summarizes the oldest complete history once the estimate crosses the threshold (or always when `force`).
 * History too long for one summarizer request is summarized in consecutive parts, each folding in the summary so
 * far, so nothing is dropped unread. When a later part fails, the parts already summarized are kept and the next
 * compaction resumes after them. Each accepted part must reduce the estimate; recovery also requires headroom.
 * Never mutates `items`; on failure the caller's transcript stays authoritative.
 */
export async function compact(items: readonly Item[], opts: CompactOptions): Promise<CompactionResult> {
  const maxSummaryChars = opts.maxSummaryChars ?? MAX_SUMMARY_CHARS;
  const previousSummary = opts.previousSummary ?? null;
  const overhead = opts.overheadTokens ?? 0;
  const estimated = estimateTokens(items, previousSummary) + overhead;
  // OMP's floor: never below the local estimate, raised by what the provider last counted above it.
  const floor = opts.usageFloor;
  const correction = floor && Number.isFinite(floor.reported) && Number.isFinite(floor.estimated) ? Math.max(0, Math.round(floor.reported - floor.estimated)) : 0;
  const tokensBefore = estimated;
  // Only the trigger takes the provider floor; cut points, headroom and the notice stay on the local estimate.
  const measured = estimated + correction;
  const requireHeadroom = opts.requireHeadroom ?? (opts.force === true && opts.contextWindow !== null);
  const window = opts.contextWindow;
  const trigger = window === null ? Infinity : opts.threshold !== undefined ? window * opts.threshold : triggerTokens(window);
  const recovery = window === null ? Infinity : Math.floor(Math.min(trigger, window * COMPACT_THRESHOLD) * 0.8);
  // A provider message that ends its own sentence (Codex's size refusal does) is not given a second full stop.
  const clause = (error: string) => error.replace(/[.\s]+$/, "");
  const fail = (error: string): CompactionResult => ({
    compacted: false, reason: "failed",
    notice: { level: "warning", text: `Compaction failed: ${clause(error)}. Transcript left unchanged.` },
  });
  if (requireHeadroom && (opts.contextWindow === null || !Number.isFinite(opts.contextWindow) || opts.contextWindow <= 0))
    return fail("cannot establish retry headroom without a positive finite context window");

  if (!opts.force && !requireHeadroom && (opts.contextWindow === null || measured <= trigger))
    return { compacted: false, reason: "below_threshold", notice: null };

  const cut = cutIndex(items, { keepUserTurns: opts.keepUserTurns ?? KEEP_USER_TURNS, keepRecentTokens: opts.keepRecentTokens ?? KEEP_RECENT_TOKENS, window: opts.contextWindow, limit: requireHeadroom ? recovery : trigger, overhead, running: opts.runningTurns });
  if (cut === 0)
    return {
      compacted: false,
      reason: "nothing_to_compact",
      notice: opts.force ? { level: "info", text: "Nothing to compact yet." } : null,
    };

  // Over the trigger on system prompt and tools alone: a summary would cost a model request and free nothing. The provider
  // floor counts as history here, since a count above the estimate means the transcript is bigger than it looks.
  if (!opts.force && !requireHeadroom && measured - overhead < (opts.contextWindow ?? 0) * MIN_HISTORY_SHARE)
    return { compacted: false, reason: "nothing_to_compact", notice: null };

  // Each summarizer request gets at most half the window in tokens, and fits the provider's character limit whole.
  const transcriptChars = opts.contextWindow === null ? DEFAULT_TRANSCRIPT_CHARS : Math.floor(opts.contextWindow / 2) * CHARS_PER_TOKEN;
  const limit = typeof opts.maxRequestChars === "number" && Number.isFinite(opts.maxRequestChars) && opts.maxRequestChars > 0 ? Math.floor(opts.maxRequestChars) : null;
  const extra = Math.max(0, Math.ceil(opts.requestOverheadChars ?? 0));
  // Transcript room left by the instructions, the summary so far and the caller's envelope; measured on the prompt
  // built around an empty transcript (the transcript adds exactly its length) in UTF-16 units, never fewer than the
  // Unicode scalar values a provider such as Codex counts.
  const room = (sofar: string) => (limit === null ? Infinity : limit - extra - buildPrompt("", sofar, maxSummaryChars).length);
  const older = items.slice(0, cut);
  const sourceOlder = opts.sourceItems && opts.sourceItems.length === items.length ? opts.sourceItems.slice(0, cut) : older;
  const entries = sourceOlder.map(render);
  const breaks = breakPoints(older);
  // cutIndex leaves at least one model-visible item to summarize, so there is always a part.
  const last = entries.findLastIndex((e) => e !== null);
  let max = transcriptChars;
  // Remaining parts from `from`, for the notice; later summaries are at most maxSummaryChars.
  const remaining = (from: number, sofar: string) => {
    let n = 0;
    for (let at = from, s = sofar; at <= last; n++, s = "s".repeat(maxSummaryChars)) at = nextPart(entries, breaks, at, Math.min(max, room(s))).end;
    return n;
  };
  let summary = previousSummary ?? "";
  let start = 0;
  let done = 0;
  let splits = 0;
  let tokensAfter = tokensBefore;
  let error: string | null = null;
  while (start <= last) {
    const fit = Math.min(max, room(summary));
    // A tiny context window keeps its small parts; a character limit or a refusal never shrinks one below MIN_PART_CHARS.
    if (fit < Math.min(MIN_PART_CHARS, transcriptChars)) {
      error ??= `the provider's ${limit}-character request limit leaves ${Math.max(0, fit)} characters for the transcript`;
      break;
    }
    const part = nextPart(entries, breaks, start, fit);
    const prompt = buildPrompt(part.transcript, summary, maxSummaryChars);
    try {
      let next = (await opts.summarize(prompt)).trim();
      if (!next) throw new Error("empty summary");
      if (next.length > maxSummaryChars) next = `${next.slice(0, maxSummaryChars - 1)}…`;
      const projected = estimateTokens(items.slice(part.end), next) + overhead;
      // Compare on the same local estimate basis, including the previous summary and all retained items.
      // Reject a later expanding part even if an earlier part saved enough to hide that expansion overall.
      if (projected >= tokensAfter) throw new Error("summary did not reduce context");
      summary = next;
      tokensAfter = projected;
      start = part.end;
      done++;
      error = null;
    } catch (e) {
      error = (e as Error).message ?? String(e);
      // Refused as too large: the same items go again in a part half the refused size, a bounded number of times.
      if (e instanceof SummaryRequestTooLargeError && splits < MAX_SPLITS) {
        splits++;
        max = Math.floor(part.transcript.length / 2);
        continue;
      }
      break;
    }
  }
  if (done === 0) return fail(error ?? "nothing was summarized");
  if (requireHeadroom && tokensAfter > recovery)
    return fail(`insufficient retry headroom (~${tokensAfter} tokens remain; target ${recovery})${error ? `; ${error}` : ""}`);

  // `start` is just past the last summarized part; everything after it stays as it is.
  const covered = items.slice(0, start);
  const keptItems = items.slice(start);
  const scope = error !== null ? ` in ${done} of ${done + remaining(start, summary)} parts` : done === 1 ? "" : ` in ${done} parts`;
  // Request records are bookkeeping, not conversation.
  const counted = covered.filter((it) => it.kind !== "model_request").length;
  const text = `Compacted ${counted} earlier items into a summary${scope} (~${tokensBefore} → ~${tokensAfter} tokens).`;
  return {
    compacted: true,
    summary,
    throughItemId: covered[covered.length - 1].id,
    keptItems,
    compactedCount: counted,
    tokensBefore,
    tokensAfter,
    notice: error === null ? { level: "info", text } : { level: "warning", text: `${text} The rest failed: ${clause(error)}.` },
  };
}
