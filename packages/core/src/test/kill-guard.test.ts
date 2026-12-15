import assert from "node:assert/strict";
import { test } from "node:test";
import { broadKill, shellText } from "../kill-guard.js";

test("the pkill that killed three agents and a compaction is refused, and so are other family-wide kills", () => {
  const incident = `pkill -f "scripts/run_ink9um.py" ; sleep 2; pkill -f "bash -c" -f run_ink9um 2>/dev/null; ps aux | grep -c "[r]un_ink9um"`;
  assert.match(broadKill(incident) ?? "", /"-f" became a pattern of its own/);
  for (const bad of ["pkill -f node", "sudo pkill -9 -f python3", "killall node", "pkill claude", "pkill -f 'bash -c'", "pkill -f py", "/usr/bin/pkill -f ollama"])
    assert.ok(broadKill(bad), bad);
});

test("targeted kills pass", () => {
  for (const ok of [
    `pkill -f "scripts/run_ink9um.py"`,
    `pkill -f "vite preview --port 4977"`,
    "kill 12345",
    "sudo -n killall dasd",
    "pkill -TERM -f s2_scar_detector",
    "pgrep -fl node",
    "pkill -u alex -f 'python -I scripts/fetch_seismic.py'",
    "echo pkill node is bad",
  ]) assert.equal(broadKill(ok), null, ok);
});

test("shell text comes from bash and command_start (command or a bash/sh script)", () => {
  assert.equal(shellText("bash", { command: "ls" }), "ls");
  assert.equal(shellText("command_start", { script: { interpreter: "bash", source: "pkill node" } }), "pkill node");
  assert.equal(shellText("command_start", { script: { interpreter: "python", source: "x" } }), null);
  assert.equal(shellText("read_file", { command: "pkill node" }), null);
});
