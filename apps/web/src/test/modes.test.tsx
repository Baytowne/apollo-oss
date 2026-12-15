// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Goal, PlanProposalItem, ApolloEvent, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, useStore } from "../client/store";
import { AppContext } from "../context";
import { GoalBar } from "../views/GoalBar";
import { PlanCard } from "../views/PlanCard";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  id: "t1", title: "demo", projectRoot: null, projectLabel: null, connectionId: "c1", model: "m",
  mode: "plan", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null,
};

const plan = (id: string, decision: PlanProposalItem["decision"] = null): PlanProposalItem => ({
  id, threadId: "t1", turnId: "u1", createdAt: at, kind: "plan_proposal", title: `Plan ${id}`, text: "## Approach\n1. Edit a.ts.", decision,
});

function storeWith(t: Thread, ...events: ApolloEvent[]): Store {
  const store = new Store();
  store.setThreads([t]);
  events.forEach((event, i) => store.apply({ seq: i + 1, threadId: "t1", at, event }));
  return store;
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function render(store: Store, node: React.ReactNode) {
  const calls: [string, unknown][] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push([method, params]);
    return { ok: true };
  }) as unknown as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{node}</AppContext>));
  const button = (label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label);
  return { el, calls, button };
}

function LivePlan({ store, id }: { store: Store; id: string }) {
  const item = useStore(store, (s) => s.threads.t1!.items.find((i) => i.id === id));
  return item?.kind === "plan_proposal" ? <PlanCard item={item} /> : null;
}

describe("plan card", () => {
  it("approves and keeps planning through plan/resolve", async () => {
    const store = storeWith(thread, { type: "item/completed", item: plan("p1") });
    const { el, calls, button } = await render(store, <LivePlan store={store} id="p1" />);
    expect(el.querySelector("h2, h3, strong")!.textContent).toBe("Plan p1");
    expect(el.textContent).toContain("Edit a.ts.");
    await act(async () => button("Approve & run")!.click());
    await act(async () => button("Keep planning")!.click());
    expect(calls).toEqual([
      ["plan/resolve", { threadId: "t1", itemId: "p1", decision: "approved" }],
      ["plan/resolve", { threadId: "t1", itemId: "p1", decision: "keep_planning" }],
    ]);
  });

  it("refine opens a note and sends it", async () => {
    const store = storeWith(thread, { type: "item/completed", item: plan("p1") });
    const { el, calls, button } = await render(store, <LivePlan store={store} id="p1" />);
    await act(async () => button("Refine")!.click());
    const note = el.querySelector("textarea")!;
    expect(button("Send refinement")!.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "cover b.ts too");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Send refinement")!.click());
    expect(calls).toEqual([["plan/resolve", { threadId: "t1", itemId: "p1", decision: "refine", note: "cover b.ts too" }]]);
  });

  it("shows the decision and offers nothing on decided or superseded plans", async () => {
    const store = storeWith(thread, { type: "item/completed", item: plan("p1") }, { type: "item/completed", item: plan("p2", "approved") });
    const { el } = await render(store, <><LivePlan store={store} id="p1" /><LivePlan store={store} id="p2" /></>);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.textContent).toContain("Approved and running");
  });
});

describe("goal bar", () => {
  const goal = (status: Goal["status"]): Goal => ({ objective: "## Objective\nShip the build\n\n## Success criteria\nCI green", status, tokenBudget: 50_000, tokensUsed: 1_200, createdAt: at });

  it("renders nothing without a goal", async () => {
    const { el } = await render(storeWith(thread), <GoalBar thread={thread} />);
    expect(el.innerHTML).toBe("");
  });

  it("shows status, objective and tokens; pause, resume and drop call thread/goal", async () => {
    const active = { ...thread, goal: goal("active") };
    const { el, calls, button } = await render(storeWith(active), <GoalBar thread={active} />);
    expect(el.querySelector(".goal-status")!.textContent).toBe("Goal active");
    expect(el.querySelector(".goal-objective")!.textContent).toBe("Ship the build");
    expect(el.querySelector(".goal-tokens")!.textContent).toBe("1K / 50K tokens");
    expect(button("Resume")).toBeUndefined();
    await act(async () => (el.querySelector(".goal-objective") as HTMLButtonElement).click());
    expect(el.querySelector(".goal-full")!.textContent).toContain("CI green");
    await act(async () => button("Pause")!.click());
    await act(async () => button("Drop")!.click());

    act(() => root!.unmount());
    const paused = { ...thread, goal: goal("paused") };
    const second = await render(storeWith(paused), <GoalBar thread={paused} />);
    expect(second.button("Pause")).toBeUndefined();
    await act(async () => second.button("Resume")!.click());
    expect([...calls, ...second.calls]).toEqual([
      ["thread/goal", { threadId: "t1", op: "pause" }],
      ["thread/goal", { threadId: "t1", op: "drop" }],
      ["thread/goal", { threadId: "t1", op: "resume" }],
    ]);
  });
});
