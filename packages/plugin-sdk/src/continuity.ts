import { createHash } from "node:crypto";
import type { ProviderMessage } from "./types.js";

/**
 * Why a provider with its own conversation state (Claude Code sessions, Codex threads) did or did not continue it.
 * Stable codes for logs and counts; never content. `continued` is the only one that resumed.
 */
export type ContinuityReason =
  | "continued"
  /** Nothing kept for this chat (first request, or a request no chat continues). */
  | "no_session"
  /** The chat's last request did not complete (error, Stop, steer, crash), so its state was not kept. */
  | "previous_incomplete"
  /** Kept state was dropped to bound how many chats keep one. */
  | "evicted"
  | "account_changed"
  | "model_changed"
  | "capacity_changed"
  /** Held by a provider process that can no longer attach it. */
  | "thread_unreachable"
  | "instructions_changed"
  | "tools_changed"
  /** No earlier history: the whole request is the prompt. */
  | "no_prior_history"
  /** No trailing user message to send as the new prompt. */
  | "no_new_prompt"
  /** The history before the prompt is shorter than what the session holds (compaction, edit, rewind). */
  | "history_shorter"
  /**
   * The session's last prompt reappears at the end of this request instead of where it was sent: request-only
   * continuation notes re-appended after later work. The core's anchored notes (core `continuation-notes.ts`) avoid it.
   */
  | "note_moved"
  | "history_changed"
  | "replayed_calls_differ"
  | "image_budget"
  /** Resuming was tried and the provider no longer had the state; a fresh one was started. */
  | "resume_failed";

/** 12 hex characters of SHA-256: enough to compare requests in logs, nothing of the text itself. */
export function shortDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

const SECTION = /^<([a-z][a-z0-9_]{0,39})(?:\s[^>\n]*)?>\s*$/;

/**
 * Per-section digests of a system prompt, by its top-level `<tag>` lines (Apollo's own: `apollo_harness`,
 * `device_context`, `skills`, project context, ...); text before the first tag is `preamble`. Names are tag names only,
 * bounded to 32 sections; a repeated name gets `#2`. Used to say which part of the instructions changed, never what.
 */
export function sectionDigests(system: string): Record<string, string> {
  const parts = new Map<string, string[]>();
  let name = "preamble";
  let depthTag: string | null = null;
  const seen = new Map<string, number>();
  for (const line of system.split("\n")) {
    // Annotated: `depthTag` is assigned from `open` inside this loop, so TS cannot infer `open` from its initializer.
    const open: RegExpExecArray | null = depthTag === null ? SECTION.exec(line) : null;
    if (open && parts.size < 32) {
      const n = (seen.get(open[1]) ?? 0) + 1;
      seen.set(open[1], n);
      name = n === 1 ? open[1] : `${open[1]}#${n}`;
      depthTag = open[1];
    }
    (parts.get(name) ?? parts.set(name, []).get(name)!).push(line);
    if (depthTag !== null && line.trim() === `</${depthTag}>`) {
      depthTag = null;
      name = "untagged";
    }
  }
  return Object.fromEntries([...parts].map(([k, v]) => [k, shortDigest(v.join("\n"))]));
}

/** Names of sections added, removed or changed between two `sectionDigests`, sorted. */
export function changedSections(before: Record<string, string> | undefined, after: Record<string, string>): string[] {
  if (!before) return ["unknown"];
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((n) => before[n] !== after[n]).sort();
}

/** A digest over messages, as each provider defines it (Codex leaves tool result text out). */
export type HistoryDigest = (messages: ProviderMessage[]) => string;

/** What a session records about the request that left it, for `historyReason`. */
export interface HistoryMark {
  /** Messages the session holds, and their digest. */
  count: number;
  prefix: string;
  /** Messages before that request's prompt, and their digest; the prompt is `count - held`. Absent on older sessions. */
  held?: number;
  heldPrefix?: string;
}

/**
 * Classifies why `rest` (non-system messages, prompt from `start`) does not extend `mark`: the history checks of a
 * provider's continuation, in the order it makes them. Null when the history extends it; calls/images are the
 * provider's own checks after this one.
 */
export function historyReason(rest: ProviderMessage[], start: number, mark: HistoryMark, digest: HistoryDigest): ContinuityReason | null {
  if (start === 0) return "no_prior_history";
  if (start === rest.length) return "no_new_prompt";
  if (mark.count <= start && digest(rest.slice(0, mark.count)) === mark.prefix) return null;
  // The prefix before the last prompt is intact, and that prompt now sits in this request's trailing user messages,
  // after later work: it was moved there (request-only notes re-appended), not replaced. Diagnostic path only.
  if (mark.held !== undefined && mark.heldPrefix !== undefined && mark.held < start && mark.count > mark.held) {
    const promptLen = mark.count - mark.held;
    const held = rest.slice(0, mark.held);
    if (digest(held) === mark.heldPrefix)
      for (let p = start; p + promptLen <= rest.length; p++)
        if (digest([...held, ...rest.slice(p, p + promptLen)]) === mark.prefix) return "note_moved";
  }
  if (mark.count > start) return "history_shorter";
  return "history_changed";
}

/**
 * One log fragment of the continuity decision: reason code and digests only, never prompt text or secrets.
 * `sections` are the instruction sections that changed since the kept state (`sectionDigests` names).
 */
export function continuityFields(f: {
  reason: ContinuityReason;
  system: string;
  tools: string;
  count: number;
  prefix: string;
  sections?: string[];
}): string {
  return `reason=${f.reason} sys=${f.system.slice(0, 12)} tools=${f.tools.slice(0, 12)} hist=${f.prefix.slice(0, 12)}/${f.count}${f.sections?.length ? ` sections=${f.sections.slice(0, 8).join(",")}` : ""}`;
}
