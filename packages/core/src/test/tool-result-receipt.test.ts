import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest, ProviderToolResult, ProviderToolResultReceipt, Runner } from "@apollo/plugin-sdk";
import type { Thread } from "@apollo/protocol";
import { Agent, LATE_RESULT_MAX } from "../agent.js";
import { withImageInput } from "../image-input.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";
import { meteredProvider } from "../usage-meter.js";

// Provider receipts for in-stream tool results (`Provider.toolResult` -> `{ delivered }`). Before them, a result handed
// over before the stream's terminal event was always taken as seen, even when no provider call was waiting for it.

type Script = (req: ProviderRequest, n: number, f: Fixture) => AsyncIterable<ProviderEvent>;
type Receipt = (id: string, result: ProviderToolResult, f: Fixture) => Promise<ProviderToolResultReceipt | void>;
interface Fixture {
  store: Store;
  agent: Agent;
  requests: ProviderRequest[];
  /** Every result the core offered the provider, by call id. */
  offered: string[];
  /** Times the tool itself ran. */
  runs: number;
  /** Resolves when the core has handed the current request's result over (before its receipt resolves). */
  handed: PromiseWithResolvers<void>;
  /** Gate the tool waits on before it returns; open by default. */
  gate: Promise<void>;
}

const done = (): ProviderEvent => ({ type: "done", finishReason: "stop", usage: null });
const OUTPUT = "probe result 42";
const PROBE = (id: string): ProviderEvent => ({ type: "tool_request", id, name: "probe", arguments: "{}" });

function setup(script: Script, receipt: Receipt): Fixture {
  const store = new Store(":memory:");
  const f = { store, requests: [], offered: [], runs: 0, handed: Promise.withResolvers<void>(), gate: Promise.resolve() } as unknown as Fixture;
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [{ name: "probe", description: "probe", tier: "read", inputSchema: { type: "object" } }] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        f.requests.push(structuredClone({ ...req, signal: undefined }));
        f.handed = Promise.withResolvers<void>();
        yield* script(req, f.requests.length - 1, f);
      },
      toolResult: async (id, result) => {
        f.offered.push(id);
        f.handed.resolve();
        return receipt(id, result, f);
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => {
      f.runs++;
      await f.gate;
      return { output: OUTPUT };
    },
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
  f.agent = new Agent({ store, plugins, runnerFor: () => runner });
  const thread: Thread = {
    id: "th1", title: "t", projectRoot: "/home/u/proj", projectLabel: "proj", connectionId: "c1", model: "fake/test", mode: "normal",
    autonomy: "low", status: "idle", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: null,
  };
  store.appendEvent({ type: "thread/created", thread });
  return f;
}

/** Request 0 calls the probe and keeps its stream open until the core hands the result over; later requests reply. */
const callThenReply: Script = async function* (_req, n, f) {
  if (n > 0) {
    yield { type: "text", text: "Now I have it." };
    yield done();
    return;
  }
  yield PROBE("c1");
  await f.handed.promise;
  yield { type: "text", text: "Done." };
  yield done();
};

const lateNotes = (req: ProviderRequest) => req.messages.filter((m) => m.role === "user" && m.content.includes("<late_tool_result"));
const toolItems = (store: Store) => store.items("th1").filter((i) => i.kind === "tool_call");

test("delivered:false before the terminal event: the next request carries the result in one bounded note, the tool runs once", { timeout: 5000 }, async () => {
  const f = setup(callThenReply, async () => ({ delivered: false }));
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 2, "one follow-up request, as for a late result");
  const notes = lateNotes(f.requests[1]);
  assert.equal(notes.length, 1);
  assert.match(notes[0].content, /<late_tool_result name="probe">\nprobe result 42\n<\/late_tool_result>/);
  assert.match(notes[0].content, /do not call them again to get the same result/);
  assert.equal(f.runs, 1, "the tool ran exactly once");
  assert.deepEqual(f.offered, ["c1"], "the result was offered once and never re-sent as a tool result");
  assert.equal(toolItems(f.store).length, 1, "no second tool call was started");
  assert.equal(f.store.snapshot("th1").turns[0].status, "completed");
  f.store.close();
});

test("legacy providers (toolResult resolves nothing) keep today's behaviour: a result before terminal counts as seen", { timeout: 5000 }, async () => {
  const f = setup(callThenReply, async () => undefined);
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 1, "no follow-up: nothing says the result was lost");
  assert.equal(f.runs, 1);
  assert.equal(f.store.snapshot("th1").turns[0].status, "completed");
  f.store.close();
});

test("malformed receipts are not trusted either way: treated as no receipt", { timeout: 5000 }, async () => {
  const f = setup(callThenReply, async () => ({ delivered: "no" }) as never);
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 1);
  f.store.close();
});

test("delivered:true before terminal is a plain delivery: no note, one request", { timeout: 5000 }, async () => {
  const f = setup(callThenReply, async () => ({ delivered: true }));
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 1);
  assert.equal(f.runs, 1);
  f.store.close();
});

test("delivered:true after the stream's terminal event never clears lateness: the result is still carried", { timeout: 5000 }, async () => {
  const ended = Promise.withResolvers<void>();
  const f = setup(async function* (_req, n) {
    if (n > 0) {
      yield { type: "text", text: "Now I have it." };
      yield done();
      return;
    }
    try {
      yield PROBE("c1");
      yield { type: "text", text: "Ended without it." };
      yield done();
    } finally {
      ended.resolve();
    }
  }, async () => ({ delivered: true }));
  // The tool finishes only after the stream ended; a provider whose waiter outlived its model turn may still say true.
  f.gate = ended.promise;
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 2);
  assert.equal(lateNotes(f.requests[1]).length, 1);
  assert.equal(f.runs, 1);
  f.store.close();
});

test("Stop while the receipt is pending: no follow-up request, even for delivered:false", { timeout: 5000 }, async () => {
  const f = setup(callThenReply, async (_id, _r, fx) => {
    fx.agent.abort("th1");
    return { delivered: false };
  });
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, 1, "an aborted turn hands nothing on");
  assert.equal(f.runs, 1);
  assert.equal(f.store.snapshot("th1").turns[0].status, "aborted");
  f.store.close();
});

test("repeated undelivered results are bounded by the late-result limit; each tool still runs once", { timeout: 5000 }, async () => {
  const f = setup(async function* (_req, n, fx) {
    yield PROBE(`c${n}`);
    await fx.handed.promise;
    yield done();
  }, async () => ({ delivered: false }));
  f.agent.prompt("th1", "probe it");
  await f.agent.whenIdle("th1");
  assert.equal(f.requests.length, LATE_RESULT_MAX + 1, "one follow-up per undelivered hand-over, no more");
  assert.equal(f.runs, LATE_RESULT_MAX + 1, "one run per requested call, none repeated");
  assert.deepEqual(f.offered, Array.from({ length: LATE_RESULT_MAX + 1 }, (_, i) => `c${i}`));
  assert.ok(f.store.items("th1").some((i) => i.kind === "notice" && i.level === "warning" && /already handed late results over/.test(i.text)), "the last one is reported, not sent");
  f.store.close();
});

test("wrappers pass the receipt through: image input (plain and image-adapted) and the usage meter; none stays none", async () => {
  const receipts: (ProviderToolResultReceipt | void)[] = [{ delivered: false }, { delivered: true }, undefined, { delivered: false }];
  const base: Provider = {
    listModels: async () => [{ id: "fake/text", provider: "fake", contextWindow: null, inputModalities: ["text"] }],
    async *stream() { yield { type: "tool_request", id: "r", name: "view", arguments: "{}" }; yield done(); },
    toolResult: async () => receipts.shift(),
  };
  const wrapped = withImageInput(base, { helperModel: () => undefined, providerFor: () => undefined });
  const iter = wrapped.stream({ model: "fake/text", tools: [], messages: [{ role: "user", content: "look" }] })[Symbol.asyncIterator]();
  await iter.next();
  assert.deepEqual(await wrapped.toolResult!("r", { output: "text", isError: false }), { delivered: false });
  const image = { name: "s.png", mimeType: "image/png", dataBase64: Buffer.from("89504e470d0a1a0a", "hex").toString("base64") };
  assert.deepEqual(await wrapped.toolResult!("r", { output: "img", isError: false, images: [image] }), { delivered: true }, "the image-adapted path returns it too");
  assert.equal(await wrapped.toolResult!("r", { output: "text", isError: false }), undefined);
  await iter.return?.();
  const store = new Store(":memory:");
  assert.deepEqual(await meteredProvider(base, store, { threadId: null, source: "chat" }).toolResult!("r", { output: "x", isError: false }), { delivered: false });
  store.close();
});
