import { useState } from "react";
import type { ThreadId, UserMessageItem } from "@apollo/protocol";
import { useStore, type ThreadView } from "../client/store";
import { useApp } from "../context";
import { tokenCount } from "./common";
import { duration, timeSpent, tokenTotal } from "./runStats";
import { useNow } from "../ticker";
import { AgentChecklist, AgentGlyph, AgentRunLabel, AgentRunStats, AgentStatusBadge, FlavorBadge } from "./TaskCard";
import "./task-card.css";
import { agentRun } from "./agentRun";
import { overviewTurn, viewAgentStatus } from "./agentModel";
import { checklistProgress } from "./agentProgress";
import { subagentActivity } from "./subagentActivity";

export const isAgentThread = (t: { lineageKind?: string; parentThreadId?: ThreadId | null }) => t.lineageKind === "subagent" && !!t.parentThreadId;

function LiveTime({ view }: { view: ThreadView }) {
  return <>{duration(timeSpent(view.turns, useNow()))}</>;
}

/**
 * Top of a subagent chat: whose agent it is (with a way back), its task pinned as a card, and status with stats.
 * Messages sent from the composer go to the agent as today: a new turn, or queued and steered while it runs.
 */
export function AgentHeader({ view }: { view: ThreadView }) {
  const { store, openThread } = useApp();
  const t = view.thread;
  const models = useStore(store, (s) => s.models);
  const run = agentRun(t, view.items, models, view.turns);
  const parent = useStore(store, (s) => (t.parentThreadId ? s.threads[t.parentThreadId]?.thread : undefined));
  const [full, setFull] = useState(false);
  const task = view.items.find((i): i is UserMessageItem => i.kind === "user_message")?.text ?? null;
  const status = viewAgentStatus(view);
  const live = ["running", "waiting", "paused", "blocked"].includes(status);
  const { activity } = subagentActivity(t, view);
  // Steps completed from its own checklist, the same count as its row in the Subagents tab.
  const progress = checklistProgress(view.items, overviewTurn(view)?.id ?? null);
  const tokens = tokenTotal(view.items) ?? (t.usage ? t.usage.inputTokens + t.usage.outputTokens : null);
  const tools = view.loaded ? view.items.filter((i) => i.kind === "tool_call").length : null;
  const long = !!task && (task.length > 240 || task.split("\n").length > 3);
  const title = t.vibeWorker?.name ?? t.title.replace(/^Subagent:\s*/, "");
  const back = parent?.title || "parent chat";
  return (
    <section className="agent-header" aria-label="Agent">
      <button type="button" className="agent-of" disabled={!openThread} title={`Back to ${back}`} onClick={() => t.parentThreadId && openThread?.(t.parentThreadId)}>
        <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9.5 6 6 6-6 6" /></svg>
        <span>Agent of</span>
        <strong>{back}</strong>
      </button>
      <article className={`agent-card agent-${status}`}>
        <div className="agent-headrow">
          <span className="agent-glyph"><AgentGlyph /></span>
          <span className="agent-main">
            <span className="agent-titleline">
              <span className="agent-title">{title}</span>
              {t.vibeWorker && <FlavorBadge flavor={t.vibeWorker.cli} />}
            </span>
            <AgentRunLabel run={run} />
            <span className="agent-step">{status === "paused" ? "Paused by you" : status === "blocked" ? "Request blocked" : status === "running" ? progress?.current ?? activity : live ? activity : "Send a message to give it more work"}</span>
            {progress && <AgentChecklist progress={progress} status={status} label={title} />}
          </span>
          <span className="agent-meta">
            <AgentStatusBadge status={status} />
            <span className="agent-stats">
              {view.turns.length > 0 && <span className="agent-stat agent-time">{live ? <LiveTime view={view} /> : duration(timeSpent(view.turns, 0))}</span>}
              {tokens !== null && <span className="agent-stat">{tokenCount(tokens)} tok</span>}
              {tools !== null && <span className="agent-stat">{tools} {tools === 1 ? "tool" : "tools"}</span>}
              <AgentRunStats run={run} />
            </span>
          </span>
        </div>
        {task && (
          <>
            <div className={`agent-prompt${long && !full ? " clamped" : ""}`} aria-label="Task">{task}</div>
            {long && <button type="button" className="text-button" aria-expanded={full} onClick={() => setFull(!full)}>{full ? "Show less" : "Show all"}</button>}
          </>
        )}
        {status === "running" && <span className="agent-progress" aria-hidden="true" />}
      </article>
    </section>
  );
}
