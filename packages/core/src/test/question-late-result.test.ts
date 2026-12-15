import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner } from "@apollo/plugin-sdk";
import type { ApolloEvent, Thread } from "@apollo/protocol";
import { Agent, ASK_USER_TOOL, LATE_RESULT_MAX, lateResultsNote } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

// Incident (Harness Edits, codex/gpt-6-astra): ask_user ran inside a Codex code-mode cell. The cell yielded, the model
// wrote "approve SSH in the question card" and its Codex turn ended. The owner then answered: the answer was recorded on
// the card and the tool call, but the provider stream had already ended, so the model never received it, and the turn
// ended without another request. These tests pin the repair: a late in-stream result goes back to the model.

type Script = (req: ProviderRequest, call: number) => AsyncIterable<ProviderEvent>;

const done = (): ProviderEvent => ({ type: "done", finishReason: "stop", usage: null });
const ASK = { question: "May I use SSH to the Windows PC?", options: ["Use SSH", "I'll switch this chat"] };
const OWN = "i shouldnt have to switch a chat's device; use my windows pc";

function setup(script: Script, opts: { approvalTimeoutMs?: number } = {}) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const delivered: [string, ProviderToolResult][] = [];
  const waiting = new Map<string, (r: ProviderToolResult) => void>();
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* script(req, requests.length - 1);
      },
      // Like Codex and Claude Code: an answer for a call nobody waits on any more goes nowhere.
      toolResult: async (id, result) => {
        delivered.push([id, result]);
        waiting.get(id)?.(result);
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
  const agent = new Agent({ store, plugins, runnerFor: () => runner, approvalTimeoutMs: opts.approvalTimeoutMs });
  const thread: Thread = {
    id: "th1",
    title: "t",
    projectRoot: "/home/u/proj",
    projectLabel: "proj",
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
  const wait = (id: string) => {
    const answer = Promise.withResolvers<ProviderToolResult>();
    waiting.set(id, answer.resolve);
    return answer.promise;
  };
  return { store, agent, requests, delivered, wait };
}

function next<T extends ApolloEvent["type"]>(store: Store, type: T): Promise<Extract<ApolloEvent, { type: T }>> {
  const { promise, resolve } = Promise.withResolvers<Extract<ApolloEvent, { type: T }>>();
  const off = store.onEvent((env) => {
    if (env.event.type !== type) return;
    off();
    resolve(env.event as Extract<ApolloEvent, { type: T }>);
  });
  return promise;
}

/** The thread's open questions; the core's snapshot always lists them, even when there are none. */
function pendingQuestions(store: Store) {
  const pending = store.snapshot("th1").pendingQuestions;
  assert.ok(pending, "the snapshot lists pending questions");
  return pending;
}

/** Answers the open question once its card exists (the core asks a beat after it reads the `tool_request`). */
async function answerOpen(store: Store, agent: Agent, answer: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const open = pendingQuestions(store).at(-1);
    if (open) return agent.resolveQuestion("th1", open.requestId, answer);
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("no question was asked");
}

/** Resolves once the question is open and the stream has ended, so whatever happens next happens after the stream. */
async function openAfterEnd(store: Store, ended: Promise<void>): Promise<string> {
  await ended;
  for (let i = 0; i < 500; i++) {
    const open = pendingQuestions(store).at(-1);
    if (open) return open.requestId;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("no question was asked");
}

const answeredEvents = (store: Store) => store.replay(0, "th1").events.filter((e) => e.event.type === "question/answered").map((e) => e.event);
const lateNotices = (store: Store) => store.items("th1").filter((i) => i.kind === "notice" && /arrived after its reply ended/.test(i.text));

test("an ask_user answer given after the provider's stream ended reaches the model in a follow-up request", { timeout: 5000 }, async () => {
  const ended = Promise.withResolvers<void>();
  const { store, agent, requests, delivered } = setup(async function* (_req, n) {
    if (n > 0) {
      yield { type: "text", text: "Using the Windows PC, as you said." };
      yield done();
      return;
    }
    try {
      // Code mode: the cell's call is pending, the cell yields, and the model ends its turn without the answer.
      yield { type: "tool_request", id: "cx_cell", name: "ask_user", arguments: JSON.stringify(ASK) };
      yield { type: "text", text: "One permission is needed: approve SSH in the question card." };
      yield done();
    } finally {
      ended.resolve();
    }
  });
  const asked = next(store, "question/requested");
  agent.prompt("th1", "orchestrate that");
  const { request } = await asked;
  await ended.promise;
  assert.deepEqual(pendingQuestions(store).map((q) => q.requestId), [request.requestId], "the card stays open after the stream ends");
  agent.resolveQuestion("th1", request.requestId, OWN);
  await agent.whenIdle("th1");

  assert.equal(requests.length, 2, "the late answer gets a follow-up request instead of ending the turn");
  const note = requests[1].messages.at(-1)!;
  assert.equal(note.role, "user");
  assert.ok(note.content.includes(OWN), "the note quotes the answer: a provider that keeps its own thread sends only trailing user messages");
  assert.match(note.content, /do not say they are still pending/);
  assert.match(note.content, /owner's answer to the question you asked\. The question is closed/);
  assert.match(note.content, /<late_tool_result name="ask_user">/);
  const replayed = requests[1].messages.find((m) => m.role === "tool" && m.toolCallId === "cx_cell");
  assert.equal(replayed?.content, OWN, "the replayed tool message carries the same answer");

  const snap = store.snapshot("th1");
  assert.equal(snap.turns.length, 1);
  assert.equal(snap.turns[0].status, "completed");
  assert.deepEqual(snap.pendingQuestions, []);
  assert.equal(snap.items.filter((i) => i.kind === "question_request").length, 1, "nothing asked again");
  assert.deepEqual(answeredEvents(store).map((e) => e.type === "question/answered" && e.answer), [OWN], "answered exactly once");
  const tool = snap.items.find((i) => i.kind === "tool_call" && i.toolCallId === "cx_cell");
  assert.deepEqual(tool?.kind === "tool_call" && [tool.status, tool.output], ["completed", OWN]);
  assert.equal(lateNotices(store).length, 1);
  const reply = snap.items.findLast((i) => i.kind === "assistant_message");
  assert.equal(reply?.kind === "assistant_message" && reply.text, "Using the Windows PC, as you said.");
  // The provider was still offered the result; it simply had no call waiting for it.
  assert.deepEqual(delivered.map(([id]) => id), ["cx_cell"]);
  store.close();
});

test("an ask_user answer the open stream receives is not handed over a second time", { timeout: 5000 }, async () => {
  const { store, agent, requests, wait } = setup(async function* () {
    const answer = wait("cx_cell");
    yield { type: "tool_request", id: "cx_cell", name: "ask_user", arguments: JSON.stringify(ASK) };
    yield { type: "text", text: `Got: ${(await answer).output}` };
    yield done();
  });
  const asked = next(store, "question/requested");
  agent.prompt("th1", "orchestrate that");
  agent.resolveQuestion("th1", (await asked).request.requestId, "Use SSH");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 1, "one provider request carried the answer");
  assert.equal(lateNotices(store).length, 0);
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  store.close();
});

test("a question closed after the stream ended is no reason to continue: no reply stays an owner boundary", { timeout: 5000 }, async () => {
  const { store, agent, requests } = setup(async function* () {
    yield { type: "tool_request", id: "cx_cell", name: "ask_user", arguments: JSON.stringify(ASK) };
    yield { type: "text", text: "Waiting for your answer in the question card." };
    yield done();
  });
  agent.prompt("th1", "orchestrate that");
  // The question has no deadline; stopping the turn is what closes it unanswered.
  await next(store, "question/requested");
  agent.abort("th1");
  await agent.whenIdle("th1");
  assert.equal(requests.length, 1, "no follow-up request: a closed question is not an answer");
  assert.equal(lateNotices(store).length, 0);
  assert.deepEqual(answeredEvents(store).map((e) => e.type === "question/answered" && e.answer), [null]);
  const tool = store.items("th1").find((i) => i.kind === "tool_call" && i.toolCallId === "cx_cell");
  assert.match(tool?.kind === "tool_call" ? (tool.output ?? "") : "", /aborted|No answer/, "closed without a choice");
  store.close();
});

test("a trailing usage done after the terminal event does not hide an answer handed over after it", { timeout: 5000 }, async () => {
  const terminalSent = Promise.withResolvers<void>();
  const { store, agent, requests, wait } = setup(async function* (_req, n) {
    if (n > 0) {
      yield { type: "text", text: "Using the Windows PC." };
      yield done();
      return;
    }
    const answer = wait("cx_cell");
    yield { type: "tool_request", id: "cx_cell", name: "ask_user", arguments: JSON.stringify(ASK) };
    yield { type: "text", text: "Approve SSH in the question card." };
    yield done();
    terminalSent.resolve();
    // The stream stays open for bookkeeping only: the answer handed over now goes to no model call, then usage follows.
    await answer;
    yield { type: "done", finishReason: "stop", usage: { inputTokens: 1200, outputTokens: 30, cacheReadTokens: 900 } };
  });
  agent.prompt("th1", "orchestrate that");
  const requestId = await openAfterEnd(store, terminalSent.promise);
  agent.resolveQuestion("th1", requestId, OWN);
  await agent.whenIdle("th1");
  assert.equal(requests.length, 2, "the latched terminal state marks the answer late despite the trailing done");
  assert.ok(requests[1].messages.at(-1)!.content.includes(OWN));
  assert.equal(lateNotices(store).length, 1);
  assert.equal(store.snapshot("th1").thread.usage?.inputTokens, 1200, "the trailing usage is still recorded");
  store.close();
});

test("Stop or a steer while the question is open after the stream ended starts no late-result continuation", { timeout: 5000 }, async () => {
  for (const how of ["stop", "steer"] as const) {
    const ended = Promise.withResolvers<void>();
    const { store, agent, requests } = setup(async function* (_req, n) {
      if (n > 0) {
        yield { type: "text", text: "Following your new message." };
        yield done();
        return;
      }
      try {
        yield { type: "tool_request", id: "cx_cell", name: "ask_user", arguments: JSON.stringify(ASK) };
        yield { type: "text", text: "Approve SSH in the question card." };
        yield done();
      } finally {
        ended.resolve();
      }
    });
    agent.prompt("th1", "orchestrate that");
    await openAfterEnd(store, ended.promise);
    if (how === "stop") agent.abort("th1");
    else await agent.steer("th1", "actually, use the Windows connection");
    await agent.whenIdle("th1");
    const snap = store.snapshot("th1");
    assert.equal(lateNotices(store).length, 0, how);
    assert.deepEqual(answeredEvents(store).map((e) => e.type === "question/answered" && e.answer), [null], `${how}: the card closes unanswered`);
    if (how === "stop") {
      assert.equal(requests.length, 1, "Stop: no further request");
      assert.equal(snap.turns[0].status, "aborted");
    } else {
      assert.equal(requests.length, 2, "steer: only the steer's own request");
      assert.ok(!requests[1].messages.some((m) => m.content.includes("<late_tool_result")), "steer: no late note");
      assert.equal(snap.turns[0].status, "completed");
    }
    store.close();
  }
});

test("after LATE_RESULT_MAX hand-overs a further late answer is reported as not handed over, not silently dropped", { timeout: 5000 }, async () => {
  const f: { store?: Store; agent?: Agent } = {};
  const { store, agent, requests } = setup(async function* (_req, n) {
    try {
      yield { type: "tool_request", id: `cx_cell${n}`, name: "ask_user", arguments: JSON.stringify(ASK) };
      yield { type: "text", text: `Approve SSH in the question card (${n}).` };
      yield done();
    } finally {
      // Every answer arrives after its stream has ended.
      void answerOpen(f.store!, f.agent!, "Use SSH");
    }
  });
  Object.assign(f, { store, agent });
  agent.prompt("th1", "orchestrate that");
  await agent.whenIdle("th1");
  assert.equal(requests.length, LATE_RESULT_MAX + 1, "one follow-up per hand-over, no more");
  assert.equal(lateNotices(store).length, LATE_RESULT_MAX);
  const last = requests[LATE_RESULT_MAX].messages.filter((m) => m.role === "user" && m.content.includes("<late_tool_result"));
  assert.equal(last.length, LATE_RESULT_MAX, "each hand-over's note is carried, bounded by the limit");
  const warning = store.items("th1").filter((i) => i.kind === "notice" && i.level === "warning" && /not handed to it: this turn already handed late results over 3 times/.test(i.text));
  assert.equal(warning.length, 1, "the undelivered answer is reported");
  assert.deepEqual(answeredEvents(store).map((e) => e.type === "question/answered" && e.answer), Array(LATE_RESULT_MAX + 1).fill("Use SSH"), "each card answered exactly once");
  assert.equal(store.snapshot("th1").turns[0].status, "completed");
  store.close();
});

test("the late-result note quotes each result, and speaks of a closed question only for a real answer", () => {
  const answered = lateResultsNote([{ name: "ask_user", output: "Use SSH", isError: false }]);
  assert.match(answered, /The question is closed/);
  assert.match(answered, /<late_tool_result name="ask_user">\nUse SSH\n<\/late_tool_result>/);
  const other = lateResultsNote([{ name: "bash", output: "exit 2", isError: true }]);
  assert.doesNotMatch(other, /The question is closed/);
  assert.match(other, /<late_tool_result name="bash" error="true">\nexit 2\n<\/late_tool_result>/);
  assert.match(ASK_USER_TOOL.description, /never tell the user it is still pending or ask it again/);
  const many = lateResultsNote(Array.from({ length: 12 }, (_, i) => ({ name: i < 10 ? "bash" : "read_file", output: `out ${i}`, isError: false })));
  assert.equal(many.match(/<late_tool_result /g)?.length, 10, "at most ten results are quoted");
  assert.match(many, /2 more late results \(read_file\) are not quoted here; their tool cards keep them\./);
  assert.match(lateResultsNote([{ name: "bash", output: "x".repeat(30_000), isError: false }]), /…\[truncated 10000 chars\]/);
});

// Incident (2026-11-13/14): twice a question said "(Details are in my message above.)" with no message written before
// it, so the owner saw a card pointing at nothing. The core now refuses such a question until the message exists.
const DANGLING = { question: "How should agents read customers? (Details are in my message above.)", options: ["Names only", "Full read"] };

test("a question pointing at a message above is refused while no message was written this turn", { timeout: 5000 }, async () => {
  const { store, agent, requests } = setup(async function* (req, n) {
    if (n === 0) {
      yield { type: "tool_call", id: "q1", name: "ask_user", arguments: JSON.stringify(DANGLING) };
      yield done();
      return;
    }
    yield { type: "text", text: "Agents can read tasks but not customers or projects." };
    yield done();
  });
  agent.prompt("th1", "investigate the dev tracker");
  await agent.whenIdle("th1");
  assert.equal(pendingQuestions(store).length, 0);
  assert.equal(store.items("th1").filter((i) => i.kind === "question_request").length, 0, "no card was shown");
  const tool = store.items("th1").find((i) => i.kind === "tool_call" && i.toolCallId === "q1");
  assert.match(tool?.kind === "tool_call" ? (tool.output ?? "") : "", /not asked\. The question refers to details above/);
  assert.equal(requests.length, 2);
  store.close();
});

test("the same question is asked once a message to the owner precedes it", { timeout: 5000 }, async () => {
  const { store, agent } = setup(async function* (_req, n) {
    if (n > 0) {
      yield { type: "text", text: "Opening full read." };
      yield done();
      return;
    }
    yield { type: "text", text: "Agents can read tasks but not customers or projects; here are the options." };
    yield { type: "tool_call", id: "q1", name: "ask_user", arguments: JSON.stringify(DANGLING) };
    yield done();
  });
  const asked = next(store, "question/requested");
  agent.prompt("th1", "investigate the dev tracker");
  agent.resolveQuestion("th1", (await asked).request.requestId, "Full read");
  await agent.whenIdle("th1");
  assert.equal(store.items("th1").filter((i) => i.kind === "question_request").length, 1);
  store.close();
});
