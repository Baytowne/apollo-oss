// The model-anthropic plugin, built into the core: the Claude Messages API with an owner Console key. Same plugin id,
// provider id (`anthropic`), model ids (`anthropic/<model>`) and `imageDescriptionModel` setting as the plugin had. The
// key stays `APOLLO_ANTHROPIC_API_KEY` in `<home>/.env` (written by `claude/key/set`) and arrives through secretRefs.
import type { BuiltinPlugin } from "../../builtin-plugin.js";
import { createProvider, KEY_ENV } from "./provider.js";

export const MODEL_ANTHROPIC: BuiltinPlugin = {
  manifest: {
    id: "model-anthropic",
    version: "0.1.0",
    protocolVersion: 1,
    server: "(built in)",
    permissions: ["network", "secrets"],
    contributes: { providers: ["anthropic"] },
    secretRefs: [KEY_ENV],
    settingsSchema: {
      type: "object",
      properties: {
        imageDescriptionModel: {
          type: "string",
          default: "",
          description:
            "Optional vision helper (full provider/model id) for text-only conversations, or a comma-separated list tried in order when one is out of quota or refuses auth. Explicitly authorizes image-description calls on each listed provider, including its normal billing. Must advertise image input. Empty continues with an honest unavailable-image note; never changes the conversation model.",
        },
      },
    },
  },
  def: { provider: (ctx) => createProvider(ctx.secrets) },
};
