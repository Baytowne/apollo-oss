// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, Thread, ThreadSnapshot, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { TrajectoryLedger, ViewSwitch, WorkSubbar, isWorkTab, useThreadTab } from "../views/TrajectoryLedger";
import { project } from "../views/trajectoryRecords";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout: give the virtualizer a viewport and the overview a 1000px track.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
const rect = HTMLElement.prototype.getBoundingClientRect;
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 2000 });
  HTMLElement.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 1000, bottom: 100, width: 1000, height: 100, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
});
afterAll(() => {
  sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
  HTMLElement.prototype.getBoundingClientRect = rect;
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
});

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const thread: Thread = {
  id: "t1", title: "chat", projectRoot: null, projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "high",
  status: "idle", createdAt: at(0), updatedAt: at(0), usage: null,
};
const turns: Turn[] = [
  { id: "u1", threadId: "t1", index: 0, status: "completed", startedAt: at(0), endedAt: at(10), error: null },
  { id: "u2", threadId: "t1", index: 1, status: "completed", startedAt: at(100), endedAt: at(110), error: null },
];
const b = (id: string, turnId: string, s: number) => ({ id, threadId: "t1", turnId, createdAt: at(s) });
const req = (id: string, turnId: string, s: number, e: number, tokens: [number, number]): Item => ({
  ...b(id, turnId, s), kind: "model_request", model: "m", thinking: null, startedAt: at(s), firstTokenAt: at(s + 1), endedAt: at(e),
  inputTokens: tokens[0], outputTokens: tokens[1], cacheReadTokens: 0, toolCalls: 0, error: null,
});
const items: Item[] = [
  { ...b("m1", "u1", 0), kind: "user_message", text: "read the file", attachments: [{ id: "a1", name: "spec.pdf", mimeType: "application/pdf", size: 10 }] },
  req("q1", "u1", 0, 2, [100, 10]),
  {
    ...b("c1", "u1", 2), kind: "tool_call", toolCallId: "tc1", name: "read_file", title: "read_file src/a.ts", tier: "read", status: "completed",
    input: { path: "src/a.ts" }, content: [], locations: [], output: "file body", error: null, startedAt: at(2), endedAt: at(3),
  },
  req("q2", "u1", 3, 6, [200, 20]),
  { ...b("x1", "u1", 4), kind: "assistant_message", text: "It says hi.", complete: true },
  { ...b("m2", "u2", 100), kind: "user_message", text: "thanks" },
  req("q3", "u2", 100, 104, [300, 30]),
  { ...b("x2", "u2", 101), kind: "assistant_message", text: "Welcome.", complete: true },
];

async function mount(view: { items: Item[]; turns: Turn[] }, handler: (m: string, p: unknown) => unknown = () => null) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  store.patch({ connState: "open" });
  const call = (async (m: string, p: unknown) => handler(m, p)) as unknown as Call;
  const v = { thread, turns: view.turns, items: view.items, pendingApprovals: [], pendingQuestions: [], loaded: true };
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><TrajectoryLedger view={v} /></AppContext>));
  return { el, store };
}

const kinds = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".ledger-rows > *")].map((r) => (r.classList.contains("ledger-turn") ? "turn" : r.dataset.kind));

describe("trajectory ledger", () => {
  it("the Chat / Work switch and Work sub-tabs are remembered per thread", async () => {
    function Harness({ id }: { id: string }) {
      const [tab, setTab] = useThreadTab(id);
      return (
        <>
          <ViewSwitch tab={tab} onTab={setTab} />
          {isWorkTab(tab) && <WorkSubbar tab={tab} onTab={setTab} />}
          <span data-testid="tab">{tab}</span>
        </>
      );
    }
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<Harness id="t1" />));
    expect(el.querySelector("[data-testid=tab]")!.textContent).toBe("chat");
    expect(el.querySelector(".work-subbar")).toBeNull();
    await act(async () => [...el.querySelectorAll("button")].find((x) => x.textContent === "Work")!.click());
    expect(el.querySelector("[data-testid=tab]")!.textContent).toBe("subagents");
    expect(el.querySelector(".work-subbar")).not.toBeNull();
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".work-subbar button")].find((x) => x.textContent === "Trajectory")!.click());
    expect(el.querySelector("[data-testid=tab]")!.textContent).toBe("trajectory");
    expect(JSON.parse(localStorage.getItem("apollo.threadTab")!)).toEqual({ t1: "trajectory" });
    await act(async () => root!.render(<Harness id="t2" />));
    expect(el.querySelector("[data-testid=tab]")!.textContent).toBe("chat");
    await act(async () => root!.render(<Harness id="t1" />));
    expect(el.querySelector("[data-testid=tab]")!.textContent).toBe("trajectory");
  });

  it("renders records in order with turn boundaries, steps and cumulative tokens", async () => {
    const { el } = await mount({ items, turns });
    expect(kinds(el)).toEqual(["turn", "user", "request", "tool", "request", "assistant", "turn", "user", "request", "assistant"]);
    const turnRows = [...el.querySelectorAll(".ledger-turn")].map((t) => t.textContent);
    expect(turnRows[0]).toMatch(/^Turn 1 · 10\.0 s · 2 requests · 330 tokens$/);
    expect(turnRows[1]).toMatch(/^Turn 2 /);
    const steps = [...el.querySelectorAll(".ledger-row.step .ledger-step")].map((s) => s.textContent);
    expect(steps).toEqual(["#1", "#2", "#1"]);
    const cum = el.querySelector<HTMLElement>('[data-record="q3"] .ledger-cum')!.textContent;
    expect(cum).toBe("660");
    expect(el.querySelector('[data-record="c1"] .ledger-time')!.textContent).toBe("1.00 s");
  });

  it("the inspector shows a tool's input and output", async () => {
    const { el } = await mount({ items, turns });
    await act(async () => el.querySelector<HTMLButtonElement>('[data-record="c1"]')!.click());
    const panel = el.querySelector(".ledger-inspector")!;
    expect(panel.querySelector("[data-testid=inspector-input]")!.textContent).toContain('"path": "src/a.ts"');
    expect(panel.querySelector("[data-testid=inspector-output]")!.textContent).toBe("file body");
    await act(async () => el.querySelector<HTMLButtonElement>('[data-record="m1"]')!.click());
    expect(el.querySelector("[data-testid=inspector-input]")!.textContent).toBe("read the file");
    expect(el.querySelector(".inspector-attachments")!.textContent).toContain("spec.pdf");
    await act(async () => el.querySelector<HTMLButtonElement>('[data-record="q1"]')!.click());
    expect(el.querySelector(".ledger-inspector")!.textContent).toMatch(/Waiting1\.00 s/);
  });

  it("dragging a range on the overview narrows the ledger; right-click clears it", async () => {
    const { el } = await mount({ items, turns });
    const track = el.querySelector<HTMLElement>("[data-testid=overview-track]")!;
    // Domain is 0 s → 110 s over 1000 px: drag over 95–120 s keeps only the second turn.
    const x = (s: number) => (s / 110) * 1000;
    await act(async () => {
      track.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: x(95) }));
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: x(110) }));
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: x(110) }));
    });
    expect(kinds(el)).toEqual(["turn", "user", "request", "assistant"]);
    await act(async () => track.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(kinds(el)).toHaveLength(10);
  });

  it("records without timing draw no bar; request bars split waiting from streaming", async () => {
    const old: Item[] = [
      { ...b("m1", "u1", 0), kind: "user_message", text: "hi" },
      { ...b("x1", "u1", 1), kind: "assistant_message", text: "hello", complete: true },
      {
        ...b("c9", "u1", 2), kind: "tool_call", toolCallId: "z", name: "bash", title: "$ ls", tier: "exec", status: "completed",
        input: {}, content: [], locations: [], output: "", error: null, startedAt: null, endedAt: null,
      },
    ];
    const { el } = await mount({ items: old, turns: turns.slice(0, 1) });
    expect(el.querySelectorAll(".overview-bar")).toHaveLength(0);
    expect(el.querySelector('[data-record="c9"].overview-bar, [data-record="c9"].overview-mark')).toBeNull();
    expect(el.querySelector('[data-record="x1"].overview-bar')).toBeNull();
    expect(el.querySelector('.ledger-row[data-record="c9"] .ledger-time')!.textContent).toBe("");

    await act(async () => root!.unmount());
    const timed = await mount({ items, turns });
    const bar = timed.el.querySelector<HTMLElement>('.overview-bar[data-record="q1"]')!;
    expect(bar.querySelector<HTMLElement>(".bar-wait")!.style.width).toBe("50%");
    expect(bar.title).toMatch(/first token .* \(\+1\.00 s\)/);
  });

  it("nests a task call's subagent tool calls under it once the child thread loads", async () => {
    const child: Thread = { ...thread, id: "t2", parentThreadId: "t1", lineageKind: "subagent", depth: 1, createdAt: at(2) };
    const task: Item = {
      ...b("k1", "u1", 1), kind: "tool_call", toolCallId: "tk", name: "task", title: "task: look", tier: "read", status: "completed",
      input: { task: "look" }, content: [], locations: [], output: "Subagent thread t2 completed.\n\nfound", error: null, startedAt: at(1), endedAt: at(5),
    };
    const snap: ThreadSnapshot = {
      thread: child, turns: [], pendingApprovals: [], pendingQuestions: [], seq: 1,
      items: [{
        id: "s1", threadId: "t2", turnId: "v1", createdAt: at(2), kind: "tool_call", toolCallId: "s", name: "grep", title: "grep foo", tier: "read",
        status: "completed", input: {}, content: [], locations: [], output: "x", error: null, startedAt: at(2), endedAt: at(3),
      }],
    } as ThreadSnapshot;
    const { el } = await mount({ items: [items[0]!, task], turns }, (m) => (m === "thread/get" ? snap : null));
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(kinds(el)).toEqual(["turn", "user", "tool", "subtool"]);
    expect(el.querySelector(".ledger-row.nested .ledger-title")!.textContent).toBe("grep foo");
  });

  it("projection never estimates: an unfinished request has no end and no tokens", () => {
    const live: Item = { ...b("q9", "u1", 0), kind: "model_request", model: "m", thinking: null, startedAt: at(0), firstTokenAt: null, endedAt: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCalls: 0, error: null };
    const [g] = project({ items: [live], turns: [{ ...turns[0]!, status: "running", endedAt: null }], live: true });
    expect(g!.records[0]).toMatchObject({ kind: "request", end: null, running: true, inputTokens: null, cumulative: 0 });
  });
});
