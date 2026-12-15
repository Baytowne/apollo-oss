// A plugin built into the core: an in-process `PluginDefinition` served through the same `PluginHandle` a spawned plugin
// has, so providers, `plugin/<id>/<method>` RPCs and tools reach it exactly as before. It keeps its old plugin id, so
// provider ids, RPC names, `plugins.settings[<id>]` and `<home>/secrets/<id>/` stay the same. Built-ins serve providers,
// tools and RPCs; runners and memory stay spawned-plugin features.
import type {
  PluginCallsHost,
  PluginContext,
  PluginDefinition,
  PluginHandle,
  PluginManifest,
  Provider,
  ProviderEvent,
  ProviderRequest,
} from "@apollo/plugin-sdk";

export interface BuiltinPlugin {
  manifest: PluginManifest;
  def: PluginDefinition;
}

export interface BuiltinContextInput {
  settings: Record<string, unknown>;
  secrets: Record<string, string>;
  log(level: "info" | "warn" | "error", message: string): void;
  calls: PluginCallsHost;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A built-in's failure as an ordinary rejection with its id, never a throw that escapes into the core. */
const failure = (id: string, e: unknown): Error => (e instanceof Error ? e : new Error(`${id}: ${message(e)}`));

/** Checks a built-in's shape before it is registered: what it contributes it must implement, and nothing it cannot. */
export function checkBuiltin({ manifest, def }: BuiltinPlugin): void {
  const c = manifest.contributes;
  if (c.runners?.length || c.memory) throw new Error(`built-in ${manifest.id}: runners and memory are not served in-process`);
  if (c.providers?.length && !def.provider) throw new Error(`built-in ${manifest.id}: contributes providers but defines no provider`);
  for (const t of c.tools ?? []) if (!def.tools?.[t.name]) throw new Error(`built-in ${manifest.id}: tool ${t.name} has no handler`);
}

/** The plugin's `ctx`, rebuilt at each activation so settings and secrets are read fresh, as a spawn reads them. */
export function builtinContext(manifest: PluginManifest, input: BuiltinContextInput): PluginContext {
  const refuse = (what: string) => () => Promise.reject(new Error(`${what} is not available to built-in plugin ${manifest.id}`));
  const subscribeRefused = () => Object.assign(() => {}, { ready: Promise.reject(new Error(`ctx.threads is not available to built-in plugin ${manifest.id}`)) });
  return {
    manifest,
    settings: input.settings,
    secrets: input.secrets,
    log: input.log,
    threads: {
      background: refuse("ctx.threads"),
      backgroundJobs: refuse("ctx.threads"),
      cancelBackground: refuse("ctx.threads"),
      ensure: refuse("ctx.threads"),
      prompt: refuse("ctx.threads"),
      onReply: () => {
        const off = subscribeRefused();
        off.ready.catch(() => {});
        return off;
      },
      onApproval: () => {
        const off = subscribeRefused();
        off.ready.catch(() => {});
        return off;
      },
      resolveApproval: refuse("ctx.threads"),
    },
    plugins: {
      call: (pluginId, method, params) =>
        manifest.permissions.includes("plugins") ? input.calls.call(manifest.id, pluginId, method, params) : Promise.reject(new Error(`${manifest.id} has no plugins permission`)),
    },
    // No built-in needs tool-less model calls; a spawned plugin with the `models` permission does (model-relay).
    models: {
      list: refuse("ctx.models"),
      complete: () => ({ [Symbol.asyncIterator]: () => ({ next: refuse("ctx.models") }) }),
    },
  };
}

/** Wraps a provider so a bug (a sync throw, a broken iterator) reaches the caller as an error, never crashes the core. */
function guardedProvider(id: string, p: Provider): Provider {
  return {
    listModels: async () => {
      try {
        return await p.listModels();
      } catch (e) {
        throw failure(id, e);
      }
    },
    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      try {
        for await (const ev of p.stream(req)) yield ev;
      } catch (e) {
        throw failure(id, e);
      }
    },
    ...(p.toolResult && {
      toolResult: async (callId, result) => {
        try {
          return await p.toolResult!(callId, result);
        } catch (e) {
          throw failure(id, e);
        }
      },
    }),
  };
}

/**
 * Activates a built-in with `ctx` and returns its handle. `activate` and `provider(ctx)` run here, so a failure marks the
 * plugin's entry as errored (as a spawned plugin that fails to start) instead of reaching the core's boot.
 */
export async function activateBuiltin({ manifest, def }: BuiltinPlugin, ctx: PluginContext): Promise<PluginHandle> {
  const id = manifest.id;
  await def.activate?.(ctx);
  const provider = manifest.contributes.providers?.length && def.provider ? guardedProvider(id, def.provider(ctx)) : null;
  let stopped = false;
  const handle: PluginHandle = {
    manifest,
    state: "active",
    error: null,
    provider,
    runnerProvider: null,
    memory: null,
    async callTool(name, input, toolCtx, runner, onProgress, signal) {
      const fn = def.tools?.[name];
      if (!fn || !manifest.contributes.tools?.some((t) => t.name === name)) throw new Error(`unknown tool: ${name}`);
      try {
        return await fn(input, { ...toolCtx, runner, signal, progress: onProgress });
      } catch (e) {
        throw failure(id, e);
      }
    },
    async callRpc(name, params, runner) {
      if (stopped) throw new Error(`plugin ${id} is not running`);
      const fn = Object.hasOwn(def.rpc ?? {}, name) ? def.rpc![name] : undefined;
      // Same wording as a spawned plugin, which usage-status and clients rely on.
      if (!fn) throw new Error(`unknown rpc: ${name}`);
      try {
        return await fn(params, ctx, runner);
      } catch (e) {
        throw failure(id, e);
      }
    },
    async stop() {
      stopped = true;
      handle.state = "disabled";
    },
  };
  return handle;
}
