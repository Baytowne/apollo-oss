import type { ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { ThreadId, TodoItem } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import type { Store } from "./store.js";

export const MAX_TODOS = 50;
export const MAX_TODO_TEXT = 300;
const STATUSES: readonly TodoItem["status"][] = ["pending", "in_progress", "done"];

/** Core-owned tool: the chat's visible todo list (`Thread.todos`). Read tier, so plan mode can use it too. */
export const TODO_TOOL: ToolDefinition = {
  name: "todo",
  description:
    "Track multi-step work in the saved checklist. Desktop/web and iPhone chats show it near the composer. Use it when a task has three or more distinct steps: `set` the whole list once you know the steps, then `update` each item's status as you go (one item in_progress at a time; mark it done as soon as it is). Skip it for single-step or conversational requests. Returns the current list.",
  tier: "read",
  inputSchema: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["set", "update"], description: "`set` replaces the list; `update` changes one item's status." },
      items: {
        type: "array",
        maxItems: MAX_TODOS,
        description: "For `set`: the full list in order.",
        items: {
          type: "object",
          properties: {
            text: { type: "string", maxLength: MAX_TODO_TEXT },
            status: { type: "string", enum: STATUSES, description: "Defaults to pending." },
          },
          required: ["text"],
        },
      },
      id: { type: "string", description: "For `update`: the item id shown in the list." },
      status: { type: "string", enum: STATUSES, description: "For `update`: the new status." },
    },
    required: ["op"],
  },
};

const MARK: Record<TodoItem["status"], string> = { pending: "[ ]", in_progress: "[~]", done: "[x]" };

/** The list as the model reads it back: one `id. [mark] text` line per item. */
export function renderTodos(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return "Todo list is empty.";
  const done = todos.filter((t) => t.status === "done").length;
  return [`Todos (${done}/${todos.length} done):`, ...todos.map((t) => `${t.id}. ${MARK[t.status]} ${t.text}`)].join("\n");
}

const isStatus = (s: unknown): s is TodoItem["status"] => STATUSES.includes(s as TodoItem["status"]);

/** Validates `todo` input against the current list: the new list, or why the input is invalid. */
export function applyTodo(current: readonly TodoItem[], input: unknown): TodoItem[] | string {
  if (!isRecord(input)) return "input must be an object";
  if (input.op === "set") {
    if (!Array.isArray(input.items)) return "set needs items: [{ text, status? }]";
    if (input.items.length > MAX_TODOS) return `at most ${MAX_TODOS} items`;
    const out: TodoItem[] = [];
    for (const [i, it] of input.items.entries()) {
      const text = isRecord(it) && typeof it.text === "string" ? it.text.trim() : "";
      if (!text || [...text].length > MAX_TODO_TEXT) return `item ${i + 1}: text must be 1–${MAX_TODO_TEXT} characters`;
      const status = isRecord(it) && it.status !== undefined ? it.status : "pending";
      if (!isStatus(status)) return `item ${i + 1}: status must be one of ${STATUSES.join(", ")}`;
      out.push({ id: String(i + 1), text, status });
    }
    return out;
  }
  if (input.op === "update") {
    const id = typeof input.id === "string" || typeof input.id === "number" ? String(input.id) : "";
    if (!current.some((t) => t.id === id)) return `no todo with id "${id}"; ids: ${current.map((t) => t.id).join(", ") || "(list is empty)"}`;
    if (!isStatus(input.status)) return `status must be one of ${STATUSES.join(", ")}`;
    const status = input.status;
    return current.map((t) => (t.id === id ? { ...t, status } : t));
  }
  return 'op must be "set" or "update"';
}

/** Core `todo`: applies the op to `Thread.todos` through the store, which emits `thread/updated`. */
export function runTodo(store: Store, threadId: ThreadId, input: unknown): ToolResult {
  const next = applyTodo(store.requireThread(threadId).todos ?? [], input);
  if (typeof next === "string") return { output: `Error: ${next}`, isError: true };
  store.updateThread(threadId, { todos: next });
  return { output: renderTodos(next) };
}

/** End-of-turn checklist reminders per turn. Each after the first needs new progress since the previous one. */
export const TODO_REMINDER_MAX = 3;

/** What the turn loop knows when a reply ends without tool calls. */
export interface TodoStopInput {
  todos: readonly TodoItem[];
  /** A `todo` call completed in this turn; an older list never makes a turn a work request. */
  touched: boolean;
  /** A question, blocker, denial or plan mode: the owner holds the next step. */
  ownerBoundary: boolean;
  /** Own agents still running, or detached results not yet delivered. Their results start a follow-up turn. */
  waitingAgents: number;
  /** Reminders already sent this turn. */
  reminders: number;
  /** Completed tool calls since the previous reminder (any tool, `todo` included). Ignored before the first reminder. */
  callsSinceReminder: number;
  /** Completed non-`todo` tool calls after the last completed `todo` call: the list may lag behind real work. */
  callsSinceTodoUpdate: number;
}

export type TodoStopDecision =
  | { action: "none" }
  | { action: "remind"; kind: "stale" | "unfinished"; note: string }
  | { action: "end"; reason: "waiting_on_agents" | "no_progress" | "limit"; level: "info" | "warning"; notice: string; needsInput: boolean };

const openItems = (todos: readonly TodoItem[]) => todos.filter((t) => t.status !== "done");

/** One line for a result or relay when a checklist still has open items; null when nothing is open. */
export function openTodosLine(todos: readonly TodoItem[] | undefined): string | null {
  const open = openItems(todos ?? []);
  if (!open.length) return null;
  return `Checklist left open: ${open.length} of ${todos!.length} item(s) not done (${open.map((t) => `${t.id}. ${t.text}`).join("; ").slice(0, 600)}). Open items are not finished work.`;
}

/**
 * Pure decision for a reply that ended while this turn's checklist has open items. Reminders are bounded and need
 * progress; waiting on agents is not unfinished work; ending without finishing is a visible open state, never an
 * error caused by bookkeeping and never a claim that the work was done.
 */
export function todoStopDecision(s: TodoStopInput): TodoStopDecision {
  const open = openItems(s.todos);
  if (!s.touched || s.ownerBoundary || open.length === 0) return { action: "none" };
  const summary = `${open.length} of ${s.todos.length} checklist item(s) still open`;
  if (s.waitingAgents > 0)
    return { action: "end", reason: "waiting_on_agents", level: "info", needsInput: false,
      notice: `${summary} while ${s.waitingAgents} agent(s) are still working; their results start a follow-up turn here. The open items stay open.` };
  if (s.reminders >= TODO_REMINDER_MAX)
    return { action: "end", reason: "limit", level: "warning", needsInput: true,
      notice: `Turn ended with ${summary} after ${s.reminders} reminders. They are not marked done; inspect them before resuming.` };
  if (s.reminders > 0 && s.callsSinceReminder === 0)
    return { action: "end", reason: "no_progress", level: "warning", needsInput: true,
      notice: `Turn ended with ${summary}; the last reminder brought no new tool work. They are not marked done; inspect them before resuming.` };
  const n = s.reminders + 1;
  const stale = s.callsSinceTodoUpdate > 0;
  const note = (stale
    ? `Unfinished work remains on this turn's todo list (${n}/${TODO_REMINDER_MAX} reminder), and ${s.callsSinceTodoUpdate} tool call(s) ran after its last update. Reconcile it with verified progress: mark only verified items done and keep blocked items open with the reason. Then continue authorized actionable work, or explain the blocker and ask the necessary question.`
    : `Unfinished work remains on this turn's todo list (${n}/${TODO_REMINDER_MAX} reminder). Continue authorized actionable work and verify it. If blocked or waiting on the owner, explain the blocker and ask the necessary question.`)
    + ` Do not repeat finished actions or mark unfinished work done.\n${renderTodos(s.todos)}`;
  return { action: "remind", kind: stale ? "stale" : "unfinished", note };
}
