import type { ProviderEvent, ProviderMessage, ProviderRequest } from "@apollo/plugin-sdk";
import { postEvents } from "./opencode-wire.js";

type Obj = Record<string, unknown>;
type Turn = { role: "user" | "assistant"; content: Obj[] };
const obj = (v: unknown): Obj => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
const fail = (message: string, retryable = false): never => { throw Object.assign(new Error(`OpenCode Messages: ${message}`), { retryable }); };

function input(json: string): Obj {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return fail("invalid tool arguments"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("tool arguments must be an object");
  return value as Obj;
}

function images(m: ProviderMessage): Obj[] {
  return (m.images ?? []).map((i) => ({
    type: "image", source: { type: "base64", media_type: i.mimeType.toLowerCase(), data: i.dataBase64 },
  }));
}

/** Adjacent user/tool turns coalesce; Messages requires tool results before ordinary user parts. */
function turns(messages: ProviderMessage[]): { system: string; messages: Turn[] } {
  const system: string[] = [];
  const out: Turn[] = [];
  for (const m of messages) {
    if (m.role === "system") { if (m.content.trim()) system.push(m.content); continue; }
    const parts: Obj[] = [];
    if (m.role === "tool") {
      if (!m.toolCallId) fail("tool result is missing its call id");
      const content = [...(m.content.trim() ? [{ type: "text", text: m.content }] : []), ...images(m)];
      parts.push({ type: "tool_result", tool_use_id: m.toolCallId, ...(content.length ? { content } : {}) });
    } else {
      parts.push(...images(m));
      if (m.content.trim()) parts.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) parts.push({ type: "tool_use", id: c.id, name: c.name, input: input(c.arguments) });
    }
    if (!parts.length) continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const last = out.at(-1);
    if (last?.role !== role) out.push({ role, content: parts });
    else if (m.role === "tool") {
      const at = last.content.findIndex((p) => p.type !== "tool_result");
      last.content.splice(at < 0 ? last.content.length : at, 0, ...parts);
    } else last.content.push(...parts);
  }
  return { system: system.join("\n\n"), messages: out };
}

/** Native Messages events; tools commit only after message_stop and a successful tool_use stop reason. */
export async function* streamMessages(req: ProviderRequest, url: string, key: string, fetchImpl: typeof fetch): AsyncGenerator<ProviderEvent> {
  if (req.signal?.aborted) fail("aborted");
  const mapped = turns(req.messages);
  const body: Obj = { model: req.model, messages: mapped.messages, stream: true, max_tokens: req.maxTokens ?? 8192 };
  if (mapped.system) body.system = mapped.system;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.tools.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  // No thinking/effort fields: this transport has no catalog evidence of support.
  const blocks = new Map<number, { type: string; closed: boolean; id: string; name: string; json: string; initial: Obj }>();
  const usage: Record<string, number> = {};
  const addUsage = (v: unknown) => {
    for (const [k, n] of Object.entries(obj(v))) if (typeof n === "number" && Number.isFinite(n) && n >= 0) usage[k] = n;
  };
  let started = false;
  let stopped = false;
  let reason: string | undefined;
  for await (const value of postEvents(url, key, body, req.signal, fetchImpl, { "anthropic-version": "2023-06-01" })) {
    if (req.signal?.aborted) fail("aborted");
    const ev = obj(value);
    if (ev.type === "error" || ev.error) {
      const type = obj(ev.error).type;
      fail("upstream stream error", typeof type === "string" && /overloaded|api_error|rate_limit|timeout/.test(type));
    }
    if (stopped) fail("events received after message_stop");
    switch (ev.type) {
      case "message_start":
        if (started) fail("duplicate message_start");
        started = true;
        addUsage(obj(ev.message).usage);
        break;
      case "content_block_start": {
        if (!started || typeof ev.index !== "number" || blocks.has(ev.index)) fail("invalid content block start");
        const p = obj(ev.content_block);
        if (typeof p.type !== "string") fail("missing content block type");
        const type = p.type as string;
        if (type === "server_tool_use") fail("server tools are unavailable");
        if (type === "tool_use" && p.input !== undefined && (p.input === null || typeof p.input !== "object" || Array.isArray(p.input))) fail("tool arguments must be an object");
        blocks.set(ev.index as number, { type, closed: false, id: typeof p.id === "string" ? p.id : "", name: typeof p.name === "string" ? p.name : "", json: "", initial: obj(p.input) });
        if (type === "text" && typeof p.text === "string" && p.text) yield { type: "text", text: p.text };
        if (type === "thinking" && typeof p.thinking === "string" && p.thinking) yield { type: "reasoning", text: p.thinking };
        break;
      }
      case "content_block_delta": {
        const b = blocks.get(ev.index as number);
        if (!b || b.closed) fail("delta for an inactive content block");
        const d = obj(ev.delta);
        if (d.type === "text_delta" && typeof d.text === "string") {
          if (b!.type !== "text") fail("text delta on a non-text block");
          if (d.text) yield { type: "text", text: d.text };
        } else if (d.type === "thinking_delta" && typeof d.thinking === "string") {
          if (b!.type !== "thinking") fail("thinking delta on a non-thinking block");
          if (d.thinking) yield { type: "reasoning", text: d.thinking };
        }
        else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
          if (b!.type !== "tool_use") fail("tool arguments on a non-tool block");
          b!.json += d.partial_json;
        }
        break;
      }
      case "content_block_stop": {
        const b = blocks.get(ev.index as number);
        if (!b || b.closed) fail("stop for an inactive content block");
        b!.closed = true;
        break;
      }
      case "message_delta":
        if (typeof obj(ev.delta).stop_reason === "string") {
          const next = obj(ev.delta).stop_reason as string;
          if (reason && next !== reason) fail("conflicting terminal reasons");
          reason = next;
        }
        addUsage(ev.usage);
        break;
      case "message_stop":
        stopped = true;
        break;
    }
  }
  if (req.signal?.aborted) fail("aborted");
  if (!started || !stopped || !reason) fail("stream ended before a complete message_stop", true);
  if ([...blocks.values()].some((b) => !b.closed)) fail("stream ended with an incomplete content block", true);
  const u = "input_tokens" in usage || "output_tokens" in usage ? {
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0, cacheReadTokens: usage.cache_read_input_tokens ?? 0,
  } : null;
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") {
    yield { type: "done", finishReason: "length", usage: u };
    return;
  }
  if (!["end_turn", "stop_sequence", "tool_use"].includes(reason!)) fail("generation did not finish successfully");
  const ids = new Set<string>();
  const calls = [...blocks.values()].filter((b) => b.type === "tool_use").map((b) => {
    if (!b.id || !b.name) fail("tool call is missing its identity");
    if (ids.has(b.id)) fail("duplicate tool call id");
    ids.add(b.id);
    const args = b.json ? input(b.json) : b.initial;
    return { type: "tool_call" as const, id: b.id, name: b.name, arguments: JSON.stringify(args) };
  });
  if ((reason === "tool_use") !== (calls.length > 0)) fail("tool calls do not match the terminal reason");
  for (const c of calls) { if (req.signal?.aborted) fail("aborted"); yield c; }
  if (req.signal?.aborted) fail("aborted");
  yield { type: "done", finishReason: calls.length ? "tool_calls" : "stop", usage: u };
}
