import type { ModelInfo } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderMessage, ProviderRequest } from "@apollo/plugin-sdk";
import { withUserAgent } from "@apollo/plugin-sdk";

/** Fixed first-party origin: the key never goes to a configurable endpoint. Only tests pass another origin, in code. */
export const API_ORIGIN = "https://api.anthropic.com";
export const KEY_ENV = "APOLLO_ANTHROPIC_API_KEY";
const PREFIX = "anthropic/";
const API_VERSION = "2023-06-01";
const MODELS_TIMEOUT_MS = 10_000;
/** A model missing from a catalog read this recent fails at once instead of reading the catalog again. */
export const CATALOG_RETRY_MS = 60_000;
/** Output ceiling for a listed model whose catalog entry reports none; it never counts against rate limits. */
const FALLBACK_MAX_TOKENS = 64_000;
export const MAX_LINE_CHARS = 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 2000;
// The direct API takes at most 600 images, 10 MB of base64 per image and 32 MB per request. Read as binary megabytes,
// the larger reading, these caps refuse only what the API certainly would; nearer them the API's own error stands.
export const MAX_IMAGES = 600;
export const MAX_IMAGE_BASE64_CHARS = 10 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// Upstream errors may echo request content; long base64 runs never reach error messages.
const BASE64_RUN_RE = /(?:data:[\w.+-]+\/[\w.+-]+;base64,)?[A-Za-z0-9+/]{200,}={0,2}/g;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const ABORTED: ProviderEvent = { type: "error", message: "aborted", retryable: false };

type Effort = NonNullable<ProviderRequest["reasoningEffort"]>;
type Usage = Extract<ProviderEvent, { type: "done" }>["usage"];
type Block = Record<string, unknown>;
type Turn = { role: "user" | "assistant"; content: Block[] };
/** What a request takes from its model's catalog entry. */
interface Limits {
  maxTokens: number | null;
  adaptive: boolean;
  levels: Effort[];
}

const supported = (v: unknown): boolean => typeof v === "object" && v !== null && "supported" in v && v.supported === true;

/**
 * Levels the model's own capability report proves: each supported effort, plus "none" where thinking can be turned
 * off on a model that thinks adaptively. Manual `budget_tokens` thinking is not offered.
 */
function levelsOf(caps: Record<string, any> | null | undefined): Effort[] {
  const types = caps?.thinking?.types;
  const out: Effort[] = supported(types?.adaptive) && supported(types?.disabled) ? ["none"] : [];
  if (supported(caps?.effort)) for (const e of EFFORTS) if (supported(caps?.effort?.[e])) out.push(e);
  return out;
}

/** Error text with its cause: undici reports "fetch failed" and keeps the reason (DNS, TLS, "unexpected redirect") there. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message;
}

function inputOf(args: string): object {
  try {
    const v: unknown = JSON.parse(args);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // Unparseable arguments replay as an empty input; the tool result already carries the error.
  }
  return {};
}

/** System text plus alternating turns: tool results and any user text near them share one user turn, results first. */
function toTurns(messages: ProviderMessage[]): { system: string; turns: Turn[] } {
  const system: string[] = [];
  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim()) system.push(m.content);
      continue;
    }
    const blocks: Block[] = [];
    // The API rejects whitespace-only text, so empty parts are left out rather than sent.
    if (m.role === "tool") blocks.push({ type: "tool_result", tool_use_id: m.toolCallId ?? "", ...(m.content.trim() ? { content: m.content } : {}) });
    else {
      for (const img of m.role === "user" ? (m.images ?? []) : [])
        blocks.push({ type: "image", source: { type: "base64", media_type: img.mimeType.toLowerCase(), data: img.dataBase64 } });
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
      for (const c of m.role === "assistant" ? (m.toolCalls ?? []) : []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: inputOf(c.arguments) });
    }
    if (!blocks.length) continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const last = turns.at(-1);
    if (last?.role !== role) turns.push({ role, content: blocks });
    else if (m.role === "tool") {
      // The API rejects a user turn whose tool results do not come before everything else in it.
      const at = last.content.findIndex((b) => b.type !== "tool_result");
      last.content.splice(at === -1 ? last.content.length : at, 0, ...blocks);
    } else last.content.push(...blocks);
  }
  return { system: system.join("\n\n"), turns };
}

/** Returns a base64-free reason the request's images are unacceptable, or null. */
function imageProblem(messages: ProviderMessage[]): string | null {
  let count = 0;
  for (const m of messages) {
    if (m.role !== "user" || !m.images) continue;
    for (const img of m.images) {
      if (!Object.hasOwn(IMAGE_MIME_TYPES, img.mimeType.toLowerCase())) return `unsupported image type ${JSON.stringify(img.mimeType.slice(0, 64))}; use PNG, JPEG, GIF, or WebP`;
      const len = img.dataBase64.length;
      if (len > MAX_IMAGE_BASE64_CHARS) return `image is ${len} base64 characters; the limit is ${MAX_IMAGE_BASE64_CHARS}`;
      if (len % 4 !== 0 || !BASE64_RE.test(img.dataBase64)) return "image data is not valid base64";
      count++;
    }
  }
  return count > MAX_IMAGES ? `this chat carries ${count} images; the Claude API accepts at most ${MAX_IMAGES} per request, so continue in a new chat` : null;
}

function usageOf(u: Record<string, number>): Usage {
  if (!("input_tokens" in u || "output_tokens" in u)) return null;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  // Apollo counts the whole prompt; Anthropic reports uncached, cache-write and cache-read input separately.
  return { inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cacheRead, outputTokens: u.output_tokens ?? 0, cacheReadTokens: cacheRead };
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
  let detail = body;
  try {
    const e = JSON.parse(body)?.error;
    if (typeof e?.message === "string") detail = `${typeof e.type === "string" ? e.type : "error"}: ${e.message}`;
  } catch {
    // Not the API's JSON error shape (a truncated body or an edge proxy page): keep the bounded text.
  }
  detail = detail.slice(0, MAX_ERROR_BODY_CHARS).replace(BASE64_RUN_RE, "[base64 omitted]").trim();
  return `Claude API HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
}

export function createProvider(secrets: Record<string, string>, fetchImpl: typeof fetch = globalThis.fetch, origin: string = API_ORIGIN): Provider {
  // Every request names Apollo honestly (one shared helper for all key-based and local providers).
  fetchImpl = withUserAgent(fetchImpl);
  const key = secrets[KEY_ENV]?.trim() ?? "";
  // A subscription OAuth token must never be spent on this separately billed path.
  const keyProblem = !key
    ? `Claude API is not configured: save a Claude Console API key in Settings (${KEY_ENV}) and restart Apollo.`
    : /^sk-ant-oat/i.test(key)
      ? `${KEY_ENV} holds a Claude subscription OAuth token; the Claude API provider only accepts Claude Console API keys.`
      : null;
  const headers = { "x-api-key": key, "anthropic-version": API_VERSION, "content-type": "application/json" };
  /** Per-model limits from the latest successful catalog read, which replaces them whole. */
  let limits = new Map<string, Limits>();
  let readAt = -Infinity;

  /**
   * Reads the organization's catalog; failures come back as values. Redirects are refused (the key must not follow
   * one to another origin), and the read ends with the caller's signal or after 10 s.
   */
  async function readCatalog(signal?: AbortSignal): Promise<{ ok: true; models: ModelInfo[] } | { ok: false; message: string; retryable: boolean }> {
    const timeout = AbortSignal.timeout(MODELS_TIMEOUT_MS);
    let body: unknown;
    try {
      const res = await fetchImpl(`${origin}/v1/models?limit=1000`, { headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!res.ok) return { ok: false, message: await errorText(res), retryable: res.status === 429 || res.status >= 500 };
      body = await res.json();
    } catch (err) {
      return { ok: false, message: `Claude API /v1/models failed: ${describe(err)}`, retryable: true };
    }
    const data = typeof body === "object" && body !== null && "data" in body ? body.data : undefined;
    if (!Array.isArray(data)) return { ok: false, message: "Claude API /v1/models: missing data array", retryable: false };
    const models: ModelInfo[] = [];
    const next = new Map<string, Limits>();
    for (const m of data) {
      if (!m || typeof m.id !== "string") continue;
      const levels = levelsOf(m.capabilities);
      next.set(m.id, { maxTokens: Number.isFinite(m.max_tokens) && m.max_tokens > 0 ? m.max_tokens : null, adaptive: supported(m.capabilities?.thinking?.types?.adaptive), levels });
      models.push({
        id: PREFIX + m.id,
        provider: "anthropic",
        ...(typeof m.capabilities?.image_input?.supported === "boolean" ? { inputModalities: m.capabilities.image_input.supported ? ["text", "image"] : ["text"] } : {}),
        contextWindow: Number.isFinite(m.max_input_tokens) && m.max_input_tokens > 0 ? m.max_input_tokens : null,
        ...(levels.length ? { thinkingLevels: levels } : {}),
      });
    }
    limits = next;
    readAt = Date.now();
    return { ok: true, models };
  }

  async function listModels(): Promise<ModelInfo[]> {
    // Not configured is an empty catalog, never a guessed one.
    if (!key) return [];
    if (keyProblem) throw new Error(keyProblem);
    const catalog = await readCatalog();
    if (!catalog.ok) throw new Error(catalog.message);
    return catalog.models;
  }

  async function* stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const signal = req.signal;
    if (keyProblem) {
      yield { type: "error", message: keyProblem, retryable: false };
      return;
    }
    if (signal?.aborted) {
      yield ABORTED;
      return;
    }
    const model = req.model.startsWith(PREFIX) ? req.model.slice(PREFIX.length) : req.model;
    const name = JSON.stringify(req.model.slice(0, 120));
    const imageError = imageProblem(req.messages);
    if (imageError) {
      yield { type: "error", message: `Claude API request rejected: ${imageError}`, retryable: false };
      return;
    }
    // Limits and thinking support come only from the organization's catalog: nothing is sent on guessed ones.
    if (!limits.has(model) && Date.now() - readAt >= CATALOG_RETRY_MS) {
      const catalog = await readCatalog(signal);
      if (signal?.aborted) {
        yield ABORTED;
        return;
      }
      if (!catalog.ok) {
        yield { type: "error", message: `Claude API model list unavailable, so nothing was sent: ${catalog.message}`, retryable: catalog.retryable };
        return;
      }
    }
    const info = limits.get(model);
    if (!info) {
      yield { type: "error", message: `${name} is not in this organization's Claude API model list; choose a listed model.`, retryable: false };
      return;
    }
    const effort = req.reasoningEffort;
    if (effort && !info.levels.includes(effort)) {
      yield { type: "error", message: `${name} does not offer thinking level "${effort}"; it offers ${info.levels.length ? info.levels.join(", ") : "only Automatic"}.`, retryable: false };
      return;
    }
    const { system, turns } = toTurns(req.messages);
    const body: Record<string, unknown> = { model, max_tokens: req.maxTokens ?? info.maxTokens ?? FALLBACK_MAX_TOKENS, messages: turns, stream: true };
    if (system) body.system = system;
    if (req.tools.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
    if (req.temperature !== undefined) body.temperature = req.temperature;
    // A thread-stable request caches its growing prefix behind one automatic breakpoint.
    if (req.cacheKey) body.cache_control = { type: "ephemeral" };
    // Automatic sends neither control, so the model keeps its own thinking and effort defaults.
    if (effort === "none") body.thinking = { type: "disabled" };
    else if (effort) {
      body.output_config = { effort };
      // Show the summarized reasoning the chosen effort pays for; models without adaptive thinking take effort alone.
      if (info.adaptive) body.thinking = { type: "adaptive", display: "summarized" };
    }
    const json = JSON.stringify(body);
    const bytes = Buffer.byteLength(json);
    if (bytes > MAX_REQUEST_BYTES) {
      const images = req.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
      yield {
        type: "error",
        message: `Claude API request rejected: this chat's request is ${(bytes / 1024 / 1024).toFixed(1)} MB with ${images} image${images === 1 ? "" : "s"}, over the API's 32 MB request limit; continue in a new chat.`,
        retryable: false,
      };
      return;
    }

    let res: Response;
    try {
      res = await fetchImpl(`${origin}/v1/messages`, { method: "POST", headers, body: json, redirect: "error", signal });
    } catch (err) {
      if (signal?.aborted) yield ABORTED;
      else yield { type: "error", message: `Claude API request failed: ${describe(err)}`, retryable: true };
      return;
    }
    if (!res.ok) {
      yield { type: "error", message: await errorText(res), retryable: res.status === 429 || res.status >= 500 };
      return;
    }
    if (!res.body) {
      yield { type: "error", message: "Claude API response has no body", retryable: true };
      return;
    }

    const calls = new Map<number, { id: string; name: string; json: string }>();
    const usage: Record<string, number> = {};
    const addUsage = (u: unknown) => {
      // `message_delta` counts are cumulative and may be null where unchanged.
      if (u && typeof u === "object") for (const [k, v] of Object.entries(u)) if (typeof v === "number") usage[k] = v;
    };
    let stopReason: string | null = null;
    let refusal: { category: string | null; explanation: string | null } = { category: null, explanation: null };
    let stopped = false;

    // A failed stream was still a sent request: the usage the API reported so far follows the error.
    const failure = function* (message: string, retryable: boolean): Generator<ProviderEvent> {
      yield { type: "error", message, retryable };
      const u = usageOf(usage);
      if (u) yield { type: "done", finishReason: "error", usage: u };
    };

    // Returns why to stop, or null to continue.
    const handle = function* (payload: string): Generator<ProviderEvent, { message: string; retryable: boolean } | null> {
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(payload);
      } catch {
        return { message: "Claude API sent a malformed stream event", retryable: false };
      }
      switch (ev.type) {
        case "message_start":
          addUsage(ev.message?.usage);
          break;
        case "content_block_start":
          if (ev.content_block?.type === "tool_use") calls.set(ev.index, { id: String(ev.content_block.id ?? ""), name: String(ev.content_block.name ?? ""), json: "" });
          break;
        case "content_block_delta": {
          const d = ev.delta ?? {};
          if (d.type === "text_delta" && typeof d.text === "string" && d.text) yield { type: "text", text: d.text };
          else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) yield { type: "reasoning", text: d.thinking };
          else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
            const c = calls.get(ev.index);
            if (c) c.json += d.partial_json;
          }
          break;
        }
        case "content_block_stop": {
          const c = calls.get(ev.index);
          calls.delete(ev.index);
          if (c) yield { type: "tool_call", id: c.id, name: c.name, arguments: c.json || "{}" };
          break;
        }
        case "message_delta": {
          if (typeof ev.delta?.stop_reason === "string") stopReason = ev.delta.stop_reason;
          const details = ev.delta?.stop_details;
          if (details?.type === "refusal")
            refusal = { category: typeof details.category === "string" ? details.category : null, explanation: typeof details.explanation === "string" ? details.explanation : null };
          addUsage(ev.usage);
          break;
        }
        case "message_stop":
          stopped = true;
          break;
        case "error": {
          const type = String(ev.error?.type ?? "error");
          const message = String(ev.error?.message ?? "unknown error").slice(0, MAX_ERROR_BODY_CHARS).replace(BASE64_RUN_RE, "[base64 omitted]");
          return { message: `Claude API stream error: ${type}: ${message}`, retryable: /overloaded|api_error|rate_limit|timeout/.test(type) };
        }
        // `ping` and event types added later carry nothing Apollo shows.
      }
      return null;
    };

    const STREAM_IDLE_TIMEOUT_MS = 120_000;
    const reader = res.body.getReader();
    const readWithTimeout = (): ReturnType<typeof reader.read> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stream stalled (no data for ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s)`)), STREAM_IDLE_TIMEOUT_MS);
      timer.unref?.();
      const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("aborted")); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (res) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(res); },
        (err) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(err); },
      );
    });
    const decoder = new TextDecoder();
    let buf = "";
    try {
      read: for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await readWithTimeout();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          const stop = yield* handle(payload);
          if (stop) {
            yield* failure(stop.message, stop.retryable);
            return;
          }
          if (stopped) break read;
        }
        if (buf.length > MAX_LINE_CHARS) {
          yield* failure("Claude API stream line exceeds 1 MiB", false);
          return;
        }
      }
    } catch (err) {
      if (signal?.aborted) yield ABORTED;
      else yield* failure(`Claude API stream failed: ${describe(err)}`, true);
      return;
    } finally {
      reader.cancel().catch(() => {});
    }

    // A cut connection must not pass for a finished answer.
    if (!stopped) {
      yield* failure("Claude API stream ended before message_stop", true);
      return;
    }
    if (stopReason === "refusal") {
      const { category, explanation } = refusal;
      yield* failure(`Claude declined this request (refusal${category ? `, category ${category.slice(0, 64)}` : ""})${explanation ? `: ${explanation.slice(0, MAX_ERROR_BODY_CHARS)}` : "."}`, false);
      return;
    }
    yield {
      type: "done",
      finishReason: stopReason === "tool_use" ? "tool_calls" : stopReason === "max_tokens" || stopReason === "model_context_window_exceeded" ? "length" : "stop",
      usage: usageOf(usage),
    };
  }

  return { listModels, stream };
}
