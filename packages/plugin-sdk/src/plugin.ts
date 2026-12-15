// Plugin-process side of the IPC wire. `definePlugin` must be the only call in a plugin's server entry.
import type { Connection, ConnectionKind } from "@apollo/protocol";
import type {
  ModelCompleteEvent,
  ModelCompleteRequest,
  PluginModel,
  PluginModels,
  MemoryBackend,
  MemoryRecallRequest,
  MemoryRetainRequest,
  PluginContext,
  PluginDefinition,
  PluginThreads,
  Provider,
  ProviderRequest,
  ProviderToolResult,
  ExecOptions,
  Runner,
  RunnerProvider,
  ThreadApproval,
  ThreadApprovalResolved,
  ThreadPromptResult,
  ThreadReply,
} from "./types.js";
import {
  RUNNER_OPS,
  isRunnerOp,
  type CallFrame,
  type HostToPlugin,
  type PluginToHost,
  type RunnerOpParams,
  type ToolCallParams,
} from "./wire.js";
import { toolConnection } from "./connection-identity.js";

const INIT_TIMEOUT_MS = 10_000;

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function definePlugin(def: PluginDefinition): void {
  if (!process.send) {
    console.error("[apollo:plugin] no IPC channel; plugins must be started by the Apollo host");
    process.exit(2);
  }
  // The host sets this only so the desktop's Electron binary runs this process as Node; tools' children must not inherit it.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const post = (frame: PluginToHost) => {
    if (process.connected) process.send!(frame);
  };

  let ctx: PluginContext | null = null;
  let provider: Provider | null = null;
  let runnerProvider: RunnerProvider | null = null;
  let memory: MemoryBackend | null = null;
  // ponytail: runners live until the process exits; add a dispose op if connections churn.
  const runners = new Map<string, Runner>();
  let nextRunnerId = 1;
  const aborts = new Map<number, AbortController>();
  const hostCalls = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; onOutput?(stream: "stdout" | "stderr", text: string): void; onModelEvent?(e: ModelCompleteEvent): void }>();
  let nextHostCallId = 1;

  const initTimer = setTimeout(() => {
    console.error("[apollo:plugin] no init frame within 10 s; exiting");
    process.exit(2);
  }, INIT_TIMEOUT_MS);

  const hostCall = (target: "runner" | "threads" | "plugins" | "models", method: string, params: unknown, onOutput?: (stream: "stdout" | "stderr", text: string) => void) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextHostCallId++;
      hostCalls.set(id, { resolve, reject, onOutput });
      post({ t: "call", id, target, method, params });
    });

  /** Runner whose calls go back to the host, served by the runner of tool call `callId`. */
  const hostRunner = (callId: number): Runner =>
    Object.fromEntries(RUNNER_OPS.map((op) => [op, (...args: unknown[]) => {
      // A signal cannot cross the wire; the host stops the command when it cancels the tool call. An output callback
      // stays here and is fed by the host's `exec_output` frames.
      const execOpts = op === "exec" ? (args[1] as ExecOptions | undefined) : undefined;
      const onOutput = execOpts?.onOutput;
      if (execOpts?.signal || onOutput) args = [args[0], { ...execOpts, signal: undefined, onOutput: undefined }, ...args.slice(2)];
      return hostCall("runner", op, { callId, args, ...(onOutput && { streamOutput: true }) }, onOutput);
    }])) as unknown as Runner;

  // ctx.threads: the core serves these only after every plugin is up, so a call awaited inside `activate` would stall it.
  let activating = true;
  const threadsCall = (method: string, params: unknown): Promise<unknown> =>
    activating ? Promise.reject(new Error("ctx.threads is not available during activate; call it once the plugin is running")) : hostCall("threads", method, params);
  const replySubs = new Map<string, { cbs: Set<(r: ThreadReply) => void>; ready: Promise<void> }>();
  type ApprovalCbs = { requested: (a: ThreadApproval) => void; resolved?: (r: ThreadApprovalResolved) => void };
  const approvalSubs = new Map<string, { cbs: Set<ApprovalCbs>; ready: Promise<void> }>();
  const threads: PluginThreads = {
    background: (threadId, input) => threadsCall("background", { threadId, input }) as ReturnType<PluginThreads["background"]>,
    backgroundJobs: (threadId) => threadsCall("backgroundJobs", { threadId }) as ReturnType<PluginThreads["backgroundJobs"]>,
    cancelBackground: (threadId, jobId) => threadsCall("cancelBackground", { threadId, jobId }) as ReturnType<PluginThreads["cancelBackground"]>,
    ensure: (key, opts) => threadsCall("ensure", { key, opts }) as Promise<{ threadId: string }>,
    prompt: (threadId, input) => threadsCall("prompt", { threadId, input }) as Promise<ThreadPromptResult>,
    onReply(threadId, cb) {
      let sub = replySubs.get(threadId);
      if (!sub) {
        const created = { cbs: new Set<(r: ThreadReply) => void>(), ready: threadsCall("subscribe", { threadId }).then(() => undefined) };
        sub = created;
        replySubs.set(threadId, created);
        created.ready.catch((e: unknown) => {
          if (replySubs.get(threadId) === created) replySubs.delete(threadId);
          post({ t: "log", level: "warn", message: `ctx.threads.onReply(${threadId}) refused: ${errorMessage(e)}` });
        });
      }
      const { cbs, ready } = sub;
      cbs.add(cb);
      const off = () => {
        if (!cbs.delete(cb) || cbs.size > 0 || replySubs.get(threadId) !== sub) return;
        replySubs.delete(threadId);
        threadsCall("unsubscribe", { threadId }).catch(() => {});
      };
      return Object.assign(off, { ready });
    },
    onApproval(threadId, cb, onResolved) {
      let sub = approvalSubs.get(threadId);
      if (!sub) {
        const created = { cbs: new Set<ApprovalCbs>(), ready: threadsCall("watchApprovals", { threadId }).then(() => undefined) };
        sub = created;
        approvalSubs.set(threadId, created);
        created.ready.catch((e: unknown) => {
          if (approvalSubs.get(threadId) === created) approvalSubs.delete(threadId);
          post({ t: "log", level: "warn", message: `ctx.threads.onApproval(${threadId}) refused: ${errorMessage(e)}` });
        });
      }
      const { cbs, ready } = sub;
      const entry: ApprovalCbs = { requested: cb, resolved: onResolved };
      cbs.add(entry);
      const off = () => {
        if (!cbs.delete(entry) || cbs.size > 0 || approvalSubs.get(threadId) !== sub) return;
        approvalSubs.delete(threadId);
        threadsCall("unwatchApprovals", { threadId }).catch(() => {});
      };
      return Object.assign(off, { ready });
    },
    resolveApproval: async (threadId, requestId, decision) => {
      await threadsCall("resolveApproval", { threadId, requestId, decision });
    },
  };
  // ctx.models: like ctx.threads, served once the plugin is running. A complete is one host call whose events arrive as
  // `model_event` frames; breaking out of the loop or aborting the signal sends `cancel` for it.
  const modelsCall = (method: string, params: unknown) =>
    activating ? Promise.reject(new Error("ctx.models is not available during activate; call it once the plugin is running")) : hostCall("models", method, params);
  const models: PluginModels = {
    list: () => modelsCall("list", {}) as Promise<PluginModel[]>,
    async *complete(req: ModelCompleteRequest): AsyncGenerator<ModelCompleteEvent> {
      const { signal, ...wireReq } = req;
      signal?.throwIfAborted();
      if (activating) throw new Error("ctx.models is not available during activate; call it once the plugin is running");
      const id = nextHostCallId++;
      const queue: ModelCompleteEvent[] = [];
      let wake = null as (() => void) | null;
      let finished = false as boolean;
      let failure = null as { error: Error } | null;
      hostCalls.set(id, {
        resolve: () => ((finished = true), wake?.()),
        reject: (error) => ((failure = { error }), (finished = true), wake?.()),
        onModelEvent: (e) => (queue.push(e), wake?.()),
      });
      const cancel = () => {
        if (finished || !hostCalls.has(id)) return;
        hostCalls.delete(id);
        post({ t: "cancel", id });
        failure = { error: signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("aborted"), { name: "AbortError" }) };
        finished = true;
        wake?.();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      post({ t: "call", id, target: "models", method: "complete", params: wireReq });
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
        signal?.removeEventListener("abort", cancel);
        // The consumer stopped early (break or throw): stop the host's request too.
        cancel();
      }
    },
  };

  /** Runs plugin callbacks for a host frame; one that throws is logged and does not stop the others. */
  const fire = <T>(cbs: Iterable<((v: T) => void) | undefined>, v: T, what: string) => {
    for (const cb of cbs) {
      try {
        cb?.(v);
      } catch (e) {
        post({ t: "log", level: "error", message: `ctx.threads.${what} callback failed: ${errorMessage(e)}` });
      }
    }
  };

  const need = <T>(v: T | null, what: string): T => {
    if (!v) throw new Error(`plugin does not implement ${what}`);
    return v;
  };

  async function dispatch(f: CallFrame, signal: AbortSignal): Promise<unknown> {
    const c = need(ctx, "calls before init");
    const p = f.params as Record<string, unknown>;
    switch (f.target) {
      case "tool": {
        const handler = def.tools?.[f.method];
        if (!handler) throw new Error(`unknown tool: ${f.method}`);
        const { input, ctx: tc } = f.params as ToolCallParams;
        const connection = toolConnection(tc.connection);
        return handler(input, {
          threadId: tc.threadId,
          toolCallId: tc.toolCallId,
          projectRoot: tc.projectRoot,
          ...(connection ? { connection } : {}),
          runner: hostRunner(f.id),
          signal,
          progress: (content) => post({ t: "progress", id: f.id, content }),
        });
      }
      case "provider": {
        const pv = need(provider, "a provider");
        if (f.method === "listModels") return pv.listModels();
        if (f.method === "toolResult") {
          const { id, result } = f.params as { id: string; result: ProviderToolResult };
          return need(pv.toolResult?.bind(pv) ?? null, "provider.toolResult")(id, result);
        }
        if (f.method === "stream") {
          for await (const event of pv.stream({ ...(f.params as ProviderRequest), signal })) {
            post({ t: "stream", id: f.id, event });
          }
          return null;
        }
        break;
      }
      case "runner": {
        const rp = need(runnerProvider, "a runner");
        if (f.method === "validateSettings") return rp.validateSettings(p.kind as ConnectionKind, p.settings as Record<string, unknown>);
        if (f.method === "test") return rp.test(f.params as Connection);
        if (f.method === "createRunner") {
          const runnerId = String(nextRunnerId++);
          runners.set(runnerId, rp.createRunner(f.params as Connection));
          return { runnerId };
        }
        const op = f.method.startsWith("runner.") ? f.method.slice(7) : "";
        if (isRunnerOp(op)) {
          const { runnerId, args, streamOutput } = f.params as RunnerOpParams;
          const runner = runners.get(runnerId);
          if (!runner) throw new Error(`unknown runner: ${runnerId}`);
          // A cancelled exec call stops its command; live output goes back as `exec_output` frames when asked for.
          const onOutput = streamOutput ? (stream: "stdout" | "stderr", text: string) => post({ t: "exec_output", id: f.id, stream, text }) : undefined;
          const opArgs = op === "exec" ? [args[0], { ...((args[1] as ExecOptions | undefined) ?? {}), signal, ...(onOutput && { onOutput }) }, ...args.slice(2)] : args;
          return (runner[op] as (...a: unknown[]) => Promise<unknown>).apply(runner, opArgs);
        }
        break;
      }
      case "memory": {
        const m = need(memory, "a memory backend");
        if (f.method === "scopeVersion") return m.scopeVersion ?? 0;
        if (f.method === "recall") return m.recall(f.params as MemoryRecallRequest);
        if (f.method === "retain") return m.retain(f.params as MemoryRetainRequest);
        if (f.method === "mentalModels") return m.mentalModels((p.projectTag as string | null) ?? null);
        if (f.method === "invalidate") return m.invalidate((p.ids as string[]) ?? [], String(p.reason ?? ""));
        break;
      }
      case "rpc": {
        const fn = def.rpc?.[f.method];
        if (!fn) throw new Error(`unknown rpc: ${f.method}`);
        return fn(f.params, c, f.runner ? hostRunner(f.id) : undefined);
      }
    }
    throw new Error(`unknown method: ${f.target}.${f.method}`);
  }

  async function handleCall(f: CallFrame) {
    const ac = new AbortController();
    aborts.set(f.id, ac);
    try {
      const result = await dispatch(f, ac.signal);
      post({ t: "result", id: f.id, result: result ?? null });
    } catch (e) {
      post({ t: "error", id: f.id, message: errorMessage(e) });
    } finally {
      aborts.delete(f.id);
    }
  }

  async function init(frame: Extract<HostToPlugin, { t: "init" }>) {
    clearTimeout(initTimer);
    const c: PluginContext = {
      manifest: frame.manifest,
      settings: frame.settings,
      secrets: frame.secrets,
      log: (level, message) => post({ t: "log", level, message }),
      threads,
      plugins: { call: (pluginId, method, params) => hostCall("plugins", "call", { pluginId, method, params: params ?? null }) },
      models,
    };
    try {
      await def.activate?.(c);
      provider = def.provider?.(c) ?? null;
      runnerProvider = def.runner?.(c) ?? null;
      memory = def.memory?.(c) ?? null;
    } catch (e) {
      console.error(`[apollo:plugin] activate failed: ${errorMessage(e)}`);
      process.exit(1);
    }
    ctx = c;
    activating = false;
    post({ t: "ready" });
  }

  process.on("message", (frame: HostToPlugin) => {
    switch (frame.t) {
      case "init":
        void init(frame);
        break;
      case "call":
        void handleCall(frame);
        break;
      case "cancel":
        aborts.get(frame.id)?.abort();
        break;
      case "result":
      case "error": {
        const pending = hostCalls.get(frame.id);
        hostCalls.delete(frame.id);
        if (frame.t === "result") pending?.resolve(frame.result);
        else pending?.reject(new Error(frame.message));
        break;
      }
      case "model_event":
        hostCalls.get(frame.id)?.onModelEvent?.(frame.event);
        break;
      case "exec_output":
        try {
          hostCalls.get(frame.id)?.onOutput?.(frame.stream, frame.text);
        } catch (e) {
          post({ t: "log", level: "error", message: `exec output callback failed: ${errorMessage(e)}` });
        }
        break;
      case "approval":
        fire([...(approvalSubs.get(frame.threadId)?.cbs ?? [])].map((c) => c.requested), frame.approval, "onApproval");
        break;
      case "approval_resolved":
        fire([...(approvalSubs.get(frame.threadId)?.cbs ?? [])].map((c) => c.resolved), frame.resolved, "onApproval resolved");
        break;
      case "reply":
        for (const cb of replySubs.get(frame.threadId)?.cbs ?? []) {
          try {
            cb(frame.reply);
          } catch (e) {
            post({ t: "log", level: "error", message: `ctx.threads.onReply callback failed: ${errorMessage(e)}` });
          }
        }
        break;
      case "shutdown":
        process.exit(0);
    }
  });
  // Host gone: nothing left to serve.
  process.on("disconnect", () => process.exit(0));
}
