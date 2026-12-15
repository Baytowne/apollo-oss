// OpenAI chat-completions streaming for OpenRouter (https://openrouter.ai/docs) and any other OpenAI-compatible
// server the owner points `compatBaseUrl` at.
import { randomUUID } from "node:crypto";
import type { ModelInfo } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderMessage, ProviderRequest } from "@apollo/plugin-sdk";
import { APOLLO_USER_AGENT, withUserAgent } from "@apollo/plugin-sdk";
import type { KeyStore } from "./credentials.js";
import { OPENCODE_MODELS, type OpenCodeModel } from "./opencode-models.js";
import { streamResponses } from "./opencode-responses.js";
import { streamMessages } from "./opencode-messages.js";
import { streamGemini } from "./opencode-gemini.js";
import { OpenCodeError, safeError } from "./opencode-wire.js";
import { MAX_INLINE_VIDEO_BYTES, payloadTooLarge } from "../../video-input.js";
import { parseQuotaLimit } from "../../usage-meter.js";

const STREAM_IDLE_TIMEOUT_MS = 120_000;
const TRANSIENT_STREAM_ERROR_RE = /\b(?:internal error|overloaded|rate[_ -]?limit|timeout|timed out|temporarily unavailable|server[_ -]?error|bad gateway|service unavailable|capacity|try again)\b/i;

function readChunkWithIdleTimeout<T>(reader: ReadableStreamDefaultReader<T>, idleMs: number, signal?: AbortSignal): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stream stalled (no data for ${Math.round(idleMs / 1000)}s)`)), idleMs);
    timer.unref?.();
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("aborted")); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (res) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(res); },
      (err) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
/** OpenCode pay-as-you-go: chat completions live under /inference/openai/v1; its model list under /inference/v1. */
export const OPENCODE_URL = "https://opencode.ai/inference/openai/v1";
export const OPENCODE_MODELS_URL = "https://opencode.ai/inference/v1/models";
/** Legacy export retained for the adapter's Chat Completions tests; the live adapter routes every supported protocol. */
export const OPENCODE_CHAT_MODELS = new Set(Object.entries(OPENCODE_MODELS.opencode!).filter(([,m])=>m.protocol === "chat").map(([id])=>id));
export { OPENCODE_MODELS } from "./opencode-models.js";
export const OPENCODE_GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";
export const MAX_LINE_CHARS = 1024 * 1024;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 2000;
// ponytail: model lists cached 10 min per key; OpenRouter's catalog is ~1 MB and listModels runs on every turn.
const MODELS_TTL_MS = 10 * 60_000;
const IMAGE_MIME_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// Upstream errors may echo request content; long base64 runs never reach error messages.
const BASE64_RUN_RE = /(?:data:[\w.+-]+\/[\w.+-]+;base64,)?[A-Za-z0-9+/]{200,}={0,2}/g;

type DoneReason = Extract<ProviderEvent, { type: "done" }>["finishReason"];
type Usage = Extract<ProviderEvent, { type: "done" }>["usage"];

/** Reads untrusted JSON one level down: objects as records, everything else as empty. */
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export interface Endpoint {
  /** Provider id: the model id prefix before the first "/". */
  id: string;
  /** User-facing name. */
  name: string;
  baseUrl: string;
  keys: KeyStore;
  /** False for servers that may run without a key (local OpenAI-compatible servers). */
  keyRequired: boolean;
  /** GET path or URL that answers 401 for a bad key (OpenRouter's /models is public, its /key is not); "" when none. */
  verifyPath: string;
  /** Model list URL when it is not `${baseUrl}/models`. */
  modelsUrl?: string;
  /** Only these upstream ids are offered. */
  allowModels?: ReadonlySet<string>;
  /** Fixed, protocol-aware OpenCode definitions, intersected with the live endpoint catalog. */
  routes?: Readonly<Record<string, OpenCodeModel>>;
  /** A catalog provider: its model list is the checked route snapshot, offered once a key is saved; no live /models. */
  staticModels?: boolean;
  /** Google's Gemini API takes its key as x-goog-api-key, never as a bearer token. */
  googleKey?: boolean;
}

/** OpenRouter's chat schema takes a video as a `video_url` part with a data URL; other chat servers get none. */
function mapMessage(m: ProviderMessage, video = false): Record<string, unknown> {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
  if (m.role === "assistant" && m.toolCalls?.length) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    };
  }
  const videos = video && m.role === "user" ? (m.videos ?? []).filter((v) => v.dataBase64) : [];
  if (m.role === "user" && (m.images?.length || videos.length)) {
    return {
      role: "user",
      content: [
        { type: "text", text: m.content },
        ...(m.images ?? []).map((img) => ({ type: "image_url", image_url: { url: `data:${img.mimeType.toLowerCase()};base64,${img.dataBase64}` } })),
        ...videos.map((v) => ({ type: "video_url", video_url: { url: `data:${v.mimeType.toLowerCase()};base64,${v.dataBase64}` } })),
      ],
    };
  }
  return { role: m.role, content: m.content };
}

/** Only transports Apollo can send video on (Gemini routes, OpenRouter's own chat schema) report "video" input. */
const withoutVideo = (inputs: string[]) => inputs.filter((x) => x !== "video");

/** Returns a base64-free reason the request's images (or videos) are unacceptable, or null. */
function imageProblem(messages: ProviderMessage[]): string | null {
  for (const m of messages) {
    for (const v of m.videos ?? []) {
      const bytes = Math.floor(((v.dataBase64?.length ?? 0) * 3) / 4);
      if (bytes > MAX_INLINE_VIDEO_BYTES) return `video is ${bytes} bytes; the inline limit is ${MAX_INLINE_VIDEO_BYTES} bytes`;
    }
    if (m.role !== "user" || !m.images) continue;
    for (const img of m.images) {
      if (IMAGE_MIME_TYPES[img.mimeType.toLowerCase()] !== true) return `unsupported image type ${JSON.stringify(img.mimeType.slice(0, 64))}; use PNG, JPEG, GIF, or WebP`;
      const len = img.dataBase64.length;
      const pad = img.dataBase64.endsWith("==") ? 2 : img.dataBase64.endsWith("=") ? 1 : 0;
      const bytes = Math.floor((len * 3) / 4) - pad;
      if (bytes > MAX_IMAGE_BYTES) return `image is ${bytes} bytes; the limit is ${MAX_IMAGE_BYTES} bytes`;
      if (len % 4 !== 0 || !BASE64_RE.test(img.dataBase64)) return "image data is not valid base64";
    }
  }
  return null;
}

/** A bounded, key-free, base64-free message for a failed response; only HTTP 401 establishes an authentication failure. */
async function errorText(e: Endpoint, key: string | null, res: Response): Promise<string> {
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
  if (key && res.status === 401) {
    e.keys.refuse(key);
    return `${e.name} refused the API key (HTTP ${res.status}). Enter a new key in Settings.`;
  }
  let detail = body.slice(0, MAX_ERROR_BODY_CHARS);
  try {
    const msg = rec(rec(JSON.parse(detail)).error).message;
    if (typeof msg === "string") detail = msg;
  } catch {
    // Not JSON (or truncated): the raw excerpt stands.
  }
  if (key) detail = detail.replaceAll(key, "[redacted]");
  detail = detail.replace(BASE64_RUN_RE, "[base64 omitted]").trim();
  if (res.status === 403) return `${e.name} HTTP 403 Forbidden${detail ? `: ${detail}` : ": access to this request was denied"}. This does not establish that your API key is invalid; check this provider's model access and account restrictions.`;
  return `${e.name} HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
}

function authHeaders(key: string | null): Record<string, string> {
  return key ? { "content-type": "application/json", authorization: `Bearer ${key}` } : { "content-type": "application/json" };
}

/** Throws a user-facing message unless `e` accepts `key`; never echoes the key. */
export async function verifyKey(e: Endpoint, key: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
  // No key-checking endpoint: the first request proves the key (401 marks it refused).
  if (!e.verifyPath) return;
  fetchImpl = withUserAgent(fetchImpl);
  let res: Response;
  try {
    res = await fetchImpl(/^https?:/.test(e.verifyPath) ? e.verifyPath : `${e.baseUrl}${e.verifyPath}`, { headers: authHeaders(key), signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new Error(`Couldn't reach ${e.name} to check the key: ${(err as Error).message}`);
  }
  if (res.status === 401) {
    await res.body?.cancel();
    throw new Error(`${e.name} refused this key. Check it and paste it again.`);
  }
  // A catalog provider's /models may be missing or gated; only 401 proves the key wrong, and the first request settles the rest.
  if (!res.ok && !e.staticModels) throw new Error(`Couldn't check the key: ${await errorText(e, key, res)}`);
  await res.body?.cancel();
}

/** Models for upstream ids that have a checked route; ids without one are not offered. */
function routeModels(e: Endpoint, ids: string[]): ModelInfo[] {
  return ids.flatMap((id) => {
    const route = e.routes?.[id];
    if (!route) return [];
    const displayName = id.includes("contributor") && !route.name.toLowerCase().includes("contributor") ? route.name.replace(/ Free$/, " Contributor Free") : route.name;
    return [{ id: `${e.id}/${id}`, provider: e.id, displayName, contextWindow: route.context, inputModalities: route.protocol === "gemini" ? route.inputs : withoutVideo(route.inputs),
      ...(route.thinking.length ? { thinkingLevels: route.thinking } : {}) }];
  });
}

/** Models one endpoint's /models proves usable. OpenRouter: tool-capable text models only (Apollo is an agent). */
function parseModels(e: Endpoint, body: unknown): ModelInfo[] {
  const data = rec(body).data;
  if (!Array.isArray(data)) throw new Error(`${e.name} /models: missing data array`);
  const out: ModelInfo[] = [];
  for (const raw of data) {
    const m = rec(raw);
    if (typeof m.id !== "string" || !m.id) continue;
    if (e.allowModels && !e.allowModels.has(m.id)) continue;
    if (e.routes) {
      out.push(...routeModels(e, [m.id]));
      continue;
    }
    if (e.id === "openrouter") {
      const params = list(m.supported_parameters);
      const outputs = rec(m.architecture).output_modalities;
      if (!params.includes("tools") || (Array.isArray(outputs) && !outputs.includes("text"))) continue;
      out.push({
        id: `${e.id}/${m.id}`,
        provider: e.id,
        contextWindow: num(m.context_length),
        ...(Array.isArray(rec(m.architecture).input_modalities) ? { inputModalities: list(rec(m.architecture).input_modalities).filter((x): x is string => typeof x === "string") } : {}),
        // OpenRouter maps effort to each model's own control; low/medium/high is what every reasoning model takes.
        ...(params.includes("reasoning") ? { thinkingLevels: ["low", "medium", "high"] } : {}),
      });
    } else {
      // A generic server proves no thinking control; context from the field common servers use (vLLM: max_model_len).
      const inputs = rec(m.architecture).input_modalities ?? m.input_modalities;
      out.push({ id: `${e.id}/${m.id}`, provider: e.id, contextWindow: num(m.context_length) ?? num(m.context_window) ?? num(m.max_model_len),
        ...(Array.isArray(inputs) ? { inputModalities: withoutVideo(inputs.filter((x): x is string => typeof x === "string")) } : {}),
      });
    }
  }
  return out;
}

export function createProvider(endpoints: Endpoint[], fetchImpl: typeof fetch = globalThis.fetch): Provider {
  fetchImpl = withUserAgent(fetchImpl);
  const cache = new Map<string, { at: number; key: string | null; models: ModelInfo[] }>();

  async function endpointModels(e: Endpoint): Promise<ModelInfo[]> {
    const key = e.keys.key();
    if (e.keyRequired && !key) return [];
    if (e.staticModels && e.routes) return routeModels(e, Object.keys(e.routes));
    const hit = cache.get(e.id);
    if (hit && hit.key === key && Date.now() - hit.at < MODELS_TTL_MS) return hit.models;
    const res = await fetchImpl(e.modelsUrl ?? `${e.baseUrl}/models`, { headers: authHeaders(key), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(await errorText(e, key, res));
    const models = parseModels(e, await res.json());
    cache.set(e.id, { at: Date.now(), key, models });
    return models;
  }

  /** Every reachable endpoint's models; throws only when all of them fail. */
  async function listModels(): Promise<ModelInfo[]> {
    const settled = await Promise.allSettled(endpoints.map(endpointModels));
    const ok = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    const failed = settled.find((s) => s.status === "rejected");
    if (!ok.length && failed) throw failed.reason;
    return ok.flat();
  }

  async function* stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const signal = req.signal;
    const e = endpoints.find((x) => req.model.startsWith(`${x.id}/`));
    if (!e) {
      yield { type: "error", message: `Model ${req.model.slice(0, 80)} is not available in Apollo.`, retryable: false };
      return;
    }
    if (e.allowModels && !e.allowModels.has(req.model.slice(e.id.length + 1))) {
      yield { type: "error", message: `${e.name} does not support this model on its Chat Completions endpoint. Choose a supported model.`, retryable: false };
      return;
    }
    const key = e.keys.key();
    if (e.keyRequired && !key) {
      yield { type: "error", message: `Add your ${e.name} API key in Settings to use this model.`, retryable: false };
      return;
    }
    const rawModel = req.model.slice(e.id.length + 1);
    const route = e.routes?.[rawModel];
    if (e.routes && !route) {
      yield { type: "error", message: `${e.name} has no supported transport for this model. Choose a listed model.`, retryable: false }; return;
    }
    const imageError = imageProblem(req.messages);
    if (imageError) {
      yield { type: "error", message: `${e.name} request rejected: ${imageError}`, retryable: false };
      return;
    }
    if (route && req.reasoningEffort !== undefined && !route.thinking.includes(req.reasoningEffort)) {
      yield { type: "error", message: `${e.name} does not support the selected effort on this model. Use a listed effort or Provider default.`, retryable: false }; return;
    }
    const requestHeaders: Record<string,string> = e.routes ? {
      "user-agent": APOLLO_USER_AGENT,
      ...(e.id.startsWith("opencode") ? { "x-opencode-session": req.cacheKey ?? randomUUID() } : {}),
      // Anthropic-compatible APIs differ on bearer versus x-api-key; the same key goes in both.
      ...(route?.protocol === "messages" && key ? { "x-api-key": key } : {}),
    } : {};
    const routedFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [name,value] of Object.entries(requestHeaders)) headers.set(name,value);
      if (e.googleKey && key) { headers.delete("authorization"); headers.set("x-goog-api-key", key); }
      return fetchImpl(input, { ...init, headers });
    };
    if (route && route.protocol !== "chat") {
      const run = route.protocol === "responses" ? streamResponses : route.protocol === "messages" ? streamMessages : streamGemini;
      try {
        const mapped = { ...req, model: rawModel, ...(req.maxTokens === undefined && route.protocol === "messages" ? { maxTokens: Math.min(route.maxOutput ?? 16384, 16384) } : {}) };
        yield* run(mapped, route.url, key!, routedFetch);
      } catch (error) {
        if (error instanceof OpenCodeError && error.status === 401 && key) e.keys.refuse(key);
        const retryable = typeof error === "object" && error !== null && "retryable" in error && error.retryable === true;
        const message = safeError(error, key!).replace(/^OpenCode/, e.name);
        // Gemini refuses a video type it does not take with HTTP 400 "Unsupported MIME type: video/…": frames instead.
        // A request too large for its inline video (HTTP 413, or a 400 saying so) is replayed with frames the same way.
        const videos = req.messages.some((m) => m.videos?.length);
        const unsupported = error instanceof OpenCodeError && videos && ((error.status === 400 && /unsupported mime type:?\s*video\//i.test(error.message)) || (error.status !== undefined && payloadTooLarge(error.message, error.status)));
        const quotaExhausted = error instanceof OpenCodeError && error.status === 429 && parseQuotaLimit(message).limitKind === "quota";
        yield {
          type: "error",
          message,
          retryable: req.signal?.aborted || quotaExhausted ? false : retryable,
          ...(unsupported ? { code: "video_input_unsupported" as const } : quotaExhausted ? { code: "usage_limit" as const } : {}),
        };
      }
      return;
    }
    const body: Record<string, unknown> = {
      model: req.model.slice(e.id.length + 1),
      messages: req.messages.map((m) => mapMessage(m, e.id === "openrouter")),
      stream: true,
      stream_options: { include_usage: true },
      // OpenRouter adds the request's price (usage.cost, USD) to the final usage chunk.
      ...(e.id === "openrouter" ? { usage: { include: true } } : {}),
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.reasoningEffort !== undefined) {
      if (e.id === "openrouter") body.reasoning = { effort: req.reasoningEffort };
      else body.reasoning_effort = req.reasoningEffort;
    }

    let res: Response;
    try {
      res = await fetchImpl(route?.url ?? `${e.baseUrl}/chat/completions`, { method: "POST", headers: { ...authHeaders(key), ...requestHeaders }, body: JSON.stringify(body), signal });
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: `${e.name} request failed: ${(err as Error).message}`, retryable: true };
      return;
    }
    if (!res.ok) {
      const message = await errorText(e, key, res);
      const unsupported = e.id === "openrouter" && res.status === 404 && /No endpoints found that support image input/i.test(message);
      // The same routing refusal for video (unverified against a live response; the image wording is the pattern).
      const noVideo = (e.id === "openrouter" && res.status === 404 && /No endpoints found that support video input/i.test(message))
        || (req.messages.some((m) => m.videos?.length) && payloadTooLarge(message, res.status));
      const quotaExhausted = res.status === 429 && parseQuotaLimit(message).limitKind === "quota";
      yield {
        type: "error",
        message,
        retryable: quotaExhausted ? false : (res.status === 429 || res.status >= 500),
        ...(unsupported ? { code: "image_input_unsupported" as const } : noVideo ? { code: "video_input_unsupported" as const } : quotaExhausted ? { code: "usage_limit" as const } : {}),
      };
      return;
    }
    if (!res.body) {
      yield { type: "error", message: `${e.name} response has no body`, retryable: true };
      return;
    }

    /** `ids`, `indexed`, `deltas`: how the call arrived, logged only when it arrives broken. */
    const calls = new Map<number, { id: string; name: string; arguments: string; ids: Set<string>; indexed: boolean; deltas: number }>();
    let lastIndex = -1;
    let emittedCalls = false;
    let finishReason: string | null = null;
    let usage: Usage = null;

    const flushCalls = function* (): Generator<ProviderEvent> {
      for (const [index, c] of [...calls].sort((a, b) => a[0] - b[0])) {
        // A nameless call still goes to the core, which answers it as an unknown tool so the model can try again.
        yield { type: "tool_call", id: c.id || `call_${index}`, name: c.name || UNNAMED_TOOL, arguments: c.arguments };
        emittedCalls = true;
      }
      calls.clear();
      lastIndex = -1;
    };

    // Returns an error event to stop with, or null to continue.
    const handleData = function* (payload: string): Generator<ProviderEvent, ProviderEvent | null> {
      let chunk: Record<string, unknown>;
      try {
        chunk = rec(JSON.parse(payload));
      } catch {
        return { type: "error", message: `${e.name} sent a malformed stream chunk`, retryable: false };
      }
      // OpenRouter reports a failure after the 200 as an `error` chunk (finish_reason "error").
      if (chunk.error) {
        const msg = typeof chunk.error === "string" ? chunk.error : String(rec(chunk.error).message ?? "unknown error");
        const clean = (key ? msg.replaceAll(key, "[redacted]") : msg).replace(BASE64_RUN_RE, "[base64 omitted]");
        const transient = TRANSIENT_STREAM_ERROR_RE.test(clean);
        return { type: "error", message: `${e.name} stream error: ${clean.slice(0, MAX_ERROR_BODY_CHARS)}`, retryable: transient };
      }
      if (chunk.usage) {
        const u = rec(chunk.usage);
        usage = {
          inputTokens: num(u.prompt_tokens) ?? 0,
          outputTokens: num(u.completion_tokens) ?? 0,
          cacheReadTokens: num(rec(u.prompt_tokens_details).cached_tokens) ?? 0,
          ...(e.id === "openrouter" && num(u.cost) !== null && num(u.cost)! >= 0 ? { costUsd: num(u.cost)! } : {}),
        };
      }
      for (const rawChoice of list(chunk.choices)) {
        const choice = rec(rawChoice);
        if (typeof choice.index === "number" && choice.index !== 0) continue;
        const delta = rec(choice.delta);
        if (finishReason && (delta.content || delta.reasoning || list(delta.tool_calls).length))
          return { type: "error", message: `${e.name} sent content after its terminal result`, retryable: false };
        // OpenRouter streams the same thought as `reasoning` and `reasoning_details`; details only when the string is absent.
        let reasoning = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoning !== "string") {
          reasoning = list(delta.reasoning_details)
            .map((d) => {
              const { text, summary } = rec(d);
              return typeof text === "string" ? text : typeof summary === "string" ? summary : "";
            })
            .join("");
        }
        if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
        if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
        for (const rawCall of list(delta.tool_calls)) {
          const tc = rec(rawCall);
          const id = typeof tc.id === "string" ? tc.id : "";
          // Some upstreams omit `index`: a new id then starts a new call, anything else continues the last one.
          const last = calls.get(lastIndex);
          const index = typeof tc.index === "number" ? tc.index : !last || (id && last.id && last.id !== id) ? (calls.size ? Math.max(...calls.keys()) + 1 : 0) : lastIndex;
          lastIndex = index;
          let c = calls.get(index);
          if (!c) calls.set(index, (c = { id: "", name: "", arguments: "", ids: new Set(), indexed: false, deltas: 0 }));
          if (id) { c.id = id; c.ids.add(id); }
          if (typeof tc.index === "number") c.indexed = true;
          c.deltas++;
          const fn = rec(tc.function);
          if (typeof fn.name === "string") c.name += fn.name;
          if (typeof fn.arguments === "string") c.arguments += fn.arguments;
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason) {
          if (finishReason && finishReason !== choice.finish_reason)
            return { type: "error", message: `${e.name} sent conflicting terminal results`, retryable: false };
          finishReason = choice.finish_reason;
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
        const { done, value } = await readChunkWithIdleTimeout(reader, STREAM_IDLE_TIMEOUT_MS, signal);
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          // SSE comments (": OPENROUTER PROCESSING" keep-alives) and other fields carry nothing.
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
          yield { type: "error", message: `${e.name} stream line exceeds 1 MiB`, retryable: false };
          return;
        }
      }
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: `${e.name} stream failed: ${(err as Error).message}`, retryable: true };
      return;
    } finally {
      reader.cancel().catch(() => {});
    }

    if (!finishReason || !["stop", "length", "tool_calls", "function_call"].includes(finishReason)) {
      yield { type: "error", message: `${e.name} stream ended without a successful terminal result${finishReason ? ` (${finishReason})` : ""}`, retryable: !finishReason }; return;
    }
    if (finishReason === "length") { yield { type: "done", finishReason: "length", usage }; return; }
    if ((finishReason === "tool_calls" || finishReason === "function_call") !== (calls.size > 0)) {
      yield { type: "error", message: `${e.name} returned tool calls inconsistent with its terminal result`, retryable: false }; return;
    }
    // A malformed call no longer ends the turn: every call goes to the core, which runs the good ones and answers a broken
    // one with a failed result ("Invalid JSON arguments"), so the model sees what went wrong and tries again. The stream
    // itself finished with tool_calls, so nothing here was cut off. How the broken call arrived is logged, redacted.
    const sorted = [...calls.values()];
    sorted.forEach((call, i) => {
      const problem = toolCallProblem(call);
      if (problem) console.error(describeBrokenCall(e.name, req.model, call, i, sorted.length, problem, key ?? undefined));
    });
    signal?.throwIfAborted();
    yield* flushCalls();
    const reason: DoneReason = emittedCalls ? "tool_calls" : "stop";
    yield { type: "done", finishReason: reason, usage };
  }

  return { listModels, stream };
}

/** OpenRouter credit left on the account (GET /credits), or null when it cannot be read; never throws. */
export async function openRouterBalance(e: Endpoint, fetchImpl: typeof fetch = globalThis.fetch): Promise<number | null> {
  const key = e.keys.key();
  if (!key) return null;
  fetchImpl = withUserAgent(fetchImpl);
  try {
    const res = await fetchImpl(`${e.baseUrl}/credits`, { headers: authHeaders(key), signal: AbortSignal.timeout(8_000) });
    if (!res.ok) { await res.body?.cancel(); return null; }
    const d = rec(rec(await res.json()).data);
    const total = num(d.total_credits), used = num(d.total_usage);
    return total !== null && used !== null ? Math.max(0, total - used) : null;
  } catch {
    return null;
  }
}

/** The name a call gets when the model sent none, so it can still be answered and replayed. */
export const UNNAMED_TOOL = "unnamed_tool_call";

/** Why a finished tool call cannot run as sent, or null when it can. */
export function toolCallProblem(call: { id: string; name: string; arguments: string }): string | null {
  if (!call.name) return "no tool name";
  let args: unknown;
  try {
    args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
  } catch (err) {
    return `invalid JSON (${(err as Error).message})`;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments are not a JSON object";
  if (!call.id) return "no call id";
  return null;
}

const SECRET_VALUE_RE = /((?:api[_-]?key|token|secret|password|passwd|authorization|bearer|cookie)["'\s]*[:=]\s*["']?)([^\s"',}\]]{4,})/gi;
const LONG_RUN_RE = /[A-Za-z0-9_\-]{20,}/g;

/** Hides anything that looks like a credential, so the log can hold the shape of a call without its secrets. */
export function redactSecrets(text: string, key?: string): string {
  let out = key ? text.replaceAll(key, "[redacted]") : text;
  out = out.replace(SECRET_VALUE_RE, "$1[redacted]").replace(LONG_RUN_RE, "[redacted]");
  return out;
}

/** Counts top-level JSON values laid end to end, e.g. two calls' arguments merged into one: `{...}{...}` reads 2. */
export function jsonValuesInARow(text: string): number {
  let depth = 0, values = 0, inString = false, escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") { if (depth === 0) values++; depth++; }
    else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
  }
  return values;
}

/** One log line: how a broken call arrived, with only a redacted start and end of its arguments. */
export function describeBrokenCall(
  provider: string, model: string,
  call: { id: string; name: string; arguments: string; ids: Set<string>; indexed: boolean; deltas: number },
  i: number, count: number, problem: string, key?: string,
): string {
  const raw = call.arguments;
  const one = (s: string) => JSON.stringify(redactSecrets(s, key));
  const excerpt = raw.length <= 240 ? one(raw) : `${one(raw.slice(0, 120))} … ${one(raw.slice(-120))}`;
  const values = jsonValuesInARow(raw);
  return `[apollo:model-openrouter] ${new Date().toISOString()} broken tool call from ${provider} ${model} (call ${i + 1} of ${count}): ${problem}; ` +
    `name ${JSON.stringify(call.name || "(none)")}, ${call.ids.size} id(s), index ${call.indexed ? "sent" : "missing"}, ${call.deltas} deltas, ${raw.length} chars` +
    `${values > 1 ? `, ${values} JSON values in a row (calls merged?)` : ""}; arguments ${excerpt}. The model was told and the turn went on.`;
}

