// Models another person's Apollo shares with this account, through the shared-model relay's grantee routes: OpenAI
// chat completions, streamed, with this account's sign-in access token (GranteeToken, memory only). Text only: the relay
// refuses tools and images, so the plugin declares `textOnly` and the agent offers these models no tools.
import { withUserAgent, type Provider, type ProviderEvent, type ProviderMessage, type ProviderRequest } from "@apollo/plugin-sdk";
import type { ModelInfo, ProviderAuthState } from "@apollo/protocol";
import { GRANTED_PROVIDER, GRANTED_SIGN_IN } from "./identity.js";
import type { GranteeToken } from "./token.js";

const PREFIX = `${GRANTED_PROVIDER}/`;
/** The picker's heading for these models. */
export const GRANTED_PROVIDER_NAME = "Shared with you";
/** Marks a listed model whose owner's Apollo is not connected right now (the relay's `available: false`). */
export const OFFLINE_SUFFIX = " (owner offline)";
const MODELS_TIMEOUT_MS = 10_000;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
/** The relay contract's model id grammar. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

export const SIGN_IN = `Sign in with ${GRANTED_SIGN_IN} (Settings → Updates) to use models shared with you.`;
export const SIGN_IN_AGAIN = `Your ${GRANTED_SIGN_IN} sign-in for shared models has expired. Sign in with ${GRANTED_SIGN_IN} again (Settings → Updates).`;
const NO_ACCESS = `This ${GRANTED_SIGN_IN} account does not have Apollo access, so no models are shared with it.`;
const OFFLINE = "The Apollo that shares this model is offline right now, so it cannot answer. Try again later or choose another model.";

export interface GrantedProviderOptions {
  token: GranteeToken;
  /** The grantee base (`…/v1`): https, or http on loopback for tests. */
  baseUrl: string;
  fetch?: typeof fetch;
}

/** Only https, or http to this machine (tests); anything else falls back to the default. */
export function relayBase(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const u = new URL(raw.trim());
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    if (u.username || u.password || u.search || u.hash) return fallback;
    if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u.href.replace(/\/+$/, "");
  } catch {
    // fall through
  }
  return fallback;
}

type Wire = { role: "system" | "user" | "assistant"; content: string };

/** Apollo history as the relay accepts it: three roles, text only. Earlier tool rounds stay as plain text. */
export function toRelayMessages(messages: ProviderMessage[]): { messages: Wire[]; droppedImages: boolean } {
  let droppedImages = false;
  const out: Wire[] = [];
  for (const m of messages) {
    if (m.images?.length) droppedImages = true;
    if (m.role === "tool") out.push({ role: "user", content: `[Result of an earlier tool call]\n${m.content}` });
    else if (m.content) out.push({ role: m.role, content: m.content });
  }
  return { messages: out, droppedImages };
}

interface RelayError {
  error?: unknown;
  message?: unknown;
  cap?: unknown;
  resetAt?: unknown;
}

/** One failure, as the relay names it, in words for this account's owner; never the raw body. */
function failure(code: string, status: number, body: RelayError, retryAfter: string | null): ProviderEvent {
  const event = (message: string, retryable: boolean, usageLimit = false): ProviderEvent => ({ type: "error", message, retryable, ...(usageLimit ? { code: "usage_limit" as const } : {}) });
  switch (code) {
    case "unauthorized":
      return event(SIGN_IN_AGAIN, false);
    case "forbidden":
      return event(NO_ACCESS, false);
    case "model_not_found":
      return event("This model is no longer shared with you. Choose another model.", false);
    case "cap_exceeded": {
      const what = body.cap === "dailyTokens" ? "token" : "request";
      const reset = typeof body.resetAt === "string" && !Number.isNaN(Date.parse(body.resetAt)) ? ` It resets at ${new Date(body.resetAt).toISOString()} (midnight UTC).` : retryAfter ? ` It resets in ${retryAfter} seconds.` : "";
      return event(`The daily ${what} limit for models shared with you is reached.${reset}`, false, true);
    }
    case "queue_full":
      return event("You already have 4 requests waiting for shared models. Wait for one to finish and try again.", true);
    case "too_many_requests":
      return event("Too many requests to shared models just now. Try again in a minute.", true);
    case "owner_offline":
      return event(OFFLINE, false);
    case "relay_busy":
      return event("The shared-model relay is busy right now. Try again shortly.", true);
    case "relay_unavailable":
    case "relay_unconfigured":
      return event("The shared-model relay is unavailable right now. Try again later.", true);
    case "upstream_error":
      return event("The model request failed on the Apollo that shares it.", true);
    case "timeout":
      return event("The shared model took longer than 5 minutes and was stopped.", false);
    case "response_too_large":
      return event("The shared model's reply passed the relay's 4 MiB limit and was stopped.", false);
    case "prompt_too_large":
    case "payload_too_large":
      return event("This chat is too long for a shared model (the relay takes at most 512 KiB of text). Start a new chat or compact this one.", false);
    case "tools_not_supported":
    case "images_not_supported":
    case "audio_not_supported":
    case "unsupported_content":
      return event("Shared models take text only; the relay refused this request's content.", false);
    default:
      return event(`The shared-model relay refused the request (HTTP ${status}${code ? `, ${code}` : ""}).`, status === 429 || status >= 500);
  }
}

export function createGrantedProvider(opts: GrantedProviderOptions): Provider & { authStatus(): ProviderAuthState } {
  const fetchImpl = withUserAgent(opts.fetch ?? globalThis.fetch);
  const base = opts.baseUrl;
  /** The last list said this account has no Apollo access (403). */
  let noAccess = false;

  const headers = (token: string) => ({ authorization: `Bearer ${token}`, accept: "application/json" });

  async function listModels(): Promise<ModelInfo[]> {
    const token = opts.token.current();
    if (!token) return [];
    let res: Response;
    try {
      res = await fetchImpl(`${base}/models`, { headers: headers(token), redirect: "error", signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
    } catch {
      throw new Error("could not reach the shared-model relay");
    }
    if (res.status === 401) {
      opts.token.reject(token);
      return [];
    }
    noAccess = res.status === 403;
    if (noAccess) return [];
    if (!res.ok) throw new Error(`the shared-model relay answered HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    if (!body || !Array.isArray(body.data)) throw new Error("the shared-model relay sent a model list Apollo could not read");
    const out: ModelInfo[] = [];
    for (const m of body.data as Record<string, unknown>[]) {
      if (!m || typeof m.id !== "string" || !MODEL_ID.test(m.id)) continue;
      const name = typeof m.name === "string" && m.name.trim() ? m.name.trim().slice(0, 120) : m.id;
      out.push({
        id: PREFIX + m.id,
        provider: GRANTED_PROVIDER,
        contextWindow: null,
        inputModalities: ["text"],
        displayName: m.available === false ? `${name}${OFFLINE_SUFFIX}` : name,
        providerName: GRANTED_PROVIDER_NAME,
      });
    }
    return out;
  }

  async function* stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const token = opts.token.current();
    if (!token) return yield { type: "error", message: opts.token.state() === "none" ? SIGN_IN : SIGN_IN_AGAIN, retryable: false };
    const { messages, droppedImages } = toRelayMessages(req.messages);
    if (!messages.length) return yield { type: "error", message: "There is no text to send to the shared model.", retryable: false };
    if (droppedImages) yield { type: "warning", text: "Shared models take text only, so the images in this chat were not sent." };
    const body = {
      model: req.model.startsWith(PREFIX) ? req.model.slice(PREFIX.length) : req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    };
    let res: Response;
    try {
      res = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { ...headers(token), "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: req.signal,
      });
    } catch {
      if (req.signal?.aborted) return yield { type: "error", message: "aborted", retryable: false };
      return yield { type: "error", message: "Could not reach the shared-model relay. Check the connection and try again.", retryable: true };
    }
    if (!res.ok) {
      const err = ((await res.json().catch(() => null)) ?? {}) as RelayError;
      const code = typeof err.error === "string" ? err.error : "";
      if (res.status === 401) opts.token.reject(token);
      return yield failure(res.status === 401 ? "unauthorized" : code, res.status, err, res.headers.get("retry-after"));
    }
    if (!res.body) return yield { type: "error", message: "The shared-model relay sent no reply.", retryable: true };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let finish: string | null = null;
    type Usage = { prompt_tokens?: unknown; completion_tokens?: unknown };
    // Assigned in the loop; the cast stops TS from narrowing it to its initial null.
    let usage = null as Usage | null;
    let done = false;
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        let nl: number;
        while (!done && (nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue; // blank lines and `: keepalive` comments
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            done = true;
            break;
          }
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (data.error && typeof data.error === "object") {
            const code = (data.error as { code?: unknown }).code;
            return yield failure(typeof code === "string" ? code : "", 502, {}, null);
          }
          const choice = Array.isArray(data.choices) ? (data.choices[0] as { delta?: { content?: unknown }; finish_reason?: unknown } | undefined) : undefined;
          const text = choice?.delta?.content;
          if (typeof text === "string" && text) yield { type: "text", text };
          if (typeof choice?.finish_reason === "string") finish = choice.finish_reason;
          if (data.usage && typeof data.usage === "object") usage = data.usage as Usage;
        }
        if (buf.length > MAX_LINE_CHARS) return yield { type: "error", message: "The shared-model relay sent a line over 4 MiB.", retryable: false };
      }
    } catch {
      if (req.signal?.aborted) return yield { type: "error", message: "aborted", retryable: false };
      return yield { type: "error", message: "The connection to the shared-model relay dropped before the reply finished.", retryable: true };
    } finally {
      reader.cancel().catch(() => {});
    }
    // Without [DONE] the reply was cut off: never pass it off as finished.
    if (!done) return yield { type: "error", message: "The connection to the shared-model relay dropped before the reply finished.", retryable: true };
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    yield {
      type: "done",
      finishReason: finish === "length" ? "length" : "stop",
      usage: usage ? { inputTokens: count(usage.prompt_tokens), outputTokens: count(usage.completion_tokens), cacheReadTokens: 0 } : null,
    };
  }

  function authStatus(): ProviderAuthState {
    const state = opts.token.state();
    if (state === "none") return { phase: "signed_out", account: null, flow: null, message: SIGN_IN };
    if (state === "rejected") return { phase: "needs_reauth", account: null, flow: null, message: SIGN_IN_AGAIN };
    if (noAccess) return { phase: "unavailable", account: null, flow: null, message: NO_ACCESS };
    return { phase: "connected", account: null, flow: null, message: null };
  }

  return { listModels, stream, authStatus };
}
