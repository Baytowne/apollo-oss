// The model-litellm plugin, built into the core: the LiteLLM proxy (provider id `litellm`, model ids `litellm/<model>`)
// and the owner's custom APIs (provider ids `custom-<uuid>`, and the migrated `openai-compatible`, routed here by
// `PluginRegistry.provider`). Same plugin id, RPCs (`plugin/model-litellm/auth/*`, `connections/*`, `usage`,
// `usage/accounts`), settings and secret names as the plugin had. Connections stay in
// `<home>/secrets/model-litellm/connections.json`, read and written in place in the same format; the proxy key stays
// `APOLLO_LITELLM_KEY` (env or `<home>/.env`). Off for a new home, as before.
import type { PluginContext } from "@apollo/plugin-sdk";
import type { BuiltinPlugin } from "../../builtin-plugin.js";
import { Connections } from "./connections.js";
import { within } from "./deadline.js";
import { createProvider } from "./provider.js";

// One store per activation: a settings change rebuilds ctx, and with it the connection store, as a respawn did.
const stores = new WeakMap<PluginContext, Connections>();
function connections(ctx: PluginContext): Connections {
  const c = stores.get(ctx);
  if (!c) throw new Error("plugin model-litellm is not running");
  return c;
}

export const MODEL_LITELLM: BuiltinPlugin = {
  manifest: {
    id: "model-litellm",
    version: "0.1.0",
    protocolVersion: 1,
    title: "LiteLLM and custom APIs",
    offByDefault: true,
    server: "(built in)",
    permissions: ["network", "secrets"],
    contributes: { providers: ["litellm"] },
    settingsSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", description: "OpenAI-compatible base URL of the LiteLLM proxy.", default: "http://127.0.0.1:4100/v1" },
        exclude: { type: "string", description: "Case-insensitive regex; matching model ids are hidden. Empty string disables the filter.", default: "omp" },
        imageDescriptionModel: {
          type: "string",
          default: "",
          description:
            "Optional vision helper (full provider/model id) for text-only conversations, or a comma-separated list tried in order when one is out of quota or refuses auth. Explicitly authorizes image-description calls on each listed provider, including its normal billing. Must advertise image input. Empty continues with an honest unavailable-image note; never changes the conversation model.",
        },
        compatBaseUrl: { type: "string", description: "Legacy custom API address, imported once." },
        compatName: { type: "string", description: "Legacy custom API display name." },
      },
      additionalProperties: false,
    },
    secretRefs: ["APOLLO_LITELLM_KEY", "APOLLO_OPENAI_COMPATIBLE_API_KEY"],
  },
  def: {
    provider: (ctx) => {
      const store = new Connections(ctx.settings, ctx.secrets);
      stores.set(ctx, store);
      const legacy = createProvider(ctx.settings, ctx.secrets);
      return {
        listModels: async () => {
          // A hung proxy must not hide the custom APIs (each of which has its own deadline in Connections).
          const [a, b] = await Promise.all([within(legacy.listModels(), []), store.listModels()]);
          return [...a, ...b];
        },
        stream: (req) => (req.model.startsWith("litellm/") ? legacy.stream(req) : store.stream(req)),
      };
    },
    rpc: {
      "auth/status": async (_p, ctx) => connections(ctx).authStatus(),
      "auth/key": (p, ctx) => connections(ctx).authKey(p),
      "auth/logout": async (_p, ctx) => connections(ctx).authLogout(),
      "connections/list": async (_p, ctx) => connections(ctx).list(),
      "connections/save": async (p, ctx) => connections(ctx).save(p),
      "connections/delete": async (p, ctx) => connections(ctx).delete(p),
      "connections/discover": (p, ctx) => connections(ctx).discover(p),
      "connections/test": (p, ctx) => connections(ctx).test(p),
      usage: (p, ctx) => connections(ctx).usage(p),
      "usage/accounts": async (_p, ctx) => connections(ctx).usageAccounts(),
    },
  },
};