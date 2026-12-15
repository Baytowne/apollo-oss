// Redzone lanes: the branches of a repository as the agents move on them. Read through the git-workspaces plugin on
// the repository's own connection (never the core host's filesystem), cached per repository and refreshed every few
// seconds; a branch whose head changed since the previous read is "moved", which is what the screen animates. An
// agent is matched to a branch by its worktree, its task branch or its name, so Province's "props: held bowl" agent
// shows on branch `props` without anyone wiring it.
import type { Runner } from "@apollo/plugin-sdk";
import type { RedzoneAgent, RedzoneLane, RedzoneLanes, Thread } from "@apollo/protocol";

export interface LaneRepo { connectionId: string; projectRoot: string }
export interface LaneDeps {
  /** `plugin/git-workspaces/<method>` on the repository's runner; null when the plugin is off. */
  rpc: ((method: string, params: Record<string, unknown>, runner: Runner) => Promise<unknown>) | null;
  runner: () => Runner;
  threadOf: (id: string) => Thread | null;
}

interface Branch { name: string; head: string; subject: string; when: string; ahead: number | null; behind: number | null; worktree: string | null; current: boolean }
interface Overview { repo: boolean; root: string; base: string | null; branches: Branch[] }

export const LANES_REFRESH_MS = 8_000;
/** How long a lane stays "moved" after its head changed. */
export const LANES_MOVED_MS = 90_000;
/** Branches whose file count is fetched per refresh (newest first); the rest show no count until they come up. */
const COUNT_MAX = 24;

interface Entry {
  at: number;
  overview: Overview | null;
  error: string | null;
  heads: Map<string, string>;
  movedAt: Map<string, number>;
  files: Map<string, { head: string; files: number | null }>;
  epoch: number;
  pending: Promise<void> | null;
}
const cache = new Map<string, Entry>();
export function resetLanesCache(): void { cache.clear(); }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function readOverview(v: unknown): Overview | null {
  if (!isRecord(v) || v.repo !== true || !Array.isArray(v.branches)) return null;
  const branches: Branch[] = [];
  for (const b of v.branches) {
    if (!isRecord(b) || typeof b.name !== "string" || typeof b.head !== "string") continue;
    branches.push({
      name: b.name, head: b.head, subject: typeof b.subject === "string" ? b.subject : "", when: typeof b.when === "string" ? b.when : "",
      ahead: typeof b.ahead === "number" ? b.ahead : null, behind: typeof b.behind === "number" ? b.behind : null,
      worktree: typeof b.worktree === "string" && b.worktree ? b.worktree : null, current: b.current === true,
    });
  }
  return { repo: true, root: typeof v.root === "string" ? v.root : "", base: typeof v.base === "string" ? v.base : null, branches };
}

async function refresh(entry: Entry, repo: LaneRepo, deps: LaneDeps, now: number): Promise<void> {
  entry.at = now;
  if (!deps.rpc) { entry.error = "The git-workspaces plugin is off."; entry.overview = null; return; }
  let runner: Runner;
  try { runner = deps.runner(); } catch (e) { entry.error = (e as Error).message; return; }
  let overview: Overview | null;
  try {
    overview = readOverview(await deps.rpc("source/overview", { projectRoot: repo.projectRoot }, runner));
  } catch (e) {
    entry.error = (e as Error).message;
    return;
  }
  entry.error = overview ? null : "Not a Git repository.";
  entry.overview = overview;
  if (!overview) return;
  const seen = new Set<string>();
  for (const b of overview.branches) {
    seen.add(b.name);
    const prev = entry.heads.get(b.name);
    if (prev !== b.head) {
      if (prev !== undefined) entry.movedAt.set(b.name, now);
      entry.heads.set(b.name, b.head);
      entry.epoch++;
    }
  }
  for (const name of [...entry.heads.keys()]) if (!seen.has(name)) { entry.heads.delete(name); entry.movedAt.delete(name); entry.files.delete(name); entry.epoch++; }
  // File counts: one stat-only diff per branch whose head is new to us, newest branches first, bounded per refresh.
  const base = overview.base;
  const toCount = base ? overview.branches.filter((b) => b.name !== base && entry.files.get(b.name)?.head !== b.head).slice(0, COUNT_MAX) : [];
  await Promise.all(toCount.map(async (b) => {
    try {
      const r = await deps.rpc!("source/diff", { projectRoot: repo.projectRoot, branch: b.name, base, statOnly: true }, runner);
      const files = isRecord(r) && Array.isArray(r.files) ? r.files.length : null;
      entry.files.set(b.name, { head: b.head, files });
    } catch {
      entry.files.set(b.name, { head: b.head, files: null });
    }
    entry.epoch++;
  }));
}

/** The agent on a branch: its own worktree checked out there, its task branch, or its name (the part before ":" or "/"). */
function matchAgent(b: Branch, agents: readonly RedzoneAgent[], deps: LaneDeps): RedzoneAgent | null {
  const short = b.name.replace(/^agent\//, "").toLowerCase();
  for (const a of agents) {
    const t = deps.threadOf(a.id);
    if (b.worktree && t?.projectRoot && norm(t.projectRoot) === norm(b.worktree)) return a;
    const taskId = t?.task_v1?.isolation_v1?.taskId;
    if (taskId && b.name === `apollo/task-${taskId}`) return a;
  }
  for (const a of agents) {
    const key = a.name.toLowerCase().split(/[:/]/)[0]?.trim() ?? "";
    if (key && (key === short || key === b.name.toLowerCase())) return a;
  }
  return null;
}

/** The lanes for a repository, refreshed when stale; `agents` get their `branch` filled in where one matches. */
export async function readLanes(repo: LaneRepo, agents: RedzoneAgent[], deps: LaneDeps, now = Date.now()): Promise<RedzoneLanes> {
  const key = `${repo.connectionId}\n${norm(repo.projectRoot)}`;
  let entry = cache.get(key);
  if (!entry) { entry = { at: 0, overview: null, error: null, heads: new Map(), movedAt: new Map(), files: new Map(), epoch: 0, pending: null }; cache.set(key, entry); }
  if (now - entry.at >= LANES_REFRESH_MS) {
    // One refresh at a time per repository; a second reader waits for the first.
    entry.pending ??= refresh(entry, repo, deps, now).finally(() => { entry!.pending = null; });
    await entry.pending;
  }
  const o = entry.overview;
  const lanes: RedzoneLane[] = (o?.branches ?? []).map((b) => {
    const agent = matchAgent(b, agents, deps);
    if (agent) agent.branch = b.name;
    const movedAt = entry!.movedAt.get(b.name);
    return {
      branch: b.name, head: b.head, subject: b.subject, when: b.when, ahead: b.ahead, behind: b.behind,
      files: b.name === o?.base ? null : entry!.files.get(b.name)?.files ?? null,
      agentId: agent?.id ?? null, agentName: agent?.name ?? null,
      moved: movedAt !== undefined && now - movedAt < LANES_MOVED_MS,
      base: b.name === o?.base,
    };
  });
  // Moving lanes first, then the newest commits, and the base at the end.
  lanes.sort((a, b) => Number(b.moved) - Number(a.moved) || Number(a.base) - Number(b.base) || b.when.localeCompare(a.when) || a.branch.localeCompare(b.branch));
  return { repo: o?.root || repo.projectRoot, base: o?.base ?? null, lanes, epoch: entry.epoch, error: entry.error };
}
