import type { Runner } from "@apollo/plugin-sdk";
import type { RpcMethods } from "@apollo/protocol";

export type WorkspaceInfo = RpcMethods["thread/workspace"]["result"];

export const GIT_TIMEOUT_MS = 5_000;
export const PR_TIMEOUT_MS = 4_000;
const MAX_STATUS_OUTPUT = 256 * 1024;

const EMPTY: WorkspaceInfo = { branch: null, staged: 0, unstaged: 0, untracked: 0, pr: null };

/**
 * Parses `git status --porcelain=v1 -b`. The `##` header names the branch (`main...origin/main [ahead 1]`,
 * `No commits yet on main`, `HEAD (no branch)` when detached); each entry is `XY path`: `??` untracked, `!!` ignored,
 * otherwise X is the index (staged) and Y the work tree (unstaged). A conflict counts as unstaged.
 */
export function parsePorcelain(text: string): Omit<WorkspaceInfo, "pr"> {
  const out = { branch: null as string | null, staged: 0, unstaged: 0, untracked: 0 };
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      const head = line.slice(3).replace(/^(No commits yet on|Initial commit on) /, "");
      const name = head.split("...")[0].split(" ")[0];
      out.branch = head.startsWith("HEAD (no branch)") ? "HEAD" : name || null;
      continue;
    }
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") out.untracked++;
    else if (x === "!" && y === "!") continue;
    else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) out.unstaged++;
    else {
      if (x !== " ") out.staged++;
      if (y !== " ") out.unstaged++;
    }
  }
  return out;
}

/**
 * `thread/workspace`: git state of `projectRoot` on the thread's connection; nulls and zeros for a plain chat, a non-repo,
 * a missing runner plugin or any other failure. The runner is created only for a project chat.
 */
export async function readWorkspace(runnerFor: () => Runner, projectRoot: string | null): Promise<WorkspaceInfo> {
  if (!projectRoot) return { ...EMPTY };
  let runner: Runner;
  let status;
  try {
    runner = runnerFor();
    status = await runner.exec("git --no-optional-locks status --porcelain=v1 -b", { cwd: projectRoot, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_STATUS_OUTPUT });
  } catch {
    return { ...EMPTY };
  }
  if (status.exitCode !== 0 || status.timedOut) return { ...EMPTY };
  const parsed = parsePorcelain(status.stdout);
  const [layout, pr] = await Promise.all([
    readRepositoryLayout(runner, projectRoot),
    parsed.branch && parsed.branch !== "HEAD" ? readPr(runner, projectRoot) : Promise.resolve(null),
  ]);
  return { ...parsed, ...layout, pr };
}

/** The open PR for the current branch through `gh`, when it is installed and answers in time. */
async function readPr(runner: Runner, projectRoot: string): Promise<string | null> {
  try {
    const r = await runner.exec("command -v gh >/dev/null 2>&1 && gh pr view --json url -q .url", { cwd: projectRoot, timeoutMs: PR_TIMEOUT_MS, maxOutputBytes: 4096 });
    const url = r.stdout.trim();
    return r.exitCode === 0 && !r.timedOut && /^https?:\/\/\S+$/.test(url) ? url : null;
  } catch {
    return null;
  }
}

/** Git's own paths distinguish linked worktrees from a normal checkout, even when the chat is in a subdirectory. */
async function readRepositoryLayout(runner: Runner, projectRoot: string): Promise<{ repositoryRoot?: string; worktreePath?: string | null }> {
  try {
    const r = await runner.exec("git rev-parse --path-format=absolute --show-toplevel --git-dir --git-common-dir", { cwd: projectRoot, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 16 * 1024 });
    if (r.exitCode !== 0 || r.timedOut || r.truncated) return {};
    const paths = r.stdout.trimEnd().split(/\r?\n/);
    if (paths.length !== 3 || !paths.every(p => /^(?:\/|[A-Za-z]:[\\/])/.test(p))) return {};
    const [repositoryRoot, gitDir, commonDir] = paths as [string, string, string];
    const normalize = (p: string) => {
      const value = p.replaceAll("\\", "/").replace(/\/$/, "");
      return /^[A-Za-z]:/.test(value) ? value.toLowerCase() : value;
    };
    return { repositoryRoot, worktreePath: normalize(gitDir) === normalize(commonDir) ? null : repositoryRoot };
  } catch {
    return {};
  }
}
