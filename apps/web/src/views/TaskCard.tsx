import { useEffect, useMemo, useState } from "react";
import type { ThreadId, ToolCallItem } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { useNow } from "../ticker";
import { Prose, tokenCount } from "./common";
import { AGENT_STATUS_LABEL, agentModel, childrenOf, groupSummary, linkChildren, nestedAgentSummary, type AgentModel, type AgentStatus } from "./agentModel";
import { duration } from "./runStats";
import { money, runModelText, runTitle, type AgentRun } from "./agentRun";
import "./task-card.css";
import "./agent-presentation.css";
import { PROVIDER_LOGOS } from "./providerLogos";
import { ToolCard } from "./ToolCard";
import { ATTENTION_STATES, workSummary } from "./liveWork";
import type { ChecklistProgress } from "./agentProgress";

const STEP_LIMIT = 8;

/** Fork-and-join mark for anything that is an agent: cards, the agent header and the subagent panel. */
export function AgentGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="6" cy="18" r="2.2" />
      <circle cx="18" cy="12" r="2.2" />
      <path d="M8.2 6.4c4 .4 4.3 4.8 7.6 5.4M8.2 17.6c4-.4 4.3-4.8 7.6-5.4" />
    </svg>
  );
}

function OpenGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 6.5h8v8M17.5 6.5l-11 11" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg className="icon agent-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9.5 6 6 6-6 6" />
    </svg>
  );
}

/** Thread status in the agent vocabulary, for the subagent panel and the agent header. */
export function threadAgentStatus(t: { status: string; vibeWorker?: { killed?: boolean }; agentPaused?: boolean }, lastTurn?: { status: string } | null): AgentStatus {
  if (t.vibeWorker?.killed) return "stopped";
  if (t.status === "error" || lastTurn?.status === "error") return "failed";
  if (t.status === "waiting_approval") return "waiting";
  if (t.agentPaused) return "paused";
  if (t.status === "running") return "running";
  if (lastTurn?.status === "running") return "running";
  if (lastTurn?.status === "aborted") return "stopped";
  return lastTurn ? "done" : t.status === "idle" ? "idle" : "queued";
}

export function AgentStatusBadge({ status }: { status: AgentStatus }) {
  return (
    <span className={`agent-badge agent-${status}`}>
      <span className="agent-dot" aria-hidden="true" />
      {AGENT_STATUS_LABEL[status]}
    </span>
  );
}

export function FlavorBadge({ flavor }: { flavor: "fast" | "good" }) {
  return <span className={`agent-flavor flavor-${flavor}`} title={flavor === "fast" ? "Fast worker: low-latency model" : "Good worker: strong model"}>{flavor}</span>;
}

/** One shared model line across inline cards, agent rows and the dedicated header. */
export function AgentRunLabel({ run }: { run: AgentRun | null }) {
  if (!run) return <span className="agent-model">Model not recorded yet</span>;
  return (
    <span className="agent-model" title={runTitle(run)}>
      <span className="agent-model-name">{runModelText(run)}</span>
      {run.role && <>{" "}<span className="agent-model-role" title="The owner's model role this agent ran on">{run.role}</span></>}
      {run.source !== "current" && <>{" "}<span className="agent-model-source">{run.source === "configured" ? "Configured" : "Latest request"}</span></>}
      {run.fellBack && <>{" "}<span className="agent-model-fallback">Fallback</span></>}
    </span>
  );
}

export function AgentRunStats({ run }: { run: AgentRun | null }) {
  return <>
    {run?.contextPct != null && <span className="agent-stat" title="Context used by this request">{run.contextPct.toFixed(1)}% context</span>}
    {run?.spentUsd != null && <span className="agent-stat" title="Sum of provider-reported request prices">{money(run.spentUsd)}</span>}
  </>;
}

function LiveElapsed({ start }: { start: number }) {
  return <>{duration(Math.max(0, useNow() - start))}</>;
}

export function Elapsed({ start, end }: { start: number | null; end: number | null }) {
  if (start === null) return null;
  return <span className="agent-stat agent-time">{end === null ? <LiveElapsed start={start} /> : duration(Math.max(0, end - start))}</span>;
}

/**
 * Fetches a child thread's snapshot once while `want` holds; live events keep it current after that. A resync drops
 * every folded transcript, so losing `loaded` fetches it again; a failed fetch is not retried in a loop.
 */
export function useChildSnapshot(childId: ThreadId | null, want: boolean): void {
  const { call, store } = useApp();
  const connState = useStore(store, (s) => s.connState);
  const epoch = useStore(store, () => store.snapshotEpoch);
  const loaded = useStore(store, (s) => (childId ? !!s.threads[childId]?.loaded : false));
  useEffect(() => {
    if (!childId || !want || loaded || connState !== "open") return;
    if (store.getState().threads[childId]?.loaded || store.isLoading(childId)) return;
    const generation = store.beginLoad(childId);
    call("thread/get", { threadId: childId }).then(
      (snap) => (snap?.thread?.id === childId ? store.applySnapshot(snap, generation) : store.failLoad(childId, undefined, generation)),
      () => store.failLoad(childId, undefined, generation),
    );
  }, [call, store, childId, want, loaded, connState, epoch]);
}

export function AgentChecklist({ progress, status, known = true, label = "Checklist" }: { progress: ChecklistProgress | null; status: AgentStatus; known?: boolean; label?: string }) {
  return progress ? <span className="agent-checklist">
    <span className="agent-checklist-label">{progress.completed}/{progress.total} steps completed</span>
    <progress max={progress.total} value={progress.completed} aria-label={`${label}: steps completed`} aria-valuetext={`${progress.completed} of ${progress.total} steps completed`} />
  </span> : <span className="agent-progress-unknown"><span className={`agent-activity-mark ${status === "running" ? "active" : ""}`} aria-hidden="true" />{!known ? "Checklist not loaded" : "Progress not measured"}</span>;
}

function ActivityTime({ at }: { at: number }) {
  const now = useNow();
  return <time className="agent-last-activity" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>Last recorded activity {duration(Math.max(0, now - at))} ago</time>;
}

function Stats({ m }: { m: AgentModel }) {
  return (
    <span className="agent-stats">
      <Elapsed start={["running", "waiting", "paused", "blocked"].includes(m.status) || m.endedAt !== null ? m.startedAt : null} end={m.endedAt} />
      {m.tokens !== null && <span className="agent-stat">{tokenCount(m.tokens)} tok</span>}
      {m.tools !== null && <span className="agent-stat">{m.tools} {m.tools === 1 ? "tool" : "tools"}</span>}
      <AgentRunStats run={m.run} />
    </span>
  );
}

export function TaskCard({ call, model: m }: { call: ToolCallItem; model: AgentModel }) {
  const { openThread, store } = useApp();
  const threads = useStore(store, (state) => state.threads);
  const descendants = useMemo(() => m.childId ? nestedAgentSummary(threads, m.childId) : null, [threads, m.childId]);
  const [open, setOpen] = useState(false);
  const [fullPrompt, setFullPrompt] = useState(false);
  useChildSnapshot(m.childId, true);
  const recent = m.steps.slice(-STEP_LIMIT);
  const long = (m.prompt?.length ?? 0) > 420 || (m.prompt?.split("\n").length ?? 0) > 8;
  return (
    <article className={`agent-card agent-row agent-${m.status}${open ? " open" : ""}`} aria-label={`Task: ${m.title}`} data-tool={call.name}>
      <div className="agent-head">
        <button type="button" className="agent-toggle" aria-label={[m.title, AGENT_STATUS_LABEL[m.status], m.step?.slice(0, 240), m.progress ? `${m.progress.completed}/${m.progress.total} steps completed` : m.progressKnown ? "Progress not measured" : "Checklist not loaded", "Details"].filter(Boolean).join(". ")} aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="agent-row-dot" aria-hidden="true"><span className={`agent-dot agent-${m.status}`} /></span>
          <span className="agent-main">
            <span className="agent-titleline">
              <span className="agent-title">{m.title}</span>
              {m.kind === "follow-up" && <span className="agent-kind">follow-up</span>}
            </span>
            <AgentRunLabel run={m.run} />
            {m.step && <span className="agent-overview-step">{m.step}</span>}
            {m.progress && <AgentChecklist progress={m.progress} status={m.status} label={m.title} />}
          </span>
          <span className="agent-meta">
            {ATTENTION_STATES.has(m.status) && <AgentStatusBadge status={m.status} />}
            <Stats m={m} />
          </span>
          <Chevron />
        </button>
        {m.childId && openThread && (
          <button type="button" className="icon-button agent-open" aria-label="Open details" title="Open the task chat" onClick={() => openThread(m.childId!)}>
            <OpenGlyph />
          </button>
        )}
      </div>
      {open && (
        <div className="agent-body">
          <section className="agent-section agent-request-details" aria-label="Recorded request">
            {m.flavor && <FlavorBadge flavor={m.flavor} />}
            {m.lastActivityAt !== null && <ActivityTime at={m.lastActivityAt} />}
            {descendants && <span className="agent-nested-state">{descendants}</span>}
            {m.step && <p className="agent-current-step">{m.step}</p>}
          </section>
          {m.prompt && (
            <section className="agent-section">
              <h4>Task</h4>
              <div className={`agent-prompt${long && !fullPrompt ? " clamped" : ""}`}>{m.prompt}</div>
              {long && <button type="button" className="text-button" aria-expanded={fullPrompt} onClick={() => setFullPrompt(!fullPrompt)}>{fullPrompt ? "Show less" : "Show all"}</button>}
            </section>
          )}
          {m.kind !== "wait" && (
            <section className="agent-section">
              <h4>Tool activity{m.steps.length > STEP_LIMIT ? <span className="agent-sub"> · last {STEP_LIMIT} of {m.steps.length}</span> : null}</h4>
              {recent.length ? (
                <ol className="agent-steps">
                  {recent.map((step) => <li key={step.id}><ToolCard item={step} follow={false} /></li>)}
                </ol>
              ) : (
                <p className="agent-empty">{m.status === "queued" ? "Not started yet." : ["running", "paused", "waiting", "blocked"].includes(m.status) ? "No tool calls recorded for this turn." : m.childId ? "No tool calls." : "No steps recorded."}</p>
              )}
            </section>
          )}
          {m.result && (
            <section className="agent-section">
              <h4>Result</h4>
              <div className="agent-result"><Prose text={m.result} /></div>
            </section>
          )}
          {m.childId && openThread && (
            <div className="agent-actions">
              <button type="button" onClick={() => openThread(m.childId!)}>
                <OpenGlyph />
                Open agent
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** Existing provider marks only; unknown providers retain the shared agent glyph. */
export function AgentProviderMark({ provider }: { provider?: string }) {
  const logo = provider ? PROVIDER_LOGOS[provider] : undefined;
  return logo ? <span className="agent-provider-mark" data-provider={provider} aria-hidden="true" dangerouslySetInnerHTML={{ __html: logo }} />
    : <span className="agent-provider-mark" aria-hidden="true"><AgentGlyph /></span>;
}

/** One group for every parent turn, regardless of text or tool calls between dispatches. */
export function AgentGroup({ items }: { items: ToolCallItem[] }) {
  const { store } = useApp();
  const threads = useStore(store, (s) => s.threads);
  const catalog = useStore(store, (s) => s.models);
  const parentId = items[0]!.threadId;
  const parentItems = threads[parentId]?.items;
  const links = useMemo(() => linkChildren(parentItems?.length ? parentItems : items, childrenOf(threads, parentId)), [threads, parentId, parentItems, items]);
  const models = items.map((c) => {
    const id = links.get(c.id) ?? null;
    return agentModel(c, id ? threads[id] : undefined, id, catalog, parentItems);
  });
  const cards = items.map((c, i) => <TaskCard key={c.id} call={c} model={models[i]!} />);
  const running = models.some((m) => ["running", "waiting", "paused", "blocked"].includes(m.status));
  const starts = models.flatMap((m) => m.startedAt !== null && Number.isFinite(m.startedAt) ? [m.startedAt] : []);
  const ends = models.flatMap((m) => m.endedAt !== null && Number.isFinite(m.endedAt) ? [m.endedAt] : []);
  const ended = models.every((m) => m.endedAt !== null);
  const summary = workSummary(models);
  const providers = models.map(({ run }) => {
    if (!run?.measured) return undefined;
    return catalog.find((info) => info.id === run.model)?.provider ?? run.model.split("/")[0];
  });
  return (
    <section className="agent-group" aria-label={summary}>
      <header className="agent-group-head">
        {models.length > 1 && <span className="agent-provider-stack">{providers.slice(0, 4).map((provider, i) => <AgentProviderMark key={items[i]!.id} provider={provider} />)}</span>}
        <span className="agent-group-title">{summary}</span>
        {models.length > 1 && starts.length > 0 && (running || ended) && <Elapsed start={Math.min(...starts)} end={running ? null : Math.max(...ends)} />}
      </header>
      <div className="agent-stack">{cards}</div>
    </section>
  );
}
