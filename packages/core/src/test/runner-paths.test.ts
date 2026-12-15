import assert from "node:assert/strict";
import { dirname, delimiter } from "node:path";
import { test } from "node:test";
import { createLocalRunner } from "../runner-local.js";

test("a Windows drive path on a Mac or Linux runner fails with a clear reason, not a home-relative ENOENT", { skip: process.platform === "win32" }, async () => {
  const runner = createLocalRunner(null);
  await assert.rejects(runner.readFile("D:/Projects/SingGeneration/AGENTS.md"), /Windows drive path/);
  await assert.rejects(runner.listDir("C:\\Users"), /Windows drive path/);
});

test("shell commands can run the core's own node even when PATH lacks it", async () => {
  const runner = createLocalRunner(null);
  const cmd = process.platform === "win32" ? "echo %PATH%" : 'printf %s "$PATH"';
  const r = await runner.exec(cmd, { env: { PATH: process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin" } });
  assert.ok(r.stdout.trim().split(delimiter).includes(dirname(process.execPath)), r.stdout);
});

test("shell commands find per-user tools in ~/.local/bin under a minimal PATH", { skip: process.platform === "win32" }, async () => {
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const r = await createLocalRunner(null).exec('printf %s "$PATH"', { env: { PATH: "/usr/bin:/bin" } });
  assert.ok(r.stdout.split(":").includes(join(homedir(), ".local", "bin")), r.stdout);
});
