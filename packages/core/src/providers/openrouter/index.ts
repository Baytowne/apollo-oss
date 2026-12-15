// The model-openrouter plugin, built into the core: OpenRouter, OpenCode (pay-as-you-go and the Go plan, over OpenAI
// chat completions and OpenCode's Responses, Messages and Gemini routes), the optional legacy OpenAI-compatible server
// and the 45 API-key catalog providers. Same plugin id, all 49 provider ids, RPCs (`plugin/model-openrouter/catalog/list`,
// `auth/status|key|logout`, `usage`, `usage/accounts`), settings and secret names as the plugin had. Keys entered in the
// app stay at `<home>/secrets/model-openrouter/<id>.key` (`opencode.key` shared by opencode and opencode-go), with the
// same env fallbacks. OpenCode Go's usage is answered by a usage add-on when one is installed (see usage-routing.ts).
import { join } from "node:path";
import type { PluginContext } from "@apollo/plugin-sdk";
import type { ProviderAuthState } from "@apollo/protocol";
import type { BuiltinPlugin } from "../../builtin-plugin.js";
import { CATALOG_PROVIDERS } from "./catalog-providers.js";
import { KeyStore, checkKey, endpointUrl, homeOf } from "./credentials.js";
import { OPENCODE_GO_MODELS_URL, OPENCODE_MODELS, OPENCODE_MODELS_URL, OPENCODE_URL, OPENROUTER_URL, createProvider, openRouterBalance, verifyKey, type Endpoint } from "./provider.js";
import { usageAccounts, usageFor } from "./usage-accounts.js";

/** What one activation serves: its endpoints, and OpenRouter's last balance read (kept a minute per key). */
interface State {
  endpoints: Endpoint[];
  balance: { at: number; key: string; value: number | null } | null;
}
// One state per activation: a settings change rebuilds ctx, and with it the endpoints, as a respawn did.
const states = new WeakMap<PluginContext, State>();
function stateOf(ctx: PluginContext): State {
  const s = states.get(ctx);
  if (!s) throw new Error("plugin model-openrouter is not running");
  return s;
}

/** Owner RPC params as a record; anything else reads as no params. */
const paramsOf = (params: unknown): Record<string, unknown> => (typeof params === "object" && params !== null ? { ...params } : {});

const KNOWN = new Set(["openrouter", "opencode", "opencode-go", "openai-compatible", ...CATALOG_PROVIDERS.map((c) => c.id)]);

/** The endpoint `provider` names (default openrouter); null when that provider is not configured. */
function endpointFor(state: State, p: Record<string, unknown>): Endpoint | null {
  // OpenCode Go has no login of its own: it is the same OpenCode key.
  const id = p.provider === "opencode-go" ? "opencode" : p.provider ?? "openrouter";
  if (typeof id !== "string" || !KNOWN.has(id)) throw new Error("provider must name one of this plugin's providers");
  return state.endpoints.find((e) => e.id === id) ?? null;
}

const UNAVAILABLE: ProviderAuthState = { phase: "unavailable", account: null, flow: null, message: "Set the OpenAI-compatible server address in this plugin's settings first." };

function endpointsFor(ctx: PluginContext): Endpoint[] {
  const s = ctx.settings;
  const dir = join(homeOf(s), "secrets", "model-openrouter");
  // OpenCode issues one key for its pay-as-you-go models and the Go plan; both endpoints read the same saved key.
  const opencodeKeys = new KeyStore(join(dir, "opencode.key"), ctx.secrets.APOLLO_OPENCODE_API_KEY ?? ctx.secrets.APOLLO_OPENCODE_GO_API_KEY, "OpenCode");
  const endpoints: Endpoint[] = [
    {
      id: "openrouter",
      name: "OpenRouter",
      baseUrl: endpointUrl(typeof s.baseUrl === "string" && s.baseUrl ? s.baseUrl : OPENROUTER_URL, "baseUrl"),
      keys: new KeyStore(join(dir, "openrouter.key"), ctx.secrets.APOLLO_OPENROUTER_API_KEY, "OpenRouter"),
      keyRequired: true,
      verifyPath: "/key",
    },
    {
      id: "opencode",
      name: "OpenCode",
      baseUrl: OPENCODE_URL,
      keys: opencodeKeys,
      keyRequired: true,
      // OpenCode's model list is public, so a saved key is only proved by its first request (401 marks it refused).
      verifyPath: OPENCODE_MODELS_URL,
      modelsUrl: OPENCODE_MODELS_URL,
      routes: OPENCODE_MODELS.opencode,
    },
    {
      id: "opencode-go",
      name: "OpenCode Go",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      keys: opencodeKeys,
      keyRequired: true,
      verifyPath: OPENCODE_GO_MODELS_URL,
      modelsUrl: OPENCODE_GO_MODELS_URL,
      routes: OPENCODE_MODELS["opencode-go"],
    },
    // OMP's API-key catalog: each provider keeps its own saved key and offers its checked models once one is saved.
    ...CATALOG_PROVIDERS.map(
      (c): Endpoint => ({
        id: c.id,
        name: c.name,
        baseUrl: c.verifyUrl ? c.verifyUrl.replace(/\/models$/, "") : "",
        keys: new KeyStore(join(dir, `${c.id}.key`), undefined, c.name),
        keyRequired: true,
        verifyPath: c.verifyUrl ?? "",
        routes: c.routes,
        staticModels: true,
        googleKey: c.id === "google",
      }),
    ),
  ];
  // The core sets compatManagedExternally while model-litellm is on or has its connection store; then the custom API is
  // served there (openai-compatible routes to model-litellm) and this legacy endpoint stays off.
  if (!s.compatManagedExternally && typeof s.compatBaseUrl === "string" && s.compatBaseUrl) {
    const name = typeof s.compatName === "string" && s.compatName.trim() ? s.compatName.trim().slice(0, 40) : "OpenAI-compatible server";
    endpoints.push({
      id: "openai-compatible",
      name,
      baseUrl: endpointUrl(s.compatBaseUrl, "compatBaseUrl"),
      keys: new KeyStore(join(dir, "openai-compatible.key"), ctx.secrets.APOLLO_OPENAI_COMPATIBLE_API_KEY, name),
      keyRequired: false,
      verifyPath: "/models",
    });
  }
  return endpoints;
}

export const MODEL_OPENROUTER: BuiltinPlugin = {
  manifest: {
    id: "model-openrouter",
    version: "0.1.0",
    protocolVersion: 1,
    server: "(built in)",
    permissions: ["network", "secrets"],
    contributes: { providers: ["openrouter", "opencode", "opencode-go", "openai-compatible", ...CATALOG_PROVIDERS.map((c) => c.id)] },
    settingsSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", description: "OpenRouter API base URL.", default: "https://openrouter.ai/api/v1" },
        compatBaseUrl: {
          type: "string",
          description:
            "Optional OpenAI-compatible server (e.g. https://api.openai.com/v1 or http://localhost:11434/v1). Empty turns the openai-compatible provider off. https, or http only for localhost.",
          default: "",
        },
        compatName: { type: "string", description: "Name shown for the OpenAI-compatible server in messages.", default: "" },
        homeDir: {
          type: "string",
          description: "Apollo home whose secrets/model-openrouter/ keeps keys entered in the app. Set by the core; default APOLLO_HOME, else ~/.apollo.",
        },
        imageDescriptionModel: {
          type: "string",
          default: "",
          description:
            "Optional vision helper (full provider/model id) for text-only conversations, or a comma-separated list tried in order when one is out of quota or refuses auth. Explicitly authorizes image-description calls on each listed provider, including its normal billing. Must advertise image input. Empty continues with an honest unavailable-image note; never changes the conversation model.",
        },
        compatManagedExternally: { type: "boolean", description: "Core-managed migration: compatible connections are served by model-litellm.", default: false },
      },
      additionalProperties: false,
    },
    secretRefs: ["APOLLO_OPENROUTER_API_KEY", "APOLLO_OPENCODE_API_KEY", "APOLLO_OPENAI_COMPATIBLE_API_KEY", "APOLLO_OPENCODE_GO_API_KEY"],
  },
  def: {
    provider: (ctx) => {
      const state: State = { endpoints: endpointsFor(ctx), balance: null };
      states.set(ctx, state);
      return createProvider(state.endpoints);
    },
    // `plugin/model-openrouter/auth/*` (owner-only; params.provider picks the endpoint): each answers ProviderAuthState.
    rpc: {
      // What Settings lists for the catalog: names, key pages and model counts; never keys.
      "catalog/list": async () => ({
        providers: CATALOG_PROVIDERS.map((c) => ({ id: c.id, name: c.name, plan: c.plan, keyUrl: c.keyUrl, hosts: c.hosts, models: Object.keys(c.routes).length })),
      }),
      "auth/status": async (params, ctx) => {
        const st = stateOf(ctx);
        const e = endpointFor(st, paramsOf(params));
        if (!e) return UNAVAILABLE;
        const state = e.keys.state();
        if (e.id !== "openrouter" || state.phase !== "connected") return state;
        // Balance shown with the account, so the owner sees what is left while working; a failed read shows no balance.
        const now = Date.now();
        const key = e.keys.key()!;
        const cached = st.balance;
        const hit = cached?.key === key && now - cached.at < 60_000;
        const value = hit ? cached!.value : await openRouterBalance(e);
        // A sign-in may change while /credits is in flight; never show the previous key's balance.
        if (e.keys.key() !== key) return e.keys.state();
        if (!hit) st.balance = { at: now, key, value };
        return value === null ? state : { ...state, account: { label: `$${value.toFixed(2)} credit left`, plan: "pay-as-you-go" } };
      },
      "auth/key": async (params, ctx) => {
        const st = stateOf(ctx);
        const p = paramsOf(params);
        const e = endpointFor(st, p);
        if (!e) throw new Error(UNAVAILABLE.message!);
        const key = checkKey(p.key);
        await verifyKey(e, key);
        e.keys.save(key);
        st.balance = null;
        return e.keys.state();
      },
      // Owner-only. `provider` (default openrouter) picks the account; each answers only for itself, so a catalog
      // provider never shows OpenRouter's credit. Providers without a documented balance read answer "unsupported".
      usage: async (params, ctx) => {
        const requested = paramsOf(params).provider ?? "openrouter";
        if (typeof requested !== "string" || !KNOWN.has(requested)) throw new Error("provider must name one of this plugin's providers");
        return usageFor(stateOf(ctx).endpoints, requested);
      },
      // Owner-only. The connected accounts Usage should list, so a saved key never goes missing from it.
      "usage/accounts": async (_params, ctx) => ({ accounts: usageAccounts(stateOf(ctx).endpoints) }),
      "auth/logout": async (params, ctx) => {
        const st = stateOf(ctx);
        const e = endpointFor(st, paramsOf(params));
        if (!e) return UNAVAILABLE;
        e.keys.clear();
        st.balance = null;
        return e.keys.state();
      },
    },
  },
};