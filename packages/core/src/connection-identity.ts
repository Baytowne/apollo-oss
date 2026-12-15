// Stable connection identity for plugin tool calls (`ToolContext.connection`): identity facts only, never the per-call
// runner proxy, never settings values. Plugins key cross-call caches (search shell facts, lsp placement) on it.
import { createHash } from "node:crypto";
import type { Connection } from "@apollo/protocol";
import { commandTargetFor, type ToolConnectionIdentity, type ToolConnectionShell } from "@apollo/plugin-sdk";
import type { CommandTarget } from "./command-jobs.js";

/** How `Runner.exec` interprets a command string on `c`: the commands unit's mapping, one source of truth. */
export function connectionShell(c: Pick<Connection, "kind" | "settings">, platform: NodeJS.Platform = process.platform): ToolConnectionShell {
  return commandTargetFor(c, platform).shell;
}

/**
 * The command-job target for a call's connection identity. `commandTargetFor` is a function of the shell alone
 * (sh: POSIX; cmd: a Windows core's local shell; powershell: an SSH connection with the PowerShell shell), so the
 * identity a turn took with its runner fixes the target too, without looking the connection up again.
 */
export function commandTargetForShell(shell: ToolConnectionShell): CommandTarget {
  if (shell === "powershell") return { dialect: "windows", shell, nativePowerShell: true };
  if (shell === "cmd") return { dialect: "windows", shell, nativePowerShell: false };
  return { dialect: "posix", shell: "sh", nativePowerShell: false };
}

/** Sorted-key JSON, so the revision does not depend on the order settings were saved in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/**
 * Opaque digest of what changes how commands run there: kind, shell and the connection's (non-secret) settings. Name,
 * health and lastCheckedAt are left out, so a rename or a health check does not invalidate plugin caches. Only the
 * digest leaves the core; the settings themselves never reach prompts, logs or plugins through it.
 */
export function connectionRevision(c: Pick<Connection, "kind" | "settings">, platform: NodeJS.Platform = process.platform): string {
  const material = JSON.stringify(["apollo.connection-revision_v1", c.kind, connectionShell(c, platform), canonical(c.settings ?? {})]);
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function connectionIdentity(c: Pick<Connection, "id" | "kind" | "settings">, platform: NodeJS.Platform = process.platform): ToolConnectionIdentity {
  return { id: c.id, kind: c.kind, revision: connectionRevision(c, platform), shell: connectionShell(c, platform) };
}
