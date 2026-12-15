import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecResult, Runner, ToolContext } from "@apollo/plugin-sdk";
import {
  LOCK_REF,
  applyTask,
  cleanupTask,
  dependencyDir,
  excludeReason,
  gitTaskApply,
  gitTaskCleanup,
  gitTaskPreview,
  gitTaskUndo,
  loadTask,
  parseRawZ,
  parseStatusZ,
  prepareTask,
  previewTask,
  sessionIsolationRpc,
  taskRef,
  undoTask,
} from "../task-isolation.js";
import { checkpointCapture } from "../checkpoints.js";

/** Mirrors the core local runner for `args` calls: a literal program and arguments, no shell, real filesystem. */
function localRunner(home: string): Runner {
  return {
    exec: (command, opts = {}) =>
      new Promise<ExecResult>((resolve) => {
        const max = opts.maxOutputBytes ?? 1024 * 1024;
        execFile(command, opts.args ?? [], { cwd: opts.cwd, env: { ...process.env, ...opts.env }, maxBuffer: max * 2, encoding: "utf8", timeout: opts.timeoutMs }, (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          const truncated = Buffer.byteLength(stdout) > max;
          resolve({ exitCode: code, stdout, stderr, truncated, timedOut: err?.killed === true });
        });
      }),
    async readFile(path, opts) {
      const buf = readFileSync(path);
      const max = opts?.maxBytes ?? buf.length;
      return { text: buf.subarray(0, max).toString(opts?.encoding ?? "utf8"), truncated: buf.length > max };
    },
    async writeFile(path, text) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    async stat(path) {
      const st = statSync(path, { throwIfNoEntry: false });
      return st ? { kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", size: st.size } : null;
    },
    async listDir() {
      throw new Error("not used");
    },
    home: async () => home,
  };
}

// GIT_OPTIONAL_LOCKS=0: the test's own `git status` must not refresh the owner's index while we compare its bytes.
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
const hashOf = (bytes: Buffer, cwd: string) => execFileSync("git", ["hash-object", "--stdin"], { cwd, input: bytes, encoding: "utf8" }).trim();
const BIN = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x00, 0x0a, 0x0d, 0x01]);
const BIN2 = Buffer.from([0x00, 0x00, 0xff, 0x10, 0x80, 0x0d, 0x0a]);

interface Fixture { repo: string; wtRoot: string; home: string; runner: Runner; ctx: ToolContext }

/** A committed repo: a.txt, b.txt, c.txt, gone.txt, bin.dat and a .gitignore for build/ and *.log. */
function fixture(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "apollo-iso-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(dir, "repo");
  const wtRoot = join(dir, "worktrees");
  const home = join(dir, "home");
  mkdirSync(repo);
  mkdirSync(home);
  g(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) g(repo, "config", k!, v!);
  writeFileSync(join(repo, ".gitignore"), "build/\n*.log\n");
  for (const f of ["a", "b", "c", "gone"]) writeFileSync(join(repo, `${f}.txt`), `${f} one\n`);
  writeFileSync(join(repo, "bin.dat"), BIN);
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "init");
  const runner = localRunner(home);
  return { repo, wtRoot, home, runner, ctx: { threadId: "t", toolCallId: "c", projectRoot: repo, runner, signal: new AbortController().signal, progress() {} } };
}

/** Everything about the owner's checkout that isolation must never change (Apollo's own task branches aside). */
function ownerState(repo: string) {
  return {
    status: g(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"),
    indexBytes: readFileSync(join(repo, ".git", "index")).toString("base64"),
    head: g(repo, "rev-parse", "HEAD"),
    branches: g(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").split("\n").filter((l) => !l.startsWith("refs/heads/apollo/")).join("\n"),
    commits: g(repo, "rev-list", "--branches", "--count"),
  };
}

const read = (p: string) => readFileSync(p, "utf8");

/** The shared dirty checkout: unstaged, staged, staged-then-edited, deleted, untracked, secret, dependency, ignored. */
function makeDirty(repo: string) {
  writeFileSync(join(repo, "a.txt"), "a owner unstaged\n");
  writeFileSync(join(repo, "b.txt"), "b owner staged\n");
  g(repo, "add", "b.txt");
  writeFileSync(join(repo, "b.txt"), "b owner staged then edited\n");
  writeFileSync(join(repo, "staged-new.txt"), "staged new\n");
  g(repo, "add", "staged-new.txt");
  unlinkSync(join(repo, "gone.txt"));
  writeFileSync(join(repo, "note.txt"), "untracked note\n");
  writeFileSync(join(repo, ".env"), "TOKEN=secret\n");
  writeFileSync(join(repo, ".env.example"), "TOKEN=\n");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(repo, "build"));
  writeFileSync(join(repo, "build", "out.js"), "built\n");
  writeFileSync(join(repo, "debug.log"), "log\n");
}

test("classification keeps secrets and dependency folders out and reports folders once", () => {
  assert.equal(excludeReason(".env"), "secret");
  assert.equal(excludeReason("cfg/.env.local"), "secret");
  assert.equal(excludeReason(".env.example"), null);
  assert.equal(excludeReason("keys/server.pem"), "secret");
  assert.equal(excludeReason("id_ed25519"), "secret");
  assert.equal(excludeReason("app/secrets.yaml"), "secret");
  assert.equal(excludeReason("web/node_modules/x/i.js"), "dependency");
  assert.equal(excludeReason("node_modules"), null, "a file named like a dependency folder is not one");
  assert.equal(excludeReason("src/keyboard.ts"), null);
  assert.equal(dependencyDir("web/node_modules/x/i.js"), "web/node_modules/");
});

test("parseStatusZ and parseRawZ read NUL-separated Git output, including odd names", () => {
  assert.deepEqual(parseStatusZ("?? a b.txt\0R  new\0old\0 M café\0"), [
    { xy: "??", path: "a b.txt" },
    { xy: "R ", path: "new" },
    { xy: " M", path: "café" },
  ]);
  const z = "0".repeat(40);
  const a = "a".repeat(40);
  assert.deepEqual(parseRawZ(`:000000 100644 ${z} ${a} A\0new\nline\0:100644 000000 ${a} ${z} D\0gone\0`), [
    { path: "new\nline", status: "A", oldMode: "000000", newMode: "100644", oldBlob: null, newBlob: a },
    { path: "gone", status: "D", oldMode: "100644", newMode: "000000", oldBlob: a, newBlob: null },
  ]);
});

test("prepare carries the shared dirty checkout into the worktree and leaves the owner's checkout untouched", async (t) => {
  const f = fixture(t);
  makeDirty(f.repo);
  const before = ownerState(f.repo);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "dirty1", worktreeRoot: f.wtRoot });

  assert.deepEqual(ownerState(f.repo), before, "owner status, index, HEAD, branches and commits unchanged");
  assert.equal(read(join(f.repo, ".env")), "TOKEN=secret\n");
  const wt = m.worktree;
  assert.ok(!wt.startsWith(f.repo), "worktree lives outside the repository");
  assert.equal(read(join(wt, "a.txt")), "a owner unstaged\n");
  assert.equal(read(join(wt, "b.txt")), "b owner staged then edited\n", "working-tree content wins over the staged copy");
  assert.equal(read(join(wt, "staged-new.txt")), "staged new\n");
  assert.equal(read(join(wt, "note.txt")), "untracked note\n");
  assert.equal(read(join(wt, ".env.example")), "TOKEN=\n");
  assert.deepEqual(readFileSync(join(wt, "bin.dat")), BIN);
  for (const absent of ["gone.txt", ".env", "node_modules", "build", "debug.log"]) assert.equal(existsSync(join(wt, absent)), false, absent);

  assert.deepEqual(m.carried.map((c) => c.path).sort(), [".env.example", "a.txt", "b.txt", "gone.txt", "note.txt", "staged-new.txt"]);
  assert.deepEqual(m.excluded, [{ path: ".env", reason: "secret" }, { path: "node_modules/", reason: "dependency" }]);
  assert.ok(m.ignored.includes("build/") && m.ignored.includes("debug.log"), `ignored listed: ${m.ignored.join(",")}`);
  assert.equal(m.branch, "apollo/task-dirty1");
  assert.equal(m.baseHead, before.head.trim());
  assert.equal(g(f.repo, "rev-parse", taskRef("dirty1", "base")).trim(), m.baseTree);
  // The child sees the inherited owner state as staged and only its own edits as unstaged.
  assert.equal(g(wt, "diff", "--name-only"), "");
  assert.equal((await loadTask(f.runner, f.repo, "dirty1")).baseTree, m.baseTree);
  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.files, []);
  assert.deepEqual(ownerState(f.repo), before);
});

test("new, deleted and binary files apply with before/after checkpoints, keep unrelated owner edits, and undo cleanly", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, "note.txt"), "carried untracked\n");
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "files1", worktreeRoot: f.wtRoot });
  const wt = m.worktree;
  // Child work.
  writeFileSync(join(wt, "new.txt"), "child new\n");
  unlinkSync(join(wt, "c.txt"));
  unlinkSync(join(wt, "note.txt"));
  writeFileSync(join(wt, "bin.dat"), BIN2);
  writeFileSync(join(wt, "a.txt"), "a child\n");
  // Owner keeps working on an unrelated file meanwhile.
  writeFileSync(join(f.repo, "b.txt"), "b owner meanwhile\n");
  const indexBefore = readFileSync(join(f.repo, ".git", "index"));
  const commitsBefore = g(f.repo, "rev-list", "--branches", "--count");

  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.blocked, []);
  assert.deepEqual(pv.files.map((x) => [x.path, x.change, x.parent]).sort(), [
    ["a.txt", "modified", "unchanged"], ["bin.dat", "modified", "unchanged"], ["c.txt", "deleted", "unchanged"],
    ["new.txt", "added", "unchanged"], ["note.txt", "deleted", "unchanged"],
  ]);

  const res = await applyTask(f.runner, await loadTask(f.runner, f.repo, "files1"), pv.resultTree);
  assert.equal(res.status, "applied");
  assert.deepEqual(res.mismatched, []);
  assert.equal(read(join(f.repo, "new.txt")), "child new\n");
  assert.equal(read(join(f.repo, "a.txt")), "a child\n");
  assert.deepEqual(readFileSync(join(f.repo, "bin.dat")), BIN2);
  assert.equal(existsSync(join(f.repo, "c.txt")), false);
  assert.equal(existsSync(join(f.repo, "note.txt")), false);
  assert.equal(read(join(f.repo, "b.txt")), "b owner meanwhile\n", "unrelated owner edit kept");
  assert.deepEqual(readFileSync(join(f.repo, ".git", "index")), indexBefore, "owner index untouched");
  assert.equal(g(f.repo, "rev-list", "--branches", "--count"), commitsBefore, "nothing committed");

  const bin = res.entries.find((e) => e.path === "bin.dat")!;
  assert.equal(bin.before, hashOf(BIN, f.repo));
  assert.equal(bin.after, hashOf(BIN2, f.repo));
  assert.equal(res.entries.find((e) => e.path === "new.txt")!.before, null);
  assert.equal(res.entries.find((e) => e.path === "c.txt")!.after, null);
  const journal = JSON.parse(read(join(m.gitDir, "apollo-task_v1.json")));
  assert.equal(journal.state, "applied");
  assert.equal(journal.apply.entries.length, 5);

  const again = await previewTask(f.runner, await loadTask(f.runner, f.repo, "files1"));
  assert.match(again.blocked.join(), /already applied/);

  const undo = await undoTask(f.runner, await loadTask(f.runner, f.repo, "files1"));
  assert.deepEqual(undo.mismatched, []);
  assert.equal(read(join(f.repo, "a.txt")), "a one\n");
  assert.deepEqual(readFileSync(join(f.repo, "bin.dat")), BIN);
  assert.equal(read(join(f.repo, "c.txt")), "c one\n");
  assert.equal(read(join(f.repo, "note.txt")), "carried untracked\n");
  assert.equal(existsSync(join(f.repo, "new.txt")), false);
  assert.equal(read(join(f.repo, "b.txt")), "b owner meanwhile\n");
  assert.deepEqual(readFileSync(join(f.repo, ".git", "index")), indexBefore);
});

test("collisions: reused task id, owner edits the same file, stale preview, same change, edits after apply, a held lock", async (t) => {
  const f = fixture(t);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "col1", worktreeRoot: f.wtRoot });
  await assert.rejects(prepareTask(f.runner, { projectRoot: f.repo, taskId: "col1", worktreeRoot: f.wtRoot }), /already exists/);
  assert.ok(existsSync(join(m.worktree, "a.txt")), "the first task's worktree survives the refused second prepare");

  // Owner and child both edit a.txt: rejected, nothing written anywhere in the parent.
  writeFileSync(join(m.worktree, "a.txt"), "a child\n");
  writeFileSync(join(m.worktree, "fresh.txt"), "child only\n");
  writeFileSync(join(f.repo, "a.txt"), "a owner\n");
  const before = ownerState(f.repo);
  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.conflicts, ["a.txt"]);
  await assert.rejects(applyTask(f.runner, await loadTask(f.runner, f.repo, "col1"), pv.resultTree), /Not applied: .*owner changed a\.txt/);
  assert.equal(read(join(f.repo, "a.txt")), "a owner\n");
  assert.equal(existsSync(join(f.repo, "fresh.txt")), false, "all-or-nothing: the non-conflicting file is not written either");
  assert.deepEqual(ownerState(f.repo), before);
  const tool = await gitTaskApply({ taskId: "col1", resultTree: pv.resultTree }, f.ctx);
  assert.equal(tool.isError, true);

  // Stale preview: the child kept editing after the parent reviewed.
  const s = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "stale1", worktreeRoot: f.wtRoot });
  writeFileSync(join(s.worktree, "c.txt"), "c v1\n");
  const reviewed = (await previewTask(f.runner, s)).resultTree;
  writeFileSync(join(s.worktree, "c.txt"), "c v2\n");
  await assert.rejects(applyTask(f.runner, await loadTask(f.runner, f.repo, "stale1"), reviewed), /changed since that preview/);
  assert.equal(read(join(f.repo, "c.txt")), "c one\n");

  // Owner already made exactly the child's change: not a conflict, skipped.
  writeFileSync(join(f.repo, "c.txt"), "c v2\n");
  const same = await previewTask(f.runner, await loadTask(f.runner, f.repo, "stale1"));
  assert.deepEqual(same.files.map((x) => x.parent), ["same"]);
  const sameRes = await applyTask(f.runner, await loadTask(f.runner, f.repo, "stale1"), same.resultTree);
  assert.equal(sameRes.status, "nothing_to_apply");
  assert.deepEqual(sameRes.skippedSame, ["c.txt"]);

  // Owner edits a file after the apply: undo refuses and leaves every path alone.
  const u = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "undo1", worktreeRoot: f.wtRoot });
  writeFileSync(join(u.worktree, "b.txt"), "b child\n");
  writeFileSync(join(u.worktree, "u-new.txt"), "u\n");
  await applyTask(f.runner, u, (await previewTask(f.runner, u)).resultTree);
  writeFileSync(join(f.repo, "b.txt"), "b owner after apply\n");
  await assert.rejects(undoTask(f.runner, await loadTask(f.runner, f.repo, "undo1")), /Not undone: b\.txt changed after the apply/);
  assert.equal(read(join(f.repo, "b.txt")), "b owner after apply\n");
  assert.equal(read(join(f.repo, "u-new.txt")), "u\n");
  const undoTool = await gitTaskUndo({ taskId: "undo1" }, f.ctx);
  assert.match(undoTool.output, /confirm/);

  // Another apply holds the repository lock: refused before any write.
  const l = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "lock1", worktreeRoot: f.wtRoot });
  writeFileSync(join(l.worktree, "gone.txt"), "child\n");
  const lpv = await previewTask(f.runner, l);
  g(f.repo, "update-ref", LOCK_REF, g(f.repo, "rev-parse", "HEAD^{tree}").trim());
  await assert.rejects(applyTask(f.runner, l, lpv.resultTree), /holds refs\/apollo\/apply-lock/);
  assert.equal(read(join(f.repo, "gone.txt")), "gone one\n");
  g(f.repo, "update-ref", "-d", LOCK_REF);
  assert.equal((await applyTask(f.runner, await loadTask(f.runner, f.repo, "lock1"), lpv.resultTree)).status, "applied");
  assert.equal(g(f.repo, "for-each-ref", LOCK_REF), "", "lock released after apply");
});

test("a failed child's partial work is kept: cleanup refuses dirty worktrees, discard keeps a recoverable ref", async (t) => {
  const f = fixture(t);
  const before = ownerState(f.repo);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "fail1", worktreeRoot: f.wtRoot });
  // The child wrote part of its work, then its turn failed.
  writeFileSync(join(m.worktree, "partial.txt"), "half done\n");
  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.files.map((x) => x.path), ["partial.txt"]);

  await assert.rejects(cleanupTask(f.runner, await loadTask(f.runner, f.repo, "fail1")), /Refusing to remove .*unapplied changes \(A partial\.txt\)/);
  const refused = await gitTaskCleanup({ taskId: "fail1", confirm: true }, f.ctx);
  assert.equal(refused.isError, true);
  assert.ok(existsSync(join(m.worktree, "partial.txt")), "refused cleanup leaves the worktree as it was");

  const done = await cleanupTask(f.runner, await loadTask(f.runner, f.repo, "fail1"), true);
  assert.equal(done.branchDeleted, true);
  assert.deepEqual(done.keptRefs, [taskRef("fail1", "discarded")]);
  assert.equal(g(f.repo, "show", `${taskRef("fail1", "discarded")}:partial.txt`), "half done\n");
  assert.equal(existsSync(m.worktree), false);
  assert.equal(g(f.repo, "branch", "--list", "apollo/task-fail1"), "");
  assert.equal(g(f.repo, "for-each-ref", "refs/apollo/tasks/fail1/base", "refs/apollo/tasks/fail1/result"), "");
  assert.deepEqual(ownerState(f.repo), before);
  await assert.rejects(loadTask(f.runner, f.repo, "fail1"), /No task worktree/);

  // Only an untracked secret-looking file: still refused without discard, since removal would destroy it.
  const s = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "secret1", worktreeRoot: f.wtRoot });
  writeFileSync(join(s.worktree, ".env"), "MADE=in task\n");
  await assert.rejects(cleanupTask(f.runner, s), /secret-looking files that removal would delete \(\.env\)/);

  // Untouched worktree: removed directly, ignored files made inside it are listed.
  const clean = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "clean1", worktreeRoot: f.wtRoot });
  mkdirSync(join(clean.worktree, "build"));
  writeFileSync(join(clean.worktree, "build", "x.js"), "x\n");
  const cleaned = await cleanupTask(f.runner, clean);
  assert.deepEqual(cleaned.removedIgnored, ["build/"]);

  // Applied work with a child commit: removed, but the branch with the commit is kept.
  const c = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "commit1", worktreeRoot: f.wtRoot });
  writeFileSync(join(c.worktree, "a.txt"), "a committed by child\n");
  g(c.worktree, "commit", "-q", "-am", "child commit");
  const cpv = await previewTask(f.runner, c);
  assert.equal(cpv.childCommits, true);
  await applyTask(f.runner, c, cpv.resultTree);
  const kept = await cleanupTask(f.runner, await loadTask(f.runner, f.repo, "commit1"));
  assert.equal(kept.branchDeleted, false);
  assert.deepEqual(kept.keptRefs, ["refs/heads/apollo/task-commit1"]);
  assert.equal(read(join(f.repo, "a.txt")), "a committed by child\n");
});

test("preview reports the tool's full flow through the plugin handlers", async (t) => {
  const f = fixture(t);
  await prepareTask(f.runner, { projectRoot: f.repo, taskId: "tool1", worktreeRoot: f.wtRoot });
  const out = await gitTaskPreview({ taskId: "tool1" }, f.ctx);
  assert.equal(out.isError, undefined);
  assert.equal(JSON.parse(out.output).branch, "apollo/task-tool1");
  for (const bad of [{ taskId: "../x" }, { taskId: "a b" }, {}, "tool1"]) assert.equal((await gitTaskPreview(bad, f.ctx)).isError, true);
  assert.match((await gitTaskPreview({ taskId: "tool1" }, { ...f.ctx, projectRoot: null })).output, /No project root/);
  assert.match((await gitTaskApply({ taskId: "tool1", resultTree: "HEAD" }, f.ctx)).output, /resultTree/);
});

test("prepare refuses conflicted checkouts, repos without commits and roots inside the repo, creating nothing", async (t) => {
  const f = fixture(t);
  await assert.rejects(prepareTask(f.runner, { projectRoot: f.repo, taskId: "in1", worktreeRoot: join(f.repo, "wt") }), /outside the repository/);
  await assert.rejects(prepareTask(f.runner, { projectRoot: f.repo, taskId: "bad id" }), /Invalid task id/);

  g(f.repo, "checkout", "-q", "-b", "other");
  writeFileSync(join(f.repo, "a.txt"), "other\n");
  g(f.repo, "commit", "-q", "-am", "other");
  g(f.repo, "checkout", "-q", "main");
  writeFileSync(join(f.repo, "a.txt"), "main\n");
  g(f.repo, "commit", "-q", "-am", "main");
  try { g(f.repo, "merge", "-q", "other"); } catch { /* conflict expected */ }
  const before = ownerState(f.repo);
  await assert.rejects(prepareTask(f.runner, { projectRoot: f.repo, taskId: "conf1", worktreeRoot: f.wtRoot }), /unresolved merge conflicts \(a\.txt\)/);
  assert.deepEqual(ownerState(f.repo), before);
  assert.equal(g(f.repo, "worktree", "list", "--porcelain").includes("apollo-task-conf1"), false, "the half-made worktree was removed");
  assert.equal(g(f.repo, "branch", "--list", "apollo/task-conf1"), "");

  const empty = join(f.home, "empty");
  mkdirSync(empty);
  g(empty, "init", "-q");
  await assert.rejects(prepareTask(f.runner, { projectRoot: empty, taskId: "e1", worktreeRoot: f.wtRoot }), /needs a commit/);
});

test("the default worktree root is under the connection's home, keyed by repository", async (t) => {
  const f = fixture(t);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "home1" });
  const root = realpathSync.native(f.home).replace(/\\/g, "/");
  const wt = m.worktree.replace(/\\/g, "/");
  assert.ok(wt.startsWith(`${root}/.apollo-worktrees/repo-`), wt);
  assert.match(wt, /\/repo-[0-9a-f]{8}\/apollo-task-home1$/);
  await cleanupTask(f.runner, m);
  assert.equal(existsSync(m.worktree), false);
});

test("tracked secret-looking and vendored files are always carried; only untracked ones are excluded", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.repo, "config"));
  mkdirSync(join(f.repo, "vendor", "node_modules", "lib"), { recursive: true });
  writeFileSync(join(f.repo, "config", ".env.production"), "TRACKED=1\n");
  writeFileSync(join(f.repo, "vendor", "node_modules", "lib", "x.js"), "v1\n");
  g(f.repo, "add", "-A");
  g(f.repo, "commit", "-q", "-m", "tracked secret-looking and vendored");
  // Owner edits both tracked files, stages a new secret-looking file, and leaves untracked ones next to them.
  writeFileSync(join(f.repo, "config", ".env.production"), "TRACKED=2\n");
  writeFileSync(join(f.repo, "vendor", "node_modules", "lib", "x.js"), "v2\n");
  writeFileSync(join(f.repo, "config", ".env.staged"), "STAGED=1\n");
  g(f.repo, "add", "config/.env.staged");
  writeFileSync(join(f.repo, "config", ".env.local"), "UNTRACKED=1\n");
  writeFileSync(join(f.repo, "vendor", "node_modules", "lib", "new.js"), "untracked\n");

  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "tracked1", worktreeRoot: f.wtRoot });
  assert.equal(read(join(m.worktree, "config", ".env.production")), "TRACKED=2\n");
  assert.equal(read(join(m.worktree, "vendor", "node_modules", "lib", "x.js")), "v2\n");
  assert.equal(read(join(m.worktree, "config", ".env.staged")), "STAGED=1\n");
  assert.deepEqual(m.carried.map((c) => c.path).sort(), ["config/.env.production", "config/.env.staged", "vendor/node_modules/lib/x.js"]);
  assert.deepEqual(m.excluded, [{ path: "config/.env.local", reason: "secret" }, { path: "vendor/node_modules/", reason: "dependency" }]);
  assert.equal(existsSync(join(m.worktree, "config", ".env.local")), false);
  assert.equal(existsSync(join(m.worktree, "vendor", "node_modules", "lib", "new.js")), false);

  // A child edit to a tracked secret-looking file is part of the result like any other tracked change.
  writeFileSync(join(m.worktree, "config", ".env.production"), "TRACKED=3\n");
  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.files.map((x) => x.path), ["config/.env.production"]);
});

test("mode-only and symlink changes are applied, journalled with modes, and undone", { skip: process.platform === "win32" ? "symlinks and exec bits need POSIX" : false }, async (t) => {
  const f = fixture(t);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "mode1", worktreeRoot: f.wtRoot });
  chmodSync(join(m.worktree, "a.txt"), 0o755);
  unlinkSync(join(m.worktree, "c.txt"));
  symlinkSync("a.txt", join(m.worktree, "c.txt"));
  symlinkSync("b.txt", join(m.worktree, "link.txt"));
  const pv = await previewTask(f.runner, m);
  assert.deepEqual(pv.files.map((x) => [x.path, x.change]), [["a.txt", "modified"], ["c.txt", "modified"], ["link.txt", "added"]]);

  const res = await applyTask(f.runner, m, pv.resultTree);
  assert.deepEqual(res.mismatched, []);
  const a = res.entries.find((e) => e.path === "a.txt")!;
  assert.deepEqual([a.beforeMode, a.afterMode, a.before === a.after], ["100644", "100755", true]);
  const c = res.entries.find((e) => e.path === "c.txt")!;
  assert.deepEqual([c.beforeMode, c.afterMode], ["100644", "120000"]);
  assert.equal(res.entries.find((e) => e.path === "link.txt")!.beforeMode, null);
  assert.ok(statSync(join(f.repo, "a.txt")).mode & 0o100, "executable bit applied");
  assert.equal(readlinkSync(join(f.repo, "c.txt")), "a.txt");
  assert.equal(readlinkSync(join(f.repo, "link.txt")), "b.txt");

  await undoTask(f.runner, await loadTask(f.runner, f.repo, "mode1"));
  assert.equal(statSync(join(f.repo, "a.txt")).mode & 0o100, 0, "executable bit restored");
  assert.equal(lstatSync(join(f.repo, "c.txt")).isSymbolicLink(), false);
  assert.equal(read(join(f.repo, "c.txt")), "c one\n");
  assert.equal(existsSync(join(f.repo, "link.txt")), false);
});

test("an interrupted apply shows each path's state; undo restores only what it wrote and refuses over other content", async (t) => {
  const f = fixture(t);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "int1", worktreeRoot: f.wtRoot });
  writeFileSync(join(m.worktree, "a.txt"), "a child\n");
  writeFileSync(join(m.worktree, "b.txt"), "b child\n");
  writeFileSync(join(m.worktree, "c.txt"), "c child\n");
  await applyTask(f.runner, m, (await previewTask(f.runner, m)).resultTree);
  // Simulate a crash part way through: the journal still says "applying", b.txt was never written,
  // and someone edited c.txt afterwards.
  const file = join(m.gitDir, "apollo-task_v1.json");
  const journal = JSON.parse(read(file));
  journal.state = "applying";
  delete journal.apply.finishedAt;
  writeFileSync(file, JSON.stringify(journal));
  writeFileSync(join(f.repo, "b.txt"), "b one\n");
  writeFileSync(join(f.repo, "c.txt"), "c someone else\n");

  const pv = await previewTask(f.runner, await loadTask(f.runner, f.repo, "int1"));
  assert.match(pv.blocked.join(), /interrupted/);
  assert.deepEqual(pv.journal, [{ path: "a.txt", at: "after" }, { path: "b.txt", at: "before" }, { path: "c.txt", at: "other" }]);
  await assert.rejects(applyTask(f.runner, await loadTask(f.runner, f.repo, "int1"), pv.resultTree), /interrupted/);
  await assert.rejects(undoTask(f.runner, await loadTask(f.runner, f.repo, "int1")), /Not undone: c\.txt changed after the apply/);
  assert.equal(read(join(f.repo, "a.txt")), "a child\n", "a refused undo writes nothing");
  await assert.rejects(cleanupTask(f.runner, await loadTask(f.runner, f.repo, "int1")), /interrupted apply/);

  writeFileSync(join(f.repo, "c.txt"), "c child\n");
  const undo = await undoTask(f.runner, await loadTask(f.runner, f.repo, "int1"));
  assert.deepEqual(undo.restored, ["a.txt", "c.txt"]);
  assert.deepEqual(undo.alreadyBefore, ["b.txt"]);
  assert.equal(read(join(f.repo, "a.txt")), "a one\n");
  assert.equal(read(join(f.repo, "b.txt")), "b one\n");
  assert.equal(read(join(f.repo, "c.txt")), "c one\n");
  assert.equal(JSON.parse(read(file)).state, "ready");
});

test("a reused private index whose entries no longer match the working files still snapshots, without touching them", async (t) => {
  const f = fixture(t);
  const m = await prepareTask(f.runner, { projectRoot: f.repo, taskId: "reuse1", worktreeRoot: f.wtRoot });
  for (const v of ["v1", "v2", "v3"]) {
    writeFileSync(join(m.worktree, "a.txt"), `${v}\n`);
    writeFileSync(join(f.repo, "b.txt"), `owner ${v}\n`);
    const pv = await previewTask(f.runner, m);
    assert.deepEqual(pv.files.map((x) => x.path), ["a.txt"]);
    assert.equal(g(m.worktree, "show", `${pv.resultTree}:a.txt`), `${v}\n`);
    assert.equal(read(join(m.worktree, "a.txt")), `${v}\n`);
    assert.equal(read(join(f.repo, "b.txt")), `owner ${v}\n`);
  }
});

test("session isolation: branch apollo/session-<id>, refs under refs/apollo/sessions, the same apply/undo/cleanup rules, and never a task's", async (t) => {
  const f = fixture(t);
  makeDirty(f.repo);
  const before = ownerState(f.repo);
  const rpc = sessionIsolationRpc;
  const m = await rpc["session_isolation/prepare"]({ projectRoot: f.repo, sessionId: "s1-abc", worktreeRoot: f.wtRoot }, f.runner);
  assert.equal(m.kind, "session");
  assert.equal(m.branch, "apollo/session-s1-abc");
  assert.match(m.worktree, /apollo-session-s1-abc$/);
  assert.ok(g(f.repo, "rev-parse", "refs/apollo/sessions/s1-abc/base"));
  assert.deepEqual(ownerState(f.repo), before, "preparing changes nothing the owner has");
  assert.ok(!existsSync(join(m.worktree, ".env")), "secret-looking untracked files stay behind");
  // A session worktree is not a task: the task tools cannot find it, and the session RPCs cannot find a task.
  await assert.rejects(loadTask(f.runner, f.repo, "s1-abc"), /No task worktree/);
  await prepareTask(f.runner, { projectRoot: f.repo, taskId: "t9", worktreeRoot: f.wtRoot });
  await assert.rejects(rpc["session_isolation/preview"]({ projectRoot: f.repo, sessionId: "t9" }, f.runner), /No session worktree/);

  writeFileSync(join(m.worktree, "c.txt"), "c session\n");
  const pv = await rpc["session_isolation/preview"]({ projectRoot: f.repo, sessionId: "s1-abc" }, f.runner);
  assert.deepEqual(pv.files, [{ path: "c.txt", change: "modified", parent: "unchanged" }]);
  assert.ok(g(f.repo, "rev-parse", "refs/apollo/sessions/s1-abc/result"));
  await assert.rejects(rpc["session_isolation/cleanup"]({ projectRoot: f.repo, sessionId: "s1-abc" }, f.runner), /Refusing to remove session s1-abc's worktree: it holds unapplied changes/);
  const applied = await rpc["session_isolation/apply"]({ projectRoot: f.repo, sessionId: "s1-abc", resultTree: pv.resultTree }, f.runner);
  assert.equal(applied.status, "applied");
  assert.equal(read(join(f.repo, "c.txt")), "c session\n");
  // An edit after the apply stops the undo, restoring nothing; put back, the undo restores base.
  writeFileSync(join(f.repo, "c.txt"), "owner after\n");
  await assert.rejects(rpc["session_isolation/undo"]({ projectRoot: f.repo, sessionId: "s1-abc" }, f.runner), /changed after the apply/);
  writeFileSync(join(f.repo, "c.txt"), "c session\n");
  await rpc["session_isolation/undo"]({ projectRoot: f.repo, sessionId: "s1-abc" }, f.runner);
  assert.equal(read(join(f.repo, "c.txt")), "c one\n");
  const removed = await rpc["session_isolation/cleanup"]({ projectRoot: f.repo, sessionId: "s1-abc", discard: true }, f.runner);
  assert.deepEqual(removed.keptRefs, ["refs/apollo/sessions/s1-abc/discarded"]);
  assert.equal(g(f.repo, "show", "refs/apollo/sessions/s1-abc/discarded:c.txt"), "c session\n");
  assert.ok(!existsSync(m.worktree));
});

test("concurrent calls on one session worktree queue instead of failing on Git's index lock", async (t) => {
  const f = fixture(t);
  const rpc = sessionIsolationRpc;
  const m = await rpc["session_isolation/prepare"]({ projectRoot: f.repo, sessionId: "lock1", worktreeRoot: f.wtRoot }, f.runner);
  for (let i = 0; i < 40; i++) writeFileSync(join(m.worktree, `n${i}.txt`), `new ${i}\n`);
  writeFileSync(join(m.worktree, "a.txt"), "a session\n");
  const at = { projectRoot: f.repo, sessionId: "lock1" };
  // What the clients do when the Worktree block opens (status and preview are both a preview) plus the end-of-turn
  // snapshot of the same worktree, all at once.
  const [p1, p2, p3, end] = await Promise.all([
    rpc["session_isolation/preview"](at, f.runner),
    rpc["session_isolation/preview"](at, f.runner),
    rpc["session_isolation/preview"](at, f.runner),
    checkpointCapture({ threadId: "th1", turnId: "tu1", projectRoot: m.worktree, slot: "end" }, f.runner),
  ]);
  assert.equal(p1.files.length, 41);
  assert.equal(p2.resultTree, p1.resultTree);
  assert.equal(p3.resultTree, p1.resultTree);
  assert.ok(end.ok);
  // Apply races a preview and another end snapshot: all three succeed.
  const [applied, again, end2] = await Promise.all([
    rpc["session_isolation/apply"]({ ...at, resultTree: p1.resultTree }, f.runner),
    rpc["session_isolation/preview"](at, f.runner),
    checkpointCapture({ threadId: "th1", turnId: "tu2", projectRoot: m.worktree, slot: "end" }, f.runner),
  ]);
  assert.equal(applied.status, "applied");
  assert.equal(again.resultTree, p1.resultTree);
  assert.ok(end2.ok);
  // Undo and a preview race, then cleanup and a preview: the queued preview sees each call's manifest, never a stale one.
  const [undone] = await Promise.all([rpc["session_isolation/undo"](at, f.runner), rpc["session_isolation/preview"](at, f.runner)]);
  assert.equal(undone.status, "undone");
  await rpc["session_isolation/apply"]({ ...at, resultTree: p1.resultTree }, f.runner);
  const [removed] = await Promise.all([rpc["session_isolation/cleanup"](at, f.runner), rpc["session_isolation/preview"](at, f.runner).catch((e: Error) => e)]);
  assert.equal(removed.status, "removed");
  assert.equal(read(join(f.repo, "a.txt")), "a session\n");
});
