// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { ApprovalRequestItem, Thread, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ApprovalCard, PendingApprovals } from "../views/ApprovalCard";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("closes an interrupted approval without showing a fabricated denial or allowing a dead request", async () => {
  const at = "2026-10-11T00:00:00.000Z";
  const thread: Thread = {
    id: "t1", title: "demo", projectRoot: null, projectLabel: null, connectionId: "c1", model: "m",
    mode: "normal", autonomy: "low", status: "waiting_approval", createdAt: at, updatedAt: at, usage: null,
  };
  const turn: Turn = { id: "u1", threadId: "t1", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
  const request: ApprovalRequestItem = {
    id: "i1", threadId: "t1", turnId: "u1", createdAt: at, kind: "approval_request", requestId: "r1",
    toolCallId: "tc1", toolName: "bash", tier: "exec", title: "rm build", content: [],
    decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const store = new Store();
  store.applySnapshot({ thread, turns: [turn], items: [request], pendingApprovals: [request], seq: 1 });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const call = (async () => { throw Error("an expired approval must not be sent"); }) as Call;
  try {
    await act(async () => root.render(<AppContext value={{ call, store, openSettings: () => {} }}><ApprovalCard request={request} /></AppContext>));
    expect(el.querySelectorAll("button").length).toBeGreaterThan(0);
    await act(async () => store.apply({ seq: 2, threadId: "t1", at, event: {
      type: "turn/ended", turn: { ...turn, status: "aborted", endedAt: at, error: "core restarted" },
    } }));
    expect(store.getState().threads.t1?.pendingApprovals).toEqual([]);
    expect(el.textContent).toContain("Expired");
    expect(el.textContent).not.toContain("Denied");
    expect(el.querySelectorAll("button")).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    el.remove();
  }
});

it("pins an open approval above the composer while its place in the chat only points there, then both settle", async () => {
  const at = "2026-10-11T00:00:00.000Z";
  const thread: Thread = {
    id: "t2", title: "demo", projectRoot: null, projectLabel: null, connectionId: "c1", model: "m",
    mode: "normal", autonomy: "low", status: "waiting_approval", createdAt: at, updatedAt: at, usage: null,
  };
  const turn: Turn = { id: "u2", threadId: "t2", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
  const request: ApprovalRequestItem = {
    id: "i2", threadId: "t2", turnId: "u2", createdAt: at, kind: "approval_request", requestId: "r2",
    toolCallId: "tc2", toolName: "bash", tier: "exec", title: "cleanup", content: [],
    decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const store = new Store();
  store.applySnapshot({ thread, turns: [turn], items: [request], pendingApprovals: [request], seq: 1 });
  const sent: unknown[] = [];
  const call = (async (_m: string, p: unknown) => { sent.push(p); return {}; }) as Call;
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const View = () => {
    const v = store.getState().threads.t2!;
    return <><div className="chat"><ApprovalCard request={v.items[0] as ApprovalRequestItem} inline /></div><PendingApprovals requests={v.pendingApprovals} /></>;
  };
  try {
    await act(async () => root.render(<AppContext value={{ call, store, openSettings: () => {} }}><View /></AppContext>));
    const chat = el.querySelector(".chat")!, pinned = el.querySelector(".pending-approvals")!;
    expect(chat.textContent).toContain("Waiting for your approval below");
    expect(chat.querySelectorAll("button")).toHaveLength(0);
    const allow = [...pinned.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
    await act(async () => allow.click());
    expect(sent).toEqual([{ threadId: "t2", requestId: "r2", decision: "allow_once" }]);
    await act(async () => store.apply({ seq: 2, threadId: "t2", at, event: { type: "approval/resolved", threadId: "t2", requestId: "r2", decision: "allow_once" } }));
    await act(async () => root.render(<AppContext value={{ call, store, openSettings: () => {} }}><View /></AppContext>));
    expect(el.querySelector(".pending-approvals")).toBeNull();
    expect(el.querySelector(".chat")!.textContent).toContain("Allowed once");
  } finally {
    act(() => root.unmount());
    el.remove();
  }
});

it("a gate's approval says why in a plain sentence and keeps the exact command behind Show command", async () => {
  const at = "2026-10-11T00:00:00.000Z";
  const thread: Thread = {
    id: "t3", title: "demo", projectRoot: null, projectLabel: null, connectionId: "c1", model: "m",
    mode: "normal", autonomy: "high", status: "waiting_approval", createdAt: at, updatedAt: at, usage: null,
  };
  const turn: Turn = { id: "u3", threadId: "t3", index: 0, status: "running", startedAt: at, endedAt: null, error: null };
  const command = 'git commit -q -m "fixed the update button"';
  const request: ApprovalRequestItem = {
    id: "i3", threadId: "t3", turnId: "u3", createdAt: at, kind: "approval_request", requestId: "r3",
    toolCallId: "tc3", toolName: "bash", tier: "exec", title: "git commit", reason: "Make a commit: “fixed the update button”",
    content: [{ type: "text", text: command }],
    decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const store = new Store();
  store.applySnapshot({ thread, turns: [turn], items: [request], pendingApprovals: [request], seq: 1 });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const call = (async () => ({})) as Call;
  try {
    await act(async () => root.render(<AppContext value={{ call, store, openSettings: () => {} }}><PendingApprovals requests={[request]} /></AppContext>));
    expect(el.querySelector(".request-reason")!.textContent).toBe("Make a commit: “fixed the update button”");
    expect(el.querySelector("strong")!.textContent).toBe("Okay to go ahead?");
    const details = el.querySelector("details.request-command") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Show command");
    expect(details.textContent).toContain(command);
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Allow once", "Allow for this chat", "Deny"]));
  } finally {
    act(() => root.unmount());
    el.remove();
  }
});
