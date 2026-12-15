// @vitest-environment jsdom
// Background command jobs on desktop/web: the store's live-only event and list handling, the rows above the composer
// (label, elapsed, connection, Stop) and the sidebar's working marker for a chat whose own turn has ended.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandJobSummary_v1, Connection, Thread } from "@apollo/protocol";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import { commandJobCounts, refreshCommandJobs, threadCommandJobs } from "../client/commandJobs";
import { AppContext } from "../context";
import { LiveWorkStrip } from "../views/LiveWorkStrip";
import { SessionRail } from "../views/SessionRail";
import { agentsAtWork } from "../views/agentsAtWork";
import { presentationParent as parent, presentationChild as child, presentationSnapshot as snap } from "./fixtures/presentation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const job = (id: string, extra: Partial<CommandJobSummary_v1> = {}): CommandJobSummary_v1 => ({
  id, threadId: parent.id, label: `record-screen --wait-for testflight ${id}`, kind: "command", status: "running", connectionId: "local",
  createdAt: ago(70), startedAt: ago(65), endedAt: null, updatedAt: ago(65), timeoutMs: 21_600_000, exitCode: null, cancelResult: null, reason: null, ...extra,
});
const connections: Connection[] = [
  { id: "local", kind: "local", name: "This Mac", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
  { id: "mac", kind: "ssh", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
];
let seq = 100;
const event = (store: Store, j: CommandJobSummary_v1) => act(() => { store.apply({ seq: 50, threadId: j.threadId, at: "", event: { type: "command_job/updated", job: j } }); });

function setup(jobs: CommandJobSummary_v1[] = []) {
  const store = new Store();
  store.patch({ connState: "open", connections });
  store.applySnapshot(snap(parent, []));
  for (const j of jobs) store.applyCommandJob(j);
  return store;
}

async function mount(store: Store, ui: "strip" | "rail", reply: (method: string, params: any) => unknown = () => ({})) {
  const call = vi.fn(async (method: string, params: any) => reply(method, params));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const tree = ui === "strip" ? <LiveWorkStrip threadId={parent.id} />
    : <SessionRail activeId={null} unseen={new Map()} onOpen={() => {}} onNew={() => {}} footer={null} />;
  await act(async () => root!.render(<AppContext value={{ store, call: call as unknown as Call, openSettings: () => {} }}>{tree}</AppContext>));
  return { el, call, click: (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click()) };
}

describe("command job store", () => {
  it("folds the live-only event without moving the cursor, and an ended job never comes back", () => {
    const store = setup();
    const before = store.getState().lastSeq;
    expect(store.apply({ seq: 999, threadId: parent.id, at: "", event: { type: "command_job/updated", job: job("a") } })).toBe(false);
    expect(store.getState().lastSeq).toBe(before);
    expect(Object.keys(store.getState().commandJobs)).toEqual(["a"]);
    store.applyCommandJob(job("a", { status: "exited", exitCode: 0, endedAt: ago(0), updatedAt: ago(0) }));
    expect(store.getState().commandJobs).toEqual({});
    // A stale "running" (an older cancel answer, a list read from before the end) cannot revive it.
    store.applyCommandJob(job("a"));
    const read = store.commandJobsRead();
    store.setCommandJobs(read, [job("a")]);
    expect(store.getState().commandJobs).toEqual({});
  });

  it("a list replaces held jobs: one that ended while away disappears, one that started meanwhile stays", () => {
    const store = setup([job("old")]);
    const read = store.commandJobsRead();
    store.applyCommandJob(job("new"));
    store.setCommandJobs(read, [job("kept")]);
    expect(Object.keys(store.getState().commandJobs).sort()).toEqual(["kept", "new"]);
    // A resync drops everything and invalidates reads from before it.
    const stale = store.commandJobsRead();
    store.resync(seq + 1);
    store.setCommandJobs(stale, [job("ghost")]);
    expect(store.getState().commandJobs).toEqual({});
  });

  it("refreshCommandJobs reads every chat's jobs and treats an older core as none", async () => {
    const store = setup([job("x")]);
    const call = vi.fn(async () => ({ jobs: [job("y"), { id: 1 }] }));
    refreshCommandJobs(call as unknown as Call, store);
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("command_jobs/list", {});
    expect(Object.keys(store.getState().commandJobs)).toEqual(["y"]);
    refreshCommandJobs((async () => { throw new Error("unknown rpc"); }) as unknown as Call, store);
    await act(async () => {});
    expect(store.getState().commandJobs).toEqual({});
  });

  it("an agent's job belongs to the chat that launched the agent", () => {
    const store = setup();
    store.applySnapshot(snap(child("a", { title: "Recorder" }), []));
    store.applySnapshot(snap(child("b", { parentThreadId: "a" }), []));
    const jobs = { j: job("j", { threadId: "b" }) };
    const { threads } = store.getState();
    expect(threadCommandJobs(jobs, threads, parent.id).map(j => j.id)).toEqual(["j"]);
    expect(threadCommandJobs(jobs, threads, "a").map(j => j.id), "the agent's own view shows its child's job").toEqual(["j"]);
    expect(threadCommandJobs(jobs, threads, "other")).toEqual([]);
    expect(Object.fromEntries(commandJobCounts(jobs, threads))).toEqual({ b: 1, a: 1, parent: 1 });
  });
});

describe("background command rows above the composer", () => {
  it("shows one row with the label, ticking elapsed time and Stop; Stop calls the RPC; the row leaves when the job ends", async () => {
    const store = setup([job("a")]);
    const ui = await mount(store, "strip", (method, params) => method === "command_jobs/cancel" ? { job: job(params.jobId, { status: "cancelling", updatedAt: ago(0) }) } : {});
    expect(ui.el.querySelector(".live-work-toggle")).toBeNull();
    const row = ui.el.querySelector(".live-work-job")!;
    expect(row.querySelector(".live-work-job-kind")?.textContent).toBe("Background command");
    const label = row.querySelector("code.live-work-job-label")!;
    expect(label.textContent).toBe("record-screen --wait-for testflight a");
    expect(label.getAttribute("title")).toBe("record-screen --wait-for testflight a");
    expect(row.querySelector(".agent-time")?.textContent).toMatch(/1m/);
    expect(row.querySelector(".live-work-job-where")).toBeNull();
    await ui.click(".live-work-job-stop");
    expect(ui.call).toHaveBeenCalledWith("command_jobs/cancel", { threadId: parent.id, jobId: "a" });
    expect(ui.el.querySelector<HTMLButtonElement>(".live-work-job-stop")!.disabled).toBe(true);
    expect(ui.el.querySelector(".live-work-job-stop")!.textContent).toBe("Stopping…");
    event(store, job("a", { status: "cancelled", cancelResult: "terminated", endedAt: ago(0), updatedAt: new Date(Date.now() + 1000).toISOString() }));
    expect(ui.el.querySelector(".live-work-job")).toBeNull();
    expect(ui.el.querySelector(".live-work-strip")).toBeNull();
  });

  it("names another connection, and says so when a stop was refused or failed", async () => {
    const store = setup([job("a", { connectionId: "mac" })]);
    let answer: () => unknown = () => ({ job: job("a", { connectionId: "mac", cancelResult: "unverified", updatedAt: ago(0) }) });
    const ui = await mount(store, "strip", () => answer());
    expect(ui.el.querySelector(".live-work-job-where")?.textContent).toBe("on Mac mini");
    await ui.click(".live-work-job-stop");
    expect(ui.el.querySelector(".live-work-job-note")?.textContent).toMatch(/Not stopped: Apollo could not verify the process/);
    expect(ui.el.querySelector(".live-work-job")).not.toBeNull();
    answer = () => { throw new Error("connection unreachable"); };
    await ui.click(".live-work-job-stop");
    expect(ui.el.querySelector(".live-work-job-note[role=alert]")?.textContent).toMatch(/Stop failed: connection unreachable/);
  });

  it("an unconfirmed stop keeps a notice after its row is gone", async () => {
    const store = setup([job("a")]);
    const ui = await mount(store, "strip", () => ({ job: job("a", { status: "unknown", reason: "cancel could not reach the connection", endedAt: ago(0), updatedAt: ago(0) }) }));
    await ui.click(".live-work-job-stop");
    expect(ui.el.querySelector(".live-work-job")).toBeNull();
    expect(ui.el.querySelector(".live-work-notice")?.textContent).toMatch(/Stop not confirmed: cancel could not reach the connection/);
    await ui.click(".live-work-notice button");
    expect(ui.el.querySelector(".live-work-strip")).toBeNull();
  });

  it("shows the actual command after common environment exports without losing the full label", async () => {
    const label = "export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1; python scan.py";
    const ui = await mount(setup([job("a", { label })]), "strip");
    const code = ui.el.querySelector(".live-work-job-label")!;
    expect(code.textContent).toBe("python scan.py");
    expect(code.getAttribute("title")).toBe(label);
  });

  it("folds several jobs into one line and retains each exact Stop target", async () => {
    const store = setup([job("a"), job("b", { createdAt: ago(10) })]);
    const ui = await mount(store, "strip");
    expect(ui.el.querySelector(".command-fold")?.textContent).toContain("2 background commands");
    expect(ui.el.querySelector(".command-list[hidden]")).not.toBeNull();
    await ui.click(".command-fold");
    expect(ui.el.querySelector(".command-list[hidden]")).toBeNull();
    expect([...ui.el.querySelectorAll(".live-work-job-label")].map(x => x.textContent)).toEqual(["record-screen --wait-for testflight a", "record-screen --wait-for testflight b"]);
    expect([...ui.el.querySelectorAll(".live-work-job-stop")].map(x => x.getAttribute("aria-label"))).toEqual(["Stop background command record-screen --wait-for testflight a", "Stop background command record-screen --wait-for testflight b"]);
  });
});

describe("sidebar working marker", () => {
  const section = (el: HTMLElement) => el.querySelector('section[aria-label="Working"]');
  it("lists an idle chat with a running job under Working as '1 command running' until the job ends", async () => {
    const store = setup([job("a")]);
    const ui = await mount(store, "rail");
    const working = section(ui.el)!;
    expect(working.textContent).toContain(parent.title);
    const state = working.querySelector(".session-state")!;
    expect(state.textContent).toBe("1 command running");
    expect(working.querySelector(".session-state.agents_running")).not.toBeNull();
    event(store, job("b"));
    expect(section(ui.el)!.querySelector(".session-state")!.textContent).toBe("2 commands running");
    event(store, job("a", { status: "exited", exitCode: 0, endedAt: ago(0), updatedAt: new Date(Date.now() + 1000).toISOString() }));
    event(store, job("b", { status: "failed", endedAt: ago(0), updatedAt: new Date(Date.now() + 1000).toISOString() }));
    expect(section(ui.el)).toBeNull();
  });

  it("agents that want the owner or are working keep their own label", () => {
    const threads: Thread[] = [parent, child("w", { status: "waiting_approval" })];
    expect(agentsAtWork(threads, new Map([[parent.id, 2]])).get(parent.id)).toMatchObject({ state: "agents_waiting", label: "Agent needs input" });
    expect(agentsAtWork([parent, child("p", { agentPaused: true })], new Map([[parent.id, 1]])).get(parent.id)).toMatchObject({ state: "agents_running", count: 1, label: "1 command running" });
    expect(agentsAtWork([parent], new Map()).has(parent.id)).toBe(false);
  });
});
