import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { ThreadId } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Icon, projectName } from "./common";
import { activity, type Unseen } from "./SessionRail";
import { agentsAtWork } from "./agentsAtWork";
import { commandJobCounts } from "../client/commandJobs";

function readPersisted<T>(key: string, initial: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? initial : (JSON.parse(raw) as T);
  } catch {
    return initial;
  }
}

/** useState mirrored to localStorage as JSON; follows `storage` events for the same key (other windows, Settings). */
export function usePersisted<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readPersisted(key, initial));
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) setValue(readPersisted(key, initial));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  return [value, setValue];
}

export const TAB_BAR_KEY = "apollo.tabBar";
export type TabBarMode = "auto" | "show" | "hide";
export const TAB_BAR_MODES: readonly TabBarMode[] = ["auto", "show", "hide"];
export const TAB_BAR_LABELS: Record<TabBarMode, string> = {
  auto: "Hidden (Pure Codex default)",
  show: "Always show",
  hide: "Hidden",
};
export function isTabBarMode(v: unknown): v is TabBarMode {
  return v === "auto" || v === "show" || v === "hide";
}
export function shouldShowTabs(mode: TabBarMode, _desktop: boolean): boolean {
  return mode === "show";
}

/** The tab `delta` steps from `active`, wrapping; the first tab when nothing is active. */
export function stepTab(tabs: ThreadId[], active: ThreadId | null, delta: number): ThreadId | null {
  if (tabs.length === 0) return null;
  const i = active === null ? -1 : tabs.indexOf(active);
  if (i < 0) return tabs[0]!;
  return tabs[(((i + delta) % tabs.length) + tabs.length) % tabs.length]!;
}

/** Ctrl+1–8 jump to that tab, Ctrl+9 to the last (browser convention). */
export function tabAt(tabs: ThreadId[], digit: number): ThreadId | null {
  return (digit === 9 ? tabs.at(-1) : tabs[digit - 1]) ?? null;
}

export function Tabs({
  tabs,
  activeId,
  unseen,
  expanded,
  onToggleExpand,
  onSelect,
  onClose,
}: {
  tabs: ThreadId[];
  activeId: ThreadId | null;
  unseen: Unseen;
  /** The active tab shows its full title instead of truncating. */
  expanded: boolean;
  onToggleExpand: () => void;
  onSelect: (id: ThreadId) => void;
  /** Only the tab goes: a run in that chat keeps going and stays listed in the sidebar. */
  onClose: (id: ThreadId) => void;
}) {
  const { store } = useApp();
  const threads = useStore(store, (s) => s.threads);
  const connections = useStore(store, (s) => s.connections);
  const commandJobs = useStore(store, (s) => s.commandJobs);
  if (tabs.length === 0) return <div className="tabs" />;
  const agents = agentsAtWork(Object.values(threads).map((v) => v.thread), commandJobCounts(commandJobs, threads));
  return (
    <div className="tabs" role="tablist" aria-label="Open chats">
      {tabs.map((id, i) => {
        const t = threads[id]?.thread;
        if (!t) return null;
        const active = id === activeId;
        const title = t.title || "Untitled";
        const open = active && expanded;
        const state = activity(t, unseen, agents.get(id));
        const where = [projectName(t), connections.length > 1 ? connections.find((c) => c.id === t.connectionId)?.name : null].filter(Boolean).join(" on ");
        const hint = [title, where, state?.label].filter(Boolean).join(" · ");
        const busy = t.status === "running" || t.status === "waiting_approval";
        return (
          <div key={id} className={`tab ${active ? "active" : ""} ${open ? "tab-expanded" : ""}`}>
            <button
              className="tab-main"
              role="tab"
              aria-selected={active}
              title={i < 9 ? `${hint} (Ctrl+${i === tabs.length - 1 && i > 0 ? 9 : i + 1})` : hint}
              onClick={() => onSelect(id)}
              onDoubleClick={() => active && onToggleExpand()}
              onAuxClick={(e) => e.button === 1 && onClose(id)}
            >
              <span className={`dot dot-${state?.state ?? "idle"}`} aria-hidden="true" />
              <span className="tab-title">{title}</span>
              {state && <span className="sr-only">, {state.label}</span>}
              {open && where && <span className="tab-project">{where}</span>}
            </button>
            {active && (
              <button
                className="tab-expand"
                aria-expanded={expanded}
                aria-label={expanded ? "Collapse tab title" : "Show full tab title"}
                title={expanded ? "Collapse title" : "Show full title"}
                onClick={onToggleExpand}
              >
                <span className="caret" />
              </button>
            )}
            <button className="tab-close" aria-label={`Close ${title}`} title={busy ? "Close tab; the run keeps going (Ctrl+W)" : "Close tab (Ctrl+W)"} onClick={() => onClose(id)}>
              <Icon name="close" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
