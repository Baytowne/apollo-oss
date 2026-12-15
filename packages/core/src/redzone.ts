// Redzone: a small read-only view of a chat's agents, for the clients' broadcast screen. It never folds a whole agent
// chat, whose events can run to hundreds of thousands of streaming snippets: it reads the newest non-streaming events.
import type { AttachmentInfo, Item, RedzoneAgent, RedzoneContent, RedzoneFeed, RedzonePicture, Thread, ThreadId, ToolCallItem, Turn } from "@apollo/protocol";
import { fold, type Store } from "./store.js";

/** The owner watches current work: a finished agent stays on screen this long, then drops off. */
export const REDZONE_RECENT_MS = 30 * 60_000;
const EVENTS_PER_AGENT = 300;
const MAX_HIGHLIGHTS = 24;
const MAX_LINES = 14;
const LINE_MAX = 200;
const TEXT_MAX = 400;

const LOCAL_IMAGE = /!\[([^\]]*)\]\(((?:\/|[A-Za-z]:[\\/])[^)\n]*?\.(?:png|jpe?g|gif|webp))(?:\s+"[^"]*")?\)/gi;

/** The agents of this chat whose latest turn failed. Their thread reads idle, so a client cannot tell from the thread. */
export function failedSubagents(store: Store, threads: Thread[]): ThreadId[] {
  return threads.filter((t) => !t.vibeWorker?.killed && (t.status === "error" || store.latestTurn(t.id)?.status === "error")).map((t) => t.id);
}

function descendants(store: Store, rootId: ThreadId): Thread[] {
  const children = new Map<ThreadId, Thread[]>();
  for (const t of store.listThreads())
    if (t.lineageKind === "subagent" && t.parentThreadId) children.set(t.parentThreadId, [...(children.get(t.parentThreadId) ?? []), t]);
  const out: Thread[] = [];
  const stack = [rootId];
  while (stack.length) for (const child of children.get(stack.pop()!) ?? []) { out.push(child); stack.push(child.id); }
  return out;
}

/** "CAMPS: find every built camp" reads CAMPS; anything else its first words. */
export function agentName(t: Pick<Thread, "title" | "vibeWorker">): string {
  const title = (t.vibeWorker?.name ?? t.title).replace(/^Subagent:\s*/i, "").trim();
  const head = /^([^:]{1,16}):/.exec(title)?.[1];
  return (head ?? title.split(/\s+/).slice(0, 3).join(" ")).slice(0, 24).toUpperCase() || "AGENT";
}

const firstLine = (text: string, max = TEXT_MAX) => {
  const line = text.replace(LOCAL_IMAGE, "").split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/[*`_]{1,3}/g, "").trim()).find(Boolean) ?? "";
  // A caption reads as one sentence; the agent's chat has the rest.
  const sentence = /^.{12,}?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
};
const clip = (line: string) => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line);

function diffLines(oldText: string, newText: string): RedzoneContent["lines"] {
  const a = oldText.split("\n"), b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let tail = 0;
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lines = [
    ...a.slice(start, a.length - tail).map((text) => ({ kind: "del" as const, text: clip(`-${text}`) })),
    ...b.slice(start, b.length - tail).map((text) => ({ kind: "add" as const, text: clip(`+${text}`) })),
  ];
  return lines.slice(0, MAX_LINES);
}

function toolContent(call: ToolCallItem, caption: string): RedzoneContent | null {
  for (const c of [...call.content].reverse()) {
    if (c.type === "diff") return { id: call.id, kind: "diff", caption, heading: c.path, lines: diffLines(c.oldText, c.newText) };
    if (c.type === "terminal") {
      const lines = c.output.split("\n").filter((l) => l.trim()).slice(-MAX_LINES);
      const failed = c.exitCode !== null && c.exitCode !== 0;
      return { id: call.id, kind: "terminal", caption, heading: `$ ${clip(c.command.split("\n")[0] ?? "")}`, lines: lines.map((l, i) => ({ kind: failed && i === lines.length - 1 ? "err" as const : "plain" as const, text: clip(l) })) };
    }
  }
  return null;
}

function picturesOf(items: Item[], t: Thread, name: string): RedzonePicture[] {
  const out: RedzonePicture[] = [];
  let said = "";
  for (const it of items) {
    if (it.kind === "assistant_message") {
      const line = firstLine(it.text);
      for (const m of it.text.matchAll(LOCAL_IMAGE)) {
        const path = m[2]!;
        const file = path.split(/[\\/]/).pop()!;
        out.push({ id: `${it.id}:${path}`, agentId: t.id, agentName: name, caption: line || m[1]!.trim() || file, name: m[1]!.trim() || file, at: it.createdAt, path });
      }
      if (line) said = line;
    } else if (it.kind === "tool_call" && it.attachments?.length) {
      const input = it.input && typeof it.input === "object" ? (it.input as { caption?: unknown }) : {};
      const caption = typeof input.caption === "string" && input.caption.trim() ? firstLine(input.caption) : said;
      for (const a of it.attachments.filter((x: AttachmentInfo) => x.mimeType.startsWith("image/")))
        out.push({ id: a.id, agentId: t.id, agentName: name, caption: caption || a.name, name: a.name, at: it.endedAt ?? it.createdAt, attachment: a });
    }
  }
  return out;
}

function agentOf(store: Store, t: Thread, turn: Turn | null): { agent: RedzoneAgent; pictures: RedzonePicture[] } {
  const folded = fold(store.recentThreadEvents(t.id, EVENTS_PER_AGENT));
  const name = agentName(t);
  const items = folded.items;
  const current = turn ? items.filter((i) => i.turnId === turn.id) : items;
  const pictures = picturesOf(items, t, name);
  const pending = folded.items.flatMap((i) => (i.kind === "question_request" && i.answer === null && (!turn || i.turnId === turn.id) && folded.pendingQuestions.some((q) => q.id === i.id) ? [i] : []));
  const approvals = turn ? items.flatMap((i) => (i.kind === "approval_request" && i.decision === null && i.turnId === turn.id ? [i] : [])) : [];
  const running = t.status === "running" || t.status === "waiting_approval" || turn?.status === "running";
  const lastRequest = current.findLast((i) => i.kind === "model_request");
  const tool = current.findLast((i): i is ToolCallItem => i.kind === "tool_call" && (i.status === "in_progress" || i.status === "pending"));
  const blocked = running && !tool && lastRequest?.kind === "model_request" && !!lastRequest.endedAt && !!lastRequest.error;
  const needsQuestion = running ? pending.at(-1) : undefined;
  const needsApproval = running ? approvals.at(-1) : undefined;
  const status: RedzoneAgent["status"] = t.vibeWorker?.killed ? "stopped"
    : t.status === "error" || turn?.status === "error" ? "failed"
    : needsQuestion || needsApproval || t.status === "waiting_approval" ? "waiting"
    : running ? (t.agentPaused ? "paused" : blocked ? "blocked" : "running")
    : turn?.status === "aborted" ? "stopped"
    : turn?.status === "completed" ? "done"
    : "idle";
  const said = current.findLast((i) => i.kind === "assistant_message" && firstLine(i.text));
  const saidLine = said?.kind === "assistant_message" ? firstLine(said.text) : "";
  const activity = needsQuestion ? firstLine(needsQuestion.question)
    : needsApproval ? `Wants approval: ${firstLine(needsApproval.title)}`
    : status === "waiting" ? "Waiting for approval"
    : status === "failed" ? firstLine(turn?.error ?? "") || "This agent failed"
    : status === "blocked" && lastRequest?.kind === "model_request" ? firstLine(lastRequest.error ?? "") || "The model request failed"
    : status === "stopped" ? "Stopped"
    : status === "paused" ? "Paused by you"
    : tool ? firstLine(tool.title || tool.name)
    : saidLine || (running ? "Thinking" : "Nothing recorded yet");
  const todo = current.findLast((i): i is ToolCallItem => i.kind === "tool_call" && i.name === "todo" && i.status === "completed");
  const progress = /^Todos \((\d+)\/(\d+) done\)/.exec(todo?.output ?? "");
  // Newest of what was visibly done; a picture wins, since pictures are the point of this screen.
  const lastPicture = pictures.at(-1);
  let content: RedzoneContent | null = lastPicture ? { id: lastPicture.id, kind: "picture", caption: lastPicture.caption, picture: lastPicture } : null;
  if (!content) for (const it of [...current].reverse()) {
    if (it.kind === "tool_call") content = toolContent(it, saidLine || firstLine(it.title || it.name));
    else if (it.kind === "assistant_message" && firstLine(it.text)) content = { id: it.id, kind: "message", caption: firstLine(it.text) };
    if (content) break;
  }
  return {
    pictures,
    agent: {
      id: t.id, name, title: t.title, status, activity,
      needs: needsQuestion ? "question" : needsApproval || status === "waiting" ? "approval" : null,
      done: progress ? Number(progress[1]) : null,
      total: progress ? Number(progress[2]) : null,
      startedAt: turn?.startedAt ?? t.createdAt,
      endedAt: running ? null : turn?.endedAt ?? null,
      content,
      model: t.model,
      role: t.role ?? null,
    },
  };
}

/** Status order on screen: what needs the owner first, then live work, then what just ended. */
const RANK: Record<RedzoneAgent["status"], number> = { waiting: 0, blocked: 1, running: 2, paused: 3, failed: 4, done: 5, stopped: 6, idle: 7 };

export function redzoneFeed(store: Store, threadId: ThreadId, knownVersion?: number, now = Date.now()): RedzoneFeed | { version: number; unchanged: true } {
  store.requireThread(threadId);
  const shown = descendants(store, threadId).flatMap((t) => {
    const turn = store.latestTurn(t.id);
    const live = t.status === "running" || t.status === "waiting_approval" || turn?.status === "running";
    const ended = Date.parse(turn?.endedAt ?? t.updatedAt);
    return live || now - ended < REDZONE_RECENT_MS ? [{ t, turn }] : [];
  });
  const version = shown.reduce((v, { t }) => Math.max(v, store.lastThreadSeq(t.id)), 0) + shown.length;
  // The one time-driven change is an agent ageing off, which also shrinks `shown` and so moves the version.
  if (knownVersion === version) return { version, unchanged: true };
  const built = shown.map(({ t, turn }) => agentOf(store, t, turn));
  const agents = built.map((b) => b.agent).sort((a, b) => RANK[a.status] - RANK[b.status] || b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
  const kept = new Set(agents.map((a) => a.id));
  const highlights = built.flatMap((b) => b.pictures).filter((p) => kept.has(p.agentId)).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)).slice(0, MAX_HIGHLIGHTS);
  return { version, agents, highlights };
}
