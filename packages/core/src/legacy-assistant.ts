// The assistant plugin (Juno) was removed from Apollo. Its chats stay in the owner's list as ordinary Chat-mode chats:
// this one-time startup migration drops the plugin's ownership of its threads (the `plugin-threads:assistant` map) and
// their standing persona instructions, puts each thread (and its agents) on the Chat side where Chat mode allows it,
// and cancels the plugin's unfinished background jobs so nothing it queued runs without it. Nothing is deleted:
// threads, items and finished jobs stay. Idempotent: once the ownership map is gone a later start changes nothing.
import type { BackgroundJob, Thread, ThreadId } from "@apollo/protocol";
import { chatRootId } from "./chat-surface.js";
import { isRecord } from "./guards.js";
import type { Store } from "./store.js";

export const LEGACY_ASSISTANT_PLUGIN = "assistant";
const OWNED_KEY = `plugin-threads:${LEGACY_ASSISTANT_PLUGIN}`;
const instructionsKey = (threadId: string) => `plugin-thread-instructions:${threadId}`;
const TERMINAL = new Set(["done", "failed", "cancelled"]);

export interface LegacyAssistantMigration {
  /** Threads the plugin owned that still exist. */
  released: ThreadId[];
  /** Threads (owned ones and their agents) now on the Chat side. */
  toChat: ThreadId[];
  /** Unfinished background jobs of the plugin, now cancelled. */
  jobsCancelled: number;
}

function ownedIds(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const map: unknown = JSON.parse(raw);
    return isRecord(map) ? [...new Set(Object.values(map).filter((v): v is string => typeof v === "string" && v !== ""))] : [];
  } catch {
    return [];
  }
}

/**
 * `isLocal(connectionId)`: whether that connection is the core's own computer. Chat mode needs no project and the local
 * connection, so a thread that has a project or runs elsewhere is released but stays on the Work side.
 */
export function migrateLegacyAssistant(store: Store, isLocal: (connectionId: string) => boolean): LegacyAssistantMigration {
  const raw = store.getKv(OWNED_KEY);
  const owned = new Set(ownedIds(raw).filter((id) => store.getThread(id)));
  const toChat: ThreadId[] = [];
  if (owned.size) {
    const all = store.listThreads();
    const byId = new Map(all.map((t) => [t.id, t]));
    // The owned threads and the agents under them (subagents, background jobs, vibe workers); forks are the owner's own chats.
    const inScope = (t: Thread): boolean => {
      for (let cur: Thread | undefined = t, i = 0; cur && i < 64; i++) {
        if (owned.has(cur.id)) return true;
        if (cur.lineageKind === "fork" || !cur.parentThreadId) return false;
        cur = byId.get(cur.parentThreadId);
      }
      return false;
    };
    for (const t of all) {
      if (!inScope(t) || t.surface_v1 === "chat") continue;
      if (t.projectRoot !== null || !isLocal(t.connectionId)) continue;
      // An agent goes to Chat only with its root chat, so its scratch folder is that chat's.
      if (!owned.has(t.id)) {
        const root = byId.get(chatRootId(t, (id) => byId.get(id)));
        if (!root || root.projectRoot !== null || !isLocal(root.connectionId)) continue;
      }
      // Its place in the chat list (updatedAt) is kept.
      store.appendEvent({ type: "thread/updated", thread: { ...t, surface_v1: "chat" } });
      toChat.push(t.id);
    }
  }
  const jobsCancelled = cancelJobs(store);
  for (const id of ownedIds(raw)) store.deleteKv(instructionsKey(id));
  if (raw !== null) store.deleteKv(OWNED_KEY);
  return { released: [...owned], toChat, jobsCancelled };
}

function cancelJobs(store: Store): number {
  const table = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'background_jobs_v1'").get();
  if (!table) return 0;
  const rows = store.db.prepare("SELECT id, json FROM background_jobs_v1 WHERE plugin_id = ?").all(LEGACY_ASSISTANT_PLUGIN) as { id: string; json: string }[];
  let n = 0;
  for (const row of rows) {
    const job = JSON.parse(row.json) as BackgroundJob & { task?: string; title?: string };
    if (TERMINAL.has(job.status)) continue;
    const at = new Date().toISOString();
    const next = { ...job, status: "cancelled" as const, error: "the assistant plugin was removed", endedAt: at, updatedAt: at };
    const { task: _task, title: _title, ...pub } = next;
    store.appendEvent({ type: "background/updated", job: pub }, () =>
      store.db.prepare("UPDATE background_jobs_v1 SET json = ? WHERE id = ?").run(JSON.stringify(next), row.id));
    n++;
  }
  return n;
}
