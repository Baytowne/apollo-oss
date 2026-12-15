import type { LspServerConfig } from "./lsp.js";
import type { NavConfig } from "./navigate.js";
import type { PathMapping } from "./paths.js";
import { TS_EXTENSIONS } from "./tsserver.js";

export interface PluginConfig extends NavConfig {
  maxServers: number;
}

const bounded = (v: unknown, fallback: number, min: number, max: number) => (typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const strings = (v: unknown) => (Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : null);

/** Plugin settings with defaults; malformed entries are rejected loudly at activation rather than half-applied. */
export function readConfig(s: Record<string, unknown>): PluginConfig {
  const servers: Record<string, LspServerConfig> = {};
  if (s.servers !== undefined) {
    if (!s.servers || typeof s.servers !== "object" || Array.isArray(s.servers)) throw new Error("code-navigation servers must be an object");
    for (const [name, raw] of Object.entries(s.servers as Record<string, unknown>)) {
      const r = raw as Record<string, unknown> | null;
      const command = strings(r?.command);
      const extensions = strings(r?.extensions);
      if (!command?.length || !extensions?.length || extensions.some((e) => !e.startsWith(".")))
        throw new Error(`code-navigation servers.${name} needs command (non-empty string array) and extensions (like [".ts"])`);
      // The approved pilot is TypeScript: a configured server may replace tsserver for TS/JS files, nothing else.
      const other = extensions.find((e) => !TS_EXTENSIONS.has(e.toLowerCase()));
      if (other) throw new Error(`code-navigation servers.${name}: ${other} is outside the TypeScript/JavaScript pilot`);
      servers[name] = { command, extensions, languageId: typeof r?.languageId === "string" ? r.languageId : undefined, initializationOptions: r?.initializationOptions };
    }
  }
  const pathMappings: PathMapping[] = [];
  if (s.pathMappings !== undefined) {
    if (!Array.isArray(s.pathMappings)) throw new Error("code-navigation pathMappings must be an array");
    for (const raw of s.pathMappings as Record<string, unknown>[]) {
      if (typeof raw?.runnerRoot !== "string" || typeof raw.localRoot !== "string" || !raw.runnerRoot || !raw.localRoot)
        throw new Error("each code-navigation pathMappings entry needs runnerRoot and localRoot");
      pathMappings.push({ runnerRoot: raw.runnerRoot, localRoot: raw.localRoot, connectionId: typeof raw.connectionId === "string" ? raw.connectionId : undefined });
    }
  }
  return {
    idleMs: bounded(s.idleShutdownMs, 5 * 60_000, 10_000, 60 * 60_000),
    maxServers: bounded(s.maxServers, 2, 1, 8),
    requestTimeoutMs: bounded(s.requestTimeoutMs, 60_000, 1000, 10 * 60_000),
    diagnosticsWaitMs: bounded(s.diagnosticsWaitMs, 15_000, 1000, 120_000),
    tsserverPath: typeof s.tsserverPath === "string" && s.tsserverPath ? s.tsserverPath : undefined,
    servers,
    pathMappings,
  };
}
