import { definePlugin } from "@apollo/plugin-sdk";
import { changes, gitDiff, gitStatus, gitWorktreeAdd, gitWorktreeRemove } from "./git.js";
import { gitTaskApply, gitTaskCleanup, gitTaskPreview, gitTaskUndo, sessionIsolationRpc, taskIsolationRpc } from "./task-isolation.js";
import { checkpointCapture, checkpointDiff, checkpointRestore } from "./checkpoints.js";
import { sourceDiff, sourceOverview, sourceStage } from "./source.js";

const needsRunner = (name: string) => {
  throw new Error(`${name} requires a connection runner`);
};

definePlugin({
  tools: {
    git_status: gitStatus, git_diff: gitDiff, git_worktree_add: gitWorktreeAdd, git_worktree_remove: gitWorktreeRemove,
    git_task_preview: gitTaskPreview, git_task_apply: gitTaskApply, git_task_undo: gitTaskUndo, git_task_cleanup: gitTaskCleanup,
  },
  rpc: {
    changes: (params, _ctx, runner) => (runner ? changes(params, runner) : needsRunner("changes")),
    "source/overview": (params, _ctx, runner) => (runner ? sourceOverview(params, runner) : needsRunner("source/overview")),
    "source/diff": (params, _ctx, runner) => (runner ? sourceDiff(params, runner) : needsRunner("source/diff")),
    "source/stage": (params, _ctx, runner) => (runner ? sourceStage(params, runner) : needsRunner("source/stage")),
    "task_isolation/prepare": (params, _ctx, runner) => (runner ? taskIsolationRpc["task_isolation/prepare"](params, runner) : needsRunner("task_isolation/prepare")),
    "task_isolation/preview": (params, _ctx, runner) => (runner ? taskIsolationRpc["task_isolation/preview"](params, runner) : needsRunner("task_isolation/preview")),
    ...Object.fromEntries(Object.entries(sessionIsolationRpc).map(([name, fn]) => [name, (params: unknown, _ctx: unknown, runner?: Parameters<typeof fn>[1]) => (runner ? fn(params, runner) : needsRunner(name))])),
    "checkpoints/capture": (params, _ctx, runner) => (runner ? checkpointCapture(params, runner) : needsRunner("checkpoints/capture")),
    "checkpoints/diff": (params, _ctx, runner) => (runner ? checkpointDiff(params, runner) : needsRunner("checkpoints/diff")),
    "checkpoints/restore": (params, _ctx, runner) => (runner ? checkpointRestore(params, runner) : needsRunner("checkpoints/restore")),
  },
});
