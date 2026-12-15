/** @jsxImportSource @oh-my-pi/pi-tui */
// The screen on pi-tui's real terminal backend over an in-memory terminal, against the fake core: the welcome card,
// a streamed reply with omp tool cards, the approval and question dialogs, the status line, Shift+Tab, slash
// completion, the hotkeys sheet and Ctrl+C twice.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { logger } from "@oh-my-pi/pi-utils";
import type { AssistantMessageItem, ToolCallItem } from "../src/protocol.ts";
import { Keymap } from "../src/keys.ts";
import { Session } from "../src/session.ts";
import { App } from "../src/ui/app.tsx";
import { now } from "../src/ui/clock.ts";
import { DEFAULT_SETTINGS } from "../src/ui/settings.ts";
import { initTheme } from "../src/ui/theme.ts";
import { FakeCore, until } from "./fake-core.ts";

logger.setTransports({ file: false });
initTheme();

const core = new FakeCore().start();
// A project folder that is not a real checkout: the status line reads its branch from the fake core only.
const root = join(tmpdir(), `apollo-cli-screen-${process.pid}`);
const cwd = join(root, "Colosseum");
mkdirSync(cwd, { recursive: true });
afterAll(() => {
  core.stop();
  rmSync(root, { recursive: true, force: true });
});

const strip = (r: string) => r.replace(/\x1b\[[0-9;?:]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "").trimEnd();
const dump = (label: string, term: TestTerminal) => {
  term.render();
  const rows = term.fullscreen() ? [...term.fullscreen()!] : term.screen();
  const text = rows.map(strip).join("\n").replace(/\n+$/, "");
  console.log(`\n===== ${label} =====\n${text}\n`);
  return text;
};
const all = (term: TestTerminal) => {
  term.render();
  return [...term.history().map(strip), ...term.screen().map(strip)].join("\n");
};

function screen(s: Session, rows = 32, columns = 110) {
  let exited = false;
  const app = new App({ keymap: new Keymap(), home: join(root, "home"), version: "0.0.0-test", settings: { ...DEFAULT_SETTINGS, reducedMotion: true }, onExit: () => { exited = true; } });
  app.attach(s);
  const term = createTestTerminal(() => ({}), { columns, rows, surface: app.shell.surface });
  return { app, term, exited: () => exited };
}

test("welcome, streamed reply with tool cards, approval, question, status line, completion, hotkeys", async () => {
  const gate = { reply: Promise.withResolvers<void>() };
  core.script = async (c, thread, turn) => {
    const started = new Date(Date.now() - 1200).toISOString();
    c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "r1", name: "read_file", title: "read src/client/Combat/Parry.luau", tier: "read", status: "completed", input: { path: "src/client/Combat/Parry.luau" }, content: [], locations: ["src/client/Combat/Parry.luau"], output: "local Parry = {}\nreturn Parry", error: null, startedAt: started, endedAt: new Date(Date.now() - 1160).toISOString() });
    c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "e1", name: "edit_file", title: "edit src/client/Combat/Parry.luau", tier: "write", status: "completed", input: { path: "src/client/Combat/Parry.luau", old_string: "task.wait(0.2)\nplay()", new_string: 'track:GetMarkerReachedSignal("Hit"):Once(play)' }, content: [{ type: "diff", path: "src/client/Combat/Parry.luau", oldText: "task.wait(0.2)\nplay()", newText: 'track:GetMarkerReachedSignal("Hit"):Once(play)' }], locations: ["src/client/Combat/Parry.luau"], output: "ok", error: null, startedAt: started, endedAt: new Date(Date.now() - 1100).toISOString() });
    const bash = c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "b1", name: "bash", title: "selene src/client/Combat", tier: "exec", status: "in_progress", input: { command: "selene src/client/Combat" }, content: [{ type: "terminal", command: "selene src/client/Combat", output: "checking 14 files…\n", exitCode: null }], locations: [], output: null, error: null, startedAt: new Date(Date.now() - 4000).toISOString(), endedAt: null });
    const reply = c.item<AssistantMessageItem>(thread, turn, { kind: "assistant_message", text: "", complete: false });
    c.delta(thread, reply, "The sound now fires from the animation's **Hit** marker");
    c.delta(thread, reply, " instead of a fixed `task.wait`.\n\n- Parry.luau: listens to `GetMarkerReachedSignal`");
    await gate.reply.promise;
    const decision = await c.approval(thread, turn, { toolName: "bash", tier: "exec", title: "Run bun test", reason: "Run a command: bun test", content: [{ type: "terminal", command: "bun test", output: "", exitCode: null }] });
    c.complete(thread, { ...bash, status: "completed", content: [{ type: "terminal", command: "selene src/client/Combat", output: "checking 14 files…\n0 errors\n", exitCode: 0 }], endedAt: new Date().toISOString() });
    const a = await c.question(thread, turn, { question: `Approval was ${decision}. Push to which branch?`, options: ["main", "dev", "a new branch"] });
    c.complete(thread, { ...reply, text: `The sound now fires from the animation's **Hit** marker instead of a fixed \`task.wait\`.\n\n- Parry.luau: listens to \`GetMarkerReachedSignal\`\n\nPushing to ${a.answer}.`, complete: true });
    c.endTurn(thread, turn, "completed");
  };

  const s = new Session({ url: core.url, token: core.token, coreLabel: "local :7345", remote: false, cwd, stateDir: null, maxAttempts: 0 });
  await s.start();
  const { app, term, exited } = screen(s);
  s.refreshWorkspace();
  await Bun.sleep(30);

  const welcome = dump("welcome", term);
  expect(welcome).toContain("not signed in · on this computer");
  expect(welcome).not.toContain("models");
  expect(welcome).toContain("Ask Apollo anything");
  // The mark and the half-block wordmark.
  expect(welcome).toContain("▄████▄");
  expect(welcome).toContain("▄▀▀█ █▀▀▄ ▄▀▀▄ █ █ ▄▀▀▄");

  term.type("fix the parry sound so it syncs");
  term.press("shift+enter");
  term.type("to the hit marker");
  expect(all(term)).toContain("to the hit marker");
  term.press("enter");
  await until(() => s.view()?.items.some((i) => i.kind === "assistant_message" && i.text.includes("GetMarkerReachedSignal")) ?? false, 3000, "streamed reply");
  now.set(Date.now());
  await Bun.sleep(30);
  const streamed = dump("streamed reply with tool cards", term);
  const history = all(term);
  expect(history).toContain("fix the parry sound so it syncs");
  expect(history).toContain("Parry.luau");
  expect(history).toContain("GetMarkerReachedSignal");
  expect(streamed).toContain("selene src/client/Combat");
  expect(streamed).toContain("Working");
  // The edit card draws omp's diff: the removed and added lines.
  expect(history).toMatch(/task\.wait\(0\.2\)/);
  expect(history).toMatch(/GetMarkerReachedSignal\("Hit"\)/);

  gate.reply.resolve();
  await until(() => s.pendingApproval() !== null, 3000, "approval");
  await Bun.sleep(650);
  const approval = dump("approval dialog", term);
  // Each fact once: the kind of call as the title, then the exact command.
  expect(approval).toContain("Run a command");
  expect(approval).toContain("$ bun test");
  expect(approval).not.toContain("Run a command: bun test");
  term.press("ctrl+enter");
  await until(() => s.pendingQuestion() !== null, 3000, "question");
  await Bun.sleep(30);
  const question = dump("question dialog", term);
  expect(question).toContain("Push to which branch?");
  expect(question).toContain("a new branch");
  expect(question).toContain("allow_once");

  term.press("down");
  term.press("enter");
  await until(() => !s.busy(), 3000, "turn end");
  await Bun.sleep(30);
  const done = all(term);
  expect(done).toContain("Pushing to dev.");
  expect(done).toContain("Approved once");
  const final = dump("after the turn", term);
  // The status line rides in the composer's top border: model, effort, project and branch.
  expect(final).toContain("Opus 5.5");
  expect(final).toContain("Colosseum");
  expect(final).toContain("dev");
  // The access level is in the bar as plain words. (This harness paints with pi-tui's own test theme, so Apollo's icons are checked in connect.test.ts.)
  expect(final).toContain("asks if risky");

  // Shift+Tab cycles effort.
  term.press("shift+tab");
  await until(() => s.currentThinking() === "low", 3000, "effort");

  // Slash completion: the popup lists the command, Tab takes it, Enter runs it.
  term.type("/hot");
  const popup = dump("slash completion", term);
  expect(popup).toContain("/hotkeys");
  term.press("tab");
  term.press("enter");
  await until(() => app.shell.overlays.open(), 3000, "hotkeys sheet");
  const hotkeys = dump("/hotkeys", term);
  expect(hotkeys).toContain("Shift+Tab");
  expect(hotkeys).toContain("app.thinking.cycle");
  term.press("escape");
  expect(app.shell.overlays.open()).toBe(false);

  // Ctrl+C clears the draft; twice on empty exits.
  term.type("draft to drop");
  term.press("ctrl+c");
  expect(term.screen().map(strip).join("\n")).not.toContain("draft to drop");
  term.press("ctrl+c");
  term.press("ctrl+c");
  expect(exited()).toBe(true);
  term.dispose();
  s.close();
});

test("the chat picker lists chats from other clients and opens one", async () => {
  const other = core.addThread({ title: "Phone chat about lobby music", projectRoot: cwd, projectLabel: "colosseum" });
  const s = new Session({ url: core.url, token: core.token, coreLabel: "local", remote: false, cwd, stateDir: null, maxAttempts: 0 });
  await s.start();
  const { app, term } = screen(s, 26, 100);
  term.type("/resume");
  term.press("enter");
  await until(() => app.shell.overlays.open(), 3000, "picker");
  await Bun.sleep(20);
  const picker = dump("/resume picker", term);
  expect(picker).toContain("Phone chat about lobby music");
  term.type("lobby");
  term.press("enter");
  await until(() => s.thread()?.id === other.id, 3000, "resumed");
  term.dispose();
  s.close();
});

// The owner's report (2026-12-02): "none of the keybinds like ctrl + O or ctrl + m work".
test("Ctrl+O opens a long tool output in full and says so; Ctrl+M opens the model picker", async () => {
  core.script = async (c, thread, turn) => {
    const output = `${Array.from({ length: 40 }, (_, i) => `log row ${i + 1} end`).join("\n")}\n`;
    c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "long1", name: "bash", title: "bun test", tier: "exec", status: "completed", input: { command: "bun test" }, content: [{ type: "terminal", command: "bun test", output, exitCode: 0 }], startedAt: new Date(Date.now() - 900).toISOString(), endedAt: new Date().toISOString() });
    c.endTurn(thread, turn, "completed");
  };
  const s = new Session({ url: core.url, token: core.token, coreLabel: "local", remote: false, cwd, stateDir: null, maxAttempts: 0 });
  await s.start();
  const { app, term } = screen(s, 64, 100);
  const rows = () => new Set(all(term).match(/log row \d+ end/g) ?? []).size;
  await s.send("run the tests");
  await until(() => !s.busy() && rows() > 0, 3000, "tool card");
  await Bun.sleep(30);
  const preview = rows();
  expect(preview).toBeLessThan(40);
  term.press("ctrl+o");
  await until(() => rows() === 40, 3000, "full output");
  expect(all(term)).toContain("Tool output: full");
  term.press("ctrl+o");
  await until(() => rows() === preview, 3000, "preview again");
  term.press("ctrl+m");
  await until(() => app.shell.overlays.open(), 3000, "model picker");
  term.dispose();
  s.close();
});
