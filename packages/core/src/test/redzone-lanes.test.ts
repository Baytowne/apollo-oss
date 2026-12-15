import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runner } from "@apollo/plugin-sdk";
import type { RedzoneAgent, Thread } from "@apollo/protocol";
import { LANES_MOVED_MS, LANES_REFRESH_MS, readLanes, resetLanesCache, type LaneDeps } from "../redzone-lanes.js";

const NOW = Date.parse("2026-11-11T08:00:00.000Z");
const at = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString();
const agent = (id: string, name: string): RedzoneAgent => ({ id, name, title: name, status: "running", activity: "", needs: null, done: null, total: null, startedAt: at(10), endedAt: null, content: null });
const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({ id, title: id, projectRoot: null, projectLabel: null, connectionId: "pc", model: "m", mode: "normal", autonomy: "high", status: "running", createdAt: at(10), updatedAt: at(1), ...extra } as Thread);

function world(branches: Record<string, unknown>[], files: Record<string, number> = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const state = { branches, files, fail: null as string | null };
  const threads = new Map<string, Thread>();
  const deps: LaneDeps = {
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (state.fail) throw new Error(state.fail);
      if (method === "source/overview") return { repo: true, root: "D:/Projects/Pompeii", base: "main", branches: state.branches, files: [], worktrees: [], truncated: false };
      if (method === "source/diff") return { diff: "", files: Array.from({ length: state.files[String(params.branch)] ?? 0 }, (_, i) => ({ path: `f${i}`, additions: 1, deletions: 0 })) };
      throw new Error(`unexpected ${method}`);
    },
    runner: () => ({} as Runner),
    threadOf: (id) => threads.get(id) ?? null,
  };
  return { calls, state, threads, deps };
}
const branch = (name: string, head: string, extra: Record<string, unknown> = {}) => ({ name, head, subject: `${name} work`, when: at(5), ahead: 1, behind: 0, worktree: null, current: false, ...extra });

test("lanes match agents by worktree, task branch and name, count files over the base, and put the base last", async () => {
  resetLanesCache();
  const w = world([
    branch("main", "aaaaaaa", { ahead: 0, behind: 0, current: true, worktree: "D:/Projects/Pompeii" }),
    branch("props", "bbbbbbb"),
    branch("agent/legion", "ccccccc", { worktree: "D:/Projects/Pompeii-wt/legion" }),
    branch("apollo/task-t9", "ddddddd"),
    branch("nobody", "eeeeeee", { when: at(1) }),
  ], { props: 3, "agent/legion": 5, "apollo/task-t9": 1, nobody: 2 });
  w.threads.set("a1", thread("a1"));
  w.threads.set("a2", thread("a2", { projectRoot: "d:\\projects\\pompeii-wt\\legion\\" }));
  w.threads.set("a3", thread("a3", { task_v1: { isolation_v1: { taskId: "t9" } } } as Partial<Thread>));
  const agents = [agent("a1", "props: held bowl + more carry items"), agent("a2", "Legion pathing"), agent("a3", "tags")];
  const lanes = await readLanes({ connectionId: "pc", projectRoot: "D:/Projects/Pompeii" }, agents, w.deps, NOW);
  assert.equal(lanes.base, "main");
  assert.equal(lanes.error, null);
  assert.deepEqual(lanes.lanes.map((l) => [l.branch, l.agentId, l.files, l.moved, l.base]), [
    ["nobody", null, 2, false, false],
    ["agent/legion", "a2", 5, false, false],
    ["apollo/task-t9", "a3", 1, false, false],
    ["props", "a1", 3, false, false],
    ["main", null, null, false, true],
  ]);
  assert.deepEqual(agents.map((a) => a.branch), ["props", "agent/legion", "apollo/task-t9"]);
  assert.deepEqual(w.calls.map((c) => c.method), ["source/overview", "source/diff", "source/diff", "source/diff", "source/diff"]);
  assert.deepEqual(w.calls[1]!.params, { projectRoot: "D:/Projects/Pompeii", branch: "props", base: "main", statOnly: true });
});

test("a second read inside the refresh window reads nothing; a moved head marks the lane, bumps the epoch and recounts only that branch", async () => {
  resetLanesCache();
  const w = world([branch("main", "aaaaaaa", { ahead: 0, behind: 0 }), branch("props", "bbbbbbb"), branch("tavern", "ccccccc")], { props: 3, tavern: 1 });
  const repo = { connectionId: "pc", projectRoot: "D:/Projects/Pompeii" };
  const first = await readLanes(repo, [], w.deps, NOW);
  const n = w.calls.length;
  const again = await readLanes(repo, [], w.deps, NOW + LANES_REFRESH_MS - 1);
  assert.equal(w.calls.length, n, "no read inside the window");
  assert.equal(again.epoch, first.epoch);
  w.state.branches = [branch("main", "aaaaaaa", { ahead: 0, behind: 0 }), branch("props", "fffffff", { ahead: 2 }), branch("tavern", "ccccccc")];
  w.state.files.props = 7;
  const moved = await readLanes(repo, [], w.deps, NOW + LANES_REFRESH_MS);
  assert.ok(moved.epoch > first.epoch);
  assert.deepEqual(moved.lanes.map((l) => [l.branch, l.moved, l.files, l.ahead]), [["props", true, 7, 2], ["tavern", false, 1, 1], ["main", false, null, 0]]);
  assert.deepEqual(w.calls.slice(n).map((c) => `${c.method}:${c.params.branch ?? ""}`), ["source/overview:", "source/diff:props"]);
  const later = await readLanes(repo, [], w.deps, NOW + LANES_REFRESH_MS + LANES_MOVED_MS);
  assert.equal(later.lanes[0]!.moved, false, "a move ages out");
});

test("a repository that cannot be read, or a plugin that is off, answers with the reason and no lanes", async () => {
  resetLanesCache();
  const w = world([]);
  w.state.fail = "git timed out";
  const lanes = await readLanes({ connectionId: "pc", projectRoot: "D:/x" }, [], w.deps, NOW);
  assert.deepEqual([lanes.lanes, lanes.error], [[], "git timed out"]);
  const off = await readLanes({ connectionId: "pc", projectRoot: "D:/y" }, [], { ...w.deps, rpc: null }, NOW);
  assert.equal(off.error, "The git-workspaces plugin is off.");
});
