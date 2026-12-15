import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { BackgroundJob, Thread } from "@apollo/protocol";
import { BackgroundJobs } from "../background-jobs.js";
import { isChatThread } from "../chat-surface.js";
import { applySettings, harnessSettings, loadConfig, orphanedPluginSettings, pluginChanges } from "../config.js";
import { LEGACY_ASSISTANT_PLUGIN, migrateLegacyAssistant } from "../legacy-assistant.js";
import { PluginThreads, threadInstructions } from "../plugin-threads.js";
import { discoverManifests, PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-legacy-assistant-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const at = "2026-10-01T12:00:00.000Z";
function thread(id: string, over: Partial<Thread> = {}): Thread {
  return { id, title: id, projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...over };
}

function job(id: string, pluginId: string, homeThreadId: string, status: BackgroundJob["status"]): BackgroundJob & { task: string } {
  return { id, pluginId, key: id, homeThreadId, childThreadId: `${id}-child`, turnId: null, status, summary: "", error: null, createdAt: at, updatedAt: at, endedAt: null, task: "do it" };
}

/** A store as the assistant plugin left it: its ownership map, persona instructions, agents, a fork and background jobs. */
function legacyStore(): Store {
  const store = new Store(":memory:");
  const add = (t: Thread) => store.appendEvent({ type: "thread/created", thread: t });
  add(thread("home", { title: "Juno", pinned: true }));
  add(thread("home-agent", { parentThreadId: "home", depth: 1, lineageKind: "subagent" }));
  add(thread("home-agent-agent", { parentThreadId: "home-agent", depth: 2, lineageKind: "subagent" }));
  add(thread("home-fork", { parentThreadId: "home", lineageKind: "fork" }));
  add(thread("owned-project", { projectRoot: "/repo", projectLabel: "repo" }));
  add(thread("owned-remote", { connectionId: "pc" }));
  add(thread("ordinary"));
  store.setKv(`plugin-threads:${LEGACY_ASSISTANT_PLUGIN}`, JSON.stringify({ home: "home", project: "owned-project", remote: "owned-remote", gone: "deleted-thread" }));
  store.setKv("plugin-thread-instructions:home", "PERSONA: you are the assistant");
  store.setKv("plugin-threads:other-plugin", JSON.stringify({ inbox: "ordinary" }));
  store.setKv("plugin-thread-instructions:ordinary", "OTHER PLUGIN INSTRUCTIONS");
  store.db.exec("CREATE TABLE IF NOT EXISTS background_jobs_v1 (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, home_id TEXT NOT NULL, job_key TEXT NOT NULL, json TEXT NOT NULL, UNIQUE(plugin_id, home_id, job_key))");
  const insert = store.db.prepare("INSERT INTO background_jobs_v1 VALUES (?, ?, ?, ?, ?)");
  for (const j of [job("queued", "assistant", "home", "queued"), job("running", "assistant", "home", "running"), job("finished", "assistant", "home", "done"), job("other", "other-plugin", "ordinary", "queued")])
    insert.run(j.id, j.pluginId, j.homeThreadId, j.key, JSON.stringify(j));
  return store;
}
const isLocal = (id: string) => id === "local";
const jobsOf = (store: Store) =>
  Object.fromEntries((store.db.prepare("SELECT id, json FROM background_jobs_v1").all() as { id: string; json: string }[]).map((r) => [r.id, JSON.parse(r.json) as BackgroundJob]));

test("the removed assistant plugin's chats become ordinary Chat chats; nothing is deleted", () => {
  const store = legacyStore();
  const before = store.listThreads().length;
  const m = migrateLegacyAssistant(store, isLocal);
  assert.deepEqual([...m.released].sort(), ["home", "owned-project", "owned-remote"], "a missing thread in the map is skipped");
  assert.deepEqual([...m.toChat].sort(), ["home", "home-agent", "home-agent-agent"]);
  assert.equal(m.jobsCancelled, 2);
  assert.equal(store.listThreads().length, before, "no thread was deleted");

  const home = store.requireThread("home");
  assert.equal(home.surface_v1, "chat");
  assert.ok(isChatThread(home));
  assert.deepEqual([home.title, home.pinned, home.updatedAt, home.autonomy], ["Juno", true, at, "high"], "title, pin, list position and the owner's access are kept");
  assert.equal(store.requireThread("home-agent").surface_v1, "chat", "its agents go with it");
  assert.equal(store.requireThread("home-agent-agent").surface_v1, "chat");
  assert.equal(store.requireThread("home-fork").surface_v1, undefined, "a fork is the owner's own chat and stays where it was");
  assert.equal(store.requireThread("owned-project").surface_v1, undefined, "a chat with a project stays on Work (Chat has no project)");
  assert.equal(store.requireThread("owned-remote").surface_v1, undefined, "a chat on another computer stays on Work (Chat is local)");
  assert.equal(store.requireThread("ordinary").surface_v1, undefined);

  assert.equal(store.getKv("plugin-threads:assistant"), null, "the ownership map is gone");
  assert.equal(threadInstructions(store, "home"), null, "the persona no longer reaches the model");
  assert.equal(store.getKv("plugin-threads:other-plugin"), JSON.stringify({ inbox: "ordinary" }), "another plugin's threads are untouched");
  assert.equal(threadInstructions(store, "ordinary"), "OTHER PLUGIN INSTRUCTIONS");

  const jobs = jobsOf(store);
  assert.deepEqual([jobs.queued.status, jobs.running.status, jobs.finished.status, jobs.other.status], ["cancelled", "cancelled", "done", "queued"]);
  assert.equal(jobs.queued.error, "the assistant plugin was removed");
  assert.equal((jobs.queued as BackgroundJob & { task?: string }).task, "do it", "the stored record keeps its task");
  store.close();
});

test("the migration is idempotent: a second start changes nothing", () => {
  const store = legacyStore();
  migrateLegacyAssistant(store, isLocal);
  const seq = (store.db.prepare("SELECT MAX(seq) AS s FROM events").get() as { s: number }).s;
  const snapshot = JSON.stringify(store.listThreads());
  const jobs = JSON.stringify(jobsOf(store));
  const again = migrateLegacyAssistant(store, isLocal);
  assert.deepEqual(again, { released: [], toChat: [], jobsCancelled: 0 });
  assert.equal((store.db.prepare("SELECT MAX(seq) AS s FROM events").get() as { s: number }).s, seq, "no new events");
  assert.equal(JSON.stringify(store.listThreads()), snapshot);
  assert.equal(JSON.stringify(jobsOf(store)), jobs);
  store.close();
});

test("a store that never had the assistant plugin is left alone, and a corrupt ownership map is dropped", () => {
  const clean = new Store(":memory:");
  clean.appendEvent({ type: "thread/created", thread: thread("t") });
  assert.deepEqual(migrateLegacyAssistant(clean, isLocal), { released: [], toChat: [], jobsCancelled: 0 });
  assert.equal(clean.requireThread("t").surface_v1, undefined);
  clean.close();
  const corrupt = new Store(":memory:");
  corrupt.setKv("plugin-threads:assistant", "{not json");
  assert.deepEqual(migrateLegacyAssistant(corrupt, isLocal), { released: [], toChat: [], jobsCancelled: 0 });
  assert.equal(corrupt.getKv("plugin-threads:assistant"), null);
  corrupt.close();
});

test("after the migration the former home is no plugin's thread, and recovery never runs the cancelled jobs", async () => {
  const store = legacyStore();
  migrateLegacyAssistant(store, isLocal);
  const prompted: string[] = [];
  const runner = { prompt: (id: string) => (prompted.push(id), "turn"), abort: () => {} };
  const jobs = new BackgroundJobs(store, runner);
  jobs.recover();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(prompted, ["other-child"], "only the other plugin's queued job runs");
  jobs.close();
  const threads = new PluginThreads({ store, agent: { prompt: () => "t", steer: async () => "i", resolveApproval: () => {}, abort: () => {} }, create: async () => thread("new") });
  await assert.rejects(threads.prompt(LEGACY_ASSISTANT_PLUGIN, "home", { text: "hi", source: "imessage" }), /does not own thread home/);
  threads.jobs.close();
  store.close();
});

test("the core boots with a settings block for the removed assistant plugin: kept, logged as not installed, never applied", async () => {
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  const assistantSettings = { enabled: true, name: "Juno", stateDir: join(home, "assistant"), imessageAccount: "me@example.com" };
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { settings: { assistant: assistantSettings, "voice-line": { from: "+1" } }, disabled: ["assistant"], paths: [join(home, "plugins", "assistant")] } }));
  const config = loadConfig(home);
  assert.deepEqual(config.plugins.settings.assistant, assistantSettings);
  assert.ok(harnessSettings(config).pluginSettings.assistant, "settings/get still answers");
  // No assistant manifest anywhere: discovery skips the configured folder that no longer exists, and nothing starts it.
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "plugins"), { recursive: true });
  const manifests = discoverManifests(repo, config.plugins.paths);
  assert.deepEqual(manifests, []);
  const registry = new PluginRegistry();
  await registry.start(manifests, { settings: (id) => config.plugins.settings[id] ?? {}, disabled: config.plugins.disabled, env: {} });
  assert.deepEqual(registry.summaries().map((p) => p.id), []);
  assert.deepEqual(orphanedPluginSettings(config, registry.summaries().map((p) => p.id)), ["assistant", "voice-line"]);
  // A settings change for another plugin neither validates nor drops the orphaned block.
  const patch = { pluginSettings: { "voice-line": { from: "+2" } } };
  assert.deepEqual(pluginChanges(config, patch, () => undefined), ["voice-line"]);
  applySettings(home, config, patch);
  const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  assert.deepEqual(saved.plugins.settings.assistant, assistantSettings, "the owner's block is kept as written");
  assert.deepEqual(saved.plugins.disabled, ["assistant"]);
  await registry.stopAll();
});
