import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join, posix } from "node:path";
import type { Runner } from "@apollo/plugin-sdk";
import type { Connection, ConnectionKind, ConnectionTestResult } from "@apollo/protocol";
import type { PluginRegistry } from "./plugins.js";
import { createLocalRunner, type LocalRunnerOptions } from "./runner-local.js";
import { RpcError, type Store } from "./store.js";

/** Connection profiles; `local` runs in-process, other kinds route to the plugin contributing that kind. */
export class Connections {
  constructor(
    private store: Store,
    private plugins: PluginRegistry,
    /** Every `local` runner's hidden env names and file guard. */
    private local: LocalRunnerOptions = {},
  ) {}

  /** First start: one `local` connection named after the machine. */
  ensureDefault(): void {
    if (this.store.listConnections().length > 0) return;
    this.store.putConnection({ id: randomUUID(), kind: "local", name: hostname(), settings: {}, health: "unknown", lastCheckedAt: null, lastError: null });
  }

  require(id: unknown): Connection {
    const c = typeof id === "string" ? this.store.getConnection(id) : null;
    if (!c) throw new RpcError("not_found", `connection not found: ${String(id)}`);
    return c;
  }

  private async validate(kind: ConnectionKind, settings: Record<string, unknown>): Promise<void> {
    if (kind === "local") return;
    const handle = this.plugins.runner(kind);
    if (!handle?.runnerProvider) throw new RpcError("plugin_unavailable", `no active plugin provides connection kind "${kind}"`);
    try {
      await handle.runnerProvider.validateSettings(kind, settings);
    } catch (e) {
      throw new RpcError("invalid_params", (e as Error).message);
    }
  }

  async create(kind: ConnectionKind, name: string, settings: Record<string, unknown>): Promise<Connection> {
    await this.validate(kind, settings);
    return this.store.putConnection({ id: randomUUID(), kind, name, settings, health: "unknown", lastCheckedAt: null, lastError: null });
  }

  async update(id: string, patch: { name?: string; settings?: Record<string, unknown> }): Promise<Connection> {
    const c = this.require(id);
    if (patch.settings) await this.validate(c.kind, patch.settings);
    return this.store.putConnection({ ...c, ...patch });
  }

  delete(id: string): void {
    this.require(id);
    this.store.deleteConnection(id);
  }

  runner(c: Connection, projectRoot: string | null): Runner {
    if (c.kind === "local") return createLocalRunner(projectRoot, this.local);
    const handle = this.plugins.runner(c.kind);
    if (!handle?.runnerProvider) throw new RpcError("plugin_unavailable", `no active plugin provides connection kind "${c.kind}"`);
    return handle.runnerProvider.createRunner(c);
  }

  async test(id: string): Promise<ConnectionTestResult> {
    const c = this.require(id);
    let result: ConnectionTestResult;
    try {
      if (c.kind === "local") {
        const t0 = Date.now();
        const r = await createLocalRunner(null, this.local).exec("echo ok", { timeoutMs: 10_000 });
        result = { ok: r.exitCode === 0, latencyMs: Date.now() - t0, detail: r.exitCode === 0 ? "local shell ok" : r.stderr.trim() || `exit ${r.exitCode}` };
      } else {
        const handle = this.plugins.runner(c.kind);
        if (!handle?.runnerProvider) throw new Error(`no active plugin provides connection kind "${c.kind}"`);
        result = await handle.runnerProvider.test(c);
      }
    } catch (e) {
      result = { ok: false, latencyMs: null, detail: (e as Error).message };
    }
    this.store.putConnection({
      ...c,
      health: result.ok ? "ok" : "error",
      lastCheckedAt: new Date().toISOString(),
      lastError: result.ok ? null : result.detail,
    });
    return result;
  }

  async listDir(id: string, path: string | null): Promise<{ path: string; entries: { name: string; kind: "dir" | "file"; isRepo?: boolean }[] }> {
    const c = this.require(id);
    const runner = this.runner(c, null);
    const dir = path ?? (await runner.home());
    const joinPath = c.kind === "local" ? join : posix.join;
    let raw;
    try {
      raw = await runner.listDir(dir);
    } catch (e) {
      throw new RpcError("not_found", (e as Error).message);
    }
    const entries = await Promise.all(
      raw
        .filter((e): e is typeof e & { kind: "dir" | "file" } => e.kind === "dir" || e.kind === "file")
        .map(async (e) =>
          e.kind === "dir" ? { name: e.name, kind: e.kind, isRepo: (await runner.stat(joinPath(dir, e.name, ".git"))) !== null } : { name: e.name, kind: e.kind },
        ),
    );
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
    return { path: dir, entries };
  }
}
