import { expect, it } from "vitest";
import type { Thread } from "@apollo/protocol";
import { agentsAtWork } from "../views/agentsAtWork";
import { activity } from "../views/SessionRail";

const t = (id: string, extra: Partial<Thread> = {}): Thread => ({
  id, title: id, projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal",
  autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-01", usage: null, ...extra,
});
const agent = (id: string, parent: string, extra: Partial<Thread> = {}) => t(id, { parentThreadId: parent, lineageKind: "subagent", depth: 1, ...extra });
const none = new Map();

it("an idle chat with a running agent shows the agents, not its own run", () => {
  const threads = [t("p"), agent("c", "p", { status: "running" })];
  const a = agentsAtWork(threads).get("p");
  expect(a).toEqual({ state: "agents_running", count: 1, label: "Agent working" });
  expect(activity(threads[0]!, none, a)).toEqual({ state: "agents_running", label: "Agent working" });
  expect(threads[0]!.status).toBe("idle");
  expect(agentsAtWork(threads).has("c")).toBe(false);
});

it("counts nested agents and background jobs at any depth on the top chat and each parent agent", () => {
  const threads = [t("p"), agent("c", "p"), agent("g", "c", { status: "running", depth: 2 }), agent("job", "p", { status: "running" })];
  const map = agentsAtWork(threads);
  expect(map.get("p")).toMatchObject({ state: "agents_running", count: 2, label: "Agents working" });
  expect(map.get("c")).toMatchObject({ state: "agents_running", count: 1 });
});

it("finished, stopped, killed and forked threads clear or never count", () => {
  expect(agentsAtWork([t("p"), agent("c", "p", { status: "idle" })]).size).toBe(0);
  expect(agentsAtWork([t("p"), agent("c", "p", { status: "error" })]).size).toBe(0);
  expect(agentsAtWork([t("p"), agent("v", "p", { status: "running", vibeWorker: { cli: "fast", name: "v", killed: true } })]).size).toBe(0);
  expect(agentsAtWork([t("p"), t("f", { parentThreadId: "p", lineageKind: "fork", status: "running" })]).size).toBe(0);
});

it("a parked agent reads as paused even though its turn is open; an owner card outranks both", () => {
  const paused = [t("p"), agent("c", "p", { status: "running", agentPaused: true })];
  expect(agentsAtWork(paused).get("p")).toMatchObject({ state: "agents_paused", label: "Agent paused" });
  const mixed = [...paused, agent("w", "p", { status: "waiting_approval", agentPaused: true }), agent("r", "p", { status: "running" })];
  expect(agentsAtWork(mixed).get("p")).toMatchObject({ state: "agents_waiting", count: 1, label: "Agent needs input" });
  expect(agentsAtWork([t("p"), agent("r", "p", { status: "running" }), agent("z", "p", { status: "idle", agentPaused: true })]).get("p")).toMatchObject({ state: "agents_running" });
});

it("the chat's own state stays truthful around its agents' state", () => {
  const working = { state: "agents_running" as const, count: 1, label: "Agent working" };
  const waiting = { state: "agents_waiting" as const, count: 1, label: "Agent needs input" };
  expect(activity(t("p", { status: "running" }), none, working)).toEqual({ state: "running", label: "Running" });
  expect(activity(t("p", { status: "running" }), none, waiting)).toEqual({ state: "agents_waiting", label: "Agent needs input" });
  expect(activity(t("p", { status: "waiting_approval" }), none, waiting)).toEqual({ state: "waiting_approval", label: "Needs input" });
  // An ended run's out-of-view marker returns once the agents are done.
  const ended = new Map([["p", "error" as const]]);
  expect(activity(t("p"), ended, working)?.state).toBe("agents_running");
  expect(activity(t("p"), ended)?.state).toBe("failed");
});

it("ignores a malformed parent cycle", () => {
  expect(agentsAtWork([agent("a", "b", { status: "running" }), agent("b", "a")]).get("a")).toBeUndefined();
  expect(agentsAtWork([agent("a", "b", { status: "running" }), agent("b", "a")]).get("b")).toMatchObject({ count: 1 });
});
