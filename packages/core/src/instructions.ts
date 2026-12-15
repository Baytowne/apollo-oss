import type { Runner } from "@apollo/plugin-sdk";
import type { InstructionFile_v1, Thread } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import type { PluginRegistry } from "./plugins.js";
import { CONTEXT_FILE_MAX, loadProjectContext, normalizePath } from "./project-context.js";
import { RpcError } from "./store.js";

/**
 * Desk instruction files: what `instructions/*` shows and edits. Project files are read exactly as the agent's next turn
 * reads them (`loadProjectContext` on the thread's connection); user-level files are the owner's imported AGENTS/RULES
 * copies the workspace-knowledge plugin adds (core host, read only: a re-import replaces them).
 */

const MAX_SAVE_BYTES = 256 * 1024;
/** Why a Claude Code file opens read-only, shown by the clients and given when a save is refused. */
export const CLAUDE_READ_ONLY = "This is Claude Code's file. Apollo reads it for compatibility but never edits it: change it in Claude Code, or put Apollo's instructions in AGENTS.md, which wins a conflict with it.";
export const USER_READ_ONLY = "User-level instruction files are copies Apollo imports from your profile; edit the original and import again.";
export const SAVED_NOTE = "Saved. Apollo reads instruction files at the start of each turn, so this applies from the next message; a reply already running keeps what it loaded.";

const key = (p: string) => (/^[A-Za-z]:/.test(p) ? p.toLowerCase() : p);

/** User-level files the knowledge plugin adds to every turn, when it is running. */
async function userFiles(plugins: PluginRegistry): Promise<InstructionFile_v1[]> {
  const knowledge = plugins.get("workspace-knowledge");
  if (!knowledge || knowledge.state !== "active") return [];
  try {
    const ctx = await knowledge.callRpc("context", {});
    const rules = isRecord(ctx) && Array.isArray(ctx.rules) ? ctx.rules : [];
    return rules.filter(isRecord).filter((r) => typeof r.path === "string" && typeof r.text === "string").map((r) => ({
      path: r.path as string, scope: "user" as const, kind: "apollo" as const, size: null, chars: (r.text as string).length,
      truncated: r.truncated === true, loaded: true, location: "core" as const, editable: false, readOnlyReason_v1: USER_READ_ONLY,
    }));
  } catch {
    return [];
  }
}

/** `instructions/list`: project files in prompt order (outermost first), then user-level files, then the ones left out. */
export async function listInstructions(thread: Thread, runner: Runner, plugins: PluginRegistry): Promise<{ files: InstructionFile_v1[]; budgetChars: number; usedChars: number }> {
  const user = await userFiles(plugins);
  if (!thread.projectRoot) return { files: user, budgetChars: 0, usedChars: 0 };
  // The loader treats an unreadable file as absent; here an unreachable computer or a missing folder is said plainly.
  let st;
  try {
    st = await runner.stat(thread.projectRoot);
  } catch (e) {
    throw new RpcError("plugin_unavailable", `Could not reach this session's computer to read its instruction files: ${(e as Error).message}`);
  }
  if (st?.kind !== "dir") throw new RpcError("not_found", `This session's project folder is missing: ${thread.projectRoot}`);
  const ctx = await loadProjectContext(runner, thread.projectRoot);
  // Claude Code's files (CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md) are read for compatibility, never written.
  const project = ctx.details.map((d): InstructionFile_v1 => {
    if (d.kind === "claude") return { ...d, location: "thread", editable: false, readOnlyReason_v1: CLAUDE_READ_ONLY };
    const editable = d.scope !== "import" || d.loaded;
    return { ...d, location: "thread", editable, ...(editable ? {} : { readOnlyReason_v1: "This import was not loaded, so it cannot be edited here." }) };
  });
  return { files: [...user, ...project], budgetChars: ctx.budget, usedChars: ctx.used };
}

/** The project's own AGENTS.md path (created by `instructions/save` when missing). */
export function projectAgentsPath(thread: Thread): string {
  if (!thread.projectRoot) throw new RpcError("invalid_params", "This session has no project folder, so it has no project instruction files.");
  const root = normalizePath(thread.projectRoot) ?? thread.projectRoot;
  return `${root.replace(/\/$/, "")}/AGENTS.md`;
}

/** A path `instructions/read` and `save` accept: a listed file, or the project's AGENTS.md. Never an arbitrary file. */
async function allowed(thread: Thread, runner: Runner, plugins: PluginRegistry, raw: unknown, forSave: boolean): Promise<{ path: string; file: InstructionFile_v1 | null }> {
  const agents = projectAgentsPath(thread);
  if (raw === undefined) return { path: agents, file: null };
  if (typeof raw !== "string" || !raw) throw new RpcError("invalid_params", "path must be a listed instruction file");
  const want = normalizePath(raw);
  if (!want) throw new RpcError("invalid_params", "path must be absolute");
  if (key(want) === key(agents)) return { path: agents, file: null };
  const { files } = await listInstructions(thread, runner, plugins);
  const file = files.find((f) => key(normalizePath(f.path) ?? f.path) === key(want));
  if (!file) throw new RpcError("invalid_params", "That file is not one of this session's instruction files.");
  if (forSave && !file.editable) throw new RpcError("invalid_params", file.readOnlyReason_v1 ?? "That file cannot be edited here.");
  return { path: file.location === "core" ? file.path : want, file };
}

/** `instructions/read`. */
export async function readInstruction(thread: Thread, runner: Runner, local: Runner, plugins: PluginRegistry, raw: unknown) {
  const { path, file } = await allowed(thread, runner, plugins, raw, false);
  const on = file?.location === "core" ? local : runner;
  const st = await on.stat(path).catch(() => null);
  if (st?.kind !== "file") {
    if (file) throw new RpcError("not_found", `${path} is gone.`);
    return { path, text: "", exists: false, truncated: false };
  }
  const r = await on.readFile(path, { maxBytes: Math.max(CONTEXT_FILE_MAX, MAX_SAVE_BYTES) });
  return { path, text: r.text, exists: true, truncated: r.truncated };
}

/** `instructions/save`. */
export async function saveInstruction(thread: Thread, runner: Runner, plugins: PluginRegistry, raw: unknown, text: unknown) {
  if (typeof text !== "string") throw new RpcError("invalid_params", "text must be a string");
  if (Buffer.byteLength(text) > MAX_SAVE_BYTES) throw new RpcError("invalid_params", `An instruction file can be at most ${MAX_SAVE_BYTES / 1024} KB here.`);
  const { path } = await allowed(thread, runner, plugins, raw, true);
  const existed = (await runner.stat(path).catch(() => null))?.kind === "file";
  await runner.writeFile(path, text);
  return { path, created: !existed, size: Buffer.byteLength(text), note: SAVED_NOTE };
}
