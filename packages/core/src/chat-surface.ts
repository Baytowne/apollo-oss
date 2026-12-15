import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { threadSurface, type Thread, type ThreadId } from "@apollo/protocol";

/**
 * Chat mode (`Thread.surface_v1 === "chat"`): a simple everyday chat with no project, on the core's own local
 * connection, whose files go in a per-chat scratch folder under the Apollo home. Omitted surface is Work.
 */
export const CHAT_FILES_DIR = "chat-files";

export const isChatThread = (t: Pick<Thread, "surface_v1">): boolean => threadSurface(t) === "chat";

/** The top of a thread's lineage (subagents and forks of a chat share their root chat's folder). */
export function chatRootId(thread: Pick<Thread, "id" | "parentThreadId">, getThread: (id: ThreadId) => Pick<Thread, "id" | "parentThreadId"> | null | undefined): ThreadId {
  let current = thread;
  const seen = new Set<ThreadId>([current.id]);
  while (current.parentThreadId) {
    const parent = getThread(current.parentThreadId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    current = parent;
  }
  return current.id;
}

/** `<home>/chat-files/<rootThreadId>`; the id must be a plain token so it can never leave that folder. */
export function chatScratchDir(home: string, rootId: ThreadId): string {
  if (!/^[A-Za-z0-9_-]+$/.test(rootId)) throw new Error(`invalid thread id for a chat folder: ${rootId}`);
  return join(home, CHAT_FILES_DIR, rootId);
}

/** The Chat thread's working folder, created on first use. */
export function ensureChatScratch(home: string, thread: Pick<Thread, "id" | "parentThreadId">, getThread: (id: ThreadId) => Pick<Thread, "id" | "parentThreadId"> | null | undefined): string {
  const dir = chatScratchDir(home, chatRootId(thread, getThread));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The base folder a thread's runner starts in: a Chat thread's scratch folder when it runs on the core's own (local)
 * connection, else its project root (null: the runner's home). A Chat thread's `projectRoot` itself stays null, so
 * memory scope and project instructions are unaffected. `local` is false for a call routed to another connection,
 * where the core's scratch path does not exist.
 */
export function threadRunnerRoot(
  home: string,
  thread: Pick<Thread, "id" | "parentThreadId" | "surface_v1" | "projectRoot">,
  getThread: (id: ThreadId) => Pick<Thread, "id" | "parentThreadId"> | null | undefined,
  local: boolean,
): string | null {
  return local && thread.projectRoot === null && isChatThread(thread) ? ensureChatScratch(home, thread, getThread) : thread.projectRoot;
}
