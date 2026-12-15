import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { credentialPaths, PathGuard, ProtectedPathError } from "../path-guard.js";

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "apollo-guard-writable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const writable = join(home, "chat-files");
  const chatDir = join(writable, "thread-1");
  mkdirSync(join(home, "secrets", "wv"), { recursive: true });
  mkdirSync(join(home, "import"), { recursive: true });
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(home, ".env"), "APOLLO_KEY=secret\n");
  writeFileSync(join(home, "config.json"), '{"token":"secret"}\n');
  writeFileSync(join(home, "secrets", "wv", "local.token"), "token\n");
  writeFileSync(join(home, "import", "SKILL.md"), "skill\n");
  writeFileSync(join(home, "other.txt"), "other\n");
  return { root, home, writable, chatDir };
}

test("PathGuard allows writes under a writable dir inside a sealed dir, while keeping the rest sealed", async (t) => {
  const { home, writable, chatDir } = setup(t);
  const guard = new PathGuard(credentialPaths(home), [home], [writable]);

  const target = await guard.checkWrite(join(chatDir, "a.txt"));
  assert.equal(target, join(realpathSync.native(chatDir), "a.txt"));

  const nested = await guard.checkWrite(join(chatDir, "sub", "deep", "b.txt"));
  assert.equal(nested, join(realpathSync.native(chatDir), "sub", "deep", "b.txt"));

  if (FOLDS_CASE) {
    const folded = await guard.checkWrite(join(home, "CHAT-FILES", "thread-1", "c.txt"));
    assert.equal(folded.toLowerCase(), join(realpathSync.native(chatDir), "c.txt").toLowerCase());
  }

  for (const refused of [
    join(home, "other.txt"),
    join(home, "import", "SKILL.md"),
    join(home, "new-dir", "x.txt"),
    join(chatDir, "..", "..", "other.txt"),
  ]) {
    await assert.rejects(guard.checkWrite(refused), (err: unknown) => err instanceof ProtectedPathError && /inside the Apollo home/.test(err.message), refused);
  }
});

test("PathGuard keeps credential paths refused for read and write even if listed under writable", async (t) => {
  const { home, writable } = setup(t);
  const guard = new PathGuard(credentialPaths(home), [home], [writable, join(home, "secrets"), join(home, ".env")]);

  for (const cred of [join(home, ".env"), join(home, "config.json"), join(home, "secrets", "wv", "local.token"), join(home, "secrets", "new.token")]) {
    await assert.rejects(guard.checkWrite(cred), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message), cred);
    await assert.rejects(guard.checkRead(cred), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message), cred);
  }
});

test("PathGuard refuses links and hard links inside a writable dir that lead to credentials or elsewhere in the sealed dir", async (t) => {
  const { home, writable, chatDir } = setup(t);
  const guard = new PathGuard(credentialPaths(home), [home], [writable]);

  // Junction / directory symlink escaping writable dir into sealed home or secrets.
  let dirLinks = true;
  try {
    symlinkSync(join(home, "import"), join(chatDir, "import-link"), "junction");
    symlinkSync(join(home, "secrets"), join(chatDir, "secrets-link"), "junction");
  } catch {
    dirLinks = false;
  }
  if (dirLinks) {
    await assert.rejects(guard.checkWrite(join(chatDir, "import-link", "SKILL.md")), (err: unknown) => err instanceof ProtectedPathError && /inside the Apollo home/.test(err.message));
    await assert.rejects(guard.checkWrite(join(chatDir, "secrets-link", "wv", "local.token")), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
    await assert.rejects(guard.checkWrite(join(chatDir, "secrets-link", "future.token")), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  }

  // File symlink (requires privilege on Windows without developer mode; skip gracefully when unsupported).
  let fileLinks = true;
  try {
    symlinkSync(join(home, "other.txt"), join(chatDir, "other-file-link.txt"), "file");
    symlinkSync(join(home, "config.json"), join(chatDir, "config-file-link.json"), "file");
  } catch {
    fileLinks = false;
  }
  if (fileLinks) {
    await assert.rejects(guard.checkWrite(join(chatDir, "other-file-link.txt")), (err: unknown) => err instanceof ProtectedPathError && /inside the Apollo home/.test(err.message));
    await assert.rejects(guard.checkWrite(join(chatDir, "config-file-link.json")), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  }

  // Hard link inside writable dir pointing to a credential file.
  const hardlink = join(chatDir, "env-copy.txt");
  linkSync(join(home, ".env"), hardlink);
  await assert.rejects(guard.checkWrite(hardlink), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  const fh = await open(hardlink, "r");
  try {
    await assert.rejects(guard.checkOpened(fh, hardlink), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  } finally {
    await fh.close();
  }
});

test("PathGuard hard-link protection still covers sibling secret dirs even when one subdir holds thousands of files", async (t) => {
  const { home, writable, chatDir } = setup(t);
  // Alphabetically first subdir with >2000 files would starve a naive DFS walk before reaching `secrets/zzz/real.token`.
  const noisy = join(home, "secrets", "aaa-noisy");
  mkdirSync(noisy, { recursive: true });
  for (let i = 0; i < 2100; i++) writeFileSync(join(noisy, `f${i}.log`), "x");
  const zzz = join(home, "secrets", "zzz");
  mkdirSync(zzz, { recursive: true });
  const realSecret = join(zzz, "real.token");
  writeFileSync(realSecret, "super-secret\n");

  const guard = new PathGuard(credentialPaths(home), [home], [writable]);
  const hardlink = join(chatDir, "zzz-copy.txt");
  linkSync(realSecret, hardlink);
  await assert.rejects(guard.checkWrite(hardlink), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  const fh = await open(hardlink, "r");
  try {
    await assert.rejects(guard.checkOpened(fh, hardlink), (err: unknown) => err instanceof ProtectedPathError && /credential file/.test(err.message));
  } finally {
    await fh.close();
  }
});
