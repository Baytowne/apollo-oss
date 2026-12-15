import { effortState } from "./effortState";
import { BillingSeg, ProviderRoute } from "./ProviderRoute";
import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import type { Item, RpcMethods, Thread, Turn } from "@apollo/protocol";
import { hasOlder, useStore } from "../client/store";
import { loadAllHistory } from "../client/history";
import { useApp } from "../context";
import { useNow } from "../ticker";
import { ctxLabel, Icon, modelLabel, projectName, tokenCount } from "./common";
import "./advisor.css";
import "./run-data.css";
import { cacheClock } from "./cacheClock";
import { cacheHit, chatSpend, duration, isActive, timeSpent, tokenRate, tokenTotal, turnTime } from "./runStats";

type Workspace = RpcMethods["thread/workspace"]["result"];

const MODE_LABEL: Partial<Record<Thread["mode"], string>> = { plan: "Plan", orchestrate: "Orchestrate" };

/**
 * Git state of the chat's folder: fetched when the chat opens, when a turn ends and when the window regains focus,
 * never on a poll. A plain chat asks nothing.
 */
function useWorkspace(thread: Thread, endedTurns: number): Workspace | null {
  const { call } = useApp();
  const [ws, setWs] = useState<Workspace | null>(null);
  const [focus, setFocus] = useState(0);
  useEffect(() => {
    const onFocus = () => setFocus((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (!thread.projectRoot) return setWs(null);
    let live = true;
    call("thread/workspace", { threadId: thread.id }).then(
      (r) => live && setWs(r && "branch" in r ? r : null),
      () => live && setWs(null),
    );
    return () => void (live = false);
  }, [call, thread.id, thread.projectRoot, thread.connectionId, endedTurns, focus]);
  return ws;
}

function Seg({ id, title, children }: { id: string; title?: string; children: ReactNode }) {
  return <span className={`seg seg-${id}`} title={title}>{children}</span>;
}

const DETAIL_LABELS: Record<string, string> = {
  model: "Request", role: "Role", mode: "Mode", advisor: "Review", stream: "State", activity: "Activity",
  connection: "Connection", path: "Folder", git: "Branch", worktree: "Worktree", pr: "Pull request",
  cost: "Request cost", tokens: "Chat tokens", cache: "Cache hit", time: "Chat time", totals: "Chat totals", subagents: "Active agents",
};
function Detail({ id, title, children }: { id: string; title?: string; children: ReactNode }) {
  return <div className={`status-field status-field-${id}`}><dt>{DETAIL_LABELS[id]}</dt><dd><Seg id={id} title={title}>{children}</Seg></dd></div>;
}

/**
 * A compact request summary with on-demand technical details. Configuration stays in the composer picker.
 */
export function StatusLine({ thread, children, panel = false }: { thread: Thread; children?: ReactNode; panel?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { call, store } = useApp();
  const view = useStore(store, (s) => s.threads[thread.id]);
  // Opened on its latest turns: whole-chat sums (time, tokens, spend) wait for the earlier pages rather than undercount.
  const partial = hasOlder(view);
  const models = useStore(store, (s) => s.models);
  const connections = useStore(store, (s) => s.connections);
  const subagents = useStore(store, (s) => {
    let n = 0;
    for (const v of Object.values(s.threads)) if (v.thread.parentThreadId === thread.id && v.thread.lineageKind === "subagent" && isActive(v.thread)) n++;
    return n;
  });
  const items = view?.items ?? [];
  const turns = view?.turns ?? [];
  const running = turns.some((t) => t.status === "running");
  const ws = useWorkspace(thread, turns.filter((t) => t.endedAt !== null).length);

  const activeTurn = turns.findLast(t => t.status === "running");
  const busy = thread.status === "running" || thread.status === "waiting_approval";
  const actual = items.findLast(i => i.kind === "model_request" && (!busy || (activeTurn ? i.turnId === activeTurn.id : !i.endedAt)));
  const request = actual?.kind === "model_request" ? actual : null;
  const actualModel = request?.model ?? (busy ? null : thread.model);
  const actualEffort = request ? request.thinking ?? "auto" : (busy ? null : thread.thinking ?? "auto");
  const info = models.find(m => m.id === actualModel);
  const u = thread.usage?.modelId === actualModel ? thread.usage : null;
  const capacity = request?.contextWindow ?? u?.contextWindow ?? info?.contextWindow ?? null;
  const input = request?.inputTokens ?? u?.inputTokens ?? null;
  const pct = input !== null && capacity ? Math.min(100, (input / capacity) * 100) : null;
  // Until the provider counts this request, Apollo's own estimate of it, marked as one.
  const guess = input === null && capacity ? request?.estimatedInputTokens ?? null : null;
  const context = input !== null ? (capacity ? `${pct!.toFixed(1)}%/${ctxLabel(capacity)}` : `${tokenCount(input)}/?`) : guess !== null ? `~${Math.min(100, (guess / capacity!) * 100).toFixed(1)}%/${ctxLabel(capacity!)}` : `Context unknown${capacity ? ` · ${ctxLabel(capacity)} capacity` : ""}`;
  // The picker chip already shows the next turn. A request that used a different model or effort stays in Status details, not a second notice beside the chip.
  const conn = connections.find((c) => c.id === thread.connectionId);
  const live = busy && request?.endedAt === null ? request : null;
  const activeTools = busy ? items.filter(i => i.kind === "tool_call" && (i.status === "in_progress" || i.status === "pending") && i.turnId === activeTurn?.id) : [];

  const total = tokenTotal(items);
  const rate = tokenRate(items);
  const hit = cacheHit(items);
  const spent = timeSpent(turns, 0);
  const last = turnTime(turns, 0);
  const ended = turns.filter((t) => t.endedAt !== null).length;
  const rest = [
    rate !== null ? `${rate.toFixed(1)} tok/s` : "",
    hit !== null ? `${hit.toFixed(0)}% cached` : "",
    !running && last >= 1000 ? duration(last) : "",
  ].filter(Boolean);
  const pr = ws?.pr ? (/\/pull\/(\d+)/.exec(ws.pr)?.[1] ?? null) : null;
  const dirty = ws ? [ws.staged ? `+${ws.staged}` : "", ws.unstaged ? `*${ws.unstaged}` : "", ws.untracked ? `?${ws.untracked}` : ""].filter(Boolean).join(" ") : "";

  const project = projectName(thread);
  const ringPct = pct !== null ? Math.round(pct) : guess !== null && capacity ? Math.round(Math.min(100, (guess / capacity) * 100)) : 0;
  const ringLabel = pct !== null ? `${Math.round(pct)}%` : guess !== null && capacity ? `~${Math.round(Math.min(100, (guess / capacity) * 100))}%` : "Details";
  const ringTitle = [
    input !== null ? `${input.toLocaleString()} input tokens${capacity ? ` of ${capacity.toLocaleString()}` : ""}` : capacity ? `Context unknown · ${ctxLabel(capacity)} capacity` : "Context usage has not been reported",
    rate !== null ? `${rate.toFixed(1)} tok/s` : "",
    hit !== null ? `${hit.toFixed(0)}% cached` : "",
    !running && last >= 1000 ? duration(last) : "",
  ].filter(Boolean).join(" · ");

  return (
    <footer className="status-line" aria-label="Status">
      {panel ? (
        // In the activity panel: Environment and Context already show the folder, branch and percent; only the toggle.
        <button type="button" className="text-button status-toggle" aria-expanded={expanded} aria-controls={detailsId} title={ringTitle} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide request details" : "Request details, fallbacks and containment"}
        </button>
      ) : (
      <div className="status-summary">
        <div className="status-micro-left">
          {project && (
            <span className="status-ws-item" title={thread.projectRoot ?? undefined}>
              <Icon name="folder" />
              <span>{project}</span>
            </span>
          )}
          {ws?.branch && (
            <span className="status-ws-item" title={`${ws.branch}: ${ws.staged} staged, ${ws.unstaged} unstaged, ${ws.untracked} untracked`}>
              <Icon name="branch" />
              <span>{ws.branch}</span>
              {dirty && <span className="git-dirty">{dirty}</span>}
            </span>
          )}
          {thread.advisor?.on && <AdvisorSeg thread={thread} items={items} />}
        </div>
        <div className="status-micro-right">
          {running && <LiveTime turns={turns} />}
          <button type="button" className="status-toggle" aria-expanded={expanded} aria-controls={detailsId} aria-label="Status details" title={ringTitle} onClick={() => setExpanded(!expanded)}>
            <span className={`ctx-ring${pct !== null && pct >= 90 ? " hot" : pct !== null && pct >= 70 ? " warm" : ""}`} style={{ "--ctx-pct": `${ringPct}%` } as CSSProperties} aria-hidden="true" />
            <span>{ringLabel}</span>
          </button>
        </div>
      </div>
      )}
      <div id={detailsId} className="status-details" hidden={!expanded}>
      {expanded && <>
      <div className="status-metrics-row">
        <Seg id="stats" title={[
          input !== null ? `${input.toLocaleString()} input tokens${capacity ? ` of ${capacity.toLocaleString()}` : ""}` : "Context usage has not been reported",
          rate !== null ? "Output speed of the latest completed request" : "",
          hit !== null ? "Share of the latest request's input read from cache" : "",
          !running && last >= 1000 ? "How long the last reply took" : "",
        ].filter(Boolean).join(". ")}>
          {context}
          {pct !== null && <span className={`meter${pct >= 90 ? " hot" : pct >= 70 ? " warm" : ""}`} aria-hidden><span style={{ width: `${Math.round(pct)}%` }} /></span>}
          {rest.length > 0 && <span className="stats-extra">{` · ${rest.join(" · ")}`}</span>}
        </Seg>
        {!busy && <CacheSeg items={items} />}
        <BillingSeg provider={info?.provider ?? actualModel?.split("/")[0]} spentUsd={partial ? null : chatSpend(items)} refresh={turns.filter((t) => t.endedAt !== null).length} />
      </div>
      <dl className="status-left">
        <Detail id="model" title={request ? `${busy ? "Current" : "Last"} request: ${request.model}` : actualModel ?? "Waiting for a recorded model request"}>
          <span className="seg-effort">[{actualEffort ? effortState(actualEffort, request) : "Effort unknown"}]</span>{" "}
          {actualModel ? info?.displayName ?? modelLabel(actualModel) : "Model unknown"}
        </Detail>
        <div className="status-field status-field-provider"><dt>Account</dt><dd><ProviderRoute provider={info?.provider} /></dd></div>
        {thread.role && <Detail id="role" title="The owner's model role this agent runs on">{thread.role}</Detail>}
        {MODE_LABEL[thread.mode] && <Detail id="mode">{MODE_LABEL[thread.mode]}</Detail>}
        {thread.advisor?.on && <Detail id="advisor" title={thread.advisor.model ? `Advisor reviews each round with ${modelLabel(thread.advisor.model)}` : "Advisor reviews each round with your advisor role, or this chat's model while that role is unassigned"}>Advisor</Detail>}
        {live && <Detail id="stream" title={live.firstTokenAt ? "The model is streaming" : "Waiting for the model's first token"}><span className="live-dot" aria-hidden="true" />{live.firstTokenAt ? "streaming" : "waiting"}</Detail>}
        {activeTools.length > 0 && <Detail id="activity">{activeTools.length} {activeTools.length === 1 ? "tool running" : "tools running"}</Detail>}
        <Detail id="connection">{conn?.name ?? thread.connectionId} · {conn?.kind ?? "connection unknown"}</Detail>
        {thread.projectRoot && (
          <Detail id="path" title={`${thread.projectRoot}${conn ? ` on ${conn.name}` : ""}`}>
            {thread.projectRoot}
          </Detail>
        )}
        {ws?.branch && (
          <Detail id="git" title={`${ws.branch}: ${ws.staged} staged, ${ws.unstaged} unstaged, ${ws.untracked} untracked`}>
            {ws.branch}
            {dirty && <span className="git-dirty"> {dirty}</span>}
          </Detail>
        )}
        {ws?.worktreePath && <Detail id="worktree" title={ws.repositoryRoot ? `Repository: ${ws.repositoryRoot}` : undefined}>{ws.worktreePath}</Detail>}
        {ws?.pr && (
          <Detail id="pr" title={ws.pr}>
            <a href={ws.pr} target="_blank" rel="noreferrer">{pr ? `#${pr}` : "PR"}</a>
          </Detail>
        )}
        {u?.costUsd != null && <Detail id="cost" title="Price the provider reported for the last request">${u.costUsd < 0.01 ? u.costUsd.toFixed(4) : u.costUsd.toFixed(2)}</Detail>}
        {partial ? (
          <Detail id="totals" title={view?.olderError ? `Earlier messages did not load: ${view.olderError}` : "Time, tokens and spend add up every turn; this chat opened on its latest turns"}>
            <button type="button" className="text-button" disabled={!!view?.loadingOlder} onClick={() => void loadAllHistory(call, store, thread.id)}>
              {view?.loadingOlder ? "Loading earlier messages…" : view?.olderError ? "Retry loading earlier messages" : "Load earlier messages to total"}
            </button>
          </Detail>
        ) : <>
          {turns.length > 1 && spent >= 1000 && <Detail id="time" title="Wall time of every turn in this chat, waits included">{duration(spent)} across {ended} {ended === 1 ? "turn" : "turns"}</Detail>}
          {total !== null && <Detail id="tokens" title="Input and output tokens of every request in this chat">{tokenCount(total)} total tokens</Detail>}
        </>}
        {subagents > 0 && <Detail id="subagents" title="Subagents running">{subagents} {subagents === 1 ? "agent" : "agents"}</Detail>}
      </dl>
      </>}
      {children}
      </div>
    </footer>
  );
}

/** Re-renders every 30 s, enough for a minute countdown, and only while it is mounted (an idle chat with a finished request). */
function useSlowNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(t); }, []);
  return now;
}

/** The advisor is on: always visible beside the stats, naming who reviews (the latest note's recorded model). */
function AdvisorSeg({ thread, items }: { thread: Thread; items: readonly Item[] }) {
  const noted = items.findLast((i) => i.kind === "notice" && !!i.advisor?.model);
  const model = thread.advisor?.model || (noted?.kind === "notice" ? noted.advisor?.model : undefined);
  const title = model
    ? `Advisor on: ${modelLabel(model)} reviews each round and leaves notes. /advisor off turns it off.`
    : "Advisor on: reviews each round with your advisor role (Settings → Model roles), or this chat's model while that role is unassigned. /advisor off turns it off.";
  return <Seg id="advisor" title={title}><span className="advisor-dot" aria-hidden="true" />advisor{model ? ` · ${modelLabel(model)}` : ""}</Seg>;
}

/** Whether the provider probably still holds this chat's prompt in cache, so the owner can judge when to compact. */
function CacheSeg({ items }: { items: readonly Item[] }) {
  const c = cacheClock(items, useSlowNow());
  if (!c) return null;
  const mins = c.state === "warm" ? Math.max(1, Math.round(c.leftMs / 60_000)) : 0;
  const label = c.state === "warm" ? `cache warm · ~${mins}m` : c.state === "cold" ? "cache likely expired" : c.state === "unsure" ? "cache may have expired" : "cache best-effort";
  const why = c.state === "warm" ? `Probably still cached for about ${mins} more minutes; the next message refreshes it.`
    : c.state === "cold" ? "Probably no longer cached: the next message re-reads the whole chat at full input cost."
    : c.state === "unsure" ? "Past the lifetime this provider reliably keeps; the cache may or may not still be there."
    : "This provider promises no cache lifetime.";
  return <Seg id="cache" title={`${why} ${c.source}`}><span className={`cache-dot cache-${c.state}`} aria-hidden="true" />{label}</Seg>;
}

/** Counts up on the shared 1 Hz clock; mounted only while a turn runs, so an idle line never re-renders each second. */
function LiveTime({ turns }: { turns: readonly Turn[] }) {
  const ms = turnTime(turns, useNow());
  return ms >= 1000 ? <Seg id="time" title="How long this reply has been running">{duration(ms)}</Seg> : null;
}
