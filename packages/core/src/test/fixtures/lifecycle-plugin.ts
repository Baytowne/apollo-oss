// Test plugin for live install, enable/disable, settings and secrets: its model id and replies reflect the settings it started with.
import { createHash } from "node:crypto";
import { definePlugin } from "@apollo/plugin-sdk";

let started = "first";
definePlugin({
  activate(ctx) {
    started = typeof ctx.settings.model === "string" ? ctx.settings.model : "first";
  },
  tools: {
    lifecycle_echo: async () => ({ output: "echo" }),
    // A call still in flight when a settings change arrives: it answers with the settings its process started with.
    lifecycle_wait: async (input) => {
      const ms = typeof (input as { ms?: unknown })?.ms === "number" ? (input as { ms: number }).ms : 0;
      await new Promise((r) => setTimeout(r, ms));
      return { output: `waited under ${started}` };
    },
  },
  provider: (ctx) => {
    const model = typeof ctx.settings.model === "string" ? ctx.settings.model : "first";
    return {
      listModels: async () => [{ id: `lifecycle/${model}`, provider: "lifecycle", contextWindow: null }],
      async *stream() {
        yield { type: "text", text: `served by ${model}` };
        yield { type: "done", finishReason: "stop", usage: null };
      },
    };
  },
  rpc: {
    // A digest, so the test can tell which value arrived without any RPC carrying it.
    secret_digest: async (_p, ctx) => createHash("sha256").update(ctx.secrets.LIFECYCLE_TOKEN_REF ?? "").digest("hex"),
  },
});
