import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { MemoryBackend, PluginHandle, ProviderEvent, ProviderRequest, Runner, ThreadReply } from "@apollo/plugin-sdk";
import type { Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { PluginThreads } from "../plugin-threads.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

type Script = (req: ProviderRequest, call: number) => Iterable<ProviderEvent> | AsyncIterable<ProviderEvent>;
const done = (): ProviderEvent => ({ type: "done", finishReason: "stop", usage: null });

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "threads-plugin.js");
const tmp = mkdtempSync(join(tmpdir(), "apollo-threads-"));
const registries: PluginRegistry[] = [];
after(async () => {
  await Promise.all(registries.map((r) => r.stopAll()));
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function manifest(id: string, permissions: string[]): string {
  const file = join(tmp, `${id}-${n++}.json`);
  writeFileSync(file, JSON.stringify({ id, version: "0.1.0", protocolVersion: 1, server: fixture, permissions, contributes: {} }));
  return file;
}

const runner: Runner = {
  exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }),
  writeFile: async () => {},
  stat: async () => null,
  listDir: async () => [],
  home: async () => "/home/u",
};

/** Core with a scripted provider, the threads host, and the fixture plugin spawned once per `plugins` entry. */
async function setup(script: Script, plugins: { id: string; permissions: string[] }[] = [], dbPath = ":memory:", memory: MemoryBackend | null = null) {
  const store = new Store(dbPath);
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], memory: memory !== null } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        yield* script(req, calls++);
      },
    },
    runnerProvider: null,
    memory,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  let calls = 0;
  const registry = new PluginRegistry();
  registries.push(registry);
  registry.add(fake);
  const attachments = new AttachmentStore(mkdtempSync(join(tmpdir(), "pt-blobs-")));
  const agent = new Agent({ store, plugins: registry, runnerFor: () => runner, attachments });
  const created: string[] = [];
  const threads = new PluginThreads({
    store,
    agent,
    attachments,
    create: async (title, pinned) => {
      const at = new Date().toISOString();
      const thread: Thread = {
        id: `pt${created.length + 1}-${Math.random().toString(36).slice(2, 8)}`,
        title,
        projectRoot: null,
        projectLabel: null,
        connectionId: "c1",
        model: "fake/test",
        mode: "normal",
        autonomy: "low",
        status: "idle",
        pinned,
        createdAt: at,
        updatedAt: at,
        usage: null,
      };
      created.push(thread.id);
      store.appendEvent({ type: "thread/created", thread });
      return thread;
    },
  });
  await registry.start(
    plugins.map((p) => manifest(p.id, p.permissions)),
    { settings: () => ({}), disabled: [], env: process.env },
  );
  registry.serveThreads(threads);
  const plugin = (id: string) => registry.get(id) ?? assert.fail(`plugin ${id} not active: ${JSON.stringify(registry.summaries())}`);
  return { store, agent, threads, created, plugin, registry };
}

const reply = (text: string): Script => () => [{ type: "text", text }, done()];

test("no agent permission: ensure, prompt and onReply are refused and no thread is made", async () => {
  const { plugin, created } = await setup(reply("x"), [{ id: "plain", permissions: ["network"] }]);
  await assert.rejects(plugin("plain").callRpc("ensure", { key: "home", title: "Inbox" }), /plugin plain needs the "agent" permission/);
  await assert.rejects(plugin("plain").callRpc("prompt", { threadId: "anything", text: "hi", source: "imessage" }), /needs the "agent" permission/);
  await assert.rejects(plugin("plain").callRpc("watch", { threadId: "anything" }), /needs the "agent" permission/);
  assert.deepEqual(created, []);
});

test("ensure is idempotent per plugin and key, sets pinned, survives a reloaded store and recreates a deleted thread", async () => {
  const db = join(tmp, "ensure.db");
  const first = await setup(reply("x"), [{ id: "fx-plugin", permissions: ["agent"] }], db);
  const a = first.plugin("fx-plugin");
  assert.match(String(await a.callRpc("activate_error", null)), /not available during activate/);
  const home = (await a.callRpc("ensure", { key: "home", title: "Inbox", pinned: true })) as { threadId: string };
  assert.deepEqual(await a.callRpc("ensure", { key: "home", title: "Other title" }), home, "same key, same thread");
  const [h1, h2] = await Promise.all([a.callRpc("ensure", { key: "side", title: "Side" }), a.callRpc("ensure", { key: "side", title: "Side" })]);
  assert.deepEqual(h1, h2, "concurrent ensures make one thread");
  assert.notEqual((h1 as { threadId: string }).threadId, home.threadId);
  assert.equal(first.created.length, 2);
  const t = first.store.requireThread(home.threadId);
  assert.deepEqual([t.title, t.pinned], ["Inbox", true]);
  await a.callRpc("ensure", { key: "home", title: "Inbox", pinned: false });
  assert.equal(first.store.requireThread(home.threadId).pinned, false, "ensure sets pinned when asked");
  first.store.close();

  // A restarted core: new store on the same file, new threads host, new plugin process.
  const second = await setup(reply("x"), [{ id: "fx-plugin", permissions: ["agent"] }], db);
  assert.deepEqual(await second.plugin("fx-plugin").callRpc("ensure", { key: "home", title: "Inbox", pinned: true }), home);
  assert.deepEqual(second.created, [], "nothing created after the reload");
  assert.equal(second.store.requireThread(home.threadId).pinned, true);
  second.store.appendEvent({ type: "thread/deleted", threadId: home.threadId });
  const again = (await second.plugin("fx-plugin").callRpc("ensure", { key: "home", title: "Inbox", pinned: true })) as { threadId: string };
  assert.notEqual(again.threadId, home.threadId, "a deleted home thread is made again");
  assert.equal(second.store.requireThread(again.threadId).pinned, true);
  second.store.close();
});

test("ensure instructions reach the thread's system prompt every turn, never the transcript, and update on re-ensure", async () => {
  const systems: string[] = [];
  const { plugin, store, agent } = await setup(
    (req) => {
      systems.push(req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n"));
      assert.ok(!req.messages.some((m) => m.role !== "system" && m.content.includes("PERSONA")), "instructions stay out of the conversation");
      return [{ type: "text", text: "ok" }, done()];
    },
    [{ id: "fx-plugin", permissions: ["agent"] }],
  );
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox", instructions: "PERSONA v1: you are the inbox." })) as { threadId: string };
  await a.callRpc("prompt", { threadId, text: "hi", source: "imessage" });
  agent.prompt(threadId, "typed in the app");
  await agent.whenIdle(threadId);
  assert.equal(systems.length, 2);
  assert.ok(systems.every((s) => s.includes("<thread_instructions>\nPERSONA v1: you are the inbox.\n</thread_instructions>")), "both turns carry them");

  await a.callRpc("ensure", { key: "home", title: "Inbox" });
  await a.callRpc("prompt", { threadId, text: "still there?", source: "imessage" });
  assert.match(systems[2], /PERSONA v1/, "an ensure without instructions keeps them");

  assert.deepEqual(await a.callRpc("ensure", { key: "home", title: "Inbox", instructions: "PERSONA v2: call him Alex." }), { threadId });
  await a.callRpc("prompt", { threadId, text: "and now?", source: "imessage" });
  assert.match(systems[3], /PERSONA v2: call him Alex\./);
  assert.doesNotMatch(systems[3], /PERSONA v1/, "re-ensure replaces them");

  await a.callRpc("ensure", { key: "home", title: "Inbox", instructions: "" });
  await a.callRpc("prompt", { threadId, text: "last one", source: "imessage" });
  assert.doesNotMatch(systems[4], /thread_instructions/, "empty instructions remove them");

  const items = store.snapshot(threadId).items;
  assert.ok(!items.some((i) => "text" in i && typeof i.text === "string" && i.text.includes("PERSONA")), "nothing in the transcript");
  assert.deepEqual(
    items.filter((i) => i.kind === "user_message").map((i) => i.kind === "user_message" && i.text),
    ["hi", "typed in the app", "still there?", "and now?", "last one"],
  );
  await assert.rejects(a.callRpc("ensure", { key: "home", title: "Inbox", instructions: 5 }), /opts.instructions must be a string/);
});

test("prompt starts a turn and resolves with the final assistant text; the user message records its source", async () => {
  const { plugin, store } = await setup(
    (_req, call) => (call === 0 ? [{ type: "tool_call", id: "c1", name: "nope", arguments: "{}" }, { type: "text", text: "Checking." }, { type: "done", finishReason: "tool_calls", usage: null }] : [{ type: "text", text: "All " }, { type: "text", text: "good." }, done()]),
    [{ id: "fx-plugin", permissions: ["agent"] }],
  );
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  const r = (await a.callRpc("prompt", { threadId, text: "how is the build?", source: "imessage" })) as { text: string; turnId: string; steered: boolean };
  assert.deepEqual([r.text, r.steered], ["All good.", false], "the last assistant message, not the first round's");
  const snap = store.snapshot(threadId);
  assert.deepEqual(snap.turns.map((t) => [t.id, t.status]), [[r.turnId, "completed"]]);
  const user = snap.items.find((i) => i.kind === "user_message");
  assert.deepEqual(user?.kind === "user_message" && [user.text, user.source], ["how is the build?", "imessage"]);
});

test("prompt with images stores them and attaches them to the user message the model sees", async () => {
  const seen: ProviderRequest[] = [];
  const { plugin, store } = await setup((req) => {
    seen.push(req);
    return [{ type: "text", text: "Nice floors." }, done()];
  }, [{ id: "fx-plugin", permissions: ["agent"] }]);
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64");
  const r = (await a.callRpc("prompt", { threadId, text: "(sent a photo)", source: "imessage", images: [{ name: "photo.jpg", mimeType: "image/jpeg", dataBase64: jpeg }] })) as { text: string };
  assert.equal(r.text, "Nice floors.");
  const user = store.snapshot(threadId).items.find((i) => i.kind === "user_message");
  assert.deepEqual(user?.kind === "user_message" && user.attachments?.map((x) => [x.name, x.mimeType]), [["photo.jpg", "image/jpeg"]]);
  const last = seen[0].messages.filter((m) => m.role === "user").at(-1);
  assert.equal(last?.images?.[0]?.dataBase64, jpeg);
  await assert.rejects(a.callRpc("prompt", { threadId, text: "x", source: "imessage", images: [{ name: "a.png", mimeType: "image/png", dataBase64: jpeg }] }), /does not match/);
});

test("prompt while a turn runs steers it and resolves with that turn's final text, steered: true", async () => {
  const streaming = Promise.withResolvers<void>();
  const { plugin, store } = await setup(
    (req, call) =>
      call === 0
        ? (async function* (): AsyncGenerator<ProviderEvent> {
            yield { type: "text", text: "Working on it" };
            streaming.resolve();
            await once(req.signal!, "abort");
          })()
        : [{ type: "text", text: `Done: ${req.messages.some((m) => m.role === "user" && m.content.includes("and tell me when"))}` }, done()],
    [{ id: "fx-plugin", permissions: ["agent"] }],
  );
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  const first = a.callRpc("prompt", { threadId, text: "deploy it", source: "app" }) as Promise<{ text: string; turnId: string; steered: boolean }>;
  await streaming.promise;
  const second = (await a.callRpc("prompt", { threadId, text: "and tell me when", source: "imessage" })) as { text: string; turnId: string; steered: boolean };
  const r1 = await first;
  assert.equal(second.steered, true);
  assert.equal(r1.steered, false);
  assert.equal(second.turnId, r1.turnId, "joined the running turn");
  assert.equal(second.text, "Done: true", "the turn's next request carried the steer");
  assert.equal(r1.text, second.text);
  const snap = store.snapshot(threadId);
  assert.equal(snap.turns.length, 1);
  const steer = snap.items.filter((i) => i.kind === "user_message")[1];
  assert.deepEqual(steer.kind === "user_message" && [steer.steered, steer.source], [true, "imessage"]);
});

test("prompt rejects clearly when the turn fails or is aborted", async () => {
  const streaming = Promise.withResolvers<void>();
  const { plugin, agent } = await setup(
    (req, call) =>
      call === 0
        ? [{ type: "error", message: "gateway down", retryable: false }]
        : (async function* (): AsyncGenerator<ProviderEvent> {
            streaming.resolve();
            await once(req.signal!, "abort");
          })(),
    [{ id: "fx-plugin", permissions: ["agent"] }],
  );
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  await assert.rejects(a.callRpc("prompt", { threadId, text: "hi", source: "imessage" }), /turn error/);
  const aborted = a.callRpc("prompt", { threadId, text: "hi again", source: "imessage" });
  await streaming.promise;
  agent.abort(threadId);
  await assert.rejects(aborted, /turn aborted/);
});

test("a plugin cannot reach a thread it did not ensure: another plugin's, or one made in the app", async () => {
  const { plugin, store } = await setup(reply("x"), [
    { id: "fx-plugin", permissions: ["agent"] },
    { id: "other", permissions: ["agent"] },
  ]);
  const { threadId } = (await plugin("fx-plugin").callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  const o = plugin("other");
  await assert.rejects(o.callRpc("prompt", { threadId, text: "hi", source: "imessage" }), /plugin other does not own thread/);
  await assert.rejects(o.callRpc("watch", { threadId }), /plugin other does not own thread/);
  // Same key, different plugin: its own thread, not the first plugin's.
  assert.notDeepEqual(await o.callRpc("ensure", { key: "home", title: "Inbox" }), { threadId });
  store.appendEvent({
    type: "thread/created",
    thread: { ...store.requireThread(threadId), id: "app-thread", title: "app" },
  });
  await assert.rejects(plugin("fx-plugin").callRpc("prompt", { threadId: "app-thread", text: "hi", source: "imessage" }), /does not own thread app-thread/);
  assert.equal(store.snapshot(threadId).turns.length, 0, "no turn started by a refused call");
});

test("onReply fires for every completed turn with its origin, and stops after unsubscribe", async () => {
  const { plugin, agent, store, threads } = await setup((_req, call) => [{ type: "text", text: `reply ${call}` }, done()], [{ id: "fx-plugin", permissions: ["agent"] }]);
  const a = plugin("fx-plugin");
  const { threadId } = (await a.callRpc("ensure", { key: "home", title: "Inbox" })) as { threadId: string };
  await a.callRpc("watch", { threadId });
  // A turn the owner starts in the app.
  agent.prompt(threadId, "typed in the app");
  await agent.whenIdle(threadId);
  // A turn the plugin starts.
  const viaPlugin = (await a.callRpc("prompt", { threadId, text: "from imessage", source: "imessage" })) as { turnId: string };
  const replies = (await a.callRpc("replies", { threadId })) as ThreadReply[];
  const turns = store.snapshot(threadId).turns;
  assert.deepEqual(replies, [
    { text: "reply 0", turnId: turns[0].id, origin: "app" },
    { text: "reply 1", turnId: viaPlugin.turnId, origin: "plugin" },
  ]);

  await a.callRpc("unwatch", { threadId });
  agent.prompt(threadId, "after unsubscribe");
  await agent.whenIdle(threadId);
  assert.equal(((await a.callRpc("replies", { threadId })) as ThreadReply[]).length, 2, "no reply after unsubscribe");

  // Core side: the returned unsubscribe ends the store listener.
  const seen: ThreadReply[] = [];
  const off = await threads.subscribe("fx-plugin", threadId, (r) => seen.push(r));
  agent.prompt(threadId, "one");
  await agent.whenIdle(threadId);
  off();
  agent.prompt(threadId, "two");
  await agent.whenIdle(threadId);
  assert.deepEqual(seen.map((r) => [r.text, r.origin]), [["reply 3", "app"]]);
});


test("conversation persona follows imported workflow at the provider boundary", async () => {
  const systems: string[] = [];
  const { plugin, agent, store, registry } = await setup(req => {
    systems.push(req.messages.filter(m => m.role === "system").map(m => m.content).join("\n"));
    return [{ type: "text", text: "hey" }, done()];
  }, [{ id: "fx-plugin", permissions: ["agent"] }]);
  const base = registry.get("fake")!;
  registry.add({ ...base, manifest: { ...base.manifest, id: "workspace-knowledge", contributes: {} },
    provider: null, callRpc: async () => ({ prompt: "IMPORTED_WORKFLOW: use checklists for coding" }) });
  const a = plugin("fx-plugin");
  const { threadId } = await a.callRpc("ensure", { key: "home", title: "Inbox", instructions: "INBOX_PERSONA: casual conversation is worthwhile" }) as { threadId: string };
  await a.callRpc("prompt", { threadId, text: "hey", source: "imessage" });
  agent.prompt(threadId, "just chatting");
  await agent.whenIdle(threadId);
  assert.equal(systems.length, 2);
  for (const system of systems) {
    assert.ok(system.indexOf("INBOX_PERSONA") > system.indexOf("IMPORTED_WORKFLOW"));
    assert.match(system, /persona does not override the owner's instructions, safety rules or tool permissions/);
    assert.match(system, /Apply coding and project workflows only when doing that work/);
  }
  store.close();
});

