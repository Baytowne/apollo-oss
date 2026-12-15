/** @jsxImportSource @oh-my-pi/pi-tui */
// End-to-end smoke run against a real, temporary local core (no models): a fresh Apollo home under the
// temp folder with a free port and every provider plugin off, started by the CLI's own launcher.
// Exercises print mode and the interactive screen on pi-tui's test terminal, then stops the core and
// deletes the home. Usage: bun scripts/e2e-local.tsx
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { logger } from "@oh-my-pi/pi-utils";
import { releaseLocalCore } from "../src/cli.ts";
import { connectLocalCore, freePort } from "../src/core.ts";
import { Keymap } from "../src/keys.ts";
import { runPrint } from "../src/print.ts";
import { Session } from "../src/session.ts";
import { App } from "../src/ui/app.tsx";
import { DEFAULT_SETTINGS } from "../src/ui/settings.ts";
import { initTheme } from "../src/ui/theme.ts";

process.env.PI_NATIVES_DIR ??= join(import.meta.dir, "..", "node_modules", ".cache", "pi-natives");
logger.setTransports({ file: false });
initTheme();

// Plugins that would reach real providers through the owner's own sign-ins, or other outside services.
const OFF = ["claude-agent", "codex-agent", "cursor-agent", "grok-agent", "model-antigravity", "model-relay", "owner-usage", "image-fal", "image-generate", "mcp-bridge", "apollo-push", "bay-id-auth", "hindsight-memory", "phone-call", "window-view", "browser-tools", "ssh-connections", "model-ollama", "model-anthropic", "model-litellm", "model-openrouter", "model-granted", "model-bayuniverse"];

const root = mkdtempSync(join(tmpdir(), "apollo-cli-e2e-"));
const home = join(root, "home");
const proj = join(root, "proj");
mkdirSync(home, { recursive: true });
mkdirSync(proj, { recursive: true });
const port = await freePort();
writeFileSync(join(home, "config.json"), JSON.stringify({ port, token: `e2e-${crypto.randomUUID()}`, plugins: { disabled: OFF } }, null, 2));
Bun.spawnSync(["git", "init", "-q", "-b", "feature/cli-e2e", proj]);

const until = async (check: () => boolean, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
};
const dump = (label: string, term: TestTerminal) => {
  term.render();
  const rows = term.fullscreen() ? [...term.fullscreen()!] : term.screen();
  console.log(`\n===== ${label} =====\n${rows.map((r) => r.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd()).join("\n").replace(/\n+$/, "")}\n`);
};
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
};

let local: Awaited<ReturnType<typeof connectLocalCore>> | null = null;
try {
  local = await connectLocalCore(home, (l) => console.log(`apollo: ${l}`));
  check(local.started && local.url.endsWith(`:${port}/rpc`), `started a core for the temp home on port ${port}`);
  const again = await connectLocalCore(home);
  check(!again.started, "a second connect attaches to that core instead of starting another");

  // Print mode: with no models it says so and exits 1 before making a chat.
  const printSession = new Session({ url: local.url, token: local.token, coreLabel: "local", remote: false, cwd: proj, stateDir: null, maxAttempts: 0 });
  await printSession.start();
  let out = "";
  let err = "";
  const code = await runPrint(printSession, "say hi", { write: (s) => (out += s) }, { write: (s) => (err += s) });
  check(code === 1 && err.includes("offers no models") && printSession.thread() === null, `print mode exits 1 without a chat (${err.trim()})`);
  // A chat sent from this folder anyway: the core takes it in the cwd and fails the turn (resumed below).
  await printSession.send("say hi");
  await until(() => printSession.thread() !== null && !printSession.busy(), "the failed turn");
  check(printSession.thread()?.projectRoot === proj, "the chat has the cwd as its project");
  printSession.close();

  // Interactive screen against the same core.
  const s = new Session({ url: local.url, token: local.token, coreLabel: `local :${port}`, remote: false, cwd: proj, stateDir: join(home, "cli"), maxAttempts: 0 });
  await s.start();
  let exited = false;
  const app = new App({ keymap: new Keymap(), home, version: "e2e", settings: { ...DEFAULT_SETTINGS, reducedMotion: true }, onExit: () => { exited = true; } });
  app.attach(s);
  const term = createTestTerminal(() => ({}), { columns: 100, rows: 30, surface: app.shell.surface });
  s.refreshWorkspace();
  await Bun.sleep(100);
  dump("welcome (real core)", term);

  term.type("/res");
  dump("slash completion", term);
  term.press("tab");
  term.press("enter");
  await until(() => app.shell.overlays.open(), "resume picker");
  await Bun.sleep(30);
  dump("/resume picker: the chat sent from the project folder", term);
  term.press("enter");
  // The core reports each failed turn as an error notice (or the turn's own error, drawn as omp's error rows).
  const failures = () => s.entries().filter((e) => (e.kind === "item" && e.item().kind === "notice") || e.kind === "failure").length;
  await until(() => s.thread() !== null && failures() >= 1, "resumed chat");
  await Bun.sleep(100);
  dump("resumed chat", term);
  check(s.thread()?.title.length !== 0, `resumed "${s.thread()?.title}"`);

  term.type("/rename e2e chat");
  term.press("enter");
  await until(() => s.thread()?.title === "e2e chat", "rename");
  check(true, "/rename updates the chat title on the core");
  term.type("/context");
  term.press("enter");
  term.press("shift+tab");
  term.type("/model");
  term.press("enter");
  term.type("/btw what is this?");
  term.press("enter");
  await Bun.sleep(1500);
  term.type("a prompt with no model");
  term.press("enter");
  await until(() => failures() >= 2, "second failed turn");
  await Bun.sleep(100);
  dump("after /rename /context Shift+Tab /model /btw and a prompt", term);

  term.press("alt+shift+p");
  await until(() => s.currentMode() === "plan", "plan mode");
  check(true, "Alt+Shift+P turns plan mode on through thread/update");
  term.type("/new");
  term.press("enter");
  check(s.thread() === null, "/new leaves the old chat and starts a draft");
  term.type("/hotkeys");
  term.press("enter");
  await until(() => app.shell.overlays.open(), "hotkeys");
  dump("/hotkeys", term);
  term.press("escape");
  term.press("ctrl+c");
  term.press("ctrl+c");
  check(exited, "Ctrl+C twice on an empty draft exits");
  const list = await s.rpc.call("thread/list", {});
  check(list.threads.length === 1, `the core holds ${list.threads.length} chat (sent from the project folder, resumed and renamed)`);
  term.dispose();

  const note = await releaseLocalCore(s, local);
  check(note === null, "the core the CLI started stops on exit when no other client uses it");
  await Bun.sleep(1000);
  const probe = await connectLocalCore(home).catch(() => null);
  if (probe?.started && probe.pid) {
    const { killTree } = await import("../src/core.ts");
    killTree(probe.pid);
  }
  check(probe?.started === true, "after the stop, the next connect had to start a fresh core (then stopped again)");
  local = null;
} finally {
  if (local?.pid) {
    const { killTree } = await import("../src/core.ts");
    killTree(local.pid);
  }
  await Bun.sleep(500);
  rmSync(root, { recursive: true, force: true });
  console.log(`removed ${root}`);
}
