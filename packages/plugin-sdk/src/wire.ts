// IPC frames between the host (core) and a plugin process. See docs/BUILD.md.
import type { ToolContent } from "@apollo/protocol";
import type { ModelCompleteEvent, PluginManifest, ProviderEvent, ToolConnectionIdentity, ThreadApproval, ThreadApprovalDecision, ThreadApprovalResolved, ThreadEnsureOptions, ThreadPromptInput, ThreadReply } from "./types.js";

export type CallTarget = "tool" | "provider" | "runner" | "memory" | "rpc" | "threads" | "plugins" | "models";
export type LogLevel = "info" | "warn" | "error";

export interface CallFrame {
  t: "call";
  id: number;
  target: CallTarget;
  method: string;
  params: unknown;
  /** True when an RPC has a connection-scoped Runner, served by the host. */
  runner?: boolean;
}
export interface ResultFrame { t: "result"; id: number; result: unknown }
export interface ErrorFrame { t: "error"; id: number; message: string; data?: unknown }

/** `params` of a `tool` call. */
export interface ToolCallParams {
  input: unknown;
  /** `connection` is absent from older cores; the plugin side validates it with `toolConnection`. */
  ctx: { threadId: string; toolCallId: string; projectRoot: string | null; connection?: ToolConnectionIdentity };
}

/**
 * `params` of `runner` calls to the plugin: `validateSettings` ⇒ `{ kind, settings }`,
 * `test`/`createRunner` ⇒ the `Connection`, `runner.<op>` ⇒ `{ runnerId, args }`.
 * `memory`: `scopeVersion` ⇒ `{}` (the backend's `MemoryBackend.scopeVersion`, 0 when unset), `recall`/`retain` ⇒ the
 * request, `mentalModels` ⇒ `{ projectTag }`, `invalidate` ⇒ `{ ids, reason }`.
 */
export interface RunnerOpParams {
  runnerId: string;
  args: unknown[];
  /** `runner.exec` only: the host wants `exec_output` frames (from `ExecOptions.onOutput`) for this call. */
  streamOutput?: boolean;
}

export const RUNNER_OPS = ["exec", "readFile", "writeFile", "stat", "listDir", "home"] as const;
export type RunnerOp = (typeof RUNNER_OPS)[number];
export const isRunnerOp = (s: string): s is RunnerOp => (RUNNER_OPS as readonly string[]).includes(s);

/**
 * `params` of a plugin→host `runner` call: `callId` is the id of the host→plugin
 * tool call whose runner should serve it.
 */
export interface HostRunnerParams {
  callId: number;
  args: unknown[];
  /** `exec` only: the plugin passed `ExecOptions.onOutput`; the host answers with `exec_output` frames for this call. */
  streamOutput?: boolean;
}

/**
 * Live exec output for one in-flight runner call, in either direction: host→plugin for a plugin's `runner` call
 * (`id` is that call's id), plugin→host for a runner plugin serving `runner.exec` (`id` is the host's call id).
 */
export interface ExecOutputFrame { t: "exec_output"; id: number; stream: "stdout" | "stderr"; text: string }

/**
 * `params` of plugin→host `threads` calls (`ctx.threads`, needs the `agent` permission): `ensure` ⇒ `{ key, opts }`,
 * `prompt` ⇒ `{ threadId, input }`, `subscribe`/`unsubscribe` ⇒ `{ threadId }`. While subscribed, the host sends a
 * `reply` frame for each completed turn in that thread. `watchApprovals`/`unwatchApprovals` ⇒ `{ threadId }`: while
 * watched, the host sends `approval` and `approval_resolved` frames. `resolveApproval` ⇒ `{ threadId, requestId, decision }`.
 */
export type ThreadsCallParams =
  | { key: string; opts: ThreadEnsureOptions }
  | { threadId: string; input: ThreadPromptInput }
  | { threadId: string; requestId: string; decision: ThreadApprovalDecision }
  | { threadId: string };

/** `params` of a plugin→host `plugins` call (`ctx.plugins.call`, needs the `plugins` permission); method is `call`. */
export interface PluginsCallParams { pluginId: string; method: string; params: unknown }

/**
 * A plugin→host `models` call (`ctx.models`, needs the `models` permission): `list` ⇒ `{}`, `complete` ⇒ the request
 * without its signal. While a `complete` runs the host sends a `model_event` frame per event; the call's `result` (null)
 * or `error` ends it. The plugin stops it early with a `cancel` frame for the call's id.
 */
export interface ModelEventFrame { t: "model_event"; id: number; event: ModelCompleteEvent }

export type HostToPlugin =
  | { t: "init"; manifest: PluginManifest; settings: Record<string, unknown>; secrets: Record<string, string> }
  | CallFrame
  | { t: "cancel"; id: number }
  | ResultFrame
  | ErrorFrame
  | { t: "reply"; threadId: string; reply: ThreadReply }
  | { t: "approval"; threadId: string; approval: ThreadApproval }
  | { t: "approval_resolved"; threadId: string; resolved: ThreadApprovalResolved }
  | ExecOutputFrame
  | ModelEventFrame
  | { t: "shutdown" };

export type PluginToHost =
  | { t: "ready" }
  | ResultFrame
  | ErrorFrame
  | { t: "stream"; id: number; event: ProviderEvent }
  | { t: "progress"; id: number; content: ToolContent }
  | ExecOutputFrame
  | (CallFrame & { target: "runner" | "threads" | "plugins" | "models" })
  /** Stops the plugin's own `models` call `id` (ctx.models.complete aborted). */
  | { t: "cancel"; id: number }
  | { t: "log"; level: LogLevel; message: string };
