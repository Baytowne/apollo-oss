import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "@apollo/plugin-sdk";
import { parseFiles, sourceDiff, sourceOverview, sourceStage } from "../source.js";

const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
const shellArgs = (cmd: string) => (process.platform === "win32" ? ["/d", "/s", "/c", cmd] : ["-c", cmd]);

/** A runner on this machine, the shape the core's local runner has. */
function localRunner(): Runner {
  const unused = () => Promise.reject(new Error("not used"));
  return {
    exec(command, opts) {
      return new Promise((resolve) => {
        execFile(shell, shellArgs(command), { cwd: opts?.cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...opts?.env } }, (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          const max = opts?.maxOutputBytes ?? Infinity;
          const truncated = Buffer.byteLength(String(stdout)) > max;
          resolve({ exitCode: code, stdout: truncated ? `${String(stdout).slice(0, max)}\n[output truncated at ${max} bytes]` : String(stdout), stderr: String(stderr), truncated, timedOut: false });
        });
      });
    },
    async readFile(path, opts) {
      const text = readFileSync(path, "utf8");
      const max = opts?.maxBytes ?? Infinity;
      return { text: text.slice(0, max), truncated: text.length > max };
    },
    writeFile: unused,
    async stat(path) {
      if (!existsSync(path)) return null;
      const st = statSync(path);
      return { kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", size: st.size };
    },
    listDir: unused,
    home: unused,
  };
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function tempRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "apollo-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "config", "user.email", "test@example.com");
  gitIn(dir, "config", "user.name", "Test");
  gitIn(dir, "config", "core.autocrlf", "false");
  gitIn(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  gitIn(dir, "add", "a.txt");
  gitIn(dir, "commit", "-q", "-m", "init");
  return dir;
}

test("parseFiles tells staged from unstaged, keeps untracked and renames, and attaches line counts", () => {
  const files = parseFiles(" M a.ts\nM  b.ts\nMM c.ts\nA  new.txt\n?? loose.txt\nR  old.txt -> moved.txt\n D gone.txt\n", "3\t1\ta.ts\n2\t0\tb.ts\n0\t0\told.txt => moved.txt\n");
  const by = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.deepEqual(by["a.ts"], { path: "a.ts", status: "modified", staged: false, unstaged: true, additions: 3, deletions: 1 });
  assert.deepEqual(by["b.ts"], { path: "b.ts", status: "modified", staged: true, unstaged: false, additions: 2, deletions: 0 });
  assert.deepEqual([by["c.ts"]!.staged, by["c.ts"]!.unstaged], [true, true]);
  assert.deepEqual([by["new.txt"]!.status, by["new.txt"]!.staged], ["added", true]);
  assert.deepEqual([by["loose.txt"]!.status, by["loose.txt"]!.staged, by["loose.txt"]!.unstaged], ["untracked", false, true]);
  assert.deepEqual([by["moved.txt"]!.status, by["moved.txt"]!.origPath], ["renamed", "old.txt"]);
  assert.deepEqual([by["gone.txt"]!.status, by["gone.txt"]!.unstaged], ["deleted", true]);
});

test("overview: branch, head, working tree, worktrees and branches with ahead/behind against main, on a real repo", async (t) => {
  const dir = tempRepo(t);
  const runner = localRunner();
  // A linked worktree on an agent branch with one commit of its own, beside the repo (inside it, git would list it as untracked).
  const wt = join(mkdtempSync(join(tmpdir(), "apollo-source-wt-")), "wt-agent");
  t.after(() => rmSync(join(wt, ".."), { recursive: true, force: true, maxRetries: 5 }));
  gitIn(dir, "worktree", "add", "-q", "-b", "agent/legion", wt);
  writeFileSync(join(wt, "legion.txt"), "march\n");
  gitIn(wt, "add", "legion.txt");
  gitIn(wt, "commit", "-q", "-m", "legion");
  // Main moves on too, and has staged, unstaged and untracked work.
  writeFileSync(join(dir, "b.txt"), "b\n");
  gitIn(dir, "add", "b.txt");
  gitIn(dir, "commit", "-q", "-m", "second");
  writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(dir, "c.txt"), "c\n");
  gitIn(dir, "add", "c.txt");
  writeFileSync(join(dir, "loose.txt"), "x\n");

  const o = await sourceOverview({ projectRoot: dir }, runner);
  assert.equal(o.repo, true);
  assert.equal(o.branch, "main");
  assert.equal(o.base, "main");
  assert.equal(o.head?.subject, "second");
  assert.match(o.head?.sha ?? "", /^[0-9a-f]{40}$/);
  assert.equal(o.upstream, null);
  const by = Object.fromEntries(o.files.map((f) => [f.path, f]));
  assert.deepEqual(by["a.txt"], { path: "a.txt", status: "modified", staged: false, unstaged: true, additions: 2, deletions: 1 });
  assert.deepEqual(by["c.txt"], { path: "c.txt", status: "added", staged: true, unstaged: false, additions: 1, deletions: 0 });
  assert.deepEqual(by["loose.txt"], { path: "loose.txt", status: "untracked", staged: false, unstaged: true, additions: 0, deletions: 0 });
  assert.equal(o.files.length, 3, "the linked worktree's files are not the main tree's");
  assert.equal(o.worktrees.length, 2);
  assert.deepEqual([o.worktrees[0]!.main, o.worktrees[0]!.branch], [true, "main"]);
  assert.deepEqual([o.worktrees[1]!.main, o.worktrees[1]!.branch, o.worktrees[1]!.locked], [false, "agent/legion", false]);
  assert.match(o.worktrees[1]!.head, /^[0-9a-f]{7}$/);
  const legion = o.branches.find((b) => b.name === "agent/legion")!;
  const main = o.branches.find((b) => b.name === "main")!;
  assert.deepEqual([legion.ahead, legion.behind, legion.subject, legion.current], [1, 1, "legion", false]);
  assert.ok(legion.worktree && legion.worktree.replace(/\\/g, "/").endsWith("wt-agent"));
  assert.deepEqual([main.ahead, main.behind, main.current], [0, 0, true]);
  assert.match(legion.when, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(o.truncated, false);
});

test("overview on a directory that is not a repository, and on an unborn branch", async (t) => {
  const runner = localRunner();
  const plain = mkdtempSync(join(tmpdir(), "apollo-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  // Not inside any repository: HOME keeps git from finding one above tmp, and tmp itself is no repo.
  const o = await sourceOverview({ projectRoot: plain }, runner);
  assert.deepEqual([o.repo, o.files, o.branches], [false, [], []]);
  const dir = mkdtempSync(join(tmpdir(), "apollo-unborn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "s.txt"), "a\n");
  gitIn(dir, "add", "s.txt");
  const u = await sourceOverview({ projectRoot: dir }, runner);
  assert.deepEqual([u.repo, u.branch, u.head, u.base], [true, "main", null, "main"]);
  assert.deepEqual(u.files.map((f) => [f.path, f.status, f.staged]), [["s.txt", "added", true]]);
  await assert.rejects(sourceOverview({ projectRoot: "relative/path" }, runner), /absolute/);
});

test("diff: a tracked file since HEAD, its staged part alone, an untracked file read from the runner, and a branch over its base", async (t) => {
  const dir = tempRepo(t);
  const runner = localRunner();
  gitIn(dir, "branch", "agent/tags");
  writeFileSync(join(dir, "a.txt"), "one\nTWO\n");
  gitIn(dir, "add", "a.txt");
  writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(dir, "fresh.txt"), "new line\nsecond");
  writeFileSync(join(dir, "pic.bin"), Buffer.from([0, 1, 2, 255]));

  const all = await sourceDiff({ projectRoot: dir, path: "a.txt" }, runner);
  assert.match(all.diff, /\+TWO\n\+three/);
  assert.deepEqual(all.files, [{ path: "a.txt", additions: 2, deletions: 1 }]);
  const staged = await sourceDiff({ projectRoot: dir, path: "a.txt", staged: true }, runner);
  assert.match(staged.diff, /\+TWO/);
  assert.doesNotMatch(staged.diff, /three/);
  const working = await sourceDiff({ projectRoot: dir, path: "a.txt", staged: false }, runner);
  assert.match(working.diff, /\+three/);
  assert.doesNotMatch(working.diff, /\+TWO/);
  const fresh = await sourceDiff({ projectRoot: dir, path: "fresh.txt" }, runner);
  assert.equal(fresh.diff, "diff --git a/fresh.txt b/fresh.txt\nnew file\n--- /dev/null\n+++ b/fresh.txt\n@@ -0,0 +1,2 @@\n+new line\n+second\n\\ No newline at end of file\n");
  assert.deepEqual(fresh.files, [{ path: "fresh.txt", additions: 2, deletions: 0 }]);
  assert.match((await sourceDiff({ projectRoot: dir, path: "pic.bin" }, runner)).diff, /Binary file pic\.bin added/);

  // The branch has its own commit; main has moved too, and that is not shown as a removal.
  gitIn(dir, "stash", "-q", "-u");
  gitIn(dir, "checkout", "-q", "agent/tags");
  writeFileSync(join(dir, "tags.txt"), "tag\n");
  gitIn(dir, "add", "tags.txt");
  gitIn(dir, "commit", "-q", "-m", "tags");
  gitIn(dir, "checkout", "-q", "main");
  writeFileSync(join(dir, "main-only.txt"), "m\n");
  gitIn(dir, "add", "main-only.txt");
  gitIn(dir, "commit", "-q", "-m", "main moves");
  const branch = await sourceDiff({ projectRoot: dir, branch: "agent/tags" }, runner);
  assert.match(branch.diff, /\+\+\+ b\/tags\.txt/);
  assert.doesNotMatch(branch.diff, /main-only/);
  assert.deepEqual(branch.files, [{ path: "tags.txt", additions: 1, deletions: 0 }]);
  await assert.rejects(sourceDiff({ projectRoot: dir, branch: "x;rm -rf" }, runner), /Invalid branch name/);
  await assert.rejects(sourceDiff({ projectRoot: dir, path: "a.txt;echo" }, runner), /Unsupported characters/);
  await assert.rejects(sourceDiff({ projectRoot: dir }, runner), /path or branch/);
});

test("stage, unstage and discard change the index and working tree exactly as asked, and refuse bad input before running git", async (t) => {
  const dir = tempRepo(t);
  const runner = localRunner();
  writeFileSync(join(dir, "a.txt"), "one\nTWO\n");
  writeFileSync(join(dir, "n.txt"), "n\n");
  writeFileSync(join(dir, "loose.txt"), "x\n");
  const files = async () => Object.fromEntries((await sourceOverview({ projectRoot: dir }, runner)).files.map((f) => [f.path, `${f.status}${f.staged ? " staged" : ""}${f.unstaged ? " unstaged" : ""}`]));

  assert.deepEqual(await sourceStage({ projectRoot: dir, action: "stage", paths: ["a.txt", "n.txt"] }, runner), { action: "stage", paths: ["a.txt", "n.txt"] });
  assert.deepEqual(await files(), { "a.txt": "modified staged", "n.txt": "added staged", "loose.txt": "untracked unstaged" });
  await sourceStage({ projectRoot: dir, action: "unstage", paths: ["n.txt"] }, runner);
  assert.deepEqual(await files(), { "a.txt": "modified staged", "n.txt": "untracked unstaged", "loose.txt": "untracked unstaged" });
  // Discard: a tracked file goes back to the index (a.txt keeps its staged TWO), an untracked file is deleted.
  writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\n");
  await sourceStage({ projectRoot: dir, action: "discard", paths: ["a.txt", "loose.txt"] }, runner);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "one\nTWO\n");
  assert.equal(existsSync(join(dir, "loose.txt")), false);
  assert.deepEqual(await files(), { "a.txt": "modified staged", "n.txt": "untracked unstaged" });
  // A deletion stages as a deletion.
  rmSync(join(dir, "n.txt"));
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "two");
  rmSync(join(dir, "a.txt"));
  await sourceStage({ projectRoot: dir, action: "stage", paths: ["a.txt"] }, runner);
  assert.deepEqual(await files(), { "a.txt": "deleted staged" });

  const calls: string[] = [];
  const spy: Runner = { ...runner, exec: (c, o) => { calls.push(c); return runner.exec(c, o); } };
  await assert.rejects(sourceStage({ projectRoot: dir, action: "commit", paths: ["a.txt"] }, spy), /action must be/);
  await assert.rejects(sourceStage({ projectRoot: dir, action: "stage", paths: [] }, spy), /paths must list/);
  await assert.rejects(sourceStage({ projectRoot: dir, action: "stage", paths: ["a.txt; rm -rf /"] }, spy), /Unsupported characters/);
  await assert.rejects(sourceStage({ projectRoot: dir, action: "discard", paths: ["$(whoami)"] }, spy), /Unsupported characters/);
  assert.deepEqual(calls, [], "nothing ran for refused input");
});
