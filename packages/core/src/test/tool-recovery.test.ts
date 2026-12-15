import assert from "node:assert/strict";
import { test } from "node:test";
import type { Thread, ToolCallItem } from "@apollo/protocol";
import { toProviderMessages } from "../agent.js";
import { Store } from "../store.js";
import { reconcileInterruptedTools, TOOL_INTERRUPTED_ERROR, TOOL_NOT_RUN_ERROR } from "../tool-recovery.js";

const at = new Date().toISOString();
function setup() {
  const store = new Store(":memory:");
  const thread: Thread = { id: "t", title: "t", projectRoot: null, projectLabel: null, connectionId: "local", model: "fake/one", mode: "normal", autonomy: "high", status: "running", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  store.appendEvent({ type: "turn/started", turn: { id: "turn", threadId: "t", index: 0, status: "running", startedAt: at, endedAt: null, error: null } });
  store.appendEvent({ type: "item/completed", item: { id: "u", threadId: "t", turnId: "turn", createdAt: at, kind: "user_message", text: "deploy" } });
  const call = (id: string, patch: Partial<ToolCallItem> = {}): ToolCallItem => ({
    id, threadId: "t", turnId: "turn", createdAt: at, kind: "tool_call", toolCallId: `call_${id}`, name: "bash", title: "bash", tier: "exec",
    status: "pending", input: { command: id }, content: [], locations: [], output: null, error: null, startedAt: null, endedAt: null, ...patch,
  });
  return { store, call };
}
const tools = (store: Store) => Object.fromEntries(store.items("t").flatMap(it => it.kind === "tool_call" ? [[it.id, it]] : [])) as Record<string, ToolCallItem>;

test("restart closes running calls as interrupted with partial output, unstarted calls as not run, and leaves finished ones", () => {
  const { store, call } = setup();
  store.appendEvent({ type: "item/started", item: call("running") });
  store.appendEvent({ type: "item/delta", threadId: "t", itemId: "running", delta: { type: "tool_status", status: "in_progress" } });
  store.appendEvent({ type: "item/delta", threadId: "t", itemId: "running", delta: { type: "tool_content", content: { type: "terminal", command: "deploy.sh", output: "uploaded 3/5", exitCode: null } } });
  store.appendEvent({ type: "item/started", item: call("waiting") });
  store.appendEvent({ type: "item/started", item: call("done") });
  store.appendEvent({ type: "item/completed", item: call("done", { status: "completed", output: "fine", endedAt: at }) });

  assert.equal(reconcileInterruptedTools(store, "the Apollo core restarted"), 2);
  const after = tools(store);
  assert.deepEqual([after.running.status, after.running.error], ["failed", TOOL_INTERRUPTED_ERROR]);
  assert.match(after.running.output!, /^Interrupted: the Apollo core restarted while this bash call was running, so its outcome is unknown\./);
  assert.match(after.running.output!, /Apollo does not retry it\. Check the actual state/);
  assert.match(after.running.output!, /Output recorded before the interruption:\n\$ deploy\.sh\nuploaded 3\/5/);
  assert.deepEqual(after.running.content, [{ type: "terminal", command: "deploy.sh", output: "uploaded 3/5", exitCode: null }], "partial content is preserved");
  assert.ok(after.running.endedAt);
  assert.deepEqual([after.waiting.status, after.waiting.error], ["failed", TOOL_NOT_RUN_ERROR]);
  assert.match(after.waiting.output!, /Nothing was executed/);
  assert.deepEqual([after.done.status, after.done.output], ["completed", "fine"]);

  // The model reads the explicit outcome, never "(no output)", and nothing is re-run: a second pass is a no-op.
  const messages = toProviderMessages(store.items("t"), undefined, null, [], []);
  const results = messages.filter(m => m.role === "tool").map(m => m.content);
  assert.ok(results.some(r => r.startsWith("Interrupted:")) && results.some(r => r.startsWith("Not run:")));
  assert.ok(!results.includes("(no output)"));
  assert.equal(reconcileInterruptedTools(store, "the Apollo core restarted"), 0);
  store.close();
});
