/**
 * Cached model catalog with two independent stale-while-revalidate slices:
 * - Remote/CLI providers: 10-minute TTL (`MODEL_CATALOG_TTL_MS`), 10-second per-provider timeout (`MODEL_CATALOG_TIMEOUT_MS`).
 * - Local (Ollama) provider: 60-second TTL (`LOCAL_CATALOG_TTL_MS`), 1.5-second timeout (`LOCAL_CATALOG_TIMEOUT_MS`).
 *
 * Warm calls return the cached catalog immediately with zero provider calls and zero re-enrichment work.
 * Stale calls (past TTL, not explicitly invalidated) return the cached snapshot immediately and coalesce a single
 * background refresh per slice. Cold/invalidated calls await a single bounded refresh where any slow or failing
 * provider yields its last-good model list (if any) without failing the whole call.
 */
import type { ModelInfo } from "@apollo/protocol";
import type { PluginHandle } from "@apollo/plugin-sdk";
import type { PluginRegistry } from "./plugins.js";
import { enrichModels } from "./provider-catalog.js";

export const MODEL_CATALOG_TTL_MS = 10 * 60_000;
export const MODEL_CATALOG_TIMEOUT_MS = 10_000;
export const LOCAL_CATALOG_TTL_MS = 60_000;
export const LOCAL_CATALOG_TIMEOUT_MS = 1_500;

const log = (msg: string) => console.error(`[apollo:core] ${msg}`);

export interface ModelCatalogOptions {
  /** Remote/CLI slice TTL in milliseconds (default 10 min). */
  ttlMs?: number;
  /** Per-provider timeout for remote/CLI providers in milliseconds (default 10 s). */
  timeoutMs?: number;
  /** Local (Ollama) slice TTL in milliseconds (default 60 s, or min(ttlMs, 60 s) when ttlMs is overridden). */
  localTtlMs?: number;
  /** Per-provider timeout for local (Ollama) providers in milliseconds (default 1.5 s, or min(timeoutMs, 1.5 s) when timeoutMs is overridden). */
  localTimeoutMs?: number;
  /** Clock for deterministic tests (default Date.now). */
  now?: () => number;
}

export interface ModelCatalogStatus {
  refreshedAt: string | null;
  localRefreshedAt: string | null;
  refreshing: boolean;
  failedProviders: string[];
}

export interface ModelCatalogSnapshot {
  models: ModelInfo[];
  enriched: ModelInfo[];
  customs: ReadonlyMap<string, string>;
  status: ModelCatalogStatus;
}

interface SliceState {
  models: ModelInfo[];
  refreshedAt: number | null;
  dirty: boolean;
  failedProviders: string[];
  lastGood: Map<string, ModelInfo[]>;
  inflight: { gen: number; promise: Promise<void> } | null;
  gen: number;
  version: number;
}

function createSlice(): SliceState {
  return {
    models: [],
    refreshedAt: null,
    dirty: true,
    failedProviders: [],
    lastGood: new Map(),
    inflight: null,
    gen: 0,
    version: 0,
  };
}

export function isLocalProviderHandle(handle: Pick<PluginHandle, "manifest">): boolean {
  return handle.manifest.id === "model-ollama" || Boolean(handle.manifest.contributes.providers?.includes("ollama"));
}

function isLocalPluginId(id: string, plugins: PluginRegistry): boolean {
  if (id === "model-ollama" || id === "ollama") return true;
  const manifest = plugins.manifest(id);
  return Boolean(manifest?.contributes.providers?.includes("ollama"));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function readCustomApis(plugins: PluginRegistry, timeoutMs: number, fallback: ReadonlyMap<string, string>): Promise<{ map: Map<string, string>; ok: boolean }> {
  const litellm = plugins.get("model-litellm");
  if (!litellm) return { map: new Map(), ok: true };
  try {
    const res = (await withTimeout(litellm.callRpc("connections/list", {}), timeoutMs, "model-litellm")) as
      | { connections?: { id?: unknown; baseUrl?: unknown }[] }
      | null;
    const map = new Map<string, string>();
    for (const c of res?.connections ?? []) {
      if (typeof c.id === "string" && typeof c.baseUrl === "string") map.set(c.id, c.baseUrl);
    }
    return { map, ok: true };
  } catch {
    return { map: new Map(fallback), ok: false };
  }
}

export class ModelCatalog {
  private ttlMs = MODEL_CATALOG_TTL_MS;
  private timeoutMs = MODEL_CATALOG_TIMEOUT_MS;
  private localTtlMs = LOCAL_CATALOG_TTL_MS;
  private localTimeoutMs = LOCAL_CATALOG_TIMEOUT_MS;
  private now: () => number = Date.now;

  private readonly remote: SliceState = createSlice();
  private readonly local: SliceState = createSlice();
  private customs = new Map<string, string>();
  private lastGoodCustoms = new Map<string, string>();
  private combined: { remoteVer: number; localVer: number; models: ModelInfo[]; enriched: ModelInfo[] } | null = null;
  private readonly authPhases = new Map<string, unknown>();

  constructor(
    private readonly plugins: PluginRegistry,
    opts?: ModelCatalogOptions,
  ) {
    if (opts) this.configure(opts);
  }

  configure(opts: ModelCatalogOptions): void {
    if (opts.ttlMs !== undefined) {
      this.ttlMs = opts.ttlMs;
      if (opts.localTtlMs === undefined) this.localTtlMs = Math.min(opts.ttlMs, LOCAL_CATALOG_TTL_MS);
    }
    if (opts.timeoutMs !== undefined) {
      this.timeoutMs = opts.timeoutMs;
      if (opts.localTimeoutMs === undefined) this.localTimeoutMs = Math.min(opts.timeoutMs, LOCAL_CATALOG_TIMEOUT_MS);
    }
    if (opts.localTtlMs !== undefined) this.localTtlMs = opts.localTtlMs;
    if (opts.localTimeoutMs !== undefined) this.localTimeoutMs = opts.localTimeoutMs;
    if (opts.now) this.now = opts.now;
  }

  /**
   * Returns the cached catalog when warm, serves stale and refreshes in the background when past TTL,
   * or awaits a bounded single-flight refresh when cold or explicitly invalidated.
   */
  async list(): Promise<ModelCatalogSnapshot> {
    await this.plugins.settled();
    const { remoteHandles, localHandles, hasLitellm } = this.activeHandles();
    const tasks: Promise<void>[] = [];

    if (remoteHandles.length === 0 && !hasLitellm) {
      this.settleEmpty(this.remote, true);
    } else {
      const wait = this.ensureSlice("remote");
      if (wait) tasks.push(wait);
    }

    if (localHandles.length === 0) {
      this.settleEmpty(this.local, false);
    } else {
      const wait = this.ensureSlice("local");
      if (wait) tasks.push(wait);
    }

    if (tasks.length > 0) await Promise.all(tasks);
    return this.snapshot();
  }

  /** Raw un-enriched model list from the cache. */
  async listModels(): Promise<ModelInfo[]> {
    return (await this.list()).models;
  }

  /** Custom API providerId -> baseUrl map from the cache. */
  async customApis(): Promise<ReadonlyMap<string, string>> {
    await this.list();
    return this.customs;
  }

  /**
   * Forces a fresh bounded refresh of all active slices and awaits completion (`models/refresh`).
   */
  async forceRefresh(): Promise<ModelCatalogSnapshot> {
    await this.plugins.settled();
    const { remoteHandles, localHandles, hasLitellm } = this.activeHandles();
    const tasks: Promise<void>[] = [];

    if (remoteHandles.length === 0 && !hasLitellm) {
      this.settleEmpty(this.remote, true);
    } else {
      this.remote.dirty = true;
      this.remote.gen++;
      this.remote.inflight = null;
      tasks.push(this.refreshSlice("remote"));
    }

    if (localHandles.length === 0) {
      this.settleEmpty(this.local, false);
    } else {
      this.local.dirty = true;
      this.local.gen++;
      this.local.inflight = null;
      tasks.push(this.refreshSlice("local"));
    }

    if (tasks.length > 0) await Promise.all(tasks);
    return this.snapshot();
  }

  /**
   * Used by model/fallback/task validation: serves warm cache immediately (and rejects unknown ids without touching
   * providers when warm), or performs a single bounded refresh if a needed id is missing from a cold, stale, or
   * failed-provider slice before rejecting.
   */
  async modelsForValidation(neededIds: Iterable<string>): Promise<ModelInfo[]> {
    await this.plugins.settled();
    const ids = [...neededIds].filter((id): id is string => typeof id === "string" && id.length > 0);
    const now = this.now();
    const remoteWasWarm = this.remote.refreshedAt !== null && !this.remote.dirty && now - this.remote.refreshedAt < this.ttlMs;
    const localWasWarm = this.local.refreshedAt !== null && !this.local.dirty && now - this.local.refreshedAt < this.localTtlMs;

    const { models } = await this.list();
    if (ids.length === 0 || ids.every((id) => models.some((m) => m.id === id))) {
      return models;
    }

    const missing = ids.filter((id) => !models.some((m) => m.id === id));
    let refreshRemote = false;
    let refreshLocal = false;

    for (const id of missing) {
      const slash = id.indexOf("/");
      const prefix = slash > 0 ? id.slice(0, slash) : "";
      if (!prefix) continue;
      const handle = this.plugins.provider(prefix);
      if (prefix === "ollama" || (handle && isLocalProviderHandle(handle))) {
        if (!localWasWarm || (handle && this.local.failedProviders.includes(handle.manifest.id))) {
          refreshLocal = true;
        }
      } else {
        if (!remoteWasWarm || (handle && this.remote.failedProviders.includes(handle.manifest.id))) {
          refreshRemote = true;
        }
      }
    }

    if (!refreshRemote && !refreshLocal) return models;

    const tasks: Promise<void>[] = [];
    if (refreshRemote) {
      if (!this.remote.inflight) {
        this.remote.dirty = true;
        this.remote.gen++;
      }
      tasks.push(this.refreshSlice("remote"));
    }
    if (refreshLocal) {
      if (!this.local.inflight) {
        this.local.dirty = true;
        this.local.gen++;
      }
      tasks.push(this.refreshSlice("local"));
    }
    await Promise.all(tasks);
    return this.snapshot().models;
  }

  /**
   * Invalidates cached models when plugins, auth, keys, or custom APIs change.
   * When `pluginIds` are given, only the affected slice(s) and their `lastGood` entries are invalidated.
   */
  invalidate(pluginIds?: Iterable<string>): void {
    const ids = pluginIds ? [...pluginIds].filter(Boolean) : [];
    if (ids.length === 0) {
      this.invalidateSlice(this.remote, undefined, true);
      this.invalidateSlice(this.local, undefined, false);
      return;
    }
    const localIds = ids.filter((id) => isLocalPluginId(id, this.plugins));
    const remoteIds = ids.filter((id) => !isLocalPluginId(id, this.plugins));
    if (remoteIds.length > 0) this.invalidateSlice(this.remote, remoteIds, remoteIds.includes("model-litellm"));
    if (localIds.length > 0) this.invalidateSlice(this.local, localIds, false);
  }

  /**
   * Invalidates only the local (Ollama) slice (e.g. when a local model is loaded or unloaded).
   * Preserves the warm remote/CLI slice so remote providers are not re-queried.
   */
  invalidateLocal(): void {
    this.invalidateSlice(this.local, undefined, false);
  }

  /**
   * Observes a `plugin/<id>/<subMethod>` RPC result and invalidates the relevant slice when auth, keys,
   * custom API connections, or local model state change.
   */
  notePluginRpc(pluginId: string, subMethod: string, params: unknown, result: unknown): void {
    if (subMethod === "auth/key" || subMethod === "auth/logout" || subMethod === "auth/code" || subMethod === "auth/login") {
      this.authPhases.delete(this.authKey(pluginId, params));
      this.invalidate([pluginId]);
      return;
    }
    if (subMethod === "auth/status") {
      const phase = (result as { phase?: unknown } | null)?.phase;
      if (typeof phase === "string") {
        const key = this.authKey(pluginId, params);
        const prev = this.authPhases.get(key);
        this.authPhases.set(key, phase);
        if (prev !== undefined && prev !== phase) this.invalidate([pluginId]);
      }
      return;
    }
    if (
      subMethod === "connections/save" ||
      subMethod === "connections/create" ||
      subMethod === "connections/update" ||
      subMethod === "connections/delete" ||
      subMethod === "connections/discover"
    ) {
      this.invalidate([pluginId]);
      return;
    }
    if (isLocalPluginId(pluginId, this.plugins) && subMethod.startsWith("local/") && subMethod !== "local/models") {
      this.invalidateLocal();
    }
  }

  status(): ModelCatalogStatus {
    return {
      refreshedAt: this.remote.refreshedAt !== null ? new Date(this.remote.refreshedAt).toISOString() : null,
      localRefreshedAt: this.local.refreshedAt !== null ? new Date(this.local.refreshedAt).toISOString() : null,
      refreshing: Boolean(this.remote.inflight || this.local.inflight),
      failedProviders: [...new Set([...this.remote.failedProviders, ...this.local.failedProviders])],
    };
  }

  private authKey(pluginId: string, params: unknown): string {
    const provider = (params as { provider?: unknown } | null)?.provider;
    return typeof provider === "string" && provider ? `${pluginId}:${provider}` : pluginId;
  }

  private activeHandles(): { remoteHandles: PluginHandle[]; localHandles: PluginHandle[]; hasLitellm: boolean } {
    const all = [...new Set(this.plugins.providers().map((p) => p.handle))];
    return {
      remoteHandles: all.filter((h) => !isLocalProviderHandle(h)),
      localHandles: all.filter((h) => isLocalProviderHandle(h)),
      hasLitellm: Boolean(this.plugins.get("model-litellm")),
    };
  }

  private settleEmpty(slice: SliceState, isRemote: boolean): void {
    if (slice.models.length > 0 || slice.failedProviders.length > 0 || (isRemote && this.customs.size > 0)) {
      slice.models = [];
      slice.failedProviders = [];
      if (isRemote) this.customs = new Map();
      slice.version++;
    }
    if (slice.refreshedAt === null || slice.dirty) {
      slice.refreshedAt = this.now();
      slice.dirty = false;
    }
  }

  private invalidateSlice(slice: SliceState, pluginIds: string[] | undefined, clearCustoms: boolean): void {
    slice.dirty = true;
    slice.gen++;
    slice.inflight = null;
    if (!pluginIds) {
      slice.lastGood.clear();
      if (clearCustoms) this.lastGoodCustoms.clear();
    } else {
      for (const id of pluginIds) slice.lastGood.delete(id);
      if (clearCustoms) this.lastGoodCustoms.clear();
    }
  }

  private ensureSlice(kind: "remote" | "local"): Promise<void> | null {
    const slice = kind === "local" ? this.local : this.remote;
    const ttl = kind === "local" ? this.localTtlMs : this.ttlMs;
    if (slice.refreshedAt === null || slice.dirty) {
      return this.refreshSlice(kind);
    }
    if (this.now() - slice.refreshedAt >= ttl) {
      // Stale-while-revalidate: answer immediately from cache and coalesce one background refresh.
      void this.refreshSlice(kind).catch(() => {});
    }
    return null;
  }

  private refreshSlice(kind: "remote" | "local", depth = 0): Promise<void> {
    const slice = kind === "local" ? this.local : this.remote;
    if (slice.inflight && slice.inflight.gen === slice.gen) {
      return slice.inflight.promise;
    }
    const startGen = slice.gen;
    const timeoutMs = kind === "local" ? this.localTimeoutMs : this.timeoutMs;
    const promise = this.runSliceRefresh(kind, slice, startGen, timeoutMs, depth).finally(() => {
      if (slice.inflight?.promise === promise) slice.inflight = null;
    });
    slice.inflight = { gen: startGen, promise };
    return promise;
  }

  private async runSliceRefresh(
    kind: "remote" | "local",
    slice: SliceState,
    startGen: number,
    timeoutMs: number,
    depth: number,
  ): Promise<void> {
    await this.plugins.settled();
    const { remoteHandles, localHandles } = this.activeHandles();
    const handles = kind === "local" ? localHandles : remoteHandles;

    const [results, customsRes] = await Promise.all([
      Promise.all(
        handles.map(async (h) => {
          try {
            const list = await withTimeout(h.provider!.listModels(), timeoutMs, h.manifest.id);
            if (slice.gen === startGen) slice.lastGood.set(h.manifest.id, list);
            return { id: h.manifest.id, models: list, failed: false };
          } catch (err) {
            log(`listModels failed for ${h.manifest.id}: ${(err as Error).message}`);
            return { id: h.manifest.id, models: slice.lastGood.get(h.manifest.id) ?? [], failed: true };
          }
        }),
      ),
      kind === "remote" ? readCustomApis(this.plugins, timeoutMs, this.lastGoodCustoms) : Promise.resolve(null),
    ]);

    if (slice.gen !== startGen) {
      if (slice.dirty && depth < 2) {
        await this.refreshSlice(kind, depth + 1);
      }
      return;
    }

    slice.models = results.flatMap((r) => r.models);
    slice.failedProviders = results.filter((r) => r.failed).map((r) => r.id);
    if (kind === "remote" && customsRes) {
      if (customsRes.ok) this.lastGoodCustoms = new Map(customsRes.map);
      this.customs = customsRes.map;
    }
    slice.refreshedAt = this.now();
    slice.dirty = false;
    slice.version++;
  }

  private snapshot(): ModelCatalogSnapshot {
    if (!this.combined || this.combined.remoteVer !== this.remote.version || this.combined.localVer !== this.local.version) {
      const models =
        this.local.models.length === 0
          ? this.remote.models
          : this.remote.models.length === 0
            ? this.local.models
            : [...this.remote.models, ...this.local.models];
      const enriched = enrichModels(models, this.customs);
      this.combined = {
        remoteVer: this.remote.version,
        localVer: this.local.version,
        models,
        enriched,
      };
    }
    return {
      models: this.combined.models,
      enriched: this.combined.enriched,
      customs: this.customs,
      status: this.status(),
    };
  }
}
