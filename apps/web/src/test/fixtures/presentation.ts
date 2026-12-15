import type { Item, ModelRequestItem, Thread, ThreadSnapshot, ToolCallItem, Turn } from "@apollo/protocol";

export const instant = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
export const presentationParent: Thread = {
  id: "parent", title: "Presentation", projectRoot: null, projectLabel: null, connectionId: "local",
  model: "codex/next", thinking: "low", mode: "normal", autonomy: "low", status: "idle",
  createdAt: instant(0), updatedAt: instant(60), usage: null,
};
export const presentationChild = (id: string, extra: Partial<Thread> = {}): Thread => ({
  ...presentationParent, id, title: id, parentThreadId: presentationParent.id, lineageKind: "subagent", depth: 1, ...extra,
});
export const presentationTurn = (threadId: string, extra: Partial<Turn> = {}): Turn => ({
  id: `${threadId}-turn`, threadId, index: 0, status: "completed", startedAt: instant(0), endedAt: instant(60), error: null, ...extra,
});
export const presentationTask = (id: string, extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
  id, kind: "tool_call", toolCallId: `call-${id}`, threadId: "parent", turnId: "parent-turn", createdAt: instant(1),
  name: "task", title: id, tier: "exec", status: "completed", input: { title: id, task: `Inspect ${id}` },
  content: [], locations: [], output: `Agent thread ${id} completed.\n## Result\n\nRecorded answer for ${id}.`,
  error: null, startedAt: instant(1), endedAt: instant(40), ...extra,
});
export const presentationRequest = (threadId: string): ModelRequestItem => ({
  id: `${threadId}-request`, kind: "model_request", threadId, turnId: `${threadId}-turn`, createdAt: instant(2),
  model: "claude/actual", thinking: "medium", autoEffort: "picked", startedAt: instant(2),
  firstTokenAt: instant(3), endedAt: instant(35), inputTokens: 100, outputTokens: 50,
  cacheReadTokens: null, toolCalls: 1, error: null,
});
export const presentationSnapshot = (thread: Thread, items: Item[], turns = [presentationTurn(thread.id)]): ThreadSnapshot => ({
  thread, items, turns, pendingApprovals: [], pendingQuestions: [], seq: 1,
});

export const presentationMarkdown = [
  "# Response title", "## Finding", "### Context", "#### Detail", "##### Note", "###### Footnote", "",
  "Readable **emphasis**, _italics_, ~~removed~~ and `inline(value)`.", "",
  "- First item", "  - Nested item", "    1. Ordered within nested", "- Second item", "",
  "- [x] Read the file", "- [ ] Inspect narrow layout", "",
  "> A quotation with **context**.", ">", "> Another paragraph.", "",
  "| Name | Elapsed |", "| :--- | ---: |", "| Agent | 12s |", "",
  "```ts", "const value = \"<script> & literal\";", "// Preserve exact code when copying", "return value;", "```", "",
  "[Document](/tmp/review.md)", "[Archive](/tmp/review.zip)", "[Website](https://example.com)", "",
  "---",
].join("\n");
