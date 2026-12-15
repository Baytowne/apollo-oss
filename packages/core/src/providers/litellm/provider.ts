import type { ModelInfo } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderMessage, ProviderRequest } from "@apollo/plugin-sdk";
import { withUserAgent } from "@apollo/plugin-sdk";
import { hostRecipe, modelExtras } from "./custom-hosts.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:4100/v1";
const DEFAULT_EXCLUDE = "omp";
const PREFIX = "litellm/";
// LiteLLM on the Mac also exposes routes through OMP auth-gateway. Apollo must
// never select those, even if a caller changes the optional exclude regex.
const DIRECT_GROUPS: Record<string, true> = {
  "local-fast": true, "local-fast-abl": true, "local-coder": true, "local-coder-abl": true, "local-heavy": true, "local-vision": true,
  "deepseek-flash": true, "deepseek-pro": true,
  // Claude uses its official runtime or explicit API provider, never the legacy OAuth token router.
  "gpt-daybreak-blue": true, "gpt-astra": true, "gpt-luna": true, "gpt-sol": true, "gpt-55": true,
  "mimo": true, "mimo-pro": true, "copilot-41": true, "copilot-mini": true,
};
const directRoute = (id: string) => Object.hasOwn(DIRECT_GROUPS, id) || /^or-[a-z0-9-]+$/.test(id);
export const MAX_LINE_CHARS = 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 2000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/gif": true,
  "image/webp": true,
};
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// Upstream errors may echo request content; long base64 runs never reach error messages.
const BASE64_RUN_RE = /(?:data:[\w.+-]+\/[\w.+-]+;base64,)?[A-Za-z0-9+/]{200,}={0,2}/g;

type DoneReason = Extract<ProviderEvent, { type: "done" }>["finishReason"];
type Usage = Extract<ProviderEvent, { type: "done" }>["usage"];
type Effort = NonNullable<ProviderRequest["reasoningEffort"]>;

const EFFORTS: readonly Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * `reasoning_effort` values one deployment's LiteLLM model_info proves: its explicit `reasoning_effort_levels`, else
 * low/medium/high for `supports_reasoning` plus each extra level flagged true. Unset (null) flags prove nothing.
 */
function effortsOf(info: Record<string, unknown>): Effort[] {
  const listed = info.reasoning_effort_levels;
  if (Array.isArray(listed)) return EFFORTS.filter((e) => listed.includes(e));
  if (info.supports_reasoning !== true) return [];
  return EFFORTS.filter((e) =>
    e === "low" ? info.supports_low_reasoning_effort !== false : e === "medium" || e === "high" || info[`supports_${e}_reasoning_effort`] === true,
  );
}

interface PendingCall {
  id: string;
  name: string;
  arguments: string;
}

function mapMessage(m: ProviderMessage): Record<string, unknown> {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
  if (m.role === "assistant" && m.toolCalls?.length) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      })),
    };
  }
  if (m.role === "user" && m.images?.length) {
    return {
      role: "user",
      content: [
        { type: "text", text: m.content },
        ...m.images.map((img) => ({
          type: "image_url",
          image_url: { url: `data:${img.mimeType.toLowerCase()};base64,${img.dataBase64}` },
        })),
      ],
    };
  }
  return { role: m.role, content: m.content };
}

/** Returns a base64-free reason the request's images are unacceptable, or null. */
function imageProblem(messages: ProviderMessage[]): string | null {
  for (const m of messages) {
    if (m.role !== "user" || !m.images) continue;
    for (const img of m.images) {
      if (IMAGE_MIME_TYPES[img.mimeType.toLowerCase()] !== true) {
        return `unsupported image type ${JSON.stringify(img.mimeType.slice(0, 64))}; use PNG, JPEG, GIF, or WebP`;
      }
      const len = img.dataBase64.length;
      const pad = img.dataBase64.endsWith("==") ? 2 : img.dataBase64.endsWith("=") ? 1 : 0;
      const bytes = Math.floor((len * 3) / 4) - pad;
      if (bytes > MAX_IMAGE_BYTES) return `image is ${bytes} bytes; the limit is ${MAX_IMAGE_BYTES} bytes`;
      if (len % 4 !== 0 || !BASE64_RE.test(img.dataBase64)) return "image data is not valid base64";
    }
  }
  return null;
}

function mapFinish(reason: string | null, hadToolCalls: boolean): DoneReason {
  if (reason === "length") return "length";
  if (reason === "tool_calls" || reason === "function_call" || (reason === null && hadToolCalls)) return "tool_calls";
  return "stop";
}

async function errorText(res: Response): Promise<string> {
  let body = "";
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (body.length < MAX_ERROR_BODY_CHARS) {
        const { done, value } = await reader.read();
        if (done) break;
        body += decoder.decode(value, { stream: true });
      }
    } catch {
      // Body read failures leave the status as the whole message.
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  body = body.slice(0, MAX_ERROR_BODY_CHARS).replace(BASE64_RUN_RE, "[base64 omitted]").trim();
  return `LiteLLM HTTP ${res.status}${body ? `: ${body}` : ""}`;
}

export function createProvider(
  settings: Record<string, unknown>,
  secrets: Record<string, string>,
  fetchImpl: typeof fetch = globalThis.fetch,
  custom?: { prefix: string },
): Provider {
  fetchImpl = withUserAgent(fetchImpl);
  const baseUrl = (typeof settings.baseUrl === "string" && settings.baseUrl ? settings.baseUrl : DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const excludeSrc = typeof settings.exclude === "string" ? settings.exclude : DEFAULT_EXCLUDE;
  // Invalid regex throws here: fail closed at activation rather than silently listing everything.
  const exclude = excludeSrc ? new RegExp(excludeSrc, "i") : null;
  const prefix = custom ? `${custom.prefix}/` : PREFIX;
  const allowed = (id: string) => custom ? !!id : directRoute(id) && !(exclude && exclude.test(id));
  const key = secrets.APOLLO_LITELLM_KEY;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;

  /** Proven efforts per route, from `/model/info` (`/models` has no reasoning metadata). A route with several deployments offers what all of them do. */
  async function routeEfforts(): Promise<Map<string, { efforts: Effort[]; vision?: boolean }>> {
    const out = new Map<string, { efforts: Effort[]; vision?: boolean }>();
    try {
      const res = await fetchImpl(`${baseUrl}/model/info`, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        await res.body?.cancel();
        return out;
      }
      const body = (await res.json()) as { data?: unknown };
      for (const d of Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : []) {
        if (!d || typeof d.model_name !== "string") continue;
        const info = d.model_info && typeof d.model_info === "object" ? (d.model_info as Record<string, unknown>) : {};
        const mine = effortsOf(info);
        const vision = typeof info.supports_vision === "boolean" ? info.supports_vision : undefined;
        const prev = out.get(d.model_name);
        out.set(d.model_name, { efforts: prev ? prev.efforts.filter(e => mine.includes(e)) : mine,
          vision: !prev ? vision : prev.vision === false || vision === false ? false : prev.vision === true && vision === true ? true : undefined });
      }
    } catch {
      // Unreachable or malformed metadata proves no level; models still list, without a thinking selector.
    }
    return out;
  }

  /** A known host's catalog beside /models (UncensoredLLM), by model id. Unreachable or malformed: nothing extra, models still list. */
  async function hostCatalog(): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    const path = custom ? hostRecipe(baseUrl)?.catalogPath : undefined;
    if (!path) return out;
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        await res.body?.cancel();
        return out;
      }
      const body = (await res.json()) as { data?: unknown };
      for (const d of Array.isArray(body.data) ? (body.data as unknown[]) : []) {
        if (d && typeof d === "object" && !Array.isArray(d) && typeof (d as Record<string, unknown>).id === "string") out.set((d as Record<string, unknown>).id as string, d as Record<string, unknown>);
      }
    } catch {
      // The catalog is extra: the model list alone still answers.
    }
    return out;
  }

  async function listModels(): Promise<ModelInfo[]> {
    const [res, efforts, catalog] = await Promise.all([
      fetchImpl(`${baseUrl}/models`, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) }),
      custom ? Promise.resolve(new Map<string, { efforts: Effort[]; vision?: boolean }>()) : routeEfforts(),
      hostCatalog(),
    ]);
    if (!res.ok) throw new Error(await errorText(res));
    const body = (await res.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) throw new Error("LiteLLM /models: missing data array");
    const out: ModelInfo[] = [];
    for (const listed of body.data as Record<string, unknown>[]) {
      if (!listed || typeof listed.id !== "string" || !allowed(listed.id)) continue;
      // A custom API's own row says more than the OpenAI shape (effort levels, context, prices); its catalog entry fills what the row leaves out.
      const entry = catalog.get(listed.id);
      const m = entry ? { ...entry, ...listed } : listed;
      const extras = custom ? modelExtras(m) : {};
      const ctx = custom ? extras.contextWindow : typeof m.max_input_tokens === "number" ? m.max_input_tokens : m.context_window;
      const architecture = m.architecture && typeof m.architecture === "object" ? m.architecture as Record<string, unknown> : {};
      const inputs = architecture.input_modalities ?? m.input_modalities;
      const route = efforts.get(listed.id);
      const thinkingLevels = custom ? extras.thinkingLevels : route?.efforts;
      out.push({
        id: prefix + listed.id,
        provider: custom?.prefix ?? "litellm",
        // "video" is dropped: this transport has no video part, so such a model gets still frames (video-input.ts).
        ...(custom && Array.isArray(inputs) ? { inputModalities: inputs.filter((v): v is string => typeof v === "string" && v !== "video") } : {}),
        ...(typeof route?.vision === "boolean" ? { inputModalities: route.vision ? ["text", "image"] : ["text"] } : {}),
        contextWindow: typeof ctx === "number" ? ctx : null,
        ...(thinkingLevels?.length ? { thinkingLevels } : {}),
        ...(custom && extras.catalog ? { catalog_v1: { provider: custom.prefix, ...extras.catalog } } : {}),
      });
    }
    return out;
  }

  async function* stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const signal = req.signal;
    const route = req.model.startsWith(prefix) ? req.model.slice(prefix.length) : req.model;
    if (!allowed(route)) {
      yield { type: "error", message: `Model ${route.slice(0, 80)} is not available in Apollo.`, retryable: false };
      return;
    }
    const imageError = imageProblem(req.messages);
    if (imageError) {
      yield { type: "error", message: `LiteLLM request rejected: ${imageError}`, retryable: false };
      return;
    }
    const body: Record<string, unknown> = {
      model: route,
      messages: req.messages.map(mapMessage),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
    }
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.reasoningEffort !== undefined) body.reasoning_effort = req.reasoningEffort;

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: `LiteLLM request failed: ${(err as Error).message}`, retryable: true };
      return;
    }
    if (!res.ok) {
      yield { type: "error", message: (await errorText(res)).replaceAll(key || "\0", "[redacted]"), retryable: res.status === 429 || res.status >= 500 };
      return;
    }
    if (!res.body) {
      yield { type: "error", message: "LiteLLM response has no body", retryable: true };
      return;
    }

    const calls = new Map<number, PendingCall>();
    let emittedCalls = false;
    let finishReason: string | null = null;
    let usage: Usage = null;

    const flushCalls = function* (): Generator<ProviderEvent> {
      for (const [index, c] of [...calls].sort((a, b) => a[0] - b[0])) {
        yield { type: "tool_call", id: c.id || `call_${index}`, name: c.name, arguments: c.arguments };
        emittedCalls = true;
      }
      calls.clear();
    };

    // Returns an error event to stop with, or null to continue.
    const handleData = function* (payload: string): Generator<ProviderEvent, ProviderEvent | null> {
      let chunk: Record<string, any>;
      try {
        chunk = JSON.parse(payload);
      } catch {
        return { type: "error", message: "LiteLLM sent a malformed stream chunk", retryable: false };
      }
      if (chunk.error) {
        const msg = typeof chunk.error === "string" ? chunk.error : String(chunk.error.message ?? "unknown error");
        return { type: "error", message: `LiteLLM stream error: ${msg.slice(0, MAX_ERROR_BODY_CHARS)}`, retryable: false };
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      }
      for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
        const delta = choice.delta ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
        if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
        for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          const index = typeof tc.index === "number" ? tc.index : 0;
          let c = calls.get(index);
          if (!c) calls.set(index, (c = { id: "", name: "", arguments: "" }));
          if (typeof tc.id === "string" && tc.id) c.id = tc.id;
          if (typeof tc.function?.name === "string") c.name += tc.function.name;
          if (typeof tc.function?.arguments === "string") c.arguments += tc.function.arguments;
        }
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          yield* flushCalls();
        }
      }
      return null;
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      read: for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") break read;
          if (!payload) continue;
          const stop = yield* handleData(payload);
          if (stop) {
            yield stop;
            return;
          }
        }
        if (buf.length > MAX_LINE_CHARS) {
          yield { type: "error", message: "LiteLLM stream line exceeds 1 MiB", retryable: false };
          return;
        }
      }
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: `LiteLLM stream failed: ${(err as Error).message}`, retryable: true };
      return;
    } finally {
      reader.cancel().catch(() => {});
    }

    yield* flushCalls();
    yield { type: "done", finishReason: mapFinish(finishReason, emittedCalls), usage };
  }

  return { listModels, stream };
}
