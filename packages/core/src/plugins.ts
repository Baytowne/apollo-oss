import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadManifest, spawnPlugin } from "@apollo/plugin-sdk";
import { DEFAULT_ASK_RULES, type AskRule } from "./approval.js";
import type { MemoryBackend, PluginCallsHost, PluginCapability, PluginDefinition, PluginHandle, PluginManifest, PluginThreadsHost, SignInContribution, ToolDefinition } from "@apollo/plugin-sdk";
import type { ConnectionKind, MemoryBackendStatus, PluginOrigin_v1, PluginSecretInfo, PluginSummary } from "@apollo/protocol";
import { activateBuiltin, builtinContext, checkBuiltin, type BuiltinPlugin } from "./builtin-plugin.js";
import { ModelCatalog } from "./model-catalog.js";
import { ModelsHost } from "./plugin-models.js";

const MAX_RESTARTS = 3;
/** `applyLive`: how long a restart waits on a call that slipped in before its gate closed. */
const LIVE_DRAIN_MS = 30_000;

interface Entry {
  id: string;
  manifestPath: string | null;
  manifest: PluginManifest | null;
  handle: PluginHandle | null;
  state: PluginSummary["state"];
  error: string | null;
  restarts: number;
  /** Bumped by each deliberate stop, so the exit and a pending crash restart of the stopped process do nothing. */
  gen: number;
  /** Built into the core (`addBuiltin`): activated in-process, never spawned, never an in-app install. */
  builtin?: BuiltinPlugin;
}

export interface PluginStartOptions {
  /** Read at every spawn (including crash restarts), so it sees persisted settings changes. */
  settings(pluginId: string): Record<string, unknown>;
  disabled: string[];
  env: NodeJS.ProcessEnv;
  /** Apollo's own plugins folder (`<repoRoot>/plugins`): a plugin found there is bundled, any other folder the owner added. */
  bundledDir?: string;
  /** The owner's pinned grant for a plugin installed in-app; a manifest asking beyond it does not start. Undefined: not pinned. */
  granted?(pluginId: string): { permissions: string[]; secretRefs: string[] } | undefined;
  /** Owner-saved secret values, read at every spawn; each overrides the env var of the same name for that plugin only. */
  secrets?(pluginId: string): Record<string, string>;
}

const log = (level: string, msg: string) => console.error(`[apollo:core] ${level === "info" ? "" : `${level}: `}${msg}`);

/** The `id` an unreadable manifest names, when its JSON parses at all; else "". */
function rawId(manifestPath: string): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    return typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string" ? raw.id : "";
  } catch {
    return "";
  }
}

/** Manifests in `<repoRoot>/plugins/*` plus each configured plugin directory. */
export function discoverManifests(repoRoot: string, extraDirs: string[]): string[] {
  const dirs: string[] = [];
  const pluginsDir = join(repoRoot, "plugins");
  if (existsSync(pluginsDir))
    for (const d of readdirSync(pluginsDir, { withFileTypes: true })) if (d.isDirectory()) dirs.push(join(pluginsDir, d.name));
  dirs.push(...extraDirs);
  return dirs.map((d) => join(d, "apollo.plugin.json")).filter((p) => existsSync(p));
}

/**
 * Default settings plugins contribute for another plugin (`contributes.settingsFor[target]`), from every manifest not in
 * `disabled` and not installed in-app (`installed`: ids with an in-app install grant). Only plugins shipped in the repo or
 * hand-listed by the owner may shape another plugin's settings: a contributed `serviceTokens` rule, for one, decides where
 * mcp-bridge sends a secret. The owner's own settings for the target are applied over them.
 */
export function contributedSettings(manifests: PluginManifest[], target: string, disabled: readonly string[], installed: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of manifests) {
    if (m.id === target || disabled.includes(m.id) || installed.includes(m.id)) continue;
    const s = m.contributes.settingsFor?.[target];
    if (s && typeof s === "object" && !Array.isArray(s)) Object.assign(out, s);
  }
  return out;
}

/**
 * Ids a home the core creates starts with disabled: every discovered or built-in manifest marked `offByDefault`. A folder
 * whose id is built in now is left out (the built-in's own manifest decides).
 */
export function offByDefaultIds(discovered: PluginManifest[], builtins: readonly PluginManifest[] = []): string[] {
  const builtinIds = new Set(builtins.map((m) => m.id));
  return [...new Set([...discovered.filter((m) => !builtinIds.has(m.id)), ...builtins].filter((m) => m.offByDefault === true).map((m) => m.id))];
}

/** Every readable manifest, read once at boot before any plugin starts; an unreadable one is reported when the registry loads it. */
export function readManifests(manifestPaths: string[]): PluginManifest[] {
  return manifestPaths.flatMap((path) => {
    try {
      return [loadManifest(path)];
    } catch {
      return [];
    }
  });
}

/** The sign-in an enabled `owner-auth` plugin declares, before plugins start (the web sign-in is built first); never an in-app install's. */
export function declaredSignIn(manifests: PluginManifest[], disabled: readonly string[], installed: readonly string[] = []): SignInContribution | null {
  return manifests.find((m) => !disabled.includes(m.id) && !installed.includes(m.id) && m.contributes.capabilities?.includes("owner-auth") && m.contributes.signIn)?.contributes.signIn ?? null;
}

/** Supervises plugin processes and indexes them by tool, provider, runner kind and memory. */
export class PluginRegistry {
  private entries = new Map<string, Entry>();
  private stopping = false;
  /** From `start`; reused by every later start of a plugin. */
  private opts: PluginStartOptions | null = null;
  private disabled = new Set<string>();
  /** Plugins awaiting their ready frame; they already hold their provider ids. */
  private starting = new Set<Entry>();
  /** Tail of the serialized lifecycle changes (`apply`, crash restarts). */
  private lifecycle = Promise.resolve();
  /** Open plugin changes (`hold`); `released` resolves when the count drops to zero. */
  private holds = 0;
  private released = Promise.withResolvers<void>();
  /** `applyLive`: plugins waiting for their own work in flight before a change (count of changes waiting). */
  private draining = new Map<string, number>();
  /** `applyLive`: plugins restarting right now; new calls on them wait for the gate. */
  private changing = new Map<string, Promise<void>>();
  /** The newest `disabled` list a live change was asked with, so a change that waited longer never applies an older one. */
  private latestDisabled: string[] | null = null;
  /** Per-tool policy from settings; `deny` hides the tool from the model and from execution. */
  toolPolicy: Record<string, "allow" | "ask" | "deny"> = {};
  /** The owner's gates (Settings → Access, `askBefore_v1`): ask before these commands at every access level. */
  askBefore: readonly AskRule[] = DEFAULT_ASK_RULES;
  /** When false no memory backend is offered to the agent or RPC. */
  memoryEnabled = true;
  /**
   * The core's built-in memory (`LocalMemory`, set by bin.ts): serves chats when no memory plugin is enabled. Null
   * (hosts and tests that never set it) keeps memory plugin-only.
   */
  localMemory: MemoryBackend | null = null;
  /** Cached model catalog across all active providers, invalidated on plugin lifecycle and provider state changes. */
  readonly modelCatalog = new ModelCatalog(this);
  /** `ctx.threads` calls wait here until the core has its agent (plugins start first). */
  private threadsHost = Promise.withResolvers<PluginThreadsHost>();
  private readonly threads: PluginThreadsHost = {
    background: async (...a) => {
      const host = await this.threadsHost.promise;
      if (!host.background) throw new Error("background jobs are not available on this core");
      return host.background(...a);
    },
    backgroundJobs: async (...a) => {
      const host = await this.threadsHost.promise;
      if (!host.backgroundJobs) throw new Error("background jobs are not available on this core");
      return host.backgroundJobs(...a);
    },
    cancelBackground: async (...a) => {
      const host = await this.threadsHost.promise;
      if (!host.cancelBackground) throw new Error("background jobs are not available on this core");
      return host.cancelBackground(...a);
    },
    ensure: async (...a) => (await this.threadsHost.promise).ensure(...a),
    prompt: async (...a) => (await this.threadsHost.promise).prompt(...a),
    subscribe: async (...a) => (await this.threadsHost.promise).subscribe(...a),
    watchApprovals: async (...a) => (await this.threadsHost.promise).watchApprovals(...a),
    resolveApproval: async (...a) => (await this.threadsHost.promise).resolveApproval(...a),
  };

  /** `ctx.plugins.call` (plugins with the `plugins` permission): only RPCs the target lists in `contributes.exports`. */
  readonly calls: PluginCallsHost = {
    call: async (from, pluginId, method, params) => {
      const target = this.get(pluginId);
      if (!target) throw new Error(`plugin ${pluginId} is not running`);
      if (!target.manifest.contributes.exports?.includes(method)) throw new Error(`plugin ${pluginId} does not export ${method} to other plugins (asked by ${from})`);
      return target.callRpc(method, params);
    },
  };

  /** Resolved when `start` has started every plugin, so `ctx.models.list` sees the whole catalog. */
  private started = Promise.withResolvers<void>();
  /**
   * `ctx.models` (plugins with the `models` permission): tool-less text completions on the owner's models. Refused to a
   * plugin installed in-app whatever its grant says, as capabilities are: it would spend the owner's accounts.
   */
  readonly models = new ModelsHost({
    refusal: (id) => {
      const e = this.entries.get(id);
      if (!e?.manifest?.permissions.includes("models")) return `plugin ${id} needs the "models" permission to use ctx.models`;
      if (this.installedInApp(id)) return `plugin ${id} was installed in the app; ctx.models is only for plugins shipped with Apollo or listed by the owner`;
      return null;
    },
    catalog: async () => (await this.modelCatalog.list()).enriched,
    provider: (providerId) => this.provider(providerId),
    installedInApp: (id) => this.installedInApp(id),
    ready: () => this.started.promise,
  });

  /** Whether the model's provider declares its models take no tools (`contributes.textOnly`): the agent offers them none. */
  textOnlyModel(model: string): boolean {
    return this.provider(model.split("/")[0] ?? "")?.manifest.contributes.textOnly === true;
  }

  /** Serves `ctx.threads` (plugins with the `agent` permission) from now on. */
  serveThreads(host: PluginThreadsHost): void {
    this.threadsHost.resolve(host);
  }

  /**
   * Registers a plugin built into the core, before `start`: an in-process `PluginDefinition` served as a `PluginHandle`.
   * `start` activates it first (unless disabled) with `ctx.settings` from `opts.settings(id)` and the same secrets a spawn
   * would get; discovery then ignores any folder with its id. A settings change or `apply` rebuilds its ctx.
   */
  addBuiltin(def: PluginDefinition, manifest: PluginManifest): void {
    if (this.opts) throw new Error(`built-in ${manifest.id} must be registered before plugins start`);
    if (this.entries.has(manifest.id)) throw new Error(`built-in ${manifest.id} is already registered`);
    const builtin = { def, manifest };
    checkBuiltin(builtin);
    this.entries.set(manifest.id, { id: manifest.id, manifestPath: null, manifest, handle: null, state: "disabled", error: null, restarts: 0, gen: 0, builtin });
  }

  /** Whether the id is a plugin built into the core. */
  isBuiltin(id: string): boolean {
    return Boolean(this.entries.get(id)?.builtin);
  }

  /** Installed in-app (an install grant pins it). A built-in never is, whatever config.plugins.granted holds. */
  private installedInApp(id: string): boolean {
    return !this.entries.get(id)?.builtin && this.opts?.granted?.(id) !== undefined;
  }

  /** Registers an already-running handle (in-process fakes in tests). */
  add(handle: PluginHandle): void {
    const m = handle.manifest;
    this.entries.set(m.id, { id: m.id, manifestPath: null, manifest: m, handle, state: "active", error: null, restarts: 0, gen: 0 });
    this.modelCatalog.invalidate([m.id]);
  }

  async start(manifestPaths: string[], opts: PluginStartOptions): Promise<void> {
    this.opts = opts;
    this.disabled = new Set(opts.disabled);
    // Every manifest first, so each spawn sees what the others contribute to it (secretRefsFor); then all start in discovery order.
    const fresh: Entry[] = [];
    const builtins = [...this.entries.values()].filter((e) => e.builtin && !e.handle);
    for (const manifestPath of manifestPaths) {
      let manifest: PluginManifest;
      try {
        manifest = loadManifest(manifestPath);
      } catch (e) {
        const id = basename(dirname(manifestPath));
        // A stale copy of a plugin that is built in now (an old plugins/<id> folder, a dist without its source).
        if (this.isBuiltin(id) || this.isBuiltin(rawId(manifestPath))) {
          log("info", `plugin ${this.isBuiltin(id) ? id : rawId(manifestPath)}: built in now; folder ignored (${manifestPath})`);
          continue;
        }
        log("error", `plugin ${id}: ${(e as Error).message}`);
        this.entries.set(id, { id, manifestPath, manifest: null, handle: null, state: "error", error: (e as Error).message, restarts: 0, gen: 0 });
        continue;
      }
      if (this.isBuiltin(manifest.id)) {
        log("info", `plugin ${manifest.id}: built in now; folder ignored (${manifestPath})`);
        continue;
      }
      if (this.entries.has(manifest.id)) {
        log("warn", `plugin ${manifest.id}: duplicate manifest ${manifestPath} ignored`);
        continue;
      }
      const entry: Entry = { id: manifest.id, manifestPath, manifest, handle: null, state: "disabled", error: null, restarts: 0, gen: 0 };
      this.entries.set(manifest.id, entry);
      fresh.push(entry);
    }
    // Built-ins first, so they keep their provider ids ahead of any spawned plugin.
    for (const entry of builtins) if (!this.disabled.has(entry.id)) await this.activate(entry);
    await Promise.all(fresh.map((entry) => (this.disabled.has(entry.id) ? undefined : this.spawn(entry))));
    this.modelCatalog.invalidate();
    this.started.resolve();
  }

  /**
   * Secret names other plugins route to this one (`contributes.secretRefsFor`), from enabled plugins that have no
   * in-app install grant (shipped in the repo or hand-listed); only for a target with the `secrets` permission.
   */
  contributedSecretRefs(id: string): string[] {
    if (!this.entries.get(id)?.manifest?.permissions.includes("secrets")) return [];
    const out = new Set<string>();
    for (const e of this.entries.values()) {
      if (e.id === id || this.disabled.has(e.id) || this.installedInApp(e.id)) continue;
      for (const name of e.manifest?.contributes.secretRefsFor?.[id] ?? []) if (typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out.add(name);
    }
    return [...out];
  }

  /** The manifest's secret names plus contributed ones. */
  private secretRefsOf(id: string): string[] {
    return [...new Set([...(this.entries.get(id)?.manifest?.secretRefs ?? []), ...this.contributedSecretRefs(id)])];
  }

  /**
   * Brings the named plugins in line with `disabled` and their current settings: stops each, then starts the enabled ones
   * from a freshly read manifest. Serialized with other lifecycle changes; unknown ids are ignored.
   */
  apply(ids: string[], disabled: string[]): Promise<void> {
    return this.serialize(() => this.applyNow(ids, disabled));
  }

  /**
   * A plugin change applied without waiting on unrelated chats (settings, a saved key, enable/disable). Each named plugin
   * restarts the next moment nothing is in flight in it: a chat's running tool call or model request on that plugin
   * finishes first, and every other chat goes on untouched. Only for the restart itself (about a second) do new tool
   * calls and model requests on those plugins wait (`readyForTool`, `readyForModel`). Resolves once they are restarted.
   */
  applyLive(ids: string[], disabled: string[]): Promise<void> {
    this.latestDisabled = disabled;
    const entries = ids.flatMap((id) => this.entries.get(id) ?? []);
    if (!entries.length) return this.apply(ids, disabled);
    for (const e of entries) this.draining.set(e.id, (this.draining.get(e.id) ?? 0) + 1);
    const drained = Promise.all(entries.map((e) => e.handle?.idle?.()));
    const run = drained.then(() => {
      const gate = Promise.withResolvers<void>();
      for (const e of entries) this.changing.set(e.id, gate.promise);
      return this.serialize(async () => {
        // A call that slipped in before the gate closed finishes first; bounded, in case it waits on a gated call itself.
        await Promise.race([Promise.all(entries.map((e) => e.handle?.idle?.())), new Promise((r) => setTimeout(r, LIVE_DRAIN_MS).unref())]);
        await this.applyNow(ids, this.latestDisabled ?? disabled);
      }).finally(() => {
        gate.resolve();
        for (const e of entries) if (this.changing.get(e.id) === gate.promise) this.changing.delete(e.id);
      });
    });
    return run.finally(() => {
      for (const e of entries) {
        const n = (this.draining.get(e.id) ?? 1) - 1;
        if (n > 0) this.draining.set(e.id, n);
        else this.draining.delete(e.id);
      }
    });
  }

  /** A plugin change has not reached this plugin yet: it is waiting for its own work in flight to finish. */
  pendingChange(id: string): boolean {
    return this.draining.has(id);
  }

  /** Null, or a wait to do before calling `name`: its plugin is restarting for a change (`applyLive`). */
  readyForTool(name: string): Promise<void> | null {
    for (const [id, gate] of this.changing) if (this.entries.get(id)?.manifest?.contributes.tools?.some((t) => t.name === name)) return gate;
    return null;
  }

  /** Null, or a wait to do before a model request on `model`: its provider's plugin is restarting (`applyLive`). */
  readyForModel(model: string): Promise<void> | null {
    const prefix = model.split("/")[0] ?? "";
    const compatible = prefix === "openai-compatible" || /^custom-[0-9a-f-]{36}$/.test(prefix);
    for (const [id, gate] of this.changing) {
      if (this.entries.get(id)?.manifest?.contributes.providers?.includes(prefix)) return gate;
      if (compatible && (id === "model-litellm" || id === "model-openrouter")) return gate;
    }
    return null;
  }

  private async applyNow(ids: string[], disabled: string[]): Promise<void> {
    this.disabled = new Set(disabled);
    const entries = ids.flatMap((id) => this.entries.get(id) ?? []);
    // Stop first, so a plugin taking over a provider id from one disabled in the same change does not clash.
    for (const entry of entries) await this.stop(entry);
    for (const entry of entries) {
      entry.restarts = 0;
      if (this.disabled.has(entry.id)) continue;
      if (entry.builtin) {
        await this.activate(entry);
        continue;
      }
      if (!entry.manifestPath) {
        this.fail(entry, "in-process plugin cannot be restarted");
        continue;
      }
      try {
        const manifest = loadManifest(entry.manifestPath);
        if (manifest.id !== entry.id) throw new Error(`manifest id changed to ${manifest.id}`);
        entry.manifest = manifest;
      } catch (e) {
        this.fail(entry, (e as Error).message);
        continue;
      }
      await this.spawn(entry);
    }
    this.modelCatalog.invalidate(ids);
  }

  /** Registers a plugin installed in-app (a re-install keeps its entry) and starts it unless disabled. */
  async install(id: string, manifestPath: string, disabled: string[]): Promise<void> {
    if (this.isBuiltin(id)) throw new Error(`plugin ${id} is built into Apollo`);
    if (!this.entries.has(id)) this.entries.set(id, { id, manifestPath, manifest: null, handle: null, state: "disabled", error: null, restarts: 0, gen: 0 });
    await this.apply([id], disabled);
  }

  /** Manifest path of a loaded plugin: null for in-process ones, undefined when no plugin has the id. */
  manifestPath(id: string): string | null | undefined {
    return this.entries.get(id)?.manifestPath;
  }

  manifest(id: string): PluginManifest | null {
    return this.entries.get(id)?.manifest ?? null;
  }

  /**
   * Opens a plugin change: `settled()` waits until every hold is released. Synchronous, so a caller's all-idle check and
   * its hold are one step and no turn can start between them. The returned release is idempotent.
   */
  hold(): () => void {
    if (this.holds++ === 0) this.released = Promise.withResolvers<void>();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.holds === 0) this.released.resolve();
    };
  }

  /** Resolves once no plugin change is in progress. Turns, compactions and model lists await it before using plugins. */
  settled(): Promise<void> {
    return this.holds === 0 ? Promise.resolve() : this.released.promise;
  }

  private serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.lifecycle.then(fn);
    this.lifecycle = run.catch(() => {});
    return run;
  }

  private fail(entry: Entry, error: string): void {
    entry.handle = null;
    entry.state = "error";
    entry.error = error;
    log("error", `plugin ${entry.id}: ${error}`);
  }

  private async stop(entry: Entry): Promise<void> {
    entry.gen++;
    const handle = entry.handle;
    entry.handle = null;
    entry.state = "disabled";
    entry.error = null;
    if (handle) {
      await handle.stop().catch(() => undefined);
      log("info", `plugin ${entry.id} stopped`);
    }
  }

  /** One plugin per provider id: the first to start (built-ins, then discovery order at boot) keeps it. */
  private providerClash(entry: Entry): string | undefined {
    return entry.manifest!.contributes.providers?.find((p) =>
      [...this.entries.values()].some((e) => e !== entry && (e.state === "active" || this.starting.has(e)) && e.manifest?.contributes.providers?.includes(p)),
    );
  }

  /** The secret values a plugin receives: its `secretRefs` plus contributed ones, owner-saved over env, only with `secrets`. */
  private secretValues(id: string): Record<string, string> {
    if (!this.entries.get(id)?.manifest?.permissions.includes("secrets")) return {};
    const saved = this.opts?.secrets?.(id) ?? {};
    const out: Record<string, string> = {};
    for (const name of this.secretRefsOf(id)) {
      const value = saved[name] ?? this.opts?.env[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  /** Activates a built-in with a fresh ctx. A throw in its `activate` or `provider(ctx)` marks it errored, never the core. */
  private async activate(entry: Entry): Promise<void> {
    if (!this.opts) return this.fail(entry, "the plugin host was never started");
    const clash = this.providerClash(entry);
    if (clash) return this.fail(entry, `provider id "${clash}" is already served by another plugin`);
    const builtin = entry.builtin!;
    this.starting.add(entry);
    try {
      const ctx = builtinContext(builtin.manifest, {
        settings: this.opts.settings(entry.id),
        secrets: this.secretValues(entry.id),
        log: (level, message) => log(level, `[${entry.id}] ${message}`),
        calls: this.calls,
      });
      entry.handle = await activateBuiltin(builtin, ctx);
      entry.state = "active";
      entry.error = null;
      log("info", `plugin ${entry.id} active (built in)`);
    } catch (e) {
      this.fail(entry, e instanceof Error ? e.message : String(e));
    } finally {
      this.starting.delete(entry);
    }
  }

  private async spawn(entry: Entry): Promise<void> {
    const opts = this.opts;
    if (!opts) return this.fail(entry, "the plugin host was never started");
    const manifest = entry.manifest!;
    const clash = this.providerClash(entry);
    if (clash) return this.fail(entry, `provider id "${clash}" is already served by another plugin`);
    const grant = opts.granted?.(entry.id);
    const extraSecretRefs = this.contributedSecretRefs(entry.id);
    const beyond = grant
      ? [...manifest.permissions.filter((p) => !grant.permissions.includes(p)), ...this.secretRefsOf(entry.id).filter((r) => !grant.secretRefs.includes(r))]
      : [];
    if (beyond.length) return this.fail(entry, `asks for ${beyond.join(", ")} beyond what the owner granted; install it again to grant`);
    const gen = entry.gen;
    this.starting.add(entry);
    try {
      entry.handle = await spawnPlugin({
        manifestPath: entry.manifestPath!,
        settings: opts.settings(entry.id),
        env: opts.env,
        secrets: opts.secrets?.(entry.id),
        ...(extraSecretRefs.length && { extraSecretRefs }),
        log: (level, id, message) => log(level, `[${id}] ${message}`),
        onExit: (code) => this.onExit(entry, gen, code),
        threads: () => this.threads,
        plugins: () => this.calls,
        models: () => this.models,
      });
      entry.state = "active";
      entry.error = null;
      log("info", `plugin ${entry.id} active`);
    } catch (e) {
      this.fail(entry, (e as Error).message);
    } finally {
      this.starting.delete(entry);
    }
  }

  private onExit(entry: Entry, gen: number, code: number | null): void {
    if (this.stopping || gen !== entry.gen) return;
    entry.handle = null;
    entry.state = "error";
    entry.error = `exited with code ${code}`;
    this.modelCatalog.invalidate([entry.id]);
    if (entry.restarts >= MAX_RESTARTS) {
      log("error", `plugin ${entry.id} crashed (code ${code}); restart limit reached`);
      return;
    }
    entry.restarts++;
    log("warn", `plugin ${entry.id} crashed (code ${code}); restart ${entry.restarts}/${MAX_RESTARTS}`);
    setTimeout(
      () =>
        void this.serialize(async () => {
          if (gen === entry.gen && !this.disabled.has(entry.id)) {
            await this.spawn(entry);
            this.modelCatalog.invalidate([entry.id]);
          }
        }),
      500 * entry.restarts,
    ).unref();
  }

  private active(): PluginHandle[] {
    return [...this.entries.values()].flatMap((e) => (e.state === "active" && e.handle ? [e.handle] : []));
  }

  get(id: string): PluginHandle | null {
    const e = this.entries.get(id);
    return e?.state === "active" ? e.handle : null;
  }

  activeHandles(): PluginHandle[] {
    return this.active();
  }

  /** The settings a plugin starts with (contributed defaults under the owner's own); empty before `start`. */
  settingsOf(id: string): Record<string, unknown> {
    return this.opts?.settings(id) ?? {};
  }

  /**
   * The first active plugin serving a well-known capability; null when none is installed, enabled and running. Plugins
   * installed in-app (with an install grant) never serve one: `owner-auth` decides who is the owner and `event-sink`
   * receives every event, so only plugins shipped in the repo or hand-listed by the owner may.
   */
  withCapability(capability: PluginCapability): PluginHandle | null {
    return this.allWithCapability(capability)[0] ?? null;
  }

  /** Every active plugin serving `capability` (several can guard a restart), never one installed in-app. */
  allWithCapability(capability: PluginCapability): PluginHandle[] {
    return this.active().filter((h) => h.manifest.contributes.capabilities?.includes(capability) && !this.installedInApp(h.manifest.id));
  }

  /**
   * The active plugin answering `usage` for `provider` of plugin `target` (`contributes.usageFor`), or null. Like a
   * capability, never one installed in-app: it reads another plugin's saved keys.
   */
  usageReader(target: string, provider: string): PluginHandle | null {
    return this.active().find((h) => h.manifest.id !== target && !this.installedInApp(h.manifest.id) && h.manifest.contributes.usageFor?.[target]?.includes(provider) === true) ?? null;
  }

  /** Whether the plugin's manifest (active or not) declares the capability. */
  hasCapability(id: string, capability: PluginCapability): boolean {
    return Boolean(this.entries.get(id)?.manifest?.contributes.capabilities?.includes(capability));
  }

  /** The owner sign-in offered by the running `owner-auth` plugin, if it declares one. */
  signIn(): SignInContribution | null {
    return this.withCapability("owner-auth")?.manifest.contributes.signIn ?? null;
  }

  summaries(): PluginSummary[] {
    return [...this.entries.values()].map((e) => ({
      id: e.id,
      version: e.manifest?.version ?? "0.0.0",
      state: e.state,
      error: e.error,
      panels: e.manifest?.contributes.panels ?? [],
      permissions: e.manifest?.permissions ?? [],
      settingsSchema: e.manifest?.settingsSchema ?? null,
      ...(e.manifest?.permissions.includes("secrets") && { secretRefs: this.secretRefsOf(e.id) }),
      ...(e.manifest?.title && { title: e.manifest.title }),
      ...(e.manifest?.contributes.capabilities?.length && { capabilities: [...e.manifest.contributes.capabilities] }),
      ...(e.builtin && { builtin: true as const }),
      ...(this.originOf(e) && { origin_v1: this.originOf(e) }),
      ...(this.draining.has(e.id) && { pendingChange: true as const }),
    }));
  }

  /** Built into the core, bundled in Apollo's plugins folder, or added by the owner; unknown for in-process handles (`add`). */
  private originOf(e: Entry): PluginOrigin_v1 | undefined {
    if (e.builtin) return "core";
    if (this.installedInApp(e.id)) return "owner";
    const bundled = this.opts?.bundledDir;
    if (!e.manifestPath || !bundled) return undefined;
    return resolve(dirname(dirname(e.manifestPath))) === resolve(bundled) ? "bundled" : "owner";
  }

  /** Where each secret the plugin receives comes from, by the same rule its next start applies; never a value. */
  secretStatus(id: string): PluginSecretInfo[] {
    const manifest = this.manifest(id);
    if (!manifest?.permissions.includes("secrets")) return [];
    const saved = this.opts?.secrets?.(id) ?? {};
    return this.secretRefsOf(id).map((name) => {
      const source = name in saved ? "app" : this.opts?.env[name] ? "env" : null;
      return { name, configured: source !== null, source };
    });
  }

  tools(): ToolDefinition[] {
    return this.active().flatMap((h) => (h.manifest.contributes.tools ?? []).filter((t) => this.toolPolicy[t.name] !== "deny"));
  }

  tool(name: string): { def: ToolDefinition; handle: PluginHandle } | null {
    if (this.toolPolicy[name] === "deny") return null;
    for (const handle of this.active()) {
      const def = handle.manifest.contributes.tools?.find((t) => t.name === name);
      if (def) return { def, handle };
    }
    return null;
  }

  providers(): { id: string; handle: PluginHandle }[] {
    return this.active().flatMap((handle) => (handle.manifest.contributes.providers ?? []).map((id) => ({ id, handle })));
  }

  provider(providerId: string): PluginHandle | null {
    // Saved custom connections have stable prefixes; all use the compatible streaming adapter.
    // Prefer its migrated legacy route while active, with the original plugin as a disabled-adapter fallback.
    if (providerId === "openai-compatible" || /^custom-[0-9a-f-]{36}$/.test(providerId)) {
      const compatible = this.get("model-litellm");
      if (compatible?.provider) return compatible;
    }
    return this.providers().find((p) => p.id === providerId)?.handle ?? null;
  }

  /** Opt-in helper model from the selected provider plugin's settings; never chooses a billing route automatically. */
  imageDescriptionModel(providerId: string): string | undefined {
    const id = this.provider(providerId)?.manifest.id;
    const value = id ? this.opts?.settings(id).imageDescriptionModel : undefined;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }

  runner(kind: ConnectionKind): PluginHandle | null {
    return this.active().find((h) => h.manifest.contributes.runners?.includes(kind)) ?? null;
  }

  /** Whether any manifest (active or not) contributes the runner kind. */
  knowsRunnerKind(kind: ConnectionKind): boolean {
    return [...this.entries.values()].some((e) => e.manifest?.contributes.runners?.includes(kind));
  }

  memory(): PluginHandle | null {
    if (!this.memoryEnabled) return null;
    return this.active().find((h) => h.manifest.contributes.memory && h.memory) ?? null;
  }

  /**
   * The memory backend chats use: an active memory plugin's (a plugin always wins), else the built-in one. While a
   * memory plugin is enabled but not serving (starting, failed, refused) there is none, so notes never split between
   * the plugin's bank and the built-in store. Null when memory is off in Settings.
   */
  memoryBackend(): MemoryBackend | null {
    const plugin = this.memory();
    if (plugin) return plugin.memory;
    return this.memoryEnabled && !this.waitingMemoryPlugin() ? this.localMemory : null;
  }

  /** What `memoryBackend` serves, for Settings. */
  memoryStatus(): MemoryBackendStatus {
    if (!this.memoryEnabled) return { backend: "off" };
    const plugin = this.memory();
    if (plugin) return { backend: "plugin", pluginId: plugin.manifest.id };
    const waiting = this.waitingMemoryPlugin();
    if (waiting) return { backend: "unavailable", pluginId: waiting };
    return this.localMemory ? { backend: "builtin" } : { backend: "off" };
  }

  /** An enabled memory plugin that is not serving memory right now, by id; null when there is none. */
  private waitingMemoryPlugin(): string | null {
    for (const e of this.entries.values())
      if (e.manifest?.contributes.memory && e.state !== "disabled" && !(e.state === "active" && e.handle?.memory)) return e.id;
    return null;
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.active().map((h) => h.stop().catch(() => undefined)));
    this.modelCatalog.invalidate();
  }
}
