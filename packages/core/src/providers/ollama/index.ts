// The model-ollama plugin, built into the core: the native Ollama API on this computer and any extra hosts. Same plugin
// id, provider id (`ollama`), model ids (`ollama/<name>`, `ollama/@<host>/<name>`), RPCs (`plugin/model-ollama/local/models`,
// `local/unload`), settings (`baseUrl`, `hosts`) and measurement file (`<home>/model-ollama/state.json`) as the plugin had.
import type { PluginContext } from "@apollo/plugin-sdk";
import type { BuiltinPlugin } from "../../builtin-plugin.js";
import { Ollama } from "./provider.js";

// One instance per activation: a settings change rebuilds ctx, and with it the hosts and clients, as a respawn did.
const instances = new WeakMap<PluginContext, Ollama>();
function instance(ctx: PluginContext): Ollama {
  let o = instances.get(ctx);
  if (!o) instances.set(ctx, (o = new Ollama(ctx.settings)));
  return o;
}

export const MODEL_OLLAMA: BuiltinPlugin = {
  manifest: {
    id: "model-ollama",
    version: "0.1.0",
    protocolVersion: 1,
    server: "(built in)",
    permissions: ["network"],
    contributes: { providers: ["ollama"] },
    settingsSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", description: "Ollama server on this computer.", default: "http://127.0.0.1:11434" },
        hosts: {
          type: "array",
          description:
            "Optional extra Ollama servers (another computer on your network). Their models list as ollama/@<id>/<model>. Memory fit is shown only when budgetMb is given.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
              name: { type: "string" },
              baseUrl: { type: "string" },
              budgetMb: { type: "number", description: "GPU memory the server may use, in MB (e.g. 12288 for a 12 GB card)." },
            },
            required: ["id", "baseUrl"],
            additionalProperties: false,
          },
          default: [],
        },
      },
      additionalProperties: false,
    },
  },
  def: {
    provider: (ctx) => instance(ctx).provider(),
    rpc: {
      "local/models": async (_params, ctx) => instance(ctx).localModels(),
      "local/unload": async (params, ctx) => instance(ctx).unload(String((params as { model?: unknown } | null)?.model ?? "")),
    },
  },
};
