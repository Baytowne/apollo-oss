import { definePlugin } from "../../plugin.js";
import type { PluginContext, ProviderToolResult } from "../../types.js";

let plugin: PluginContext;

definePlugin({
  activate(ctx) {
    plugin = ctx;
  },
  tools: {
    async read_upper(input, ctx) {
      const { path } = input as { path: string };
      ctx.progress({ type: "text", text: `reading ${path}` });
      const { text } = await ctx.runner.readFile(path);
      return { output: text.toUpperCase() };
    },
    async stream_exec(_input, ctx) {
      const chunks: string[] = [];
      const r = await ctx.runner.exec("build", { onOutput: (stream, text) => chunks.push(`${stream}:${text}`) });
      return { output: JSON.stringify({ chunks, stdout: r.stdout }) };
    },
    wait_abort: (_input, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          plugin.log("info", `aborted ${ctx.toolCallId}`);
          resolve({ output: "aborted" });
        });
      }),
  },
  provider: () => {
    const waiting = new Map<string, (r: ProviderToolResult) => void>();
    return {
      listModels: async () => [{ id: "fx/m1", provider: "fx", contextWindow: null }],
      async *stream(req) {
        if (req.model === "loop") {
          // plugin-sdk targets lib ES2023, which has no Promise.withResolvers.
          let answer!: (r: ProviderToolResult) => void;
          const result = new Promise<ProviderToolResult>((resolve) => (answer = resolve));
          waiting.set("t1", answer);
          yield { type: "tool_request", id: "t1", name: "read_upper", arguments: '{"path":"a"}' };
          const r = await result;
          yield { type: "text", text: `got ${r.output} ${r.isError}` };
        } else {
          yield { type: "text", text: `model ${req.model}` };
          yield { type: "reasoning", text: "thinking" };
        }
        yield { type: "done", finishReason: "stop", usage: null };
      },
      // Receipt shapes the host must read: a real receipt, none (a plugin built before receipts) and a malformed reply.
      toolResult: async (id, result) => {
        if (id === "legacy") return;
        if (id === "malformed") return { delivered: "yes" } as never;
        const answer = waiting.get(id);
        waiting.delete(id);
        answer?.(result);
        return { delivered: answer !== undefined };
      },
    };
  },
  runner: () => ({
    async validateSettings(kind, settings) {
      if (!settings.host) throw new Error(`${kind}: host is required`);
    },
    test: async (connection) => ({ ok: true, latencyMs: 1, detail: connection.name }),
    createRunner: (connection) => ({
      exec: async (command, opts) => {
        opts?.onOutput?.("stdout", "remote-1");
        opts?.onOutput?.("stderr", "remote-2");
        return { exitCode: 0, stdout: command, stderr: "", truncated: false, timedOut: false };
      },
      readFile: async () => ({ text: "", truncated: false }),
      writeFile: async () => {},
      stat: async () => null,
      listDir: async () => [],
      home: async () => `/home/${connection.name}`,
    }),
  }),
  memory: (ctx) => ({
    // Setting `color: "unscoped"` stands in for an outdated backend build that reports no scope contract.
    ...(ctx.settings.color === "unscoped" ? {} : { scopeVersion: 1 }),
    recall: async (req) => [{ id: "m1", text: `recalled ${req.query}`, type: "world", tags: req.scope.projectTag ? [req.scope.projectTag] : [], date: null }],
    retain: async () => {},
    mentalModels: async (projectTag) => (projectTag ? `<mental_models>${projectTag}</mental_models>` : null),
    invalidate: async (ids, reason) => ids.map((id) => ({ id, ok: id !== "bad", ...(id === "bad" ? { error: reason } : {}) })),
  }),
  rpc: {
    ping: async (params, ctx) => ({ pong: params, settings: ctx.settings, secrets: ctx.secrets }),
    env_state: async () => ({ declared: process.env.FX_KEY ?? null, unrelated: process.env.FX_OTHER ?? null }),
    ca_state: async () => ({ certFile: process.env.SSL_CERT_FILE ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, openSslCa: process.execArgv.includes("--use-openssl-ca") }),
    async runner_read(params, _ctx, runner) {
      if (!runner || !params || typeof params !== "object" || !("path" in params) || typeof params.path !== "string") throw new Error("runner and path required");
      return runner.readFile(params.path);
    },
    crash: async () => process.exit(3),
  },
});
