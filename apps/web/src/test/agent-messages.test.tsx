// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, QueuedMessage, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { Trajectory } from "../views/Trajectory";
import { agentEntry, agentLabel } from "../views/agentEntry";
import { transcriptMarkdown } from "../views/slash";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => { for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 }); });
afterAll(() => { sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p))); });

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const at = "2026-01-01T00:00:00.000Z";
const base = { threadId: "t1", turnId: "u1", createdAt: at };
const CHILD = "0ff9aa87-568b-4474-a3f8-188351fc64f4";
const header = (title: string, id: string, hop = 1) =>
  `[Message from Apollo chat "${title}" (${id}), hop ${hop}. Not typed by the owner; reply with chat_send to ${id} if a reply is needed.]`;
const sent = `${header("Device context and native command routing", "efef5f90-3d26-46af-a1d8-091ae9cfdf4e")}\n\nNone of your regions overlap mine.\n\nIn agent.ts I won't touch start or steer.`;
const relayed = `${header("Scout", CHILD)}\n\nAgent "Scout" (${CHILD}) finished. This is its result, not a new user instruction.\n\n**Build is green.** All 482 tests pass.`;
const receipt = `Detached task 242aa9d3-8b53-4e30-babf-3f4e4b36d41f completed. This is a tool result, not a new user instruction.\nAgent thread ${CHILD} completed.\nRole: builder (named in the task call); all tools; requests 126/160.\n\nBoth videos are finished.`;
const thread = (id: string, title: string, extra: Partial<Thread> = {}): Thread =>
  ({ id, title, projectRoot: null, projectLabel: null, connectionId: "local", model: "x/y", mode: "normal", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null, ...extra });

async function mount(node: ReactNode, opts: { threads?: Thread[]; openThread?: (id: string) => void; handler?: (m: string, p: unknown) => unknown } = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => { calls.push({ method, params }); return opts.handler?.(method, params) ?? { ok: true }; }) as unknown as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  let seq = 0;
  for (const t of opts.threads ?? []) store.apply({ seq: ++seq, threadId: t.id, at, event: { type: "thread/created", thread: t } });
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, openThread: opts.openThread }}>{node}</AppContext>));
  return { el, calls };
}
const click = (el: Element | null) => act(async () => (el as HTMLElement).click());

describe("agent messages in the transcript", () => {
  it("shows a chat_send message as one collapsed agent line, never an owner bubble, and opens to the full text", async () => {
    const items: Item[] = [{ ...base, id: "m1", kind: "user_message", text: sent, source: "chat_send", steered: true }];
    const { el } = await mount(<Trajectory items={items} density="normal" />);
    expect(el.querySelector(".msg.user")).toBeNull();
    const line = el.querySelector(".agent-msg .tool-line")!;
    expect(line.textContent).toBe("Message from Device context and native command routing");
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".agent-msg .tool-body")).toBeNull();
    expect(el.querySelector(".agent-msg-preview")!.textContent).toBe("None of your regions overlap mine.");
    // The routing scaffolding is out of the default view.
    expect(el.textContent).not.toMatch(/efef5f90|hop 1|Not typed by the owner|reply with chat_send/);

    await click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    const body = el.querySelector(".agent-msg .tool-body")!;
    expect(body.textContent).toContain("In agent.ts I won't touch start or steer.");
    expect(body.querySelector(".agent-msg-routing pre")!.textContent).toContain("hop 1. Not typed by the owner");
    expect(el.querySelector('button[aria-label="Copy full message"]')).not.toBeNull();
    expect(el.querySelector(".msg-actions [aria-label='Edit message']")).toBeNull();
  });

  it("labels a relayed result by the agent that finished and links to it when the agent is known", async () => {
    const opened: string[] = [];
    const items: Item[] = [{ ...base, id: "m2", kind: "user_message", text: relayed, source: "chat_send" }];
    const { el } = await mount(<Trajectory items={items} density="normal" />, { threads: [thread(CHILD, "Scout", { parentThreadId: "t1", lineageKind: "subagent" })], openThread: (id) => opened.push(id) });
    expect(el.querySelector(".agent-msg .tool-title")!.textContent).toBe("Scout finished");
    expect(el.querySelector(".agent-msg-preview")!.textContent).toBe("Build is green. All 482 tests pass.");
    expect(el.textContent).not.toContain("This is its result");
    await click(el.querySelector(".agent-msg .tool-line"));
    await click([...el.querySelectorAll(".agent-msg-actions button")].find((b) => b.textContent === "Open agent")!);
    expect(opened).toEqual([CHILD]);
  });

  it("shows a detached task's delivered result as an agent entry named from its thread", async () => {
    const items: Item[] = [{ ...base, id: "n1", kind: "notice", level: "info", text: receipt, context: { source: "owner-job", speaker: "tool" } }];
    const { el } = await mount(<Trajectory items={items} density="normal" />, { threads: [thread(CHILD, "Windows videos", { parentThreadId: "t1", lineageKind: "subagent" })] });
    expect(el.querySelector(".event-note.imported")).toBeNull();
    expect(el.querySelector(".agent-msg .tool-title")!.textContent).toBe("Windows videos finished");
    expect(el.querySelector(".agent-msg-preview")!.textContent).toBe("Both videos are finished.");
    expect(el.textContent).not.toContain("242aa9d3");
    await click(el.querySelector(".agent-msg .tool-line"));
    expect(el.querySelector(".agent-msg-routing pre")!.textContent).toContain("Role: builder");
  });

  it("falls back to a plain label when the agent is unknown and keeps the full text available", async () => {
    const items: Item[] = [{ ...base, id: "n2", kind: "notice", level: "info", text: receipt, context: { source: "owner-job", speaker: "tool" } }];
    const { el } = await mount(<Trajectory items={items} density="normal" />);
    expect(el.querySelector(".agent-msg .tool-title")!.textContent).toBe("Agent finished");
    expect(el.querySelector(".agent-msg-actions")).toBeNull();
  });

  it("leaves an owner's own message alone even when it quotes the agent header", async () => {
    const items: Item[] = [{ ...base, id: "o1", kind: "user_message", text: sent }];
    const { el } = await mount(<Trajectory items={items} density="normal" />);
    expect(el.querySelector(".agent-msg")).toBeNull();
    expect(el.querySelector(".msg.user .bubble")!.textContent).toBe(sent);
  });

  it("does not offer Retry as the owner for a failed turn an agent message opened", async () => {
    const failedTurn = (opener: Item) => {
      const items: Item[] = [opener, { ...base, id: "e1", kind: "notice", level: "error", text: "Provider error: boom" }];
      const view = { thread: thread("t1", "Work"), items, turns: [{ id: "u1", threadId: "t1", index: 0, status: "error" as const, startedAt: at, endedAt: at, error: "boom" }], pendingApprovals: [], pendingQuestions: [], loaded: true };
      return <Trajectory items={items} density="normal" view={view} />;
    };
    const retry = (el: HTMLElement) => [...el.querySelectorAll(".run-error-actions button")].some((b) => b.textContent === "Retry");
    const owner = await mount(failedTurn({ ...base, id: "m0", kind: "user_message", text: "do it" }));
    expect(retry(owner.el)).toBe(true);
    act(() => root?.unmount()); document.body.innerHTML = "";
    const agent = await mount(failedTurn({ ...base, id: "m1", kind: "user_message", text: sent, source: "chat_send" }));
    expect(agent.el.querySelector(".run-error")).not.toBeNull();
    expect(retry(agent.el)).toBe(false);
  });
});

describe("agent messages in the queue", () => {
  const busy = thread("t1", "Work", { status: "running" });
  const q = (id: string, text: string, source?: string): QueuedMessage => ({ id, text, createdAt: at, ...(source ? { source } : {}) });

  it("shows a waiting agent message without Steer or Edit, and an empty box never steers it", async () => {
    const { el, calls } = await mount(<Composer thread={{ ...busy, queue: [q("a1", relayed, "chat_send")] }} />);
    const chip = el.querySelector(".queue-chip.agent")!;
    expect(chip.textContent).toContain("Scout finished");
    expect(chip.textContent).not.toContain(CHILD);
    expect(chip.querySelector(".queue-chip-steer")).toBeNull();
    expect(chip.querySelector("button.queue-chip-text")).toBeNull();
    // Nothing of the owner's to send: only Stop shows in the round button's place.
    expect(el.querySelector('button[aria-label="Send into the running turn"]')).toBeNull();
    expect(el.querySelector('.dk-right button[aria-label="Stop"]')).not.toBeNull();
    await act(async () => el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(calls.filter((c) => c.method === "thread/queue/steer")).toEqual([]);
  });

  it("keeps Send now for the owner's own queued message next to an agent one", async () => {
    const { el } = await mount(<Composer thread={{ ...busy, queue: [q("a1", sent, "chat_send"), q("o1", "run the tests")] }} />);
    expect(el.querySelector('button[aria-label="Send now: run the tests"]')).not.toBeNull();
    expect(el.querySelectorAll(".queue-chip-steer")).toHaveLength(1);
  });
});

describe("agent entry parsing", () => {
  it("splits routing from the body only for the exact system formats", () => {
    const e = agentEntry({ ...base, id: "x", kind: "user_message", text: sent, source: "chat_send" });
    expect([e.kind, e.sender, e.threadId, e.hop]).toEqual(["message", "Device context and native command routing", "efef5f90-3d26-46af-a1d8-091ae9cfdf4e", 1]);
    expect(e.body.startsWith("None of your regions")).toBe(true);
    const odd = agentEntry({ ...base, id: "y", kind: "user_message", text: "[Message from somewhere] hi", source: "chat_send" });
    expect([agentLabel(odd), odd.body, odd.routing]).toEqual(["Agent message", "[Message from somewhere] hi", []]);
    const stopped = agentEntry({ ...base, id: "z", kind: "user_message", text: relayed.replace(") finished.", ") error."), source: "chat_send" });
    expect(agentLabel(stopped)).toBe("Scout stopped with an error");
  });

  it("labels agent messages in a copied transcript instead of calling them the user", () => {
    const md = transcriptMarkdown("Work", [
      { ...base, id: "o", kind: "user_message", text: "hello" },
      { ...base, id: "a", kind: "user_message", text: relayed, source: "chat_send" },
    ]);
    expect(md).toContain("## User\n\nhello");
    expect(md).toContain("## Scout finished (agent, not the owner)");
    expect(md).toContain("Build is green.");
  });
});
