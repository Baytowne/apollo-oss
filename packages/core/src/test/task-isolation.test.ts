import { test } from "node:test";
import assert from "node:assert/strict";
import { isolationInfo, isolationLines, isolationTaskId, taskIsolation, withPreview, type IsolationManifestLike, type IsolationPreviewLike } from "../task-launch.js";

const MANIFEST: IsolationManifestLike = {
  taskId: "k1-abcd1234",
  branch: "apollo/task-k1-abcd1234",
  worktree: "/home/u/.apollo-worktrees/repo-0123abcd/apollo-task-k1-abcd1234",
  repoRoot: "/work/repo",
  baseHead: "1111111111111111111111111111111111111111",
  baseTree: "2222222222222222222222222222222222222222",
  carried: [{ path: "a.txt", status: "M" }, { path: "note.txt", status: "A" }],
  excluded: [{ path: ".env", reason: "secret" }, { path: "node_modules/", reason: "dependency" }],
  ignored: ["build/"],
};

const PREVIEW: IsolationPreviewLike = {
  resultTree: "3333333333333333333333333333333333333333",
  files: [
    { path: "a.txt", change: "modified", parent: "unchanged" },
    { path: "new.txt", change: "added", parent: "unchanged" },
    { path: "old.txt", change: "deleted", parent: "unchanged" },
  ],
  conflicts: [],
  blocked: [],
  notes: [],
  childCommits: false,
  excluded: [],
};

test("taskIsolation validates the task call's isolation and keeps scouts unisolated", () => {
  assert.equal(taskIsolation(null, undefined), "none");
  assert.equal(taskIsolation("builder", "none"), "none");
  assert.equal(taskIsolation("builder", "worktree"), "worktree");
  assert.equal(taskIsolation(null, "worktree"), "worktree");
  assert.match(taskIsolation("fast_scout", "worktree"), /read-only/);
  for (const bad of ["sandbox", true, 1, null]) assert.match(taskIsolation("builder", bad), /must be "none" or "worktree"/);
});

test("isolationTaskId matches the plugin's task id rule and does not repeat", () => {
  const ids = new Set(Array.from({ length: 50 }, isolationTaskId));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
});

test("the task result names the worktree, branch, base, what was not carried and how to integrate", () => {
  const info = isolationInfo(MANIFEST);
  assert.deepEqual({ carried: info.carried, excludedCount: info.excludedCount, ignoredCount: info.ignoredCount }, { carried: 2, excludedCount: 2, ignoredCount: 1 });
  const before = isolationLines(info);
  assert.match(before, /Isolated worktree \/home\/u\/\.apollo-worktrees\/repo-0123abcd\/apollo-task-k1-abcd1234 on branch apollo\/task-k1-abcd1234, base 111111111111 plus 2 carried owner changes/);
  assert.match(before, /not carried: \.env \(secret\), node_modules\/ \(dependency\)/);
  assert.match(before, /1 ignored path not carried \(dependencies are not installed there\)/);

  const ready = isolationLines(withPreview(info, PREVIEW));
  assert.match(ready, /Child changes: 3 files \(1 added, 1 modified, 1 deleted\)\./);
  assert.match(ready, /Nothing is applied yet: review with git_task_preview, then git_task_apply taskId k1-abcd1234 resultTree 3{40}\./);

  const blocked = isolationLines(withPreview(info, { ...PREVIEW, conflicts: ["a.txt"], blocked: ["the owner changed a.txt in the parent since the task started"], childCommits: true }));
  assert.match(blocked, /Not applicable as is: the owner changed a\.txt/);
  assert.match(blocked, /the child also committed on its branch/);
  assert.doesNotMatch(blocked, /git_task_apply/);

  const none = isolationLines(withPreview(info, { ...PREVIEW, files: [] }));
  assert.match(none, /The child changed no files\. Remove the worktree with git_task_cleanup taskId k1-abcd1234\./);

  // A failed preview is reported, never presented as a clean or applied result.
  const failed = isolationLines(withPreview(info, new Error("git status timed out")));
  assert.match(failed, /Integration preview failed: git status timed out\. Nothing was applied/);
  assert.equal(isolationLines(undefined), "");
});
