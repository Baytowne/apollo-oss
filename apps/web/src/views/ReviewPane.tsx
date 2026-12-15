import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionId } from "@apollo/protocol";
import type { ThreadView } from "../client/store";
import { useApp } from "../context";
import { ApprovalCard } from "./ApprovalCard";
import { CheckpointsSection } from "./Checkpoints";
import { appendToComposer } from "./Composer";
import { ContentView, Icon, errorText, type DiffCommentTarget } from "./common";
import type { ReviewFocus } from "./desk/shell";
import { LazyFileDiff, STATUS_LETTER, groupChanges, splitPath, useStageActions, type SourceFile, type SourceOverview, type StageAction } from "./SourceControl";
import "./source-control.css";
import "./work-tabs.css";

type Group = "staged" | "unstaged" | "untracked";

/** One changed file: a folded row whose diff is read only while it is open; closing it drops the text. */
function ChangeRow({ f, group, connectionId, projectRoot, stamp, busy, act, onComment, focused = false }: { focused?: boolean; f: SourceFile; group: Group; connectionId: ConnectionId; projectRoot: string; stamp: string; busy: boolean; act: (action: StageAction, paths: string[]) => void; onComment?: (path: string, target: DiffCommentTarget) => void }) {
  // A file chip in the chat opens review on its file: that row starts open and in view.
  const [open, setOpen] = useState(focused);
  const { name, dir } = splitPath(f.path);
  return (
    <li className={`work-change${open ? " is-open" : ""}${focused ? " is-focused" : ""}`} ref={(el) => { if (el && focused) el.scrollIntoView?.({ block: "nearest" }); }}>
      <details className="review-diff" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}>
          <span className={`fstat ${f.status}`} aria-label={f.status}>{STATUS_LETTER[f.status] ?? "?"}</span>
          <span className="work-change-path"><span className="fpath">{name}</span>{dir && <span className="work-change-dir">{dir}</span>}</span>
          {(f.additions > 0 || f.deletions > 0) && <span className="work-change-counts">{f.additions > 0 && <span className="add">+{f.additions}</span>}{f.deletions > 0 && <span className="del">−{f.deletions}</span>}</span>}
        </summary>
        {open && (
          <div className="work-change-diff">
            <LazyFileDiff
              key={stamp}
              connectionId={connectionId}
              projectRoot={projectRoot}
              path={f.path}
              {...(group === "untracked" ? {} : { staged: group === "staged" })}
              onCommentLine={onComment ? (target) => onComment(f.path, target) : undefined}
            />
          </div>
        )}
      </details>
      <span className="work-change-actions">
        {group === "staged"
          ? <button type="button" className="text-button" disabled={busy} onClick={() => act("unstage", [f.path])}>Unstage</button>
          : <button type="button" className="text-button" disabled={busy} onClick={() => act("stage", [f.path])}>Stage</button>}
        {group !== "staged" && <button type="button" className="text-button danger" disabled={busy} onClick={() => act("discard", [f.path])}>Discard</button>}
      </span>
    </li>
  );
}

/** A tool's path (often absolute) against Git's path (relative to the project root). */
function samePath(toolPath: string, gitPath: string, root: string | null): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(toolPath), b = norm(gitPath);
  if (a === b) return true;
  const r = root ? norm(root) : "";
  return !!r && (a === `${r}/${b}` || a.toLowerCase() === `${r}/${b}`.toLowerCase());
}

/**
 * The Changes pane beside the chat: the project's whole working tree in Staged, Changes and Untracked, each file
 * with stage, unstage or discard, and its diff only when the row is opened. Rereads after every ended turn.
 */
export function ReviewPane({ view, onClose, focus = null }: { view: ThreadView | null; onClose?: () => void; focus?: ReviewFocus | null }) {
  const { call } = useApp();
  const thread = view?.thread;
  const projectRoot = thread?.projectRoot ?? null;
  const connectionId = thread?.connectionId ?? "";
  const [overview, setOverview] = useState<SourceOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acted, setActed] = useState(0);
  const generation = useRef(0);
  // Refresh after every ended turn.
  const ended = view?.turns.filter((t) => t.status !== "running").length ?? 0;

  const refresh = useCallback(async () => {
    if (!projectRoot) return;
    const mine = ++generation.current;
    try {
      const o = (await call("plugin/git-workspaces/source/overview", { connectionId, projectRoot })) as SourceOverview;
      if (mine === generation.current) { setOverview(o); setError(null); }
    } catch (e) {
      if (mine === generation.current) setError(errorText(e));
    }
  }, [call, connectionId, projectRoot]);

  useEffect(() => {
    setOverview(null);
    setError(null);
  }, [thread?.id, projectRoot, connectionId]);
  useEffect(() => {
    void refresh();
    return () => { generation.current++; };
  }, [refresh, ended]);

  const { busy, actionError, act } = useStageActions(connectionId, projectRoot, refresh, () => setActed((n) => n + 1));
  const [commentNotice, setCommentNotice] = useState<string | null>(null);
  const onComment = useCallback((path: string, target: DiffCommentTarget) => {
    if (!thread?.id) return;
    const loc = target.line ? `${path}:${target.line}` : path;
    const snippet = target.code ? `\`${loc}\` (\`${target.code.slice(0, 80)}\`): ${target.note}` : `\`${loc}\`: ${target.note}`;
    appendToComposer(thread.id, snippet);
    setCommentNotice(`Added note on ${loc} to composer`);
  }, [thread?.id]);
  const files = overview?.files ?? [];
  const totalAdd = files.reduce((s, f) => s + f.additions, 0);
  const totalDel = files.reduce((s, f) => s + f.deletions, 0);
  const { staged, unstaged, untracked } = groupChanges(files);
  const stamp = `${ended}:${acted}`;
  const up = overview?.upstream;
  const group = (title: string, list: SourceFile[], kind: Group, all: { label: string; action: StageAction }) => list.length > 0 && projectRoot && (
    <section className="work-change-group" aria-label={title}>
      <h3>
        <span>{title}</span><span className="work-change-n">{list.length}</span>
        {list.length > 1 && <button type="button" className="text-button" disabled={!!busy} onClick={() => void act(all.action, list.map((f) => f.path))}>{all.label}</button>}
      </h3>
      <ul className="files work-change-list">
        {list.map((f) => <ChangeRow key={`${kind}:${f.path}:${focus?.path ?? ""}`} focused={!!focus && samePath(focus.path, f.path, projectRoot)} f={f} group={kind} connectionId={connectionId} projectRoot={projectRoot} stamp={stamp} busy={!!busy} act={(a, p) => void act(a, p)} onComment={thread?.id ? onComment : undefined} />)}
      </ul>
    </section>
  );

  const unstagedAll = [...unstaged, ...untracked];

  return (
    <aside className="review work-changes">
      <header className="work-changes-head">
        <h2 title="All Git changes in this project folder">Changes</h2>
        {overview?.branch && <span className="work-chip mono" title="Current branch">{overview.branch}</span>}
        {(totalAdd > 0 || totalDel > 0) && (
          <span className="work-change-counts" aria-label={`${totalAdd} additions, ${totalDel} deletions`}>
            {totalAdd > 0 && <span className="add">+{totalAdd}</span>}
            {totalDel > 0 && <span className="del">−{totalDel}</span>}
          </span>
        )}
        {up && (up.ahead > 0 || up.behind > 0) && <span className="muted work-changes-sync" title={up.name}>{[up.ahead > 0 ? `${up.ahead} ahead` : null, up.behind > 0 ? `${up.behind} behind` : null].filter(Boolean).join(" · ")}</span>}
        {onClose && (
          <button type="button" className="icon-button work-changes-close" aria-label="Close changes" title="Close changes" onClick={onClose}>
            <Icon name="close" />
          </button>
        )}
      </header>
      <div className="work-changes-body">
        {commentNotice && <p className="work-comment-notice" role="status">{commentNotice}</p>}
        {focus && (
          <section className="dk-review-focus" aria-label={`This session's edits to ${focus.path}`}>
            <h3><span>This session's edits</span><span className="mono" title={focus.path}>{splitPath(focus.path).name}</span></h3>
            {focus.diffs.map((d, i) => <ContentView key={i} content={d} hideHeader />)}
            {overview && !files.some((f) => samePath(focus.path, f.path, projectRoot)) && <p className="muted review-note">This file has no uncommitted changes now.</p>}
          </section>
        )}
        {view && view.pendingApprovals.length > 0 && (
          <section>
            <h3>Pending approvals</h3>
            {view.pendingApprovals.map((a) => (
              <ApprovalCard key={a.requestId} request={a} />
            ))}
          </section>
        )}
        {view && <CheckpointsSection view={view} onRestored={() => setActed((n) => n + 1)} />}
        {!projectRoot && <div className="muted work-changes-empty">No project folder.</div>}
        {error && <div className="muted work-changes-empty">Changes unavailable: {error}</div>}
        {overview?.repo === false && <div className="muted work-changes-empty">Not a Git repository.</div>}
        {overview && overview.repo !== false && files.length === 0 && <div className="muted work-changes-empty">Working tree clean.</div>}
        {actionError && <p className="error work-changes-empty" role="alert">{actionError}</p>}
        {group("Staged", staged, "staged", { label: "Unstage all", action: "unstage" })}
        {group("Changes", unstaged, "unstaged", { label: "Stage all", action: "stage" })}
        {group("Untracked", untracked, "untracked", { label: "Stage all", action: "stage" })}
        {overview?.truncated && <p className="muted review-note">Some files were left out: the repository has more changes than fit.</p>}
      </div>
      {files.length > 0 && (
        <footer className="work-changes-foot">
          <span>{files.length} {files.length === 1 ? "file" : "files"} modified</span>
          {unstagedAll.length > 0 && (
            <button type="button" className="work-changes-stage-btn" disabled={!!busy} onClick={() => void act("stage", unstagedAll.map((f) => f.path))}>
              Stage all
            </button>
          )}
        </footer>
      )}
    </aside>
  );
}
