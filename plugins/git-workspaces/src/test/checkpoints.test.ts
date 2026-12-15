import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecOptions, ExecResult, Runner } from "@apollo/plugin-sdk";
import { checkpointCapture, checkpointDiff, checkpointRestore } from "../checkpoints.js";

function localRunner(): Runner {
  return {
    exec(cmd: string, opts?: ExecOptions): Promise<ExecResult> {
      return new Promise((resolve) => {
        execFile(cmd, opts?.args ?? [], { cwd: opts?.cwd, env: { ...process.env, ...opts?.env }, maxBuffer: opts?.maxOutputBytes ?? 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr), timedOut: false, truncated: false });
        });
      });
    },
  } as unknown as Runner;
}

function makeRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ckpt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  g("init", "-b", "main");
  g("config", "core.autocrlf", "false");
  g("config", "user.email", "test@example.com");
  g("config", "user.name", "Tester");
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(dir, "keep.txt"), "keep\n");
  g("add", "app.ts", "keep.txt");
  g("commit", "-m", "init");
  return dir;
}

test("checkpoint capture, diff, restore and undo-via-backup preserve HEAD, owner index and untracked secrets", async (t) => {
  const repo = makeRepo(t);
  const runner = localRunner();
  // Owner has a staged edit AND an untracked .env file before the turn starts.
  writeFileSync(join(repo, "keep.txt"), "staged edit\n");
  execFileSync("git", ["add", "keep.txt"], { cwd: repo });
  writeFileSync(join(repo, ".env"), "SECRET=1\n");

  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const stagedBefore = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).trim();

  const snap = await checkpointCapture({ threadId: "t1", turnId: "turn-1", projectRoot: repo }, runner);
  assert.equal(snap.ok, true);
  if (!snap.ok) return;
  assert.equal(snap.branch, "main");
  assert.equal(snap.head, headBefore);

  // Agent turn edits app.ts, deletes keep.txt, and adds generated.ts.
  writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
  rmSync(join(repo, "keep.txt"));
  writeFileSync(join(repo, "generated.ts"), "export const x = 42;\n");

  const diff = await checkpointDiff({ projectRoot: repo, tree: snap.tree }, runner);
  assert.deepEqual(
    diff.files.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "app.ts", status: "modified" },
      { path: "generated.ts", status: "added" },
      { path: "keep.txt", status: "deleted" },
    ],
  );

  // Restore to before Turn 1.
  const restored = await checkpointRestore({ threadId: "t1", projectRoot: repo, tree: snap.tree }, runner);
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(join(repo, "app.ts"), "utf8"), "export const v = 1;\n");
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "staged edit\n");
  assert.equal(existsSync(join(repo, "generated.ts")), false);
  assert.equal(readFileSync(join(repo, ".env"), "utf8"), "SECRET=1\n", "untracked .env secret is untouched");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(), headBefore);
  assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).trim(), stagedBefore);

  // Undo the restore using the returned backupTree.
  const undone = await checkpointRestore({ threadId: "t1", projectRoot: repo, tree: restored.backupTree }, runner);
  assert.equal(undone.ok, true);
  assert.equal(readFileSync(join(repo, "app.ts"), "utf8"), "export const v = 2;\n");
  assert.equal(readFileSync(join(repo, "generated.ts"), "utf8"), "export const x = 42;\n");
  assert.equal(existsSync(join(repo, "keep.txt")), false);
});

test("checkpointCapture returns not_a_git_repo outside git", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-nogit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await checkpointCapture({ threadId: "t1", turnId: "turn-1", projectRoot: dir }, localRunner());
  assert.deepEqual(res, { ok: false, reason: "not_a_git_repo" });
});

test("checkpointCapture slot end: its own index and a -end ref, so it never contends with a turn's start capture", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-cp-end-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k!, v!], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "a edited\n");
  const runner = localRunner();
  const [start, end] = await Promise.all([
    checkpointCapture({ threadId: "t1", turnId: "turn-2", projectRoot: dir }, runner),
    checkpointCapture({ threadId: "t1", turnId: "turn-1", projectRoot: dir, slot: "end" }, runner),
  ]);
  assert.ok(start.ok && end.ok);
  if (!start.ok || !end.ok) return;
  assert.equal(end.ref, "refs/apollo/checkpoints/t1/turn-1-end");
  assert.equal(start.tree, end.tree);
  assert.ok(existsSync(join(dir, ".git", "apollo-checkpoint-end.index")));
  await assert.rejects(checkpointCapture({ threadId: "t1", turnId: "x", projectRoot: dir, slot: "middle" }, runner), /Invalid slot/);
});
