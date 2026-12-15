// Validation of `ToolContext.connection` where it crosses the plugin IPC wire.
import type { ToolConnectionIdentity, ToolConnectionShell } from "./types.js";

const SHELLS: readonly ToolConnectionShell[] = ["sh", "cmd", "powershell"];
const KINDS = ["local", "ssh"] as const;
const MAX_FIELD = 256;

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD;

/**
 * A well-formed identity, copied down to its four fields, or undefined. Anything else (a missing or unknown shell,
 * an unknown kind, extra fields) is dropped rather than guessed, so a plugin never caches facts it was not given.
 */
export function toolConnection(value: unknown): ToolConnectionIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (!text(v.id) || !text(v.revision)) return undefined;
  if (!KINDS.includes(v.kind as (typeof KINDS)[number])) return undefined;
  if (!SHELLS.includes(v.shell as ToolConnectionShell)) return undefined;
  return { id: v.id, kind: v.kind as ToolConnectionIdentity["kind"], revision: v.revision, shell: v.shell as ToolConnectionShell };
}
