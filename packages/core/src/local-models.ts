import type { ToolDefinition } from "@apollo/plugin-sdk";

/**
 * Models that run on the owner's own machine (Ollama). Every prompt token is time the owner waits, a side request evicts
 * the chat's prompt cache, and single-slot models only fit one at a time, so these get a small prompt, a compact tool set
 * and no side requests of their own.
 */
export const isLocalModel = (model: string): boolean => model.startsWith("ollama/") && !/[:-]cloud$/.test(model);

/**
 * Pooled local router endpoints (e.g. `ollama/@mini/Local-Auto`, `Local-Fast`, `Local-Code`, `Local-Deep`).
 * These front warm multi-context local slots with proper tool support, so they receive web and subagent tools with
 * compact descriptions while still keeping the lean system prompt.
 */
const LOCAL_ROUTER_RE = /^ollama\/@[^/]+\/Local-(?:Auto|Fast|Code|Deep|Swarm)$/;
const MULTI_SLOT_LOCAL_RE = /^ollama\/@[^/]+\/Local-(?:Auto|Fast|Code|Swarm)$/;

export const isLocalRouterModel = (model: string): boolean => LOCAL_ROUTER_RE.test(model);

/** Multi-slot warm local models that can queue concurrent subagents and stay resident between tasks. */
export const isMultiSlotLocalModel = (model: string): boolean => MULTI_SLOT_LOCAL_RE.test(model);

export const LEAN_IDENTITY = `You are a capable assistant in Apollo, running on a local model. Work toward what the owner actually wants and finish it. Read, change and run things with your tools instead of guessing, and check the result. If something is not where you expected, look once or twice, then say so and stop. Never report something you have not seen. Be direct, in plain language. Ask only when the decision is truly the owner's.`;

export const LEAN_SUBAGENT = "You are a subagent on a delegated task. Work on your own, then end with a short report of what you did, what you found and what you could not finish.";

/**
 * A local chat compacts by here at the latest, however large its window: writing falls with depth (Flint on the M6: 61
 * tok/s at 3K tokens, 31 at 54K, 24 at 80K), while one big request can still use the whole window.
 */
export const LOCAL_COMPACT_TOKENS = 80_000;

/** Which machine and shell the tools reach: without it a model guesses, and writes `ls -la` for PowerShell. */
export function leanMachine(name: string | null, shell: "sh" | "cmd" | "powershell" | null): string {
  const where = name ? `"${name}"` : "this chat's connection";
  if (shell === "powershell") return `Your tools run on ${where}: Windows. bash commands run in PowerShell, so use PowerShell syntax and Windows paths.`;
  if (shell === "cmd") return `Your tools run on ${where}: Windows. bash commands run in cmd.exe, so use cmd syntax and Windows paths.`;
  return `Your tools run on ${where}: bash commands run in a POSIX shell.`;
}

/** Most of a project's instruction files that a lean prompt carries. */
export const LEAN_PROJECT_CHARS = 4_000;

/** Enough to do real work on files and commands; everything else costs prompt time on every request. */
const LEAN_TOOLS = new Set(["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "bash", "command_start", "command_read", "command_wait", "ask_user", "todo", "propose_plan", "artifact"]);

/** Pooled local router models also get web research, real Apollo subagent orchestration, and Redzone posting. */
const ROUTER_EXTRA_TOOLS = new Set([
  "web_search", "web_fetch", "browser_open", "browser_extract",
  "task", "subagents", "wait_subagent", "inject_subagent", "pause_subagent", "resume_subagent", "cancel_subagents",
  "chat_send", "redzone_post", "list_models", "usage_status",
]);

const LEAN_DESC_MAX = 320;

function compactDescription(tool: ToolDefinition): string {
  if (tool.description.length <= LEAN_DESC_MAX) return tool.description;
  if (tool.name === "task") {
    const rolesProp = (tool.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.role;
    const roleList = Array.isArray(rolesProp?.enum) && rolesProp.enum.length ? ` Roles: ${rolesProp.enum.join(", ")}.` : "";
    return `Delegate work to a visible child thread. Set detached:true for parallel swarm workers (end turn after dispatching). Pass role or model (from list_models).${roleList}`;
  }
  const sentence = tool.description.slice(0, LEAN_DESC_MAX).replace(/\s+\S*$/, "");
  return `${sentence}…`;
}

/** The lean subset of `tools`, keeping any `connection` input but not its long description. */
export function leanTools(tools: readonly ToolDefinition[], model = ""): ToolDefinition[] {
  const router = isLocalRouterModel(model);
  return tools.filter((t) => LEAN_TOOLS.has(t.name) || (router && ROUTER_EXTRA_TOOLS.has(t.name))).map((tool) => {
    const props = tool.inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
    const compact = router && ROUTER_EXTRA_TOOLS.has(tool.name) ? compactDescription(tool) : tool.description;
    if (!props?.connection) return compact === tool.description ? tool : { ...tool, description: compact };
    return {
      ...tool,
      description: compact,
      inputSchema: { ...tool.inputSchema, properties: { ...props, connection: { ...props.connection, description: "Run this call on that machine; give absolute paths." } } },
    };
  });
}
