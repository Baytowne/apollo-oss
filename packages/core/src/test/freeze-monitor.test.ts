import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginHandle, Provider, ProviderRequest } from "@apollo/plugin-sdk";
import { Agent } from "../agent.js";
import { stallCause, startFreezeMonitor } from "../freeze-monitor.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";

const stall = { stalledMs: 10_000, cpuMs: 0, gcMs: 0, majorFaults: 0, watcherLagMs: 0 };

test("the numbers separate a busy core, garbage collection, a stuck process and a blocked thread", () => {
  assert.match(stallCause({ ...stall, cpuMs: 9_000, gcMs: 8_000 }), /garbage collection/);
  assert.match(stallCause({ ...stall, cpuMs: 9_000 }), /core itself was busy/);
  assert.match(stallCause({ ...stall, watcherLagMs: 8_000 }), /whole process was stuck/);
  assert.match(stallCause({ ...stall, majorFaults: 500 }), /read back from disk/);
  assert.match(stallCause(stall), /blocked, not running/);
});

test("a real stall is logged with its cost, and the watcher snapshots it while it is happening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-freeze-"));
  const lines: string[] = [];
  const stop = startFreezeMonitor({ dir, log: (m) => lines.push(m), thresholdMs: 1_200, cooldownMs: 1, inspect: false });
  try {
    await sleep(1_500); // the worker is up and has seen a beat
    const until = Date.now() + 3_000;
    while (Date.now() < until); // blocks the main thread on purpose
    for (let i = 0; i < 100 && !(lines.length && readdirSync(dir).some((f) => f.endsWith(".txt") && !f.includes(".sample."))); i++) await sleep(200);
    assert.ok(lines.some((l) => /^freeze: main thread stalled \d+\.\ds \(.*; cpu \d+\.\ds, gc /.test(l)), lines.join("\n"));
    assert.ok(readdirSync(dir).some((f) => /^freeze-.*\.txt$/.test(f)), "snapshot written");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a quiet main thread logs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-freeze-"));
  const lines: string[] = [];
  const stop = startFreezeMonitor({ dir, log: (m) => lines.push(m), thresholdMs: 4_000 });
  try {
    await sleep(1_500);
    assert.deepEqual(lines, []);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop logs how long it took to arrive and to end the turn, and works without a press time", async () => {
  const runner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => "/home/u",
  };
  let reached!: () => void;
  const started = new Promise<void>((r) => (reached = r));
  const provider: Provider = {
    listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
    async *stream(req: ProviderRequest) {
      yield { type: "text", text: "Working" };
      reached();
      await new Promise<void>((r) => req.signal?.addEventListener("abort", () => r(), { once: true }));
    },
  };
  const plugin = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"] } },
    state: "active", error: null, provider, runnerProvider: null, memory: null,
    callTool: async () => ({ output: "ok" }), callRpc: async () => null, stop: async () => {},
  } as unknown as PluginHandle;
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  plugins.add(plugin);
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  store.appendEvent({ type: "thread/created", thread: { id: "th1", title: "Long job", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null } as never });
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    agent.prompt("th1", "go");
    await started;
    agent.stop("th1", new Date(Date.now() - 2_000).toISOString());
    await agent.whenIdle("th1");
    await sleep(0);
    agent.stop("th1", "not a date");
  } finally {
    console.error = real;
  }
  assert.ok(store.threadEvents("th1").some((e) => e.event.type === "turn/ended" && e.event.turn.status === "aborted"));
  assert.ok(lines.some((l) => /stop: "Long job" reached the core 2\.\ds after the press; turn ended \d+\.\ds later/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /stop: "Long job" reached the core no press time sent; nothing was running/.test(l)), lines.join("\n"));
});
