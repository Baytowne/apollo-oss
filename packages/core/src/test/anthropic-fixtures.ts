import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";

const ALL = ["low", "medium", "high", "xhigh", "max"];

/** A `capabilities` object in the shape GET /v1/models returns. */
function caps(adaptive: boolean, disabled: boolean, efforts: string[]) {
  const effort: Record<string, unknown> = { supported: efforts.length > 0 };
  for (const e of ALL) effort[e] = { supported: efforts.includes(e) };
  return {
    effort,
    image_input: { supported: true },
    thinking: { supported: true, types: { adaptive: { supported: adaptive }, disabled: { supported: disabled }, enabled: { supported: !adaptive } } },
  };
}

const model = (id: string, window: number | null, maxTokens: number | null, capabilities: unknown) => ({
  type: "model",
  id,
  display_name: id,
  created_at: "2026-07-24T00:00:00Z",
  lifecycle: "active",
  max_input_tokens: window,
  max_tokens: maxTokens,
  capabilities,
});

export const CATALOG = {
  data: [
    model("claude-opus-5-5", 1_000_000, 128_000, caps(true, false, ALL)),
    model("claude-haiku-5-5", 1_000_000, 128_000, caps(true, true, ALL)),
    model("claude-opus-4-5-20251101", 200_000, 64_000, caps(false, true, ["low", "medium", "high"])),
    model("claude-haiku-4-5-20251001", 200_000, 64_000, caps(false, true, [])),
    model("claude-unreported", null, null, null),
  ],
  first_id: "claude-opus-5-5",
  last_id: "claude-unreported",
  has_more: false,
};

/** One tool round: summarized thinking, text, two tool calls (one with split JSON), cumulative usage. */
export const TOOL_ROUND = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus-5-5",
      stop_reason: null,
      usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Check the file." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCgIYAhIM" } },
  { type: "content_block_stop", index: 0 },
  { type: "ping" },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "it." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_01", name: "read_file", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"pa' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'th":"a.ts"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_02", name: "list_dir", input: {} } },
  { type: "content_block_stop", index: 3 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 42, input_tokens: null } },
  { type: "message_stop" },
];

export const TOOL_ROUND_EVENTS: ProviderEvent[] = [
  { type: "reasoning", text: "Check the file." },
  { type: "text", text: "Reading " },
  { type: "text", text: "it." },
  { type: "tool_call", id: "toolu_01", name: "read_file", arguments: '{"path":"a.ts"}' },
  { type: "tool_call", id: "toolu_02", name: "list_dir", arguments: "{}" },
  { type: "done", finishReason: "tool_calls", usage: { inputTokens: 100, outputTokens: 42, cacheReadTokens: 70 } },
];

/** A plain answer ending with `stop_reason`. */
export function answer(text: string, stopReason = "end_turn"): unknown[] {
  return [
    { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", content: [], usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

/** Server-sent events exactly as the Messages API frames them. */
export function sse(events: unknown[]): string {
  return events.map((e) => `event: ${typeof e === "object" && e !== null && "type" in e ? String(e.type) : "unknown"}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A refusal before any output, as the Messages API streams it. */
export const REFUSAL = [
  { type: "message_start", message: { id: "msg_3", type: "message", role: "assistant", content: [], usage: { input_tokens: 412, output_tokens: 0 } } },
  {
    type: "message_delta",
    delta: { stop_reason: "refusal", stop_sequence: null, stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable cyber harm." } },
    usage: { output_tokens: 0 },
  },
  { type: "message_stop" },
];

export function req(extra: Partial<ProviderRequest> = {}): ProviderRequest {
  return { model: "anthropic/claude-opus-5-5", messages: [{ role: "user", content: "hi" }], tools: [], ...extra };
}

export async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
