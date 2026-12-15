import assert from "node:assert/strict";
import { test } from "node:test";
import type { TodoItem } from "@apollo/protocol";
import { openTodosLine, TODO_REMINDER_MAX, todoStopDecision, type TodoStopInput } from "../todo.js";

const todos: TodoItem[] = [{ id: "1", text: "build", status: "done" }, { id: "2", text: "verify", status: "pending" }];
const base: TodoStopInput = { todos, touched: true, ownerBoundary: false, waitingAgents: 0, reminders: 0, callsSinceReminder: 0, callsSinceTodoUpdate: 0 };

test("no decision for an untouched, finished or owner-held checklist", () => {
  assert.equal(todoStopDecision({ ...base, touched: false }).action, "none");
  assert.equal(todoStopDecision({ ...base, todos: todos.map(t => ({ ...t, status: "done" as const })) }).action, "none");
  assert.equal(todoStopDecision({ ...base, ownerBoundary: true, reminders: TODO_REMINDER_MAX }).action, "none");
});

test("waiting on agents ends without a reminder, an error or owner input", () => {
  const d = todoStopDecision({ ...base, waitingAgents: 2, reminders: 1 });
  assert.equal(d.action, "end");
  assert.ok(d.action === "end" && d.reason === "waiting_on_agents" && d.level === "info" && !d.needsInput);
});

test("first reminder distinguishes a stale checklist from unfinished work", () => {
  const unfinished = todoStopDecision(base);
  assert.ok(unfinished.action === "remind" && unfinished.kind === "unfinished");
  assert.match(unfinished.note, /Unfinished work remains.*\(1\/3 reminder\)\. Continue/s);
  const stale = todoStopDecision({ ...base, callsSinceTodoUpdate: 4 });
  assert.ok(stale.action === "remind" && stale.kind === "stale");
  assert.match(stale.note, /4 tool call\(s\) ran after its last update\. Reconcile it with verified progress/);
  for (const d of [unfinished, stale]) assert.ok(d.action === "remind" && /Do not repeat finished actions or mark unfinished work done/.test(d.note) && /2\. \[ \] verify/.test(d.note));
});

test("later reminders need progress; no progress or the cap ends visibly open, never as done", () => {
  assert.equal(todoStopDecision({ ...base, reminders: 1, callsSinceReminder: 3 }).action, "remind");
  const stalled = todoStopDecision({ ...base, reminders: 1, callsSinceReminder: 0 });
  assert.ok(stalled.action === "end" && stalled.reason === "no_progress" && stalled.level === "warning" && stalled.needsInput);
  const capped = todoStopDecision({ ...base, reminders: TODO_REMINDER_MAX, callsSinceReminder: 9 });
  assert.ok(capped.action === "end" && capped.reason === "limit" && capped.needsInput);
  for (const d of [stalled, capped]) assert.ok(d.action === "end" && /1 of 2 checklist item\(s\) still open/.test(d.notice) && /not marked done/.test(d.notice));
});

test("every reachable sequence of replies is bounded by the reminder cap", () => {
  let reminders = 0;
  for (let reply = 0; reply < 100; reply++) {
    const d = todoStopDecision({ ...base, reminders, callsSinceReminder: 5, callsSinceTodoUpdate: 5 });
    if (d.action !== "remind") break;
    reminders++;
  }
  assert.equal(reminders, TODO_REMINDER_MAX);
});

test("open checklist line names open items and is absent when all are done", () => {
  assert.equal(openTodosLine(undefined), null);
  assert.equal(openTodosLine([{ id: "1", text: "x", status: "done" }]), null);
  assert.equal(openTodosLine(todos), "Checklist left open: 1 of 2 item(s) not done (2. verify). Open items are not finished work.");
});
