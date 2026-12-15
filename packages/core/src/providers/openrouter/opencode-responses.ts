import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { postEvents } from "./opencode-wire.js";

const rec = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string => typeof value === "string" ? value : "";
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

function failure(message: string, retryable = false): Error {
  return Object.assign(new Error(`OpenCode Responses: ${message}`), { retryable });
}

function input(req: ProviderRequest): Record<string, unknown>[] {
  return req.messages.flatMap((message): Record<string, unknown>[] => {
    if (message.role === "tool") {
      if (!message.toolCallId) throw failure("tool result is missing its call id");
      return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
    }
    const items: Record<string, unknown>[] = [];
    if (message.content || message.role !== "assistant" || !message.toolCalls?.length) {
      items.push({
        role: message.role,
        content: [
          { type: message.role === "assistant" ? "output_text" : "input_text", text: message.content },
          ...(message.role === "user" ? (message.images ?? []).map(image => ({
            type: "input_image", image_url: `data:${image.mimeType.toLowerCase()};base64,${image.dataBase64}`,
          })) : []),
        ],
      });
    }
    for (const call of message.toolCalls ?? []) {
      items.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
    }
    return items;
  });
}

interface Call {
  itemId: string;
  callId: string;
  name: string;
  arguments: string;
  status: string;
}

/**
 * A tool schema without root-level anyOf/oneOf/allOf: Responses APIs (OpenCode Go's Grok) answer HTTP 400
 * invalid_client_tool_schema for them. The tool's own handler still checks its input, so nothing is lost.
 */
export function rootObjectSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (!("anyOf" in schema) && !("oneOf" in schema) && !("allOf" in schema)) return schema;
  const { anyOf: _anyOf, oneOf: _oneOf, allOf: _allOf, ...rest } = schema;
  return { type: "object", ...rest };
}

/** Stateless Responses transport. Calls remain private until an explicit successful terminal event. */
export async function* streamResponses(
  req: ProviderRequest, url: string, key: string, fetchImpl: typeof fetch,
): AsyncGenerator<ProviderEvent> {
  req.signal?.throwIfAborted();
  const body: Record<string, unknown> = {
    model: req.model, stream: true, store: false, input: input(req),
    ...(req.tools.length ? { tools: req.tools.map(tool => ({
      type: "function", name: tool.name, description: tool.description, parameters: rootObjectSchema(tool.inputSchema),
    })) } : {}),
    ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.reasoningEffort !== undefined ? { reasoning: { effort: req.reasoningEffort } } : {}),
  };
  const calls: Call[] = [];
  const byItem = new Map<string, Call>();
  const byIndex = new Map<number, Call>();
  const byCall = new Map<string, Call>();
  // Item ids and output indices identify the same text across deltas and snapshots.
  const textsByItem = new Map<string, Map<string, string>>();
  const textsByIndex = new Map<number, Map<string, string>>();
  const textPartsFor = (event: Record<string, unknown>): Map<string, string> => {
    const itemId = str(rec(event.item).id) || str(event.item_id);
    const index = typeof event.output_index === "number" ? event.output_index : undefined;
    const byId = itemId ? textsByItem.get(itemId) : undefined;
    const byOutput = index === undefined ? undefined : textsByIndex.get(index);
    if (byId && byOutput && byId !== byOutput) throw failure("conflicting text item identity");
    const parts = byId ?? byOutput ?? new Map<string, string>();
    if (itemId) textsByItem.set(itemId, parts);
    if (index !== undefined) textsByIndex.set(index, parts);
    // Preserve the existing fallback for streams that omit both identities.
    if (!itemId && index === undefined) {
      const fallback = textsByItem.get("") ?? parts;
      textsByItem.set("", fallback);
      return fallback;
    }
    return parts;
  };
  const clean = (value: unknown): string => {
    let text = str(value);
    if (key) text = text.replaceAll(key, "[redacted]");
    return text.replace(/(?:data:[\w.+-]+\/[\w.+-]+;base64,)?[A-Za-z0-9+/]{200,}={0,2}/g, "[base64 omitted]").slice(0, 2000);
  };
  const callFor = (event: Record<string, unknown>, item = rec(event.item)): Call => {
    const itemId = str(item.id) || str(event.item_id);
    const callId = str(item.call_id);
    const index = typeof event.output_index === "number" ? event.output_index : undefined;
    const matches = [itemId ? byItem.get(itemId) : undefined, callId ? byCall.get(callId) : undefined,
      index === undefined ? undefined : byIndex.get(index)].filter((value): value is Call => !!value);
    let call = matches[0];
    if (matches.some(value => value !== call)) throw failure("conflicting tool call identity");
    if (!call) {
      call = { itemId: "", callId: "", name: "", arguments: "", status: "" };
      calls.push(call);
    }
    if (itemId) {
      if (call.itemId && call.itemId !== itemId) throw failure("tool item id changed");
      call.itemId = itemId;
      byItem.set(itemId, call);
    }
    if (callId) {
      if (call.callId && call.callId !== callId) throw failure("tool call id changed");
      call.callId = callId;
      byCall.set(callId, call);
    }
    if (index !== undefined) byIndex.set(index, call);
    const name = str(item.name);
    if (name) {
      if (call.name && call.name !== name) throw failure("tool name changed");
      call.name = name;
    }
    if (typeof item.arguments === "string") call.arguments = item.arguments;
    if (typeof item.status === "string") call.status = item.status;
    return call;
  };
  const textEvent = (event: Record<string, unknown>, kind: "text" | "reasoning", snapshot = false): ProviderEvent | null => {
    const index = event.content_index ?? event.summary_index ?? 0;
    const id = `${kind}:${index}`;
    const parts = textPartsFor(event);
    const value = str(snapshot ? event.text : event.delta);
    const previous = parts.get(id) ?? "";
    // A repeated or older snapshot must not reset the emitted prefix.
    if (snapshot && !value.startsWith(previous)) return null;
    const delta = snapshot ? value.slice(previous.length) : value;
    parts.set(id, snapshot ? value : previous + value);
    return delta ? { type: kind, text: delta } : null;
  };
  function* textSnapshots(event: Record<string, unknown>): Generator<ProviderEvent> {
    const item = rec(event.item);
    const reasoning = item.type === "reasoning";
    if (item.type !== "message" && !reasoning) return;
    for (const [index, value] of list(reasoning ? item.summary : item.content).entries()) {
      const part = rec(value);
      if (part.type !== (reasoning ? "summary_text" : "output_text")) continue;
      const next = textEvent({
        ...event, content_index: index, text: part.text,
      }, reasoning ? "reasoning" : "text", true);
      if (next) yield next;
    }
  }

  for await (const raw of postEvents(url, key, body, req.signal, fetchImpl)) {
    req.signal?.throwIfAborted();
    const event = rec(raw);
    const type = str(event.type);
    if (type === "error" || type === "response.failed" || event.error) {
      const error = rec(event.error ?? rec(event.response).error);
      throw failure(clean(error.message ?? event.message) || "upstream response failed");
    }
    if (type === "response.output_text.delta" || type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      const next = textEvent(event, type === "response.output_text.delta" ? "text" : "reasoning");
      if (next) yield next;
    } else if (type === "response.output_text.done" || type === "response.reasoning_summary_text.done" || type === "response.reasoning_text.done") {
      const next = textEvent(event, type === "response.output_text.done" ? "text" : "reasoning", true);
      if (next) yield next;
    } else if (type === "response.output_item.added" || type === "response.output_item.done") {
      if (rec(event.item).type === "function_call") callFor(event);
      else {
        textPartsFor(event);
        if (type === "response.output_item.done") yield* textSnapshots(event);
      }
    } else if (type === "response.function_call_arguments.delta") {
      callFor(event).arguments += str(event.delta);
    } else if (type === "response.function_call_arguments.done") {
      const call = callFor(event);
      if (typeof event.arguments === "string") call.arguments = event.arguments;
    } else if (type === "response.completed" || type === "response.incomplete") {
      const response = rec(event.response);
      const status = str(response.status);
      const incomplete = type === "response.incomplete" || status === "incomplete";
      if (status !== "completed" && status !== "incomplete") throw failure("response did not complete successfully");
      const usage = response.usage ? {
        inputTokens: count(rec(response.usage).input_tokens),
        outputTokens: count(rec(response.usage).output_tokens),
        cacheReadTokens: count(rec(rec(response.usage).input_tokens_details).cached_tokens),
      } : null;
      if (incomplete) {
        // A token limit is a known terminal result, but its partial calls must never run.
        if (rec(response.incomplete_details).reason !== "max_output_tokens") throw failure("response incomplete");
        yield { type: "done", finishReason: "length", usage };
        return;
      }
      for (const [output_index, value] of list(response.output).entries()) {
        const item = rec(value);
        if (item.type === "function_call") callFor({ output_index }, item);
        else yield* textSnapshots({ output_index, item });
      }
      // Validate every call before releasing any of them.
      for (const call of calls) {
        if (!call.callId || !call.name || (call.status && call.status !== "completed")) {
          throw failure("response contained an incomplete tool call");
        }
        try {
          const args: unknown = JSON.parse(call.arguments);
          if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error();
        } catch {
          throw failure("response contained invalid tool arguments");
        }
      }
      for (const call of calls) {
        req.signal?.throwIfAborted();
        yield { type: "tool_call", id: call.callId, name: call.name, arguments: call.arguments };
      }
      req.signal?.throwIfAborted();
      yield { type: "done", finishReason: calls.length ? "tool_calls" : "stop", usage };
      return;
    }
  }
  req.signal?.throwIfAborted();
  throw failure("stream ended before a terminal response", true);
}
