import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ConnectionId, Thread, ThreadId } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { UnifiedDiff, errorText, type DiffCommentTarget } from "./common";
import { ProjectBrowser } from "./ProjectBrowser";
import { usePersisted } from "./Tabs";
import "./source-control.css";

/** A repository chosen in the tab for a chat, stored on this device: shown instead of the chat's own project. */
export interface SourceRepo { connectionId: ConnectionId; projectRoot: string; label: string }
export const SOURCE_REPO_KEY = "apollo.sourceRepo";

/** Mirrors the git-workspaces plugin's `source/*` answers. */
export interface SourceFile { path: string; status: string; staged: boolean; unstaged: boolean; additions: number; deletions: number; origPath?: string }
export interface SourceWorktree { path: string; branch: string | null; head: string; main: boolean; locked: boolean }
export interface SourceBranch { name: string; head: string; subject: string; when: string; ahead: number | null; behind: number | null; worktree: string | null; current: boolean }
export interface SourceOverview {
  repo: boolean;
  root: string;
  branch: string | null;
  head: { sha: string; subject: string; when: string } | null;
  upstream: { name: string; ahead: number; behind: number } | null;
  files: SourceFile[];
  worktrees: SourceWorktree[];
  base: string | null;
  branches: SourceBranch[];
  truncated: boolean;
}
interface SourceDiff { diff: string; files: { path: string; additions: number; deletions: number }[] }

export const SOURCE_POLL_MS = 5_000;
type Shown = { kind: "file"; path: string; staged?: boolean } | { kind: "branch"; name: string };

export const STATUS_LETTER: Record<string, string> = { untracked: "U", modified: "M", added: "A", deleted: "D", renamed: "R", copied: "C", conflicted: "!" };

function ago(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** A worktree path shown relative to the main one when it sits beside or under it. */
function shortPath(path: string, root: string): string {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(path), r = norm(root);
  if (p === r) return ".";
  if (p.startsWith(r + "/")) return p.slice(r.length + 1);
  const parent = r.slice(0, r.lastIndexOf("/"));
  if (parent && p.startsWith(parent + "/")) return `../${p.slice(parent.length + 1)}`;
  return path;
}

/** The working tree in its three groups. A file staged and still edited sits in both Staged and Changes. */
export function groupChanges(files: readonly SourceFile[]): { staged: SourceFile[]; unstaged: SourceFile[]; untracked: SourceFile[] } {
  const untracked = (f: SourceFile) => f.status === "untracked";
  return {
    staged: files.filter((f) => f.staged && !untracked(f)),
    unstaged: files.filter((f) => !untracked(f) && (f.unstaged || !f.staged)),
    untracked: files.filter(untracked),
  };
}

/** A path split for a tight row: the file name, then its folder in a quieter tone. */
export function splitPath(path: string): { name: string; dir: string } {
  const p = path.replace(/\\/g, "/");
  const at = p.lastIndexOf("/");
  return at < 0 ? { name: p, dir: "" } : { name: p.slice(at + 1), dir: p.slice(0, at) };
}

export type StageAction = "stage" | "unstage" | "discard";

/** Stage, unstage and discard through the plugin. Discard always asks first; every action rereads the tree. */
export function useStageActions(connectionId: ConnectionId, projectRoot: string | null, refresh: () => Promise<void>, onDone?: (action: StageAction, paths: string[]) => void) {
  const { call } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const act = async (action: StageAction, paths: string[]) => {
    if (!projectRoot || !paths.length) return;
    if (action === "discard" && !confirm(`Discard changes to ${paths.length === 1 ? paths[0] : `${paths.length} files`}?\n\nTracked files go back to what is staged; untracked files are deleted. This can't be undone.`)) return;
    setBusy(`${action}:${paths.join("\n")}`);
    setActionError(null);
    try {
      await call("plugin/git-workspaces/source/stage", { connectionId, projectRoot, action, paths });
      onDone?.(action, paths);
      await refresh();
    } catch (e) {
      setActionError(`${action === "stage" ? "Stage" : action === "unstage" ? "Unstage" : "Discard"} failed: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };
  return { busy, actionError, act };
}

/** One file's diff, read when it mounts (its row was expanded) and dropped when it unmounts (collapsed). */
export function LazyFileDiff({ connectionId, projectRoot, path, staged, onCommentLine }: { connectionId: ConnectionId; projectRoot: string; path: string; staged?: boolean; onCommentLine?: (target: DiffCommentTarget) => void }) {
  const { call } = useApp();
  const [diff, setDiff] = useState<{ data: SourceDiff | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    setDiff(null);
    call("plugin/git-workspaces/source/diff", { connectionId, projectRoot, path, ...(staged === undefined ? {} : { staged }) }).then(
      (d) => { if (live) setDiff({ data: d as SourceDiff, error: null }); },
      (e: unknown) => { if (live) setDiff({ data: null, error: errorText(e) }); },
    );
    return () => { live = false; };
  }, [call, connectionId, projectRoot, path, staged]);
  if (!diff) return <p className="muted work-diff-note">Loading diff…</p>;
  if (diff.error) return <p className="error work-diff-note" role="alert">{diff.error}</p>;
  if (!diff.data?.diff) return <p className="muted work-diff-note">No differences.</p>;
  return <UnifiedDiff diff={diff.data.diff} onCommentLine={onCommentLine} />;
}

/**
 * Source control for the chat's project: branch and head, the working tree with stage, unstage and discard per
 * file, every worktree, and every branch with how far it is from the base, each with a diff on request. Polls while
 * shown; nothing here commits or pushes (those stay with the agent and the owner's approval of the message).
 */
export function SourceControlTab({ thread }: { thread: Thread }) {
  const { call, store } = useApp();
  const connections = useStore(store, (s) => s.connections);
  const [chosen, setChosen] = usePersisted<Record<ThreadId, SourceRepo>>(SOURCE_REPO_KEY, {});
  const override = chosen[thread.id] ?? null;
  const own = thread.projectRoot ? { connectionId: thread.connectionId, projectRoot: thread.projectRoot } : null;
  // The chosen repository wins while it is set; the chat's own project is the default and one click away.
  const repo = override ?? own;
  const projectRoot = repo?.projectRoot ?? null;
  const connectionId = repo?.connectionId ?? thread.connectionId;
  const connectionName = connections.find((c) => c.id === connectionId)?.name ?? connectionId;
  const [picking, setPicking] = useState(false);
  const choose = (r: SourceRepo | null) => setChosen((m) => { const next = { ...m }; if (r) next[thread.id] = r; else delete next[thread.id]; return next; });
  const [overview, setOverview] = useState<SourceOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [diff, setDiff] = useState<{ key: string; data: SourceDiff | null; error: string | null } | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (!projectRoot || inFlight.current) return;
    inFlight.current = true;
    try {
      const o = (await call("plugin/git-workspaces/source/overview", { connectionId, projectRoot })) as SourceOverview;
      setOverview(o);
      setError(null);
      setRefreshedAt(Date.now());
    } catch (e) {
      setError(errorText(e));
    } finally {
      inFlight.current = false;
    }
  }, [call, connectionId, projectRoot]);

  // Live while the tab is on screen: a poll every few seconds, paused while the window is hidden.
  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!timer) timer = setInterval(() => { if (document.visibilityState !== "hidden") void refresh(); }, SOURCE_POLL_MS); };
    start();
    return () => { if (timer) clearInterval(timer); };
  }, [refresh]);

  const shownKey = shown ? (shown.kind === "file" ? `file:${shown.path}:${shown.staged ?? "all"}` : `branch:${shown.name}`) : null;
  // Fetched only while its row is expanded; collapsing (or opening another) drops the text.
  useEffect(() => {
    setDiff(null);
    if (!shown || !projectRoot || !shownKey) return;
    let live = true;
    const params = shown.kind === "file" ? { path: shown.path, ...(shown.staged === undefined ? {} : { staged: shown.staged }) } : { branch: shown.name, base: overview?.base ?? "main" };
    call("plugin/git-workspaces/source/diff", { connectionId, projectRoot, ...params }).then(
      (d) => { if (live) setDiff({ key: shownKey, data: d as SourceDiff, error: null }); },
      (e: unknown) => { if (live) setDiff({ key: shownKey, data: null, error: errorText(e) }); },
    );
    return () => { live = false; };
    // The base only changes with the overview's first load.
  }, [call, connectionId, projectRoot, shownKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const { busy, actionError, act } = useStageActions(connectionId, projectRoot, refresh, (action, paths) => {
    if (action === "discard" && shown?.kind === "file" && paths.includes(shown.path)) setShown(null);
  });

  const picker = picking && (
    <ProjectBrowser
      connectionId={connectionId}
      start={projectRoot}
      title="Repository to show"
      note="Only this tab changes. The chat's own project stays as it is; the agent can move the chat with its workspace tool, or set the project when you start a chat."
      onChoose={(p) => { if (p) choose({ connectionId: p.connectionId, projectRoot: p.path, label: p.label }); setPicking(false); }}
      onClose={() => setPicking(false)}
    />
  );
  if (!projectRoot) {
    return (
      <section className="source-tab" aria-label="Source control">
        <p className="muted">This chat has no project folder. Choose a repository on any computer to show here.</p>
        <p><button type="button" onClick={() => setPicking(true)}>Choose repository</button></p>
        {picker}
      </section>
    );
  }

  const { staged, unstaged, untracked } = groupChanges(overview?.files ?? []);
  // The open file or branch shows its diff right under its row, not at the foot of the tab.
  const diffView = shown && (
    <section className="source-diff" aria-label="Diff">
      <h2>
        <span className="mono">{shown.kind === "file" ? `${shown.path}${shown.staged === true ? " (staged)" : shown.staged === false ? " (unstaged)" : ""}` : `${overview?.base ?? "main"}…${shown.name}`}</span>
        <button type="button" className="text-button" onClick={() => setShown(null)}>Close</button>
      </h2>
      {diff?.key !== shownKey ? <p className="muted">Loading diff…</p>
        : diff.error ? <p className="error" role="alert">{diff.error}</p>
        : !diff.data?.diff ? <p className="muted">No differences.</p>
        : (
          <>
            {shown.kind === "branch" && diff.data.files.length > 0 && <p className="muted">{diff.data.files.length} file{diff.data.files.length === 1 ? "" : "s"}: {diff.data.files.map((f) => f.path).join(", ")}</p>}
            <UnifiedDiff diff={diff.data.diff} />
          </>
        )}
    </section>
  );
  const agentBranch = (b: SourceBranch) => /^(agent|apollo\/task)[/-]/.test(b.name);
  const fileRow = (f: SourceFile, group: "staged" | "unstaged" | "untracked") => {
    const key = `file:${f.path}:${group === "staged" ? "true" : group === "unstaged" ? "false" : "all"}`;
    const open = shownKey === key;
    return (
      <li key={`${group}:${f.path}`} className={`source-file${open ? " is-open" : ""}`}>
        <button type="button" className="source-file-main" aria-expanded={open} title={f.origPath ? `${f.origPath} → ${f.path}` : f.path} onClick={() => setShown(open ? null : { kind: "file", path: f.path, ...(group === "untracked" ? {} : { staged: group === "staged" }) })}>
          <span className={`fstat ${f.status}`} aria-label={f.status}>{STATUS_LETTER[f.status] ?? "?"}</span>
          <span className="fpath mono">{f.path}</span>
          {(f.additions > 0 || f.deletions > 0) && <span className="source-counts"><span className="add">+{f.additions}</span> <span className="del">-{f.deletions}</span></span>}
        </button>
        <span className="source-file-actions">
          {group === "staged"
            ? <button type="button" className="text-button" disabled={!!busy} onClick={() => void act("unstage", [f.path])}>Unstage</button>
            : <button type="button" className="text-button" disabled={!!busy} onClick={() => void act("stage", [f.path])}>Stage</button>}
          {group !== "staged" && <button type="button" className="text-button danger" disabled={!!busy} onClick={() => void act("discard", [f.path])}>Discard</button>}
        </span>
        {open && diffView}
      </li>
    );
  };
  const group = (title: string, files: SourceFile[], kind: "staged" | "unstaged" | "untracked", all?: ReactNode) => files.length > 0 && (
    <section className="source-group" aria-label={title}>
      <h3>{title} <span className="muted">{files.length}</span>{all}</h3>
      <ul className="files source-files">{files.map((f) => fileRow(f, kind))}</ul>
    </section>
  );

  return (
    <section className="source-tab" aria-label="Source control">
      <header className="source-head">
        <div className="source-branch">
          {overview?.repo === false ? <strong>Not a Git repository</strong> : (
            <>
              <strong className="mono">{overview ? overview.branch ?? "detached HEAD" : "…"}</strong>
              {overview?.upstream && <span className="muted" title={overview.upstream.name}>{overview.upstream.ahead > 0 && `↑${overview.upstream.ahead} `}{overview.upstream.behind > 0 && `↓${overview.upstream.behind} `}{overview.upstream.ahead === 0 && overview.upstream.behind === 0 && "in sync"}</span>}
              {overview?.head && <span className="source-headline muted" title={overview.head.sha}>{overview.head.sha.slice(0, 7)} {overview.head.subject} · {ago(overview.head.when)}</span>}
            </>
          )}
        </div>
        <div className="source-root muted">
          <span className="mono" title={projectRoot}>{overview?.root ?? projectRoot}</span> on {connectionName}
          {override ? " · chosen here" : " · the chat's project"}
          <button type="button" className="text-button" onClick={() => setPicking(true)}>Change</button>
          {override && own && (own.projectRoot !== override.projectRoot || own.connectionId !== override.connectionId) && <button type="button" className="text-button" onClick={() => choose(null)}>Show the chat's project</button>}
        </div>
        <div className="source-meta muted">
          {error ? <span role="alert">Could not read the repository: {error}</span> : refreshedAt ? `live · updated ${ago(new Date(refreshedAt).toISOString())}` : "reading…"}
          <button type="button" className="text-button" onClick={() => void refresh()}>Refresh</button>
        </div>
      </header>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      {overview?.truncated && <p className="muted">Some lists were cut short: the repository has more changes than fit.</p>}
      {overview?.repo && (
        <>
          <section className="source-section" aria-label="Changes">
            <h2>Changes <span className="muted">{overview.files.length}</span></h2>
            {overview.files.length === 0 && <p className="muted">Working tree clean.</p>}
            {group("Staged", staged, "staged", staged.length > 1 && <button type="button" className="text-button" disabled={!!busy} onClick={() => void act("unstage", staged.map((f) => f.path))}>Unstage all</button>)}
            {group("Changes", unstaged, "unstaged", unstaged.length > 1 && <button type="button" className="text-button" disabled={!!busy} onClick={() => void act("stage", unstaged.map((f) => f.path))}>Stage all</button>)}
            {group("Untracked", untracked, "untracked", untracked.length > 1 && <button type="button" className="text-button" disabled={!!busy} onClick={() => void act("stage", untracked.map((f) => f.path))}>Stage all</button>)}
            <p className="muted source-note">Commits and pushes stay with the chat: ask the agent, and approve the message it proposes.</p>
          </section>
          <section className="source-section" aria-label="Worktrees">
            <h2>Worktrees <span className="muted">{overview.worktrees.length}</span></h2>
            <ul className="source-list">
              {overview.worktrees.map((w) => (
                <li key={w.path} className="mono">
                  <span className="source-wt-path" title={w.path}>{shortPath(w.path, overview.root)}</span>
                  <span className="source-wt-branch">{w.branch ?? "detached"}</span>
                  <span className="muted">{w.head}{w.main ? " · main checkout" : ""}{w.locked ? " · locked" : ""}</span>
                </li>
              ))}
            </ul>
          </section>
          <section className="source-section" aria-label="Branches">
            <h2>Branches <span className="muted">{overview.branches.length}</span>{overview.base && <span className="muted source-base"> · compared with <span className="mono">{overview.base}</span></span>}</h2>
            <ul className="source-list">
              {overview.branches.map((b) => {
                const key = `branch:${b.name}`;
                const open = shownKey === key;
                return (
                  <li key={b.name} className={`source-branch-row${agentBranch(b) ? " is-agent" : ""}${open ? " is-open" : ""}`}>
                    <button type="button" className="source-file-main" aria-expanded={open} disabled={b.name === overview.base} onClick={() => setShown(open ? null : { kind: "branch", name: b.name })}>
                      <span className="mono source-branch-name">{b.name}{b.current ? <span className="muted"> (current)</span> : null}</span>
                      <span className="source-counts">{b.ahead !== null && b.behind !== null && b.name !== overview.base ? <><span className="add">+{b.ahead}</span> <span className="del">-{b.behind}</span></> : null}</span>
                      <span className="muted source-branch-meta">{b.head} {b.subject} · {ago(b.when)}{b.worktree ? ` · ${shortPath(b.worktree, overview.root)}` : ""}</span>
                    </button>
                    {open && diffView}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      )}
      {picker}
    </section>
  );
}
