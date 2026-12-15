import { deskProjectName, openWorktreeBlock } from "./desk/Worktree";
import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import type { Thread, ThreadId, TurnStatus } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { ago, useNow } from "../ticker";
import { Icon } from "./common";
import { agentsAtWork, type AgentsState, type AgentsSummary } from "./agentsAtWork";
import { commandJobCounts } from "../client/commandJobs";
import { DOT_LABEL, NO_FOLDER, childSessions, descendants, flattenTree, ownDot, strongerDot, type SessionDot, type TreeRow } from "./desk/sessionTree";
import { movePin, pinOrderWrites, sortPins } from "./desk/pins";
import { retentionLockText } from "./retention";
import "./rail-state.css";
import "./rail-surface.css";

export const RAIL_WORK_GROUP_KEY = "apollo.railWorkGroup";
export const RAIL_PROJECTS_KEY = "apollo.railProjectsCollapsed";
export type RailWorkGroup = "projects" | "recent";
/** Recents shows this many sessions before "Show N more". */
export const RECENTS_SHOWN = 8;
/** Pinned shows this many sessions before "Show N more". */
export const PINS_SHOWN = 5;
/** Whether the owner opened Pinned past its first PINS_SHOWN. */
export const RAIL_PINS_EXPANDED_KEY = "apollo.railPinsExpanded";

function savedPinsExpanded(): boolean {
  try { return localStorage.getItem(RAIL_PINS_EXPANDED_KEY) === "true"; } catch { return false; }
}

function savedWorkGroup(): RailWorkGroup {
  try {
    const raw = localStorage.getItem(RAIL_WORK_GROUP_KEY);
    if (raw === "recent" || raw === "projects") return raw;
  } catch { /* ignore */ }
  // Owner decision, 11 Dec 2026: one Recents list by default; project folders are the saved alternative.
  return "recent";
}

function savedProjectCollapse(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RAIL_PROJECTS_KEY) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).filter(([, closed]) => typeof closed === "boolean"));
  } catch { /* ignore */ }
  return {};
}

export const RAIL_MIN = 220;
export const RAIL_MAX = 800;
export const RAIL_DEFAULT = 256;
/** The sidebar width in localStorage; Settings › Appearance edits the same value. */
export const RAIL_WIDTH_KEY = "apollo.railWidth";
const RAIL_STEP = 16;

export function clampRail(w: number): number {
  return Number.isFinite(w) ? Math.round(Math.min(RAIL_MAX, Math.max(RAIL_MIN, w))) : RAIL_DEFAULT;
}

/** How runs ended while their chat was out of view, until it is opened again. */
export type Unseen = ReadonlyMap<ThreadId, TurnStatus>;

const ACTIVITY = { running: "Running", waiting_approval: "Needs input", failed: "Failed", done: "Done" } as const;
type Activity = keyof typeof ACTIVITY | AgentsState;

/**
 * What a chat is doing, or how its last run ended out of view; null when there is nothing to say. Its agents' work
 * (`agents`, from agentsAtWork) shows whenever the chat is not running itself; an agent waiting on the owner also
 * outranks the chat's own run, which may just be waiting on that agent. The chat's own status is never changed.
 */
export function activity(t: Thread, unseen: Unseen, agents?: AgentsSummary): { state: Activity; label: string } | null {
  if (t.status === "waiting_approval") return { state: t.status, label: ACTIVITY[t.status] };
  if (agents && (agents.state === "agents_waiting" || t.status !== "running")) return { state: agents.state, label: agents.label };
  const ended = unseen.get(t.id);
  const state: keyof typeof ACTIVITY | null =
    t.status === "running" ? t.status
    : t.status === "error" || ended === "error" ? "failed"
    : ended === "completed" ? "done"
    : null;
  return state && { state, label: ACTIVITY[state] };
}

/** Divider between the rail and the center: drag, ArrowLeft/Right ±16px, double-click resets. */
export function RailHandle({ width, onResize }: { width: number; onResize: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const end = () => {
    drag.current = null;
    setDragging(false);
  };
  return (
    <div
      className={`layout-handle ${dragging ? "dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize chats and projects"
      aria-valuemin={RAIL_MIN}
      aria-valuemax={RAIL_MAX}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { x: e.clientX, w: width };
        setDragging(true);
      }}
      onPointerMove={(e) => drag.current && onResize(clampRail(drag.current.w + e.clientX - drag.current.x))}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onResize(RAIL_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.key === "ArrowLeft" ? -RAIL_STEP : e.key === "ArrowRight" ? RAIL_STEP : 0;
        if (!step) return;
        e.preventDefault();
        onResize(clampRail(width + step));
      }}
    />
  );
}

/** Agent-session twisties the owner opened or closed, by parent thread id. */
export const RAIL_OPEN_PARENTS_KEY = "apollo.railOpenParents";

function savedOpenParents(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RAIL_OPEN_PARENTS_KEY) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).filter(([, open]) => typeof open === "boolean"));
  } catch { /* ignore */ }
  return {};
}

/** A footer icon (Usage, Artifacts, Redzone), its label kept for screen readers and the tooltip; omitted when there is nothing to open. */
export interface RailLink { label: string; icon: "usage" | "stack" | "pulse" | "grid"; onClick: () => void; pressed?: boolean; title?: string }

/**
 * The Desk sidebar: New session and Search, then sessions (Needs you, Working and Pinned first, then project folders or
 * one Recents list), each session's agent sessions nested under it behind a twisty, then one quiet row of footer icons
 * and the account row.
 */
export function SessionRail({
  activeId,
  unseen,
  onOpen,
  onNew,
  footer,
  links = [],
}: {
  activeId: ThreadId | null;
  unseen: Unseen;
  onOpen: (id: ThreadId) => void;
  onNew: () => void;
  /** The account row: avatar, name, core host, Settings and connection state, owned by the shell. */
  footer: ReactNode;
  /** Usage, Artifacts and Redzone rows above the account row. */
  links?: RailLink[];
}) {
  const { store, call } = useApp();
  const threads = useStore(store, (s) => s.threads);
  const connections = useStore(store, (s) => s.connections);
  const connState = useStore(store, (s) => s.connState);
  const commandJobs = useStore(store, (s) => s.commandJobs);
  const now = useNow();
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [workGroup, setWorkGroupState] = useState<RailWorkGroup>(savedWorkGroup);
  const setWorkGroup = (next: RailWorkGroup) => {
    setWorkGroupState(next);
    try { localStorage.setItem(RAIL_WORK_GROUP_KEY, next); } catch { /* ignore */ }
  };
  // Recents past the first RECENTS_SHOWN, and the small Organize menu on the Sessions header.
  const [allRecents, setAllRecents] = useState(false);
  const [pinsExpanded, setPinsExpandedState] = useState(savedPinsExpanded);
  const setPinsExpanded = (next: boolean) => {
    setPinsExpandedState(next);
    try { localStorage.setItem(RAIL_PINS_EXPANDED_KEY, String(next)); } catch { /* ignore */ }
  };
  // A reorder the core has accepted or is still writing: shown at once, dropped once the threads carry it or it fails.
  const [pinOverride, setPinOverride] = useState<ThreadId[] | null>(null);
  // The pin being dragged, and where it would land (before `id`, or after it when `after`).
  const [pinDrag, setPinDrag] = useState<ThreadId | null>(null);
  const [pinDrop, setPinDrop] = useState<{ id: ThreadId; after: boolean } | null>(null);
  // Polite announcement of a finished move, and the row whose ⋯ takes focus back after one.
  const [pinNote, setPinNote] = useState("");
  const [pinFocus, setPinFocus] = useState<ThreadId | null>(null);
  const railRef = useRef<HTMLElement>(null);
  // The latest reorder; an older one failing late does not undo a newer one's order.
  const pinSaves = useRef(0);
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const organizeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!organizeOpen) return;
    organizeRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const outside = (e: PointerEvent) => { if (!organizeRef.current?.contains(e.target as Node)) setOrganizeOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [organizeOpen]);
  const [collapsedProjects, setCollapsedProjects] = useState(savedProjectCollapse);
  const toggleProject = (key: string) => setCollapsedProjects((current) => {
    const next = { ...current, [key]: !current[key] };
    try { localStorage.setItem(RAIL_PROJECTS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  const [openParents, setOpenParents] = useState(savedOpenParents);
  const setParentOpen = (id: ThreadId, open: boolean) => setOpenParents((current) => {
    const next = { ...current, [id]: open };
    try { localStorage.setItem(RAIL_OPEN_PARENTS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);
  // Rows showing their full, wrapped title.
  const [full, setFull] = useState<Record<string, boolean>>({});
  const [pinError, setPinError] = useState<string | null>(null);
  const [guardId, setGuardId] = useState<ThreadId | null>(null);
  // The chat being renamed in place, and whether its edit has already been settled (Enter/Escape, then blur).
  const [renaming, setRenaming] = useState<ThreadId | null>(null);
  const settled = useRef(false);
  // The row menu: opened by ⋯ (under the button) or right-click (at the pointer), fixed to the viewport.
  const [menu, setMenu] = useState<{ id: ThreadId; x: number; y: number; confirm: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Desktop only: each project's default download folder, read when a row menu opens.
  const [downloadFolders, setDownloadFolders] = useState<Record<string, string>>({});
  useEffect(() => {
    if (menu) void window.apollo?.downloadFolders?.().then(setDownloadFolders, () => {});
  }, [menu?.id]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(null); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu?.id, menu?.x, menu?.y]);
  const openMenu = (id: ThreadId, x: number, y: number) => {
    setPinError(null);
    // Keep the 220px menu on screen.
    setMenu({ id, x: Math.min(x, window.innerWidth - 228), y: Math.min(y, window.innerHeight - 180), confirm: false });
  };
  const runAction = (label: string, p: Promise<unknown>, worktreeOf?: ThreadId) => {
    setMenu(null);
    setGuardId(null);
    p.catch((e: unknown) => {
      setPinError(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
      // The delete guard: a session whose worktree holds unapplied work. Offer the way to that work.
      if (worktreeOf) setGuardId(worktreeOf);
    });
  };
  const menuKeys = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); setMenu(null); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"], .menu-confirm button') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  const startRename = (id: ThreadId) => { settled.current = false; setPinError(null); setRenaming(id); };
  const finishRename = (t: Thread, value: string | null) => {
    if (settled.current) return;
    settled.current = true;
    setRenaming(null);
    const next = value?.trim();
    if (!next || next === t.title) return;
    call("thread/update", { threadId: t.id, title: next }).catch((e: unknown) =>
      setPinError(`Rename failed: ${e instanceof Error ? e.message : String(e)}`));
  };

  const computers: Record<string, string> = Object.fromEntries(connections.map((c) => [c.id, c.name]));
  const all = Object.values(threads).map((v) => v.thread);
  // Every thread, agents included: hidden agent rows still report their work on their chat's row. Running background
  // command jobs count as work too, so an idle chat still waiting on one lists under Working.
  const agents = agentsAtWork(all, commandJobCounts(commandJobs, threads));
  const children = childSessions(all);
  const q = query.trim().toLowerCase();
  const matches = (t: Thread) => [t.title, t.projectRoot, deskProjectName(t), computers[t.connectionId]].some((s) => s?.toLowerCase().includes(q));
  // Agent sessions nest under the session that started them; one whose parent is gone stays out, as before.
  const sessions = all.filter((t) => t.lineageKind !== "subagent");
  const sorted = sessions
    .filter((t) => !q || matches(t) || descendants(t.id, children).some(matches))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  /**
   * Every pin in its saved order (search aside): ordered pins first, then the rest newest first. A reorder in flight
   * shows its order until the threads carry it, as long as the same chats are still pinned.
   */
  const savedPins = sortPins(sessions.filter((t) => t.pinned)).map((t) => t.id);
  const pinIds = pinOverride && pinOverride.length === savedPins.length && pinOverride.every((id) => savedPins.includes(id)) ? pinOverride : savedPins;
  useEffect(() => {
    if (pinOverride && (pinOverride.join() === savedPins.join() || pinOverride.length !== savedPins.length || !pinOverride.every((id) => savedPins.includes(id))))
      setPinOverride(null);
  }, [pinOverride, savedPins.join()]);
  /**
   * Pinned keeps its chats whatever they are doing: the row's dot says it is running or waiting. Of the rest, a chat
   * the owner has to answer, or one whose work is in flight, lists in that section instead of its folder, once. Waiting
   * outranks working, and a chat whose agents wait outranks its own run, which may only be waiting on them. Working
   * holds only what is running now (the chat, an agent under it or a command job); paused agents are not work. The rest
   * sits in project folders (one per computer and path, No folder last) or, with Recent, in one Recents list.
   */
  const waitingOnYou = (t: Thread) => t.status === "waiting_approval" || agents.get(t.id)?.state === "agents_waiting";
  const inFlight = (t: Thread) => t.status === "running" || agents.get(t.id)?.state === "agents_running";
  const visible = new Set(sorted.map((t) => t.id));
  const pinned = pinIds.filter((id) => visible.has(id)).map((id) => threads[id]!.thread);
  const needsYou = sorted.filter((t) => !t.pinned && waitingOnYou(t));
  const working = sorted.filter((t) => !t.pinned && !waitingOnYou(t) && inFlight(t));
  const spoken = new Set([...needsYou, ...working].map((t) => t.id));
  const recents: Thread[] = [];
  const projectGroupsMap = new Map<string, { key: string; label: string; root: string | null; where: string | null; threads: Thread[] }>();
  for (const t of sorted) {
    if (t.pinned || spoken.has(t.id)) continue;
    recents.push(t);
    // A session in its own worktree stays under the project it came from, not its worktree folder.
    const pLabel = deskProjectName(t);
    const pRoot = t.worktree_v1?.checkoutRoot ?? t.projectRoot;
    const pKey = pLabel ? `${t.connectionId}:${pRoot ?? pLabel}` : "__general__";
    let grp = projectGroupsMap.get(pKey);
    if (!grp) {
      grp = {
        key: pKey,
        label: pLabel ?? NO_FOLDER,
        root: pRoot,
        // Two machines can hold a project of the same name; the folder says which one when there is a choice.
        where: connections.length > 1 && pLabel ? (computers[t.connectionId] ?? null) : null,
        threads: [],
      };
      projectGroupsMap.set(pKey, grp);
    }
    grp.threads.push(t);
  }
  const projectGroups = [...projectGroupsMap.values()]
    .sort((a, b) => (a.key === "__general__" ? 1 : b.key === "__general__" ? -1 : 0));
  const byProjects = workGroup === "projects";
  // Recents: the newest few, and the open session wherever it falls, so it never drops out of sight. Search shows all.
  const recentsShown = q || allRecents ? recents : recents.filter((t, i) => i < RECENTS_SHOWN || t.id === activeId);
  const recentsHidden = recents.length - recentsShown.length;
  // Pinned: exactly the first few until the owner shows the rest. Search shows every matching pin.
  const pinsShown = q || pinsExpanded ? pinned : pinned.slice(0, PINS_SHOWN);
  const pinsHidden = pinned.slice(pinsShown.length);

  const setFullFor = (key: string, open: boolean) => setFull((f) => ({ ...f, [key]: open }));

  /** What is waiting under a Needs-you row: the question or approval text, never noisy project/computer labels. */
  const subtitle = (t: Thread): string | undefined => {
    const view = threads[t.id];
    const question = view?.pendingQuestions.at(-1);
    if (question) return `Question: ${question.question}`;
    const approval = view?.pendingApprovals.at(-1);
    if (approval) return `Approval: ${approval.title || approval.toolName}`;
    return undefined;
  };
  const waitingView = (t: Thread) => !!threads[t.id]?.pendingQuestions.length || !!threads[t.id]?.pendingApprovals.length;
  /** A row's dot: its own state, and for a parent whose agents are hidden behind a closed twisty, theirs too. */
  const dotFor = (t: Thread, open: boolean): SessionDot => {
    const own = ownDot(t, unseen, waitingView(t));
    if (open) return own;
    const work = agents.get(t.id);
    const fromAgents: SessionDot = work?.state === "agents_waiting" ? "needs" : work?.state === "agents_running" ? "running" : null;
    // A finished agent's result reaches the owner through this session, so it does not light the parent; a failed one does.
    const unseenKid: SessionDot = descendants(t.id, children).some((c) => unseen.get(c.id) === "error") ? "failed" : null;
    return strongerDot(own, strongerDot(fromAgents, unseenKid));
  };
  // Show more carries the most urgent dot among the pins it hides, their agents included: needs you, failed or unread
  // first; running only when nothing hidden asks for the owner.
  const hiddenDots = pinsHidden.map((t) => dotFor(t, false));
  const hiddenPinsDot = hiddenDots.filter((d) => d !== "running").reduce<SessionDot>(strongerDot, null) ?? (hiddenDots.includes("running") ? "running" : null);

  /** Saves `ids` as the Pinned order: renumbers every pin whose place changed, shows the order at once, reports a failure. */
  const savePinOrder = (ids: ThreadId[], moved: ThreadId, refocus: boolean) => {
    // A move to the same place writes nothing, even for pins never numbered.
    if (ids.join() === pinIds.join()) return;
    const writes = pinOrderWrites(ids, (id) => threads[id]?.thread);
    if (!writes.length) return;
    const title = threads[moved]?.thread.title || "Untitled";
    setPinError(null);
    const attempt = ++pinSaves.current;
    setPinOverride(ids);
    // A menu move gives focus back to the moved row; a drag leaves focus where the pointer left it.
    if (refocus) setPinFocus(moved);
    setPinNote("");
    // A fresh message each time, a beat after the move, so a screen reader still reads it after focus settles.
    window.setTimeout(() => setPinNote(`${title} moved to ${ids.indexOf(moved) + 1} of ${ids.length} in Pinned`), 150);
    // On a failure the list falls back to what the threads hold, which is what the core actually saved.
    Promise.all(writes.map((params) => call("thread/update", params))).catch((e: unknown) => {
      if (attempt === pinSaves.current) { setPinOverride(null); setPinNote(""); }
      setPinError(`Reorder failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  const movePinBy = (id: ThreadId, step: -1 | 1) => {
    const at = pinIds.indexOf(id);
    const to = at + step;
    if (at < 0 || to < 0 || to >= pinIds.length) return;
    // Moving down means sitting before the pin two places on (or last).
    savePinOrder(movePin(pinIds, id, step < 0 ? pinIds[to]! : (pinIds[to + 1] ?? null)), id, true);
  };
  useEffect(() => {
    if (!pinFocus) return;
    setPinFocus(null);
    const moved = [...(railRef.current?.querySelectorAll<HTMLElement>(".session.pin-row") ?? [])].find((r) => r.dataset.threadId === pinFocus);
    // Keep the moved row in view, then give its ⋯ focus back without a second scroll.
    moved?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    moved?.querySelector<HTMLElement>(".row-more")?.focus({ preventScroll: true });
  }, [pinFocus]);
  const endPinDrag = () => { setPinDrag(null); setPinDrop(null); };
  /** The order a drop over `id` (its lower half when `after`) would make. */
  const dropOrder = (dragged: ThreadId, id: ThreadId, after: boolean) =>
    movePin(pinIds, dragged, after ? (pinIds[pinIds.indexOf(id) + 1] ?? null) : id);
  const dropPin = () => {
    const moved = pinDrag;
    const target = pinDrop;
    endPinDrag();
    if (moved && target) savePinOrder(dropOrder(moved, target.id, target.after), moved, false);
  };

  /** Whether an agent session under `t`, at any depth, is running (not paused or killed) or waiting on the owner. */
  const liveBelow = (t: Thread) => descendants(t.id, children).some((c) =>
    c.status === "waiting_approval" || (c.status === "running" && !c.agentPaused && !c.vibeWorker?.killed));
  /**
   * A parent opens when the owner opened it, or on its own only while one of its agents is the open session. Live agents
   * do not open it: they show the twisty and light the parent's dot (open and live are separate reasons to show the
   * twisty), so a busy run does not flood the sidebar.
   */
  const isOpen = (t: Thread): boolean => {
    if (q) return true;
    const saved = openParents[t.id];
    if (saved !== undefined) return saved;
    return descendants(t.id, children).some((c) => c.id === activeId);
  };
  type RowOptions = { sub?: string; hideProject?: boolean; pin?: boolean };
  const tooltip = (t: Thread, project: string | null, where: string | null, state: { label: string } | null) =>
    [t.title || "Untitled", project && `${project}${where ? ` · ${where}` : ""}`, state?.label ?? ago(t.updatedAt, now)].filter(Boolean).join(" · ");

  const row = (r: TreeRow, options: RowOptions = {}) => {
    const t = r.thread;
    const title = t.title || "Untitled";
    const agent = r.depth > 0;
    const state = agent ? null : activity(t, unseen, agents.get(t.id));
    // Outside a folder (Pinned, Needs you, Working) the row carries its own project, and the computer when there is a choice.
    const project = options.hideProject || agent ? null : deskProjectName(t);
    const where = connections.length > 1 ? computers[t.connectionId] ?? null : null;
    const dot = dotFor(t, r.open);
    const style = { "--depth": Math.min(r.depth, 6) } as CSSProperties;
    // A Pinned session drags by its grip to a new place; its menu's Move up and Move down do the same from the keyboard.
    const pin = !!options.pin && !agent;
    const pinClass = pin
      ? ` pin-row${pinDrag === t.id ? " pin-dragging" : ""}${pinDrop?.id === t.id ? (pinDrop.after ? " pin-drop-after" : " pin-drop-before") : ""}`
      : "";
    if (renaming === t.id)
      return (
        <div key={t.id} className={`session renaming ${t.id === activeId ? "active" : ""}`} style={style}>
          <input
            className="session-rename"
            aria-label={`Rename ${title}`}
            autoFocus
            defaultValue={t.title}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => finishRename(t, e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== "Escape") return;
              e.preventDefault();
              finishRename(t, e.key === "Enter" ? e.currentTarget.value : null);
            }}
          />
        </div>
      );
    return (
      <div key={t.id} className={`session${agent ? " agent-session" : ""}${r.hasChildren ? ` has-agents${r.open ? " agents-open" : ""}${liveBelow(t) ? " agents-live" : ""}` : ""}${pinClass} ${t.id === activeId ? "active" : ""} ${full[t.id] ? "expanded" : ""} ${menu?.id === t.id ? "menu-open" : ""}`}
        style={style}
        data-thread-id={t.id}
        onContextMenu={(e) => { e.preventDefault(); openMenu(t.id, e.clientX, e.clientY); }}
        {...(pin && {
          onDragOver: (e: DragEvent<HTMLDivElement>) => {
            if (!pinDrag) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            const box = e.currentTarget.getBoundingClientRect();
            const after = e.clientY > box.top + box.height / 2;
            // No marker where the drop would leave the order as it is.
            const same = dropOrder(pinDrag, t.id, after).join() === pinIds.join();
            setPinDrop((d) => (same ? null : d?.id === t.id && d.after === after ? d : { id: t.id, after }));
          },
          onDrop: (e: DragEvent<HTMLDivElement>) => { e.preventDefault(); dropPin(); },
        })}>
        {/* Only a session with agents under it has a twisty; CSS shows it on hover or focus, while open, or while an agent runs. */}
        {r.hasChildren && (
          <button type="button" className="session-twist" aria-expanded={r.open} aria-label={`${r.open ? "Hide" : "Show"} agent sessions of ${title}`}
            onClick={() => setParentOpen(t.id, !r.open)}>
            <Icon name={r.open ? "chevron-down" : "chevron"} />
          </button>
        )}
        <button className="session-main" aria-current={t.id === activeId ? "page" : undefined} title={tooltip(t, project, where, state)} onClick={() => onOpen(t.id)}
          onDoubleClick={() => startRename(t.id)}
          onKeyDown={(e) => {
            if (e.key === "F2") { e.preventDefault(); startRename(t.id); return; }
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            e.preventDefault();
            // A parent opens and closes its agents; any other row shows its full title.
            if (r.hasChildren) setParentOpen(t.id, e.key === "ArrowRight");
            else setFullFor(t.id, e.key === "ArrowRight");
          }}>
          <span className="session-content">
            <span className="session-title">{title}</span>
            {options.sub ? (
              <span className={`session-sub ${state?.state ?? ""}`}>{options.sub}</span>
            ) : project && (
              <span className="session-project" title={t.projectRoot ?? undefined}>
                {project}{where && ` · ${where}`}
              </span>
            )}
          </span>
          {state && <span className={`session-state ${state.state}`}><span className="state-label sr-only">{state.label}</span></span>}
          {dot && <span className={`session-dot ${dot}`} role="img" aria-label={DOT_LABEL[dot]} title={DOT_LABEL[dot]} />}
        </button>
        {pin && (
          <span className="pin-grip" aria-hidden="true" title="Drag to reorder" draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              // Firefox starts a drag only with data; the row, not the grip, follows the pointer.
              e.dataTransfer.setData("text/plain", title);
              const rowEl = e.currentTarget.closest<HTMLElement>(".session");
              if (rowEl) {
                const box = rowEl.getBoundingClientRect();
                e.dataTransfer.setDragImage?.(rowEl, e.clientX - box.left, e.clientY - box.top);
              }
              setMenu(null);
              setPinDrag(t.id);
            }}
            onDragEnd={endPinDrag}>
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
              {[9, 15].flatMap((x) => [6.5, 12, 17.5].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.3" fill="currentColor" />))}
            </svg>
          </span>
        )}
        <button
          className="row-more"
          aria-haspopup="menu"
          aria-expanded={menu?.id === t.id}
          aria-label={`More for ${title}`}
          title="More"
          onClick={(e) => {
            if (menu?.id === t.id) return setMenu(null);
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(t.id, r.left, r.bottom + 4);
          }}
        >
          <Icon name="more" />
        </button>
      </div>
    );
  };
  /** A session row and, under its open twisty, its agent sessions at every depth. */
  const tree = (t: Thread, options: RowOptions = {}) =>
    flattenTree(t, children, isOpen).map((r) => row(r, r.depth === 0 ? options : {}));

  return (
    <nav ref={railRef} className="rail" aria-label="Chats and projects">
      <div className="sr-only" aria-live="polite">{pinNote}</div>
      <div className="rail-nav">
        <button type="button" className="rail-nav-btn" title="New session (Ctrl+N)" onClick={onNew}>
          <span className="rail-nav-btn-left"><Icon name="plus" /><span>New session</span></span>
          <kbd className="rail-kbd" aria-hidden="true">Ctrl N</kbd>
        </button>
        {searchOpen || query ? (
          <label className="rail-search-inline">
            <Icon name="search" />
            <input
              ref={searchInputRef}
              className="search"
              type="search"
              placeholder="Filter sessions…"
              aria-label="Search chats"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onBlur={() => { if (!query.trim()) setSearchOpen(false); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.preventDefault(); setQuery(""); setSearchOpen(false); }
              }}
            />
            <button type="button" className="rail-search-clear" aria-label="Close search" onMouseDown={(e) => e.preventDefault()} onClick={() => { setQuery(""); setSearchOpen(false); }}>
              <Icon name="close" />
            </button>
          </label>
        ) : (
          <button type="button" className="rail-nav-btn" aria-label="Search chats" title="Filter sessions here; Ctrl+K opens the command palette" onClick={() => setSearchOpen(true)}>
            <span className="rail-nav-btn-left"><Icon name="search" /><span>Search</span></span>
            <kbd className="rail-kbd" aria-hidden="true">Ctrl K</kbd>
          </button>
        )}
      </div>
      {pinError && (
        <div className="rail-error" role="alert">
          {pinError}
          {guardId && <> <button type="button" className="text-button" onClick={() => { const id = guardId; setPinError(null); setGuardId(null); openWorktreeBlock(id); }}>Open the Worktree block</button></>}
        </div>
      )}
      {menu && threads[menu.id] && (() => {
        const t = threads[menu.id]!.thread;
        return (
          <div ref={menuRef} className="menu row-menu" role="menu" aria-label={`${t.title || "Untitled"} actions`} style={{ left: menu.x, top: menu.y }} onKeyDown={menuKeys}>
            <button role="menuitem" onClick={() => runAction(t.pinned ? "Unpin" : "Pin", call("thread/update", { threadId: t.id, pinned: !t.pinned }))}>
              <Icon name="pin" />{t.pinned ? "Unpin" : "Pin"}
            </button>
            {t.pinned && pinIds.length > 1 && (() => {
              const at = pinIds.indexOf(t.id);
              return (
                <>
                  {at > 0 && (
                    <button role="menuitem" onClick={() => { setMenu(null); movePinBy(t.id, -1); }}>
                      <Icon name="arrow-up" />Move up
                    </button>
                  )}
                  {at >= 0 && at < pinIds.length - 1 && (
                    <button role="menuitem" onClick={() => { setMenu(null); movePinBy(t.id, 1); }}>
                      <Icon name="arrow-down" />Move down
                    </button>
                  )}
                </>
              );
            })()}
            <button role="menuitem" onClick={() => { setMenu(null); startRename(t.id); }}>
              <Icon name="edit" />Rename<kbd>F2</kbd>
            </button>
            {t.projectRoot && window.apollo?.chooseDownloadFolder && (
              <button role="menuitem" title={downloadFolders[t.projectRoot] ? `Downloads from this project open in ${downloadFolders[t.projectRoot]}` : "Downloads from this project open in your usual downloads folder"}
                onClick={() => runAction("Download folder", window.apollo!.chooseDownloadFolder!(t.projectRoot!).then(setDownloadFolders))}>
                <Icon name="folder" />{downloadFolders[t.projectRoot] ? "Change download folder…" : "Set download folder…"}
              </button>
            )}
            {t.projectRoot && downloadFolders[t.projectRoot] && window.apollo?.clearDownloadFolder && (
              <button role="menuitem" onClick={() => runAction("Clear download folder", window.apollo!.clearDownloadFolder!(t.projectRoot!).then(setDownloadFolders))}>
                <Icon name="close" />Use regular downloads
              </button>
            )}
            {menu.confirm ? (
              <div className="menu-confirm">
                <span>Delete this chat? This can't be undone.</span>
                <span className="menu-confirm-actions">
                  <button className="danger" onClick={() => runAction("Delete", call("thread/delete", { threadId: t.id }), t.worktree_v1 ? t.id : undefined)}>Delete</button>
                  <button onClick={() => setMenu({ ...menu, confirm: false })}>Cancel</button>
                </span>
              </div>
            ) : (
              <button role="menuitem" className="danger" title={retentionLockText(t) ?? undefined} onClick={() => { const lock = retentionLockText(t); if (lock) { setMenu(null); setPinError(lock); } else setMenu({ ...menu, confirm: true }); }}>
                <Icon name="trash" />Delete
              </button>
            )}
          </div>
        );
      })()}
      <div className="rail-list">
        {needsYou.length > 0 && (
          <section className="group rail-state needs" aria-label="Needs you">
            <h3 className="rail-section warn">
              Needs you<span className="rail-count">{needsYou.length}</span>
            </h3>
            {needsYou.map((t) => tree(t, { sub: subtitle(t), hideProject: true }))}
          </section>
        )}
        {working.length > 0 && (
          <section className="group rail-state working" aria-label="Working">
            <h3 className="rail-section">
              Working<span className="rail-count">{working.length}</span>
            </h3>
            {working.map((t) => tree(t, { hideProject: true }))}
          </section>
        )}
        {pinned.length > 0 && (
          <section className={`group rail-pinned${pinDrag ? " pin-drag-active" : ""}`}>
            <h3 className="rail-section">Pinned</h3>
            {pinsShown.map((t) => tree(t, { pin: true }))}
            {!q && (pinsHidden.length > 0 || (pinsExpanded && pinned.length > PINS_SHOWN)) && (
              <button type="button" className={`rail-show-more rail-pins-more${pinsHidden.some((t) => t.id === activeId) ? " holds-active" : ""}`} aria-expanded={pinsExpanded} onClick={() => setPinsExpanded(!pinsExpanded)}>
                {pinsExpanded ? "Show less" : `Show ${pinsHidden.length} more`}
                {!pinsExpanded && hiddenPinsDot && <span className={`session-dot ${hiddenPinsDot}`} role="img" aria-label={DOT_LABEL[hiddenPinsDot]} title={DOT_LABEL[hiddenPinsDot]} />}
              </button>
            )}
          </section>
        )}
        <div className="rail-threads-head" ref={organizeRef}>
          <span className="rail-threads-label">{byProjects ? "Sessions" : "Recents"}</span>
          <button type="button" className="rail-organize" aria-haspopup="menu" aria-expanded={organizeOpen} aria-label="Organize sessions"
            title={byProjects ? "Grouped by project. Change" : "Most recent first. Change"} onClick={() => setOrganizeOpen((o) => !o)}>
            <Icon name="more" />
          </button>
          {organizeOpen && (
            <div className="menu rail-organize-menu" role="menu" aria-label="Organize sessions"
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.preventDefault(); setOrganizeOpen(false); organizeRef.current?.querySelector<HTMLElement>(".rail-organize")?.focus(); return; }
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
                const at = items.indexOf(document.activeElement as HTMLElement);
                items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
              }}>
              {([["projects", "By project"], ["recent", "Recent first"]] as const).map(([id, label]) => (
                <button key={id} type="button" role="menuitemradio" aria-checked={workGroup === id} onClick={() => { setWorkGroup(id); setOrganizeOpen(false); }}>
                  <Icon name="check" />{label}
                </button>
              ))}
            </div>
          )}
        </div>
        {byProjects ? projectGroups.map((pg) => {
          const expanded = !!q || !collapsedProjects[pg.key];
          return (
            <section key={pg.key} className="group rail-project-group" aria-label={pg.label}>
              <h3 className="rail-section rail-project-head" title={pg.root ?? undefined}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={`${pg.label}${pg.where ? ` on ${pg.where}` : ""} project chats`}
                  onClick={() => toggleProject(pg.key)}
                  className="rail-bucket-toggle rail-project-toggle"
                >
                  <span className="rail-project-left">
                    <Icon name="folder" />
                    <span className="rail-project-name">{pg.label}</span>
                    {pg.where && <span className="rail-project-where">{pg.where}</span>}
                  </span>
                  <span aria-hidden="true" className={`rail-project-chev${expanded ? " open" : ""}`}><Icon name="chevron" /></span>
                </button>
              </h3>
              {expanded && pg.threads.map((t) => tree(t, { hideProject: true }))}
            </section>
          );
        }) : recents.length > 0 && (
          <section className="group rail-recents" aria-label="Recents">
            {recentsShown.map((t) => tree(t))}
            {!q && (recentsHidden > 0 || (allRecents && recents.length > RECENTS_SHOWN)) && (
              <button type="button" className="rail-show-more" aria-expanded={allRecents} onClick={() => setAllRecents((v) => !v)}>
                {allRecents ? "Show less" : `Show ${recentsHidden} more`}
              </button>
            )}
          </section>
        )}
        {sorted.length === 0 && (
          <div className="rail-empty">
            {q ? "No matching sessions."
              : connState === "open" ? "No sessions yet. Start one with New session."
              : connState === "unauthorized" ? "Sign in to see your sessions."
              : "Your sessions appear once Apollo connects."}
          </div>
        )}
      </div>
      <div className="rail-foot">
        {links.length > 0 && (
          <div className="rail-links" role="group" aria-label="Sidebar tools">
            {links.map((l) => (
              <button key={l.label} type="button" className="rail-link" aria-pressed={l.pressed} title={l.title ? `${l.label} · ${l.title}` : l.label} onClick={l.onClick}>
                <Icon name={l.icon} /><span className="sr-only">{l.label}</span>
              </button>
            ))}
          </div>
        )}
        {footer}
      </div>
    </nav>
  );
}
