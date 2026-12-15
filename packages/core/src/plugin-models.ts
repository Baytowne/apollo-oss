// `ctx.models` (plugins with the `models` permission): plain text completions on the owner's own models, for a plugin
// that serves other people's requests (model-relay). The request a provider gets carries the given messages and nothing
// else: no tools and no tool definitions, `contained` (no provider-native tools), no system prompt of Apollo's, no
// memory, harness guide, thread, cache key, runner or working directory, and nothing is persisted or logged here.
import type { ModelInfo } from "@apollo/protocol";
import type { ModelCompleteEvent, ModelCompleteMessage, ModelCompleteRequest, PluginHandle, PluginModel, PluginModelKind, PluginModelsHost, ProviderRequest } from "@apollo/plugin-sdk";
import { containedModelRefusal } from "./contained.js";
import { isLocalModel } from "./local-models.js";
import { PLANS } from "./provider-catalog.js";

/**
 * Provider plugins checked to stay tool-less when a request offers no tools and is `contained` (the per-provider table in
 * docs/harness-agent-guide.md): the built-in HTTP providers send a tools list only when given one; claude-agent offers
 * no Claude Code built-in to a contained request and stops if Claude Code reports any; codex-agent runs Codex with its
 * native tools off and no execution environment on every request; grok-agent sends tools only when given some. A model
 * whose own service searches the web (Sonar, deep-research, `:online`) is left out as well. Not listed, so never relayed:
 * cursor-agent (the Cursor CLI keeps its own shell, file and web tools and refuses a contained request), Antigravity
 * (its terms, updated 2026-11-30, forbid sharing one person's entitlements with other users and using its harness as a
 * raw model backend), the grantee side's own provider (a relayed model is never relayed again), and any other provider
 * plugin until someone checks it.
 */
export const RELAYABLE_PROVIDER_PLUGINS: ReadonlySet<string> = new Set([
  "model-ollama",
  "model-anthropic",
  "model-litellm",
  "model-openrouter",
  "claude-agent",
  "codex-agent",
  "grok-agent",
]);

const ROLES = new Set(["system", "user", "assistant"]);
const MAX_MESSAGES = 512;
/** Request text ceiling; the relay contract caps a job at 512 KiB, this leaves room for another caller. */
const MAX_CHARS = 1024 * 1024;

export interface ModelsHostDeps {
  /** Why the plugin may not use ctx.models (no `models` permission, or installed in-app), or null. */
  refusal(pluginId: string): string | null;
  /** The owner's catalog, enriched (display names). */
  catalog(): Promise<ModelInfo[]>;
  /** The plugin serving a provider id, as the agent resolves it. */
  provider(providerId: string): PluginHandle | null;
  /** Whether a plugin was installed in-app (an install grant pins it); such a provider is never relayed. */
  installedInApp(pluginId: string): boolean;
  /** Resolves once plugins have started, so the first list is not missing slow starters. */
  ready(): Promise<void>;
}

export const modelKind = (model: Pick<ModelInfo, "id" | "provider">): PluginModelKind => (isLocalModel(model.id) ? "local" : PLANS.has(model.provider) ? "subscription" : "api-key");

const providerOf = (model: string): string => model.split("/")[0] ?? "";

function invalid(message: string): never {
  throw new Error(`ctx.models.complete: ${message}`);
}

/** The request as given, checked field by field; nothing else from the caller reaches a provider. */
function checked(raw: unknown): Omit<ModelCompleteRequest, "signal"> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid("the request must be an object");
  const r = raw as Record<string, unknown>;
  if (typeof r.model !== "string" || !r.model) invalid("model must be a model id");
  if (!Array.isArray(r.messages) || r.messages.length < 1 || r.messages.length > MAX_MESSAGES) invalid(`messages must hold 1 to ${MAX_MESSAGES} messages`);
  let chars = 0;
  const messages = r.messages.map((m: unknown): ModelCompleteMessage => {
    if (typeof m !== "object" || m === null) invalid("each message must be an object");
    const { role, content } = m as Record<string, unknown>;
    if (typeof role !== "string" || !ROLES.has(role)) invalid("a message role must be system, user or assistant");
    if (typeof content !== "string") invalid("message content must be text");
    chars += content.length;
    return { role: role as ModelCompleteMessage["role"], content };
  });
  if (chars > MAX_CHARS) invalid("the messages are too long");
  const out: Omit<ModelCompleteRequest, "signal"> = { model: r.model, messages };
  if (r.maxTokens !== undefined) {
    if (!Number.isSafeInteger(r.maxTokens) || (r.maxTokens as number) < 1 || (r.maxTokens as number) > 1_000_000) invalid("maxTokens must be an integer from 1 to 1000000");
    out.maxTokens = r.maxTokens as number;
  }
  if (r.temperature !== undefined) {
    if (typeof r.temperature !== "number" || !Number.isFinite(r.temperature) || r.temperature < 0 || r.temperature > 2) invalid("temperature must be a number from 0 to 2");
    out.temperature = r.temperature;
  }
  return out;
}

const abortError = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : Object.assign(new Error("aborted"), { name: "AbortError" }));

export class ModelsHost implements PluginModelsHost {
  constructor(private readonly deps: ModelsHostDeps) {}

  private allow(pluginId: string): void {
    const why = this.deps.refusal(pluginId);
    if (why) throw new Error(why);
  }

  /** Whether a model's provider is one checked to run tool-less, served by a plugin shipped with Apollo or hand-listed. */
  private relayable(model: Pick<ModelInfo, "id">): PluginHandle | null {
    // A model whose own service searches the web is a provider-native tool too: refused, as in a contained chat.
    if (containedModelRefusal(model.id)) return null;
    const handle = this.deps.provider(providerOf(model.id));
    if (!handle?.provider || !RELAYABLE_PROVIDER_PLUGINS.has(handle.manifest.id) || this.deps.installedInApp(handle.manifest.id) || handle.manifest.contributes.textOnly) return null;
    return handle;
  }

  async list(pluginId: string): Promise<PluginModel[]> {
    this.allow(pluginId);
    await this.deps.ready();
    const seen = new Set<string>();
    const out: PluginModel[] = [];
    for (const m of await this.deps.catalog()) {
      if (seen.has(m.id) || !this.relayable(m)) continue;
      seen.add(m.id);
      const name = m.displayName?.trim() || m.catalog_v1?.name?.trim() || m.id.slice(m.id.indexOf("/") + 1) || m.id;
      out.push({ id: m.id, name, provider: m.provider, kind: modelKind(m) });
    }
    return out;
  }

  async *complete(pluginId: string, raw: Omit<ModelCompleteRequest, "signal">, signal: AbortSignal): AsyncGenerator<ModelCompleteEvent> {
    this.allow(pluginId);
    const req = checked(raw);
    if (!(await this.list(pluginId)).some((m) => m.id === req.model)) throw new Error(`ctx.models.complete: ${req.model} is not a model ctx.models offers`);
    const handle = this.relayable({ id: req.model });
    if (!handle) throw new Error(`ctx.models.complete: ${req.model} is not a model ctx.models offers`);
    signal.throwIfAborted();
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const providerReq: ProviderRequest = {
      model: req.model,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      tools: [],
      contained: true,
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      signal: stop.signal,
    };
    let usage: { inputTokens: number; outputTokens: number } | null = null;
    const counts = (u: { inputTokens: number; outputTokens: number; run?: { inputTokens: number; outputTokens: number } } | null) =>
      u ? { inputTokens: u.run?.inputTokens ?? u.inputTokens, outputTokens: u.run?.outputTokens ?? u.outputTokens } : null;
    try {
      for await (const ev of handle.provider!.stream(providerReq)) {
        if (stop.signal.aborted) break;
        switch (ev.type) {
          case "text":
            if (ev.text) yield { type: "text", text: ev.text };
            break;
          case "usage":
            usage = counts(ev.usage);
            break;
          case "done":
            if (ev.finishReason === "error") throw new Error("the provider ended the request with an error");
            if (ev.finishReason === "tool_calls") throw new Error("the model asked for a tool; a ctx.models request offers none, so it was stopped");
            yield { type: "done", finishReason: ev.finishReason === "length" ? "length" : "stop", usage: counts(ev.usage) ?? usage };
            return;
          case "error":
            throw Object.assign(new Error(ev.message), { retryable: ev.retryable, ...(ev.code ? { code: ev.code } : {}) });
          case "tool_call":
          case "tool_request":
          case "provider_tool":
            // Never expected (no tools were offered); stop rather than leave a provider waiting on a tool result.
            throw new Error("the model asked for a tool; a ctx.models request offers none, so it was stopped");
          default:
            // reasoning, status and warning are not part of the completion.
            break;
        }
      }
      if (stop.signal.aborted) throw abortError(stop.signal);
      throw new Error("the provider ended the request without finishing it");
    } finally {
      signal.removeEventListener("abort", onAbort);
      // Ends a provider stream still open (an early return, a throw or the caller stopping).
      stop.abort();
    }
  }
}
