// ExecOptions.onOutput across the plugin IPC bridge, in both directions.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlugin } from "../host.js";
import type { ExecOptions, PluginHandle, Runner } from "../types.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const tmp = mkdtempSync(join(tmpdir(), "apollo-sdk-out-"));
const handles: PluginHandle[] = [];
after(async () => {
  await Promise.all(handles.map((h) => h.stop()));
  rmSync(tmp, { recursive: true, force: true });
});

async function spawn(): Promise<PluginHandle> {
  const file = join(tmp, `m${handles.length}.json`);
  writeFileSync(file, JSON.stringify({ id: "fixture", version: "0.1.0", protocolVersion: 1, server: join(fixtures, "echo.js"), permissions: ["fs", "shell"], contributes: { runners: ["ssh"] } }));
  const handle = await spawnPlugin({ manifestPath: file, settings: {}, env: { ...process.env }, log: () => {}, onExit: () => {} });
  handles.push(handle);
  return handle;
}

test("a plugin tool's exec gets live output from the host runner before the result, and no function crosses the wire", async () => {
  const handle = await spawn();
  const seen: ExecOptions[] = [];
  const runner: Runner = {
    exec: async (command, opts = {}) => {
      seen.push(opts);
      opts.onOutput?.("stdout", "line 1\n");
      opts.onOutput?.("stderr", "warn\n");
      return { exitCode: 0, stdout: `ran ${command}`, stderr: "", truncated: false, timedOut: false };
    },
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async () => null,
    listDir: async () => [],
    home: async () => "/h",
  };
  const result = await handle.callTool("stream_exec", {}, { threadId: "t", toolCallId: "c", projectRoot: null }, runner, () => {}, new AbortController().signal);
  assert.deepEqual(JSON.parse(result.output), { chunks: ["stdout:line 1\n", "stderr:warn\n"], stdout: "ran build" });
  assert.equal(typeof seen[0]!.onOutput, "function", "the host serves the callback itself");
  assert.ok(seen[0]!.signal instanceof AbortSignal, "the tool call still stops the command");
  assert.equal("streamOutput" in seen[0]!, false, "wire-only flag never reaches the runner");
});

test("a runner plugin's exec streams back to the host caller", async () => {
  const handle = await spawn();
  const runner = handle.runnerProvider!.createRunner({ id: "c1", kind: "ssh", name: "box", settings: { host: "h" }, health: "unknown", lastCheckedAt: null, lastError: null });
  const chunks: string[] = [];
  const r = await runner.exec("ls", { onOutput: (stream, text) => chunks.push(`${stream}:${text}`) });
  assert.equal(r.stdout, "ls");
  assert.deepEqual(chunks, ["stdout:remote-1", "stderr:remote-2"]);
  const quiet = await runner.exec("ls");
  assert.equal(quiet.stdout, "ls", "no callback: nothing streamed, same result");
});
