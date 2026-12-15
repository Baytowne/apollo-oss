// Contained chats (Thread.contained_v1): a security engagement locked inside its own connection. While containment is
// on the chat gets a deny-by-default tool allowlist, no cross-connection access, no provider-native tools, an
// optional ask-before-changes approval rule and a fixed connection; children inherit all of it. Its history is kept:
// delete and clear are refused until RETENTION_LOCK_DAYS after containment last ended (always, while it is on).
import { RETENTION_LOCK_DAYS, type ContainedSettings_v1, type Thread } from "@apollo/protocol";
import { RpcError } from "./store.js";

/** Tools that run on the chat's own connection (agent-tools, code-navigation, git-workspaces, core command jobs). */
const CONNECTION_TOOLS = [
  "bash", "read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "view_image", "view_video", "repo_map", "project_tasks",
  "command_start", "command_read", "command_wait", "command_cancel", "command_artifact",
  "git_status", "git_diff", "git_worktree_add", "git_worktree_remove", "git_task_preview", "git_task_apply", "git_task_undo", "git_task_cleanup",
] as const;
/** Tools that stay inside Apollo's own UI and this chat's agent tree. `artifact` pages render sandboxed with no network. */
const APOLLO_TOOLS = [
  "ask_user", "todo", "task", "subagents", "wait_subagent", "pause_subagent", "resume_subagent", "cancel_subagents", "inject_subagent",
  "runtime_status", "harness_guide", "list_models", "redzone_post", "artifact",
  // Mode controls (plan review, goal): Apollo-internal; without propose_plan a contained chat could not leave plan mode.
  "propose_plan", "goal",
  // Deliberately absent: update_settings (a contained engagement must not change the harness around its own sandbox),
  // usage_status, memory, chat_send and every tool that reaches outside the chat's connection.
] as const;

/** The only tools a contained chat is offered or may run. Everything else (browser, MCP, memory, chats, media, phone, lsp, workspace, skills, any other plugin tool) is removed. */
export const CONTAINED_TOOLS: ReadonlySet<string> = new Set<string>([...CONNECTION_TOOLS, ...APOLLO_TOOLS]);

/**
 * Apollo-internal coordination tools that never change the sandbox, so "Ask before changes" does not stop them: a
 * child's own changes ask in its thread, and checklist or mode updates touch nothing outside Apollo.
 */
export const CONTAINED_APPROVAL_EXEMPT: ReadonlySet<string> = new Set(["todo", "task", "pause_subagent", "resume_subagent", "inject_subagent", "cancel_subagents", "propose_plan", "goal"]);

export const CONTAINED_SCOPE_MAX = 4000;
const DAY_MS = 86_400_000;

export const isContained = (thread: Pick<Thread, "contained_v1"> | null | undefined): boolean => thread?.contained_v1?.on === true;

/** Does a contained chat's non-read call need the owner's approval, whatever the tool policy says? */
export function containedAsks(thread: Pick<Thread, "contained_v1">, name: string, tier: string): boolean {
  return isContained(thread) && thread.contained_v1!.approvals === "mutating" && tier !== "read" && !CONTAINED_APPROVAL_EXEMPT.has(name);
}

/**
 * Models whose own service searches or browses the web as part of every answer, which no request option turns off
 * (Perplexity Sonar, deep-research models, OpenAI search previews, OpenRouter's `:online` variants). A contained turn
 * refuses them instead of letting the provider reach the internet for the agent.
 */
const SEARCHING_MODEL = /(^|[/:-])sonar([-:/]|$)|deep-research|search-preview|-search(-|$)|:online$/i;

/** Why a contained chat cannot run on `model`, or null when it can. */
export function containedModelRefusal(model: string): string | null {
  return SEARCHING_MODEL.test(model)
    ? `${model} searches the web on its own provider's side, which a contained chat does not allow. Choose a model without built-in web search.`
    : null;
}

/** Start/end of a contained chat's retention lock; null when it was never contained. While on, the lock has no end yet. */
export function retentionLock(thread: Pick<Thread, "contained_v1">): { on: boolean; until: Date | null } | null {
  const c = thread.contained_v1;
  if (!c || typeof c.since !== "string") return null;
  if (c.on) return { on: true, until: null };
  const ended = Math.max(Date.parse(c.since) || 0, Date.parse(c.offAt ?? "") || 0);
  return { on: false, until: new Date(ended + RETENTION_LOCK_DAYS * DAY_MS) };
}

/** Readable unlock date, e.g. "Dec 14, 2026" (UTC calendar day, so it never reads earlier than the lock really ends). */
const day = (d: Date) => d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Refuses deleting or clearing `thread` while it, or a contained ancestor (a subagent's parent chain), is retention
 * locked. `what` names the action for the message ("deleted", "cleared").
 */
export function assertNotRetentionLocked(thread: Thread, getThread: (id: string) => Thread | null, what: "deleted" | "cleared", now: number = Date.now()): void {
  const seen = new Set<string>();
  for (let t: Thread | null = thread; t && !seen.has(t.id); t = t.parentThreadId ? getThread(t.parentThreadId) : null) {
    seen.add(t.id);
    const lock = retentionLock(t);
    if (!lock) continue;
    const whose = t.id === thread.id ? "This chat" : `This agent's chat "${t.title}"`;
    if (lock.on)
      throw new RpcError("retention_locked", `${whose} is contained, so its history cannot be ${what}. Turn containment off first; it can be ${what} ${RETENTION_LOCK_DAYS} days after that.`);
    if (lock.until && now < lock.until.getTime())
      throw new RpcError("retention_locked", `${whose} was contained, so its history is kept until ${day(lock.until)} (${RETENTION_LOCK_DAYS} days after containment ended). It cannot be ${what} before then.`);
  }
}

/**
 * The `thread/update` patch for the contained fields, validated like the other fields; undefined when none was given.
 * Turning on stamps `since` only the first time and clears `offAt`; turning off records `offAt` and keeps `since`.
 */
export function containedPatch(thread: Thread, p: Record<string, unknown>, invalid: (msg: string) => never, now: string = new Date().toISOString()): ContainedSettings_v1 | undefined {
  const { contained, containedApprovals, containedScope } = p;
  if (contained === undefined && containedApprovals === undefined && containedScope === undefined) return undefined;
  if (contained !== undefined && typeof contained !== "boolean") invalid("contained must be a boolean");
  if (containedApprovals !== undefined && containedApprovals !== "mutating" && containedApprovals !== "off") invalid("containedApprovals must be one of mutating, off");
  if (containedScope !== undefined && containedScope !== null && typeof containedScope !== "string") invalid("containedScope must be a string or null");
  if (typeof containedScope === "string" && containedScope.length > CONTAINED_SCOPE_MAX) invalid(`containedScope must be at most ${CONTAINED_SCOPE_MAX} characters`);
  const prev = thread.contained_v1 ?? null;
  const on = contained === undefined ? prev?.on ?? false : (contained as boolean);
  if (!prev && !on) {
    // Turning off a chat that was never contained changes nothing and starts no lock.
    if (contained === false && containedApprovals === undefined && containedScope === undefined) return undefined;
    invalid("turn contained on before setting its approvals or scope");
  }
  const next: ContainedSettings_v1 = {
    since: prev?.since ?? now,
    on,
    approvals: (containedApprovals as ContainedSettings_v1["approvals"] | undefined) ?? prev?.approvals ?? "mutating",
  };
  const scope = containedScope === undefined ? prev?.scope : typeof containedScope === "string" && containedScope.trim() ? containedScope : undefined;
  if (scope !== undefined) next.scope = scope;
  // Turning off stamps when it ended; editing an already-off chat's settings keeps that stamp, so the lock never moves.
  if (!on) {
    const offAt = prev?.on ? now : prev?.offAt;
    if (offAt) next.offAt = offAt;
  }
  return next;
}
