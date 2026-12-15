import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { Agent } from "../agent.js";
import { summaryMaxTokens } from "../compaction.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => ProviderEvent[] | AsyncIterable<ProviderEvent>;
type Usage = Extract<ProviderEvent, { type: "done" }>["usage"];

const done = (finishReason: "stop" | "length" | "tool_calls" = "stop", usage: Usage = null): ProviderEvent => ({ type: "done", finishReason, usage });
const say = (text: string, finishReason: "stop" | "length" = "stop", usage: Usage = null): ProviderEvent[] => [{ type: "text", text }, done(finishReason, usage)];
const isSummary = (req: ProviderRequest) => req.tools.length === 0;
const TOOLS = [{ name: "read_file", description: "read", tier: "read" as const, inputSchema: { type: "object" } }];

function setup(script: Script, contextWindow: number | null, opts: { summarizeTimeoutMs?: number; tool?: () => string; maxInputChars?: number } = {}) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const plugins = new PluginRegistry();
  plugins.add({
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: TOOLS } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow, ...(opts.maxInputChars ? { maxInputChars: opts.maxInputChars } : {}) }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* script(req, requests.length - 1);
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: opts.tool ? opts.tool() : "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  });
  const runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async () => null,
    listDir: async () => [],
    home: async () => "/home/u",
  };
  const agent = new Agent({ store, plugins, runnerFor: () => runner, summarizeTimeoutMs: opts.summarizeTimeoutMs, compactionSettings: () => ({ threshold: 0.85 }) });
  const at = new Date().toISOString();
  store.appendEvent({
    type: "thread/created",
    thread: { id: "th1", title: "t", projectRoot: "/home/u/work/proj", projectLabel: "proj", connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null },
  });
  return { store, agent, requests };
}

async function turn(agent: Agent, text: string) {
  agent.prompt("th1", text);
  await agent.whenIdle("th1");
}
const notices = (store: Store) => store.snapshot("th1").items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
const lastTurn = (store: Store) => store.snapshot("th1").turns.at(-1)!;
/** Request size in estimated tokens, as the agent measures it. */
const size = (req: ProviderRequest) => Math.ceil((req.messages.reduce((n, m) => n + m.content.length, 0) + JSON.stringify(req.tools).length) / 3);

test("a reply cut off at the output limit says so and continues instead of ending silently", async () => {
  const { store, agent, requests } = setup((_req, n) => (n === 0 ? say("first half", "length") : say("second half")), null);
  await turn(agent, "write it");
  assert.equal(requests.length, 2);
  assert.ok(notices(store).some((t) => /cut off at the model's output or context limit\. Continuing it \(1\/3\)/.test(t)));
  assert.match(requests[1].messages.at(-1)!.content, /cut off at the output limit\. Continue exactly where it stopped/);
  assert.equal(lastTurn(store).status, "completed");
});

test("replies cut off again and again stop the turn with a plain error after three continuations", async () => {
  const { store, agent, requests } = setup(() => say("more", "length"), null);
  await turn(agent, "write it");
  assert.equal(requests.length, 4);
  assert.equal(lastTurn(store).status, "error");
  assert.match(lastTurn(store).error ?? "", /Stopped after 3 replies in a row were cut off/);
});

test("a cut-off reply with the context near full compacts before continuing", async () => {
  // Learn the request size of a small turn, then pick a window where a length stop lands in the recovery band.
  const probe = setup(() => say("ok"), null);
  await turn(probe.agent, "one");
  const base = size(probe.requests[0]);
  const window = Math.ceil((base + 1_400) / 0.8); // trigger 0.85w; recovery band 0.68w
  const { store, agent, requests } = setup((req, n) => (isSummary(req) ? say("SUMMARY") : n === 1 ? say("cut", "length") : say("ok")), window);
  await turn(agent, "one ".repeat(1_000)); // ~1.3k tokens: under the trigger after the turn
  assert.equal(requests.some(isSummary), false);
  await turn(agent, "two");
  assert.ok(requests.some(isSummary), "the length stop compacted");
  assert.equal(store.getThread("th1")?.summary, "SUMMARY");
  assert.equal(lastTurn(store).status, "completed");
});

test("post-turn check compacts when the turn ends over the trigger, so the next message does not wait for it", async () => {
  const probe = setup(() => say("ok"), null);
  await turn(probe.agent, "one");
  const base = size(probe.requests[0]);
  // Two ~1k-token replies: the second turn's request is under the trigger (~base + 1.5k), its reply takes the history over.
  const window = Math.ceil((base + 1_500) / 0.85);
  const reply = "reply ".repeat(500);
  const { store, agent, requests } = setup((req, n) => (isSummary(req) ? say("SUMMARY") : n < 2 ? say(reply) : say("ok")), window);
  await turn(agent, "one");
  await turn(agent, "two");
  assert.equal(requests.length, 3);
  assert.ok(isSummary(requests[2]), "the summary ran at the end of the second turn");
  assert.equal(store.getThread("th1")?.summary, "SUMMARY");
  await turn(agent, "three");
  assert.equal(requests.length, 4);
  assert.ok(!isSummary(requests[3]), "the next turn's first request is the reply, not a summary");
});

test("provider-reported input tokens raise a low estimate and trigger compaction", async () => {
  const window = 1_000_000;
  const usage = { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 0 };
  const { store, agent, requests } = setup((req) => (isSummary(req) ? say("SUMMARY") : say("ok", "stop", usage)), window);
  for (const t of ["one", "two", "three"]) await turn(agent, t);
  assert.ok(requests.some(isSummary));
  assert.equal(store.getThread("th1")?.summary, "SUMMARY");

  const plain = setup((req) => (isSummary(req) ? say("SUMMARY") : say("ok", "stop", { ...usage, inputTokens: 100 })), window);
  for (const t of ["one", "two", "three"]) await turn(plain.agent, t);
  assert.equal(plain.requests.some(isSummary), false);
});

test("the summarizer request carries an output cap and fails loudly on timeout, leaving the transcript unchanged", async () => {
  const hang: Script = (req) =>
    isSummary(req)
      ? (async function* () {
          await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
          yield done();
        })()
      : say("ok");
  const { store, agent, requests } = setup(hang, 200_000, { summarizeTimeoutMs: 50 });
  for (const t of ["one", "two", "three"]) await turn(agent, t);
  await assert.rejects(agent.compact("th1"), /Compaction failed: the summarizer did not answer within 0\.05 s\. Transcript left unchanged\./);
  const req = requests.find(isSummary)!;
  assert.equal(req.maxTokens, summaryMaxTokens(200_000));
  assert.equal(store.getThread("th1")?.summary ?? null, null);
  // The provider still serves the next turn.
  await turn(agent, "four");
  assert.equal(lastTurn(store).status, "completed");
});

test("a summarizer that tries to call a tool fails the compaction instead of hanging", async () => {
  const { store, agent } = setup(
    (req) => (isSummary(req) ? [{ type: "tool_request", id: "x", name: "shell", arguments: "{}" }, done()] : say("ok")),
    200_000,
  );
  for (const t of ["one", "two", "three"]) await turn(agent, t);
  await assert.rejects(agent.compact("th1"), /the summarizer tried to use the tool "shell"; a summary must be plain text/);
  assert.equal(store.getThread("th1")?.summary ?? null, null);
});

test("old large tool outputs reach the model as a placeholder; the stored transcript keeps them", async () => {
  let call = 0;
  const { store, agent, requests } = setup(
    (_req, n) => (n < 4 ? [{ type: "tool_call", id: `c${n}`, name: "read_file", arguments: "{}" }, done("tool_calls")] : say("done")),
    null,
    { tool: () => `${++call}:` + "x".repeat(60_000) },
  );
  await turn(agent, "read four big files");
  const last = requests.at(-1)!;
  const results = last.messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.equal(results.length, 4);
  assert.match(results[0], /^\[Old tool output removed to save context: ~20001 tokens/);
  assert.match(results[1], /^\[Old tool output removed/);
  assert.match(results[2], /^3:x/);
  assert.match(results[3], /^4:x/);
  const stored = store.snapshot("th1").items.flatMap((i) => (i.kind === "tool_call" ? [i.output] : []));
  assert.ok(stored.every((o) => o!.length > 60_000), "stored outputs are not pruned");
});

test("a steer during post-turn compaction does not repeat the open-checklist notice", async () => {
  const usage = { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 0 };
  let steered = false;
  let main = 0;
  const { store, agent } = setup((req) => {
    if (isSummary(req)) {
      // The post-turn check runs after the open-checklist notice; steer while it summarizes.
      if (!steered && notices(store).some((t) => /checklist item\(s\) still open/.test(t))) {
        steered = true;
        void agent.steer("th1", "status?");
      }
      return say("SUMMARY");
    }
    // Two warm-up turns give the post-turn check something to summarize; only the reply that ends the turn with the
    // list open reports a near-full window, so no earlier request compacts.
    const k = main++;
    if (k < 2) return say("ok");
    if (k === 2) return [{ type: "tool_call", id: "todos", name: "todo", arguments: JSON.stringify({ op: "set", items: [{ text: "verify" }] }) }, done("tool_calls")];
    return say("Stopping here.", "stop", k === 4 ? usage : null);
  }, 1_000_000);
  await turn(agent, "one");
  await turn(agent, "two");
  await turn(agent, "verify");
  assert.ok(steered, "the steer arrived during the post-turn compaction");
  assert.equal(lastTurn(store).status, "completed");
  assert.equal(notices(store).filter((t) => /checklist item\(s\) still open/.test(t)).length, 1);
  assert.equal(store.requireThread("th1").todos?.[0].status, "pending");
});

// ---------- Summarizer requests and a provider's character limit (Codex: 1 048 576 Unicode scalars of turn input) ----------

const LIMIT = 1 << 20;
const scalars = (s: string) => [...s].length;
/** What a Codex-like adapter does with a summarizer request: refuse turn input over the limit, as Codex words it. */
function codexLike(reply: (req: ProviderRequest) => ProviderEvent[]): Script {
  return (req) => {
    if (!isSummary(req)) return reply(req);
    const n = scalars(req.messages.find((m) => m.role === "user")!.content);
    return n > LIMIT ? [{ type: "error", message: `Input exceeds the maximum length of ${LIMIT} characters (this request quotes ${n}).`, retryable: false }] : say("SUMMARY");
  };
}
/** ~3 525 characters, escape-prone and non-ASCII; owner text and reply both stay under the 4 000-character render cap. */
const FILL = `${"a&<b".repeat(880)}é😀漢字`;
const mark = (req: ProviderRequest) => /MARK-(\d+)-U/.exec(req.messages.findLast((m) => m.role === "user")!.content)?.[1] ?? "x";
const replyWithMark: (req: ProviderRequest) => ProviderEvent[] = (req) => say(`MARK-${mark(req)}-A ${FILL}`);
/** 152 old turns (~1 080 000 scalars once rendered, past the limit) plus the two newest, kept whole. */
async function longChat(agent: Agent) {
  for (let k = 0; k < 154; k++) await turn(agent, `MARK-${k}-U ${FILL}`);
}
const summaryPrompts = (requests: ProviderRequest[]) => requests.filter(isSummary).map((r) => r.messages.find((m) => m.role === "user")!.content);

test("compaction of a chat whose old history quotes over a million characters keeps each summarizer request within the provider's limit", async () => {
  const { store, agent, requests } = setup(codexLike(replyWithMark), 872_000, { maxInputChars: LIMIT });
  await longChat(agent);
  assert.equal(requests.some(isSummary), false, "below the token trigger, nothing compacted on its own");
  await agent.compact("th1");
  const summaries = requests.filter(isSummary);
  assert.ok(summaries.length >= 2, `${summaries.length} summarizer requests`);
  for (const r of summaries) {
    const all = r.messages.reduce((n, m) => n + m.content.length, 0);
    assert.ok(all <= LIMIT, `system + prompt ${all} > ${LIMIT}`);
  }
  const prompts = summaryPrompts(requests);
  assert.ok(prompts.reduce((n, p) => n + scalars(p), 0) > LIMIT, "one request would have been refused");
  for (let k = 0; k < 152; k++)
    for (const side of ["U", "A"]) assert.equal(prompts.filter((p) => p.includes(`MARK-${k}-${side} `)).length, 1, `MARK-${k}-${side} summarized once`);
  assert.ok(prompts.every((p) => !p.includes("MARK-152-U ") && !p.includes("MARK-153-U ")), "the newest two turns stay whole");
  assert.equal(store.getThread("th1")?.summary, "SUMMARY");
  assert.ok(notices(store).some((t) => new RegExp(`^Compacted \\d+ earlier items into a summary in ${summaries.length} parts`).test(t)));
  assert.ok(!notices(store).some((t) => /Compaction failed/.test(t)));
});

test("an adapter that reports no limit but refuses a summarizer request as too large gets the same history in smaller parts", async () => {
  const { store, agent, requests } = setup(codexLike(replyWithMark), 872_000);
  await longChat(agent);
  await agent.compact("th1");
  const prompts = summaryPrompts(requests);
  const refused = prompts.filter((p) => scalars(p) > LIMIT);
  assert.equal(refused.length, 1, "only the window-sized first request was refused");
  const accepted = prompts.filter((p) => scalars(p) <= LIMIT);
  assert.ok(accepted.length >= 2);
  for (let k = 0; k < 152; k++) assert.equal(accepted.filter((p) => p.includes(`MARK-${k}-U `)).length, 1, `MARK-${k}-U summarized once`);
  assert.equal(store.getThread("th1")?.summary, "SUMMARY");
  assert.ok(!notices(store).some((t) => /Compaction failed/.test(t)));
});

test("automatic compaction does not resend a summarizer request that already failed for good, and says so once; manual compaction asks again", async () => {
  // A small window keeps each part a few owner turns long, so the oldest part stops changing as the chat grows;
  // the reported usage keeps every request over the trigger.
  const usage = { inputTokens: 2_900, outputTokens: 1, cacheReadTokens: 0 };
  const { store, agent, requests } = setup(
    (req) => (isSummary(req) ? [{ type: "error", message: "invalid request", retryable: false }] : say("ok", "stop", usage)),
    3_000,
  );
  for (let k = 0; k < 5; k++) await turn(agent, `${k} ${"x".repeat(2_000)}`);
  const sent = requests.filter(isSummary).length;
  const failures = () => notices(store).filter((t) => t === "Compaction failed: invalid request. Transcript left unchanged.").length;
  assert.ok(sent >= 2, `${sent} summarizer requests`);
  assert.equal(failures(), sent, "each request that was sent reported its real error");
  for (let k = 5; k < 8; k++) await turn(agent, `${k} ${"x".repeat(2_000)}`);
  assert.equal(requests.filter(isSummary).length, sent, "the identical oldest part was not sent again");
  assert.equal(failures(), sent, "and no repeated notice was added");
  const prompts = summaryPrompts(requests);
  assert.equal(new Set(prompts).size, prompts.length, "no summarizer request was sent twice");
  assert.equal(lastTurn(store).status, "completed");
  await assert.rejects(agent.compact("th1"), (e: Error) => /^Compaction failed: invalid request\. Transcript left unchanged\.$/.test(e.message));
  assert.equal(requests.filter(isSummary).length, sent + 1, "the owner's compaction asked again");
  assert.equal(store.getThread("th1")?.summary ?? null, null);
});
