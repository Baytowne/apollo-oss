import { useState } from "react";
import type { CommandJobSummary_v1 } from "@apollo/protocol";
import { threadCommandJobs } from "../client/commandJobs";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Elapsed } from "./TaskCard";
import { errorText, Icon } from "./common";
import "./live-work.css";

/** What a stop answer means for the owner, when it is not simply "stopped". */
function stopNotice(job: CommandJobSummary_v1): string | null {
  if (job.cancelResult === "unverified") return "Not stopped: Apollo could not verify the process is the one it started, so it sent no signal. It is still running.";
  if (job.cancelResult === "survived") return "Still running after Apollo's kill signal.";
  if (job.status === "unknown") return `Stop not confirmed${job.reason ? `: ${job.reason}` : ""}.`;
  return null;
}

/**
 * One background command job (`command_start`): activity mark, its label, how long it has run, where it runs when that
 * is not the chat's own connection, and Stop. Stop needs no confirmation: the owner pressed it.
 */
function CommandJobRow({ job, chatConnectionId, from, onNotice }: { job: CommandJobSummary_v1; chatConnectionId: string | undefined; from: string | null; onNotice: (text: string) => void }) {
  const { call, store } = useApp();
  const connections = useStore(store, s => s.connections);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const where = job.connectionId !== chatConnectionId ? connections.find(c => c.id === job.connectionId)?.name ?? "another connection" : null;
  // Repeated environment setup can otherwise push the actual command entirely off screen.
  const label = job.label.replace(/^(?:\s*export\s+\w+=[\w./:+-]+(?:\s+\w+=[\w./:+-]+)*[ \t]*(?:;|&&|\n))+/, "").trim() || job.label;
  const started = Date.parse(job.startedAt ?? job.createdAt);
  const busy = stopping || job.status === "cancelling";
  const stop = () => {
    setStopping(true);
    setError(null);
    void call("command_jobs/cancel", { threadId: job.threadId, jobId: job.id }).then(r => {
      const notice = stopNotice(r.job);
      // An unknown outcome removes the row; the notice outlives it.
      if (notice) (r.job.status === "unknown" ? onNotice(`${job.label}: ${notice}`) : setError(notice));
      store.applyCommandJob(r.job);
    }, e => setError(`Stop failed: ${errorText(e)}`)).finally(() => setStopping(false));
  };
  const note = error ?? stopNotice(job);
  return <div className={`live-work-row live-work-job ${job.status}`}>
    <span className="live-work-job-line">
      <span className={`live-work-mark ${busy ? "cancelling" : "running"}`} aria-hidden="true" />
      <span className="live-work-job-kind">Background command</span>
      <code className="live-work-job-label" title={job.label}>{label}</code>
      {from && <span className="live-work-job-where">from {from}</span>}
      {where && <span className="live-work-job-where">on {where}</span>}
      <span className="agent-stats"><Elapsed start={Number.isFinite(started) ? started : null} end={null} /></span>
      <button type="button" className="live-work-job-stop" disabled={busy} aria-label={`Stop background command ${job.label}`} onClick={stop}>{busy ? "Stopping…" : "Stop"}</button>
    </span>
    {note && <span className="live-work-job-note" role={error ? "alert" : undefined}>{note}</span>}
  </div>;
}

/**
 * Docked above the composer: the session's running background commands (`command_start`, its own and its agents'),
 * one row each with Stop. They outlive the turn that started them, so nothing else in the chat shows them.
 *
 * Agents are not listed here (owner decision, 11 Dec 2026): the agents card in the chat, the live status line and the
 * activity panel's Nested sessions show them, and each opens the agent's session, whose header has its live step and
 * checklist.
 */
export function LiveWorkStrip({ threadId }: { threadId: string }) {
  return <ThreadCommandJobs key={threadId} threadId={threadId} />;
}
function ThreadCommandJobs({ threadId }: { threadId: string }) {
  const { store } = useApp();
  const views = useStore(store, s => s.threads);
  const allJobs = useStore(store, s => s.commandJobs);
  const jobs = threadCommandJobs(allJobs, views, threadId);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const chatConnectionId = views[threadId]?.thread.connectionId;
  if (!jobs.length && !notice) return null;
  return <section className="live-work-strip live-work-single" aria-label="Background commands">
    {jobs.length > 1 && <button type="button" className="command-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name="chevron" />{jobs.length} background commands
      <span>{jobs.some(j => j.status === "cancelling") ? "Stopping…" : jobs.every(j => j.status === "running") ? "Running" : "Active"}</span>
    </button>}
    <div className="command-list" hidden={jobs.length > 1 && !open}>
      {jobs.map(job => <CommandJobRow key={job.id} job={job} chatConnectionId={chatConnectionId} onNotice={setNotice}
        from={job.threadId === threadId ? null : views[job.threadId]?.thread.title || "an agent"} />)}
    </div>
    {notice && <p className="live-work-notice" role="alert">
      <span>{notice}</span>
      <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)}>Dismiss</button>
    </p>}
  </section>;
}
