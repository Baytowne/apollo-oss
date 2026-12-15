// Unsent composer text, and carrying it (with the new-chat draft and the open chat/tabs) across an in-place reload of the
// web app: an update that swaps the page keeps what you were typing.
import type { ThreadId } from "@apollo/protocol";
import type { Store } from "../client/store";
import type { NewChatDraft } from "./NewChat";

/** Unsent text per chat, kept across tab switches for this window's lifetime (Composer reads and writes it). */
export const drafts = new Map<ThreadId, string>();

export const RELOAD_KEY = "apollo.reloadState.v1";
const TABS_KEY = "apollo.tabs";
const ACTIVE_KEY = "apollo.activeTab";

interface ReloadSnapshot {
  v: 1;
  drafts: [ThreadId, string][];
  newChat: Partial<NewChatDraft> | null;
  tabs: string | null;
  activeTab: string | null;
}

/** Any composer holds something unsent: chat drafts, or the new chat's text or files. */
export function hasUnsentText(store: Store): boolean {
  for (const text of drafts.values()) if (text.trim()) return true;
  const n = store.getState().newChat;
  return !!n && (!!n.text.trim() || n.attachments.length > 0);
}

/** What of the new-chat draft survives a reload: its choices, text and uploaded files; never a send in flight. */
function storableNewChat(n: NewChatDraft | null): Partial<NewChatDraft> | null {
  if (!n) return null;
  const { created: _created, error: _error, busy: _busy, attachments, ...rest } = n;
  // Previews are blob: URLs owned by this page; files still uploading have no id to send yet.
  return { ...rest, attachments: attachments.filter((a) => a.id !== null).map(({ preview: _preview, ...a }) => a) };
}

/** Saves the drafts and the open chat/tabs to sessionStorage, which outlives a reload of this window but not the app. */
export function persistForReload(store: Store): void {
  const snapshot: ReloadSnapshot = {
    v: 1,
    drafts: [...drafts].filter(([, text]) => text),
    newChat: storableNewChat(store.getState().newChat),
    tabs: localStorage.getItem(TABS_KEY),
    activeTab: localStorage.getItem(ACTIVE_KEY),
  };
  try {
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(snapshot));
  } catch (e) {
    console.error("[apollo:web] could not save drafts before reloading:", e);
  }
}

let restoredNewChat: Partial<NewChatDraft> | null = null;
let restoredOnce = false;

/**
 * Run once before the app renders: puts saved drafts back and the open chat/tabs where App reads them. The new-chat draft
 * waits for `takeRestoredNewChat`. A second call in the same page does nothing, so drafts never duplicate.
 *
 * In a plain browser the snapshot is forgotten at once, so a later plain reload does not resurrect text sent meanwhile.
 * In the desktop app (`keep`) an in-place swap is still on trial while this runs: if it fails, the previous web app loads
 * back and must find the snapshot too. The main process clears it once the swap settles (see `clearReloadState`).
 */
export function restoreAfterReload(keep: boolean = typeof window !== "undefined" && !!window.apollo): boolean {
  if (restoredOnce) return false;
  restoredOnce = true;
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(RELOAD_KEY);
    if (!keep) sessionStorage.removeItem(RELOAD_KEY);
  } catch {
    return false;
  }
  if (!raw) return false;
  let s: ReloadSnapshot;
  try {
    s = JSON.parse(raw) as ReloadSnapshot;
  } catch {
    return false;
  }
  if (s?.v !== 1) return false;
  for (const [id, text] of Array.isArray(s.drafts) ? s.drafts : []) {
    if (typeof id === "string" && typeof text === "string" && text && !drafts.has(id)) drafts.set(id, text);
  }
  if (typeof s.tabs === "string") localStorage.setItem(TABS_KEY, s.tabs);
  if (typeof s.activeTab === "string") localStorage.setItem(ACTIVE_KEY, s.activeTab);
  if (s.newChat && typeof s.newChat === "object") {
    // Negative keys never collide with the ones this page hands out from 0.
    const attachments = (s.newChat.attachments ?? []).map((a, i) => ({ ...a, key: -1 - i }));
    restoredNewChat = { ...s.newChat, attachments };
  }
  return true;
}

/** The new-chat draft saved before the reload, once; App sets it after clearing the store for its core. */
export function takeRestoredNewChat(): Partial<NewChatDraft> | null {
  const n = restoredNewChat;
  restoredNewChat = null;
  return n;
}

/** Forgets the saved snapshot: the reload it was for has settled, or never happened. */
export function clearReloadState(): void {
  try {
    sessionStorage.removeItem(RELOAD_KEY);
  } catch {
    // Storage unavailable: nothing was saved either.
  }
}

/** Tests only: a fresh page's module state. */
export function resetRestoreForTest(): void {
  restoredOnce = false;
  restoredNewChat = null;
}
