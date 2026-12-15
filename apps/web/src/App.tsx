import { AgentHeader, isAgentThread } from "./views/AgentView";
import { ErrorBoundary } from "./views/ErrorBoundary";
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { threadSurface, type EventEnvelope, type RpcMethodName, type Thread, type ThreadId, type ThreadSurface, type UserMessageItem } from "@apollo/protocol";
import { RpcClient, RpcError, type Call, type ConnState, type Params } from "./client/rpc";
import { desktopNotification } from "./client/notifications";
import { Store, useStore } from "./client/store";
import { loadModelsCatalog, retryWhileEmpty } from "./client/models";
import { openParams } from "./client/history";
import { refreshCommandJobs } from "./client/commandJobs";
import { AppContext, useApp, type AppApi } from "./context";
import { DEEP_LINK_PREFIX, loadSettings, needsSignIn, accountBuild, ownerSignIn, signInLabel, signInOffer, signInStatus, clientInfo, type CoreSettings, type SignInOffer, type SignInState } from "./settings";
import { DownloadProject, Icon, StatusDot, errorText, shortHostName } from "./views/common";
import { Composer, editInComposer, registerProviderGroups } from "./views/Composer";
import { ActivityPanel } from "./views/desk/ActivityPanel";
import { DeskContext, type DeskShell, type ReviewFocus } from "./views/desk/shell";
import { PERMISSION_MODES, permissionModeOf, permissionPatch } from "./views/desk/modes";
import { retentionLockText } from "./views/retention";
import { ConnectionsPanel } from "./views/ConnectionsPanel";
import { ConnBanner } from "./views/CoreUnresponsive";
import { WindowControls } from "./views/WindowControls";
import { setCatalog } from "./views/providerAuth";
import { loadLogos } from "./views/providerMarks";
import { NewChat } from "./views/NewChat";
import { Palette, type Command } from "./views/Palette";
import { sortPins } from "./views/desk/pins";
import { ProjectBrowser } from "./views/ProjectBrowser";
import { ReviewPane } from "./views/ReviewPane";
import { ARTIFACTS_DEFAULT, ARTIFACTS_LAYOUT_KEY, ARTIFACTS_WIDTH_KEY, ArtifactsHandle, ArtifactsPane, clampArtifacts, useArtifacts, type ArtifactsLayout } from "./views/Artifacts";
import { OPEN_ARTIFACT_EVENT, type ArtifactRef } from "./views/artifactLinks";
import { SourceControlTab } from "./views/SourceControl";
import { PendingApprovals } from "./views/ApprovalCard";
import { PendingQuestions } from "./views/QuestionCard";
import { AgentsButton, SubagentsTab } from "./views/RunPanels";
import { RedzoneTab } from "./views/Redzone";
import { RAIL_DEFAULT, RAIL_WIDTH_KEY, RailHandle, SessionRail, clampRail, type RailLink, type Unseen } from "./views/SessionRail";
import { RAIL_SURFACE_KEY, isSurface, railSurfaceOf } from "./views/surface";
import { CHAT_WIDTHS, CHAT_WIDTH_DEFAULT, CHAT_WIDTH_KEY, type ChatWidth } from "./views/chatWidth";
import { Settings, type SettingsSection } from "./views/Settings";
import { UsageDialog } from "./views/Usage";
import { TAB_BAR_KEY, TAB_BAR_LABELS, Tabs, isTabBarMode, shouldShowTabs, stepTab, tabAt, usePersisted, type TabBarMode } from "./views/Tabs";
import { DENSITIES, Trajectory, type Density } from "./views/Trajectory";
import { GoalBar } from "./views/GoalBar";
import { UpdateFlowContext, UpdatePill } from "./views/Updates";
import { UpdateFlow, readCoreStatus } from "./client/updates";
import { clearReloadState, hasUnsentText, persistForReload, takeRestoredNewChat } from "./views/drafts";
import { BLANK as BLANK_NEW_CHAT } from "./views/NewChat";
import { TrajectoryLedger, WorkSubbar, isWorkTab, useThreadTab, useWorkSubTab, type ThreadTab } from "./views/TrajectoryLedger";
import { TERMINAL_DEFAULT, TERMINAL_HEIGHT_KEY, TerminalDrawer, clampTerminal } from "./views/TerminalPanel";
import { rescueUrlFor } from "./client/rescue";
import { OPEN_WORKTREE_EVENT, deskProjectName, openWorktreeBlock } from "./views/desk/Worktree";
import { RewindBanner, RewindsDialog } from "./views/desk/Rewind";

type Overlay = "settings" | "usage" | "connections" | "palette" | null;

const CONN_LABEL: Record<ConnState, string> = {
  connecting: "Connecting…",
  open: "Connected",
  closed: "Disconnected",
  unauthorized: "Unauthorized",
};
const CONN_BANNER: Partial<Record<ConnState, string>> = {
  connecting: "Connecting to Apollo…",
  closed: "Disconnected from Apollo. Reconnecting; your chats are safe on the server.",
  unauthorized: "Apollo refused this client's credentials.",
};

const DENSITY_LABEL: Record<Density, string> = { normal: "Normal", thinking: "Thinking", verbose: "Verbose" };
const DENSITY_DETAIL: Record<Density, string> = {
  normal: "Replies, with tool calls folded",
  thinking: "Adds the model's thinking",
  verbose: "Every tool call opened",
};
const NARROW = "(max-width: 700px)";

function logError(what: string) {
  return (e: unknown) => console.error(`[apollo:web] ${what}:`, e);
}

/** Module-level so the transcript's memoized rows keep one callback identity. */
const editMessage = (item: UserMessageItem) => editInComposer(item.threadId, item.text, item.attachments ?? []);

/** The chat's title opens its menu: rename, find, pin, views, transcript view, fork, summarize and delete. */
export function ThreadMenu({ thread, chat = false, density, onDensity, onFind, onOpen, threadTab, onTab, redzone, context }: {
  thread: Thread;
  /** The project (and branch) after the title, before the … button, as Codex lays out its thread header. */
  context?: ReactNode;
  chat?: boolean;
  density: Density;
  onDensity: (d: Density) => void;
  onFind: () => void;
  onOpen: (id: ThreadId) => void;
  threadTab?: ThreadTab;
  onTab?: (t: ThreadTab) => void;
  redzone?: boolean;
}) {
  const { call } = useApp();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"compact" | "delete" | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [rewinds, setRewinds] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A delete the core refused because the session's worktree holds unapplied work: the reason, and the way to that work.
  const [guard, setGuard] = useState<string | null>(null);
  // Enter/Escape and the blur that follows must settle the rename exactly once.
  const settled = useRef(false);
  const running = thread.status === "running" || thread.status === "waiting_approval";
  const contained = thread.contained_v1?.on === true;
  // A contained chat's history is kept: Delete explains until when instead of asking to confirm.
  const deleteLock = retentionLockText(thread);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => { setOpen(false); setConfirm(null); trigger.current?.focus(); };
  const worktreeWhy = chat ? null : contained ? "This chat is contained: it keeps its project folder" : !thread.projectRoot ? "Choose a project folder first" : running ? "Available when the run ends" : null;
  const remove = async () => {
    setBusy(true);
    setError(null);
    setGuard(null);
    try {
      await call("thread/delete", { threadId: thread.id });
      setOpen(false);
      setConfirm(null);
    } catch (e) {
      // The worktree guard: say why, and offer the Worktree block, instead of a bare failure.
      if (thread.worktree_v1) { setGuard(errorText(e)); setConfirm(null); setOpen(false); }
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setOpen(false);
      setConfirm(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const finish = (value: string | null) => {
    if (settled.current) return;
    settled.current = true;
    setDraft(null);
    const next = value?.trim();
    if (!next || next === thread.title) return;
    call("thread/update", { threadId: thread.id, title: next }).catch((e: unknown) => setError(`Rename failed: ${errorText(e)}`));
  };
  // Arrow keys walk the menu items; Escape closes it back onto the title.
  const keys = (e: ReactKeyboardEvent) => {
    // Window Escape stops the run; closing the menu must not.
    if (e.key === "Escape") { e.preventDefault(); return close(); }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className="thread-menu" ref={root}>
      {draft === null ? (
        <h1>
          <button ref={trigger} className="thread-title" aria-haspopup="menu" aria-expanded={open} title="Chat menu" onClick={() => { if (open) return close(); setError(null); setOpen(true); }}>
            <span className="thread-title-text">{thread.title || "Untitled"}</span>
          </button>
        </h1>
      ) : (
        <input
          className="thread-title-edit"
          aria-label="Chat title"
          autoFocus
          value={draft}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => finish(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== "Escape") return;
            e.preventDefault();
            finish(e.key === "Enter" ? e.currentTarget.value : null);
          }}
        />
      )}
      {draft === null && context}
      {draft === null && (
        <button type="button" className="icon-button thread-more" aria-label="More for this chat" aria-haspopup="menu" aria-expanded={open} title="Rename, pin, fork, delete…" onClick={() => { if (open) return close(); setError(null); setOpen(true); }}>
          <Icon name="more" />
        </button>
      )}
      {error && <span className="thread-context error" role="alert">{error}</span>}
      {guard && (
        <div className="menu dk2-guard" role="alertdialog" aria-label="Not deleted">
          <p className="error">{guard}</p>
          <span className="menu-confirm-actions">
            <button onClick={() => { setGuard(null); openWorktreeBlock(thread.id); }}>Open the Worktree block</button>
            <button onClick={() => setGuard(null)}>Close</button>
          </span>
        </div>
      )}
      {open && (
        <div className="menu" role="menu" aria-label="Chat" onKeyDown={keys}>
          <button role="menuitem" onClick={() => { settled.current = false; setOpen(false); setDraft(thread.title); }}>
            <Icon name="edit" />Rename
          </button>
          <button role="menuitem" onClick={() => { setOpen(false); onFind(); }}>
            <Icon name="search" />Find in chat<kbd>Ctrl F</kbd>
          </button>
          <button role="menuitem" disabled={busy} onClick={() => void act(() => call("thread/update", { threadId: thread.id, pinned: !thread.pinned }))}>
            <Icon name="pin" />{thread.pinned ? "Unpin" : "Pin"}
          </button>
          {chat ? (
            <button role="menuitem" disabled={busy || running || contained} title={contained ? "This chat is contained: turn containment off to move it" : running ? "Available when the run ends" : "Move this chat to the Work side"} onClick={() => { setOpen(false); setChoosing(true); }}>
              <Icon name="folder" />Move to Work…
            </button>
          ) : (
            <button role="menuitem" disabled={busy || running || contained} title={contained ? "This chat is contained: turn containment off to change its project" : running ? "Available when the run ends" : thread.projectRoot ?? "Work in a project folder"} onClick={() => { setOpen(false); setChoosing(true); }}>
              <Icon name="folder" />{thread.projectRoot ? "Change project…" : "Choose a project…"}
            </button>
          )}
          {chat ? (
            <>
              <div className="menu-label" role="presentation">Permission mode</div>
              {PERMISSION_MODES.map((m) => (
                <button key={m.id} role="menuitemradio" aria-checked={m.id === permissionModeOf(thread)} disabled={busy} title={m.more} onClick={() => void act(() => call("thread/update", { threadId: thread.id, ...permissionPatch(m.id, thread) }))}>
                  <Icon name="check" />
                  <span>{m.label}<small>{m.detail}</small></span>
                </button>
              ))}
            </>
          ) : (
            <>
              {onTab && (
                <>
                  <div className="menu-label" role="presentation">View</div>
                  {([
                    ["chat", "Thread"],
                    ["subagents", "Subagents"],
                    ["trajectory", "Trajectory"],
                    ...(redzone ? [["redzone", "Redzone"] as const] : []),
                    ["source", "Source control"],
                  ] as readonly (readonly [ThreadTab, string])[]).map(([id, label]) => (
                    <button key={id} role="menuitemradio" aria-checked={threadTab === id} onClick={() => { onTab(id); setOpen(false); }}>
                      <Icon name="check" />
                      <span>{label}</span>
                    </button>
                  ))}
                  <div className="menu-sep" role="separator" />
                </>
              )}
              <div className="menu-label" role="presentation">Transcript view<kbd>Ctrl O</kbd></div>
              {DENSITIES.map((d) => (
                <button key={d} role="menuitemradio" aria-checked={d === density} onClick={() => onDensity(d)}>
                  <Icon name="check" />
                  <span>{DENSITY_LABEL[d]}<small>{DENSITY_DETAIL[d]}</small></span>
                </button>
              ))}
            </>
          )}
          <div className="menu-sep" role="separator" />
          <button role="menuitem" disabled={busy || running} onClick={() => void act(async () => { const { thread: fork } = await call("thread/fork", { threadId: thread.id }); onOpen(fork.id); })}>
            <Icon name="new" />Fork chat
          </button>
          {!chat && (thread.worktree_v1 ? (
            <button role="menuitem" title={thread.worktree_v1.worktree} onClick={() => { setOpen(false); openWorktreeBlock(thread.id); }}>
              <Icon name="branch" />Worktree: {thread.worktree_v1.branch}
            </button>
          ) : (
            <button role="menuitem" disabled={busy || !!worktreeWhy} title={worktreeWhy ?? "Move this session into its own Git worktree on a new branch; your checkout stays as it is"}
              onClick={() => void act(async () => { await call("thread/worktree/create", { threadId: thread.id }); openWorktreeBlock(thread.id); })}>
              <Icon name="branch" />{busy ? "Making a worktree…" : "Work in a worktree"}
            </button>
          ))}
          <button role="menuitem" onClick={() => { setOpen(false); setRewinds(true); }}>
            <Icon name="revert" />Rewinds…
          </button>
          {confirm === "compact" ? (
            <div className="menu-confirm">
              <span>Summarize older context? This uses model tokens. Your full chat stays visible.</span>
              <span className="menu-confirm-actions">
                <button disabled={busy} onClick={() => void act(() => call("thread/compact", { threadId: thread.id }))}>Summarize</button>
                <button disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
              </span>
            </div>
          ) : (
            <button role="menuitem" disabled={busy || running} onClick={() => setConfirm("compact")}>
              <Icon name="retry" />Summarize context…
            </button>
          )}
          {confirm === "delete" ? (
            <div className="menu-confirm">
              <span>Delete “{thread.title || "Untitled"}”? It leaves your chat list on every device, and there is no undo.</span>
              <span className="menu-confirm-actions">
                <button className="danger" disabled={busy} onClick={() => void remove()}>Delete</button>
                <button disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
              </span>
            </div>
          ) : (
            <button role="menuitem" className="danger" disabled={busy} title={deleteLock ?? undefined} onClick={() => { if (deleteLock) setError(deleteLock); else setConfirm("delete"); }}>
              <Icon name="trash" />Delete chat…
            </button>
          )}
          {error && <small role="alert" className="error">{error}</small>}
        </div>
      )}
      {rewinds && <RewindsDialog thread={thread} onClose={() => setRewinds(false)} onOpen={onOpen} />}
      {choosing && (
        <ProjectBrowser
          connectionId={thread.connectionId}
          start={chat ? null : thread.projectRoot}
          title={chat ? "Move this chat to Work" : "Project for this chat"}
          allowNone={chat ? true : !!thread.projectRoot}
          note={chat
            ? "Pick a project folder for this chat. It moves to the Work side with its history; this can't be undone."
            : "Apollo works in this folder from the next message; the history stays as it is. Approvals allowed for this chat are cleared."}
          onChoose={async (p) => {
            await call("thread/update", {
              threadId: thread.id,
              ...(chat ? { surface_v1: "work" as const } : {}),
              connectionId: p?.connectionId ?? thread.connectionId,
              projectRoot: p?.path ?? null,
            });
            setChoosing(false);
          }}
          onClose={() => setChoosing(false)}
        />
      )}
    </div>
  );
}

/** Calls that mean you used a chat, so it earns a tab. Opening or reading one doesn't. */
const TAB_ACTIONS = new Set<string>([
  "thread/prompt", "thread/queue/add", "thread/queue/steer", "thread/queue/remove", "thread/abort", "thread/btw",
  "thread/compact", "thread/goal", "thread/autoresearch", "approval/resolve", "plan/resolve", "question/resolve",
]);

export function App() {
  const [store] = useState(() => new Store());
  const clientRef = useRef<RpcClient | null>(null);
  const [settings, setSettings] = useState<CoreSettings | null>(null);
  const [updateFlow, setUpdateFlow] = useState<UpdateFlow | null>(null);
  const [savedTabs, setTabs] = usePersisted<ThreadId[]>("apollo.tabs", []);
  const [activeId, setActiveId] = usePersisted<ThreadId | null>("apollo.activeTab", null);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>();
  const [draftKey, setDraftKey] = useState(0);
  const [authError, setAuthError] = useState<string | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [railHidden, setRailHidden] = usePersisted("apollo.railHidden", false);
  const [rawRailSurface, setRailSurface] = usePersisted<ThreadSurface>(RAIL_SURFACE_KEY, "work");
  const railSurface: ThreadSurface = isSurface(rawRailSurface) ? rawRailSurface : "work";
  const [railWidth, setRailWidth] = usePersisted(RAIL_WIDTH_KEY, RAIL_DEFAULT);
  const [artifactsWidth, setArtifactsWidth] = usePersisted(ARTIFACTS_WIDTH_KEY, ARTIFACTS_DEFAULT);
  const [rawArtifactsLayout, setArtifactsLayout] = usePersisted<ArtifactsLayout>(ARTIFACTS_LAYOUT_KEY, "stage");
  const artifactsLayout: ArtifactsLayout = rawArtifactsLayout === "dock" ? "dock" : "stage";
  const [rawTabBarMode, setTabBarMode] = usePersisted<TabBarMode>(TAB_BAR_KEY, "auto");
  const tabBarMode: TabBarMode = isTabBarMode(rawTabBarMode) ? rawTabBarMode : "auto";
  const [chatWidth] = usePersisted<ChatWidth>(CHAT_WIDTH_KEY, CHAT_WIDTH_DEFAULT);
  const [densities, setDensities] = usePersisted<Record<ThreadId, Density>>("apollo.density", {});
  const [tabExpanded, setTabExpanded] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalHeight, setTerminalHeight] = usePersisted(TERMINAL_HEIGHT_KEY, TERMINAL_DEFAULT);
  /** The Artifacts pane, with what a card or link asked to open (null: the newest). */
  const [artifactsOpen, setArtifactsOpen] = useState<{ ref: ArtifactRef | null } | null>(null);
  const [finding, setFinding] = useState(false);
  /** The activity panel on the right: toggled from the title bar or the context ring, remembered. */
  const [activityOpen, setActivityOpen] = usePersisted("apollo.activityPanel", false);
  /** The file a chip or output asked review to show first. */
  const [reviewFocus, setReviewFocus] = useState<ReviewFocus | null>(null);
  /** Bumped to open the activity panel on the Worktree block. */
  const [worktreeFocus, setWorktreeFocus] = useState<{ threadId: ThreadId; n: number } | null>(null);
  // The composer's context ring opens the panel at Context, inside the collapsed Session details.
  const [contextFocus, setContextFocus] = useState<{ threadId: ThreadId; n: number } | null>(null);

  const [hasRedzone, setHasRedzone] = useState(false);
  const closedTabs = useRef<ThreadId[]>([]);
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const desktop = !!window.apollo;

  // Reveal a scrollbar during keyboard, wheel or programmatic scrolling too. Hover and focus are handled in CSS.
  useEffect(() => {
    const timers = new Map<HTMLElement, number>();
    const scroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches(".rail-list, .trajectory, .dk-panel")) return;
      window.clearTimeout(timers.get(target));
      target.dataset.scrolling = "true";
      timers.set(target, window.setTimeout(() => { delete target.dataset.scrolling; timers.delete(target); }, 800));
    };
    document.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("scroll", scroll, true);
      for (const [target, timer] of timers) { window.clearTimeout(timer); delete target.dataset.scrolling; }
    };
  }, []);

  // A chat joins the tab strip once you act in it (send, steer, answer, approve), not when you only open it to look.
  const call = useMemo<Call>(
    () =>
      <M extends RpcMethodName>(method: M, params: Params<M>) => {
        if (!clientRef.current) return Promise.reject(new RpcError("Not connected", null));
        const id = TAB_ACTIONS.has(method) ? (params as { threadId?: ThreadId }).threadId : undefined;
        if (id) setTabs((t) => (t.includes(id) ? t : [...t, id]));
        return clientRef.current.call(method, params);
      },
    [],
  );

  const view = useStore(store, (s) => (activeId ? (s.threads[activeId] ?? null) : null));
  const connState = useStore(store, (s) => s.connState);
  const connections = useStore(store, (s) => s.connections);
  const chatThread = !!view && threadSurface(view.thread) === "chat";
  const activeConnection = view ? (connections.find((c) => c.id === view.thread.connectionId) ?? connections.find((c) => c.kind === "local") ?? connections[0] ?? null) : null;
  const canTerminal = !chatThread && !!view && !!activeConnection;
  const activeThreadId = view?.thread.id ?? null;
  const activeSurface = useStore(store, (s) => (activeId && s.threads[activeId] ? railSurfaceOf(s.threads[activeId].thread, s.threads) : null));
  useEffect(() => {
    if (activeSurface) setRailSurface(activeSurface);
  }, [activeThreadId, activeSurface]);
  const tabs = savedTabs;
  const activity = useStore(store, s => s.activity);
  const unseen: Unseen = useMemo(() => new Map(Object.values(activity)
    .filter(a => a.status !== null && a.replySeq > a.readSeq)
    .map(a => [a.threadId, a.status!])), [activity]);
  // The sign-in this core offers, if any (undefined while asking): without one there is no sign-in screen to show.
  const [offer, setOffer] = useState<SignInOffer | null | undefined>(undefined);
  useEffect(() => {
    // Wait for the settings, which name the core: asking before them looks up the wrong client and can offer a
    // sign-in the app then has to take back.
    if (!settings) return;
    let live = true;
    let retry: number | undefined;
    // A desktop answers through its main process, which can still be starting: an empty answer is retried briefly
    // before it counts as "no sign-in", so a public build never lands in the app unsigned in by accident.
    const ask = (attempt: number): void => {
      void signInOffer(settings.coreUrl).then((o) => {
        if (!live) return;
        if (o) return setOffer(o);
        // The desktop shell (window.apollo) can attach after the page's first render, so keep asking for a moment
        // before concluding there is no sign-in.
        if (attempt < 12) { retry = window.setTimeout(() => ask(attempt + 1), 500); return; }
        setOffer(null);
      });
    };
    ask(0);
    return () => { live = false; window.clearTimeout(retry); };
  }, [settings]);
  // A desktop release build offers Bay ID although its own core needs no account: sign-in is the access check, so the
  // screen stays until it is done. The web page keeps the connection-based rule (the core's own browser sign-in).
  const [session, setSession] = useState<SignInState | null>(null);
  useEffect(() => {
    // The session is read even without an offer: a public build's gate is decided by it.
    if (!window.apollo) return;
    let live = true;
    const read = () => { void signInStatus().then((s) => live && setSession(s)).catch(() => live && setSession(null)); };
    read();
    const timer = window.setInterval(read, 4000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);
  const accountRequired = accountBuild();
  const signInNeeded = needsSignIn({ offer, connState, session, accountBuild: accountRequired });

  const newChat = () => { setActiveId(null); setOverlay(null); setRailOpen(false); setDraftKey((n) => n + 1); };
  const openSettings = (section?: SettingsSection) => { setSettingsSection(section); setOverlay("settings"); };
  // These only set state, so the first render's copies stay correct.
  const api = useMemo<AppApi>(() => ({ call, store, openSettings, newChat, openPalette: () => setOverlay("palette"), openThread: (id) => openThread(id) }), [call, store]);
  // Narrow windows: the sidebar is a drawer over the chat; wide ones: a collapsible column.
  const narrow = () => window.matchMedia?.(NARROW).matches ?? false;
  const openThread = (id: ThreadId) => {
    setActiveId(id);
    setRailOpen(false);
    const { threads: all } = store.getState();
    const t = all[id]?.thread;
    if (t) setRailSurface(railSurfaceOf(t, all));
  };
  const closeTab = (id: ThreadId) => {
    const i = tabs.indexOf(id);
    const rest = tabs.filter((t) => t !== id);
    closedTabs.current = [...closedTabs.current.filter((t) => t !== id), id];
    setTabs(rest);
    if (activeId === id) setActiveId(rest[Math.min(i, rest.length - 1)] ?? null);
  };
  const reopenTab = () => {
    // Skip chats deleted since they were closed.
    let id: ThreadId | undefined;
    while ((id = closedTabs.current.pop()) !== undefined && !store.getState().threads[id]);
    if (id === undefined) return;
    const back = id;
    setTabs((t) => (t.includes(back) ? t : [...t, back]));
    openThread(back);
  };
  const toggleRail = () => (narrow() ? setRailOpen((v) => !v) : setRailHidden((v) => !v));
  // Back and forward through the threads opened in this window (Codex's arrows beside the sidebar toggle).
  const history = useRef<{ list: ThreadId[]; at: number }>({ list: [], at: -1 });
  const [, setHistoryTick] = useState(0);
  useEffect(() => {
    const h = history.current;
    if (!activeId || h.list[h.at] === activeId) return;
    h.list = [...h.list.slice(0, h.at + 1), activeId].slice(-50);
    h.at = h.list.length - 1;
    setHistoryTick((n) => n + 1);
  }, [activeId]);
  const stepHistory = (by: 1 | -1) => {
    const h = history.current;
    const threads = store.getState().threads;
    let i = h.at + by;
    while (i >= 0 && i < h.list.length && !threads[h.list[i]!]) i += by;
    if (i < 0 || i >= h.list.length) return;
    h.at = i;
    setHistoryTick((n) => n + 1);
    openThread(h.list[i]!);
  };
  const canBack = history.current.at > 0;
  const canForward = history.current.at < history.current.list.length - 1;
  const density: Density = (activeId && densities[activeId]) || "normal";
  const [savedThreadTab, setSavedThreadTab] = useThreadTab(activeId);
  const [, setLastWorkTab] = useWorkSubTab(activeId);
  // A tab saved while the plugin was on reads as Chat while it is off.
  const threadTab = chatThread ? "chat" : savedThreadTab === "redzone" && !hasRedzone ? "chat" : savedThreadTab;
  const setThreadTab = (t: ThreadTab) => {
    setSavedThreadTab(t);
    if (isWorkTab(t)) setLastWorkTab(t);
  };
  const setDensity = (d: Density) => { if (activeId) setDensities((m) => ({ ...m, [activeId]: d })); };
  const cycleDensity = () => setDensity(DENSITIES[(DENSITIES.indexOf(density) + 1) % DENSITIES.length]!);
  const find = () => {
    if (!view) return;
    setFinding(true);
    document.querySelector<HTMLInputElement>(".find-bar input")?.focus();
  };
  useEffect(() => setFinding(false), [activeId]);
  useEffect(() => { setArtifactsOpen(null); setReviewFocus(null); setWorktreeFocus((f) => (f && f.threadId !== activeId ? null : f)); }, [activeId]);
  // The delete guard and the session menu open the activity panel on a session's Worktree block.
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (typeof id !== "string") return;
      openThread(id);
      setReviewOpen(false);
      setArtifactsOpen(null);
      setActivityOpen(true);
      setWorktreeFocus((f) => ({ threadId: id, n: (f?.n ?? 0) + 1 }));
    };
    window.addEventListener(OPEN_WORKTREE_EVENT, open);
    return () => window.removeEventListener(OPEN_WORKTREE_EVENT, open);
  }, []);
  // A transcript card or an apollo://artifact link opens the pane in place of Changes.
  useEffect(() => {
    const open = (e: Event) => {
      const ref = (e as CustomEvent<ArtifactRef>).detail;
      setReviewOpen(false);
      setArtifactsOpen({ ref: ref && typeof ref.id === "string" ? ref : null });
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, open);
    return () => window.removeEventListener(OPEN_ARTIFACT_EVENT, open);
  }, []);
  // Only acknowledge a reply after its loaded conversation is visible in the foreground.
  const replySeq = activeId ? activity[activeId]?.replySeq ?? 0 : 0;
  const readSeq = activeId ? activity[activeId]?.readSeq ?? 0 : 0;
  useEffect(() => {
    if (!activeId || !view?.loaded || connState !== "open" || replySeq <= readSeq) return;
    let pending = false;
    const acknowledge = () => {
      if (pending || document.visibilityState !== "visible" || !document.hasFocus()) return;
      pending = true;
      void call("thread/read", { threadId: activeId, throughSeq: replySeq })
        .then(result => { if (result?.threadId === activeId) store.setActivity([result]); }, logError("thread/read"))
        .finally(() => { pending = false; });
    };
    acknowledge();
    window.addEventListener("focus", acknowledge);
    document.addEventListener("visibilitychange", acknowledge);
    return () => {
      window.removeEventListener("focus", acknowledge);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [activeId, view?.loaded, connState, replySeq, readSeq]);

  // The on-screen keyboard shrinks the visual viewport, not the layout one, on iOS; size the shell to what is visible.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      document.documentElement.style.setProperty("--app-height", `${vv.height}px`);
      document.documentElement.style.setProperty("--app-top", `${vv.offsetTop}px`);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, []);

  useEffect(() => {
    void loadSettings().then(setSettings, logError("settings"));
  }, []);

  // The API-key provider catalog: Settings lists it and the model picker names its providers. A core without the
  // plugin answers with an error, which leaves the built-in providers only.
  useEffect(() => {
    if (connState !== "open") return;
    void call("plugin/model-openrouter/catalog/list", {}).then((r) => {
      const listed = setCatalog(r);
      registerProviderGroups(listed);
      void loadLogos(call, listed.map((p) => p.id));
    }, () => {});
  }, [call, connState]);
  // Provider marks for picker headings and Settings: each provider is asked about once (older cores answer nothing).
  const modelProviders = useStore(store, (s) => [...new Set(s.models.map((m) => m.provider))].sort().join("\n"));
  useEffect(() => {
    if (connState === "open" && modelProviders) void loadLogos(call, modelProviders.split("\n"));
  }, [call, connState, modelProviders]);

  useEffect(() => {
    if (!settings) return;
    store.clear();
    // A draft saved before an in-place update reloaded this page comes back once, for the first core it connects to.
    const restored = takeRestoredNewChat();
    if (restored) store.patch({ newChat: { ...BLANK_NEW_CHAT, ...restored } });
    const flow = new UpdateFlow({
      call: (method, params) => (call as unknown as (m: string, p: unknown) => Promise<unknown>)(method, params),
      bridge: window.apollo?.updates,
      hasUnsentText: () => hasUnsentText(store),
      persist: () => persistForReload(store),
      forget: clearReloadState,
      reloadPage: () => location.reload(),
      log: (message, e) => logError(message)(e),
    });
    setUpdateFlow(flow);
    const refreshConnections = () =>
      void call("connections/list", {}).then((r) => store.patch({ connections: r.connections }), logError("connections/list"));

    const notify = (env: EventEnvelope) => {
      const e = env.event;
      if (!window.apollo) return;
      const threadId = e.type === "run/settled" ? e.turn.threadId
        : e.type === "approval/requested" || e.type === "question/requested" ? e.request.threadId : null;
      if (!threadId || (threadId === activeRef.current && document.hasFocus())) return;
      const n = desktopNotification(e, store.getState().threads[threadId]?.thread);
      if (n) void window.apollo.notify(n).catch(logError("notify"));
    };

    const client = new RpcClient({
      url: settings.coreUrl,
      // Asked before every connect: the desktop bridge answers with the current sign-in token, refreshed near expiry.
      token: async () => (await loadSettings()).token,
      getAfter: () => store.getState().lastSeq,
      client: clientInfo,
      onState: (s) => store.patch({ connState: s }),
      onHello: (info) => {
        flow.onHello(info);
        setHasRedzone(info.plugins.some((p) => p.id === "subagent-redzone" && p.state === "active"));
        if (store.getState().lastSeq === 0) store.resync(info.seq);
      },
      onResync: (seq) => store.resync(seq),
      onReady: () => {
        void flow.refresh();
        const threadRead = store.threadListRead();
        void call("thread/list", {}).then((r) => store.setThreads(r.threads, threadRead), logError("thread/list"));
        void call("thread/activity", {}).then(r => store.setActivity(r.activity ?? []), logError("thread/activity"));
        // Every (re)connect: running background commands; a job that ended while away loses its row.
        refreshCommandJobs(call, store);
        // A signed-in account with no models yet: its shared models arrive after the sign-in token does, so an empty
        // first answer is "not yet", asked again until they come.
        const bridge = window.apollo;
        const signedIn = bridge ? () => bridge.authStatus().then((s) => s.signedIn, () => false) : undefined;
        void loadModelsCatalog(call, store, signedIn).catch(logError("models/list"));
        if (signedIn) retryWhileEmpty(call, store, signedIn);
        refreshConnections();
      },
      onEvent: (env) => {
        // Not in every protocol file yet; the event carries the `update/status` object (flat or as `status`).
        const raw = env.event as unknown as { type: string; status?: unknown };
        if (raw.type === "update/changed") flow.onCoreStatus(readCoreStatus(raw.status ?? raw));
        if (!store.apply(env)) return;
        const e = env.event;
        if (e.type === "connections/changed") refreshConnections();
        else if (e.type === "thread/deleted") {
          // A rewind or /clear from another device re-sends the chat at once (thread/created, same id): only a chat
          // still gone a moment later leaves the tabs. One this window re-sent is held by the store and never leaves.
          const gone = e.threadId;
          if (!store.getState().threads[gone]) window.setTimeout(() => { if (!store.getState().threads[gone]) setTabs((t) => t.filter((id) => id !== gone)); }, 1500);
        }
        else {
          notify(env);
        }
      },
    });
    clientRef.current = client;
    return () => {
      client.close();
      flow.dispose();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [settings]);

  // Load the active thread's snapshot once per (re)attach. A failed load stays failed until Retry.
  const hasView = view !== null;
  const loaded = view?.loaded ?? false;
  // A rewind or /clear re-sends the chat; a load already on its way read the old one, so it starts again.
  const resetCount = view?.resetCount ?? 0;
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    const retry = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== activeId) return;
      setLoadAttempt((n) => n + 1);
    };
    window.addEventListener("apollo:retry-load", retry);
    return () => window.removeEventListener("apollo:retry-load", retry);
  }, [activeId]);
  useEffect(() => {
    if (!activeId || !hasView || loaded || connState !== "open" || store.isLoading(activeId)) return;
    store.clearLoadError(activeId);
    const generation = store.beginLoad(activeId);
    // Opens on the latest page; "Show earlier messages" brings the rest. An agent's own chat loads whole for its stats.
    const thread = store.getState().threads[activeId]?.thread;
    call("thread/get", openParams(store, activeId, !!thread && isAgentThread(thread))).then(
      (snap) => store.applySnapshot(snap, generation),
      (e: unknown) => {
        store.failLoad(activeId, e instanceof Error ? e.message : "Could not load this conversation.", generation);
        logError("thread/get")(e);
      },
    );
  }, [activeId, hasView, loaded, connState, loadAttempt, resetCount]);

  useEffect(() => {
    const bridge = window.apollo;
    if (!bridge) return;
    const offLink = bridge.onDeepLink((url) => {
      if (url.startsWith(DEEP_LINK_PREFIX)) openThread(url.slice(DEEP_LINK_PREFIX.length));
    });
    const offSettings = bridge.onOpenSettings(() => openSettings());
    const offModels = bridge.onModelsChanged?.(() => void loadModelsCatalog(call, store).catch(logError("models/list")));
    return () => {
      offLink();
      offSettings();
      offModels?.();
    };
  }, []);

  // Re-bound every render so shortcuts see current tabs; the listener itself registers once.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e) => {
    if (e.key === "Escape" && railOpen && !e.defaultPrevented) return setRailOpen(false);
    // Escape stops the open chat's run, unless something on top (a menu, dialog or overlay) took it first.
    if (e.key === "Escape" && !e.defaultPrevented && !overlay && !document.querySelector('[role="menu"], [role="dialog"]')) {
      const t = view?.thread;
      if (t && (t.status === "running" || t.status === "waiting_approval")) {
        e.preventDefault();
        void call("thread/abort", { threadId: t.id, pressedAt: new Date().toISOString() }).catch(() => undefined);
      }
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "tab") {
      const next = stepTab(tabs, activeId, e.shiftKey ? -1 : 1);
      if (next) setActiveId(next);
    } else if (e.shiftKey) {
      if (k === "t") reopenTab();
      else if (k === "o") newChat();
      else return;
    } else if (k === "k") setOverlay((o) => (o === "palette" ? null : "palette"));
    else if (k === "n") newChat();
    else if (k === "o") {
      if (!activeId || chatThread) return;
      cycleDensity();
    } else if (k === "f") {
      if (!view) return;
      find();
    } else if (k === "b") toggleRail();
    else if (k === "j") {
      if (!canTerminal || signInNeeded) return;
      setTerminalOpen((v) => !v);
    } else if (k === "w") {
      if (!activeId || !tabs.includes(activeId)) return;
      closeTab(activeId);
    } else if (k >= "1" && k <= "9" && k.length === 1) {
      const id = tabAt(tabs, Number(k));
      if (!id) return;
      setActiveId(id);
    } else return;
    e.preventDefault();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const palettePins = sortPins(Object.values(store.getState().threads).map((v) => v.thread).filter((t) => t.pinned));
  const commands: Command[] = [
    { label: "New chat", run: newChat },
    { label: "Connect a computer", run: () => setOverlay("connections") },
    // The desktop app opens this in its own Rescue window; a browser opens a tab. It answers while the core is frozen.
    ...(rescueUrlFor(settings?.coreUrl) ? [{ label: "Open rescue page", run: () => void window.open(rescueUrlFor(settings?.coreUrl)!, "_blank", "noopener") }] : []),
    { label: "Settings", run: () => openSettings() },
    { label: "Usage", run: () => setOverlay("usage") },
    { label: "Providers & models", run: () => openSettings("providers") },
    { label: "Account & connection", run: () => openSettings("account") },
    { label: "Toggle sidebar (Ctrl+B)", run: toggleRail },
    ...(view ? [{ label: `${activityOpen ? "Hide" : "Show"} activity panel`, run: () => setActivityOpen((v) => !v) }] : []),
    {
      label: `Open-chat tab bar: ${TAB_BAR_LABELS[tabBarMode]} → ${shouldShowTabs(tabBarMode, desktop) ? "hide" : "show"}`,
      run: () => setTabBarMode(shouldShowTabs(tabBarMode, desktop) ? "hide" : "show"),
    },
    ...(view
      ? [
          { label: "Find in chat (Ctrl+F)", run: find },
          ...(!chatThread ? [{ label: `Transcript view: ${DENSITY_LABEL[density]} → next (Ctrl+O)`, run: cycleDensity }] : []),
          ...(canTerminal ? [{ label: `${terminalOpen ? "Hide" : "Show"} terminal drawer (Ctrl+J)`, run: () => setTerminalOpen((v) => !v) }] : []),
        ]
      : []),
    ...(closedTabs.current.length ? [{ label: "Reopen closed tab (Ctrl+Shift+T)", run: reopenTab }] : []),
    ...(overlay === "palette"
      ? Object.values(store.getState().threads).map((v) => ({
          ...(v.thread.pinned ? { pinOrder: palettePins.findIndex((t) => t.id === v.thread.id) } : {}),
          label: `Open: ${v.thread.title || "Untitled"}${threadSurface(v.thread) !== "chat" && v.thread.projectLabel ? ` · ${v.thread.projectLabel}` : ""}`,
          run: () => openThread(v.thread.id),
        }))
      : []),
  ];

  // Plain chats have no working tree, so there is nothing to review.
  const canReview = !chatThread && !!view?.thread.projectRoot;
  const artifactList = useArtifacts(call, store, view && !signInNeeded ? view.thread.id : null);
  const showArtifacts = !!view && !signInNeeded && artifactsOpen !== null;
  const showDockedArtifacts = showArtifacts && artifactsLayout === "dock";
  const showStageArtifacts = showArtifacts && artifactsLayout === "stage";
  const canArtifacts = !chatThread && (showArtifacts || (artifactList?.length ?? 0) > 0);
  const showReview = canReview && reviewOpen && !showArtifacts;
  useEffect(() => {
    if (!showStageArtifacts) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); setArtifactsOpen(null); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showStageArtifacts]);
  const connText = signInNeeded ? "Sign in needed" : CONN_LABEL[connState];
  const banner = signInNeeded ? null : CONN_BANNER[connState];
  const showTabs = shouldShowTabs(tabBarMode, desktop);
  // Pure Codex hides the open-chat tab strip by default so desktop uses one unified 46px header.
  const tabStrip = showTabs && tabs.length > 0 && (
    <Tabs
      tabs={tabs}
      activeId={activeId}
      unseen={unseen}
      expanded={tabExpanded}
      onToggleExpand={() => setTabExpanded((v) => !v)}
      onSelect={setActiveId}
      onClose={closeTab}
    />
  );
  const hasTitlebar = desktop && !!tabStrip;
  const threadProject = view && !signInNeeded && !chatThread ? deskProjectName(view.thread) : null;
  // Pure Codex header git context: branch for the project pill and live +add −del totals for the Changes button.
  const endedTurns = view?.turns.filter((t) => t.status !== "running").length ?? 0;
  const activeProjectRoot = view && !signInNeeded && !chatThread ? view.thread.projectRoot : null;
  const activeConnId = view?.thread.connectionId ?? "";
  const [headerGit, setHeaderGit] = useState<{ branch: string | null; add: number; del: number } | null>(null);
  useEffect(() => {
    if (!activeProjectRoot || !activeConnId || connState !== "open") { setHeaderGit(null); return; }
    let live = true;
    call("plugin/git-workspaces/source/overview", { connectionId: activeConnId, projectRoot: activeProjectRoot }).then(
      (raw) => {
        if (!live || !raw || typeof raw !== "object") return;
        const o = raw as { branch?: string | null; files?: { additions?: number; deletions?: number }[] };
        const files = Array.isArray(o.files) ? o.files : [];
        let add = 0, del = 0;
        for (const f of files) { add += f.additions ?? 0; del += f.deletions ?? 0; }
        setHeaderGit({ branch: o.branch ?? null, add, del });
      },
      () => { if (live) setHeaderGit(null); },
    );
    return () => { live = false; };
  }, [call, activeProjectRoot, activeConnId, connState, endedTurns]);

  const openReview = (focus: ReviewFocus | null) => {
    setArtifactsOpen(null);
    setReviewFocus(focus);
    setReviewOpen(focus ? true : (v) => !showReview || !v);
  };
  const desk = useMemo<DeskShell>(() => ({
    activityOpen,
    toggleActivity: () => {
      if (!activityOpen && activeId) setContextFocus((f) => ({ threadId: activeId, n: f?.threadId === activeId ? f.n + 1 : 1 }));
      setActivityOpen(!activityOpen);
    },
    openReview: canReview ? (focus) => openReview(focus) : null,
  }), [activityOpen, canReview, showReview, activeId]);
  const showActivity = !!view && !signInNeeded && activityOpen && !showReview && !showDockedArtifacts;
  // A ring click opens Context once; the panel shown again some other way keeps the owner's own open sections.
  useEffect(() => { if (!showActivity) setContextFocus(null); }, [showActivity]);
  const parentTitle = useStore(store, (s) => {
    const p = view?.thread.lineageKind === "subagent" && view.thread.parentThreadId ? s.threads[view.thread.parentThreadId]?.thread : null;
    return p ? p.title || "Untitled" : null;
  });
  const coreHost = connections.find((c) => c.kind === "local")?.name ?? null;
  const ownerName = session?.owner ?? null;
  const railLinks: RailLink[] = [
    { label: "Usage", icon: "usage", onClick: () => setOverlay("usage"), pressed: overlay === "usage", title: "Usage and limits across your providers" },
    ...(canArtifacts && !signInNeeded ? [{ label: "Artifacts", icon: "stack" as const, onClick: () => setArtifactsOpen((v) => (v ? null : { ref: null })), pressed: showArtifacts, title: "Pages this session's agents published" }] : []),
    ...(hasRedzone && view && !chatThread && !signInNeeded ? [{ label: "Redzone", icon: "pulse" as const, onClick: () => setThreadTab(threadTab === "redzone" ? "chat" : "redzone"), pressed: threadTab === "redzone", title: "A live view of the agents' work in this session" }] : []),
  ];

  return (
    <AppContext value={api}>
      <UpdateFlowContext value={updateFlow}>
      <DeskContext value={desk}>
      <div
        className={`app desk ${desktop ? "desktop" : ""} has-titlebar ${tabStrip ? "has-tabs" : ""} ${railOpen ? "rail-open" : ""} ${railHidden ? "rail-hidden" : ""} ${showReview || showDockedArtifacts ? "review-open" : ""} ${showActivity ? "activity-open" : ""} ${showArtifacts ? "artifacts-open" : ""} chat-${CHAT_WIDTHS.includes(chatWidth) ? chatWidth : CHAT_WIDTH_DEFAULT}`}
        style={{ "--rail-size": `${clampRail(railWidth)}px`, "--artifacts-size": `${clampArtifacts(artifactsWidth)}px` } as CSSProperties}
      >
        {/* Desk title bar, 40px: sidebar toggle, back, forward and new session over the sidebar; the session's title,
            project and … menu; then the activity panel toggle and the window controls. */}
        <header className="titlebar dk-tbar">
          <div className="dk-tb-side rail-head">
            <button className="icon-button rail-toggle" aria-label={railHidden || (narrow() && !railOpen) ? "Show sidebar" : "Hide sidebar"} aria-expanded={narrow() ? railOpen : !railHidden} title="Sessions (Ctrl+B)" onClick={toggleRail}>
              <Icon name="sidebar" />
            </button>
            <button className="icon-button" aria-label="Back" title="Back to the previous session" disabled={!canBack} onClick={() => stepHistory(-1)}>
              <Icon name="arrow-left" />
            </button>
            <button className="icon-button" aria-label="Forward" title="Forward" disabled={!canForward} onClick={() => stepHistory(1)}>
              <Icon name="arrow-right" />
            </button>
            <span className="dk-tb-gap" />
            <button className="icon-button" aria-label="New session" title="New session (Ctrl+N)" onClick={newChat}>
              <Icon name="edit" />
            </button>
          </div>
          <div className={`dk-tb-main thread-head${view && !signInNeeded ? "" : " blank"}`}>
            {view && !signInNeeded ? (
              <ThreadMenu
                key={view.thread.id}
                thread={view.thread}
                chat={chatThread}
                density={density}
                onDensity={setDensity}
                onFind={find}
                onOpen={openThread}
                threadTab={threadTab}
                onTab={chatThread ? undefined : setThreadTab}
                redzone={hasRedzone}
                context={parentTitle ? (
                  <button type="button" className="thread-context dk-tb-sub" title={`Open ${parentTitle}`} onClick={() => view.thread.parentThreadId && openThread(view.thread.parentThreadId)}>in {parentTitle}</button>
                ) : threadProject && (view.thread.worktree_v1 ? (
                  <button type="button" className="thread-context dk-tb-sub" title={`Works in its own worktree: ${view.thread.worktree_v1.worktree}. Open the Worktree block`} onClick={() => openWorktreeBlock(view.thread.id)}>
                    {threadProject} · <span className="dk-tb-wt"><span className="sr-only">worktree branch </span>{view.thread.worktree_v1.branch}</span>
                  </button>
                ) : (
                  <span className="thread-context dk-tb-sub" title={view?.thread.projectRoot ?? undefined}>
                    {threadProject}{headerGit?.branch ? ` · ${headerGit.branch}` : ""}
                  </span>
                ))}
              />
            ) : !signInNeeded && <h1 className="dk-tb-title">New session</h1>}
            <span className="titlebar-drag" />
            <UpdatePill />
            {view && !signInNeeded && !chatThread && (
              <AgentsButton threadId={view.thread.id} selected={threadTab === "subagents"}
                onClick={() => setThreadTab(threadTab === "subagents" ? "chat" : "subagents")} />
            )}
            {view && !signInNeeded && (
              <button className={`icon-button dk-tb-panel${showActivity ? " on" : ""}`} aria-label="Activity panel" aria-pressed={showActivity} title="Agents, outputs and session details"
                onClick={() => { if (showReview || showDockedArtifacts) { setReviewOpen(false); setArtifactsOpen(null); setActivityOpen(true); } else setActivityOpen((v) => !v); }}>
                <Icon name="panel" />
              </button>
            )}
            {desktop && <WindowControls />}
          </div>
        </header>
        {desktop && tabStrip && <div className="dk-tabs-row">{tabStrip}</div>}
        <SessionRail
          activeId={activeId}
          unseen={unseen}
          onOpen={openThread}
          onNew={newChat}
          links={railLinks}
          footer={
            <button className="rail-item rail-nav-btn dk-acct" aria-pressed={overlay === "settings"} title={`Settings · ${coreHost ? `Apollo core on ${coreHost} · ` : ""}${connText}`} onClick={() => openSettings()}>
              <span className="dk-avatar" aria-hidden="true">{(ownerName ?? "Apollo").trim().charAt(0).toUpperCase() || "A"}</span>
              <span className="dk-acct-name">{ownerName ?? "Apollo"}</span>
              <span className="dk-acct-sub">{coreHost ? shortHostName(coreHost) : connText}</span>
              <span className={`conn conn-${connState}`} aria-hidden="true" title={connText}>
                <StatusDot status={connState} />
              </span>
              <Icon name="settings" />
              <span className="sr-only">Settings ({connText})</span>
            </button>
          }
        />
        {railOpen && <div className="rail-scrim" aria-hidden="true" onClick={() => setRailOpen(false)} />}
        {!railHidden && <RailHandle width={clampRail(railWidth)} onResize={setRailWidth} />}
        <div className="workspace-surface">
        {/* A render error in the chat view shows a card here; the sidebar keeps working, and opening another chat clears it. */}
        <ErrorBoundary key={activeId ?? "new"} area="Chat view">
        <main className="center">
          {!desktop && tabStrip && <div className="tab-bar">{tabStrip}</div>}
          {view && !signInNeeded && !chatThread && isWorkTab(threadTab) && (
            <WorkSubbar tab={threadTab} onTab={setThreadTab} redzone={hasRedzone} onBack={() => setThreadTab("chat")} />
          )}
          {!signInNeeded && (
            <ConnBanner connState={connState} connText={connText} text={banner} coreUrl={settings?.coreUrl} client={() => clientRef.current} onAccount={() => openSettings("account")} />
          )}
          {signInNeeded ? (
            <section className="signin" aria-label="Sign in">
              <div className="signin-card">
                <span className="signin-mark"><Icon name="apollo" /></span>
                <h1>Welcome to Apollo</h1>
                <p>{signInLabel(offer ?? { name: "Bay ID" })} to open your chats and projects.</p>
                <button className="primary" onClick={() => { setAuthError(null); void ownerSignIn().then(setSettings).catch((e) => setAuthError(errorText(e))); }}>{signInLabel(offer ?? { name: "Bay ID" })}</button>
                {/* Apollo is invite-only: without an account, the Bay ID page has nothing to sign in to. */}
                <p className="signin-invite">No Bay ID yet? Request an invite at <strong>bayuniverse.com/apollo</strong></p>
                {authError && <p role="alert" className="error">{authError}</p>}
              </div>
            </section>
          ) : view ? (
            // One key for the whole per-thread view: sibling keys would collide, and every part must remount per thread.
            <Fragment key={view.thread.id}>
              {threadTab === "trajectory" ? (
                <TrajectoryLedger view={view} />
              ) : threadTab === "subagents" ? (
                <SubagentsTab thread={view.thread} />
              ) : threadTab === "redzone" ? (
                <RedzoneTab thread={view.thread} />
              ) : threadTab === "source" ? (
                <SourceControlTab thread={view.thread} />
              ) : (
                <>
                {isAgentThread(view.thread) && <AgentHeader view={view} />}
                <DownloadProject value={chatThread ? null : view.thread.projectRoot}>
                  <Trajectory items={view.items} density={density} chat={chatThread} view={view} finding={finding} onCloseFind={() => setFinding(false)} onEdit={editMessage} />
                </DownloadProject>
                <RewindBanner thread={view.thread} />
                </>
              )}
              {/* Requests dock above the composer: a question first, then approvals, oldest first. */}
              <PendingQuestions requests={view.pendingQuestions} />
              <PendingApprovals requests={view.pendingApprovals} />
              <GoalBar thread={view.thread} />
              <Composer thread={view.thread} chat={chatThread} />
              {canTerminal && terminalOpen && activeConnection && (
                <TerminalDrawer
                  connection={activeConnection}
                  cwd={view.thread.projectRoot}
                  height={clampTerminal(terminalHeight)}
                  onResize={setTerminalHeight}
                  onClose={() => setTerminalOpen(false)}
                />
              )}
            </Fragment>
          ) : <NewChat key={draftKey} surface={railSurface} onSurface={setRailSurface} onOpen={openThread} />}
        </main>
        {showReview && (
          <div className="review-shell">
            <ReviewPane view={view} focus={reviewFocus} onClose={() => { setReviewOpen(false); setReviewFocus(null); }} />
          </div>
        )}
        {showDockedArtifacts && (
          <div className="review-shell artifacts-shell">
            <ArtifactsHandle width={clampArtifacts(artifactsWidth)} onResize={setArtifactsWidth} />
            <ArtifactsPane list={artifactList} open={artifactsOpen?.ref ?? null} layout="dock" onLayout={setArtifactsLayout} onClose={() => setArtifactsOpen(null)} />
          </div>
        )}
        {showActivity && view && (
          <ActivityPanel
            view={view}
            branch={headerGit?.branch ?? null}
            onReview={canReview ? openReview : null}
            review={showReview}
            onArtifact={chatThread ? null : (ref) => { setReviewOpen(false); setArtifactsOpen({ ref }); }}
            artifacts={artifactList}
            tab={threadTab}
            onTab={chatThread ? null : setThreadTab}
            redzone={hasRedzone}
            terminal={canTerminal ? { open: terminalOpen, toggle: () => setTerminalOpen((v) => !v) } : null}
            onClose={() => setActivityOpen(false)}
            chat={chatThread}
            worktreeFocus={worktreeFocus?.threadId === view.thread.id ? worktreeFocus.n : 0}
            contextFocus={contextFocus?.threadId === view.thread.id ? contextFocus.n : 0}
          />
        )}
        </ErrorBoundary>
        </div>
        {showStageArtifacts && (
          <div className="artifacts-backdrop" role="dialog" aria-label="Artifact stage" onMouseDown={(e) => e.target === e.currentTarget && setArtifactsOpen(null)}>
            <div className="artifacts-stage artifacts-shell">
              <ArtifactsPane list={artifactList} open={artifactsOpen?.ref ?? null} layout="stage" onLayout={setArtifactsLayout} onClose={() => setArtifactsOpen(null)} />
            </div>
          </div>
        )}
      </div>
      {overlay === "connections" && <ConnectionsPanel onClose={() => setOverlay(null)} />}
      {overlay === "usage" && <UsageDialog onClose={() => setOverlay(null)} />}
      {overlay === "settings" && settings && (
        <Settings
          current={settings}
          initialSection={settingsSection}
          thread={view && !signInNeeded ? view.thread : null}
          onClose={() => setOverlay(null)}
          onSaved={(s) => {
            setOverlay(null);
            setSettings(s);
          }}
        />
      )}
      {overlay === "palette" && <Palette commands={commands} onClose={() => setOverlay(null)} />}
      </DeskContext>
      </UpdateFlowContext>
    </AppContext>
  );
}
