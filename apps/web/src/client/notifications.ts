import type { ApolloEvent, Thread } from "@apollo/protocol";

/** Native alerts follow main-agent settlement, never individual provider/child turns. */
export function desktopNotification(event: ApolloEvent, thread: Thread | undefined): { title: string; body: string; threadId: string } | null {
  if (!thread || thread.lineageKind === "subagent" || thread.vibeWorker) return null;
  // The core decides which device hears about it (alerts.ts): the one the owner last used for this chat.
  const alert = event.type === "run/settled" || event.type === "approval/requested" || event.type === "question/requested" ? event.alert : undefined;
  if (alert !== "desktop" && alert !== "both") return null;
  const title = thread.title || "Session";
  const threadId = thread.id;
  if (event.type === "approval/requested")
    return { threadId, title: `Approval needed: ${title}`, body: event.request.title };
  if (event.type === "question/requested")
    return { threadId, title: `Needs input: ${title}`, body: event.request.question };
  if (event.type !== "run/settled" || event.turn.status === "running") return null;
  if (event.turn.status === "completed" && event.needsInput)
    return { threadId, title: `Needs input: ${title}`, body: "The agent needs your input." };
  const status = event.turn.status === "completed" ? "finished" : event.turn.status === "aborted" ? "interrupted" : "failed";
  return { threadId, title: `${title}: ${status}`, body: event.turn.status === "completed" ? "The agent finished its work." : event.turn.status === "aborted" ? "The run stopped." : "The run failed." };
}
