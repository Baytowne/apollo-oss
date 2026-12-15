import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLog, consoleError, mayReload } from "../renderer-health.js";

test("a crashed page reloads at most 3 times a minute, then again once the minute has passed", () => {
  const recent: number[] = [];
  assert.deepEqual([0, 1_000, 2_000, 3_000].map((t) => mayReload(recent, t)), [true, true, true, false]);
  assert.equal(mayReload(recent, 61_500), true, "the oldest reload has left the window");
});

test("only page errors are recorded, in both of Electron's console-message shapes", () => {
  assert.equal(consoleError([{ level: "error", message: "boom", sourceId: "app.js", lineNumber: 7 }]), "boom (app.js:7)");
  assert.equal(consoleError([{ level: "info", message: "hello" }]), null);
  assert.equal(consoleError([{}, 3, "old boom", 9, "app.js"]), "old boom (app.js:9)");
  assert.equal(consoleError([{}, 1, "old info", 9, "app.js"]), null);
});

test("the log gets one timestamped line per event and never throws", () => {
  const file = join(mkdtempSync(join(tmpdir(), "renderer-log-")), "logs", "renderer.log");
  appendLog(file, "renderer gone: oom (exit code 1); reloading the window\n", new Date("2026-12-10T07:54:00Z"));
  assert.equal(readFileSync(file, "utf8"), "2026-12-10T07:54:00.000Z renderer gone: oom (exit code 1); reloading the window\n");
  assert.doesNotThrow(() => appendLog(join(file, "not-a-dir", "x.log"), "ignored"));
});
