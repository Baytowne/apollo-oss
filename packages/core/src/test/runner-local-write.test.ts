// Local runner writeFile: atomic replace, mode/link behaviour, cleanup, and the expectSha256 precondition.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStaleWrite, sha256Hex, STALE_WRITE_PREFIX } from "@apollo/plugin-sdk";
import { createLocalRunner, homeGuard } from "../runner-local.js";

const POSIX = process.platform !== "win32";
const ROOT = POSIX && typeof process.getuid === "function" && process.getuid() === 0;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "apollo-write-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const proj = join(root, "proj");
  mkdirSync(home);
  mkdirSync(proj);
  return { proj, runner: createLocalRunner(proj, { guard: homeGuard(home) }) };
}
const leftovers = (dir: string) => readdirSync(dir).filter((n) => n.includes(".apollo-") && n.endsWith(".tmp"));

test("a rewrite replaces the file atomically, keeps its mode and leaves no temporary", { skip: !POSIX }, async (t) => {
  const { proj, runner } = setup(t);
  const f = join(proj, "run.sh");
  writeFileSync(f, "#!/bin/sh\necho old\n");
  chmodSync(f, 0o751);
  const before = statSync(f);
  await runner.writeFile("run.sh", "#!/bin/sh\necho new\n");
  const after = statSync(f);
  assert.equal(readFileSync(f, "utf8"), "#!/bin/sh\necho new\n");
  assert.equal(after.mode & 0o7777, 0o751, "mode kept exactly, umask notwithstanding");
  assert.notEqual(after.ino, before.ino, "a new file was renamed into place, not truncated in place");
  assert.deepEqual(leftovers(proj), []);
});

test("a symbolic link keeps pointing at its target; a hard-linked file is written in place for all its names", { skip: !POSIX }, async (t) => {
  const { proj, runner } = setup(t);
  mkdirSync(join(proj, "real"));
  writeFileSync(join(proj, "real", "cfg.json"), "{}\n");
  symlinkSync(join(proj, "real", "cfg.json"), join(proj, "cfg-link.json"));
  await runner.writeFile("cfg-link.json", '{"a":1}\n');
  assert.equal(lstatSync(join(proj, "cfg-link.json")).isSymbolicLink(), true, "the link itself is not replaced");
  assert.equal(readFileSync(join(proj, "real", "cfg.json"), "utf8"), '{"a":1}\n');
  assert.deepEqual(leftovers(join(proj, "real")), []);

  writeFileSync(join(proj, "a.txt"), "shared\n");
  linkSync(join(proj, "a.txt"), join(proj, "b.txt"));
  const ino = statSync(join(proj, "a.txt")).ino;
  await runner.writeFile("a.txt", "both names\n");
  assert.equal(readFileSync(join(proj, "b.txt"), "utf8"), "both names\n", "the other hard link sees the new content");
  assert.equal(statSync(join(proj, "a.txt")).ino, ino);
});

test("a read-only file stays refused, a directory is not replaced, and neither leaves a temporary", { skip: !POSIX || ROOT }, async (t) => {
  const { proj, runner } = setup(t);
  const f = join(proj, "locked.txt");
  writeFileSync(f, "keep\n");
  chmodSync(f, 0o444);
  await assert.rejects(runner.writeFile("locked.txt", "nope\n"), /EACCES/);
  assert.equal(readFileSync(f, "utf8"), "keep\n");
  mkdirSync(join(proj, "dir"));
  await assert.rejects(runner.writeFile("dir", "x"), /not a regular file/);
  assert.deepEqual(leftovers(proj), []);
});

test("expectSha256: matching content writes; changed, unexpected or missing content refuses and writes nothing", async (t) => {
  const { proj, runner } = setup(t);
  const f = join(proj, "notes.md");
  writeFileSync(f, "v1\n");
  const seen = sha256Hex(readFileSync(f));
  await runner.writeFile("notes.md", "v2\n", { expectSha256: seen });
  assert.equal(readFileSync(f, "utf8"), "v2\n");
  // The owner edited it meanwhile: the old hash no longer matches.
  const stale = await runner.writeFile("notes.md", "v3 from a stale read\n", { expectSha256: seen }).catch((e: unknown) => e);
  assert.ok(isStaleWrite(stale), String(stale));
  assert.match(String(stale), new RegExp(`${STALE_WRITE_PREFIX} notes\\.md changed since it was read; nothing was written`));
  assert.equal(readFileSync(f, "utf8"), "v2\n");
  await assert.rejects(runner.writeFile("notes.md", "create\n", { expectSha256: null }), /stale write: notes\.md now exists/);
  await assert.rejects(runner.writeFile("gone.md", "x", { expectSha256: seen }), /stale write/);
  await runner.writeFile("new.md", "fresh\n", { expectSha256: null });
  assert.equal(readFileSync(join(proj, "new.md"), "utf8"), "fresh\n");
  await assert.rejects(runner.writeFile("notes.md", "x", { expectSha256: "NOT-A-HASH" }), /expectSha256 must be/);
  assert.deepEqual(leftovers(proj), []);
});
