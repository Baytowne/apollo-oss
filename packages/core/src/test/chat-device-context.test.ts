import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult, Runner } from "@apollo/plugin-sdk";
import type { Connection, Thread } from "@apollo/protocol";
import { CHAT_FILES_DIR, chatScratchDir } from "../chat-surface.js";
import { ClientRegistry, DeviceContext } from "../devices.js";
import { createLocalRunner, homeGuard } from "../runner-local.js";

const at = new Date().toISOString();
const LOCAL: Connection = { id: "local", kind: "local", name: "This Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null } as Connection;
const PC: Connection = { id: "pc", kind: "ssh", name: "Windows PC", settings: { host: "198.51.100.58", user: "alex", shell: "powershell" }, health: "ok", lastCheckedAt: null, lastError: null } as Connection;

const thread = (id: string, connectionId: string, extra: Partial<Thread> = {}): Thread => ({
  id,
  title: id,
  projectRoot: null,
  projectLabel: null,
  connectionId,
  model: "fake/one",
  thinking: "high",
  mode: "normal",
  autonomy: "high",
  status: "idle",
  createdAt: at,
  updatedAt: at,
  usage: null,
  ...extra,
});

function pcRunner(): Runner {
  return {
    exec: async (): Promise<ExecResult> => ({
      exitCode: 0,
      stdout: "WORKPC\r\nD:\\Users\\alex\\Downloads\r\nwindows",
      stderr: "",
      truncated: false,
      timedOut: false,
    }),
  } as unknown as Runner;
}

function setupDevice(connections: Connection[]) {
  const clients = new ClientRegistry();
  const threads = new Map<string, Thread>();
  const devices = new DeviceContext({
    clients,
    connection: (id) => connections.find((c) => c.id === id) ?? null,
    connections: () => connections,
    runner: (c) => (c.kind === "ssh" ? pcRunner() : (null as unknown as Runner)),
    getThread: (id) => threads.get(id) ?? null,
    coreHost: { hostname: "Studio-Mac", os: "macos", downloads: "/nonexistent/Downloads" },
  });
  return { devices, add: (t: Thread) => (threads.set(t.id, t), t) };
}

test("homeGuard allows writing into <home>/chat-files/... while still refusing other files and credentials in <home>", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "apollo-home-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const scratch = chatScratchDir(home, "x");
  mkdirSync(join(home, "secrets", "wv"), { recursive: true });
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(home, ".env"), "APOLLO_KEY=canary\n");
  writeFileSync(join(home, "config.json"), '{"token":"canary"}\n');
  writeFileSync(join(home, "other.txt"), "keep\n");

  const runner = createLocalRunner(scratch, { guard: homeGuard(home) });

  await runner.writeFile("a.txt", "hello chat\n");
  assert.equal(readFileSync(join(home, CHAT_FILES_DIR, "x", "a.txt"), "utf8"), "hello chat\n");
  await runner.writeFile(join(home, CHAT_FILES_DIR, "x", "nested", "b.txt"), "nested\n");
  assert.equal(readFileSync(join(home, CHAT_FILES_DIR, "x", "nested", "b.txt"), "utf8"), "nested\n");

  await assert.rejects(runner.writeFile(join(home, "other.txt"), "nope\n"), /inside the Apollo home/);
  await assert.rejects(runner.writeFile(join(home, "config.json"), "nope\n"), /credential file/);
  await assert.rejects(runner.writeFile(join(home, ".env"), "nope\n"), /credential file/);
  await assert.rejects(runner.writeFile(join(home, "secrets", "new.token"), "nope\n"), /credential file/);

  try {
    symlinkSync(home, join(scratch, "home-link"), "junction");
    await assert.rejects(runner.writeFile(join("home-link", "other.txt"), "nope\n"), /inside the Apollo home/);
    await assert.rejects(runner.writeFile(join("home-link", "config.json"), "nope\n"), /credential file/);
  } catch {
    // Platform denied link creation.
  }

  assert.equal(readFileSync(join(home, "other.txt"), "utf8"), "keep\n");
  assert.equal(readFileSync(join(home, "config.json"), "utf8"), '{"token":"canary"}\n');
});

test("device context for a Chat thread omits workspace, states no project, and keeps Work output unchanged", async () => {
  const two = setupDevice([LOCAL, PC]);
  const chatTwo = two.add(thread("chat-2", "local", { surface_v1: "chat" }));
  const chatPromptTwo = await two.devices.context(chatTwo);

  assert.doesNotMatch(chatPromptTwo, /\bworkspace\b/);
  assert.doesNotMatch(chatPromptTwo, /move this chat itself/i);
  assert.match(chatPromptTwo, /No project \(Chat mode\)\./);
  assert.match(chatPromptTwo, /Running commands: this Chat-mode chat runs on the core's own computer in its chat folder, and cannot move to another connection or project\./);
  assert.match(chatPromptTwo, /Other connections \("Windows PC" \(ssh, PowerShell\)\) can still be used per call/);

  const one = setupDevice([LOCAL]);
  const chatOne = one.add(thread("chat-1", "local", { surface_v1: "chat" }));
  const chatPromptOne = await one.devices.context(chatOne);

  assert.doesNotMatch(chatPromptOne, /\bworkspace\b/);
  assert.match(chatPromptOne, /No project \(Chat mode\)\./);
  assert.equal(
    chatPromptOne.split("\n").find((l) => l.startsWith("Running commands:")),
    "Running commands: this Chat-mode chat runs on the core's own computer in its chat folder, and cannot move to another connection or project.",
  );

  // Contained Chat thread keeps contained wording.
  const containedChat = two.add(thread("chat-contained", "local", { surface_v1: "chat", contained_v1: { since: "2026-01-01T00:00:00.000Z", on: true, approvals: "mutating" } }));
  const containedPrompt = await two.devices.context(containedChat);
  assert.match(containedPrompt, /Running commands: this chat is contained, so your tools execute only on the execution connection; no call can name another connection and the chat cannot move\./);

  // Work threads remain unchanged.
  const workWithOther = two.add(thread("work-2", "pc", { projectRoot: "D:\\Projects\\Apollo" }));
  const workPromptTwo = await two.devices.context(workWithOther);
  assert.match(workPromptTwo, /Project root: D:\\Projects\\Apollo\./);
  assert.match(workPromptTwo, /call `workspace` with the connection name and project folder/);

  const workOnlyOne = one.add(thread("work-1", "local", { projectRoot: null }));
  const workPromptOne = await one.devices.context(workOnlyOne);
  assert.match(workPromptOne, /Project root: none\./);
  assert.match(workPromptOne, /Running commands: your tools execute on the execution connection, so run commands there directly\. To move this chat itself/);
});
