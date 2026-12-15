import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { exec, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirEntry, ExecOptions, ExecResult, Runner, ToolContext } from "@apollo/plugin-sdk";
import {
  DIFF_MAX,
  TOOL_MAX,
  bound,
  branchName,
  changes,
  diffPaths,
  gitDiff,
  gitStatus,
  gitWorktreeAdd,
  gitWorktreeRemove,
  parseNumstat,
  parsePorcelain,
  quotePathspec,
  worktreeTarget,
} from "../git.js";

const PORCELAIN = String.raw`## main...origin/main [ahead 1]
 M src/a.ts
M  src/b.ts
A  new.txt
 D gone.txt
R  old name.txt -> new name.txt
?? "tab\there.txt"
?? "caf\303\251.txt"
UU conflict.txt
`;

const NUMSTAT = String.raw`3	1	src/a.ts
-	-	img.png
0	0	src/{old => new}/f.ts
2	2	a.txt => b.txt
1	0	"caf\303\251.txt"
`;

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  "-old",
  "+++ not a header",
  "diff --git a/gone.txt b/gone.txt",
  "deleted file mode 100644",
  "--- a/gone.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-bye",
  "diff --git a/old.txt b/renamed.txt",
  "similarity index 100%",
  "rename from old.txt",
  "rename to renamed.txt",
  "diff --git a/img.png b/img.png",
  "index 444..555 100644",
  "Binary files a/img.png and b/img.png differ",
  "diff --git a/with space.txt b/with space.txt",
  "--- a/with space.txt\t",
  "+++ b/with space.txt\t",
  "@@ -1 +1 @@",
  "-a",
  "+b",
  "",
].join("\n");

test("parsePorcelain maps entries, renames and quoted paths", () => {
  assert.deepEqual(
    parsePorcelain(PORCELAIN).map((e) => [e.path, e.status]),
    [
      ["src/a.ts", "modified"],
      ["src/b.ts", "modified"],
      ["new.txt", "added"],
      ["gone.txt", "deleted"],
      ["new name.txt", "renamed"],
      ["tab\there.txt", "untracked"],
      ["café.txt", "untracked"],
      ["conflict.txt", "conflicted"],
    ],
  );
  assert.equal(parsePorcelain(PORCELAIN)[4]?.origPath, "old name.txt");
});

test("parseNumstat handles binary, renames and quoting", () => {
  assert.deepEqual(parseNumstat(NUMSTAT), [
    { path: "src/a.ts", additions: 3, deletions: 1 },
    { path: "img.png", additions: 0, deletions: 0 },
    { path: "src/new/f.ts", additions: 0, deletions: 0 },
    { path: "b.txt", additions: 2, deletions: 2 },
    { path: "café.txt", additions: 1, deletions: 0 },
  ]);
});

test("diffPaths extracts one path per file section", () => {
  assert.deepEqual(diffPaths(DIFF), ["src/a.ts", "gone.txt", "renamed.txt", "img.png", "with space.txt"]);
  assert.deepEqual(diffPaths('diff --git "a/x\\ty" "b/x\\ty"\nnew file mode 100644\n'), ["x\ty"]);
  assert.deepEqual(diffPaths(""), []);
});

test("bound truncates by bytes with a marker", () => {
  assert.equal(bound("abc", 3), "abc");
  assert.match(bound("abcdef", 3), /^abc\n\[truncated/);
  assert.match(bound("abc", 10, true), /^abc\n\[truncated/);
});

test("quotePathspec accepts plain paths and rejects shell metacharacters", () => {
  assert.equal(quotePathspec("src\\a b.ts"), '"src/a b.ts"');
  for (const bad of ["a;rm -rf /", "$(x)", "a`b`", 'a"b', "a%PATH%", "a&b", ""]) {
    assert.throws(() => quotePathspec(bad));
  }
});

function fakeCtx(result: Partial<ExecResult>, projectRoot: string | null = "/repo") {
  const calls: { command: string; opts?: ExecOptions }[] = [];
  const unused = () => Promise.reject(new Error("not used"));
  const runner: Runner = {
    async exec(command, opts) {
      calls.push({ command, opts });
      return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, ...result };
    },
    readFile: unused,
    writeFile: unused,
    stat: unused,
    listDir: unused,
    home: unused,
  };
  const ctx: ToolContext = {
    threadId: "t1",
    toolCallId: "c1",
    projectRoot,
    runner,
    signal: new AbortController().signal,
    progress() {},
  };
  return { ctx, calls };
}

test("git_status runs porcelain status in the project root", async () => {
  const { ctx, calls } = fakeCtx({ stdout: PORCELAIN });
  const res = await gitStatus({}, ctx);
  assert.equal(res.isError, undefined);
  assert.equal(res.output, PORCELAIN);
  assert.equal(res.locations?.[0], "src/a.ts");
  assert.match(calls[0]!.command, /^git .*status --porcelain=v1 -b$/);
  assert.equal(calls[0]!.opts?.cwd, "/repo");

  const scoped = fakeCtx({ stdout: "## main\n" });
  await gitStatus({ path: "src" }, scoped.ctx);
  assert.match(scoped.calls[0]!.command, /status --porcelain=v1 -b -- "src"$/);
});

test("git_diff returns bounded text content and changed paths", async () => {
  const { ctx, calls } = fakeCtx({ stdout: DIFF });
  const res = await gitDiff({ staged: true, path: "src/a.ts" }, ctx);
  assert.match(calls[0]!.command, /^git .*diff --staged --no-color .* -- "src\/a.ts"$/);
  assert.deepEqual(res.content, [{ type: "text", text: DIFF }]);
  assert.deepEqual(res.locations, ["src/a.ts", "gone.txt", "renamed.txt", "img.png", "with space.txt"]);

  const big = fakeCtx({ stdout: "x".repeat(TOOL_MAX + 100) });
  const bigRes = await gitDiff(undefined, big.ctx);
  assert.doesNotMatch(big.calls[0]!.command, /--staged/);
  assert.ok(Buffer.byteLength(bigRes.output) < TOOL_MAX + 100);
  assert.match(bigRes.output, /\[truncated: output exceeded 65536 bytes\]$/);

  const empty = await gitDiff({}, fakeCtx({ stdout: "" }).ctx);
  assert.equal(empty.output, "No changes.");
});

test("tools report errors without running bad input", async () => {
  const failing = await gitStatus({}, fakeCtx({ exitCode: 128, stderr: "fatal: not a git repository" }).ctx);
  assert.equal(failing.isError, true);
  assert.match(failing.output, /not a git repository/);

  const timedOut = await gitDiff({}, fakeCtx({ exitCode: null, timedOut: true }).ctx);
  assert.equal(timedOut.isError, true);

  for (const [input, root] of [[{}, null], [{ path: "a;b" }, "/repo"], [{ staged: "yes" }, "/repo"], ["str", "/repo"]] as const) {
    const { ctx, calls } = fakeCtx({}, root);
    const res = await gitDiff(input, ctx);
    assert.equal(res.isError, true);
    assert.equal(calls.length, 0);
  }
});

function gitIn(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function tempRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "apollo-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  gitIn(dir, "init", "-q");
  gitIn(dir, "config", "user.email", "test@example.com");
  gitIn(dir, "config", "user.name", "Test");
  gitIn(dir, "config", "core.autocrlf", "false");
  gitIn(dir, "config", "commit.gpgsign", "false");
  return dir;
}

test("changes reports staged, unstaged and untracked files of a real repo", async (t) => {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  gitIn(dir, "add", "a.txt");
  gitIn(dir, "commit", "-q", "-m", "init");
  writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(dir, "c.txt"), "x\n");
  gitIn(dir, "add", "c.txt");
  writeFileSync(join(dir, "b.txt"), "untracked\n");

  const res = await changes({ connectionId: "local", projectRoot: dir }, localCtx(dir).runner);
  const byPath = Object.fromEntries(res.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath["a.txt"], { path: "a.txt", status: "modified", additions: 2, deletions: 1 });
  assert.deepEqual(byPath["c.txt"], { path: "c.txt", status: "added", additions: 1, deletions: 0 });
  assert.deepEqual(byPath["b.txt"], { path: "b.txt", status: "untracked", additions: 0, deletions: 0 });
  assert.equal(res.files.length, 3);
  assert.match(res.diff, /\+TWO/);
  assert.match(res.diff, /\+\+\+ b\/c\.txt/);
});

test("changes works on an unborn branch", async (t) => {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "s.txt"), "a\nb\n");
  gitIn(dir, "add", "s.txt");
  const res = await changes({ connectionId: "local", projectRoot: dir }, localCtx(dir).runner);
  assert.deepEqual(res.files, [{ path: "s.txt", status: "added", additions: 2, deletions: 0 }]);
  assert.match(res.diff, /\+a\n\+b/);
});

test("review returns a bounded partial diff instead of failing when the runner hits its output cap", async (t) => {
  const dir = committedRepo(t);
  writeFileSync(join(dir, "a.txt"), Array.from({ length: 40_000 }, (_, i) => `line ${i}\n`).join(""));
  const res = await changes({ connectionId: "remote", projectRoot: dir }, localCtx(dir).runner);
  assert.equal(res.files.find((f) => f.path === "a.txt")?.status, "modified");
  assert.match(res.diff, /\[truncated: output exceeded/);
  assert.ok(Buffer.byteLength(res.diff) <= DIFF_MAX + 100);
});

test("changes rejects a missing directory on the selected runner and invalid roots", async () => {
  const missing = join(tmpdir(), `apollo-missing-${process.pid}-${Date.now()}`);
  const runner = localCtx(missing).runner;
  await assert.rejects(changes({ connectionId: "ssh-1", projectRoot: missing }, runner), /not a directory/);
  await assert.rejects(changes({ connectionId: "ssh-1", projectRoot: "C:\\missing" }, runner), /not a directory/);
  await assert.rejects(changes({ connectionId: "x" }, runner), /projectRoot/);
  await assert.rejects(changes({ connectionId: "x", projectRoot: "relative/path" }, runner), /absolute/);
  await assert.rejects(changes(null, runner), /projectRoot/);
});

test("worktreeTarget and branchName reject traversal, absolute paths and shell metacharacters", () => {
  assert.equal(worktreeTarget("wt\\feature/./x/"), "wt/feature/x");
  for (const bad of ["", "  ", ".", "../out", "a/../../b", "/abs", "C:/x", "c:x", ".git/wt", "a/.GIT/b", "GIT~1/x", "a.", "a ", "a:b", "a;b", "$(x)", "a`b`", 'a"b', "a%TEMP%", "a&b", "a|b", 42, null]) {
    assert.throws(() => worktreeTarget(bad), Error, JSON.stringify(bad));
  }
  assert.equal(branchName("feat/x-1.2_y"), "feat/x-1.2_y");
  for (const bad of ["", "-b", "--force", "a..b", "a//b", "a/.b", "a.lock", "a/", "a.", "a b", 'a"&calc&"', "$(id)", "a;b", "a@{1}", "a~1", "a^", "a:b", 7]) {
    assert.throws(() => branchName(bad), Error, JSON.stringify(bad));
  }
});

test("worktree tools refuse bad input before touching the runner", async () => {
  const cases: [typeof gitWorktreeAdd, unknown][] = [
    [gitWorktreeAdd, { branch: "x", targetPath: "../outside" }],
    [gitWorktreeAdd, { branch: "x", targetPath: "wt\" & echo pwned > p & \"" }],
    [gitWorktreeAdd, { branch: "x&calc", targetPath: "wt" }],
    [gitWorktreeAdd, { branch: "--orphan", targetPath: "wt" }],
    [gitWorktreeAdd, { targetPath: "wt" }],
    [gitWorktreeRemove, { targetPath: "wt" }],
    [gitWorktreeRemove, { targetPath: "wt", confirm: "yes" }],
    [gitWorktreeRemove, { targetPath: "/etc", confirm: true }],
    [gitWorktreeRemove, { targetPath: "$(rm -rf ~)", confirm: true }],
    [gitWorktreeRemove, "wt"],
  ];
  for (const [handler, input] of cases) {
    const { ctx, calls } = fakeCtx({});
    const res = await handler(input, ctx);
    assert.equal(res.isError, true, JSON.stringify(input));
    assert.equal(calls.length, 0);
  }
  const noRoot = await gitWorktreeAdd({ branch: "x", targetPath: "wt" }, fakeCtx({}, null).ctx);
  assert.match(noRoot.output, /No project root/);
});

/** Runner mirroring the core local runner: the platform shell via child_process.exec, real filesystem. */
function localCtx(projectRoot: string): ToolContext {
  const unused = () => Promise.reject(new Error("not used"));
  const runner: Runner = {
    exec: (command, opts = {}) => {
      const { promise, resolve } = Promise.withResolvers<ExecResult>();
      exec(command, { cwd: opts.cwd, timeout: opts.timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        const max = opts.maxOutputBytes ?? Infinity;
        const bytes = Buffer.from(stdout, "utf8");
        const truncated = bytes.length + Buffer.byteLength(stderr) > max;
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ exitCode: err?.killed || truncated ? null : code, stdout: truncated ? bytes.subarray(0, max).toString("utf8") + `\n[output truncated at ${max} bytes]` : stdout, stderr, truncated, timedOut: err?.killed === true });
      });
      return promise;
    },
    async listDir(path) {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.map((e): DirEntry => ({ name: e.name, kind: e.isDirectory() ? "dir" : e.isFile() ? "file" : "other", size: null }));
    },
    readFile: unused,
    writeFile: unused,
    async stat(path) {
      const st = statSync(path, { throwIfNoEntry: false });
      if (!st) return null;
      return { kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", size: st.size };
    },
    home: unused,
  };
  return { threadId: "t1", toolCallId: "c1", projectRoot, runner, signal: new AbortController().signal, progress() {} };
}

function committedRepo(t: TestContext) {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "a.txt"), "one\n");
  gitIn(dir, "add", "a.txt");
  gitIn(dir, "commit", "-q", "-m", "init");
  return dir;
}

const hasBranch = (dir: string, branch: string) => {
  try {
    gitIn(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

test("git_worktree_add and git_worktree_remove create and remove a clean worktree", async (t) => {
  const dir = committedRepo(t);
  const ctx = localCtx(dir);

  const added = await gitWorktreeAdd({ branch: "feat/x", targetPath: "wt\\feat-x" }, ctx);
  assert.equal(added.isError, undefined, added.output);
  const info = JSON.parse(added.output);
  assert.equal(info.status, "created");
  assert.equal(info.targetPath, "wt/feat-x");
  assert.equal(info.newBranch, true);
  assert.ok(statSync(info.path).isDirectory());
  assert.ok(existsSync(join(dir, "wt", "feat-x", "a.txt")));
  assert.ok(hasBranch(dir, "feat/x"));
  assert.deepEqual(added.locations, ["wt/feat-x"]);

  const again = await gitWorktreeAdd({ branch: "other", targetPath: "wt/feat-x" }, ctx);
  assert.equal(again.isError, true);
  assert.match(again.output, /already exists/);
  assert.equal(hasBranch(dir, "other"), false);

  const unconfirmed = await gitWorktreeRemove({ targetPath: "wt/feat-x" }, ctx);
  assert.equal(unconfirmed.isError, true);
  assert.ok(existsSync(join(dir, "wt", "feat-x")));

  const removed = await gitWorktreeRemove({ targetPath: "wt/feat-x", confirm: true }, ctx);
  assert.equal(removed.isError, undefined, removed.output);
  assert.equal(JSON.parse(removed.output).status, "removed");
  assert.equal(existsSync(join(dir, "wt", "feat-x")), false);
  assert.ok(hasBranch(dir, "feat/x"), "the branch is kept");

  const reuse = await gitWorktreeAdd({ branch: "feat/x", targetPath: "wt/again" }, ctx);
  assert.equal(reuse.isError, undefined, reuse.output);
  assert.equal(JSON.parse(reuse.output).newBranch, false);
});

test("git_worktree_remove refuses dirty worktrees, the main worktree and plain directories", async (t) => {
  const dir = committedRepo(t);
  const ctx = localCtx(dir);
  assert.equal((await gitWorktreeAdd({ branch: "dirty", targetPath: "wt" }, ctx)).isError, undefined);

  writeFileSync(join(dir, "wt", "a.txt"), "changed\n");
  writeFileSync(join(dir, "wt", "new.txt"), "untracked\n");
  const refused = await gitWorktreeRemove({ targetPath: "wt", confirm: true }, ctx);
  assert.equal(refused.isError, true);
  assert.match(refused.output, /Refusing/);
  assert.match(refused.output, /"dirty"/);
  assert.deepEqual(refused.locations?.sort(), ["wt/a.txt", "wt/new.txt"]);
  assert.ok(existsSync(join(dir, "wt", "new.txt")));

  rmSync(join(dir, "wt", "new.txt"));
  const stillModified = await gitWorktreeRemove({ targetPath: "wt", confirm: true }, ctx);
  assert.equal(stillModified.isError, true);
  assert.deepEqual(stillModified.locations, ["wt/a.txt"]);
  assert.equal(readFileSync(join(dir, "wt", "a.txt"), "utf8"), "changed\n");

  mkdirSync(join(dir, "plain"));
  const plain = await gitWorktreeRemove({ targetPath: "plain", confirm: true }, ctx);
  assert.equal(plain.isError, true);
  assert.match(plain.output, /not the top of a linked worktree/);
  assert.ok(existsSync(join(dir, "plain")));

  const missing = await gitWorktreeRemove({ targetPath: "nope", confirm: true }, ctx);
  assert.match(missing.output, /does not exist/);
});

test("git_worktree_add refuses paths that escape the repo through a link", async (t) => {
  const dir = committedRepo(t);
  const outside = mkdtempSync(join(tmpdir(), "apollo-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }));
  // Junctions need no privileges on Windows; the type is ignored elsewhere.
  symlinkSync(outside, join(dir, "link"), "junction");

  const res = await gitWorktreeAdd({ branch: "escape", targetPath: "link/wt" }, localCtx(dir));
  assert.equal(res.isError, true);
  assert.match(res.output, /not a plain directory/);
  assert.equal(existsSync(join(outside, "wt")), false);
  assert.equal(hasBranch(dir, "escape"), false);

  const injected = await gitWorktreeAdd({ branch: "x", targetPath: 'wt" & echo pwned > pwned.txt & "' }, localCtx(dir));
  assert.equal(injected.isError, true);
  assert.equal(existsSync(join(dir, "pwned.txt")), false);
});
