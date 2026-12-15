import type { Item, NoticeItem, UserMessageItem } from "@apollo/protocol";

// Messages the core wrote for an agent, never typed by the owner: a `chat_send`/`inject_subagent` message or a finished
// agent's relayed answer (user_message with source "chat_send"), and a detached task's delivered result (notice with
// context.source "owner-job"). Recognised only by that structured provenance: owner text that happens to contain the
// same words stays an owner message. The header parse only splits routing scaffolding (sender id, hop, reply
// instruction) from the body for display; the stored text and what the model receives are unchanged.

export interface AgentEntry {
  kind: "message" | "result";
  /** Sending chat or finished agent's title; null when the text carries no recognisable header. */
  sender: string | null;
  /** Thread id of the sender or finished agent, when the text names one. */
  threadId: string | null;
  /** "finished", "error", "aborted", "completed", ... for a result; null for a plain message. */
  status: string | null;
  /** What the agent said, without the routing header. */
  body: string;
  /** Routing lines removed from the default view (header, result preamble, role line), kept for the details. */
  routing: string[];
  hop: number | null;
}

const HEADER = /^\[Message from Apollo chat "([^"\n]*)" \(([^)\s]+)\), hop (\d+)\. Not typed by the owner; reply with chat_send to \S+ if a reply is needed\.\]\s*/;
const RELAY = /^Agent "((?:[^"\\\n]|\\.)*)" \(([^)\s]+)\) (\w+)\. This is its result, not a new user instruction\.\s*/;
const RECEIPT = /^Detached task (\S+) completed\. This is a tool result, not a new user instruction\.\n/;
const CHILD = /^(?:Agent|Subagent) thread (\S+?)\.? (\w+)\.?[^\n]*\n(?:(Role:[^\n]*)\n)?\s*/;

export const isAgentMessage = (item: Item): item is UserMessageItem => item.kind === "user_message" && item.source === "chat_send";
export const isAgentResult = (item: Item): boolean => item.kind === "notice" && item.context?.source === "owner-job";

export function agentEntry(item: UserMessageItem | NoticeItem): AgentEntry {
  let text = item.text;
  const routing: string[] = [];
  if (item.kind === "notice") {
    const receipt = RECEIPT.exec(text);
    if (receipt) { routing.push(receipt[0].trim()); text = text.slice(receipt[0].length); }
    const child = CHILD.exec(text);
    if (child) { routing.push(...child[0].trim().split("\n").filter(Boolean)); text = text.slice(child[0].length); }
    return { kind: "result", sender: null, threadId: child?.[1] ?? null, status: child?.[2] ?? "finished", body: text.trim(), routing, hop: null };
  }
  const head = HEADER.exec(text);
  if (head) { routing.push(head[0].trim()); text = text.slice(head[0].length); }
  const relay = RELAY.exec(text);
  if (relay) { routing.push(relay[0].trim()); text = text.slice(relay[0].length); }
  return {
    kind: relay ? "result" : "message",
    sender: head ? head[1]!.trim() || null : null,
    threadId: relay?.[2] ?? head?.[2] ?? null,
    status: relay?.[3] ?? null,
    body: text.trim(),
    routing,
    hop: head ? Number(head[3]) : null,
  };
}

const STATUS_PHRASE: Record<string, string> = { finished: "finished", completed: "finished", error: "stopped with an error", aborted: "was stopped", stopped: "was stopped", interrupted: "was interrupted", failed: "failed" };

/** One-line label: "Message from Builder", "Builder finished", "Agent finished". `name` overrides a missing sender. */
export function agentLabel(e: AgentEntry, name?: string | null): string {
  const who = e.sender ?? name ?? null;
  if (e.kind === "result") return `${who ?? "Agent"} ${STATUS_PHRASE[e.status ?? "finished"] ?? e.status}`;
  return who ? `Message from ${who}` : "Agent message";
}

/** First meaningful line of the body, flattened, for the collapsed row. */
export function agentPreview(e: AgentEntry, max = 160): string {
  const line = e.body.split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/[*_`]/g, "").trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
