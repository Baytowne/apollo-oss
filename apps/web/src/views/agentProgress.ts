import type { Item, TodoItem, Turn } from "@apollo/protocol";

/** Core todo receipts are durable, turn-scoped full lists. Thread.todos alone has no turn identity. */
export function checklistForTurn(items: readonly Item[], turnId: string | null): TodoItem[] | null {
  if (!turnId) return null;
  for (const item of [...items].reverse()) {
    if (item.turnId !== turnId || item.kind !== "tool_call" || item.name !== "todo" || item.status !== "completed") continue;
    if (!item.output) return null;
    if (item.output === "Todo list is empty.") return [];
    const header = /^Todos \((\d+)\/(\d+) done\):\n/.exec(item.output);
    if (!header) return null;
    const matches = item.output.slice(header[0].length).replace(/\n+$/, "").split("\n").map((line) => /^([^\s.]+)\. \[([ x~])\] (.*)$/.exec(line));
    if (matches.some((match) => !match)) return null;
    const rows = matches.map((m): TodoItem => ({
      id: m![1]!, text: m![3]!, status: m![2] === "x" ? "done" : m![2] === "~" ? "in_progress" : "pending",
    }));
    // A truncated receipt cannot establish a denominator.
    if (rows.length === Number(header[2]) && rows.filter((row) => row.status === "done").length === Number(header[1])) return rows;
    return null;
  }
  return null;
}

export interface ChecklistProgress { completed: number; total: number; current: string | null }
export function checklistProgress(items: readonly Item[], turnId: string | null): ChecklistProgress | null {
  const todos = checklistForTurn(items, turnId);
  return todos?.length ? { completed: todos.filter((t) => t.status === "done").length, total: todos.length,
    current: todos.find((t) => t.status === "in_progress")?.text ?? null } : null;
}

/** Latest recorded timestamp in this turn; no prior-turn tools or configuration edits. */
export function lastAgentActivity(items: readonly Item[], turn: Turn | null): number | null {
  const stamps = [turn?.startedAt, turn?.endedAt, ...items.flatMap((item) => [
    item.createdAt, ...("startedAt" in item ? [item.startedAt] : []), ...("endedAt" in item ? [item.endedAt] : []),
    ...("firstTokenAt" in item ? [item.firstTokenAt] : []),
  ])].flatMap((iso) => { const value = iso ? Date.parse(iso) : NaN; return Number.isFinite(value) ? [value] : []; });
  return stamps.length ? Math.max(...stamps) : null;
}

/** These exact core sentinel errors record an intentional interruption, not a provider failure. */
export const isBlockingRequestError = (error: string | null | undefined): boolean => !!error && !["aborted", "paused", "steered"].includes(error);
