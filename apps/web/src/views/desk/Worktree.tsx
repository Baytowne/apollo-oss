import { useEffect, useRef, useState } from "react";
import type { RpcMethods, Thread, WorktreeFile_v1, WorktreePreview_v1, WorktreeStatus_v1 } from "@apollo/protocol";
import { useApp } from "../../context";
import { Icon, errorText } from "../common";
import type { ExtractedDiff } from "../ToolCard";
import type { ReviewFocus } from "./shell";
import "./depth2.css";

/** Window event: open the activity panel on a session's Worktree block (the delete guard, the session menu). */
export const OPEN_WORKTREE_EVENT = "apollo:open-worktree";
export const openWorktreeBlock = (threadId: string) => window.dispatchEvent(new CustomEvent(OPEN_WORKTREE_EVENT, { detail: threadId }));

const base = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = (paths: string[], max = 4) => (paths.length > max ? `${paths.slice(0, max).join(", ")} and ${paths.length - max} more` : paths.join(", "));
const busyThread = (t: Thread) => t.status === "running" || t.status === "waiting_approval";
const IDLE_ONLY = "Available when the run ends";

const CHANGE: Record<WorktreeFile_v1["change"], { letter: string; label: string }> = {
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
};

/** The thread's project name, kept as the checkout's while it works in a worktree. */
export function deskProjectName(t: Pick<Thread, "projectLabel" | "projectRoot" | "worktree_v1">): string | null {
  if (t.projectLabel) return t.projectLabel;
  const root = t.worktree_v1?.checkoutRoot ?? t.projectRoot;
  return root ? base(root) : null;
}

/** A tool's path (often absolute) against a repository-relative one. */
function samePath(toolPath: string, rel: string, root: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(toolPath);
  return a === norm(rel) || a === `${norm(root)}/${norm(rel)}`;
}

type Apply = RpcMethods["thread/worktree/apply"]["result"];
type Undo = RpcMethods["thread/worktree/undo"]["result"];
type Remove = RpcMethods["thread/worktree/remove"]["result"];

/** What apply did, in plain words. */
export function applyText(r: Apply, repoRoot: string): string {
  if (r.status === "nothing_to_apply") return "Nothing to apply: your checkout already has this worktree's changes.";
  const parts = [`Applied to ${base(repoRoot)}: wrote ${plural(r.written.length, "file")}${r.written.length ? ` (${listed(r.written)})` : ""}.`];
  if (r.skippedSame.length) parts.push(`${plural(r.skippedSame.length, "file was", "files were")} already the same: ${listed(r.skippedSame)}.`);
  if (r.mismatched.length) parts.push(`${plural(r.mismatched.length, "file")} changed while writing, so check ${r.mismatched.length === 1 ? "it" : "them"}: ${listed(r.mismatched)}.`);
  parts.push("Nothing was committed.");
  return parts.join(" ");
}

/** What undo did, in plain words. */
export function undoText(r: Undo): string {
  const parts = [`Undid the apply: put back ${plural(r.restored.length, "file")}${r.restored.length ? ` (${listed(r.restored)})` : ""}.`];
  if (r.alreadyBefore.length) parts.push(`${plural(r.alreadyBefore.length, "file was", "files were")} already as before: ${listed(r.alreadyBefore)}.`);
  if (r.mismatched.length) parts.push(`Not put back, edited since: ${listed(r.mismatched)}.`);
  return parts.join(" ");
}

export function removeText(r: Remove, checkoutRoot: string): string {
  const kept = r.keptRefs.length ? ` Its work is kept as ${r.keptRefs.length === 1 ? "the Git ref" : "Git refs"} ${r.keptRefs.join(", ")}.` : "";
  return `Removed the worktree. This session works in ${checkoutRoot} again.${kept}`;
}

const chains = new Map<string, Promise<unknown>>();
/**
 * One worktree call at a time per session, for the block and the activity panel's notice alike: the plugin's status and
 * preview share a Git index per session, and two at once fail with "index.lock: File exists".
 */
export function worktreeQueued<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
  const p = (chains.get(threadId) ?? Promise.resolve()).then(fn, fn);
  chains.set(threadId, p.catch(() => undefined));
  return p;
}

type Confirm = "apply" | "remove" | "discard" | null;
type Note = { text: string; error?: boolean } | null;

/**
 * The Worktree block in the activity panel's Environment section (DEPTH2 §1): the session's own Git worktree, its
 * branch and base, and status from `thread/worktree/status` (read when the block opens and when a turn ends). Review
 * lists what apply would write (`thread/worktree/preview`) and opens a file in Changes; Apply passes that preview's
 * `resultTree`; Undo apply and Remove worktree (asking first, and then `discard: true`, when work is unapplied).
 */
export function WorktreeBlock({ thread, ended, onReview, edited = [], focus = 0, onStatus }: {
  thread: Thread;
  /** Count of ended turns: a new one reads the status again. */
  ended: number;
  onReview: ((focus: ReviewFocus | null) => void) | null;
  /** Files this session edited, for the diff a review row opens. */
  edited?: readonly { path: string; diffs: ExtractedDiff[] }[];
  /** Bumped to scroll the block into view and focus it. */
  focus?: number;
  /** Each status read (null when it failed), so the panel's notice stays current while the block is open. */
  onStatus?: (s: WorktreeStatus_v1 | null) => void;
}) {
  const { call } = useApp();
  const w = thread.worktree_v1 ?? null;
  const running = busyThread(thread);
  const [status, setStatus] = useState<WorktreeStatus_v1 | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorktreePreview_v1 | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [note, setNote] = useState<Note>(null);
  const [tick, setTick] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const refresh = () => setTick((n) => n + 1);
  const queued = <T,>(fn: () => Promise<T>): Promise<T> => worktreeQueued(thread.id, fn);
  const reported = useRef(onStatus);
  reported.current = onStatus;

  useEffect(() => {
    if (!focus) return;
    root.current?.scrollIntoView?.({ block: "nearest" });
    root.current?.focus();
  }, [focus]);

  const wid = w?.id ?? null;
  const appliedTree = w?.applied?.resultTree ?? null;
  useEffect(() => {
    if (!wid) return;
    let live = true;
    setStatusError(null);
    queued(() => call("thread/worktree/status", { threadId: thread.id })).then(
      (s) => { if (live) { if (s && typeof s.files === "number") { setStatus(s); reported.current?.(s); } else { setStatusError("This Apollo core doesn't report worktree status yet."); reported.current?.(null); } } },
      (e: unknown) => { if (live) { setStatus(null); setStatusError(errorText(e)); reported.current?.(null); } },
    );
    return () => { live = false; };
  }, [call, thread.id, wid, appliedTree, ended, tick]);
  // A stale preview could apply something other than what is on screen: it is read again with the status.
  useEffect(() => { setPreview(null); setConfirm((c) => (c === "apply" ? null : c)); }, [wid, appliedTree, ended, tick]);
  useEffect(() => {
    if (!reviewing || preview || !wid) return;
    let live = true;
    queued(() => call("thread/worktree/preview", { threadId: thread.id })).then(
      (p) => { if (live) { if (p && Array.isArray(p.files)) setPreview(p); else { setReviewing(false); setNote({ text: "This Apollo core doesn't preview worktree changes yet.", error: true }); } } },
      (e: unknown) => { if (live) { setReviewing(false); setNote({ text: `Couldn't read the worktree's changes: ${errorText(e)}`, error: true }); } },
    );
    return () => { live = false; };
  }, [call, thread.id, reviewing, preview, wid]);

  if (!w) return note ? <p className={note.error ? "error dk2-note" : "dk2-note"} role={note.error ? "alert" : "status"}>{note.text}</p> : null;

  const act = async (label: string, run: () => Promise<string>) => {
    setBusy(label);
    setNote(null);
    try {
      setNote({ text: await run() });
      setConfirm(null);
    } catch (e) {
      setNote({ text: `${label} failed: ${errorText(e)}`, error: true });
    } finally {
      setBusy(null);
      refresh();
    }
  };
  const apply = () => {
    const p = preview;
    if (!p) return;
    void act("Apply", async () => applyText(await queued(() => call("thread/worktree/apply", { threadId: thread.id, resultTree: p.resultTree })), w.repoRoot));
  };
  const undo = () => void act("Undo apply", async () => undoText(await queued(() => call("thread/worktree/undo", { threadId: thread.id }))));
  const remove = (discard: boolean) => {
    const checkout = w.checkoutRoot;
    void act("Remove", async () => removeText(await queued(() => call("thread/worktree/remove", { threadId: thread.id, ...(discard ? { discard: true } : {}) })), checkout));
  };
  const askApply = () => { setNote(null); setReviewing(true); setConfirm("apply"); };
  const askRemove = () => { setNote(null); setConfirm(status?.unapplied ? "discard" : "remove"); };

  const files = status?.files ?? 0;
  const state = status?.state ?? null;
  const canUndo = !!w.applied || state === "applied" || state === "applying" || state === "undoing";
  const blocked = status?.blocked ?? [];
  const applyWhy = running ? IDLE_ONLY : blocked.length ? blocked.join(" ") : files === 0 ? "No changes to apply" : null;
  const openFile = (f: WorktreeFile_v1) => {
    const abs = `${w.worktree.replace(/[\\/]+$/, "")}/${f.path}`;
    const diffs = edited.find((e) => samePath(e.path, f.path, w.worktree))?.diffs ?? [];
    onReview?.({ path: abs, diffs });
  };

  return (
    <div className="dk2-wt" ref={root} tabIndex={-1} role="group" aria-label="Worktree">
      <div className="dk2-wt-head">
        <Icon name="branch" />
        <span>Worktree</span>
        {w.applied && <span className="dk2-badge ok" title={`Applied ${new Date(w.applied.at).toLocaleString()}`}>Applied</span>}
        {status?.unapplied && !w.applied && <span className="dk2-badge">Not applied</span>}
      </div>
      <div className="dk-kv" title={w.branch}><span>Branch</span><span className="mono">{w.branch}</span></div>
      <div className="dk-kv" title={`${w.baseHead} in ${w.repoRoot}`}><span>Base</span><span><span className="mono">{w.baseHead.slice(0, 7)}</span> · {base(w.checkoutRoot)}</span></div>
      {statusError ? (
        <p className="error dk2-note" role="alert">Couldn't read the worktree's status: {statusError} <button type="button" className="text-button" onClick={refresh}>Retry</button></p>
      ) : !status ? (
        <p className="dk2-note" role="status">Checking the worktree…</p>
      ) : files === 0 ? (
        <p className="dk2-note">No changes from the base yet.</p>
      ) : (
        <p className="dk2-wt-counts">
          <span>{plural(files, "file")} changed</span>
          {status.added > 0 && <span className="add">+{status.added} added</span>}
          {status.modified > 0 && <span className="mod">~{status.modified} modified</span>}
          {status.deleted > 0 && <span className="del">−{status.deleted} deleted</span>}
        </p>
      )}
      {w.applied && <p className="dk2-note">Applied {plural(w.applied.files, "file")} to your checkout at {new Date(w.applied.at).toLocaleTimeString(undefined, { timeStyle: "short" })}.</p>}
      {w.carried > 0 && <p className="dk2-note">Started with {plural(w.carried, "uncommitted change")} from your checkout.</p>}
      {w.excludedCount > 0 && (
        <p className="dk2-note" title={w.excluded.map((e) => `${e.path} (${e.reason})`).join("\n")}>
          {plural(w.excludedCount, "untracked file")} stayed in your checkout only (secret-looking files or dependency folders).
        </p>
      )}
      {!!status?.conflicts.length && <p className="dk2-warn">Also changed in your checkout: {listed(status.conflicts)}.</p>}
      {blocked.map((b) => <p key={b} className="dk2-warn">Can't apply: {b}</p>)}
      {status?.notes.map((n) => <p key={n} className="dk2-note">{n}</p>)}
      {running && <p className="dk2-note">Apply, undo and remove wait until the run ends.</p>}
      <div className="dk2-actions">
        <button type="button" className="dk-btn" aria-expanded={reviewing} disabled={!!busy} onClick={() => { setNote(null); setReviewing((v) => !v); if (confirm === "apply") setConfirm(null); }}>
          {reviewing ? "Hide review" : "Review"}
        </button>
        <button type="button" className="dk-btn" disabled={!!busy || !!applyWhy} title={applyWhy ?? `Write this worktree's changes into ${w.repoRoot}`} onClick={askApply}>
          {busy === "Apply" ? "Applying…" : "Apply to checkout"}
        </button>
        {canUndo && (
          <button type="button" className="dk-btn" disabled={!!busy || running} title={running ? IDLE_ONLY : "Put back what the last apply wrote"} onClick={undo}>
            {busy === "Undo apply" ? "Undoing…" : "Undo apply"}
          </button>
        )}
        <button type="button" className="dk-btn quiet danger" disabled={!!busy || running} title={running ? IDLE_ONLY : "Remove the worktree; the session goes back to your checkout"} onClick={askRemove}>
          {busy === "Remove" ? "Removing…" : "Remove worktree…"}
        </button>
      </div>
      {reviewing && (
        <div className="dk2-wt-review" aria-label="Worktree changes" role="region">
          {!preview ? <p className="dk2-note" role="status">Reading the changes…</p> : preview.files.length === 0 ? (
            <p className="dk2-note">No changes from the base.</p>
          ) : (
            <ul className="dk2-files">
              {preview.files.map((f) => {
                const c = CHANGE[f.change];
                const extra = f.parent === "drifted" ? "also changed in your checkout" : f.parent === "same" ? "your checkout already has this" : null;
                const label = `${c.label}: ${f.path}${extra ? `, ${extra}` : ""}`;
                const body = <>
                  <span className={`dk2-fstat ${f.change}`} aria-hidden="true">{c.letter}</span>
                  <span className="dk2-fpath">{f.path}</span>
                  {extra && <span className={`dk2-fnote${f.parent === "drifted" ? " warn" : ""}`}>{f.parent === "drifted" ? "conflict" : "same"}</span>}
                </>;
                return (
                  <li key={f.path}>
                    {onReview
                      ? <button type="button" className="dk2-file" aria-label={`${label}. Open in Changes`} title={`Open ${f.path} in Changes`} onClick={() => openFile(f)}>{body}</button>
                      : <span className="dk2-file" aria-label={label}>{body}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {preview?.sessionCommits && <p className="dk2-note">This session made commits on its branch. Apply writes its files, not the commits.</p>}
          {!!preview?.excluded.length && <p className="dk2-note" title={preview.excluded.map((e) => `${e.path} (${e.reason})`).join("\n")}>Left out of apply: {listed(preview.excluded.map((e) => e.path))}.</p>}
        </div>
      )}
      {confirm === "apply" && (
        <div className="dk-confirm" role="group" aria-label="Apply to checkout">
          <span>{preview ? `Write ${plural(preview.files.length, "file")} into ${w.repoRoot}? Nothing is committed, and Undo apply puts them back.` : "Reading the changes to apply…"}</span>
          <span>
            <button type="button" className="dk-btn" disabled={!preview || !!busy} onClick={apply}>Apply</button>
            <button type="button" className="dk-btn quiet" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        </div>
      )}
      {confirm === "remove" && (
        <div className="dk-confirm" role="group" aria-label="Remove worktree">
          <span>Remove this worktree? The session goes back to working in {w.checkoutRoot}.</span>
          <span>
            <button type="button" className="dk-btn" disabled={!!busy} onClick={() => remove(false)}>Remove</button>
            <button type="button" className="dk-btn quiet" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        </div>
      )}
      {confirm === "discard" && (
        <div className="dk-confirm" role="group" aria-label="Remove worktree with unapplied work">
          <span>This worktree has work that isn't in your checkout{files ? ` (${plural(files, "file")})` : ""}. Remove it anyway? The work stays recoverable as a Git ref (refs/apollo/sessions/{w.id}/discarded).</span>
          <span>
            <button type="button" className="dk-btn danger" disabled={!!busy} onClick={() => remove(true)}>Remove and keep as a ref</button>
            <button type="button" className="dk-btn quiet" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        </div>
      )}
      {note && <p className={note.error ? "error dk2-note" : "dk2-note dk2-done"} role={note.error ? "alert" : "status"}>{note.text}</p>}
    </div>
  );
}
