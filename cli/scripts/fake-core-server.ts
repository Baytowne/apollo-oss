// The test suite's fake core as a process, for screenshots of the real executable (scripts/shoot.ts --fake-core).
// It makes a throwaway Apollo home whose config.json names its port and token, so `apollo --home <home>` attaches to
// it as a local core; prints {"url","token","home"} on one line; stops (and deletes the home) when stdin closes.
//
//   bun scripts/fake-core-server.ts <scenario>
//   welcome   40 models from 9 providers, 7 roles, 13 chats with messages across 3 projects (scripts/demo-data.ts)
//   nomodels  no models (the sign-in call to action, with an account sign-in present)
//   demo      a prompt streams a reply with tool cards (read, an edit with a diff, a running command), then asks
//             for an approval and a question; each step waits on the next prompt so a screenshot can catch it
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessageItem, ToolCallItem } from "../src/protocol.ts";
import { FakeCore, MODELS } from "../test/fake-core.ts";
import { DEMO_MODELS, DEMO_ROLES, seedDemoChats } from "./demo-data.ts";

const scenario = process.argv[2] ?? "welcome";
const core = new FakeCore();
if (scenario === "nomodels") MODELS.splice(0, MODELS.length);
core.start();
const home = mkdtempSync(join(tmpdir(), "apollo-shoot-home-"));
mkdirSync(join(home, "cli"), { recursive: true });
writeFileSync(join(home, "config.json"), JSON.stringify({ port: core.server.port, token: core.token }, null, 2));
const proj = join(home, "Colosseum");
mkdirSync(proj, { recursive: true });

if (scenario === "welcome") {
  // A realistic catalog, roles and chats across three projects (the model hub and the chat picker shots).
  MODELS.splice(0, MODELS.length, ...DEMO_MODELS);
  core.roles = DEMO_ROLES;
  seedDemoChats(core, (project) => join(home, project));
} else if (scenario !== "nomodels") {
  core.addThread({ title: "Lobby music fades in too late", projectRoot: proj, projectLabel: "Colosseum", pinned: true });
  core.addThread({ title: "Parry window feels off on mobile", projectRoot: proj, projectLabel: "Colosseum" });
}

const sleep = (ms: number) => Bun.sleep(ms);
if (scenario === "demo") {
  core.script = async (c, thread, turn) => {
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    await sleep(300);
    c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "r1", name: "read_file", title: "read src/client/Combat/Parry.luau", tier: "read", status: "completed", input: { path: "src/client/Combat/Parry.luau" }, content: [], locations: ["src/client/Combat/Parry.luau"], output: "local Parry = {}\n\nfunction Parry.start(track)\n  task.wait(0.2)\n  play()\nend\n\nreturn Parry", error: null, startedAt: iso(0), endedAt: iso(40) });
    await sleep(250);
    c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "e1", name: "edit_file", title: "edit src/client/Combat/Parry.luau", tier: "write", status: "completed", input: { path: "src/client/Combat/Parry.luau", old_string: "  task.wait(0.2)\n  play()", new_string: '  track:GetMarkerReachedSignal("Hit"):Once(play)' }, content: [{ type: "diff", path: "src/client/Combat/Parry.luau", oldText: "function Parry.start(track)\n  task.wait(0.2)\n  play()\nend", newText: 'function Parry.start(track)\n  track:GetMarkerReachedSignal("Hit"):Once(play)\nend' }], locations: ["src/client/Combat/Parry.luau"], output: "ok", error: null, startedAt: iso(300), endedAt: iso(360) });
    await sleep(250);
    const bash = c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "b1", name: "bash", title: "selene src/client/Combat", tier: "exec", status: "in_progress", input: { command: "selene src/client/Combat && bun test combat" }, content: [{ type: "terminal", command: "selene src/client/Combat && bun test combat", output: "checking 14 files…\n", exitCode: null }], locations: [], output: null, error: null, startedAt: iso(600), endedAt: null });
    const reply = c.item<AssistantMessageItem>(thread, turn, { kind: "assistant_message", text: "", complete: false });
    for (const part of ["The parry sound now fires from the animation's **Hit** marker", " instead of a fixed `task.wait(0.2)`, so it lands on the frame the blade connects.", "\n\n| File | Change |\n|---|---|\n| `Parry.luau` | listens to `GetMarkerReachedSignal(\"Hit\")` |\n", "\n```lua\ntrack:GetMarkerReachedSignal(\"Hit\"):Once(play)\n```\n"]) {
      await sleep(180);
      c.delta(thread, reply, part);
    }
    // Hold here (a running tool and a streaming reply) until the next prompt arrives.
    await core.waitForPrompt();
    const decision = await c.approval(thread, turn, { toolName: "bash", tier: "exec", title: "Run bun test combat", reason: "Run a command: bun test combat", content: [{ type: "terminal", command: "bun test combat", output: "", exitCode: null }] });
    c.complete(thread, { ...bash, status: "completed", content: [{ type: "terminal", command: "selene src/client/Combat && bun test combat", output: "checking 14 files…\n0 errors\n 12 pass\n 0 fail\n", exitCode: 0 }], endedAt: new Date().toISOString() });
    const a = await c.question(thread, turn, { question: `Approval was ${decision}. Push the fix to which branch?`, options: ["main", "dev", "a new branch"] });
    c.complete(thread, { ...reply, text: `The parry sound now fires from the animation's **Hit** marker instead of a fixed \`task.wait(0.2)\`.\n\nPushing to **${a.answer}**.`, complete: true });
    c.endTurn(thread, turn, "completed");
  };
}

console.log(JSON.stringify({ url: core.url, token: core.token, home }));
process.stdin.resume();
const stop = () => {
  core.stop();
  for (let i = 0; i < 10; i++) {
    try { rmSync(home, { recursive: true, force: true }); break; } catch { Bun.sleepSync(100); }
  }
  process.exit(0);
};
process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
