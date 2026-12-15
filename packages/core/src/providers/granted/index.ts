// The grantee side of the shared-model relay, built into the core: models another person's Apollo shares with this
// account, called with the account sign-in's access token the desktop app hands this core (`bayid/token/set`, memory only).
// Text only (`textOnly`): the agent offers these models no tools. With no token it lists nothing.
import type { BuiltinPlugin } from "../../builtin-plugin.js";
import { GRANTED_BASE_URL, GRANTED_PLUGIN, GRANTED_PROVIDER } from "./identity.js";
import { createGrantedProvider, relayBase } from "./provider.js";
import { GRANTEE_TOKEN, type GranteeToken } from "./token.js";

export { GRANTED_BASE_URL, GRANTED_PLUGIN, GRANTED_PROVIDER } from "./identity.js";
export { GRANTEE_TOKEN, GranteeToken } from "./token.js";

/** The built-in, over `token` (the core's own holder unless a test passes another) and `fetch`. */
export function grantedPlugin(token: GranteeToken = GRANTEE_TOKEN, fetchImpl?: typeof fetch): BuiltinPlugin {
  let provider: ReturnType<typeof createGrantedProvider> | null = null;
  return {
    manifest: {
      id: GRANTED_PLUGIN,
      version: "0.1.0",
      protocolVersion: 1,
      title: "Models shared with you",
      server: "(built in)",
      permissions: ["network"],
      contributes: { providers: [GRANTED_PROVIDER], textOnly: true },
      settingsSchema: {
        type: "object",
        properties: {
          baseUrl: { type: "string", default: "", description: "The relay's grantee base URL (https). Empty: the default relay." },
        },
      },
    },
    def: {
      provider: (ctx) => (provider = createGrantedProvider({ token, baseUrl: relayBase(ctx.settings.baseUrl, GRANTED_BASE_URL), ...(fetchImpl ? { fetch: fetchImpl } : {}) })),
      rpc: {
        // Whether shared models can be listed: signed out, sign in again, no access, or connected. Never the token.
        "auth/status": async () => provider?.authStatus() ?? { phase: "unavailable", account: null, flow: null, message: null },
      },
    },
  };
}

export const MODEL_GRANTED: BuiltinPlugin = grantedPlugin();
