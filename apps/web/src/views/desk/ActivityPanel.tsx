import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ArtifactSummary, McpServerInfo, PluginSummary, RpcMethods, Thread, ToolCallItem, WorktreeStatus_v1 } from "@apollo/protocol";
import { useStore, type ThreadView } from "../../client/store";
import { useApp } from "../../context";
import { Icon, errorText, type IconName } from "../common";
import { extractToolDiffs, type ExtractedDiff } from "../ToolCard";
import { StatusLine } from "../StatusLine";
import { FallbackEditor, confirmFallbacks } from "../FallbackEditor";
import { ContainedEditor } from "../Contained";
import { contextUse, contextText } from "./Chin";
import { DOT_LABEL, childSessions, descendants, ownDot, strongerDot, type SessionDot } from "./sessionTree";
import type { ReviewFocus } from "./shell";
import type { ArtifactRef } from "../artifactLinks";
import type { ThreadTab } from "../TrajectoryLedger";
import { WorktreeBlock, deskProjectName, worktreeQueued } from "./Worktree";
import { InstructionsBody, instructionsValue, useInstructions } from "./Instructions";
import { DeskMenu, MenuItem } from "./Menu";

const SECTIONS_KEY = "apollo.activitySections";
type SectionId = "env" | "ctx" | "conn" | "ins";
/** Which sections are open, and whether the Session details group around them is. */
type Opened = Record<SectionId | "details", boolean>;

function savedSections(): Opened {
  const closed: Opened = { details: false, env: false, ctx: false, conn: false, ins: false };
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return { ...closed, ...(v as Partial<Opened>) };
  } catch { /* ignore */ }
  return closed;
}

/** Context at or above this percent raises a notice above Session details. */
export const CONTEXT_ALERT = 80;

function Section({ id, label, value, open, onToggle, children }: { id: SectionId; label: string; value: ReactNode; open: boolean; onToggle: (id: SectionId) => void; children: ReactNode }) {
  return (
    <section className={`dk-ps${open ? " open" : ""}`} aria-label={label} data-section={id}>
      <button type="button" className="dk-ps-head" aria-expanded={open} onClick={() => onToggle(id)}>
        <span>{label}</span>
        <Icon name="chevron" />
        <span className="dk-ps-val">{value}</span>
      </button>
      {open && <div className="dk-ps-body">{children}</div>}
    </section>
  );
}

const KV = ({ k, children, title }: { k: string; children: ReactNode; title?: string }) => (
  <div className="dk-kv" title={title}><span>{k}</span><span>{children}</span></div>
);

/** Files this session edited, newest edit last, with the edits for each. */
export function editedFiles(items: readonly { kind: string }[]): { path: string; diffs: ExtractedDiff[]; added: number; removed: number; created: boolean }[] {
  const byPath = new Map<string, { path: string; diffs: ExtractedDiff[]; added: number; removed: number; created: boolean }>();
  for (const i of items) {
    if (i.kind !== "tool_call") continue;
    const t = i as ToolCallItem;
    if (t.status !== "completed") continue;
    for (const d of extractToolDiffs(t)) {
      const f = byPath.get(d.path) ?? { path: d.path, diffs: [], added: 0, removed: 0, created: false };
      f.diffs.push(d);
      f.added += d.added;
      f.removed += d.removed;
      if (!f.diffs.slice(0, -1).length && d.oldText === "") f.created = true;
      byPath.delete(d.path);
      byPath.set(d.path, f);
    }
  }
  return [...byPath.values()];
}

const base = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;
const OUTPUTS = 6;
/** Nested sessions lists every live one plus this many of the newest, then "Show N more". */
export const NESTED_SHOWN = 5;

type Workspace = RpcMethods["thread/workspace"]["result"];
type Connectors = { mcp: McpServerInfo[]; plugins: PluginSummary[] };

/**
 * The activity panel (SPEC "Activity panel"): what the session is making comes first, Nested sessions (its agents) and
 * Outputs (artifacts and edited files). Environment, Context, Instructions and Connectors sit in one Session details
 * group, collapsed until the owner opens it; a worktree conflict, a failing connector or a nearly full context raises a
 * one-line notice above it that opens the group at that section. The work views (terminal, changes, artifacts, agents,
 * trajectory, source control, Redzone) are one Views menu in the header. What is open is remembered.
 */
export function ActivityPanel({ view, branch, onReview, review, onArtifact, artifacts, tab, onTab, redzone, terminal, onClose, chat = false, worktreeFocus = 0, contextFocus = 0 }: {
  view: ThreadView;
  /** Bumped to open Environment and bring the Worktree block into view (the delete guard, the session menu). */
  worktreeFocus?: number;
  /** Bumped to open Context (the composer's context ring opened the panel). */
  contextFocus?: number;
  /** A Chat-side session keeps its simpler set: no request details, fallbacks or containment. */
  chat?: boolean;
  /** The project's branch, from the shell's Git overview. */
  branch: string | null;
  onReview: ((focus: ReviewFocus | null) => void) | null;
  review: boolean;
  onArtifact: ((ref: ArtifactRef | null) => void) | null;
  artifacts: ArtifactSummary[] | null;
  tab: ThreadTab;
  /** Work tabs; null on a Chat thread, which has none. */
  onTab: ((t: ThreadTab) => void) | null;
  redzone: boolean;
  terminal: { open: boolean; toggle: () => void } | null;
  onClose: () => void;
}) {
  const { call, store, openThread, openSettings } = useApp();
  const thread = view.thread;
  const threads = useStore(store, (s) => s.threads);
  const models = useStore(store, (s) => s.models);
  const connections = useStore(store, (s) => s.connections);
  const activity = useStore(store, (s) => s.activity);
  const connState = useStore(store, (s) => s.connState);
  const [open, setOpen] = useState(savedSections);
  const remember = (next: Opened) => { try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(next)); } catch { /* ignore */ } return next; };
  const toggle = (id: SectionId | "details") => setOpen((o) => remember({ ...o, [id]: !o[id] }));
  const panel = useRef<HTMLElement>(null);
  // Opening the group at one section: a notice (remembered, the owner chose it) or a focus request (not remembered).
  const [jump, setJump] = useState<{ id: SectionId; n: number } | null>(null);
  const reveal = (id: SectionId, keep: boolean) => {
    setOpen((o) => (o.details && o[id] ? o : keep ? remember({ ...o, details: true, [id]: true }) : { ...o, details: true, [id]: true }));
    setJump((j) => ({ id, n: (j?.n ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!jump) return;
    const head = panel.current?.querySelector<HTMLElement>(`[data-section="${jump.id}"] .dk-ps-head`);
    head?.scrollIntoView?.({ block: "nearest" });
    head?.focus();
  }, [jump]);
  useEffect(() => {
    if (!worktreeFocus) return;
    setOpen((o) => (o.details && o.env ? o : { ...o, details: true, env: true }));
  }, [worktreeFocus]);
  useEffect(() => { if (contextFocus) reveal("ctx", false); }, [contextFocus]);
  const conn = connections.find((c) => c.id === thread.connectionId);
  const project = deskProjectName(thread);

  // Worktree and branch details: read once per session and each ended turn, never polled.
  const ended = view.turns.filter((t) => t.endedAt !== null).length;
  const [ws, setWs] = useState<Workspace | null>(null);
  useEffect(() => {
    if (!thread.projectRoot || connState !== "open") return setWs(null);
    let live = true;
    call("thread/workspace", { threadId: thread.id }).then((r) => { if (live) setWs(r && "branch" in r ? r : null); }, () => { if (live) setWs(null); });
    return () => { live = false; };
  }, [call, thread.id, thread.projectRoot, ended, connState]);

  // The session worktree's status, for the conflict notice. The open Worktree block reads it itself and reports each
  // read; while it is closed the panel reads it once per session and each ended turn, in the same queue.
  const wid = chat ? null : thread.worktree_v1?.id ?? null;
  const appliedTree = thread.worktree_v1?.applied?.resultTree ?? null;
  const [wt, setWt] = useState<WorktreeStatus_v1 | null>(null);
  const blockOpen = useRef(false);
  blockOpen.current = !!wid && open.details && open.env;
  useEffect(() => {
    if (!wid || connState !== "open") return setWt(null);
    if (blockOpen.current) return;
    let live = true;
    worktreeQueued(thread.id, () => call("thread/worktree/status", { threadId: thread.id })).then(
      (s) => { if (live) setWt(s && typeof s.files === "number" ? s : null); },
      () => { if (live) setWt(null); },
    );
    return () => { live = false; };
  }, [call, thread.id, wid, appliedTree, ended, connState]);

  const [connectors, setConnectors] = useState<Connectors | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [connTry, setConnTry] = useState(0);
  useEffect(() => {
    if (connState !== "open") return;
    let live = true;
    setConnError(null);
    call("settings/get", {}).then(
      (r) => { if (live) setConnectors({ mcp: r.mcpServers ?? [], plugins: r.plugins ?? [] }); },
      (e: unknown) => { if (live) setConnError(errorText(e)); },
    );
    return () => { live = false; };
  }, [call, connState, connTry]);
  // Owner decision, 11 Dec 2026: what the owner added, plus any plugin that is failing. MCP servers are always the
  // owner's own; a plugin's `origin_v1` says whether the owner added it (one switched off stays, marked Off). Settings →
  // Plugins lists every one.
  const plugins = connectors ? connectors.plugins.filter((p) => shownConnector(p)) : [];
  const hidden = connectors ? connectors.plugins.length - plugins.length : 0;
  const knowsOrigin = !!connectors && connectors.plugins.every((p) => p.origin_v1);
  const ready = connectors ? connectors.mcp.filter((m) => m.state === "ready").length + plugins.filter((p) => p.state === "active").length : 0;
  const failing = connectors ? [...connectors.mcp.filter((m) => m.state === "error").map((m) => m.name), ...plugins.filter((p) => p.state === "error").map((p) => p.title ?? p.id)] : [];
  const broken = failing.length;

  const use = contextUse(thread, view.items, models);
  const pctText = use.pct === null ? "—" : `${use.estimate ? "~" : ""}${Math.round(use.pct)}%`;
  const busy = thread.status === "running" || thread.status === "waiting_approval";
  const [compact, setCompact] = useState<"ask" | "busy" | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);

  const tree = childSessions(Object.values(threads).map((v) => v.thread));
  const kids = tree.get(thread.id) ?? [];
  const unseen = useMemo(() => new Map(Object.values(activity).filter((a) => a.status !== null && a.replySeq > a.readSeq).map((a) => [a.threadId, a.status!])), [activity]);
  const waitingView = (id: string) => !!threads[id]?.pendingQuestions.length || !!threads[id]?.pendingApprovals.length;
  /** An agent's dot: its own state, raised by any agent under it that is running or waiting on the owner. */
  const kidDot = (k: Thread): SessionDot => descendants(k.id, tree).reduce<SessionDot>(
    (dot, d) => strongerDot(dot, d.status === "waiting_approval" || waitingView(d.id) ? "needs" : d.status === "running" ? "running" : null),
    ownDot(k, unseen, waitingView(k.id)));
  // Every live agent (running, waiting, failed or finished unseen) plus the newest few; the rest behind "Show N more".
  const [allKids, setAllKids] = useState(false);
  const nestedRows = kids.map((k, i) => ({ k, dot: kidDot(k), i }));
  const nestedCapped = nestedRows.filter(({ dot, i }) => dot || i < NESTED_SHOWN);
  const nestedExtra = nestedRows.length - nestedCapped.length;
  const nested = allKids ? nestedRows : nestedCapped;
  const files = useMemo(() => editedFiles(view.items).reverse(), [view.items]);
  // Instruction files: read when the section opens and when a turn ends (an edit may have changed one), never polled.
  const ins = useInstructions(thread, !chat && connState === "open", `${ended}:${open.details && open.ins}`);
  const [more, setMore] = useState(false);
  type Out = { key: string; icon: IconName; label: string; title: string; open: () => void; meta?: ReactNode };
  const outputs: Out[] = [
    ...(artifacts ?? []).map((a): Out => ({ key: `a:${a.id}`, icon: "stack", label: a.title, title: `Open ${a.title}`, open: () => onArtifact?.({ id: a.id }) })),
    ...files.map((f): Out => ({
      key: `f:${f.path}`, icon: "file", label: base(f.path), title: f.path,
      open: () => onReview?.({ path: f.path, diffs: f.diffs }),
      meta: f.created ? <span className="dk-fnote">new</span> : <><span className="add">+{f.added}</span><span className="del">−{f.removed}</span></>,
    })),
  ];
  const shown = more ? outputs : outputs.slice(0, OUTPUTS);

  // Anything urgent stays above the collapsed group, one line each, and opens the group at its section.
  type Notice = { id: SectionId; text: string; tone: "warn" | "error" };
  const notices: Notice[] = [];
  if (wt?.blocked.length) notices.push({ id: "env", tone: "warn", text: `Worktree can't apply: ${wt.blocked[0]}` });
  else if (wt?.conflicts.length) notices.push({ id: "env", tone: "warn", text: `Worktree conflict: ${wt.conflicts.length === 1 ? `${base(wt.conflicts[0]!)} also changed` : `${wt.conflicts.length} files also changed`} in your checkout` });
  if (use.pct !== null && use.pct >= CONTEXT_ALERT) notices.push({ id: "ctx", tone: "warn", text: `Context ${pctText} full` });
  if (broken) notices.push({ id: "conn", tone: "error", text: broken === 1 ? `Connector failed: ${failing[0]}` : `${broken} connectors failed` });

  const tabItem = (id: ThreadTab, label: string, icon: IconName, title: string, close: () => void) => onTab && (
    <MenuItem key={id} role="menuitemcheckbox" checked={tab === id} icon={<Icon name={icon} />} label={label} title={title}
      right={tab === id ? <span className="dk-fnote">Open</span> : undefined} onSelect={() => { close(); onTab(tab === id ? "chat" : id); }} />
  );
  const hasViews = !!(terminal || onReview || onTab || (onArtifact && (artifacts?.length ?? 0) > 0));

  return (
    <aside className="dk-panel" aria-label="Activity" ref={panel}>
      <div className="dk-panel-head">
        <span>Activity</span>
        <span className="dk-panel-tools">
          {hasViews && (
            <DeskMenu label="Views" placement="down" align="end" width={232} triggerClass="dk-views-btn" triggerTitle="Open a view: terminal, changes, agents, trajectory…"
              trigger={<>Views<Icon name="chevron-down" /></>}>
              {(close) => <>
                {terminal && <MenuItem role="menuitemcheckbox" checked={terminal.open} icon={<Icon name="terminal" />} label="Terminal" title="Toggle the terminal drawer (Ctrl+J)"
                  right={<kbd>Ctrl J</kbd>} onSelect={() => { close(); terminal.toggle(); }} />}
                {onReview && <MenuItem role="menuitemcheckbox" checked={review} icon={<Icon name="changes" />} label="Changes" title="Git changes in this project"
                  right={review ? <span className="dk-fnote">Open</span> : undefined} onSelect={() => { close(); onReview(null); }} />}
                {onArtifact && (artifacts?.length ?? 0) > 0 && <MenuItem icon={<Icon name="stack" />} label="Artifacts" title="Pages this session's agents published"
                  right={<span className="dk-fnote">{artifacts!.length}</span>} onSelect={() => { close(); onArtifact(null); }} />}
                {tabItem("subagents", "Agents", "branch", "Every agent this session started", close)}
                {tabItem("trajectory", "Trajectory", "usage", "Every model request and tool call, with timings", close)}
                {tabItem("source", "Source control", "changes", "Branches, commits and staging", close)}
                {redzone && tabItem("redzone", "Redzone", "pulse", "A live view of the agents' work", close)}
              </>}
            </DeskMenu>
          )}
          <button type="button" className="dk-ib sm" aria-label="Hide the activity panel" title="Hide the activity panel" onClick={onClose}><Icon name="close" /></button>
        </span>
      </div>
      {notices.length > 0 && (
        <div className="dk-notices" role="group" aria-label="Needs attention">
          {notices.map((n) => (
            <button key={n.id} type="button" className={`dk-notice ${n.tone}`} title={`${n.text}. Open ${SECTION_LABEL[n.id]}`} onClick={() => reveal(n.id, true)}>
              <Icon name="alert" /><span className="t">{n.text}</span><Icon name="chevron" />
            </button>
          ))}
        </div>
      )}
      {kids.length > 0 && (
        <section className="dk-panel-group" aria-label="Nested sessions">
          <h4>Nested sessions</h4>
          {nested.map(({ k, dot }) => (
            <button key={k.id} type="button" className={`dk-out${dot ? " live" : ""}`} title={`Open ${k.title || "Untitled"}`} onClick={() => openThread?.(k.id)}>
              <Icon name="branch" /><span className="t">{k.title || "Untitled"}</span>
              {dot && <span className={`session-dot ${dot}`} role="img" aria-label={DOT_LABEL[dot]} />}
            </button>
          ))}
          {nestedExtra > 0 && (
            <button type="button" className="dk-more" aria-expanded={allKids} onClick={() => setAllKids(!allKids)}>{allKids ? "Show less" : `Show ${nestedExtra} more`}</button>
          )}
        </section>
      )}
      {outputs.length > 0 && (
        <section className="dk-panel-group" aria-label="Outputs">
          <h4>Outputs</h4>
          {shown.map((o) => (
            <button key={o.key} type="button" className="dk-out" title={o.title} disabled={o.key.startsWith("f:") ? !onReview : !onArtifact} onClick={o.open}>
              <Icon name={o.icon} /><span className="t">{o.label}</span>{o.meta && <span className="dk-out-meta">{o.meta}</span>}
            </button>
          ))}
          {outputs.length > OUTPUTS && (
            <button type="button" className="dk-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Show less" : `Show more (${outputs.length - OUTPUTS})`}</button>
          )}
        </section>
      )}
      {kids.length === 0 && outputs.length === 0 && <p className="dk-empty dk-quiet">Agents and outputs from this session show up here.</p>}
      <section className={`dk-details${open.details ? " open" : ""}`} aria-label="Session details">
        <button type="button" className="dk-details-head" aria-expanded={open.details} onClick={() => toggle("details")}>
          <span>Session details</span>
          <Icon name="chevron" />
        </button>
        {open.details && <>
          <Section id="env" label="Environment" value={project ?? conn?.name ?? "Unknown computer"} open={open.env} onToggle={toggle}>
            <KV k="Computer">{conn ? conn.name : `${thread.connectionId} (not connected)`}</KV>
            <KV k="Folder" title={thread.projectRoot ?? undefined}>{thread.projectRoot ?? "No folder"}</KV>
            {/* A worktree session's branch is in its Worktree block below. */}
            {!thread.worktree_v1 && (ws?.branch ?? branch) && <KV k="Branch">{ws?.branch ?? branch}</KV>}
            {ws && !thread.worktree_v1 && <KV k="Worktree" title={ws.repositoryRoot ? `Repository: ${ws.repositoryRoot}` : undefined}>{ws.worktreePath ?? "Main checkout"}</KV>}
            {ws?.pr && <KV k="Pull request"><a href={ws.pr} target="_blank" rel="noreferrer">{/\/pull\/(\d+)/.exec(ws.pr)?.[1] ? `#${/\/pull\/(\d+)/.exec(ws.pr)![1]}` : "Open"}</a></KV>}
            {!chat && <WorktreeBlock key={thread.id} thread={thread} ended={ended} onReview={onReview} edited={files} focus={worktreeFocus} onStatus={setWt} />}
          </Section>
          <Section id="ctx" label="Context" open={open.ctx} onToggle={toggle}
            value={<>{pctText}<span className="dk-meter" aria-hidden="true"><i style={{ width: `${Math.round(use.pct ?? 0)}%` }} /></span></>}>
            <KV k="Used">{contextText(use)}</KV>
            {compact === "ask" ? (
              <div className="dk-confirm" role="group" aria-label="Compact now">
                <span>Summarize older context? This uses model tokens. Your full chat stays visible.</span>
                <span>
                  <button type="button" className="dk-btn" onClick={() => {
                    setCompact("busy");
                    setCompactError(null);
                    call("thread/compact", { threadId: thread.id }).then(() => setCompact(null), (e: unknown) => { setCompact(null); setCompactError(`Compact failed: ${errorText(e)}`); });
                  }}>Compact</button>
                  <button type="button" className="dk-btn quiet" onClick={() => setCompact(null)}>Cancel</button>
                </span>
              </div>
            ) : (
              <button type="button" className="dk-btn" disabled={busy || compact === "busy"} title={busy ? "Available when the run ends" : "Summarize older context to free the window"} onClick={() => setCompact("ask")}>
                {compact === "busy" ? "Compacting…" : "Compact now"}
              </button>
            )}
            {compactError && <p className="error" role="alert">{compactError}</p>}
            {!chat && <StatusLine thread={thread} panel>
              <FallbackEditor primary={thread.model} value={thread.fallbackChain_v1 ?? []} busy={busy} save={async (fallbackChain_v1) => { const result = await call("thread/update", { threadId: thread.id, fallbackChain_v1 }); confirmFallbacks(result.thread?.fallbackChain_v1, fallbackChain_v1); }} />
              {thread.lineageKind !== "subagent" && <ContainedEditor thread={thread} busy={busy} />}
            </StatusLine>}
          </Section>
          {!chat && (
            <Section id="ins" label="Instructions" value={instructionsValue(ins.list, ins.error)} open={open.ins} onToggle={toggle}>
              <InstructionsBody thread={thread} list={ins.list} error={ins.error} reload={ins.reload} />
            </Section>
          )}
          <Section id="conn" label="Connectors" open={open.conn} onToggle={toggle}
            value={connError ? "Unavailable" : !connectors ? "…" : broken ? `${ready} connected · ${broken} failed` : `${ready} connected`}>
            {connError && <p className="error" role="alert">Couldn't read connectors: {connError} <button type="button" className="text-button" onClick={() => setConnTry((n) => n + 1)}>Retry</button></p>}
            {connectors && connectors.mcp.length + plugins.length === 0 && <p className="dk-empty">No MCP servers or plugins you added.</p>}
            {connectors?.mcp.map((m) => (
              <div key={`m:${m.name}`} className="dk-kv" title={m.error ?? `${m.transport} MCP server`}>
                <span>{m.name}</span>
                <span className={`dk-okdot ${m.state}`} role="img" aria-label={m.state === "ready" ? "Connected" : m.state === "error" ? `Failed: ${m.error ?? "error"}` : "Off"} />
              </div>
            ))}
            {plugins.map((p) => (
              <div key={`p:${p.id}`} className="dk-kv" title={p.error ?? `Plugin ${p.id} ${p.version}`}>
                <span>{p.title ?? p.id}</span>
                {p.state === "disabled"
                  ? <span className="dk-conn-off" role="img" aria-label="Off">Off<span className="dk-okdot disabled" /></span>
                  : <span className={`dk-okdot ${p.state === "active" ? "ready" : p.state}`} role="img" aria-label={p.state === "active" ? "Active" : `Failed: ${p.error ?? "error"}`} />}
              </div>
            ))}
            {hidden > 0 && (
              <p className="dk-empty">
                {knowsOrigin ? `${hidden} plugin${hidden === 1 ? "" : "s"} that come${hidden === 1 ? "s" : ""} with Apollo not shown.` : `${hidden} built-in or switched-off plugin${hidden === 1 ? "" : "s"} not shown.`}{" "}
                <button type="button" className="text-button" onClick={() => openSettings("plugins")}>All plugins</button>
              </p>
            )}
          </Section>
        </>}
      </section>
    </aside>
  );
}

const SECTION_LABEL: Record<SectionId, string> = { env: "Environment", ctx: "Context", conn: "Connectors", ins: "Instructions" };

/**
 * Connectors lists a failing plugin and every plugin the owner added (`origin_v1: "owner"`, on or off). An older core
 * without `origin_v1`: a running plugin not built into the core, the closest signal it gives.
 */
export const shownConnector = (p: Pick<PluginSummary, "builtin" | "state" | "origin_v1">): boolean =>
  p.state === "error" || (p.origin_v1 ? p.origin_v1 === "owner" : p.state === "active" && !p.builtin);

/** For tests and the panel's own header: whether a thread has anything nested. */
export const hasNested = (all: Iterable<Thread>, id: string) => (childSessions(all).get(id)?.length ?? 0) > 0;
