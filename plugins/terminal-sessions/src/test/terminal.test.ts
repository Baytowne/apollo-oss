import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { TerminalSessions, connectionCommand } from "../terminal.js";

test("connectionCommand passes safe project cwd for SSH sh and powershell", () => {
  const sh = connectionCommand({ id: "s1", kind: "ssh", name: "Mac", settings: { host: "mac.local", user: "alex", shell: "sh" } }, "/Users/alex/my'proj");
  assert.equal(sh.file, "ssh");
  assert.match(sh.args.at(-1)!, /cd -- '\/Users\/alex\/my'\\''proj'/);
  const ps = connectionCommand({ id: "s2", kind: "ssh", name: "PC", settings: { host: "pc.local", user: "alex", shell: "powershell" } }, "C:/work/apollo");
  assert.match(ps.args.at(-1)!, /Set-Location -LiteralPath 'C:\/work\/apollo'/);
});

test("local PTY accepts input, replays output and stops serving a closed session", async () => {
  const sessions = new TerminalSessions();
  try {
    assert.throws(() => sessions.open({ id: "bad", kind: "ssh", name: "Bad", settings: { host: "-evil", user: "alex" } }, 80, 24), /invalid SSH/);
    const { token } = sessions.open({ id: "local", kind: "local", name: "This computer", settings: {} }, 80, 24);
    assert.throws(() => sessions.input(token, ""), /invalid terminal input/);
    sessions.input(token, "echo APOLLO_PTY_71\r");
    let last = { events: [] as { cursor: number; data: string }[], cursor: 0 };
    for (let i = 0; i < 60; i++) {
      last = sessions.read(token, 0);
      if (/\r\nAPOLLO_PTY_71/.test(last.events.map((e) => e.data).join(""))) break;
      await delay(50);
    }
    assert.match(last.events.map((e) => e.data).join(""), /\r\nAPOLLO_PTY_71/);
    assert.deepEqual(sessions.read(token, last.cursor).events, []);
    sessions.resize(token, 100, 30);
    sessions.close(token);
    assert.throws(() => sessions.read(token, 0), /expired/);
  } finally {
    sessions.dispose();
  }
});
