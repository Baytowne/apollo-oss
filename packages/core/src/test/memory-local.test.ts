// The built-in memory backend (memory-local.ts) and how the core picks it: every install has memory with zero setup,
// a running memory plugin always wins, and memory off in Settings means no backend anywhere.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryBackend, MemoryRetainRequest, MemoryWriteScope, PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { LocalMemory, MENTAL_MODELS_CHARS, terms } from "../memory-local.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const A = "project:alpha";
const B = "project:beta";
const G: MemoryWriteScope = { kind: "global" };
const P = (projectTag: string): MemoryWriteScope => ({ kind: "project", projectTag });

/** A backend over a fresh store with a clock that ticks a second per write, so recency is deterministic. */
function local(store = new Store(":memory:")) {
  let t = Date.parse("2026-11-26T00:00:00.000Z");
  const mem = new LocalMemory(store, () => new Date((t += 1_000)));
  let n = 0;
  const save = (content: string, scope: MemoryWriteScope = G, metadata?: Record<string, unknown>, documentId = `doc-${++n}`) =>
    mem.retain({ documentId, content, scope, context: "test", metadata });
  return { store, mem, save };
}

const texts = (rs: { text: string }[]) => rs.map((r) => r.text);

test("search terms are lowercase words without stopwords", () => {
  assert.deepEqual(terms("What is THE staging server called? It's zephyr-2"), ["staging", "server", "called", "zephyr-2"]);
  assert.deepEqual(terms("the and of"), []);
});

test("project isolation: a project's notes are read only in that exact project; global notes everywhere", async () => {
  const { mem, save } = local();
  await save("alpha deploys from the release branch", P(A));
  await save("beta deploys from trunk", P(B));
  await save("the owner prefers short deploy notes", G);
  const inA = texts(await mem.recall({ query: "deploys deploy", scope: { projectTag: A }, maxTokens: 1_000 }));
  assert.ok(inA.includes("alpha deploys from the release branch") && inA.includes("the owner prefers short deploy notes"));
  assert.ok(!inA.some((t) => t.includes("beta")), "another project's note is never recalled");
  const inB = texts(await mem.recall({ query: "deploys deploy", scope: { projectTag: B }, maxTokens: 1_000 }));
  assert.ok(inB.includes("beta deploys from trunk") && inB.includes("the owner prefers short deploy notes") && !inB.some((t) => t.includes("alpha")));
  assert.deepEqual(texts(await mem.recall({ query: "deploys deploy", scope: { projectTag: null }, maxTokens: 1_000 })), ["the owner prefers short deploy notes"], "a plain chat reads global only");
  assert.deepEqual(texts(await mem.recall({ query: "", scope: { projectTag: A, only: "project" }, maxTokens: 1_000 })), ["alpha deploys from the release branch"]);
  assert.deepEqual(texts(await mem.recall({ query: "", scope: { projectTag: A, only: "global" }, maxTokens: 1_000 })), ["the owner prefers short deploy notes"]);
  await assert.rejects(mem.recall({ query: "", scope: { projectTag: null, only: "project" }, maxTokens: 1_000 }), /no current project/);
  await assert.rejects(mem.recall({ query: "", scope: { projectTag: "alpha" }, maxTokens: 1_000 }), /invalid project tag/);
  const tags = (await mem.recall({ query: "", scope: { projectTag: A }, maxTokens: 1_000 })).map((r) => r.tags);
  assert.deepEqual(tags, [["scope:global"], [A]], "the same scope tags the Hindsight backend writes, so scope labels read alike");
});

test("retain replaces by document id and keeps the note's id; empty content is a no-op", async () => {
  const { store, mem, save } = local();
  await save("first version", P(A), undefined, "doc-x");
  const [before] = await mem.recall({ query: "", scope: { projectTag: A }, maxTokens: 1_000 });
  await save("second version", P(A), undefined, "doc-x");
  const after = await mem.recall({ query: "", scope: { projectTag: A }, maxTokens: 1_000 });
  assert.deepEqual(texts(after), ["second version"]);
  assert.equal(after[0].id, before.id);
  assert.equal(store.memoryCount(), 1);
  await save("   ", G);
  await mem.retain({ documentId: "", content: "no document", scope: G, context: "" });
  assert.equal(store.memoryCount(), 1, "nothing saved for empty content or a missing document id, and nothing thrown");
});

test("invalidate removes notes from recall but keeps them archived; unknown ids fail alone", async () => {
  const { store, mem, save } = local();
  await save("the staging server is zephyr", G);
  await save("the build runs on node 24", G);
  const [zephyr] = await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 1_000 });
  assert.deepEqual(await mem.invalidate([zephyr.id, "nope"], "the owner asked to forget"), [{ id: zephyr.id, ok: true }, { id: "nope", ok: false, error: "no such memory" }]);
  assert.deepEqual(await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 1_000 }), []);
  assert.deepEqual(texts(await mem.recall({ query: "", scope: { projectTag: null }, maxTokens: 1_000 })), ["the build runs on node 24"]);
  assert.equal(store.memoryCount({ archived: true }), 1, "the row is archived, not deleted");
  assert.equal(store.memoryCount(), 2);
});

test("recall respects maxTokens at about four characters a token; a single long note is cut to fit", async () => {
  const { mem, save } = local();
  for (let i = 0; i < 10; i++) await save(`note ${i} about zephyr ${"x".repeat(390)}`, G);
  const some = await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 250 });
  assert.equal(some.length, 2);
  assert.ok(some.reduce((n, r) => n + r.text.length, 0) <= 1_000);
  const one = await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 20 });
  assert.equal(one.length, 1);
  assert.ok(one[0].text.length <= 80 && one[0].text.endsWith("…[truncated]"));
});

test("an empty query returns the newest notes in scope; matches rank by terms, then recency", async () => {
  const { mem, save } = local();
  await save("old zephyr staging note", G);
  await save("middle zephyr note", G);
  await save("newest unrelated note", G);
  assert.deepEqual(texts(await mem.recall({ query: "", scope: { projectTag: null }, maxTokens: 1_000 })), ["newest unrelated note", "middle zephyr note", "old zephyr staging note"]);
  assert.deepEqual(texts(await mem.recall({ query: "the and", scope: { projectTag: null }, maxTokens: 1_000 }))[0], "newest unrelated note", "stopwords only reads as empty");
  assert.deepEqual(texts(await mem.recall({ query: "zephyr staging", scope: { projectTag: null }, maxTokens: 1_000 })), ["old zephyr staging note", "middle zephyr note"]);
  assert.deepEqual(await mem.recall({ query: "kubernetes", scope: { projectTag: null }, maxTokens: 1_000 }), [], "nothing matches: nothing recalled");
});

test("recall reads world and experience by default; observations only when asked", async () => {
  const { mem, save } = local();
  await save("an observed zephyr fact", G, { kind: "observation" });
  await save("a zephyr world fact", G, { kind: "world" });
  await save("a zephyr experience", G, { kind: "bogus" });
  const byDefault = await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 1_000 });
  assert.deepEqual(byDefault.map((r) => r.type).sort(), ["experience", "world"]);
  assert.equal((await mem.recall({ query: "zephyr", scope: { projectTag: null }, maxTokens: 1_000, types: ["world", "experience", "observation"] })).length, 3);
});

test("mental models: the scope's newest explicit notes, one line each, bounded; null when there are none", async () => {
  const { mem, save } = local();
  assert.equal(await mem.mentalModels(null), null);
  await save("User: hi\n\nAssistant: hello", G, { channel: "app" });
  assert.equal(await mem.mentalModels(null), null, "automatic exchanges are recalled per turn, not kept in the standing prompt");
  await save("owner prefers dark mode", G, { channel: "remember", kind: "world" });
  await save("alpha uses pnpm\nand node 24", P(A), { channel: "remember" });
  await save("beta uses yarn", P(B), { channel: "remember" });
  const inA = (await mem.mentalModels(A))!;
  assert.match(inA, /^<mental_models>\n[\s\S]*\n<\/mental_models>$/);
  assert.match(inA, /- \[experience\] alpha uses pnpm and node 24 \(scope: project:alpha\)/);
  assert.match(inA, /- \[world\] owner prefers dark mode \(scope: global\)/);
  assert.ok(inA.indexOf("alpha uses pnpm") < inA.indexOf("dark mode"), "newest first");
  assert.doesNotMatch(inA, /beta|Assistant: hello/);
  assert.doesNotMatch((await mem.mentalModels(null))!, /alpha|beta/);
  for (let i = 0; i < 200; i++) await save(`fact ${i} ${"y".repeat(300)}`, G, { channel: "remember" });
  const big = (await mem.mentalModels(A))!;
  assert.ok(big.length <= MENTAL_MODELS_CHARS, `bounded (${big.length})`);
  assert.ok(big.endsWith("</mental_models>"));
});

test("notes survive a restart of the same home's database", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-localmem-"));
  try {
    const first = local(new Store(join(home, "apollo.db")));
    await first.save("the staging server is zephyr", P(A));
    first.store.close();
    const again = new Store(join(home, "apollo.db"));
    assert.deepEqual(texts(await new LocalMemory(again).recall({ query: "zephyr", scope: { projectTag: A }, maxTokens: 500 })), ["the staging server is zephyr"]);
    again.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------- wiring: which backend the agent, the memory tool and Settings get ----------

const done = (): ProviderEvent => ({ type: "done", finishReason: "stop", usage: null });
const toolCall = (id: string, input: unknown): ProviderEvent => ({ type: "tool_call", id, name: "memory", arguments: JSON.stringify(input) });
const finish = (): ProviderEvent => ({ type: "done", finishReason: "tool_calls", usage: null });

/** A core with one model plugin that serves no memory, the built-in backend set as bin.ts sets it, and four chats. */
function core(opts: { pluginMemory?: MemoryBackend | null; extra?: PluginHandle; home?: string } = {}) {
  const store = new Store(opts.home ? join(opts.home, "apollo.db") : ":memory:");
  const requests: ProviderRequest[] = [];
  /** The memory tool call the next turn's first request answers with (chats speak one at a time); then plain text. */
  let pending: unknown = null;
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [], memory: !!opts.pluginMemory } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        const input = pending;
        if (input && req.messages.at(-1)?.role === "user") {
          pending = null;
          yield toolCall(`c${requests.length}`, input);
          yield finish();
          return;
        }
        yield { type: "text", text: "ok" };
        yield done();
      },
    },
    runnerProvider: null,
    memory: opts.pluginMemory ?? null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  if (opts.extra) plugins.add(opts.extra);
  plugins.localMemory = new LocalMemory(store);
  const runner: Runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async (path) => (path.startsWith("/home/u/") ? { kind: "dir", size: 0 } : null),
    listDir: async () => [],
    home: async () => "/home/u",
  };
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const chat = (id: string, label: string | null) => {
    const now = new Date().toISOString();
    const thread: Thread = {
      id, title: id, projectRoot: label ? `/home/u/${label}` : null, projectLabel: label, connectionId: "c1", model: "fake/test",
      mode: "normal", autonomy: "low", status: "idle", createdAt: now, updatedAt: now, usage: null,
    };
    store.appendEvent({ type: "thread/created", thread });
  };
  chat("a1", "alpha");
  chat("a2", "alpha");
  chat("b1", "beta");
  chat("plain", null);
  const say = async (thread: string, text: string, tool?: unknown) => {
    pending = tool ?? null;
    const from = requests.length;
    agent.prompt(thread, text);
    await agent.whenIdle(thread);
    await new Promise((r) => setImmediate(r));
    return requests.slice(from);
  };
  return { store, agent, plugins, requests, say };
}

const sent = (rs: ProviderRequest[]) => JSON.stringify(rs);

test("no memory plugin: chats get the built-in memory, saved in one chat and recalled in another, never across projects", async () => {
  const c = core();
  assert.deepEqual(c.plugins.memoryStatus(), { backend: "builtin" });
  const first = await c.say("a1", "remember that the staging server is called zephyr", { op: "remember", text: "the staging server is called zephyr" });
  assert.ok(first[0].tools?.some((t) => t.name === "memory"), "the memory tool is offered with no plugin");
  const call = c.store.items("a1").find((i) => i.kind === "tool_call");
  assert.equal(call?.kind === "tool_call" && call.output, "saved to project:alpha memory: the staging server is called zephyr");
  await c.say("a1", "also remember I like dark mode everywhere", { op: "remember", text: "the owner likes dark mode everywhere", scope: "global" });

  const second = await c.say("a2", "what is the staging server called?");
  assert.match(sent(second), /the staging server is called zephyr/, "a second chat on the same project recalls it");
  const recalled = second[0].messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
  assert.match(recalled, /<memories>[\s\S]*staging server is called zephyr \(scope: project:alpha\)/, "per-turn recall on the user message, not only the mental models");
  assert.match(sent(second), /dark mode everywhere/);
  const other = await c.say("b1", "what is the staging server called?");
  assert.doesNotMatch(sent(other), /zephyr/, "another project never sees it, in recall or mental models");
  assert.match(sent(other), /dark mode everywhere/, "global memory reaches every chat");
  const plain = await c.say("plain", "what is the staging server called?");
  assert.doesNotMatch(sent(plain), /zephyr/);

  const listed = await c.agent.memory.tool(c.store.getThread("a2")!, { op: "list", query: "staging server" });
  assert.match(listed.output as string, /staging server is called zephyr \(scope: project:alpha/);
  assert.ok(c.store.memoryCount() >= 2, "automatic retention lands in the built-in store too");
  c.store.close();
});

test("a running memory plugin always wins over the built-in store", async () => {
  const kept: MemoryRetainRequest[] = [];
  const pluginMemory: MemoryBackend = { recall: async () => [], retain: async (r) => void kept.push(r), mentalModels: async () => null, invalidate: async () => [] };
  const c = core({ pluginMemory });
  assert.deepEqual(c.plugins.memoryStatus(), { backend: "plugin", pluginId: "fake" });
  assert.equal(c.plugins.memoryBackend(), pluginMemory);
  await c.say("a1", "remember zephyr", { op: "remember", text: "the staging server is called zephyr" });
  assert.ok(kept.some((r) => r.content.includes("zephyr")), "the plugin got the note");
  assert.equal(c.store.memoryCount(), 0, "nothing reached the built-in store");
  c.store.close();
});

test("an enabled memory plugin that is not serving leaves memory unavailable instead of splitting notes into the built-in store", async () => {
  const stuck: PluginHandle = {
    manifest: { id: "hindsight-memory", version: "0.1.0", protocolVersion: 1, server: "s.js", permissions: [], contributes: { memory: true } },
    state: "active", error: null, provider: null, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  };
  const c = core({ extra: stuck });
  assert.deepEqual(c.plugins.memoryStatus(), { backend: "unavailable", pluginId: "hindsight-memory" });
  assert.equal(c.plugins.memoryBackend(), null);
  const r = await c.say("a1", "hello there");
  assert.ok(!r[0].tools?.some((t) => t.name === "memory"));
  assert.equal(c.store.memoryCount(), 0);
  c.store.close();
});

test("memory off in Settings: no backend anywhere, nothing saved, and the status says off", async () => {
  const c = core();
  c.plugins.memoryEnabled = false;
  assert.equal(c.plugins.memoryBackend(), null);
  assert.deepEqual(c.plugins.memoryStatus(), { backend: "off" });
  const r = await c.say("a1", "remember the staging server is zephyr");
  assert.ok(!r[0].tools?.some((t) => t.name === "memory"), "no memory tool");
  assert.doesNotMatch(sent(r), /Memory: memory is Apollo.s own memory/, "no memory guidance for a hidden tool");
  assert.equal(c.store.memoryCount(), 0, "no automatic retention either");
  assert.deepEqual(await c.agent.memory.tool(c.store.getThread("a1")!, { op: "list" }), { output: "memory is unavailable: it is off in Settings or the memory plugin is not running.", isError: true });
  c.store.close();
});

test("a fresh home with no plugins: save, restart, recall", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-fresh-mem-"));
  try {
    const one = core({ home });
    await one.say("a1", "remember zephyr", { op: "remember", text: "the staging server is called zephyr" });
    one.store.close();
    const two = core({ home });
    // core() recreates the four chats in the reopened home; their creation events replace the same ids.
    const r = await two.say("a2", "what is the staging server called?");
    assert.match(sent(r), /the staging server is called zephyr/);
    two.store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
