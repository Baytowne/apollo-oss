// Drive a command under a headless PTY (ConPTY on Windows, no window) and print screens.
// Usage: bun scripts/pty-drive.ts <steps.json> -- <command> [args...]
// steps.json: [{ "wait": "text on screen" | null, "send": "keys" | null, "dump": "label" | null, "sleep": ms }]
// "send" accepts \r (Enter), \x1b (Esc), \x03 (Ctrl+C) and other escapes as JSON string escapes.
import { readFileSync } from "node:fs";
import { PtySession } from "@oh-my-pi/pi-natives";
import { Terminal, TerminalQueryResponder } from "@oh-my-pi/pi-utils/vterm";

const sep = process.argv.indexOf("--");
const steps = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Array<{ wait?: string; send?: string; dump?: string; sleep?: number; timeoutMs?: number }>;
const [application, ...args] = process.argv.slice(sep + 1);
const cols = 110;
const rows = 34;

const term = new Terminal({ cols, rows, scrollback: 2000 });
const responder = new TerminalQueryResponder({ hostCursorHandshake: process.platform === "win32" });
const pty = new PtySession();
let exited: number | null = null;

const screen = (): string[] => {
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let r = buf.baseY; r < buf.baseY + rows; r++) out.push(buf.getLine(r)?.translateToString(true) ?? "");
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out;
};

const run = pty.startArgv({ application: application!, args, cols, rows, env: { ...process.env, TERM: "xterm-256color" } as Record<string, string>, timeoutMs: 120_000 }, (err, chunk) => {
  if (err || !chunk) return;
  term.write(chunk);
  const reply = responder.feed(chunk);
  if (reply) pty.write(reply);
});
run.then((r) => { exited = r.exitCode ?? -1; }, () => { exited = -1; });
const pump = setInterval(() => {}, 1000);

for (const step of steps) {
  if (step.wait) {
    const end = Date.now() + (step.timeoutMs ?? 30_000);
    while (!screen().join("\n").includes(step.wait)) {
      if (exited !== null || Date.now() > end) {
        console.log(`--- timed out waiting for ${JSON.stringify(step.wait)} (exit ${exited})\n${screen().join("\n")}`);
        clearInterval(pump);
        if (exited === null) pty.kill();
        process.exit(1);
      }
      await Bun.sleep(100);
    }
  }
  if (step.sleep) await Bun.sleep(step.sleep);
  if (step.dump) console.log(`\n===== ${step.dump} =====\n${screen().join("\n")}\n`);
  if (step.send) {
    for (const ch of step.send) {
      pty.write(ch);
      await Bun.sleep(8);
    }
    // After an idle spell ConPTY holds input until another key arrives: follow with F12, which apollo ignores.
    await Bun.sleep(30);
    pty.write("\x1b[24~");

  }
}
const end = Date.now() + 15_000;
while (exited === null && Date.now() < end) await Bun.sleep(100);
if (exited === null) {
  console.log("--- still running after the last step; killing it");
  pty.kill();
}
clearInterval(pump);
console.log(`--- exit ${exited}`);
