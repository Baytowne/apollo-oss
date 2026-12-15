import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolConnection } from "../connection-identity.js";
import { spawnPlugin } from "../host.js";
import type { PluginHandle, Runner, ToolConnectionIdentity } from "../types.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const tmp = mkdtempSync(join(tmpdir(), "apollo-sdk-identity-"));
const handles: PluginHandle[] = [];
after(async () => {
  await Promise.all(handles.map((h) => h.stop()));
  rmSync(tmp, { recursive: true, force: true });
});

const IDENTITY: ToolConnectionIdentity = { id: "conn-1", kind: "ssh", revision: "0123456789abcdef", shell: "powershell" };

test("toolConnection keeps exactly the four identity fields and drops anything malformed", () => {
  assert.deepEqual(toolConnection(IDENTITY), IDENTITY);
  // Extra fields (a whole Connection record, say) never pass through.
  const leaky = { ...IDENTITY, name: "Windows PC", settings: { host: "pc", user: "u", password: "hunter2" }, health: "ok" };
  assert.deepEqual(toolConnection(leaky), IDENTITY);
  assert.deepEqual(Object.keys(toolConnection(leaky)!).sort(), ["id", "kind", "revision", "shell"]);
  for (const bad of [
    undefined, null, "conn-1", 7, {},
    { ...IDENTITY, id: "" },
    { ...IDENTITY, id: 3 },
    { ...IDENTITY, revision: undefined },
    { ...IDENTITY, revision: "x".repeat(257) },
    { ...IDENTITY, kind: "docker" },
    { ...IDENTITY, shell: "bash" },
    { ...IDENTITY, shell: undefined },
  ]) assert.equal(toolConnection(bad), undefined, JSON.stringify(bad));
});

async function spawnIdentity(): Promise<PluginHandle> {
  const manifestPath = join(tmp, "identity.json");
  writeFileSync(manifestPath, JSON.stringify({
    id: "identity-fixture", version: "0.1.0", protocolVersion: 1, server: join(fixtures, "identity.js"), permissions: [],
    contributes: { tools: [{ name: "who", description: "Echo the call's connection identity.", tier: "read", inputSchema: { type: "object", properties: {} } }] },
  }));
  const handle = await spawnPlugin({ manifestPath, settings: {}, env: process.env, log: () => {}, onExit: () => {} });
  handles.push(handle);
  return handle;
}

const runner = {} as Runner;
const ask = async (handle: PluginHandle, connection: unknown) => {
  const ctx = { threadId: "t", toolCallId: "c", projectRoot: null, ...(connection === undefined ? {} : { connection }) } as Parameters<PluginHandle["callTool"]>[2];
  const result = await handle.callTool("who", {}, ctx, runner, () => {}, new AbortController().signal);
  return JSON.parse(result.output) as { connection: ToolConnectionIdentity | null; keys: string[] };
};

test("connection identity crosses the real plugin wire as identity facts only", { timeout: 15000 }, async () => {
  const handle = await spawnIdentity();
  assert.deepEqual(await ask(handle, IDENTITY), { connection: IDENTITY, keys: ["id", "kind", "revision", "shell"] });
  // The host strips everything but the identity before sending; a settings object never reaches the plugin.
  const leaky = await ask(handle, { ...IDENTITY, settings: { password: "hunter2" }, name: "Windows PC" });
  assert.deepEqual(leaky.connection, IDENTITY);
  assert.ok(!JSON.stringify(leaky).includes("hunter2"));
  // Older cores pass none, and a malformed one is dropped rather than guessed: the plugin falls back to probing.
  assert.deepEqual(await ask(handle, undefined), { connection: null, keys: [] });
  assert.deepEqual(await ask(handle, { ...IDENTITY, shell: "bash" }), { connection: null, keys: [] });
  // Each call carries its own identity; nothing is cached on the wire.
  const local: ToolConnectionIdentity = { id: "local", kind: "local", revision: "fedcba9876543210", shell: "sh" };
  assert.deepEqual((await ask(handle, local)).connection, local);
});
