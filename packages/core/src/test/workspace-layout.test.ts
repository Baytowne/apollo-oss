import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalRunner } from "../runner-local.js";
import { readWorkspace } from "../workspace.js";

test("workspace reports Git's root and only labels an actual linked worktree", async () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "apollo-workspace-")));
  try {
    const repo = join(temp, "repository");
    const linked = join(temp, "linked worktree");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true });
    git("init", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
    git("worktree", "add", "-b", "feature", linked);
    const nested = join(repo, "nested");
    mkdirSync(nested);
    for (const [folder, root, worktree, branch] of [[nested, repo, null, "main"], [linked, linked, linked, "feature"]] as const) {
      const runner = createLocalRunner(folder);
      const exec = runner.exec.bind(runner);
      runner.exec = (command, opts) => command.includes("gh pr view")
        ? Promise.resolve({ stdout: "", stderr: "", exitCode: 1, timedOut: false, truncated: false })
        : exec(command, opts);
      const actual = await readWorkspace(() => runner, folder);
      const slash = (s: string | null | undefined) => s?.replaceAll("\\", "/");
      assert.equal(slash(actual.repositoryRoot), slash(root));
      assert.equal(slash(actual.worktreePath), slash(worktree));
      assert.equal(actual.branch, branch);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
