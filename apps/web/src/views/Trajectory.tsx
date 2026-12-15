import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { AssistantMessageItem, Item, NoticeItem, ReasoningItem, ToolCallItem, Turn, UserMessageItem } from "@apollo/protocol";
import { hasOlder, useStore, type ThreadView } from "../client/store";
import { loadOlder } from "../client/history";
import { useApp } from "../context";
import { ApprovalCard } from "./ApprovalCard";
import { CheckpointRestoreModal } from "./Checkpoints";
import { PlanCard } from "./PlanCard";
import { QuestionCard } from "./QuestionCard";
import { ToolCard, ToolGroup, TurnDiffsCard, extractToolDiffs, toolSummary, type ExtractedDiff } from "./ToolCard";
import { isArtifactDeliverable } from "./ArtifactCard";
import { AgentGroup } from "./TaskCard";
import { ArtifactCard, publishedArtifact } from "./Artifacts";
import { AGENT_TOOLS } from "./agentModel";
import { FileChips, LiveStatus, NewDivider, TurnSummary, WorkedLine, foldTurns, toolLine, withTurnExtras, type DeskEntry } from "./desk/Transcript";
import { useUnreadFrom } from "./desk/unread";
import { AgentMessage } from "./AgentMessage";
import { isAgentMessage, isAgentResult } from "./agentEntry";
import { MessageAttachments } from "./attachments";
import { highlightKeywords } from "./keywords";
import { CopyButton, Icon, Prose, errorText, failureSummary } from "./common";
import { RewindSheet, rewindBlocked } from "./desk/Rewind";
import { CommandChip } from "./desk/Commands";
import "./advisor.css";
import { completedResponseTimes, messageDate, responseDuration } from "./messageTiming";
import "./message-timing.css";
import "./agent-presentation.css";
import "./history.css";

/** Per-thread trajectory density; Ctrl+O cycles in this order. */
export type Density = "normal" | "thinking" | "verbose";
export const DENSITIES: Density[] = ["normal", "thinking", "verbose"];

interface ToolRun { kind: "tool_group"; id: string; turnId: string; items: ToolCallItem[] }
/** Marks the end of a turn that stopped early (Stop, or a core restart closed it). */
interface Interrupted { kind: "interrupted"; id: string }
/** `task` and vibe worker calls of one round: agent cards, never folded into a tool line. */
interface Agents { kind: "agents"; id: string; turnId: string; items: ToolCallItem[] }
interface WorkHistory { kind: "work_history"; id: string; turnId: string; elapsed: number; entries: Entry[] }
/** The top of a chat that holds only its latest turns: Show earlier messages. */
interface Earlier { kind: "earlier"; id: "earlier"; threadId: string }
/** A completed `artifact` publish: its own card that opens the Artifacts pane, never folded into a tool line or finished work. */
interface Published { kind: "artifact"; id: string; turnId: string; item: ToolCallItem }
type Entry = Item | ToolRun | Interrupted | Agents | WorkHistory | Earlier | Published | DeskEntry;

/**
 * Reasoning shows past Normal; outside Verbose, consecutive tool calls fold into one line and an `ask_user` call
 * leaves its question card to speak for it. Single items keep their identity so unchanged rows skip rendering.
 */
export function toEntries(items: Item[], density: Density, aborted: ReadonlySet<string>): Entry[] {
  const out: Entry[] = [];
  const agents = new Map<string, Agents>();
  items.forEach((item, i) => {
    const hidden =
      // Request records belong to the Trajectory tab, not the chat.
      item.kind === "model_request" ||
      (item.kind === "reasoning" && density === "normal") ||
      (item.kind === "tool_call" && (item.name === "ask_user" || item.name === "propose_plan") && item.status !== "failed" && item.status !== "denied" && density !== "verbose");
    const last = out.at(-1);
    if (hidden) {
      // Folded away.
    } else if (item.kind === "tool_call" && publishedArtifact(item)) {
      out.push({ kind: "artifact", id: `artifact:${item.id}`, turnId: item.turnId, item });
    } else if (item.kind === "tool_call" && AGENT_TOOLS.has(item.name)) {
      const group = agents.get(item.turnId);
      if (group) group.items.push(item);
      else {
        const entry: Agents = { kind: "agents", id: `agents:${item.turnId}`, turnId: item.turnId, items: [item] };
        agents.set(item.turnId, entry);
        out.push(entry);
      }
    } else if (isArtifactDeliverable(item)) out.push(item);
    // A published artifact's card stands alone; tool lines on either side of it never fold it in.
    else if (item.kind === "tool_call" && density !== "verbose" && last?.kind === "tool_group" && last.turnId === item.turnId) last.items.push(item);
    else if (item.kind === "tool_call" && density !== "verbose" && last?.kind === "tool_call" && !isArtifactDeliverable(last) && last.turnId === item.turnId) out[out.length - 1] = { kind: "tool_group", id: last.id, turnId: item.turnId, items: [last, item] };
    else out.push(item);
    if (aborted.has(item.turnId) && items[i + 1]?.turnId !== item.turnId) out.push({ kind: "interrupted", id: `interrupted:${item.turnId}` });
  });
  return out;
}

/** Bookkeeping an agent may do after writing its reply (saving a memory, ticking the checklist): it never makes that reply a working step. */
const QUIET_TOOLS = new Set(["memory", "todo"]);
const quiet = (e: Entry) =>
  e.kind === "reasoning" || e.kind === "model_request" ||
  (e.kind === "tool_call" && QUIET_TOOLS.has(e.name)) || (e.kind === "tool_group" && e.items.every((t) => QUIET_TOOLS.has(t.name)));

/** A background wakeup (agent message, command completion, detached task result) that splits a turn into a fresh reply segment. */
const isWakeup = (e: Entry) =>
  (e.kind === "user_message" && isAgentMessage(e)) || (e.kind === "notice" && isAgentResult(e));

/**
 * Distinguishes a real multi-part or structured reply from brief tool narration ("Checking the logs") so a late
 * tool check or background wakeup in the same turn never hides an actual answer inside `work_history`.
 */
export function isSubstantiveReply(item: AssistantMessageItem): boolean {
  const text = item.text.trim();
  if (text.length >= 400) return true;
  if (/^#{1,6}\s+\S/m.test(text)) return true;
  if (text.length >= 120) {
    const listItems = text.match(/^(?:[-*+]|\d+\.)\s+\S/gm);
    if ((listItems?.length ?? 0) >= 2 || /^\|.+\|$/m.test(text)) return true;
  }
  if (text.length >= 200 && text.split(/\n\s*\n/).length >= 3) return true;
  return false;
}

/**
 * Each turn's answers: its last assistant message (plus any message before it with only bookkeeping in between),
 * any reply that immediately preceded a background wakeup inside the turn, and any substantive structured reply.
 */
export function turnAnswers(entries: readonly Entry[]): Set<string> {
  const answers = new Set<string>();
  const state = new Map<string, "open" | "closed">();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (!("turnId" in e)) continue;
    if (e.kind === "assistant_message" && isSubstantiveReply(e)) answers.add(e.id);
    if (isWakeup(e)) {
      // A background wakeup starts a new segment: whatever the assistant replied before it stays visible.
      state.delete(e.turnId);
      continue;
    }
    const s = state.get(e.turnId);
    if (s === "closed") continue;
    if (e.kind === "assistant_message") { answers.add(e.id); state.set(e.turnId, "open"); }
    else if (s === "open" && !quiet(e)) state.set(e.turnId, "closed");
  }
  return answers;
}

/**
 * Collapse finished work, keeping answers, agents, questions, approvals and failures directly reachable. Reasoning
 * reaches here only in a density that shows it (Thinking, Verbose), so it stays in the open transcript too.
 */
export function withWorkHistory(entries: Entry[], turns: readonly Turn[] = []): Entry[] {
  const answers = turnAnswers(entries);
  const elapsed = new Map<string, number>();
  for (const turn of turns) {
    const start = messageDate(turn.startedAt), end = messageDate(turn.endedAt);
    if (turn.status !== "running" && start && end && end >= start) elapsed.set(turn.id, end.getTime() - start.getTime());
  }
  const histories = new Map<string, WorkHistory>();
  const out: Entry[] = [];
  for (const entry of entries) {
    // A published (or refused) artifact is the turn's result, like its answer: it stays out of the fold.
    const work = (entry.kind === "tool_call" && !isArtifactDeliverable(entry)) || entry.kind === "tool_group" ||
      (entry.kind === "assistant_message" && !answers.has(entry.id));
    const time = "turnId" in entry ? elapsed.get(entry.turnId) : undefined;
    // Failed calls stay in the open transcript; their details remain individually expandable.
    const failed = entry.kind === "tool_call" ? entry.status === "failed" || entry.status === "denied"
      : entry.kind === "tool_group" && entry.items.some((item) => item.status === "failed" || item.status === "denied");
    if (work && !failed && time !== undefined && "turnId" in entry) {
      let history = histories.get(entry.turnId);
      if (!history) {
        history = { kind: "work_history", id: `work:${entry.turnId}`, turnId: entry.turnId, elapsed: time, entries: [] };
        histories.set(entry.turnId, history);
        out.push(history);
      }
      history.entries.push(entry);
    } else out.push(entry);
  }
  return out;
}

function searchText(e: Entry): string {
  switch (e.kind) {
    case "work_history":
      return e.entries.map(searchText).join(" ");
    case "desk_summary":
      return [
        ...e.work.calls.map((t) => `${t.title} ${t.name} ${toolLine(t).target}`), ...e.work.agents.map((t) => t.title),
        ...e.work.files.map((f) => f.path), ...(e.work.todos ?? []).map((t) => t.text),
      ].join(" ");
    case "desk_files":
      return e.files.map((f) => f.path).join(" ");
    case "desk_worked":
    case "desk_status":
      return e.todos?.map((t) => t.text).join(" ") ?? "";
    case "desk_divider":
      return "";
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "notice":
      return e.text;
    case "tool_call":
      return `${e.title} ${e.name}`;
    case "tool_group":
    case "agents":
      return e.items.map((t) => `${t.title} ${t.name}`).join(" ");
    case "approval_request":
      return `${e.title} ${e.toolName}`;
    case "question_request":
      return `${e.question} ${e.options.join(" ")}`;
    case "interrupted":
      return "Interrupted";
    case "artifact":
      return `Published ${publishedArtifact(e.item)?.title ?? ""}`;
    case "earlier":
      return "";
    case "plan_proposal":
      return `${e.title} ${e.text}`;
    case "model_request":
      return e.model;
  }
}

const LONG_PROMPT_CHARS = 1500;
const LONG_PROMPT_LINES = 24;

function MessageTiming({ createdAt, elapsed }: { createdAt?: string | null; elapsed?: number }) {
  const date = messageDate(createdAt);
  if (!date && elapsed === undefined) return null;
  const fullDate = date?.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" });
  return (
    <div className="message-timing">
      {date && <time dateTime={date.toISOString()} title={fullDate} aria-label={fullDate}>
        {date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
      </time>}
      {elapsed !== undefined && <span className="response-duration" title="Total response time, including tools and waits">
        Responded in {responseDuration(elapsed)}
      </span>}
    </div>
  );
}

const UserMessage = memo(function UserMessage({ item, onEdit, checkpointTurn, onRestore, from, onRewind, rewindWhy = null }: { item: UserMessageItem; onEdit?: (item: UserMessageItem) => void; checkpointTurn?: Turn; onRestore?: (turn: Turn) => void; from?: string | null; onRewind?: (item: UserMessageItem) => void; rewindWhy?: string | null }) {
  const long = item.text.length > LONG_PROMPT_CHARS || item.text.split("\n").length > LONG_PROMPT_LINES;
  const [full, setFull] = useState(false);
  return (
    <div className="msg user">
      {from && <span className="dk-from">From {from}</span>}
      {/* A command shows as "/name arguments"; the prompt it expanded to is one click away. */}
      {item.command_v1 ? <CommandChip command={item.command_v1} text={item.text} /> : item.text && <div className={`bubble${long && !full ? " clamped" : ""}`}>{highlightKeywords(item.text)}</div>}
      {long && !item.command_v1 && (
        <button type="button" className="text-button" aria-expanded={full} onClick={() => setFull(!full)}>
          {full ? "Show less" : "Show all"}
        </button>
      )}
      {!!item.attachments?.length && <MessageAttachments list={item.attachments} />}
      {item.steered && <span className="dk-steer">Sent into the running turn</span>}
      <div className="msg-actions">
        {item.text && <CopyButton text={item.text} label="Copy message" />}
        {checkpointTurn && onRestore && (
          <button
            type="button"
            className="icon-button"
            aria-label="Restore checkpoint before this turn"
            title={`Restore files to before Turn ${checkpointTurn.index + 1}`}
            onClick={() => onRestore(checkpointTurn)}
          >
            <Icon name="revert" />
          </button>
        )}
        {onEdit && (
          <button type="button" className="icon-button" aria-label="Edit message" title="Edit in the composer and send it again" onClick={() => onEdit(item)}>
            <Icon name="edit" />
          </button>
        )}
        {onRewind && (
          <button type="button" className="icon-button" aria-label="Rewind to here" aria-disabled={rewindWhy ? true : undefined}
            title={rewindWhy ?? "Go back to just before this message: code, conversation or both"}
            onClick={() => { if (!rewindWhy) onRewind(item); }}>
            <Icon name="rewind" />
          </button>
        )}
        <MessageTiming createdAt={item.createdAt} />
      </div>
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({ item, elapsed, foldCode = false }: { item: AssistantMessageItem; elapsed?: number; foldCode?: boolean }) {
  return (
    <div className="msg assistant">
      <Prose text={item.text} foldCode={foldCode} />
      <div className="msg-actions">
        {item.complete && item.text && <CopyButton text={item.text} label="Copy response" />}
        <MessageTiming createdAt={item.createdAt} elapsed={elapsed} />
      </div>
    </div>
  );
});

/**
 * Reasoning renders only where the density shows it, and there it opens in full: no preview cut, so a long or still
 * streaming block never hides text behind a second control. A block the reader collapses stays collapsed (`toggles`,
 * which outlives the virtualized row) until the density changes.
 */
function Reasoning({ item, toggles }: { item: ReasoningItem; toggles: Map<string, boolean> }) {
  const [open, setOpen] = useState(toggles.get(item.id) ?? true);
  const toggle = () => {
    toggles.set(item.id, !open);
    setOpen(!open);
  };
  return (
    <div className="reasoning">
      <button type="button" className="reasoning-toggle" aria-expanded={open} onClick={toggle}>
        <span>{item.complete ? "Thinking" : "Thinking…"}</span>
        <Icon name="chevron" />
      </button>
      {open && item.text && <div className="reasoning-text">{item.text}</div>}
    </div>
  );
}

interface Retry {
  noticeId: string;
  /** Why it cannot run now, or null. */
  blocked: string | null;
  run: () => Promise<unknown>;
}

function Failure({ item, retry }: { item: NoticeItem; retry?: Retry }) {
  const { title, detail } = failureSummary(item.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const again = async () => {
    setBusy(true);
    setError(null);
    try {
      await retry!.run();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="run-error" role="group" aria-label={title}>
      <div className="run-error-head">
        <Icon name="alert" />
        <strong>{title}</strong>
      </div>
      {detail && (
        <details className="run-error-detail">
          <summary>Technical details</summary>
          <div className="detail-body">
            <pre>{detail}</pre>
            <CopyButton text={detail} label="Copy technical details" />
          </div>
        </details>
      )}
      {retry && (
        <div className="run-error-actions">
          <button type="button" disabled={busy || retry.blocked !== null} title={retry.blocked ?? "Send the same message again"} onClick={() => void again()}>
            <Icon name="retry" />
            Retry
          </button>
          {error && <span className="error" role="alert">{error}</span>}
        </div>
      )}
    </div>
  );
}

function Note({ item, retry }: { item: NoticeItem; retry?: Retry }) {
  // A detached agent's delivered result: an agent entry, not imported history.
  if (isAgentResult(item)) return <AgentMessage item={item} />;
  // Imported context (another harness's reminders, agent or tool messages) is history, never the owner speaking.
  const imported = (item as NoticeItem & { context?: { speaker: string } }).context;
  if (imported) {
    return (
      <details className="event-note imported">
        <summary>
          <span className="note-origin">Imported · {imported.speaker}</span>
          <span className="note-excerpt">{item.text.split("\n", 1)[0]}</span>
        </summary>
        <div className="note-text">{item.text}</div>
      </details>
    );
  }
  // Advisor note: a second model's review, shown as its own card (the model gets it as an advisory).
  if (item.advisor) {
    const severity = item.advisor.severity ?? "nit";
    return (
      <div className={`event-note advisor ${severity}`} role="note" aria-label="Advisor note">
        <div className="note-head">
          <span className="note-origin">Advisor</span>
          <span className="note-severity">{severity}</span>
        </div>
        <div className="note-text">{item.text}</div>
      </div>
    );
  }
  if (item.level === "error") return <Failure item={item} retry={retry} />;
  return (
    <div className={`event-note ${item.level}`}>
      {item.level === "warning" && <Icon name="alert" />}
      <div className="note-text">{item.text}</div>
    </div>
  );
}

/** Assistant messages with a later tool call or message in the same turn; the turn's answers (`turnAnswers`) stay results. */
export function workingSteps(items: readonly Item[]): Set<string> {
  const steps = new Set<string>();
  const answers = turnAnswers(items);
  const pending = new Map<string, string[]>();
  for (const i of items) {
    if (isWakeup(i)) { pending.set(i.turnId, []); continue; }
    // Bookkeeping after a reply (a memory save) leaves it the result; real work after a brief narration makes it a step.
    if ((i.kind !== "assistant_message" && i.kind !== "tool_call") || quiet(i)) continue;
    for (const id of pending.get(i.turnId) ?? []) if (i.kind === "tool_call" || !answers.has(id)) steps.add(id);
    pending.set(i.turnId, i.kind === "assistant_message" && !isSubstantiveReply(i) ? [i.id] : []);
  }
  return steps;
}

interface RowContext {
  density: Density;
  /** Reasoning blocks the reader opened or closed in this density, by item id. */
  toggles: Map<string, boolean>;
  /** Assistant messages followed by more work in their turn: working steps, not the final result. */
  steps: ReadonlySet<string>;
  onEdit?: (item: UserMessageItem) => void;
  /** Turns with a recorded pre-turn Git checkpoint, by turnId. */
  checkpoints?: ReadonlyMap<string, Turn>;
  onRestoreCheckpoint?: (turn: Turn) => void;
  retry?: Retry;
  finding?: boolean;
  query?: string;
  /** Loads the page before the oldest held turn, keeping the reading position. */
  earlier?: () => void;
  /** Chat presentation: working steps keep their code open, as plain messages. */
  chat?: boolean;
  /** An agent session's own prompt (its first message) came from the session that started it: "From <title>" above it. */
  from?: { id: string; title: string } | null;
  threadId?: string;
  /** Opens "Rewind to here" on one of the owner's messages. */
  onRewind?: (item: UserMessageItem) => void;
  /** The owner's messages that started their turn: the points a rewind can go back to. */
  openers?: ReadonlySet<string>;
}

const Row = memo(function Row({ entry, ctx, elapsed }: { entry: Entry; ctx: RowContext; elapsed?: number }) {
  switch (entry.kind) {
    case "work_history":
      return <WorkHistoryRow entry={entry} ctx={ctx} />;
    case "user_message": {
      const checkpointTurn = !ctx.chat ? ctx.checkpoints?.get(entry.turnId) : undefined;
      const from = ctx.from && ctx.from.id === entry.id ? ctx.from.title : null;
      // An agent's message (chat_send, inject, relayed result) is never shown as the owner's own words.
      return isAgentMessage(entry)
        ? <AgentMessage item={entry} />
        : <UserMessage item={entry} onEdit={ctx.onEdit} checkpointTurn={checkpointTurn} onRestore={ctx.onRestoreCheckpoint} from={from} onRewind={ctx.onRewind} rewindWhy={ctx.onRewind && ctx.openers ? rewindBlocked(entry, ctx.openers) : null} />;
    }
    case "assistant_message":
      return <AssistantMessage item={entry} elapsed={elapsed} foldCode={!ctx.chat && ctx.density === "thinking" && ctx.steps.has(entry.id)} />;
    case "reasoning":
      return <Reasoning key={ctx.density} item={entry} toggles={ctx.toggles} />;
    case "tool_call":
      // Keyed by density so switching modes resets any per-card toggle.
      return <ToolCard key={ctx.density} item={entry} expanded={ctx.density === "verbose"} follow={false} />;
    case "tool_group":
      return <ToolGroup key={ctx.density} items={entry.items} follow={false} />;
    case "agents":
      // Only Verbose keeps agents in the conversation (the full agent cards); elsewhere they fold into the turn's summary.
      return <AgentGroup items={entry.items} />;
    case "desk_summary":
      return <TurnSummary work={entry.work} reveal={!!(ctx.finding && ctx.query && searchText(entry).toLowerCase().includes(ctx.query))} />;
    case "desk_files":
      return <FileChips files={entry.files} />;
    case "desk_worked":
      return <WorkedLine entry={entry} toggles={ctx.toggles} reveal={!!(ctx.finding && ctx.query && searchText(entry).toLowerCase().includes(ctx.query))} />;
    case "desk_divider":
      return <NewDivider />;
    case "desk_status":
      return ctx.threadId ? <LiveStatus threadId={ctx.threadId} todos={entry.todos} {...(entry.work !== undefined ? { work: entry.work } : {})} /> : null;
    case "artifact":
      return <ArtifactCard item={entry.item} />;
    case "approval_request":
      return <ApprovalCard request={entry} inline />;
    case "question_request":
      return <QuestionCard request={entry} inline />;
    case "plan_proposal":
      return <PlanCard item={entry} />;
    case "notice":
      return <Note item={entry} retry={ctx.retry?.noticeId === entry.id ? ctx.retry : undefined} />;
    case "earlier":
      return <EarlierRow threadId={entry.threadId} onLoad={ctx.earlier} />;
    case "interrupted":
      return (
        <div className="event-note interrupted">
          <Icon name="stop" />
          <div className="note-text">Interrupted before it finished</div>
        </div>
      );
  }
});

/**
 * The chat opened on its latest turns: older ones load a page at a time from here. A failed page says so and offers
 * Retry; the row stays until the core says nothing older exists, so a partial chat never looks complete.
 */
function EarlierRow({ threadId, onLoad }: { threadId: string; onLoad?: () => void }) {
  const { store } = useApp();
  const loading = useStore(store, (s) => !!s.threads[threadId]?.loadingOlder);
  const error = useStore(store, (s) => s.threads[threadId]?.olderError ?? null);
  const older = useStore(store, (s) => s.threads[threadId]?.history?.olderTurns ?? 0);
  return <div className="history-earlier">
    {error ? (
      <div className="history-error" role="alert">
        <span>Couldn't load earlier messages: {error}</span>
        <button type="button" onClick={onLoad}>Retry</button>
      </div>
    ) : (
      <button type="button" className="history-button" disabled={loading} aria-busy={loading} onClick={onLoad}>
        <Icon name="arrow-up" />{loading ? "Loading earlier messages…" : "Show earlier messages"}
      </button>
    )}
    {!error && older > 0 && <span className="history-count">{older} earlier {older === 1 ? "turn" : "turns"} not shown</span>}
  </div>;
}

function collectTools(entries: readonly Entry[]): ToolCallItem[] {
  const out: ToolCallItem[] = [];
  for (const e of entries) {
    if (e.kind === "tool_call") out.push(e);
    else if (e.kind === "tool_group") out.push(...e.items);
    else if (e.kind === "work_history") out.push(...collectTools(e.entries));
  }
  return out;
}

function WorkHistoryRow({ entry, ctx }: { entry: WorkHistory; ctx: RowContext }) {
  const [open, setOpen] = useState(false);
  // Find must reveal matches inside otherwise collapsed work, including virtualized history.
  const matched = !!(ctx.finding && ctx.query && searchText(entry).toLowerCase().includes(ctx.query));
  const expanded = open || matched;
  const { summary, diffs, totalAdd, totalDel } = useMemo(() => {
    const tools = collectTools(entry.entries);
    const extracted: ExtractedDiff[] = [];
    for (const t of tools) extracted.push(...extractToolDiffs(t));
    let add = 0, del = 0;
    for (const d of extracted) { add += d.added; del += d.removed; }
    const text = tools.length > 0 ? toolSummary(tools) : `Worked for ${responseDuration(entry.elapsed)}`;
    return { summary: text, diffs: extracted, totalAdd: add, totalDel: del };
  }, [entry.entries, entry.elapsed]);
  return (
    <section className="work-history">
      {/* Codex: "Worked for 1m 24s >" over a hairline; what was done sits quietly at the line's end. */}
      <button type="button" className="work-history-toggle" aria-expanded={expanded} onClick={() => setOpen(!open)}>
        <span className="work-history-summary">Worked for <span className="work-history-time">{responseDuration(entry.elapsed)}</span></span>
        <Icon name="chevron" />
        <span className="work-history-detail">
          {summary !== `Worked for ${responseDuration(entry.elapsed)}` && <span>{summary}</span>}
          {(totalAdd > 0 || totalDel > 0) && (
            <span className="tool-diff-stat" aria-label={`${totalAdd} additions, ${totalDel} deletions`}>
              {totalAdd > 0 && <span className="add">+{totalAdd}</span>}
              {totalDel > 0 && <span className="del">−{totalDel}</span>}
            </span>
          )}
        </span>
      </button>
      {expanded && <div className="work-history-body">{entry.entries.map((item) => <Row key={item.id} entry={item} ctx={ctx} />)}</div>}
      {!expanded && diffs.length > 0 && <TurnDiffsCard diffs={diffs} />}
    </section>
  );
}

export function Trajectory({ items, density: chosen, view, chat = false, finding = false, onCloseFind, onEdit }: {
  items: Item[];
  density: Density;
  /**
   * Chat side: its own presentation, not a density. Reasoning shows as in Thinking and each turn's work folds into one
   * summary line, as in Normal; `density` is ignored.
   */
  chat?: boolean;
  /** The whole thread, for retry and loading/empty states. */
  view?: ThreadView;
  finding?: boolean;
  onCloseFind?: () => void;
  onEdit?: (item: UserMessageItem) => void;
}) {
  const { call, store } = useApp();
  const turns = view?.turns;
  const parentTitle = useStore(store, (s) => {
    const t = view?.thread;
    const p = t?.lineageKind === "subagent" && t.parentThreadId ? s.threads[t.parentThreadId]?.thread : null;
    return p ? p.title || "Untitled" : null;
  });
  const responseTimes = useMemo(() => completedResponseTimes(items, turns), [items, turns]);
  const aborted = useMemo(() => new Set(turns?.filter((t) => t.status === "aborted").map((t) => t.id)), [turns]);
  const older = hasOlder(view);
  const threadId = view?.thread.id;
  // Chat renders from the Thinking entries; Work uses the chosen density unchanged.
  const density: Density = chat ? "thinking" : chosen;
  const running = view?.thread.status === "running" || view?.thread.status === "waiting_approval";
  const unreadFrom = useUnreadFrom(view, items);
  // Only a session opened from its first turn holds the agent's own prompt.
  const firstPrompt = older ? null : items.find((i) => i.kind === "user_message")?.id ?? null;
  const entries = useMemo<Entry[]>(() => {
    // Verbose opens every call; otherwise each turn's work folds into one summary line, unresolved failures kept open.
    const base = toEntries(items, density, aborted) as Entry[] & { turnId?: string }[];
    const opts = { unreadFrom, running: !!running };
    const rows = (density === "verbose" && !chat ? withTurnExtras(base, items, turns ?? [], opts) : foldTurns(base, items, turns ?? [], opts)) as Entry[];
    return older && threadId ? [{ kind: "earlier", id: "earlier", threadId }, ...rows] : rows;
  }, [items, density, chat, aborted, turns, older, threadId, unreadFrom, running]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const reading = useRef(false);
  const touchY = useRef<number | null>(null);
  // The scroll the owner's own hand produced, or the one this view made to follow the tail: a scroll from anywhere
  // else (momentum carrying on, a scrollbar drag, the virtualizer settling) must not be read as a change of mind.
  const own = useRef(0);
  const [away, setAway] = useState(false);
  const v = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 72,
    overscan: 8,
    getItemKey: (i) => entries[i]!.id,
  });

  // Only the latest turn's failure can be retried, and only before another prompt was sent.
  let failed: NoticeItem | null = null;
  for (let i = items.length - 1; i >= 0 && !failed; i--) {
    const it = items[i]!;
    if (it.kind === "user_message") break;
    if (it.kind === "notice" && it.level === "error") failed = it;
  }
  // Retry resends as the owner, so never for a turn an agent message opened.
  const prompt = failed ? (items.find((i): i is UserMessageItem => i.kind === "user_message" && i.turnId === failed.turnId && !isAgentMessage(i)) ?? null) : null;
  const busy = view?.thread.status === "running" || view?.thread.status === "waiting_approval";
  const failedId = failed?.id;
  const retry = useMemo<Retry | undefined>(() => {
    if (!threadId || !failedId || !prompt) return undefined;
    const attachmentIds = prompt.attachments?.map((a) => a.id) ?? [];
    return {
      noticeId: failedId,
      blocked: busy ? "Wait for the current run to finish" : null,
      run: () => call("thread/prompt", { threadId, text: prompt.text, ...(attachmentIds.length ? { attachmentIds } : {}) }),
    };
  }, [threadId, failedId, prompt, busy, call]);
  const rawSteps = useMemo(() => workingSteps(items), [items]);
  const stepsKey = [...rawSteps].join("\n");
  const steps = useMemo(() => rawSteps, [stepsKey]);

  // Show earlier messages: remember the first row on screen and where it sat, and put it back there once the page
  // is in front of it, so the reader stays where they were instead of jumping to the top of the new page.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const anchor = useRef<{ key: string; index: number; offset: number } | null>(null);
  const earlier = useCallback(() => {
    if (!threadId) return;
    const el = scrollRef.current;
    const top = el ? v.getVirtualItems().find((r) => r.end > el.scrollTop && entriesRef.current[r.index]?.kind !== "earlier") : undefined;
    anchor.current = el && top ? { key: String(top.key), index: top.index, offset: top.start - el.scrollTop } : null;
    stick.current = false;
    void loadOlder(call, store, threadId);
  }, [threadId, call, store]);
  const loadingOlder = !!view?.loadingOlder;
  useLayoutEffect(() => {
    const a = anchor.current;
    const el = scrollRef.current;
    if (!a || !el) return;
    const i = entries.findIndex((e) => e.id === a.key);
    if (i === a.index && loadingOlder) return;
    anchor.current = null;
    if (i < 0 || i === a.index) return;
    v.getTotalSize();
    const start = v.measurementsCache[i]?.start;
    if (start !== undefined) { own.current++; el.scrollTop = start - a.offset; }
  }, [entries, loadingOlder]);

  // Reading further up while the turn runs: rows above the viewport fold, regroup or grow as work completes, and the
  // virtualizer only compensates measured size changes, not rows that merge or appear. So the top row on screen is
  // remembered on every scroll away from the bottom, and put back at the same offset after each change to the rows.
  const hold = useRef<{ key: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const h = hold.current;
    const el = scrollRef.current;
    if (!h || !el || stick.current || anchor.current) return;
    const i = entries.findIndex((e) => e.id === h.key);
    if (i < 0) return;
    v.getTotalSize();
    const start = v.measurementsCache[i]?.start;
    if (start === undefined) return;
    const want = Math.max(0, start - h.offset);
    if (Math.abs(el.scrollTop - want) > 1) { own.current++; el.scrollTop = want; }
  }, [entries]);

  // Find in chat: the transcript is virtualized, so the browser's own find cannot reach rows off screen.
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const q = query.trim().toLowerCase();
  const [checkpointTurn, setCheckpointTurn] = useState<Turn | null>(null);
  const [rewinding, setRewinding] = useState<UserMessageItem | null>(null);
  // Rewind goes back to just before a message that started its turn; one sent into a running reply has no such point.
  const openersKey = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const i of items) if (i.kind === "user_message" && !seen.has(i.turnId)) { seen.add(i.turnId); ids.push(i.id); }
    return ids.join("|");
  }, [items]);
  const openers = useMemo(() => new Set(openersKey ? openersKey.split("|") : []), [openersKey]);
  const canRewind = !!view;
  const rawCheckpoints = useMemo(() => {
    const map = new Map<string, Turn>();
    for (const t of turns ?? []) if (t.checkpoint) map.set(t.id, t);
    return map;
  }, [turns]);
  const checkpointsKey = [...rawCheckpoints.values()].map((t) => `${t.id}:${t.checkpoint?.tree ?? ""}:${t.checkpoint?.restoredAt ?? ""}`).join("|");
  const checkpoints = useMemo(() => rawCheckpoints, [checkpointsKey]);
  // Switching density starts every reasoning block from that density's default again.
  const toggles = useMemo(() => new Map<string, boolean>(), [density]);
  const ctx = useMemo<RowContext>(
    () => ({ density, toggles, steps, onEdit, checkpoints, onRestoreCheckpoint: setCheckpointTurn, retry, finding, query: q, earlier, chat, from: parentTitle && firstPrompt ? { id: firstPrompt, title: parentTitle } : null, threadId, ...(canRewind ? { onRewind: setRewinding, openers } : {}) }),
    [density, toggles, steps, onEdit, checkpoints, retry, finding, q, earlier, chat, parentTitle, firstPrompt, threadId, canRewind, openers],
  );
  const matches = useMemo(() => (finding && q ? entries.flatMap((e, i) => (searchText(e).toLowerCase().includes(q) ? [i] : [])) : []), [finding, q, entries]);
  const current = matches.length ? matches[Math.min(hit, matches.length - 1)] : undefined;
  useEffect(() => setHit(Math.max(0, matches.length - 1)), [q]);
  useEffect(() => {
    if (current === undefined) return;
    stick.current = false;
    v.scrollToIndex(current, { align: "center" });
  }, [current]);

  // `/plan-review`: bring an item into view and focus it; the row may be off screen, so scroll first, focus once drawn.
  useEffect(() => {
    const reveal = (e: Event) => {
      const i = entries.findIndex((en) => en.id === (e as CustomEvent<string>).detail);
      if (i < 0) return;
      stick.current = false;
      v.scrollToIndex(i, { align: "center" });
      requestAnimationFrame(() => {
        const row = scrollRef.current?.querySelector<HTMLElement>(`[data-index="${i}"]`);
        const target = row?.querySelector<HTMLElement>("button:not(:disabled)") ?? row;
        if (row && target === row) row.tabIndex = -1;
        target?.focus();
      });
    };
    window.addEventListener("apollo:reveal-item", reveal);
    return () => window.removeEventListener("apollo:reveal-item", reveal);
  }, [entries]);

  const pauseFollow = () => {
    reading.current = true;
    stick.current = false;
    v.cancelScroll();
    setAway(true);
  };
  const toLatest = () => {
    reading.current = false;
    stick.current = true;
    setAway(false);
    if (entries.length) v.scrollToIndex(entries.length - 1, { align: "end" });
  };

  // A rewind, its undo or /clear redraws the chat in place: follow its end again, as on opening it.
  const resetCount = view?.resetCount ?? 0;
  useEffect(() => {
    if (!resetCount) return;
    reading.current = false;
    stick.current = true;
    setAway(false);
  }, [resetCount]);

  // Follow the tail while the user is at the bottom; reading further up is never interrupted.
  const last = items.at(-1);
  const tailKey = `${density}:${items.length}:${last && "text" in last ? last.text.length : 0}:${last?.kind === "tool_call" ? last.status : ""}`;
  useEffect(() => {
    if (!stick.current || !entries.length) return;
    v.scrollToIndex(entries.length - 1, { align: "end" });
  }, [tailKey]);

  return (
    <div className="transcript">
      {finding && (
        <div className="find-bar" role="search">
          <Icon name="search" />
          <input
            autoFocus
            aria-label="Find in chat"
            placeholder="Find in chat"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onCloseFind?.();
              else if (e.key === "Enter" && matches.length) setHit((h) => (h + (e.shiftKey ? 1 : -1) + matches.length) % matches.length);
              else return;
              e.preventDefault();
            }}
          />
          <span className="find-count" aria-live="polite">{q ? `${matches.length ? `${(current !== undefined ? matches.indexOf(current) : 0) + 1} of ${matches.length}` : "No matches"}${older ? " in loaded messages" : ""}` : ""}</span>
          <button type="button" className="icon-button" aria-label="Older match" title="Older match (Enter)" disabled={!matches.length} onClick={() => setHit((h) => (h - 1 + matches.length) % matches.length)}>
            <Icon name="arrow-up" />
          </button>
          <button type="button" className="icon-button" aria-label="Newer match" title="Newer match (Shift+Enter)" disabled={!matches.length} onClick={() => setHit((h) => (h + 1) % matches.length)}>
            <Icon name="arrow-down" />
          </button>
          <button type="button" className="icon-button" aria-label="Close find" onClick={onCloseFind}>
            <Icon name="close" />
          </button>
        </div>
      )}
      <div
        data-density={density}
        ref={scrollRef}
        className={`trajectory${chat ? " chat-transcript" : ""}`}
        onWheel={(e) => {
          if (e.deltaY < 0 && e.currentTarget.scrollHeight > e.currentTarget.clientHeight) pauseFollow();
          else if (e.deltaY > 0) reading.current = false;
        }}
        onTouchStart={(e) => { touchY.current = e.touches[0]?.clientY ?? null; }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY;
          if (y === undefined) return;
          if (touchY.current !== null && y > touchY.current) pauseFollow();
          else if (touchY.current !== null && y < touchY.current) reading.current = false;
          touchY.current = y;
        }}
        onKeyDown={(e) => {
          if (["ArrowUp", "PageUp", "Home"].includes(e.key)) pauseFollow();
          else if (["ArrowDown", "PageDown", "End"].includes(e.key)) reading.current = false;
        }}
        onPointerDown={() => { v.cancelScroll(); reading.current = false; }}
        onScroll={(e) => {
          const el = e.currentTarget;
          // A scroll this view just made is not the owner's: do not read it as a change of mind.
          if (own.current > 0) { own.current--; return; }
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          // Above the bottom is reading, however the scroll got there (wheel, trackpad momentum, a drag, a key, or
          // the virtualizer settling). At the bottom, follow again.
          reading.current = !atBottom;
          stick.current = atBottom && !reading.current;
          setAway(!stick.current);
          const top = stick.current ? undefined : v.getVirtualItems().find((r) => r.end > el.scrollTop);
          hold.current = top ? { key: String(top.key), offset: top.start - el.scrollTop } : null;
        }}
      >
        <div className="trajectory-rows" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((row) => (
            <div
              key={row.key}
              data-index={row.index}
              ref={v.measureElement}
              className={`row${row.index === current ? " found" : ""}`}
              style={{ transform: `translateY(${row.start}px)` }}
            >
              <Row entry={entries[row.index]!} ctx={ctx} elapsed={responseTimes.get(entries[row.index]!.id)} />
            </div>
          ))}
        </div>
        {view && !items.length && !(view.loaded && older) && (view.loaded ? (
          <p className="transcript-empty">Nothing here yet. Say hello to get started.</p>
        ) : view.loadError ? (
          <div className="transcript-empty" role="alert">
            <p>{view.loadError}</p>
            <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("apollo:retry-load", { detail: view.thread.id }))}>Retry</button>
          </div>
        ) : (
          <div className="transcript-loading" aria-label="Loading conversation" role="status">
            <span />
            <span />
            <span />
          </div>
        ))}
      </div>
      {/* Open questions and approvals are docked above the composer, so this only ever means "scroll to the end". */}
      {away && (
        <button className="jump-latest" onClick={toLatest}>
          <Icon name="arrow-down" />
          Latest
        </button>
      )}
      {rewinding && view && <RewindSheet thread={view.thread} item={rewinding} onClose={() => setRewinding(null)} />}
      {checkpointTurn && view && (
        <CheckpointRestoreModal
          threadId={view.thread.id}
          turn={checkpointTurn}
          busy={view.thread.status === "running" || view.thread.status === "waiting_approval"}
          onClose={() => setCheckpointTurn(null)}
        />
      )}
    </div>
  );
}
