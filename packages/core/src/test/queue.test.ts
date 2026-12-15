import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Item, Thread } from "@apollo/protocol";
import { Agent, toProviderMessages } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";

const INTERJECTION = "<system-notice>\nUser interjection during work: priority; supersedes the prior instructions it conflicts with, and refines the rest. Preserve the active objective, its other constraints and completed work unless the owner cancels or replaces it. Answer status questions briefly, then continue authorized work.\n</system-notice>\n";

/** Fake provider: a "hang" message waits until `release()` (or an abort), "fail" errors, anything else gets one reply. */
function setup() {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  let gate = Promise.withResolvers<void>();
  const hanging: (() => void)[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req): AsyncGenerator<ProviderEvent> {
        requests.push(structuredClone({ ...req, signal: undefined }));
        const user = req.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
        if (user === "hang") {
          const g = gate;
          hanging.forEach((f) => f());
          await Promise.race([g.promise, once(req.signal!, "abort")]);
          if (req.signal!.aborted) return;
        }
        if (user === "fail") return yield { type: "error", message: "boom", retryable: false };
        yield { type: "text", text: `reply to ${user}` };
        yield { type: "done", finishReason: "stop", usage: null };
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async () => null,
    listDir: async () => [],
    home: async () => "/home/u",
  };
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const thread: Thread = {
    id: "th1",
    title: "t",
    projectRoot: null,
    projectLabel: null,
    connectionId: "c1",
    model: "fake/test",
    mode: "normal",
    autonomy: "low",
    status: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  return {
    store,
    agent,
    requests,
    /** Resolves once a "hang" request is streaming. */
    streaming: () => new Promise<void>((r) => hanging.splice(0, hanging.length, r)),
    release() {
      gate.resolve();
      gate = Promise.withResolvers<void>();
    },
    queue: () => (store.getThread("th1")?.queue ?? []).map((q) => q.text),
    users: () => store.snapshot("th1").items.filter((i): i is Extract<Item, { kind: "user_message" }> => i.kind === "user_message"),
  };
}

test("queue/add starts an idle thread at once, queues on a busy one, and a completed turn runs the queue in order", async () => {
  const t = setup();
  const updates: Thread[] = [];
  t.store.onEvent((env) => void (env.event.type === "thread/updated" && updates.push(env.event.thread)));
  const streaming = t.streaming();
  const first = t.agent.queue.add("th1", "hang");
  assert.equal(first.queued, null);
  assert.equal(typeof first.turnId, "string");
  await streaming;

  const a = t.agent.queue.add("th1", "second");
  const b = t.agent.queue.add("th1", "third");
  assert.equal(a.turnId, null);
  assert.equal(a.queued?.text, "second");
  assert.deepEqual(t.queue(), ["second", "third"]);
  assert.deepEqual(updates.at(-1)?.queue?.map((q) => q.id), [a.queued?.id, b.queued?.id], "every client sees the queue");
  assert.throws(() => t.agent.queue.add("th1", "x", ["att"]), (e: RpcError) => e.code === "invalid_params", "attachments validated like a prompt");

  t.release();
  await t.agent.whenIdle("th1");
  const snap = t.store.snapshot("th1");
  assert.deepEqual(snap.turns.map((x) => x.status), ["completed", "completed", "completed"]);
  assert.deepEqual(t.users().map((u) => [u.text, u.turnId, u.steered]), [
    ["hang", snap.turns[0].id, undefined],
    ["second", snap.turns[1].id, undefined],
    ["third", snap.turns[2].id, undefined],
  ]);
  assert.deepEqual(t.queue(), []);
  assert.equal(t.requests.at(-1)?.messages.at(-1)?.content, "third", "a queued message is a plain prompt");
  t.store.close();
});

test("an aborted or failed turn leaves the queue for the owner", async () => {
  const t = setup();
  let streaming = t.streaming();
  t.agent.prompt("th1", "hang");
  await streaming;
  t.agent.queue.add("th1", "later");
  t.agent.abort("th1");
  await t.agent.whenIdle("th1");
  assert.deepEqual(t.store.snapshot("th1").turns.map((x) => x.status), ["aborted"]);
  assert.deepEqual(t.queue(), ["later"]);

  t.agent.prompt("th1", "fail");
  t.agent.queue.add("th1", "still later");
  await t.agent.whenIdle("th1");
  assert.deepEqual(t.store.snapshot("th1").turns.map((x) => x.status), ["aborted", "error"]);
  assert.deepEqual(t.queue(), ["later", "still later"]);

  // Deleting a busy thread never starts its queue.
  streaming = t.streaming();
  t.agent.prompt("th1", "hang");
  await streaming;
  const requests = t.requests.length;
  t.agent.onDelete(t.store.requireThread("th1"));
  t.store.appendEvent({ type: "thread/deleted", threadId: "th1" });
  await t.agent.whenIdle("th1");
  t.release();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.requests.length, requests);
  assert.equal(t.store.getThread("th1"), null);
  t.store.close();
});

test("queue/remove drops one message; an unknown id is not_found", async () => {
  const t = setup();
  const streaming = t.streaming();
  t.agent.prompt("th1", "hang");
  await streaming;
  const a = t.agent.queue.add("th1", "keep").queued!;
  const b = t.agent.queue.add("th1", "drop").queued!;
  t.agent.queue.remove("th1", b.id);
  assert.deepEqual(t.queue(), ["keep"]);
  assert.throws(() => t.agent.queue.remove("th1", b.id), (e: RpcError) => e.code === "not_found");
  t.agent.queue.remove("th1", a.id);
  t.release();
  await t.agent.whenIdle("th1");
  assert.equal(t.store.snapshot("th1").turns.length, 1, "nothing left to run");
  t.store.close();
});

test("queue/steer moves a queued message into the running turn as a flagged interjection, or starts the next turn when idle", async () => {
  const t = setup();
  const streaming = t.streaming();
  const turnId = t.agent.prompt("th1", "hang");
  await streaming;
  const q = t.agent.queue.add("th1", "use tabs").queued!;
  t.agent.queue.add("th1", "after");
  const itemId = await t.agent.queue.steer("th1", q.id);
  assert.deepEqual(t.queue(), ["after"]);
  const steered = t.users().find((u) => u.id === itemId);
  assert.equal(steered?.turnId, turnId);
  assert.equal(steered?.steered, true);
  await assert.rejects(t.agent.queue.steer("th1", q.id), (e: RpcError) => e.code === "not_found");

  // The steer interrupts the hanging request; the retry carries it wrapped as an interjection.
  await t.agent.whenIdle("th1");
  const retry = t.requests[1].messages.slice(1);
  assert.deepEqual(retry.map((m) => m.content), ["hang", `${INTERJECTION}use tabs`]);
  assert.deepEqual(t.store.snapshot("th1").turns.map((x) => x.status), ["completed", "completed"], "then the queue ran");

  // Idle: the steer starts its own turn as a plain prompt.
  const streaming2 = t.streaming();
  t.agent.prompt("th1", "hang");
  await streaming2;
  const idle = t.agent.queue.add("th1", "idle steer").queued!;
  t.agent.abort("th1");
  await t.agent.whenIdle("th1");
  assert.deepEqual(t.queue(), ["idle steer"]);
  const id = await t.agent.queue.steer("th1", idle.id);
  await t.agent.whenIdle("th1");
  const user = t.users().find((u) => u.id === id);
  assert.equal(user?.steered, undefined);
  assert.equal(user?.turnId, t.store.snapshot("th1").turns.at(-1)?.id);
  assert.deepEqual(t.queue(), []);
  t.store.close();
});

test("toProviderMessages wraps only steered user messages in the interjection notice", () => {
  const base = { threadId: "th1", turnId: "t1", createdAt: new Date(0).toISOString() };
  const items: Item[] = [
    { ...base, id: "u1", kind: "user_message", text: "build it" },
    { ...base, id: "a1", kind: "assistant_message", text: "on it", complete: true },
    { ...base, id: "u2", kind: "user_message", text: "skip tests", steered: true },
  ];
  assert.deepEqual(
    toProviderMessages(items).map((m) => [m.role, m.content]),
    [
      ["user", "build it"],
      ["assistant", "on it"],
      ["user", `${INTERJECTION}skip tests`],
    ],
  );
});
