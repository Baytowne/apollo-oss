import { useEffect, useState, type CSSProperties } from "react";

/** Open/closed per panel, remembered across chats and restarts. Starts collapsed to its one-line summary until opened. */
export function usePanelOpen(key: string, defaultOpen = false): [boolean, () => void] {
  const storageKey = `apollo.panel.${key}`;
  const [open, setOpen] = useState(() => {
    try { const saved = localStorage.getItem(storageKey); return saved === null ? defaultOpen : saved === "open"; } catch { return defaultOpen; }
  });
  const toggle = () => setOpen((v) => {
    try { localStorage.setItem(storageKey, v ? "closed" : "open"); } catch { /* storage unavailable */ }
    return !v;
  });
  return [open, toggle];
}
import type { Thread, TodoItem } from "@apollo/protocol";
import { useStore, type ThreadView } from "../client/store";
import { useApp } from "../context";
import { useNow } from "../ticker";
import { tokenCount } from "./common";
import { AgentChecklist, AgentRunLabel, AgentStatusBadge, FlavorBadge, threadAgentStatus } from "./TaskCard";
import "./run-data.css";
import "./work-tabs.css";
import { activeSubagent, subagentActivity } from "./subagentActivity";
import { duration, timeSpent, tokenTotal } from "./runStats";
import { agentRun, money } from "./agentRun";
import { checklistProgress, lastAgentActivity, type ChecklistProgress } from "./agentProgress";
import { LiveWorkStrip } from "./LiveWorkStrip";
import { liveWorkRows, workDescendants } from "./liveWork";
import { linkChildren, overviewTurn, viewAgentStatus, type AgentStatus } from "./agentModel";

const TODO_LABEL: Record<TodoItem["status"], string> = { pending: "To do", in_progress: "In progress", done: "Done" };

function TodoMark({ status }: { status: TodoItem["status"] }) {
  return (
    <span className="todo-mark" role="img" aria-label={TODO_LABEL[status]}>
      {status === "done" ? (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="7" fill="rgb(255 255 255 / .16)" />
          <path d="M5 8.2 7 10.2 11.2 6" fill="none" stroke="var(--fg-2)" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : status === "in_progress" ? (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="5.2" cy="8" r="1.05" fill="currentColor" />
          <circle cx="8" cy="8" r="1.05" fill="currentColor" />
          <circle cx="10.8" cy="8" r="1.05" fill="currentColor" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="none" stroke="var(--line-3)" strokeWidth="1.35" strokeDasharray="2.4 2.4" />
        </svg>
      )}
    </span>
  );
}

/** The agent's todo list (core `todo` tool), collapsible to its "3/7 done" summary. */
export function TodoPanel({ todos }: { todos: readonly TodoItem[] }) {
  const [preferredOpen, toggle] = usePanelOpen("todos");
  const [completedOpen, setCompletedOpen] = useState(false);
  if (todos.length === 0) return null;
  const done = todos.filter((t) => t.status === "done").length;
  const complete = done === todos.length;
  const open = complete ? completedOpen : preferredOpen;
  const current = todos.find((t) => t.status === "in_progress");
  return (
    <section className={`todo-panel${complete ? " is-idle" : ""}`} aria-label="Todos">
      <button type="button" className="run-panel-head" aria-expanded={open} onClick={complete ? () => setCompletedOpen(!completedOpen) : toggle}>
        <span className="caret" aria-hidden="true" />
        <span className="todo-summary">{done}/{todos.length} done</span>
        {!open && current && <span className="todo-current">{current.text}</span>}
      </button>
      {open && (
        <ol className="todo-list">
          {todos.map((t) => (
            <li key={t.id} className={`todo todo-${t.status}`}>
              <TodoMark status={t.status} />
              <span className="todo-text">{t.text}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Tokens of a child: its recorded requests once loaded, else its last request's usage. */
function childTokens(v: ThreadView | undefined, t: Thread): number | null {
  const total = v ? tokenTotal(v.items) : null;
  return total ?? (t.usage ? t.usage.inputTokens + t.usage.outputTokens : null);
}

function SubagentRow({ t, view, now, onOpen }: { t: Thread; view: ThreadView | undefined; now: number; onOpen?: (id: string) => void }) {
  const { store } = useApp();
  const models = useStore(store, (s) => s.models);
  const run = agentRun(t, view?.items, models, view?.turns);
  const tokens = childTokens(view, t);
  const tools = view?.loaded ? view.items.filter((i) => i.kind === "tool_call").length : null;
  const { task, activity, waiting } = subagentActivity(t, view);
  const turn = view ? overviewTurn(view) : null;
  const status = view ? viewAgentStatus(view) : threadAgentStatus(t, turn);
  const progress = checklistProgress(view?.items ?? [], turn?.id ?? null);
  const activityLine = currentStep(status, activity, turn?.error, progress);
  return (
    <li>
      <button type="button" className={`subagent-row ${t.status}`} disabled={!onOpen} onClick={() => onOpen?.(t.id)} title={`Open ${t.title}`}>
        <span className="subagent-heading">
          <span className="subagent-title">{t.title}</span>
          {t.vibeWorker && <FlavorBadge flavor={t.vibeWorker.cli} />}
          <AgentStatusBadge status={status} />
        </span>
        <AgentChecklist progress={progress} status={status} known={!!view?.loaded} label={t.title} />
        <AgentRunLabel run={run} />
        <span className="subagent-task">{task ?? (view?.loaded ? "No task description recorded" : "Task description not loaded yet")}</span>
        {activityLine && <span className={`subagent-activity${waiting ? " waiting" : ""}`}>{activityLine}</span>}
        <span className="subagent-stats">
          {tokens !== null && <span className="subagent-stat">{tokenCount(tokens)} tok</span>}
          {tools !== null && <span className="subagent-stat">{tools} {tools === 1 ? "tool" : "tools"}</span>}
          {!!view?.turns.length && <span className="subagent-stat">{duration(timeSpent(view.turns, now))}</span>}
          {run.contextPct !== null && <span className="subagent-stat" title="Context used by this request">{run.contextPct.toFixed(1)}% context</span>}
          {run.spentUsd !== null && <span className="subagent-stat" title="Sum of provider-reported request prices">{money(run.spentUsd)}</span>}
        </span>
      </button>
    </li>
  );
}

/** What the agent is doing now, in its own recorded words: its checklist step while it runs. */
function currentStep(status: AgentStatus, activity: string | null, error: string | null | undefined, progress: ChecklistProgress | null): string | null {
  return status === "waiting" ? activity ?? "Needs your input"
    : status === "paused" ? "Paused by you" : status === "blocked" ? "Request blocked"
    : status === "failed" ? error ?? "Agent failed"
    : status === "running" ? progress?.current ?? activity : activity;
}

/** "12s", "9m", "3h", "2d": how long ago the agent last recorded anything. */
function shortAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** Steps completed from the agent's own checklist. Never a time estimate; no checklist reads as a dash. */
function StepsDone({ progress, known, label }: { progress: ChecklistProgress | null; known: boolean; label: string }) {
  if (!progress) {
    const why = known ? "Progress not measured" : "Checklist not loaded";
    return <span className="work-agent-steps is-unknown" title={why}><span aria-hidden="true">–</span><span className="sr-only">{why}</span></span>;
  }
  return (
    <span className="work-agent-steps">
      <progress max={progress.total} value={progress.completed} aria-label={`${label}: steps completed`} aria-valuetext={`${progress.completed} of ${progress.total} steps completed`} />
      <span className="work-agent-steps-n">{progress.completed}/{progress.total} steps</span>
    </span>
  );
}

type AgentNode = { t: Thread; depth: number };

/** One line of the Subagents tab: who it is and on what model, its current step, steps completed, its last activity. */
function AgentTabRow({ t, depth, view, now, onOpen }: { t: Thread; depth: number; view: ThreadView | undefined; now: number; onOpen?: (id: string) => void }) {
  const { store } = useApp();
  const models = useStore(store, (s) => s.models);
  const run = agentRun(t, view?.items, models, view?.turns);
  const tokens = childTokens(view, t);
  const tools = view?.loaded ? view.items.filter((i) => i.kind === "tool_call").length : null;
  const { activity, waiting } = subagentActivity(t, view);
  const turn = view ? overviewTurn(view) : null;
  const status = view ? viewAgentStatus(view) : threadAgentStatus(t, turn);
  const progress = checklistProgress(view?.items ?? [], turn?.id ?? null);
  const step = currentStep(status, activity, turn?.error, progress);
  // The latest recorded item of its latest turn; before the transcript loads, the thread's own update time.
  const recorded = view?.loaded ? lastAgentActivity(view.items.filter((i) => i.turnId === turn?.id), turn) : null;
  const updated = Date.parse(t.updatedAt);
  const at = recorded ?? (Number.isFinite(updated) ? updated : null);
  return (
    <li className={`work-agent${depth ? " is-nested" : ""}`} style={{ "--depth": Math.min(depth, 4) } as CSSProperties}>
      <button type="button" className={`subagent-row work-agent-row ${t.status}`} disabled={!onOpen} onClick={() => onOpen?.(t.id)} title={`Open ${t.title}`}>
        <span className="work-agent-who">
          <span className="subagent-heading">
            <span className="subagent-title">{t.title}</span>
            {t.vibeWorker && <FlavorBadge flavor={t.vibeWorker.cli} />}
            <AgentStatusBadge status={status} />
          </span>
          <AgentRunLabel run={run} />
        </span>
        <span className="work-agent-now">
          {step && <span className={`subagent-activity${waiting ? " waiting" : ""}`}>{step}</span>}
          <span className="subagent-stats">
            {tokens !== null && <span className="subagent-stat">{tokenCount(tokens)} tok</span>}
            {tools !== null && <span className="subagent-stat">{tools} {tools === 1 ? "tool" : "tools"}</span>}
            {!!view?.turns.length && <span className="subagent-stat">{duration(timeSpent(view.turns, now))}</span>}
            {run.contextPct !== null && <span className="subagent-stat" title="Context used by this request">{run.contextPct.toFixed(1)}% context</span>}
            {run.spentUsd !== null && <span className="subagent-stat" title="Sum of provider-reported request prices">{money(run.spentUsd)}</span>}
          </span>
        </span>
        <StepsDone progress={progress} known={!!view?.loaded} label={t.title} />
        {at !== null
          ? <time className="work-agent-age" dateTime={new Date(at).toISOString()} title={`${recorded !== null ? "Last recorded activity" : "Last updated"} ${new Date(at).toLocaleString()}`}>{shortAge((now || Date.now()) - at)}</time>
          : <span className="work-agent-age" />}
      </button>
    </li>
  );
}

/** Ticks only while a visible child runs. */
function LiveRows(props: { rows: Thread[]; views: Record<string, ThreadView>; onOpen?: (id: string) => void; nested?: (t: Thread) => AgentNode[] }) {
  return <Rows {...props} now={useNow()} />;
}

function Rows({ rows, views, now, onOpen, nested }: { rows: Thread[]; views: Record<string, ThreadView>; now: number; onOpen?: (id: string) => void; nested?: (t: Thread) => AgentNode[] }) {
  // The tab's tight list: each agent, then the agents it started, indented by depth.
  if (nested) return (
    <ul className="subagent-list work-agent-list">
      {rows.flatMap((t) => [{ t, depth: 0 }, ...nested(t)]).map(({ t, depth }) => <AgentTabRow key={t.id} t={t} depth={depth} view={views[t.id]} now={now} onOpen={onOpen} />)}
    </ul>
  );
  return (
    <ul className="subagent-list">
      {rows.map((t) => <SubagentRow key={t.id} t={t} view={views[t.id]} now={now} onOpen={onOpen} />)}
    </ul>
  );
}

const HISTORY_PAGE_SIZE = 8;

/** Keep the shortcut in the title bar even when the turn that launched the agents has scrolled away. */
export function AgentsButton({ threadId, selected, onClick }: { threadId: string; selected: boolean; onClick: () => void }) {
  const { store } = useApp();
  const views = useStore(store, s => s.threads);
  const agents = workDescendants(views, threadId);
  const states = agents.filter(v => activeSubagent(v.thread)).map(viewAgentStatus);
  const count = (status: AgentStatus) => states.filter(s => s === status).length;
  const running = count("running");
  const waiting = count("waiting");
  const paused = count("paused");
  const blocked = count("blocked");
  const summary = [running && `${running} running`, waiting && `${waiting} waiting`, blocked && `${blocked} blocked`, paused && `${paused} paused`].filter(Boolean).join(" · ");
  return <button type="button" className="dk-agents-link" aria-pressed={selected} onClick={onClick}
    aria-label={summary ? `Agents, ${summary}` : "Agents"} title={selected ? "Return to thread" : summary || "Open agents and history"}>
    Agents
    {running > 0 && <span className="dk-running-count">{running}<span> running</span></span>}
    {waiting > 0 && <span className="dk-waiting-count">{waiting} waiting</span>}
    {blocked > 0 && <span className="dk-waiting-count">{blocked} blocked</span>}
    {!running && !waiting && !blocked && paused > 0 && <span>{paused} paused</span>}
  </button>;
}

/** Key the local listing and disclosure state to the parent, including while a list request is in flight. */
export function SubagentPanel({ thread, transcriptOwnsActive = false, historyOnly = false }: { thread: Thread; transcriptOwnsActive?: boolean; historyOnly?: boolean }) {
  return <SubagentPanelContent key={thread.id} thread={thread} transcriptOwnsActive={transcriptOwnsActive} historyOnly={historyOnly} standalone={false} />;
}

/** The Subagents tab: the chat's subagents, current ones first, then the paged history, all open. Failed ones are left out. */
export function SubagentsTab({ thread }: { thread: Thread }) {
  return <section className="subagents-tab work-agents" aria-label="Subagents of this chat"><SubagentPanelContent key={thread.id} thread={thread} transcriptOwnsActive={false} historyOnly={false} standalone /></section>;
}

/** Active work stays visible; finished transcripts load only for the history page being inspected. */
function SubagentPanelContent({ thread, transcriptOwnsActive, historyOnly, standalone }: { thread: Thread; transcriptOwnsActive: boolean; historyOnly: boolean; standalone: boolean }) {
  const { call, store, openThread } = useApp();
  const views = useStore(store, (s) => s.threads);
  const connState = useStore(store, (s) => s.connState);
  const epoch = useStore(store, () => store.snapshotEpoch);
  const [listed, setListed] = useState<Thread[]>([]);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(new Set());
  const [panelOpen, toggle] = usePanelOpen("subagents");
  const open = standalone || panelOpen;
  const [historyOpen, setHistoryOpen] = useState(standalone);
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [listError, setListError] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const fromStore = Object.values(views).filter((v) => v.thread.parentThreadId === thread.id && v.thread.lineageKind === "subagent").map((v) => v.thread);
  const byId = new Map<string, Thread>();
  for (const t of [...listed, ...fromStore]) {
    if (t.parentThreadId === thread.id && t.lineageKind === "subagent") byId.set(t.id, views[t.id]?.thread ?? t);
  }
  // A live grandchild of a finished agent must be reachable even when that agent is on a later history page.
  // Promote it to Current and skip that edge when walking the history tree below.
  if (standalone) for (const { thread: child } of workDescendants(views, thread.id)) {
    if (!activeSubagent(child) || !child.parentThreadId || child.parentThreadId === thread.id) continue;
    const parent = views[child.parentThreadId]?.thread;
    if (parent && !activeSubagent(parent)) byId.set(child.id, child);
  }
  const rows = [...byId.values()];
  const parentItems = views[thread.id]?.items ?? [];
  const represented = new Set(linkChildren(parentItems, rows).values());
  // Original active tasks have a row in their parent turn. Later child turns and unlinked agents still need a panel row.
  const inTranscript = (t: Thread) => transcriptOwnsActive && represented.has(t.id) &&
    !(views[t.id]?.turns.some((turn) => turn.index > 0));
  const active = rows.filter((t) => !historyOnly && activeSubagent(t) && !inTranscript(t)).sort((a, b) => {
    const waiting = Number(subagentActivity(b, views[b.id]).waiting) - Number(subagentActivity(a, views[a.id]).waiting);
    return waiting || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
  });
  const currentIds = historyOnly ? new Set(liveWorkRows(views, thread.id).map(row => row.thread.id)) : new Set<string>();
  // A failed agent's thread reads idle: a loaded chat knows why it ended, and the core's list covers the rest.
  const failedAgent = (t: Thread) => views[t.id]?.loaded ? viewAgentStatus(views[t.id]!) === "failed" : t.status === "error" || failedIds.has(t.id);
  // The tab also lists agents those agents started, from the chats this client holds: needs-you first, then working.
  const kids = new Map<string, Thread[]>();
  if (standalone) for (const v of Object.values(views)) {
    const c = v.thread;
    if (c.lineageKind === "subagent" && c.parentThreadId && c.parentThreadId !== thread.id && !byId.has(c.id)) kids.set(c.parentThreadId, [...kids.get(c.parentThreadId) ?? [], c]);
  }
  const needsYou = (t: Thread) => Number(subagentActivity(t, views[t.id]).waiting);
  const nested = standalone ? (root: Thread): AgentNode[] => {
    const out: AgentNode[] = [];
    const seen = new Set([thread.id, root.id]);
    const walk = (id: string, depth: number) => {
      const list = (kids.get(id) ?? []).filter((c) => !seen.has(c.id) && (activeSubagent(c) || !failedAgent(c))).sort((a, b) =>
        needsYou(b) - needsYou(a) || Number(activeSubagent(b)) - Number(activeSubagent(a)) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      for (const c of list) { seen.add(c.id); out.push({ t: c, depth }); walk(c.id, depth + 1); }
    };
    walk(root.id, 1);
    return out;
  } : undefined;
  const history = rows.filter((t) => !activeSubagent(t) && !currentIds.has(t.id) && !(standalone && failedAgent(t))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const lastPage = Math.max(0, Math.ceil(history.length / HISTORY_PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const historyRows = historyOpen ? history.slice(currentPage * HISTORY_PAGE_SIZE, (currentPage + 1) * HISTORY_PAGE_SIZE) : [];
  const shownRows = [...active, ...historyRows];
  const ids = JSON.stringify((active.length ? open : historyOpen) ? (nested ? shownRows.flatMap((t) => [t, ...nested(t).map((n) => n.t)]) : shownRows).map((t) => t.id).sort() : []);
  // The same visible ids need another fetch after resync drops their snapshots. A failed fetch stays idle until Retry.
  const loadState = (JSON.parse(ids) as string[]).map((id) => `${id}:${!!views[id]?.loaded}`).join("|");
  const tasks = views[thread.id]?.items.filter((i) => i.kind === "tool_call" && (i.name === "task" || i.name === "vibe_spawn")).length ?? 0;
  const hasDelegated = standalone || tasks > 0 || fromStore.length > 0;
  const liveCount = rows.filter(activeSubagent).length;
  useEffect(() => {
    if (!hasDelegated || connState !== "open") return;
    let live = true;
    setListError(false);
    call("subagents/list", { threadId: thread.id }).then(
      (r) => { if (live) { setListed(Array.isArray(r?.threads) ? r.threads : []); setFailedIds(new Set(r?.failed_v1 ?? [])); } },
      () => { if (live) setListError(true); },
    );
    return () => { live = false; };
  }, [call, thread.id, thread.status, tasks, hasDelegated, retry, connState, epoch, liveCount]);
  useEffect(() => {
    if (connState !== "open") return;
    let live = true;
    setDetailError(false);
    for (const id of JSON.parse(ids) as string[]) {
      if (store.getState().threads[id]?.loaded || store.isLoading(id)) continue;
      const generation = store.beginLoad(id);
      const failed = () => {
        store.failLoad(id, undefined, generation);
        if (live) setDetailError(true);
      };
      call("thread/get", { threadId: id }).then(
        (snap) => (snap?.thread?.id === id ? store.applySnapshot(snap, generation) : failed()),
        failed,
      );
    }
    return () => { live = false; };
  }, [call, store, ids, loadState, retry, connState, epoch]);
  if ((!rows.length || (!active.length && !history.length)) && !listError) return standalone ? <p className="subagents-empty">{rows.length ? "No current or finished subagents." : "No subagents in this chat yet."}</p> : null;
  const current = nested ? active.flatMap(t => [t, ...nested(t).map(n => n.t).filter(activeSubagent)]) : active;
  const states = current.map((t) => views[t.id] ? viewAgentStatus(views[t.id]!) : threadAgentStatus(t));
  const needsInput = states.filter((s) => s === "waiting").length;
  const paused = states.filter((s) => s === "paused").length;
  const blocked = states.filter((s) => s === "blocked").length;
  const running = states.filter((s) => s === "running").length;
  const failedActive = states.filter((s) => s === "failed").length;
  const failed = history.filter((t) => views[t.id] ? viewAgentStatus(views[t.id]!) === "failed" : t.status === "error").length;
  const summary = [
    // The tab already says Subagents; its heads read Current and History.
    standalone ? (active.length ? "Current" : null) : historyOnly ? `History (${history.length})` : transcriptOwnsActive && !active.length ? "History" : "Subagents",
    running ? `${running} running` : null,
    paused ? `${paused} paused` : null,
    blocked ? `${blocked} blocked` : null,
    failedActive ? `${failedActive} failed` : null,
    needsInput ? `${needsInput} ${needsInput === 1 ? "needs" : "need"} input` : null,
    !active.length && !historyOnly ? `${transcriptOwnsActive ? `(${history.length})` : `History (${history.length})`}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <section className={`subagent-panel${!active.length ? " is-idle" : ""}`} aria-label="Subagents">
      <button type="button" className={`run-panel-head${!active.length ? " subagent-history-toggle" : ""}`} aria-expanded={active.length ? open : historyOpen} disabled={standalone && active.length > 0} onClick={active.length ? toggle : () => setHistoryOpen(!historyOpen)}>
        <span className="caret" aria-hidden="true" />
        <span>{summary}</span>
      </button>
      {((active.length ? open : historyOpen) || listError || detailError) && (
        <div className="subagent-content">
          {standalone && shownRows.length > 0 && <div className="work-agent-cols" aria-hidden="true"><span>Agent, role and model</span><span>Current step</span><span>Progress</span><span>Last</span></div>}
          {active.length > 0 && <LiveRows rows={active} views={views} onOpen={openThread} nested={nested} />}
          {history.length > 0 && (
            <>
              {active.length > 0 && <button type="button" className="run-panel-head subagent-history-toggle" aria-expanded={historyOpen} onClick={() => { setHistoryOpen(!historyOpen); setPage(0); }}>
                <span className="caret" aria-hidden="true" />
                <span>History ({history.length})</span>
              </button>}
              {historyOpen && (
                <>
                  <Rows rows={historyRows} views={views} now={0} onOpen={openThread} nested={nested} />
                  {history.length > HISTORY_PAGE_SIZE && (
                    <nav className="subagent-pages" aria-label="Subagent history pages">
                      <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Newer</button>
                      <span>{currentPage * HISTORY_PAGE_SIZE + 1}–{Math.min((currentPage + 1) * HISTORY_PAGE_SIZE, history.length)} of {history.length}</span>
                      <button type="button" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>Older</button>
                    </nav>
                  )}
                </>
              )}
            </>
          )}
          {(listError || detailError) && (
            <p className="subagent-load-error" role="status">
              {listError ? "Could not refresh subagents." : "Could not load some agent details."}
              <button type="button" className="text-button" onClick={() => setRetry(retry + 1)}>Retry</button>
            </p>
          )}
        </div>
      )}
      {standalone && shownRows.length > 0 && <p className="work-agents-note">Progress is steps completed from each agent's checklist. Select a row to open its thread.</p>}
    </section>
  );
}

/** The strip of running background commands above the composer. Agents and the checklist are in each turn's work summary in the chat (desk/Transcript). */
export function RunPanels({ thread }: { thread: Thread }) {
  return <div className="run-panels">
    <LiveWorkStrip key={thread.id} threadId={thread.id} />
  </div>;
}
