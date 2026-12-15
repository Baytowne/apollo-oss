// Redzone's director: which agent is on the main screen. Pure, so the cut order can be tested without a screen; the
// iPhone's RedzoneModel.swift follows the same rules.
import type { RedzoneAgent } from "@apollo/protocol";

export const HOLD_MS = 10_000;
export type Moment = "needs" | "failed" | "done";
export type CutKind = Moment | "picture" | "update";
const PRIORITY: Record<CutKind, number> = { needs: 0, failed: 1, picture: 2, done: 3, update: 4 };

interface Seen { status: RedzoneAgent["status"]; contentId: string | null; pictureId: string | null }
export interface Director {
  mainId: string | null;
  pinned: boolean;
  queue: { agentId: string; kind: CutKind; seq: number }[];
  holdUntil: number;
  seen: Record<string, Seen>;
  seq: number;
  /** Agents with something new since the last look; their tiles flash once. */
  fresh: string[];
  moment: { kind: Moment; key: number } | null;
  /** Moves on every cut, so the screen plays its wipe. */
  cut: number;
}

export const newDirector = (): Director => ({ mainId: null, pinned: false, queue: [], holdUntil: 0, seen: {}, seq: 0, fresh: [], moment: null, cut: 0 });

const seenOf = (a: RedzoneAgent): Seen => ({ status: a.status, contentId: a.content?.id ?? null, pictureId: a.content?.kind === "picture" ? a.content.id : null });

function eventOf(before: Seen | undefined, a: RedzoneAgent): CutKind | null {
  const now = seenOf(a);
  if (!before) return a.status === "waiting" ? "needs" : a.status === "failed" ? "failed" : now.pictureId ? "picture" : "update";
  if (now.status !== before.status) {
    if (now.status === "waiting") return "needs";
    if (now.status === "failed") return "failed";
    if (now.status === "done") return "done";
  }
  if (now.pictureId && now.pictureId !== before.pictureId) return "picture";
  return now.contentId !== before.contentId ? "update" : null;
}

const momentOf = (kind: CutKind): Moment | null => (kind === "needs" || kind === "failed" || kind === "done" ? kind : null);

/** Who opens the broadcast: someone waiting on the owner, otherwise a picture, otherwise the top of the list. */
function opening(agents: RedzoneAgent[]): string | null {
  return (agents.find((a) => a.status === "waiting") ?? agents.find((a) => a.status === "running" && a.content?.kind === "picture") ?? agents.find((a) => a.content?.kind === "picture") ?? agents[0])?.id ?? null;
}

function cutTo(d: Director, agentId: string, kind: CutKind | null, now: number): Director {
  const moment = kind && momentOf(kind);
  return {
    ...d,
    mainId: agentId,
    holdUntil: now + HOLD_MS,
    queue: d.queue.filter((q) => q.agentId !== agentId),
    fresh: d.fresh.filter((id) => id !== agentId),
    cut: d.cut + 1,
    moment: moment ? { kind: moment, key: d.seq + 1 } : d.moment,
    seq: d.seq + 1,
  };
}

/** Takes a new feed in: notes what changed and cuts at once only for something that needs the owner. */
export function observe(d: Director, agents: RedzoneAgent[], now: number): Director {
  const first = !d.mainId;
  const seen = Object.fromEntries(agents.map((a) => [a.id, seenOf(a)]));
  const here = new Set(agents.map((a) => a.id));
  let next: Director = { ...d, seen, queue: d.queue.filter((q) => here.has(q.agentId)), fresh: [...d.fresh.filter((id) => here.has(id))] };
  if (!next.mainId || !here.has(next.mainId)) {
    const mainId = opening(agents);
    next = { ...next, mainId, pinned: false, holdUntil: now + HOLD_MS, cut: d.cut + 1 };
  }
  if (first) return next;
  for (const a of agents) {
    const kind = eventOf(d.seen[a.id], a);
    if (!kind) continue;
    if (a.id === next.mainId) {
      // Steady updates on screen must not hold it there for ever; only a picture or a big moment earns more time.
      const moment = momentOf(kind);
      if (!next.pinned && kind !== "update") next = { ...next, holdUntil: now + HOLD_MS };
      if (moment) next = { ...next, moment: { kind: moment, key: next.seq + 1 }, seq: next.seq + 1 };
      continue;
    }
    if (kind === "needs" && !next.pinned) { next = cutTo(next, a.id, "needs", now); continue; }
    const queued = next.queue.find((q) => q.agentId === a.id);
    const stronger = queued && PRIORITY[queued.kind] <= PRIORITY[kind] ? queued.kind : kind;
    next = {
      ...next,
      seq: next.seq + 1,
      fresh: next.fresh.includes(a.id) ? next.fresh : [...next.fresh, a.id],
      queue: [...next.queue.filter((q) => q.agentId !== a.id), { agentId: a.id, kind: stronger, seq: next.seq + 1 }],
    };
  }
  return next;
}

/** Once the hold is over, cuts to the strongest thing waiting, newest first. The same object means nothing changed. */
export function tick(d: Director, now: number): Director {
  if (d.pinned || !d.queue.length || now < d.holdUntil) return d;
  const best = [...d.queue].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || b.seq - a.seq)[0]!;
  return cutTo(d, best.agentId, best.kind, now);
}

export const pinAgent = (d: Director, agentId: string, now: number): Director => ({ ...cutTo(d, agentId, null, now), pinned: true });
export const togglePin = (d: Director, now: number): Director => (d.pinned ? { ...d, pinned: false, holdUntil: now + 1_500 } : { ...d, pinned: true });

/** A swipe on the main screen moves to the next or previous agent and pins it. */
export function swipe(d: Director, agents: RedzoneAgent[], by: 1 | -1, now: number): Director {
  if (agents.length < 2) return d;
  const at = agents.findIndex((a) => a.id === d.mainId);
  return pinAgent(d, agents[(at + by + agents.length) % agents.length]!.id, now);
}

export const STATUS_LABEL: Record<RedzoneAgent["status"], string> = { running: "Working", waiting: "Needs you", paused: "Paused", blocked: "Blocked", failed: "Failed", done: "Finished", stopped: "Stopped", idle: "Idle" };

/** The header's count: what is live, what needs the owner, and what has ended. */
export function countsLine(agents: RedzoneAgent[]): string {
  const n = (...s: RedzoneAgent["status"][]) => agents.filter((a) => s.includes(a.status)).length;
  const parts = [`${n("running", "waiting", "paused", "blocked")} live`];
  if (n("waiting")) parts.push(`${n("waiting")} ${n("waiting") === 1 ? "needs" : "need"} you`);
  if (n("failed")) parts.push(`${n("failed")} failed`);
  if (n("done")) parts.push(`${n("done")} done`);
  return parts.join(" · ");
}

export interface ModelTag { label: string; kind: "local" | "abliterated" | "cloud" }

/** Compact model badge for Redzone stage & tiles: clearly distinguishes local ($0), paid abliterated, and cloud models. */
export function modelTag(model: string | undefined, role?: string | null): ModelTag | null {
  if (!model) return null;
  const isLocal = model.startsWith("ollama/") && !/[:-]cloud$/.test(model);
  if (isLocal) {
    const tail = model.split("/").pop() ?? model;
    const short = tail.startsWith("Local-") ? tail : tail.split(":")[0]!;
    return { label: `${short} · $0`, kind: "local" };
  }
  const tail = model.split("/").pop() ?? model;
  const abliterated = /^abliteration\//.test(model) || /abliterated|uncensored/i.test(model);
  const clean = tail
    .replace(/-abliterated$/i, "")
    .replace(/-uncensored$/i, "")
    .replace(/^claude-/, "")
    .replace(/^gemini-/, "Gemini ");
  const label = abliterated ? `${clean} · ablit` : role ? `${clean} · ${role}` : clean;
  return { label: label.slice(0, 28), kind: abliterated ? "abliterated" : "cloud" };
}

/** Quiet summary of local vs cloud/paid workers in a swarm; empty when no models are recorded. */
export function swarmMixLine(agents: RedzoneAgent[]): string {
  const known = agents.filter((a) => !!a.model);
  if (!known.length) return "";
  const local = known.filter((a) => a.model!.startsWith("ollama/") && !/[:-]cloud$/.test(a.model!)).length;
  const cloud = known.length - local;
  if (local && !cloud) return `${local} local ($0)`;
  if (cloud && !local) return `${cloud} cloud`;
  return `${local} local ($0) · ${cloud} cloud`;
}
