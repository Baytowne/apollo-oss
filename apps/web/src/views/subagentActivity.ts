import type { Thread } from "@apollo/protocol";
import type { ThreadView } from "../client/store";
import { overviewTurn } from "./agentModel";
import { isActive } from "./runStats";

export const activeSubagent = (thread: Thread) => !thread.vibeWorker?.killed && isActive(thread);

/** Show recorded work only, scoped to the latest turn so an old tool cannot look live. */
export function subagentActivity(thread: Thread, view?: ThreadView): { task: string | null; activity: string | null; waiting: boolean } {
  const items = view?.items ?? [];
  const task = items.findLast((item) => item.kind === "user_message" && !item.steered && item.source !== "chat_send" && item.text.trim());
  const lastTurn = view ? overviewTurn(view) : null;
  const current = lastTurn ? items.filter((item) => item.turnId === lastTurn.id) : [];
  const active = activeSubagent(thread);
  const question = active ? view?.pendingQuestions.findLast((q) => !lastTurn || q.turnId === lastTurn.id) : undefined;
  const waiting = active && (thread.status === "waiting_approval" || !!question || !!view?.pendingApprovals.some((a) => !lastTurn || a.turnId === lastTurn.id));
  let activity: string | null = null;
  if (waiting) activity = question ? "Waiting for your answer" : "Waiting for approval";
  else if (active) {
    const tool = current.findLast((item) => item.kind === "tool_call" && (item.status === "in_progress" || item.status === "pending"));
    const update = current.findLast((item) => item.kind === "assistant_message" && item.text.trim());
    const request = current.findLast((item) => item.kind === "model_request" && !item.endedAt);
    if (tool?.kind === "tool_call") activity = `${tool.status === "pending" ? "Queued tool" : "Tool"}: ${tool.title || tool.name}`;
    else if (update?.kind === "assistant_message") activity = `Latest update: ${update.text}`;
    else if (request) activity = "Generating a response";
    else activity = view?.loaded ? "No activity recorded for this turn yet" : "Activity not loaded yet";
  } else {
    const result = current.findLast((item) => item.kind === "assistant_message" && item.text.trim());
    if (lastTurn?.error) activity = lastTurn.error;
    else if (result?.kind === "assistant_message") activity = `Last update: ${result.text}`;
  }
  return { task: task?.kind === "user_message" ? task.text : null, activity, waiting };
}
