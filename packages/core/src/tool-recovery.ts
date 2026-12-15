import type { ToolCallItem, ToolContent } from "@apollo/protocol";
import { MAX_TOOL_OUTPUT, type Store, truncate } from "./store.js";

/** `error` of a tool call that was executing when the core stopped: it ran, but nobody saw how it ended. */
export const TOOL_INTERRUPTED_ERROR = "interrupted: outcome unknown";
/** `error` of a tool call recorded but never started (still pending or awaiting approval) when the core stopped. */
export const TOOL_NOT_RUN_ERROR = "not run: core restarted";

const PARTIAL_BUDGET = MAX_TOOL_OUTPUT - 2_000;

/** What the tool showed before the restart, oldest first: terminal tails, text and the paths of proposed diffs. */
function partialOutput(item: ToolCallItem): string {
  const parts = item.content.map((c: ToolContent) =>
    c.type === "terminal" ? `$ ${c.command}\n${c.output}` : c.type === "text" ? c.text : `(diff for ${c.path})`);
  if (item.output) parts.push(item.output);
  const text = parts.filter(p => p.trim()).join("\n");
  // Keep the newest part: a terminal tail ends with the most recent output.
  return text.length > PARTIAL_BUDGET ? `…[${text.length - PARTIAL_BUDGET} earlier chars not kept]\n${text.slice(-PARTIAL_BUDGET)}` : text;
}

/** The model-facing result for an interrupted call. Never a success, never a reason to repeat it unchecked. */
export function interruptedToolOutput(item: ToolCallItem, reason: string): string {
  const partial = partialOutput(item);
  return truncate(
    `Interrupted: ${reason} while this ${item.name} call was running, so its outcome is unknown. It may have partly or fully taken effect. ` +
      "Apollo does not retry it. Check the actual state (files, processes, remote systems) before repeating it, and do not report it as done." +
      (partial ? `\n\nOutput recorded before the interruption:\n${partial}` : "\n\nNo output was recorded before the interruption."),
    MAX_TOOL_OUTPUT,
  );
}

/**
 * What a tool's own records add to its interrupted or not-run result (command jobs: `commandRecoveryNote`), or null.
 * Only facts the records establish; never a claim that a process was stopped.
 */
export type RecoveryNote = (item: ToolCallItem, started: boolean) => string | null;

/**
 * Crash/restart recovery for tool calls: nothing is running in a fresh process. A call that never started is closed as
 * not run; one that was executing is closed as failed with an explicit unknown outcome, keeping its partial content
 * and output. Nothing is re-executed. Returns the number of calls closed.
 */
export function reconcileInterruptedTools(store: Store, reason: string, note?: RecoveryNote): number {
  // The items table keeps each item as first started or last completed; unfinished calls have no endedAt yet.
  const rows = store.db.prepare(
    "SELECT DISTINCT thread_id FROM items WHERE json_extract(json, '$.kind') = 'tool_call' AND json_extract(json, '$.endedAt') IS NULL",
  ).all() as { thread_id: string }[];
  let closed = 0;
  const endedAt = new Date().toISOString();
  for (const { thread_id } of rows) {
    if (!store.getThread(thread_id)) continue;
    // Folded via threadFold without holding the entire event array in memory.
    for (const item of store.threadFold(thread_id, false).result().items) {
      if (item.kind !== "tool_call" || item.endedAt !== null || (item.status !== "pending" && item.status !== "in_progress")) continue;
      const started = item.status === "in_progress";
      let extra: string | null = null;
      try {
        extra = note?.(item, started) ?? null;
      } catch {
        extra = null; // A note is an addendum; recovery itself never fails on it.
      }
      const base = started ? interruptedToolOutput(item, reason) : `Not run: ${reason} before this call started. Nothing was executed.`;
      store.appendEvent({
        type: "item/completed",
        item: {
          ...item,
          status: "failed",
          error: started ? TOOL_INTERRUPTED_ERROR : TOOL_NOT_RUN_ERROR,
          // The note goes first so the output bound never cuts it; the partial output keeps its newest part.
          output: extra ? truncate(`${extra}\n\n${base}`, MAX_TOOL_OUTPUT) : base,
          endedAt,
        },
      });
      closed++;
    }
  }
  return closed;
}
