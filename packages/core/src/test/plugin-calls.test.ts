import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginHandle } from "@apollo/plugin-sdk";
import { PluginRegistry } from "../plugins.js";

function fake(id: string, exports: string[] | undefined, seen: unknown[][]): PluginHandle {
  return {
    manifest: { id, version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: exports ? { exports } : {} },
    state: "active",
    error: null,
    provider: null,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async (name, params) => (seen.push([id, name, params]), { text: `${id}:${name}` }),
    stop: async () => {},
  };
}

test("ctx.plugins: only RPCs the target exports are callable; a missing plugin is refused", async () => {
  const seen: unknown[][] = [];
  const plugins = new PluginRegistry();
  plugins.add(fake("assistant", ["voice/turn"], seen));
  plugins.add(fake("closed", undefined, seen));
  assert.deepEqual(await plugins.calls.call("voice-line", "assistant", "voice/turn", { text: "hi" }), { text: "assistant:voice/turn" });
  await assert.rejects(plugins.calls.call("voice-line", "assistant", "setup/save", {}), /does not export setup\/save/);
  await assert.rejects(plugins.calls.call("voice-line", "closed", "anything", {}), /does not export anything/);
  await assert.rejects(plugins.calls.call("voice-line", "nobody", "voice/turn", {}), /plugin nobody is not running/);
  assert.deepEqual(seen, [["assistant", "voice/turn", { text: "hi" }]]);
});
