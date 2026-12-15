import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { BackgroundJob, Thread } from "@apollo/protocol";
import type { PluginHandle, Runner } from "@apollo/plugin-sdk";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { PluginThreads } from "../plugin-threads.js";
import { Store } from "../store.js";

test("real SDK IPC returns while child blocks; home still converses; ownership and permissions enforced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-bg-ipc-"));
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const runner: Runner = {
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null,
    listDir: async () => [], home: async () => dir,
  };
  const blocked = Promise.withResolvers<void>();
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "1", protocolVersion: 1, server: "", permissions: [], contributes: { providers: ["fake"] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [],
      async *stream(req) {
        if (req.messages.some(m => m.role === "user" && m.content.includes("BLOCK_WORK"))) {
          blocked.resolve();
          await new Promise<void>(resolve => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        yield { type: "text", text: "Home is available." };
        yield { type: "done", finishReason: "stop", usage: null };
      },
    },
    callTool: async () => ({ output: "" }), callRpc: async () => null, stop: async () => {},
  };
  plugins.add(fake);
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  let serial = 0;
  const threads = new PluginThreads({ store, agent, create: async title => {
    const at = new Date().toISOString();
    const thread: Thread = { id: "home-" + ++serial, title, projectRoot: null, projectLabel: null, connectionId: "local",
      model: "fake/test", mode: "normal", autonomy: "low", status: "idle", usage: null, createdAt: at, updatedAt: at };
    store.appendEvent({ type: "thread/created", thread });
    return thread;
  } });
  try {
    const manifests = ["assistant", "other", "plain"].map(id => {
      const path = join(dir, id + ".json");
      writeFileSync(path, JSON.stringify({ id, version: "1", protocolVersion: 1,
        server: fileURLToPath(new URL("./fixtures/background-plugin.js", import.meta.url)),
        permissions: id === "plain" ? [] : ["agent"], contributes: {} }));
      return path;
    });
    await plugins.start(manifests, { settings: () => ({}), disabled: [], env: process.env });
    plugins.serveThreads(threads);
    const a = plugins.get("assistant")!;
    const { threadId: home } = await a.callRpc("ensure", {}) as { threadId: string };
    const request = { home, input: { key: "one", task: "BLOCK_WORK", title: "Slow job" } };
    const job = await a.callRpc("start", request) as BackgroundJob;
    assert.equal(job.status, "queued");
    await blocked.promise;
    assert.equal((await a.callRpc("start", request) as BackgroundJob).id, job.id);
    assert.equal(store.requireThread(job.childThreadId).title, "Slow job");
    assert.equal(store.snapshot(home).turns.length, 0);
    const reply = await threads.prompt("assistant", home, { text: "hey", source: "app" });
    assert.equal(reply.text, "Home is available.");
    assert.equal((await a.callRpc("list", { home }) as BackgroundJob[])[0].status, "running");
    await assert.rejects(plugins.get("other")!.callRpc("start", request), /does not own/);
    await assert.rejects(plugins.get("other")!.callRpc("list", { home }), /does not own/);
    await assert.rejects(plugins.get("other")!.callRpc("cancel", { home, id: job.id }), /does not own/);
    for (const method of ["start", "list", "cancel"])
      await assert.rejects(plugins.get("plain")!.callRpc(method, { ...request, id: job.id }), /needs the "agent" permission/);
    const cancelled = await a.callRpc("cancel", { home, id: job.id }) as BackgroundJob;
    assert.equal(cancelled.status, "cancelled");
    await agent.whenIdle(job.childThreadId);
    assert.equal(store.snapshot(home).turns.length, 1, "completion must not start a home turn");
    assert.equal((await a.callRpc("list", { home }) as BackgroundJob[])[0].status, "cancelled");
  } finally {
    for (const j of threads.jobs.list("assistant", "home-1")) agent.abort(j.childThreadId);
    await plugins.stopAll();
    threads.jobs.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
