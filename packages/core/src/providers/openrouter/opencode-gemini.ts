import { createHash, randomUUID } from "node:crypto";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { postEvents } from "./opencode-wire.js";

type Obj = Record<string, unknown>;
type Call = { id: string; name: string; arguments: string; wireId?: string };
type Replay = { parts: Obj[]; calls: Call[]; bytes: number };
const obj = (v: unknown): Obj => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const fail = (message: string, retryable = false): never => { throw Object.assign(new Error(`OpenCode Gemini: ${message}`), { retryable }); };

// ProviderMessage has no native-part metadata. Keep signed rounds here, never in events or tool arguments.
// The whole cache is bounded by bytes and entries; hashes isolate account/model/endpoint/thread without storing keys.
const replay = new Map<string, Replay>();
let replayBytes = 0;
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_REPLAY_ENTRIES = 128;
function remember(id: string, entry: Replay): void {
  if (entry.bytes > MAX_REPLAY_BYTES) return;
  const previous = replay.get(id);
  if (previous) { replayBytes -= previous.bytes; replay.delete(id); }
  replay.set(id, entry);
  replayBytes += entry.bytes;
  while (replay.size > MAX_REPLAY_ENTRIES || replayBytes > MAX_REPLAY_BYTES) {
    const oldest = replay.keys().next().value!;
    replayBytes -= replay.get(oldest)!.bytes;
    replay.delete(oldest);
  }
}
function args(json: string): Obj {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return fail("invalid tool arguments"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("tool arguments must be an object");
  return value as Obj;
}

/** Gemini names QuickTime `video/mov` in its supported video types; mp4 and webm keep their own. */
export const geminiVideoType = (mimeType: string) => (mimeType.toLowerCase() === "video/quicktime" ? "video/mov" : mimeType.toLowerCase());

/** Native Gemini content and function replay; no OpenAI envelope and no synthetic signatures. */
export async function* streamGemini(req: ProviderRequest, url: string, key: string, fetchImpl: typeof fetch): AsyncGenerator<ProviderEvent> {
  if (req.signal?.aborted) fail("aborted");
  const scope = req.cacheKey ? createHash("sha256").update(JSON.stringify([url, req.model, key, req.cacheKey])).digest("hex") : undefined;
  const contents: { role: "user" | "model"; parts: Obj[] }[] = [];
  const system: Obj[] = [];
  const names = new Map<string, { name: string; wireId?: string }>();
  const push = (role: "user" | "model", parts: Obj[]) => {
    if (!parts.length) return;
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  // A real user message starts a new turn; function responses do not. Older turns may
  // lack native metadata, but every call in the active turn must replay its original parts.
  const lastUser = req.messages.findLastIndex((m) => m.role === "user");
  for (const [index, m] of req.messages.entries()) {
    if (m.role === "system") { if (m.content.trim()) system.push({ text: m.content }); continue; }
    if (m.role === "tool") {
      const call = names.get(m.toolCallId ?? "");
      if (!call) fail("tool result has no matching function call");
      push("user", [
        { functionResponse: { name: call!.name, ...(call!.wireId ? { id: call!.wireId } : {}), response: { output: m.content } } },
        ...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType.toLowerCase(), data: i.dataBase64 } })),
      ]);
      continue;
    }
    const calls = m.toolCalls ?? [];
    const stored = scope && calls.length ? replay.get(`${scope}:${calls[0].id}`) : undefined;
    const genuine = stored && stored.parts.filter((p) => typeof p.text === "string" && p.thought !== true).map((p) => p.text).join("") === m.content && stored.calls.length === calls.length && stored.calls.every((c, i) =>
      c.id === calls[i].id && c.name === calls[i].name && c.arguments === JSON.stringify(args(calls[i].arguments)));
    if (m.role === "assistant" && genuine && stored) {
      for (const c of stored.calls) names.set(c.id, c);
      push("model", structuredClone(stored.parts));
      continue;
    }
    if (m.role === "assistant" && calls.length && index > lastUser) {
      fail("original native parts unavailable for the current tool round; start a new user turn");
    }
    const parts: Obj[] = [
      ...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType.toLowerCase(), data: i.dataBase64 } })),
      ...(m.role === "user" ? m.videos ?? [] : []).flatMap((v) => (v.dataBase64 ? [{ inlineData: { mimeType: geminiVideoType(v.mimeType), data: v.dataBase64 } }] : [])),
    ];
    if (m.content.trim()) parts.push({ text: m.content });
    for (const c of calls) {
      names.set(c.id, { name: c.name, wireId: c.id });
      parts.push({ functionCall: { id: c.id, name: c.name, args: args(c.arguments) } });
    }
    push(m.role === "assistant" ? "model" : "user", parts);
  }
  const body: Obj = { contents };
  if (system.length) body.systemInstruction = { parts: system };
  if (req.tools.length) body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }];
  const generationConfig: Obj = {};
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  // The route catalog establishes no thinking controls; Automatic leaves native defaults untouched.
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

  const parts: Obj[] = [];
  const calls: Call[] = [];
  const nativeCalls = new Map<string, Call>();
  const usage: Record<string, number> = {};
  let finish: string | undefined;
  for await (const value of postEvents(url, key, body, req.signal, fetchImpl)) {
    if (req.signal?.aborted) fail("aborted");
    const ev = obj(value);
    if (ev.error) {
      const code = obj(ev.error).code;
      fail("upstream stream error", typeof code === "number" && (code === 429 || code >= 500));
    }
    if (obj(ev.promptFeedback).blockReason) fail("request blocked by upstream");
    for (const [k, v] of Object.entries(obj(ev.usageMetadata))) if (typeof v === "number" && Number.isFinite(v) && v >= 0) usage[k] = v;
    const candidate = arr(ev.candidates).map(obj).find((c) => c.index === 0 || c.index === undefined);
    if (!candidate) continue;
    const incoming = arr(obj(candidate.content).parts).map(obj);
    if (finish && incoming.length) fail("content received after the terminal reason");
    for (const p of incoming) {
      // Parts are opaque replay metadata. Preserve each boundary and field, including
      // empty/signature-only parts; assemble tool events separately from this snapshot.
      parts.push(structuredClone(p));
      if (p.functionCall) {
        const f = obj(p.functionCall);
        if (typeof f.name !== "string" || !f.name) fail("function call is missing its name");
        if (f.args !== undefined && (f.args === null || typeof f.args !== "object" || Array.isArray(f.args))) fail("function arguments must be an object");
        const wireId = typeof f.id === "string" && f.id ? f.id : undefined;
        const previous = wireId ? nativeCalls.get(wireId) : undefined;
        if (previous) {
          // Repeated ids update Apollo's call arguments without rewriting native parts
          // or replacing a signature from an earlier part.
          if (previous.name !== f.name) fail("function identity changed during the stream");
          previous.arguments = JSON.stringify({ ...args(previous.arguments), ...obj(f.args) });
        } else {
          const call: Call = { id: wireId ?? `call_${randomUUID()}`, name: f.name as string, arguments: JSON.stringify(obj(f.args)), ...(wireId ? { wireId } : {}) };
          calls.push(call);
          if (wireId) nativeCalls.set(wireId, call);
        }
      } else if (typeof p.text === "string" && p.text) {
        yield { type: p.thought === true ? "reasoning" : "text", text: p.text };
      }
    }
    if (typeof candidate.finishReason === "string" && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") {
      if (finish && finish !== candidate.finishReason) fail("conflicting terminal reasons");
      finish = candidate.finishReason;
    }
  }
  if (req.signal?.aborted) fail("aborted");
  if (!finish) fail("stream ended without a terminal reason", true);
  if (finish !== "STOP" && finish !== "MAX_TOKENS") fail("generation did not finish successfully");
  const n = (k: string) => usage[k] ?? 0;
  const output = n("candidatesTokenCount") + n("thoughtsTokenCount");
  const input = usage.promptTokenCount ?? Math.max(0, n("totalTokenCount") - output);
  const u = Object.keys(usage).length ? { inputTokens: input, outputTokens: output, cacheReadTokens: n("cachedContentTokenCount") } : null;
  if (finish === "MAX_TOKENS") { yield { type: "done", finishReason: "length", usage: u }; return; }
  if (scope && calls.length) remember(`${scope}:${calls[0].id}`, { parts, calls, bytes: Buffer.byteLength(JSON.stringify({ parts, calls })) });
  for (const c of calls) {
    if (req.signal?.aborted) fail("aborted");
    yield { type: "tool_call", id: c.id, name: c.name, arguments: c.arguments };
  }
  if (req.signal?.aborted) fail("aborted");
  yield { type: "done", finishReason: calls.length ? "tool_calls" : "stop", usage: u };
}
