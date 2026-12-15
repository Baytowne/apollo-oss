// Shared wire format only. Model routing and provider choice remain in the adapter.
import { withUserAgent } from "@apollo/plugin-sdk";
export class OpenCodeError extends Error {
  constructor(message: string, readonly retryable = false, readonly status?: number) { super(message); }
}
export function safeError(value: unknown, key: string): string {
  const text = value instanceof Error ? value.message : String(value);
  return text.replaceAll(key, "[redacted]").replace(/(?:data:[\w.+-]+\/[\w.+-]+;base64,)?[A-Za-z0-9+/]{200,}={0,2}/g, "[base64 omitted]").slice(0, 2000);
}
/** Bounded SSE frames, including multiline data and a final frame without a newline. Never logs payloads or keys. */
export async function* postEvents(url: string, key: string, body: unknown, signal: AbortSignal | undefined, fetchImpl: typeof fetch, headers: Record<string,string> = {}): AsyncGenerator<Record<string, any>> {
  let res: Response;
  try {
    signal?.throwIfAborted();
    res = await withUserAgent(fetchImpl)(url, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify(body), signal, redirect: "error" });
  } catch (e) { throw new OpenCodeError(signal?.aborted ? "aborted" : `OpenCode request failed: ${safeError(e, key)}`, !signal?.aborted); }
  if (!res.ok) {
    let raw = "";
    const reader = res.body?.getReader();
    try { if(reader) { const decoder = new TextDecoder(); while(raw.length < 2000) { const part = await reader.read(); if(part.done) break; raw += decoder.decode(part.value,{stream:true}); } } } finally { await reader?.cancel().catch(()=>{}); }
    let message = raw.slice(0, 2000);
    try { const parsed = JSON.parse(message); message = parsed.error?.message ?? parsed.message ?? message; } catch {}
    throw new OpenCodeError(`OpenCode HTTP ${res.status}${message ? ": " + safeError(message,key) : ""}`, res.status === 429 || res.status >= 500, res.status);
  }
  if (!res.body) throw new OpenCodeError("OpenCode response has no stream", true);
  if (!res.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    await res.body.cancel(); throw new OpenCodeError("OpenCode returned a non-streaming response", false);
  }
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = "", data: string[] = [], frameChars = 0;
  const parse = (payload: string): Record<string, any> | null => {
    if (!payload || payload === "[DONE]") return null;
    try { const parsed = JSON.parse(payload); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; } catch {}
    throw new OpenCodeError("OpenCode returned malformed stream data");
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      const part = await reader.read(); buffer += part.done ? decoder.decode() : decoder.decode(part.value, {stream:true});
      if (part.done && buffer && !buffer.endsWith("\n")) buffer += "\n";
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, ""); buffer = buffer.slice(nl + 1);
        if (line.length > 1024*1024) throw new OpenCodeError("OpenCode stream line exceeds 1 MiB");
        if (!line) { if (data.length) { const event = parse(data.join("\n")); data=[]; frameChars=0; if(event) yield event; } }
        else if (line.startsWith("data:")) { const value = line.slice(5).replace(/^ /,""); frameChars += value.length; if(frameChars > 1024*1024) throw new OpenCodeError("OpenCode stream frame exceeds 1 MiB"); data.push(value); }
      }
      if (buffer.length > 1024*1024) throw new OpenCodeError("OpenCode stream line exceeds 1 MiB");
      if (part.done) { if(data.length) { const event = parse(data.join("\n")); if(event) yield event; } break; }
    }
  } catch (e) {
    if(e instanceof OpenCodeError) throw e;
    throw new OpenCodeError(signal?.aborted ? "aborted" : `OpenCode stream failed: ${safeError(e,key)}`, !signal?.aborted);
  } finally { await reader.cancel().catch(()=>{}); }
}
