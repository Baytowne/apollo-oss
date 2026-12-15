// Host (core) side of the IPC wire: manifest validation and plugin process lifecycle.
import { fork } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ToolContent } from "@apollo/protocol";
import {
  MEMORY_SCOPE_VERSION,
  PLUGIN_PROTOCOL_VERSION,
  type MemoryBackend,
  type PluginHandle,
  type PluginManifest,
  type PluginPermission,
  type ProviderEvent,
  type ExecOptions,
  type Runner,
  type SpawnPluginOptions,
  type BackgroundTaskInput,
  type ThreadApprovalDecision,
  type ThreadEnsureOptions,
  type ThreadPromptInput,
  type ToolResult,
} from "./types.js";
import { toolConnection } from "./connection-identity.js";
import { RUNNER_OPS, isRunnerOp, type CallTarget, type HostRunnerParams, type HostToPlugin, type PluginToHost, type PluginsCallParams } from "./wire.js";

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Only a well-formed identity's four fields cross the wire; nothing else from the core's connection record. */
const connectionCtx = (value: unknown) => {
  const connection = toolConnection(value);
  return connection ? { connection } : {};
};
const PERMISSIONS: Record<PluginPermission, true> = {
  fs: true,
  shell: true,
  network: true,
  memory: true,
  secrets: true,
  connections: true,
  agent: true,
  plugins: true,
  models: true,
};
const READY_TIMEOUT_MS = 10_000;

/**
 * The memory backend proxy. Before its first call it asks the plugin which scope contract it enforces: a backend (or an
 * SDK in the plugin process) too old to report `MEMORY_SCOPE_VERSION` would ignore `scope` and answer with the whole
 * bank, so every call is refused until a current build runs. Only a confirmed version is remembered.
 */
function scopedMemory(id: string, call: (method: string, params: unknown) => Promise<unknown>): MemoryBackend {
  let confirmed = false;
  const outdated = () =>
    new Error(`memory plugin ${id} is outdated: it does not report Apollo's memory scope contract v${MEMORY_SCOPE_VERSION}. Rebuild it with the core and restart; memory stays off until then.`);
  const ready = async () => {
    if (confirmed) return;
    let version: unknown;
    try {
      version = await call("scopeVersion", {});
    } catch (e) {
      throw /unknown method/.test((e as Error).message) ? outdated() : e;
    }
    if (typeof version !== "number" || version < MEMORY_SCOPE_VERSION) throw outdated();
    confirmed = true;
  };
  return {
    scopeVersion: MEMORY_SCOPE_VERSION,
    recall: async (req) => (await ready(), call("recall", req)) as never,
    retain: async (req) => void (await ready(), await call("retain", req)),
    mentalModels: async (projectTag) => (await ready(), call("mentalModels", { projectTag })) as never,
    invalidate: async (ids, reason) => (await ready(), call("invalidate", { ids, reason })) as never,
  };
}
const STOP_GRACE_MS = 2_000;
// Plugin children receive only process-launch basics. Credential values travel through
// manifest-declared secretRefs in the init frame, never via the whole host env.
const CHILD_ENV = new Set(["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TERM", "APOLLO_HOME", "USER", "LOGNAME"]);
/** Which CA certificates the core trusts (paths, not credentials): plugins make the provider calls, so they trust the same. */
const CA_ENV = new Set(["SSL_CERT_FILE", "SSL_CERT_DIR"]);
/** The only Node option passed on: trust the system/OpenSSL store (`SSL_CERT_FILE`) instead of Node's built-in list. NODE_OPTIONS itself never is, since it can load code. */
const OPENSSL_CA = "--use-openssl-ca";
/** The ssh-agent socket, for plugins that manage connections (a path, not a credential). */
const CONNECTIONS_ENV = new Set(["SSH_AUTH_SOCK"]);

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads and validates a manifest. The returned `server` is the absolute path of the entry. */
export function loadManifest(manifestPath: string): PluginManifest {
  const file = resolve(manifestPath);
  const fail = (why: string) => new Error(`Invalid plugin manifest ${file}: ${why}`);
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw fail(`cannot read JSON (${errorMessage(e)})`);
  }
  if (typeof m !== "object" || m === null || Array.isArray(m)) throw fail("must be a JSON object");
  if (typeof m.id !== "string" || !ID_RE.test(m.id)) throw fail(`"id" must match ${ID_RE}, got ${JSON.stringify(m.id)}`);
  if (typeof m.version !== "string") throw fail(`"version" must be a string`);
  if (m.protocolVersion !== PLUGIN_PROTOCOL_VERSION) {
    throw fail(`"protocolVersion" must be ${PLUGIN_PROTOCOL_VERSION}, got ${JSON.stringify(m.protocolVersion)}`);
  }
  if (typeof m.server !== "string" || m.server === "") throw fail(`"server" must be a non-empty string`);
  const server = resolve(dirname(file), m.server);
  if (!statSync(server, { throwIfNoEntry: false })?.isFile()) throw fail(`server entry not found: ${server}`);
  if (!Array.isArray(m.permissions)) throw fail(`"permissions" must be an array`);
  const unknown = m.permissions.filter((p) => !Object.hasOwn(PERMISSIONS, p));
  if (unknown.length) {
    throw fail(`unknown permission(s) ${unknown.map((p) => JSON.stringify(p)).join(", ")}; known: ${Object.keys(PERMISSIONS).join(", ")}`);
  }
  const contributes = m.contributes ?? {};
  if (typeof contributes !== "object" || Array.isArray(contributes)) throw fail(`"contributes" must be an object`);
  if (m.secretRefs !== undefined && !(Array.isArray(m.secretRefs) && m.secretRefs.every((s) => typeof s === "string"))) {
    throw fail(`"secretRefs" must be an array of strings`);
  }
  return { ...m, contributes, server } as unknown as PluginManifest;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  runner?: Runner;
  /** Aborted when the tool call is cancelled: stops the commands its runner is running. */
  stop?: AbortController;
  onProgress?(c: ToolContent): void;
  onStream?(e: ProviderEvent): void;
  /** Live output of a `runner.exec` served by a runner plugin. */
  onOutput?(stream: "stdout" | "stderr", text: string): void;
}

/** Forks the plugin and resolves once it replies `ready` (default within 10 s). */
export function spawnPlugin(opts: SpawnPluginOptions, readyTimeoutMs = READY_TIMEOUT_MS): Promise<PluginHandle> {
  const manifest = loadManifest(opts.manifestPath);
  const secrets: Record<string, string> = {};
  if (manifest.permissions.includes("secrets")) {
    for (const key of new Set([...(manifest.secretRefs ?? []), ...(opts.extraSecretRefs ?? [])])) {
      const value = opts.secrets?.[key] ?? opts.env[key];
      if (value !== undefined) secrets[key] = value;
    }
  }

  const env: NodeJS.ProcessEnv = {};
  const allowed = (key: string) => CHILD_ENV.has(key) || CA_ENV.has(key) || (manifest.permissions.includes("connections") && CONNECTIONS_ENV.has(key));
  const nodeOptions = Object.entries(opts.env).find(([k]) => k.toUpperCase() === "NODE_OPTIONS")?.[1] ?? "";
  const openSslCa = !process.versions.electron && (process.execArgv.includes(OPENSSL_CA) || nodeOptions.split(/\s+/).includes(OPENSSL_CA));
  for (const [key, value] of Object.entries(opts.env)) if (value !== undefined && allowed(key.toUpperCase())) env[key] = value;
  // Under the desktop's bundled core, process.execPath is the app's Electron binary: run it as plain Node.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const child = fork(manifest.server, [], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env,
    execArgv: openSslCa ? [OPENSSL_CA] : [],
    // A core started without a console (the terminal client's background engine) would otherwise give every plugin
    // its own visible console window on Windows, and closing one kills that plugin.
    windowsHide: true,
  });
  const send = (frame: HostToPlugin) => {
    if (child.connected) child.send(frame, () => {});
  };
  const pending = new Map<number, Pending>();
  /** `handle.idle()` callers, woken whenever the last call in flight settles. */
  let idleWaiters: (() => void)[] = [];
  const checkIdle = () => {
    if (pending.size || !idleWaiters.length) return;
    const wake = idleWaiters;
    idleWaiters = [];
    for (const w of wake) w();
  };
  let nextId = 1;
  let stopping = false;
  let exited = false;
  const exitedP = new Promise<void>((r) => child.once("exit", () => r()));

  function call(target: CallTarget, method: string, params: unknown, extra: Partial<Pending> = {}, signal?: AbortSignal): Promise<unknown> {
    if (handle.state !== "active") {
      return Promise.reject(new Error(`plugin ${manifest.id} is ${handle.state}${handle.error ? `: ${handle.error}` : ""}`));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const stop = extra.runner ? new AbortController() : undefined;
      const onAbort = () => {
        stop?.abort(signal!.reason);
        if (!pending.delete(id)) return;
        send({ t: "cancel", id });
        reject(signal!.reason);
        checkIdle();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        // Settled replies are taken out of `pending` before resolve/reject run; the check runs after this tick so it sees that.
        queueMicrotask(checkIdle);
      };
      pending.set(id, {
        ...extra,
        stop,
        resolve: (v) => (done(), resolve(v)),
        reject: (e) => (done(), reject(e)),
      });
      send({ t: "call", id, target, method, params, ...(extra.runner && { runner: true }) });
    });
  }

  async function* stream(req: Parameters<NonNullable<PluginHandle["provider"]>["stream"]>[0]): AsyncGenerator<ProviderEvent> {
    const { signal, ...wireReq } = req;
    const ac = new AbortController();
    const forward = () => ac.abort(signal!.reason);
    if (signal?.aborted) forward();
    signal?.addEventListener("abort", forward, { once: true });
    const queue: ProviderEvent[] = [];
    // Assigned from callbacks; the casts stop TS from narrowing them to their initial values.
    let wake = null as (() => void) | null;
    let finished = false as boolean;
    let failure = null as { error: unknown } | null;
    const onStream = (ev: ProviderEvent) => (queue.push(ev), wake?.());
    call("provider", "stream", wireReq, { onStream }, ac.signal).then(
      () => ((finished = true), wake?.()),
      (error) => ((failure = { error }), (finished = true), wake?.()),
    );
    try {
      for (;;) {
        if (queue.length) {
          yield queue.shift()!;
          continue;
        }
        if (finished) {
          if (failure) throw failure.error;
          return;
        }
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    } finally {
      signal?.removeEventListener("abort", forward);
      // Consumer stopped early: cancel the plugin side.
      if (!finished) ac.abort();
    }
  }

  const { contributes } = manifest;
  const handle: PluginHandle = {
    manifest,
    state: "starting",
    error: null,
    callTool: (name, input, ctx, runner, onProgress, signal) =>
      call(
        "tool",
        name,
        { input, ctx: { threadId: ctx.threadId, toolCallId: ctx.toolCallId, projectRoot: ctx.projectRoot, ...connectionCtx(ctx.connection) } },
        { runner, onProgress },
        signal,
      ) as Promise<ToolResult>,
    provider: contributes.providers?.length
      ? {
          listModels: () => call("provider", "listModels", null) as never,
          stream,
          // The receipt crosses the wire as the reply; an older plugin replies null, which reads as no receipt.
          toolResult: async (id, result) => {
            const r = (await call("provider", "toolResult", { id, result })) as { delivered?: unknown } | null | undefined;
            return r && typeof r.delivered === "boolean" ? { delivered: r.delivered } : undefined;
          },
        }
      : null,
    runnerProvider: contributes.runners?.length
      ? {
          validateSettings: async (kind, settings) => void (await call("runner", "validateSettings", { kind, settings })),
          test: (connection) => call("runner", "test", connection) as never,
          createRunner(connection) {
            const runnerId = call("runner", "createRunner", connection).then((r) => {
              if (r && typeof r === "object" && "runnerId" in r && typeof r.runnerId === "string") return r.runnerId;
              throw new Error(`plugin ${manifest.id} createRunner returned no runnerId`);
            });
            runnerId.catch(() => {}); // surfaced by the first op instead
            return Object.fromEntries(
              RUNNER_OPS.map((op) => [op, async (...args: unknown[]) => {
                // An exec's signal and output callback cannot cross the wire: the signal cancels the call (the plugin's
                // runner stops the command), and the callback is served by `exec_output` frames.
                const execOpts = op === "exec" ? (args[1] as ExecOptions | undefined) : undefined;
                const signal = execOpts?.signal;
                const onOutput = execOpts?.onOutput;
                if (signal || onOutput) args = [args[0], { ...execOpts, signal: undefined, onOutput: undefined }, ...args.slice(2)];
                return call("runner", `runner.${op}`, { runnerId: await runnerId, args, ...(onOutput && { streamOutput: true }) }, onOutput ? { onOutput } : {}, signal);
              }]),
            ) as unknown as Runner;
          },
        }
      : null,
    memory: contributes.memory ? scopedMemory(manifest.id, (method, params) => call("memory", method, params)) : null,
    callRpc: (name, params, runner) => call("rpc", name, params, runner ? { runner } : {}),
    idle: () => (pending.size === 0 || exited ? Promise.resolve() : new Promise<void>((r) => idleWaiters.push(r))),
    async stop() {
      if (exited) return;
      stopping = true;
      handle.state = "disabled";
      send({ t: "shutdown" });
      const timer = setTimeout(() => child.kill(), STOP_GRACE_MS);
      await exitedP;
      clearTimeout(timer);
    },
  };

  /** `ctx.threads` subscriptions by thread id; ended when the plugin stops or exits. */
  const replySubs = new Map<string, Promise<() => void>>();
  /** `ctx.threads.onApproval` subscriptions by thread id, same lifetime. */
  const approvalSubs = new Map<string, Promise<() => void>>();
  const endSubs = () => {
    for (const subs of [replySubs, approvalSubs]) {
      for (const off of subs.values()) off.then((f) => f(), () => {});
      subs.clear();
    }
  };
  /** One core subscription per thread in `subs`, shared by every plugin-side callback. */
  async function sub(subs: Map<string, Promise<() => void>>, threadId: string, make: () => Promise<() => void>) {
    let s = subs.get(threadId);
    if (!s) {
      s = make();
      subs.set(threadId, s);
      const made = s;
      made.catch(() => subs.get(threadId) === made && subs.delete(threadId));
    }
    await s;
    // Ended meanwhile (plugin exit): drop the subscription the core just made.
    if (exited) (await s)();
  }
  const unsub = (subs: Map<string, Promise<() => void>>, threadId: string) => {
    subs.get(threadId)?.then((f) => f(), () => {});
    subs.delete(threadId);
  };

  /** Plugin calls `ctx.threads`: refused without the `agent` permission; ownership is checked by the core's threads host. */
  async function serveThreadsCall(id: number, method: string, params: unknown) {
    try {
      if (!manifest.permissions.includes("agent")) throw new Error(`plugin ${manifest.id} needs the "agent" permission to use ctx.threads`);
      const host = opts.threads?.() ?? null;
      if (!host) throw new Error("ctx.threads is not available on this core");
      const p = (params ?? {}) as { key?: unknown; opts?: unknown; threadId?: unknown; input?: unknown; requestId?: unknown; decision?: unknown; jobId?: unknown };
      const threadId = p.threadId as string;
      let result: unknown = null;
      if (method === "ensure") result = await host.ensure(manifest.id, p.key as string, p.opts as ThreadEnsureOptions);
      else if (method === "background") {
        if (!host.background) throw new Error("background jobs are not available on this core");
        result = await host.background(manifest.id, threadId, p.input as BackgroundTaskInput);
      } else if (method === "backgroundJobs") {
        if (!host.backgroundJobs) throw new Error("background jobs are not available on this core");
        result = await host.backgroundJobs(manifest.id, threadId);
      } else if (method === "cancelBackground") {
        if (!host.cancelBackground) throw new Error("background jobs are not available on this core");
        result = await host.cancelBackground(manifest.id, threadId, p.jobId as string);
      } else if (method === "prompt") result = await host.prompt(manifest.id, threadId, p.input as ThreadPromptInput);
      else if (method === "subscribe") await sub(replySubs, threadId, () => host.subscribe(manifest.id, threadId, (reply) => send({ t: "reply", threadId, reply })));
      else if (method === "unsubscribe") unsub(replySubs, threadId);
      else if (method === "watchApprovals")
        await sub(approvalSubs, threadId, () =>
          host.watchApprovals(manifest.id, threadId, {
            requested: (approval) => send({ t: "approval", threadId, approval }),
            resolved: (resolved) => send({ t: "approval_resolved", threadId, resolved }),
          }),
        );
      else if (method === "unwatchApprovals") unsub(approvalSubs, threadId);
      else if (method === "resolveApproval") await host.resolveApproval(manifest.id, threadId, p.requestId as string, p.decision as ThreadApprovalDecision);
      else throw new Error(`unknown threads method: ${method}`);
      send({ t: "result", id, result });
    } catch (e) {
      send({ t: "error", id, message: errorMessage(e) });
    }
  }

  /** Plugin calls `ctx.plugins.call`: refused without the `plugins` permission; the core checks the target's exports. */
  async function servePluginsCall(id: number, method: string, params: unknown) {
    try {
      if (!manifest.permissions.includes("plugins")) throw new Error(`plugin ${manifest.id} needs the "plugins" permission to use ctx.plugins`);
      if (method !== "call") throw new Error(`unknown plugins method: ${method}`);
      const host = opts.plugins?.() ?? null;
      if (!host) throw new Error("ctx.plugins is not available on this core");
      const p = (params ?? {}) as Partial<PluginsCallParams>;
      if (typeof p.pluginId !== "string" || typeof p.method !== "string") throw new Error("ctx.plugins.call needs a plugin id and a method");
      send({ t: "result", id, result: (await host.call(manifest.id, p.pluginId, p.method, p.params ?? null)) ?? null });
    } catch (e) {
      send({ t: "error", id, message: errorMessage(e) });
    }
  }

  /** The plugin's in-flight `models` calls, stopped by its `cancel` frame or when it exits. */
  const modelCalls = new Map<number, AbortController>();

  /** Plugin calls `ctx.models`: refused without the `models` permission; the core refuses in-app installs and unknown models. */
  async function serveModelsCall(id: number, method: string, params: unknown) {
    const ac = new AbortController();
    modelCalls.set(id, ac);
    try {
      if (!manifest.permissions.includes("models")) throw new Error(`plugin ${manifest.id} needs the "models" permission to use ctx.models`);
      const host = opts.models?.() ?? null;
      if (!host) throw new Error("ctx.models is not available on this core");
      if (method === "list") send({ t: "result", id, result: await host.list(manifest.id) });
      else if (method === "complete") {
        const p = (params ?? {}) as Parameters<typeof host.complete>[1];
        for await (const event of host.complete(manifest.id, p, ac.signal)) {
          if (ac.signal.aborted) break;
          send({ t: "model_event", id, event });
        }
        send({ t: "result", id, result: null });
      } else throw new Error(`unknown models method: ${method}`);
    } catch (e) {
      send({ t: "error", id, message: ac.signal.aborted ? "aborted" : errorMessage(e) });
    } finally {
      modelCalls.delete(id);
    }
  }

  /** Plugin asks the host to run a Runner method for one of its in-flight tool calls. */
  async function serveRunnerCall(id: number, method: string, params: HostRunnerParams) {
    try {
      const entry = pending.get(params.callId);
      const runner = entry?.runner;
      if (!runner) throw new Error(`no active tool call ${params.callId} for runner.${method}`);
      if (!isRunnerOp(method)) throw new Error(`unknown runner method: ${method}`);
      // A command started for a tool call stops when that call is cancelled (a steer or Stop). Its live output, when
      // the plugin asked for it, goes back as `exec_output` frames for this call.
      const onOutput = method === "exec" && params.streamOutput ? (stream: "stdout" | "stderr", text: string) => send({ t: "exec_output", id, stream, text }) : undefined;
      const args = method === "exec" && (entry.stop || onOutput)
        ? [params.args[0], { ...((params.args[1] as ExecOptions | undefined) ?? {}), ...(entry.stop && { signal: entry.stop.signal }), ...(onOutput && { onOutput }) }, ...params.args.slice(2)]
        : params.args;
      const result = await (runner[method] as (...a: unknown[]) => Promise<unknown>).apply(runner, args);
      send({ t: "result", id, result: result ?? null });
    } catch (e) {
      send({ t: "error", id, message: errorMessage(e) });
    }
  }

  return new Promise((resolveSpawn, rejectSpawn) => {
    const readyTimer = setTimeout(() => {
      stopping = true;
      handle.state = "error";
      handle.error = `no ready within ${readyTimeoutMs} ms`;
      child.kill();
      rejectSpawn(new Error(`plugin ${manifest.id} did not become ready within ${readyTimeoutMs} ms`));
    }, readyTimeoutMs);

    child.on("message", (frame: PluginToHost) => {
      switch (frame.t) {
        case "ready":
          if (handle.state !== "starting") return;
          clearTimeout(readyTimer);
          handle.state = "active";
          resolveSpawn(handle);
          return;
        case "result":
        case "error": {
          const p = pending.get(frame.id);
          if (!p) return;
          pending.delete(frame.id);
          if (frame.t === "result") p.resolve(frame.result);
          else p.reject(Object.assign(new Error(frame.message), frame.data === undefined ? {} : { data: frame.data }));
          return;
        }
        case "stream":
          pending.get(frame.id)?.onStream?.(frame.event);
          return;
        case "progress":
          pending.get(frame.id)?.onProgress?.(frame.content);
          return;
        case "exec_output":
          pending.get(frame.id)?.onOutput?.(frame.stream, frame.text);
          return;
        case "call":
          if (frame.target === "threads") void serveThreadsCall(frame.id, frame.method, frame.params);
          else if (frame.target === "plugins") void servePluginsCall(frame.id, frame.method, frame.params);
          else if (frame.target === "models") void serveModelsCall(frame.id, frame.method, frame.params);
          else void serveRunnerCall(frame.id, frame.method, frame.params as HostRunnerParams);
          return;
        case "cancel":
          modelCalls.get(frame.id)?.abort();
          return;
        case "log":
          opts.log(frame.level, manifest.id, frame.message);
          return;
      }
    });

    const fail = (reason: string, code: number | null) => {
      if (exited) return;
      exited = true;
      clearTimeout(readyTimer);
      endSubs();
      for (const ac of modelCalls.values()) ac.abort();
      modelCalls.clear();
      const err = new Error(`plugin ${manifest.id} ${reason}`);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      if (stopping) return;
      const wasActive = handle.state === "active";
      handle.state = "error";
      handle.error = reason;
      if (wasActive) opts.onExit(code);
      else rejectSpawn(err);
    };
    child.on("exit", (code, signal) => fail(`exited (code ${code}${signal ? `, signal ${signal}` : ""})`, code));
    child.on("error", (e) => {
      fail(`process error: ${e.message}`, null);
      child.kill();
    });
    send({ t: "init", manifest, settings: opts.settings, secrets });
  });
}
