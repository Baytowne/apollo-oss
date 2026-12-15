// The status line: omp's status line (ui/status/status-line.tsx, segments.ts, the `omp.status.*` looks) fed with
// Apollo's facts. omp's segments draw the brand (a spinner and turn timer while a reply runs), the model with its
// effort, plan/goal/vibe, the project path (home as `~`) with its branch and the context gauge in the box's top
// border; Apollo adds its own: subscription or API, the access level, the signed-in account, queued messages and the
// connection's state. Segments drop by priority on a narrow terminal.
import { homedir, hostname } from "node:os";
import { type Accessor, computed } from "@oh-my-pi/pi-tui";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { StatusFacts } from "./omp/ui/status/facts";
import type { LookPiece } from "./omp/ui/status/look";
import { createStatusLine, shapePlacement, type StatusSeg } from "./omp/ui/status/status-line";
import type { StatusLineSettings } from "./omp/modes/view-model/status-line/types";
import { composerShape } from "./omp/ui/styles/composer/shapes";
import { routeOf, type Session } from "../session.ts";
import type { Thread } from "../protocol.ts";

/** Short access labels for the bar (the full ones are in /settings and the approval cards). */
const ACCESS_SHORT: Record<string, string> = {
  off: "asks before edits",
  low: "asks before commands",
  medium: "asks if risky",
  high: "full access",
};

/** Apollo's levels as omp names them (`none` is omp's `off`). */
const LEVEL: Record<string, string> = { none: "off", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

export const STATUS_SETTINGS: StatusLineSettings = {
  preset: "custom",
  leftSegments: ["pi", "model", "mode", "path", "git", "context_pct"],
  // The chat's title is the terminal tab's; the bar keeps to what changes how a message is handled.
  rightSegments: [],
  separator: "powerline-thin",
  contextLine: "embedded",
  segmentOptions: {
    model: { showThinkingLevel: true },
    path: { abbreviate: true, maxLength: 40 },
    git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
  },
};

function goalOf(t: Thread | null): StatusFacts["goal"] {
  const g = t?.goal;
  if (!g) return undefined;
  const status = g.status as NonNullable<StatusFacts["goal"]>["status"];
  return { enabled: g.status !== "complete", paused: g.status === "paused", ...(status ? { status } : {}) };
}

/** One snapshot of what the bar shows. */
export function statusFacts(s: Session, now: number): StatusFacts {
  const t = s.thread();
  const v = s.view();
  const info = s.modelInfo();
  const model = s.models().length > 0 ? s.currentModel() : null;
  const thinking = s.currentThinking();
  const levels = info?.thinkingLevels ?? [];
  const running = v?.turns.findLast((turn) => turn.status === "running");
  const ctx = s.contextInfo();
  const ws = s.workspace();
  const cwd = t?.projectRoot ?? (s.opts.remote && !s.workspaceFor() ? "" : s.opts.cwd);
  const usage = t?.usage;
  return {
    ...(model
      ? {
          model: {
            id: model,
            ...(info?.displayName ? { name: info.displayName } : { name: model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model }),
            ...(info?.provider ? { provider: info.provider } : {}),
            thinking: levels.length > 0,
            ...(ctx.window ? { contextWindow: ctx.window } : {}),
          },
        }
      : {}),
    ...(thinking === "auto" ? { autoThinking: true } : { thinkingLevel: LEVEL[thinking] ?? thinking }),
    ...(t?.title ? { sessionName: t.title } : {}),
    ...(t ? { sessionId: t.id, pinned: !!t.pinned } : {}),
    usage: {
      input: usage?.inputTokens ?? 0,
      output: usage?.outputTokens ?? 0,
      cacheRead: usage?.cacheReadTokens ?? 0,
      cacheWrite: 0,
      premiumRequests: 0,
      cost: 0,
    },
    usingSubscription: routeOf(info) === "subscription",
    context: { tokens: ctx.tokens, window: ctx.window, percent: ctx.percent },
    autoCompact: false,
    cwd: cwd || "",
    ...(cwd && !s.opts.remote ? { home: homedir() } : {}),
    ...(ws ? { git: { branch: ws.branch, status: { staged: ws.staged, unstaged: ws.unstaged, untracked: ws.untracked }, pr: null } } : {}),
    hostname: hostname(),
    now,
    plan: { enabled: s.currentMode() === "plan", paused: false },
    ...(goalOf(t) ? { goal: goalOf(t) } : {}),
    ...(t?.vibe?.on ? { vibe: true } : {}),
    subagents: s.runningAgents(),
    jobs: s.runningJobs(),
    activeMs: 0,
    ...(running ? { turnStartedAt: Date.parse(running.startedAt) } : {}),
    ...(s.pendingQuestion() ? { awaitingAnswer: true } : {}),
    hooks: [],
  };
}

function seg(key: string, side: "left" | "right", priority: number, pieces: LookPiece[], tone?: TspTone): StatusSeg {
  const spans: TspSpan[] = pieces.flatMap((p) => ("t" in p ? [{ t: p.t, ...(p.s ? { s: p.s } : {}) }] : []));
  return { key, side, priority, spans, ...(tone ? { tone } : {}), look: { pieces } };
}

/** Apollo's own segments: they lead the right group and drop before omp's. */
export function apolloSegs(s: Session): StatusSeg[] {
  const out: StatusSeg[] = [];
  const conn = s.conn();
  if (conn !== "open") {
    const text = conn === "unauthorized" ? (s.auth ? "signed out · /login" : "Apollo refused the token") : "reconnecting…";
    out.push(seg("apollo.conn", "right", 40, [{ icon: "warning", s: "error" }, { t: text, s: "error" }], "error"));
  }
  if (s.models().length === 0 && conn === "open") {
    out.push(seg("apollo.models", "left", 30, [{ icon: "model", s: "warning" }, { t: s.auth && !s.account() ? "no models · /login" : "no models", s: "warning" }], "warning"));
  } else {
    const route = routeOf(s.modelInfo());
    // Only a model billed per use says so; a subscription is the quiet default.
    if (route && route !== "subscription") out.push(seg("apollo.route", "right", 3, [{ icon: "cost", s: "muted" }, { t: "API", s: "muted" }]));
  }
  const queued = s.thread()?.queue?.length ?? 0;
  if (queued > 0) out.push(seg("apollo.queue", "right", 8, [{ t: `↳ ${queued} queued`, s: "accent" }]));
  const autonomy = s.thread()?.autonomy;
  // The signed-in name is on the welcome card, not repeated on every screen.
  if (autonomy) out.push(seg("apollo.access", "left", 2, [{ t: ACCESS_SHORT[autonomy] ?? autonomy, s: autonomy === "high" ? "warning" : "dim" }]));
  return out;
}

/** The status line for `s`, drawn in the composer's top chrome (and as a bar for shapes without one). */
export function apolloStatusLine(s: Session, shape: Accessor<string>, completing: Accessor<boolean>, now: Accessor<number>) {
  const facts = computed(() => statusFacts(s, now()));
  const placement = computed(() => shapePlacement(composerShape(shape()), completing()));
  // Without a model there is no context window to gauge (omp would draw `0/?`).
  return createStatusLine({ settings: () => (s.models().length > 0 ? STATUS_SETTINGS : { ...STATUS_SETTINGS, leftSegments: ["pi", "mode", "path", "git"] }), facts, placement, extra: () => apolloSegs(s) });
}
