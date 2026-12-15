// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, Thread, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, type ThreadView } from "../client/store";
import { AppContext } from "../context";
import { Trajectory } from "../views/Trajectory";
import { completedResponseTimes, messageDate, responseDuration } from "../views/messageTiming";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 2000 });
});
afterAll(() => sizeProps.forEach((p, i) => original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]!) : Reflect.deleteProperty(HTMLElement.prototype, p)));
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 2, 12, 0, seconds)).toISOString();
const base = { threadId: "chat", turnId: "turn", createdAt: at(0) };
const prompt: Item = { ...base, id: "prompt", kind: "user_message", text: "Read the file" };
const narration: Item = { ...base, id: "narration", kind: "assistant_message", text: "I will read it.", complete: true };
const tool: Item = {
  ...base, id: "tool", kind: "tool_call", toolCallId: "call", name: "read_file", title: "Read file", tier: "read", status: "completed",
  input: {}, content: [], locations: [], output: null, error: null, startedAt: at(3), endedAt: at(5),
};
const answer: Item = { ...base, createdAt: at(65), id: "answer", kind: "assistant_message", text: "Here is the answer.", complete: true };
const notice: Item = { ...base, id: "note", kind: "notice", level: "info", text: "Usage recorded" };
const turn: Turn = { id: "turn", threadId: "chat", index: 0, status: "completed", startedAt: at(0), endedAt: at(75), error: null };
const thread: Thread = {
  id: "chat", title: "Chat", projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal", autonomy: "low",
  status: "idle", createdAt: at(0), updatedAt: at(75), usage: null,
};
const items = [prompt, narration, tool, answer, notice];

describe("recorded message timing", () => {
  it("assigns whole-turn elapsed only to the final assistant, ignoring trailing notices", () => {
    expect([...completedResponseTimes(items, [turn])]).toEqual([["answer", 75_000]]);
    expect(completedResponseTimes([prompt, narration, tool], [turn]).size).toBe(0);
    expect(completedResponseTimes(items, []).size).toBe(0);
  });

  it.each(["running", "aborted", "error"] as const)("never completes a %s turn, even when narration is complete", (status) => {
    expect(completedResponseTimes(items, [{ ...turn, status }]).size).toBe(0);
  });

  it("requires final text to be complete and valid ordered turn clocks", () => {
    expect(completedResponseTimes([...items.slice(0, 3), { ...answer, complete: false } as Item], [turn]).size).toBe(0);
    expect(completedResponseTimes([...items.slice(0, 3), { ...answer, text: "" } as Item], [turn]).size).toBe(0);
    for (const clocks of [{ endedAt: null }, { startedAt: "" }, { endedAt: "invalid" }, { endedAt: at(-1) }]) {
      expect(completedResponseTimes(items, [{ ...turn, ...clocks }]).size).toBe(0);
    }
    expect(completedResponseTimes(items, [{ ...turn, endedAt: turn.startedAt }]).get("answer")).toBe(0);
  });

  it("rejects absent/unparseable clocks and preserves explicit timezone instants", () => {
    for (const value of [undefined, null, "", "now", "2026-01-02", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z"]) expect(messageDate(value)).toBeNull();
    expect(messageDate("2026-01-02T14:00:00+02:00")?.toISOString()).toBe(at(0));
    expect(responseDuration(75_000)).toBe("1m 15s");
    expect(responseDuration(3_661_000)).toBe("1h 1m 1s");
    expect(responseDuration(750)).toBe("<1s");
    expect(responseDuration(0)).toBe("0s");
  });

  it("renders visible local timestamps on user, narration and answer, with full-date tooltips; updates completion without remount", async () => {
    const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
    const store = new Store();
    const call = (async () => null) as unknown as Call;
    const render = async (current: Turn) => {
      const view: ThreadView = { thread, items, turns: [current], pendingApprovals: [], pendingQuestions: [], loaded: true };
      await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><Trajectory items={items} density="normal" view={view} /></AppContext>));
    };
    await render({ ...turn, status: "running", endedAt: null });
    const times = [...el.querySelectorAll("time")];
    expect(times).toHaveLength(3);
    expect(times[0]!.textContent).toBe(new Date(at(0)).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
    expect(times[0]!.getAttribute("datetime")).toBe(at(0));
    expect(times[0]!.title).toBe(new Date(at(0)).toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" }));
    expect(el.querySelector(".response-duration")).toBeNull();
    await render(turn);
    expect(el.querySelectorAll(".response-duration")).toHaveLength(1);
    expect(el.querySelector(".response-duration")!.closest(".msg")!.textContent).toContain("Here is the answer.");
    expect(el.querySelector(".response-duration")!.textContent).toBe("Responded in 1m 15s");
  });

  it("omits missing/invalid message dates rather than borrowing turn time", async () => {
    const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
    const invalid: Item[] = [{ ...prompt, createdAt: "" }, { ...answer, createdAt: "invalid" }];
    const view: ThreadView = { thread, items: invalid, turns: [turn], pendingApprovals: [], pendingQuestions: [], loaded: true };
    await act(async () => root!.render(<AppContext value={{ call: (async () => null) as unknown as Call, store: new Store(), openSettings: () => {} }}><Trajectory items={invalid} density="normal" view={view} /></AppContext>));
    expect(el.querySelector("time")).toBeNull();
    expect(el.querySelector(".response-duration")!.textContent).toBe("Responded in 1m 15s");
  });
});
