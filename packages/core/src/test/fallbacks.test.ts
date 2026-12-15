import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { FallbackChain, ModelInfo, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { fallbackNotice, parseFallbackChain, validateFallbackChain, validateModelSetting } from "../fallbacks.js";
import { PluginRegistry } from "../plugins.js";
import { forkThread } from "../sessions.js";
import { Store } from "../store.js";

const models: ModelInfo[] = ["one", "two", "three"].map(name => ({ id: `fake/${name}`, provider: "fake", contextWindow: null, thinkingLevels: ["low", "high"], inputModalities: ["text"] }));
const fail = (message = "service temporarily unavailable: secret-provider-body", retryable = true): ProviderEvent => ({ type: "error", message, retryable });
const ok: ProviderEvent[] = [{ type: "text", text: "Complete." }, { type: "done", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 1 } }];
const chain: FallbackChain = [{ model: "fake/two", thinking: "low" }, { model: "fake/three", thinking: "high" }];
type Script = (req: ProviderRequest, n: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;

function setup(script: Script, opts: { chain?: FallbackChain; db?: string; inStream?: boolean } = {}) {
  const store = new Store(opts.db ?? ":memory:");
  const requests: ProviderRequest[] = [];
  let effects = 0;
  let results = 0;
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [{ name: "write_file", description: "write", tier: "write", inputSchema: { type: "object" } }] } },
    state: "active", error: null,
    provider: {
      listModels: async () => models,
      async *stream(req) { requests.push(req); yield* script(req, requests.length - 1); },
      ...(opts.inStream ? { toolResult: async () => { results++; } } : {}),
    },
    runnerProvider: null, memory: null,
    callTool: async () => { effects++; return { output: "written" }; },
    callRpc: async () => null, stop: async () => {},
  };
  const plugins = new PluginRegistry(); plugins.add(handle);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }) } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  const thread: Thread = { id: "t", title: "t", projectRoot: null, projectLabel: null, connectionId: "c", model: "fake/one", thinking: "high", ...(opts.chain === undefined ? {} : { fallbackChain_v1: opts.chain }), mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  return { store, agent, requests, plugins, handle, effects: () => effects, results: () => results, async run() { agent.prompt("t", "Do the work."); await agent.whenIdle("t"); } };
}

const switches = (store: Store, id = "t") => store.items(id).filter(item => item.kind === "notice" && item.text.startsWith("Provider fallback:"));

test("fallback validation rejects duplicates, unsupported efforts, inactive candidates and known capability mismatch", () => {
  assert.equal(parseFallbackChain(undefined), undefined);
  assert.deepEqual(parseFallbackChain([]), []);
  for (const bad of [null, {}, [null], [{ model: "" }], [{ model: "fake/two", thinking: "extreme" }], Array(6).fill({ model: "fake/two" })]) assert.throws(() => parseFallbackChain(bad));
  for (const bad of [[{ model: "fake/one" }], [{ model: "fake/two" }, { model: "fake/two" }], [{ model: "fake/missing" }], [{ model: "fake/two", thinking: "max" as const }]]) assert.throws(() => validateFallbackChain(bad, "fake/one", models));
  assert.throws(() => validateModelSetting({ model: "image/model" }, [{ id: "image/model", provider: "image", contextWindow: null, inputModalities: ["image"] }]));
  validateFallbackChain(chain, "fake/one", models);
});

test("safe explicit retryable switch records actual models/efforts/usage and durable notices without changing selection", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-fallback-"));
  const db = join(home, "test.db");
  const t = setup((_req, n) => n < 2 ? [fail()] : ok, { chain, db });
  try {
    await t.run();
    assert.deepEqual(t.requests.map(r => [r.model, r.reasoningEffort]), [["fake/one", "high"], ["fake/two", "low"], ["fake/three", "high"]]);
    assert.equal(t.store.requireThread("t").model, "fake/one");
    assert.equal(t.store.requireThread("t").usage?.modelId, "fake/three");
    const notices = switches(t.store);
    assert.equal(notices.length, 2);
    assert.ok(notices.every(n => n.kind === "notice" && n.level === "warning" && !n.text.includes("secret-provider-body")));
    assert.match(notices[0].kind === "notice" ? notices[0].text : "", /fake\/one \(effort: high\).*fake\/two \(effort: low\)/);
    assert.deepEqual(t.store.items("t").filter(i => i.kind === "model_request").map(i => [i.model, i.thinking]), t.requests.map(r => [r.model, r.reasoningEffort]));
    const fork = forkThread(t.store, "t");
    assert.deepEqual(fork.fallbackChain_v1, chain);
    assert.equal(switches(t.store, fork.id).length, 2);
    t.store.close();
    const reopened = new Store(db);
    try { assert.deepEqual(reopened.requireThread("t").fallbackChain_v1, chain); assert.equal(switches(reopened).length, 2); }
    finally { reopened.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("chain exhaustion is bounded to one attempt per configured candidate", async () => {
  const t = setup(() => [fail()], { chain });
  try { await t.run(); assert.equal(t.requests.length, 3); assert.equal(switches(t.store).length, 2); assert.equal(t.store.snapshot("t").turns[0].status, "error"); }
  finally { t.store.close(); }
});

test("committed text, whitespace, reasoning and tool calls prohibit both fallback and retry", async () => {
  const outputs: ProviderEvent[] = [{ type: "text", text: "partial" }, { type: "text", text: " " }, { type: "reasoning", text: "working" }, { type: "tool_call", id: "c1", name: "write_file", arguments: "{}" }];
  for (const output of outputs) {
    const t = setup(() => [output, fail()], { chain });
    try { await t.run(); assert.equal(t.requests.length, 1, output.type); assert.equal(switches(t.store).length, 0); assert.equal(t.effects(), 0); }
    finally { t.store.close(); }
  }
});

test("in-stream tool side effects/results are never replayed", async () => {
  const gate = Promise.withResolvers<void>();
  const t = setup(async function* () { yield { type: "tool_request", id: "c1", name: "write_file", arguments: "{}" }; await gate.promise; yield fail(); }, { chain, inStream: true });
  t.handle.provider!.toolResult = async () => { gate.resolve(); };
  try { await t.run(); assert.equal(t.effects(), 1); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0); }
  finally { t.store.close(); }
});

test("explicit nonretryable, auth/config/safety boundaries and thrown transport errors never switch", async () => {
  for (const failure of [fail("not retryable", false), fail("401 authentication failed"), fail("authentication_error"), fail("model_not_found"), fail("permission denied"), fail("approval required"), fail("safety refusal"), fail("invalid_request"), fail("unsupported model"), fail("cancelled")]) {
    const t = setup(() => [failure], { chain });
    try { await t.run(); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0); }
    finally { t.store.close(); }
  }
  const t = setup(function* () { throw new Error("ECONNRESET"); }, { chain });
  try { await t.run(); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0); }
  finally { t.store.close(); }
});

test("omitted and empty chains preserve same-model bounded transient recovery", async () => {
  for (const fallbackChain of [undefined, []]) {
    const t = setup((_req, n) => n === 0 ? [fail()] : ok, { chain: fallbackChain });
    try { await t.run(); assert.deepEqual(t.requests.map(r => r.model), ["fake/one", "fake/one"]); assert.equal(switches(t.store).length, 0); }
    finally { t.store.close(); }
  }
});

test("turn snapshots survive owner edits and tool rounds; queued turns take the new primary, effort and chain", async () => {
  const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  const t = setup(async function* (_req, n) {
    if (n === 0) { entered.resolve(); await release.promise; yield { type: "tool_call", id: "c1", name: "write_file", arguments: "{}" }; yield { type: "done", finishReason: "tool_calls", usage: null }; }
    else if (n === 1 || n === 3) yield fail();
    else yield* ok;
  }, { chain });
  try {
    t.agent.prompt("t", "Start"); await entered.promise;
    t.agent.queue.add("t", "Follow up");
    t.store.updateThread("t", { model: "fake/three", thinking: "low", fallbackChain_v1: [{ model: "fake/one", thinking: "high" }] });
    release.resolve(); await t.agent.whenIdle("t");
    assert.deepEqual(t.requests.map(r => [r.model, r.reasoningEffort]), [["fake/one", "high"], ["fake/one", "high"], ["fake/two", "low"], ["fake/three", "low"], ["fake/one", "high"]]);
    assert.equal(t.effects(), 1); assert.equal(t.store.requireThread("t").model, "fake/three"); assert.equal(t.store.snapshot("t").turns.length, 2);
  } finally { t.store.close(); }
});

test("cancellation and revoked candidates fail closed without switching", async () => {
  const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  const t = setup(async function* () { entered.resolve(); await release.promise; yield fail(); }, { chain });
  try { t.agent.prompt("t", "Start"); await entered.promise; t.agent.abort("t"); release.resolve(); await t.agent.whenIdle("t"); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0); }
  finally { t.store.close(); }
  const revoked = setup(function* () { revoked.handle.provider!.listModels = async () => [models[0]]; yield fail(); }, { chain });
  try { await revoked.run(); assert.equal(revoked.requests.length, 1); assert.equal(switches(revoked.store).length, 0); assert.equal(revoked.store.snapshot("t").turns[0].status, "error"); }
  finally { revoked.store.close(); }
});

test("final usage after provider failure is preserved on its actual request", async () => {
  const t = setup((_req, n) => n === 0 ? [fail(), { type: "done", finishReason: "error", usage: { inputTokens: 81, outputTokens: 3, cacheReadTokens: 12 } }] : ok, { chain });
  try {
    await t.run();
    const records = t.store.items("t").filter(i => i.kind === "model_request");
    assert.deepEqual(records.map(r => [r.model, r.inputTokens, r.outputTokens, r.cacheReadTokens]), [["fake/one", 81, 3, 12], ["fake/two", 10, 2, 1]]);
    assert.equal(switches(t.store).length, 1);
  } finally { t.store.close(); }
});

test("a failed provider cannot issue later tools or regain retry permission", async () => {
  const t = setup(() => [fail(), { type: "tool_request", id: "late", name: "write_file", arguments: "{}" }], { chain, inStream: true });
  try { await t.run(); assert.equal(t.effects(), 0); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0); }
  finally { t.store.close(); }
});

test("approval denial followed by provider failure never retries or switches", async () => {
  const answered = Promise.withResolvers<void>();
  const t = setup(async function* () { yield { type: "tool_request", id: "approval", name: "write_file", arguments: "{}" }; await answered.promise; yield fail(); }, { chain, inStream: true });
  t.handle.provider!.toolResult = async () => { answered.resolve(); };
  t.store.updateThread("t", { autonomy: "off" });
  const off = t.store.onEvent(({ event }) => { if (event.type === "approval/requested") t.agent.resolveApproval("t", event.request.requestId, "deny"); });
  try {
    await t.run();
    assert.ok(t.store.items("t").some(i => i.kind === "approval_request" && i.decision === "deny"));
    assert.equal(t.effects(), 0); assert.equal(t.requests.length, 1); assert.equal(switches(t.store).length, 0);
  } finally { off(); t.store.close(); }
});

test("fallback dispatch rechecks provider permission and current tool policy", async () => {
  const t = setup(function* (_req, n) { if (n === 0) { t.plugins.toolPolicy.write_file = "deny"; yield fail(); } else yield* ok; }, { chain });
  try { await t.run(); assert.ok(t.requests[0].tools.some(tool => tool.name === "write_file")); assert.ok(!t.requests[1].tools.some(tool => tool.name === "write_file")); }
  finally { t.store.close(); }
  const revoked = setup(async function* () { await revoked.plugins.apply(["fake"], ["fake"]); yield fail(); }, { chain });
  try { await revoked.run(); assert.equal(revoked.requests.length, 1); assert.equal(switches(revoked.store).length, 0); }
  finally { revoked.store.close(); }
});

test("cross-provider fallback uses only the explicitly configured active provider", async () => {
  const t = setup(() => [fail()], { chain: [{ model: "second/only", thinking: "low" }] });
  const secondRequests: ProviderRequest[] = [];
  const second: PluginHandle = { ...t.handle, manifest: { ...t.handle.manifest, id: "second", contributes: { providers: ["second"] } }, provider: {
    listModels: async () => [{ id: "second/only", provider: "second", contextWindow: null, thinkingLevels: ["low"] }],
    async *stream(req) { secondRequests.push(req); yield* ok; },
  } };
  t.plugins.add(second);
  try { await t.run(); assert.equal(t.requests.length, 1); assert.deepEqual(secondRequests.map(r => [r.model, r.reasoningEffort]), [["second/only", "low"]]); assert.equal(t.store.requireThread("t").model, "fake/one"); }
  finally { t.store.close(); }
});

test("an account out of quota (usage_limit) switches to the next fallback but is never retried on the same model", async () => {
  const limit: ProviderEvent = { type: "error", message: "You’ve hit your usage limit. Upgrade to Pro or try again at Oct 22nd.", retryable: false, code: "usage_limit" };
  const t = setup((_req, n) => n === 0 ? [limit] : ok, { chain });
  try {
    await t.run();
    assert.deepEqual(t.requests.map(r => r.model), ["fake/one", "fake/two"]);
    assert.equal(switches(t.store).length, 1);
    const [notice] = switches(t.store);
    assert.ok(notice.kind === "notice");
    assert.match(notice.text, /^Provider fallback: fake\/one \(effort: high\) → fake\/two \(effort: low\); usage limit reached or refused by the spend guard/);
    assert.doesNotMatch(notice.text, /retryable provider failure/, "an out-of-quota switch is not called a transient failure");
    assert.equal(t.store.requireThread("t").model, "fake/one", "the owner's selected model is kept");
    assert.equal(t.store.snapshot("t").turns[0].status, "completed");
  } finally { t.store.close(); }
  for (const fallbackChain of [undefined, []]) {
    const u = setup(() => [limit], { chain: fallbackChain });
    try { await u.run(); assert.equal(u.requests.length, 1, "no same-model retry"); assert.equal(u.store.snapshot("t").turns[0].status, "error"); }
    finally { u.store.close(); }
  }
});

test("the switch notice names the failure: a usage limit or spend guard, else a retryable provider failure", () => {
  const from = { model: "a/one", thinking: "high" as const };
  const to = { model: "b/two" };
  assert.equal(fallbackNotice(from, to), "Provider fallback: a/one (effort: high) → b/two (effort: auto); retryable provider failure before any output or tool call.");
  assert.match(fallbackNotice(from, to, "usage_limit"), /→ b\/two \(effort: auto\); usage limit reached or refused by the spend guard/);
  assert.match(fallbackNotice(from, to, null), /retryable provider failure/);
});
