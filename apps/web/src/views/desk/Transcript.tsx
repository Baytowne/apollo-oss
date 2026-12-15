import { useEffect, useMemo, useRef, useState } from "react";
import type { Item, ToolCallItem, TodoItem, Turn } from "@apollo/protocol";
import { useStore } from "../../client/store";
import { useApp } from "../../context";
import { useNow } from "../../ticker";
import { ContentView, Icon } from "../common";
import { ToolCard, extractToolDiffs, type ExtractedDiff } from "../ToolCard";
import { isArtifactDeliverable } from "../ArtifactCard";
import { AGENT_TOOLS, agentModel, linkChildren, type AgentModel, type AgentStatus } from "../agentModel";
import { currentWork } from "../Composer";
import { responseDuration } from "../messageTiming";
import { checklistForTurn } from "../agentProgress";
import { useDesk } from "./shell";

/** A turn's edited files as chips, after its last entry (Verbose). */
export interface DeskFiles { kind: "desk_files"; id: string; turnId: string; files: EditedFile[] }
/**
 * "Worked for 1m 12s" under a finished turn that used tools, with that turn's checklist folded under it (Verbose). A
 * turn that ended in an error shows its checklist open: where the work stopped is not tucked away.
 */
export interface DeskWorked { kind: "desk_worked"; id: string; turnId: string; elapsed: number; todos: TodoItem[] | null; failed: boolean }
/** The red "New" rule where unread starts. */
export interface DeskDivider { kind: "desk_divider"; id: "desk_divider" }
/**
 * The one progress line at the end while the session runs, with the running turn's checklist when it keeps one.
 * Outside Verbose it also carries the running turn's work so far (`work`) and opens to the same card a finished
 * turn's summary opens to.
 */
export interface DeskStatus { kind: "desk_status"; id: "desk_status"; todos: TodoItem[] | null; work?: TurnWork | null }
/**
 * A finished turn's one work summary line (Normal, Thinking and Chat), where the turn's work ended: before its answer
 * when the answer came last. `items` holds every call it folds, so the New rule and find still reach them.
 */
export interface DeskSummary { kind: "desk_summary"; id: string; turnId: string; work: TurnWork; items: ToolCallItem[] }
export type DeskEntry = DeskFiles | DeskWorked | DeskDivider | DeskStatus | DeskSummary;

export interface EditedFile { path: string; added: number; removed: number; created: boolean; diffs: ExtractedDiff[] }

/** One turn's work: what its summary line counts and its card lists. */
export interface TurnWork {
  turnId: string;
  /** The turn's tool calls in order, failed ones included; agents and published deliverables are not among them. */
  calls: ToolCallItem[];
  /** The agent calls (task, vibe_*), one row each. */
  agents: ToolCallItem[];
  files: EditedFile[];
  todos: TodoItem[] | null;
  /** Failed or denied calls a later call retried (`retriedFailures`): folded, counted as "failed, retried". */
  retried: ReadonlySet<string>;
  startedAt: string | null;
  /** How long a finished turn worked; null while it runs or when its turn record is missing. */
  elapsed: number | null;
}

const failedCall = (t: ToolCallItem) => t.status === "failed" || t.status === "denied";

/** What a call aimed at, for the retry rule: its path, command, URL, query or pattern, whitespace collapsed; else its first location. */
function callTarget(t: ToolCallItem): string | null {
  const input = t.input && typeof t.input === "object" ? t.input as Record<string, unknown> : {};
  const v = str(input.path) ?? str(input.file_path) ?? str(input.command) ?? str(input.cmd) ?? str(input.url) ?? str(input.query) ?? str(input.pattern) ?? t.locations[0] ?? null;
  return v ? v.replace(/\s+/g, " ").trim() || null : null;
}

/**
 * The retry rule. A failed or denied call counts as retried when a later call in the same turn used the same tool
 * (provider prefix and case ignored), completed, and aimed at the same target where the failed call had one: the same
 * path, command, URL, query or pattern (`callTarget`). A failed call with no target is retried by any later completed
 * call of that tool. Every failure folds into the turn's summary (counted in red, its row red in the card); a retried
 * one reads "failed, retried". Agents are never "retried": a failed agent always shows.
 */
export function retriedFailures(calls: readonly ToolCallItem[]): Set<string> {
  const out = new Set<string>();
  calls.forEach((c, i) => {
    if (!failedCall(c)) return;
    const tool = bare(c.name), aim = callTarget(c);
    if (calls.slice(i + 1).some((l) => l.status === "completed" && bare(l.name) === tool && (aim === null || callTarget(l) === aim))) out.add(c.id);
  });
  return out;
}

/** The calls a transcript entry holds when it is work that folds into its turn's summary; null when it is not work. */
function workCalls(e: { kind: string }): { agents: boolean; calls: ToolCallItem[] } | null {
  if (e.kind === "tool_call" && !isArtifactDeliverable(e as unknown as ToolCallItem)) return { agents: false, calls: [e as unknown as ToolCallItem] };
  if (e.kind === "tool_group") return { agents: false, calls: (e as unknown as { items: ToolCallItem[] }).items };
  if (e.kind === "agents") return { agents: true, calls: (e as unknown as { items: ToolCallItem[] }).items };
  return null;
}

const byTurnOf = (items: readonly Item[]) => {
  const byTurn = new Map<string, Item[]>();
  for (const i of items) {
    const list = byTurn.get(i.turnId);
    if (list) list.push(i);
    else byTurn.set(i.turnId, [i]);
  }
  return byTurn;
};

const holds = (e: { kind: string; id: string }, id: string) => e.id === id ||
  ("items" in e && Array.isArray(e.items) && (e.items as { id: string }[]).some((x) => x.id === id)) ||
  ("item" in e && (e as { item?: { id: string } }).item?.id === id);

/**
 * One work summary per turn (Normal, Thinking and Chat). Every tool call, tool group and agents card of a turn folds
 * into one summary line placed after the turn's last work entry, so the answer that follows it stays in the
 * conversation; assistant messages between work runs stay where they were, in order, and several runs still give one
 * summary. Every failed or denied call folds into that summary too, counted in red on the line, with its row and error
 * inside the card; a pile of failed rows never stays in the conversation. Failed agents show as notices under the
 * summary line (`TurnSummary`); questions, approvals, plans, notices and published artifacts pass through. While the
 * session runs, the running turn has no summary in place: its work rides
 * on the one progress line at the end (`desk_status`), which opens to the same card. Also draws the New rule.
 */
export function foldTurns<E extends { kind: string; id: string; turnId?: string }>(entries: readonly E[], items: readonly Item[], turns: readonly Turn[], opts: { unreadFrom: string | null; running: boolean }): (E | DeskEntry)[] {
  const byTurn = byTurnOf(items);
  const turnOf = new Map(turns.map((t) => [t.id, t]));
  const live = opts.running ? (turns.findLast((t) => t.status === "running")?.id ?? items.at(-1)?.turnId ?? null) : null;
  const works = new Map<string, TurnWork>();
  const lastWork = new Map<string, number>();
  const lastAny = new Map<string, number>();
  const workOf = (turnId: string): TurnWork => {
    let w = works.get(turnId);
    if (!w) {
      const turn = turnOf.get(turnId);
      const start = turn ? Date.parse(turn.startedAt) : NaN;
      const end = turn?.endedAt ? Date.parse(turn.endedAt) : NaN;
      w = { turnId, calls: [], agents: [], files: [], todos: null, retried: new Set(), startedAt: turn?.startedAt ?? null, elapsed: turn && turn.status !== "running" && end >= start ? end - start : null };
      works.set(turnId, w);
    }
    return w;
  };
  entries.forEach((e, i) => {
    if (!e.turnId) return;
    lastAny.set(e.turnId, i);
    const held = workCalls(e);
    if (!held) return;
    lastWork.set(e.turnId, i);
    (held.agents ? workOf(e.turnId).agents : workOf(e.turnId).calls).push(...held.calls);
  });
  // A turn whose only calls are hidden (a question it asked) still says how long it worked, after its last entry.
  for (const [turnId, its] of byTurn) if (its.some((x) => x.kind === "tool_call") && lastAny.has(turnId)) workOf(turnId);
  for (const w of works.values()) {
    const its = byTurn.get(w.turnId) ?? [];
    w.files = filesOf(its);
    const todos = checklistForTurn(its, w.turnId);
    w.todos = todos?.length ? todos : null;
    w.retried = retriedFailures(w.calls);
  }
  const out: (E | DeskEntry)[] = [];
  let divided = false;
  entries.forEach((e, i) => {
    if (opts.unreadFrom && !divided && holds(e, opts.unreadFrom)) { divided = true; out.push({ kind: "desk_divider", id: "desk_divider" }); }
    const turnId = e.turnId;
    const w = turnId ? works.get(turnId) : undefined;
    // Every failure folds into the summary: the line counts it in red, and the card shows its row and error.
    if (!(w && workCalls(e))) out.push(e);
    if (!turnId || !w || turnId === live) return;
    if (i !== (lastWork.get(turnId) ?? lastAny.get(turnId))) return;
    if (w.elapsed === null && !w.calls.length && !w.agents.length && !w.files.length && !w.todos) return;
    out.push({ kind: "desk_summary", id: `summary:${turnId}`, turnId, work: w, items: [...w.calls, ...w.agents] });
  });
  if (opts.running) {
    const its = live ? byTurn.get(live) ?? [] : [];
    const todos = live ? checklistForTurn(its, live) : null;
    out.push({ kind: "desk_status", id: "desk_status", todos: todos?.length ? todos : null, work: live ? workOf(live) : null });
  }
  return out;
}

/** Every file a list of items edited, in first-edit order, with line counts; a file written from nothing is new. */
export function filesOf(items: readonly Item[]): EditedFile[] {
  const byPath = new Map<string, EditedFile>();
  for (const i of items) {
    if (i.kind !== "tool_call" || i.status !== "completed") continue;
    const diffs = extractToolDiffs(i);
    for (const d of diffs) {
      const f = byPath.get(d.path);
      if (f) { f.added += d.added; f.removed += d.removed; f.diffs.push(d); }
      else byPath.set(d.path, { path: d.path, added: d.added, removed: d.removed, created: d.oldText === "" && (i.name === "write_file" || i.name === "write"), diffs: [d] });
    }
  }
  return [...byPath.values()];
}

/**
 * Verbose: adds each turn's file chips and "Worked for" line (its checklist folded under it) after its last entry, the
 * "New" rule before `unreadFrom`, and while running the one progress line at the end, which carries the running turn's
 * checklist. A running turn's checklist is never a second card beside that line.
 */
export function withTurnExtras<E extends { kind: string; id: string; turnId?: string }>(entries: readonly E[], items: readonly Item[], turns: readonly Turn[], opts: { unreadFrom: string | null; running: boolean }): (E | DeskEntry)[] {
  const byTurn = byTurnOf(items);
  const lastIndex = new Map<string, number>();
  entries.forEach((e, i) => { if (e.turnId) lastIndex.set(e.turnId, i); });
  const turnOf = new Map(turns.map((t) => [t.id, t]));
  const out: (E | DeskEntry)[] = [];
  let divided = false;
  entries.forEach((e, i) => {
    if (opts.unreadFrom && !divided && holds(e, opts.unreadFrom)) { divided = true; out.push({ kind: "desk_divider", id: "desk_divider" }); }
    out.push(e);
    const turnId = e.turnId;
    if (!turnId || lastIndex.get(turnId) !== i) return;
    const its = byTurn.get(turnId) ?? [];
    const files = filesOf(its);
    if (files.length) out.push({ kind: "desk_files", id: `files:${turnId}`, turnId, files });
    const turn = turnOf.get(turnId);
    const start = turn ? Date.parse(turn.startedAt) : NaN;
    const end = turn?.endedAt ? Date.parse(turn.endedAt) : NaN;
    if (turn && turn.status !== "running" && its.some((x) => x.kind === "tool_call") && end >= start) {
      const todos = checklistForTurn(its, turnId);
      out.push({ kind: "desk_worked", id: `worked:${turnId}`, turnId, elapsed: end - start, todos: todos?.length ? todos : null, failed: turn.status === "error" });
    }
  });
  if (opts.running) {
    const live = turns.findLast((t) => t.status === "running");
    const todos = live ? checklistForTurn(byTurn.get(live.id) ?? [], live.id) : null;
    out.push({ kind: "desk_status", id: "desk_status", todos: todos?.length ? todos : null });
  }
  return out;
}

const bare = (name: string) => (name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name).toLowerCase();
const shortPath = (p: string) => {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 3 ? parts.slice(-3).join("/") : parts.join("/") || p;
};
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

function took(t: ToolCallItem): string {
  if (!t.startedAt || !t.endedAt) return "";
  const ms = Date.parse(t.endedAt) - Date.parse(t.startedAt);
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : "";
}

/** One line of an opened run: a verb, the target in mono, and a note on the right. */
export function toolLine(t: ToolCallItem): { verb: string; target: string; meta: string } {
  const input = t.input && typeof t.input === "object" ? t.input as Record<string, unknown> : {};
  const path = str(input.path) ?? t.locations[0] ?? null;
  const n = bare(t.name);
  const running = t.status === "in_progress" || t.status === "pending";
  const meta = running ? "running" : took(t);
  const diff = extractToolDiffs(t).reduce((a, d) => ({ add: a.add + d.added, del: a.del + d.removed }), { add: 0, del: 0 });
  const counts = diff.add || diff.del ? `+${diff.add} −${diff.del}` : "";
  switch (n) {
    case "read_file": case "read": case "view": return { verb: "Read", target: path ? shortPath(path) : t.title, meta };
    case "view_image": case "view_video": return { verb: "Viewed", target: path ? shortPath(path) : t.title, meta };
    case "list_dir": case "ls": return { verb: "Listed", target: path ? shortPath(path) : ".", meta };
    case "edit_file": case "edit": case "multiedit": case "apply_patch": return { verb: "Edited", target: path ? shortPath(path) : t.title, meta: running ? meta : counts || meta };
    case "write_file": case "write": return { verb: "Wrote", target: path ? shortPath(path) : t.title, meta: running ? meta : counts || meta };
    case "bash": case "command_start": case "shell": case "exec_command": case "eval":
      return { verb: "Ran", target: (str(input.command) ?? str(input.code) ?? t.title).replace(/\s+/g, " ").trim(), meta };
    case "grep": case "glob": case "find": case "search": {
      const pattern = str(input.pattern) ?? str(input.query) ?? t.title;
      return { verb: "Searched", target: path ? `${pattern} in ${shortPath(path)}` : pattern, meta };
    }
    case "web_search": case "websearch": return { verb: "Searched", target: str(input.query) ?? t.title, meta };
    case "web_fetch": case "browser_open": case "fetch": return { verb: "Opened", target: str(input.url) ?? t.title, meta };
    case "todo": case "todowrite": return { verb: "Updated", target: "the checklist", meta };
    case "memory": return { verb: "Memory", target: str(input.op) ?? t.title, meta };
    default: return { verb: "Used", target: t.title || t.name, meta };
  }
}

const name = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;

function FileRows({ files, root }: { files: EditedFile[]; root?: string | null }) {
  const desk = useDesk();
  const [inline, setInline] = useState<string | null>(null);
  return (
    <>
        {files.map((f) => (
          <div key={f.path}>
            <button type="button" className="dk-frow" title={`${f.path}: open the diff`} aria-pressed={inline === f.path || undefined}
              onClick={() => desk?.openReview ? desk.openReview({ path: f.path, diffs: f.diffs }) : setInline(inline === f.path ? null : f.path)}>
              <Icon name="file" />
              <span className="dk-fname">{name(f.path)}</span>
              <span className="dk-fdir">{dirOf(f.path, root)}</span>
              {f.created ? <span className="dk-fnums add">new file</span> : <span className="dk-fnums">
                <span className="add" aria-label={`${f.added} added`}>+{f.added}</span> <span className="del" aria-label={`${f.removed} removed`}>−{f.removed}</span>
              </span>}
            </button>
            {inline === f.path && <div className="dk-inline-diff">{f.diffs.map((d, i) => <ContentView key={i} content={d} />)}</div>}
          </div>
        ))}
    </>
  );
}

/** A long edit list stays one line until opened. Show folders to distinguish files with the same name. */
export function FileChips({ files }: { files: EditedFile[] }) {
  const desk = useDesk();
  const [inline, setInline] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded) return;
    // Allow the virtualized row to resize before revealing the list, once per explicit expansion.
    const frame = requestAnimationFrame(() => list.current?.scrollIntoView?.({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [expanded]);
  if (files.length > 2) {
    const created = files.filter(f => f.created).length;
    return <div className="dk-files-wrap">
      <button type="button" className="dk-status" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevron" />{files.length} files changed
        {created > 0 && <span className="dk-fnote">{created} new</span>}
      </button>
      {expanded && <div className="dk-file-list" ref={list}><FileRows files={files} /></div>}
    </div>;
  }
  const openFile = inline ? files.find((f) => f.path === inline) : undefined;
  return (
    <div className="dk-files-wrap">
      <div className="dk-files" role="group" aria-label={`Edited ${files.length} ${files.length === 1 ? "file" : "files"}`}>
        {files.map((f) => (
          <button key={f.path} type="button" className="dk-file-chip" title={`${f.path}: open the diff`} aria-pressed={inline === f.path || undefined}
            onClick={() => desk?.openReview ? desk.openReview({ path: f.path, diffs: f.diffs }) : setInline(inline === f.path ? null : f.path)}>
            <Icon name="file" />
            <span>{name(f.path)}</span>
            {f.created ? <span className="dk-fnote">new file</span> : <>
              <span className="add" aria-label={`${f.added} added`}>+{f.added}</span>
              <span className="del" aria-label={`${f.removed} removed`}>−{f.removed}</span>
            </>}
          </button>
        ))}
      </div>
      {openFile && <div className="dk-inline-diff">{openFile.diffs.map((d, i) => <ContentView key={i} content={d} />)}</div>}
    </div>
  );
}

const AGENT_META: Partial<Record<AgentStatus, string>> = { waiting: "Needs you", paused: "Paused", blocked: "Blocked", failed: "Failed", stopped: "Stopped", queued: "Queued" };

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** The checklist: pending (dashed circle), active (spinner), done (green check). */
export function ChecklistCard({ todos, live = true, title }: { todos: TodoItem[]; live?: boolean; title?: string }) {
  const done = todos.filter((t) => t.status === "done").length;
  const active = todos.find((t) => t.status === "in_progress");
  return (
    // Once the run ends an unfinished step stops spinning: it is where the work stopped, not work going on.
    <section className={`dk-check${live ? "" : " idle"}`} aria-label="Checklist">
      <p className="dk-check-title">{title ?? (active ? active.text : done === todos.length ? "Checklist done" : "Checklist")}<span className="dk-check-n">{done}/{todos.length}</span></p>
      <ChecklistList todos={todos} live={live} />
    </section>
  );
}

/** Once the owner opens a disclosure, what it opened scrolls into view rather than staying under the composer. */
function useReveal(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const was = useRef(open);
  useEffect(() => {
    if (open && !was.current) ref.current?.scrollIntoView?.({ block: "nearest" });
    was.current = open;
  }, [open]);
  return ref;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Agent calls that start an agent: what "N agents" counts (a follow-up or a wait is a row in the card, not another agent). */
const startsAgent = (t: ToolCallItem) => t.name === "task" || t.name === "vibe_spawn";

/**
 * The words of a turn's summary line, zero parts left out: "Worked 6m 41s", "3 agents", "6 files changed",
 * "12 tool calls", then in red "1 call failed, retried" (failures a later call retried) and "4 failed calls" (failures
 * nothing recovered; they fold into the card too, so the transcript never keeps a pile of failed rows). While the turn
 * runs `running` counts its live agents
 * ("1 agent running") and there is no "Worked" lead. Never an estimate of what is left.
 */
export function summaryParts(work: TurnWork, running: number | null = null): { lead: string | null; parts: { text: string; bad?: boolean }[] } {
  const parts: { text: string; bad?: boolean }[] = [];
  const agents = work.agents.filter(startsAgent).length;
  if (running) parts.push({ text: `${plural(running, "agent", "agents")} running` });
  else if (agents) parts.push({ text: plural(agents, "agent", "agents") });
  if (work.files.length) parts.push({ text: `${plural(work.files.length, "file", "files")} changed` });
  if (work.calls.length) parts.push({ text: plural(work.calls.length, "tool call", "tool calls") });
  const failed = work.calls.filter(failedCall);
  const retried = failed.filter((t) => work.retried.has(t.id)).length;
  const standing = failed.length - retried;
  if (retried) parts.push({ text: `${plural(retried, "call", "calls")} failed, retried`, bad: true });
  if (standing) parts.push({ text: plural(standing, "failed call", "failed calls"), bad: true });
  return { lead: running === null && work.elapsed !== null ? `Worked ${responseDuration(work.elapsed)}` : null, parts };
}

interface AgentRow { call: ToolCallItem; model: AgentModel; ms: number | null; meta: string; mark: "done" | "failed" | "running" | "needs" | "unread" | "idle" }

/** Each agent call's row: its session, status and time (live while it runs). */
function useAgentRows(calls: ToolCallItem[]): AgentRow[] {
  const { store } = useApp();
  const threads = useStore(store, (s) => s.threads);
  const activity = useStore(store, (s) => s.activity);
  const catalog = useStore(store, (s) => s.models);
  const now = useNow();
  const parentId = calls[0]?.threadId;
  const parentItems = parentId ? threads[parentId]?.items : undefined;
  const kids = useMemo(() => Object.values(threads).map((v) => v.thread).filter((t) => t.parentThreadId === parentId && t.lineageKind === "subagent"), [threads, parentId]);
  const links = useMemo(() => linkChildren(parentItems?.length ? parentItems : calls, kids), [parentItems, calls, kids]);
  return calls.map((c) => {
    const id = links.get(c.id) ?? null;
    const m = agentModel(c, id ? threads[id] : undefined, id, catalog, parentItems);
    const a = id ? activity[id] : undefined;
    const unseen = !!a && a.status !== null && a.replySeq > a.readSeq;
    const failed = m.status === "failed" || (c.status === "failed" && m.status !== "running");
    const ms = m.startedAt ? (m.status === "running" ? now : m.endedAt ?? NaN) - m.startedAt : null;
    const time = ms !== null && Number.isFinite(ms) ? elapsed(ms) : "";
    const word = failed ? "Failed" : AGENT_META[m.status] ?? (unseen ? "New" : m.status === "done" && !time ? "Done" : "");
    const meta = [word, time].filter(Boolean).join(" · ");
    const mark = failed ? "failed" : m.status === "waiting" ? "needs" : m.status === "running" ? "running" : unseen ? "unread" : m.status === "done" ? "done" : "idle";
    return { call: c, model: m, ms: ms !== null && Number.isFinite(ms) ? ms : null, meta, mark };
  });
}

const firstLine = (s: string | null | undefined) => (s ?? "").trim().split("\n", 1)[0]!.slice(0, 200);

/**
 * Outside the fold, always: a failed agent as a red one-line notice, and an agent waiting on the owner in amber, each
 * with Open (its session).
 */
function AgentAlerts({ rows }: { rows: AgentRow[] }) {
  const { openThread } = useApp();
  const shown = rows.filter((r) => r.mark === "failed" || r.mark === "needs");
  if (!shown.length) return null;
  return <>{shown.map((r) => {
    const why = r.mark === "failed" ? firstLine(r.call.error) || firstLine(r.model.result) : "";
    return (
      <button key={r.call.id} type="button" className={`dk-alert ${r.mark}`} disabled={!r.model.childId || !openThread}
        title={r.model.childId ? `Open ${r.model.title}` : "This agent's session isn't known yet"} onClick={() => r.model.childId && openThread?.(r.model.childId)}>
        <span className={`session-dot ${r.mark}`} aria-hidden="true" />
        <span className="dk-alert-text"><b>{r.model.title} {r.mark === "failed" ? "failed." : "needs you."}</b>{why && <span> {why}</span>}</span>
        <span className="dk-alert-go">Open<Icon name="chevron" /></span>
      </button>
    );
  })}</>;
}

const CALLS_SHOWN = 8;
const clock = (iso: string | null) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : null;
};
/** A file's folder: relative to the session's project when it is inside it, else its last three folders. */
const dirOf = (p: string, root: string | null | undefined) => {
  const path = p.replace(/\\/g, "/");
  const base = root?.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = (base && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path).split("/").filter(Boolean).slice(0, -1);
  return parts.length ? `${(base && path.startsWith(`${base}/`) ? parts : parts.slice(-3)).join("/")}/` : "";
};

/**
 * The card a summary line opens: Agents (a row opens its session), Files changed (a row opens Changes on that file,
 * or its diff in place without a project), Tool calls (the first eight, then Show all N; a row opens its full card;
 * failed rows red, with their error), the turn's Checklist and Timing. Live while the turn runs.
 */
function WorkCard({ work, rows, live, waiting = false, now = null, all: allAtFirst = false }: { work: TurnWork; rows: AgentRow[]; live: boolean; waiting?: boolean; now?: string | null; all?: boolean }) {
  const { openThread, store } = useApp();
  const root = useStore(store, (s) => s.threads[(work.calls[0] ?? work.agents[0])?.threadId ?? ""]?.thread.projectRoot);
  const ticking = useNow();
  const [all, setAll] = useState(allAtFirst);
  const [cards, setCards] = useState<ReadonlySet<string>>(() => new Set());
  const card = (id: string) => setCards((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const calls = all || allAtFirst ? work.calls : work.calls.slice(0, CALLS_SHOWN);
  const failed = work.calls.filter(failedCall).length;
  const add = work.files.reduce((n, f) => n + f.added, 0), del = work.files.reduce((n, f) => n + f.removed, 0);
  const done = work.todos?.filter((t) => t.status === "done").length ?? 0;
  const agentTime = rows.reduce((n, r) => n + (r.ms ?? 0), 0);
  const started = clock(work.startedAt);
  const sinceStart = work.startedAt ? ticking - Date.parse(work.startedAt) : NaN;
  return (
    <div className="dk-wcard" role="group" aria-label="This turn's work">
      {rows.length > 0 && <section className="dk-wsec" aria-label="Agents">
        <h4 className="dk-wsh"><b>Agents</b><span>{rows.length}</span></h4>
        {rows.map((r) => (
          <button key={r.call.id} type="button" className={`dk-mrow ${r.mark}`} disabled={!r.model.childId || !openThread}
            title={r.model.childId ? `Open ${r.model.title}` : "This agent's session isn't known yet"} onClick={() => r.model.childId && openThread?.(r.model.childId)}>
            <span className={`dk-mark ${r.mark}`} aria-hidden="true">
              {r.mark === "done" && <svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>}
              {r.mark === "failed" && <svg viewBox="0 0 24 24"><path d="M7.5 7.5l9 9M16.5 7.5l-9 9" /></svg>}
            </span>
            <span className="dk-ag-title">{r.model.title}</span>
            <span className="dk-ag-meta">{r.meta}</span>
            <Icon name="chevron" />
          </button>
        ))}
      </section>}
      {work.files.length > 0 && <section className="dk-wsec" aria-label="Files changed">
        <h4 className="dk-wsh"><b>Files changed</b><span>{work.files.length} · <span className="add">+{add}</span> <span className="del">−{del}</span></span></h4>
        <FileRows files={work.files} root={root} />
      </section>}
      {work.calls.length > 0 && <section className="dk-wsec" aria-label="Tool calls">
        <h4 className="dk-wsh"><b>Tool calls</b><span>{work.calls.length}{failed > 0 && <> · <span className="del">{failed} failed</span></>}</span></h4>
        <ul className="dk-calls">
          {calls.map((t) => {
            const line = toolLine(t);
            const on = cards.has(t.id);
            const bad = failedCall(t);
            return (
              <li key={t.id}>
                <button type="button" className={`dk-tool${bad ? " bad" : ""}`} aria-expanded={on} title={`${t.title || t.name} (${t.name})`} onClick={() => card(t.id)}>
                  <span className="tk">{line.verb}</span>
                  <span className="td">{line.target}</span>
                  {(line.meta || bad) && <span className={`tm${line.meta === "running" ? " running" : ""}`}>{bad ? (work.retried.has(t.id) ? "failed, retried" : t.status) : line.meta}</span>}
                </button>
                {bad && t.error && <p className="dk-call-err">{firstLine(t.error)}</p>}
                {on && <div className="dk-tool-card"><ToolCard item={t} expanded follow={false} /></div>}
              </li>
            );
          })}
        </ul>
        {calls.length < work.calls.length && <button type="button" className="dk-show-all" onClick={() => setAll(true)}>Show all {work.calls.length}</button>}
      </section>}
      {work.todos && <section className="dk-wsec" aria-label="Checklist">
        <h4 className="dk-wsh"><b>Checklist</b><span>{done}/{work.todos.length}</span></h4>
        <ChecklistList todos={work.todos} live={live} />
      </section>}
      <section className="dk-wsec" aria-label="Timing">
        <h4 className="dk-wsh"><b>Timing</b></h4>
        <dl className="dk-timing">
          {now && <div className="dk-st-now"><dt>Now</dt><dd>{now}</dd></div>}
          {started && <div><dt>Started</dt><dd>{started}</dd></div>}
          {live ? Number.isFinite(sinceStart) && <div><dt>{waiting ? "Waiting" : "Running"}</dt><dd>{elapsed(sinceStart)}</dd></div>
            : work.elapsed !== null && <div><dt>Worked</dt><dd>{responseDuration(work.elapsed)}</dd></div>}
          {agentTime > 0 && <div><dt>Agents</dt><dd>{responseDuration(agentTime)}{rows.length > 1 ? " combined" : ""}</dd></div>}
        </dl>
      </section>
    </div>
  );
}

/**
 * A finished turn's one work summary line ("Worked 6m 41s · 3 agents · 6 files changed · 12 tool calls ›"), opening
 * in place to its card. It starts closed and remembers nothing; find opens it when a folded call matches. Failed agents
 * and agents waiting on the owner stay under it as notices, open or closed.
 */
export function TurnSummary({ work, reveal = false }: { work: TurnWork; reveal?: boolean }) {
  const [open, setOpen] = useState(false);
  const opened = useReveal(open);
  const rows = useAgentRows(work.agents);
  const shown = open || reveal;
  const { lead, parts } = summaryParts(work);
  return (
    <div ref={opened} className={`dk-sum-wrap${shown ? " open" : ""}`}>
      <button type="button" className="dk-sum" aria-expanded={shown} title={shown ? "Hide this turn's work" : "Show this turn's work"} onClick={() => setOpen(!open)}>
        <SummaryText lead={lead} parts={parts} />
        <Icon name="chevron" />
      </button>
      {shown && <WorkCard work={work} rows={rows} live={false} all={reveal} />}
      <AgentAlerts rows={rows} />
    </div>
  );
}

function SummaryText({ lead, parts }: { lead: string | null; parts: { text: string; bad?: boolean }[] }) {
  const all = [...(lead ? [{ text: lead, lead: true }] : []), ...parts.map((p) => ({ ...p, lead: false }))];
  return <>{all.map((p, i) => <span key={p.text} className="dk-sum-part">
    {i > 0 && <span className="sep" aria-hidden="true">·</span>}
    <span className={p.lead ? "lead" : p.bad ? "bad" : undefined}>{p.text}</span>
  </span>)}</>;
}

/** A checklist's rows: pending (dashed circle), active (spinner, only while live), done (green check). */
function ChecklistList({ todos, live }: { todos: TodoItem[]; live: boolean }) {
  return (
    <ul className={`dk-check-list${live ? "" : " idle"}`}>
      {todos.map((t) => (
        <li key={t.id} className={`st-${t.status}`}>
          <span className="sti" role="img" aria-label={t.status === "done" ? "Done" : t.status === "in_progress" ? "In progress" : "To do"}>
            {t.status === "done" && <svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>}
          </span>
          <span>{t.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** "Worked for 1m 12s"; with a checklist it is a disclosure that opens the turn's checklist in place. */
export function WorkedLine({ entry, toggles, reveal = false }: { entry: DeskWorked; toggles?: Map<string, boolean>; reveal?: boolean }) {
  const [open, setOpen] = useState(toggles?.get(entry.id) ?? entry.failed);
  const opened = useReveal(open);
  const text = `Worked for ${responseDuration(entry.elapsed)}`;
  if (!entry.todos) return <p className="dk-worked">{text}</p>;
  const shown = open || reveal;
  const toggle = () => { toggles?.set(entry.id, !open); setOpen(!open); };
  return (
    <div ref={opened} className={`dk-worked-wrap${shown ? " open" : ""}`}>
      <button type="button" className="dk-worked" aria-expanded={shown} title={shown ? "Hide this turn's checklist" : "Show this turn's checklist"} onClick={toggle}>
        <span>{text}</span>
        <Icon name="chevron" />
      </button>
      {shown && <ChecklistCard todos={entry.todos} live={false} />}
    </div>
  );
}

export function NewDivider() {
  return <div className="dk-new" role="separator" aria-label="New since you last looked"><span>New</span></div>;
}

/**
 * The one progress line while a turn runs: the current step once, "N of M steps" from the turn's saved checklist,
 * and the time since the turn started; never an estimate of what is left. A question or approval it waits on replaces
 * the step in amber and is never folded away.
 *
 * Outside Verbose (`work` given) it is also the running turn's summary line: it adds the agents running and the tool
 * calls so far, and opens in place to the same card a finished turn's summary opens to, live (with what the run is
 * doing now on top when the line shows a checklist step). In Verbose it opens the checklist, or without one the running
 * call or its agent's session, as before.
 */
export function LiveStatus({ threadId, todos = null, work }: { threadId: string; todos?: TodoItem[] | null; work?: TurnWork | null }) {
  const { store, openThread } = useApp();
  const view = useStore(store, (s) => s.threads[threadId]);
  const now = useNow();
  const [open, setOpen] = useState(false);
  const opened = useReveal(open);
  const rows = useAgentRows(work?.agents ?? NONE);
  if (!view) return null;
  const turn = view.turns.findLast((t) => t.status === "running");
  const doing = currentWork(view.thread, view);
  const waiting = !!view.pendingApprovals.length || !!view.pendingQuestions.length || view.thread.status === "waiting_approval";
  const active = todos?.find((t) => t.status === "in_progress");
  const done = todos?.filter((t) => t.status === "done").length ?? 0;
  const label = waiting ? doing : active?.text ?? doing;
  const ms = turn ? now - Date.parse(turn.startedAt) : null;
  const dots = waiting ? <span className="session-dot needs" aria-hidden="true" /> : <span className="dk-wm" aria-hidden="true"><i /><i /><i /></span>;
  const steps = todos && <span className="dk-st-steps" title={`${done} of ${todos.length} checklist steps done`}>{done} of {todos.length} steps</span>;
  const time = ms !== null && ms >= 0 && <span className="dk-st-time" title="Time since this turn started">{elapsed(ms)}</span>;
  if (work !== undefined) {
    const live = work ?? { turnId: turn?.id ?? "", calls: [], agents: [], files: [], todos, retried: new Set<string>(), startedAt: turn?.startedAt ?? null, elapsed: null };
    const { parts } = summaryParts(live, rows.filter((r) => r.mark === "running").length);
    return (
      <div ref={opened} className={`dk-status-wrap${waiting ? " waiting" : ""}`}>
        <button type="button" className="dk-status sum" aria-expanded={open} title={open ? "Hide this turn's work" : "Show this turn's work"} onClick={() => setOpen(!open)}>
          {dots}
          <span className="dk-st-label">{label}</span>
          {steps}
          {time}
          {parts.map((p) => <span key={p.text} className={`dk-st-part${p.bad ? " bad" : ""}`}>{p.text}</span>)}
          <Icon name="chevron" />
        </button>
        {open && <WorkCard work={{ ...live, todos: todos ?? live.todos }} rows={rows} live waiting={waiting} now={!waiting && label !== doing ? doing : null} />}
        <AgentAlerts rows={rows} />
      </div>
    );
  }
  const tool = view.items.findLast((i): i is ToolCallItem => i.kind === "tool_call" && i.status === "in_progress" && (!turn || i.turnId === turn.id));
  const kids = Object.values(store.getState().threads).map((v) => v.thread).filter((t) => t.parentThreadId === threadId && t.lineageKind === "subagent");
  const child = tool && (tool.name === "task" || tool.name === "vibe_spawn") ? linkChildren(view.items, kids).get(tool.id) ?? null : null;
  // With a checklist the chevron always opens it; without one it opens the agent's session or the running call.
  const opensAgent = !todos && !!child;
  return (
    <div ref={opened} className={`dk-status-wrap${waiting ? " waiting" : ""}`}>
      <button type="button" className="dk-status" aria-expanded={opensAgent ? undefined : open}
        title={opensAgent ? "Open the agent's session" : todos ? (open ? "Hide the checklist" : "Show the checklist") : tool ? "Show the running call" : doing}
        onClick={() => (opensAgent ? openThread?.(child!) : setOpen(!open))}>
        {dots}
        <span className="dk-st-label">{label}</span>
        {steps}
        {time}
        <Icon name="chevron" />
      </button>
      {open && todos && <>
        <ChecklistCard todos={todos} title="Checklist" />
        {!waiting && active && doing !== active.text && <p className="dk-st-now">{child
          ? <button type="button" className="dk-st-agent" onClick={() => openThread?.(child)}>{doing} · open the agent's session</button>
          : doing}</p>}
      </>}
      {open && !todos && !child && tool && <div className="dk-tool-card"><ToolCard item={tool} expanded follow={false} /></div>}
    </div>
  );
}

const NONE: ToolCallItem[] = [];
