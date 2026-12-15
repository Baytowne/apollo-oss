// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Item, ApolloEvent, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { MAX_ATTACHMENT_BYTES } from "../views/attachments";
import { Trajectory, type Density } from "../views/Trajectory";
import { LiveStatus } from "../views/desk/Transcript";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout; give the virtualizer a viewport so it renders rows (virtual-core 3.19 reads client sizes).
const sizeProps = ["offsetHeight", "offsetWidth", "clientHeight", "clientWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 });
});
afterAll(() => {
  sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const base = { threadId: "t1", turnId: "u1", createdAt: "2026-01-01T00:00:00.000Z" };
const items: Item[] = [
  { ...base, id: "m1", kind: "user_message", text: "list files", attachments: [{ id: "a1", name: "spec.pdf", mimeType: "application/pdf", size: 10 }] },
  { ...base, id: "r1", kind: "reasoning", text: "I should run ls", complete: true },
  {
    ...base, id: "c1", kind: "tool_call", toolCallId: "tc1", name: "read", title: "read src/a.ts", tier: "read", status: "completed",
    input: { path: "src/a.ts" }, content: [], locations: [], output: "file body", error: null, startedAt: null, endedAt: null,
  },
  {
    ...base, id: "p1", kind: "approval_request", requestId: "rq1", toolCallId: "tc2", toolName: "bash", tier: "exec", title: "rm build",
    content: [{ type: "terminal", command: "rm -r build", output: "", exitCode: null }], decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
  { ...base, id: "a2", kind: "assistant_message", text: "Done.", complete: true },
];

function fakeCall(handler: (method: string, params: unknown) => unknown = () => ({ ok: true })) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return handler(method, params);
  }) as unknown as Call;
  return { calls, call };
}

async function mount(node: ReactNode, call: Call) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{n}</AppContext>));
  await render(node);
  return { el, render, store };
}

describe("trajectory density", () => {
  const view = (density: Density) => <Trajectory items={items} density={density} />;

  it("normal hides reasoning and folds tools into the turn's summary line, keeping attachments", async () => {
    const { el } = await mount(view("normal"), fakeCall().call);
    expect(el.querySelector(".reasoning")).toBeNull();
    expect(el.querySelector(".dk-sum")!.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".tool-line")).toBeNull();
    expect(el.querySelector(".tool-body")).toBeNull();
    expect(el.querySelector(".msg-attachments")!.textContent).toContain("spec.pdf");
  });

  it("thinking opens reasoning by itself and keeps tools folded", async () => {
    const { el } = await mount(view("thinking"), fakeCall().call);
    expect(el.querySelector(".reasoning-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("I should run ls");
    expect(el.querySelector(".dk-sum")!.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".tool-body")).toBeNull();
    await act(async () => el.querySelector<HTMLButtonElement>(".reasoning-toggle")!.click());
    expect(el.querySelector(".reasoning-text")).toBeNull();
  });

  it("verbose expands tool content, and switching density resets per-card toggles", async () => {
    const { el, render } = await mount(view("verbose"), fakeCall().call);
    expect(el.querySelector(".reasoning-text")).not.toBeNull();
    expect(el.querySelector(".tool-body")!.textContent).toContain("file body");
    await act(async () => el.querySelector<HTMLButtonElement>(".tool-line")!.click());
    expect(el.querySelector(".tool-body")).toBeNull();
    await render(view("normal"));
    expect(el.querySelector(".tool-body")).toBeNull();
    // Normal: the summary line opens to the card, and a call row opens that call's card in full.
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-sum")!.click());
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-tool")!.click());
    expect(el.querySelector(".tool-body")).not.toBeNull();
    await render(view("verbose"));
    expect(el.querySelector(".tool-line")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("lets the reader scroll up during streaming and after completion", async () => {
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: scrollTo });
    try {
      const { el, render } = await mount(view("normal"), fakeCall().call);
      const scroller = el.querySelector<HTMLDivElement>(".trajectory")!;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 4000 });
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
      scroller.scrollTop = 3200;
      await act(async () => scroller.dispatchEvent(new Event("scroll", { bubbles: true })));
      scrollTo.mockClear();

      await act(async () => {
        scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -80 }));
        scroller.scrollTop = 3100;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(el.querySelector(".jump-latest")).not.toBeNull();
      const answer = items.at(-1)!;
      expect(answer.kind).toBe("assistant_message");
      if (answer.kind !== "assistant_message") return;
      await render(<Trajectory items={[...items.slice(0, -1), { ...answer, text: "A longer streaming response", complete: false }]} density="normal" />);
      await render(<Trajectory items={[...items.slice(0, -1), { ...answer, text: "A longer streaming response.", complete: true }]} density="normal" />);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(el.querySelector(".jump-latest")).not.toBeNull();

      await act(async () => {
        scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 80 }));
        scroller.scrollTop = 3200;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(el.querySelector(".jump-latest")).toBeNull();
      await render(<Trajectory items={[...items.slice(0, -1), { ...answer, text: "A longer streaming response. Done.", complete: true }]} density="normal" />);
      expect(scrollTo).toHaveBeenCalled();
    } finally {
      if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    }
  });

  it("offers jump-to-latest only when scrolled away from the tail", async () => {
    const { el } = await mount(view("normal"), fakeCall().call);
    const scroller = el.querySelector<HTMLDivElement>(".trajectory")!;
    expect(el.querySelector(".jump-latest")).toBeNull();
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 4000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    const jump = el.querySelector<HTMLButtonElement>(".jump-latest")!;
    expect(jump).not.toBeNull();
    await act(async () => jump.click());
    expect(el.querySelector(".jump-latest")).toBeNull();
  });
});

describe("composer attachments", () => {
  const thread: Thread = {
    id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local",
    model: "litellm/test", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
  };
  const tick = async () => {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 5);
        await promise;
      });
    }
  };
  const pick = async (el: HTMLElement, files: File[]) => {
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await tick();
  };
  const type = async (el: HTMLElement, value: string) => {
    const area = el.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const sendButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
  const put = (p: unknown) => {
    const { name, mimeType } = p as { name: string; mimeType: string };
    return { id: `att-${name}`, name, mimeType, size: 5 };
  };
  const surface = (el: HTMLElement) => el.querySelector<HTMLElement>(".composer-surface")!;
  /** jsdom has no DataTransfer; React copies `clipboardData`/`dataTransfer` straight off the native event. */
  const fire = async (target: HTMLElement, type: string, data: Record<string, unknown>) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, type === "paste" ? "clipboardData" : "dataTransfer", { value: data });
    await act(async () => target.dispatchEvent(ev));
    await tick();
    return ev;
  };

  it("uploads picked files and forwards their ids with the prompt", async () => {
    const { calls, call } = fakeCall((m, p) => (m === "attachment/put" ? put(p) : { turnId: "turn" }));
    const { el } = await mount(<Composer thread={thread} />, call);
    await pick(el, [new File(["hello"], "notes.txt", { type: "text/plain" }), new File(["x"], "drop.txt", { type: "text/plain" })]);
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual({ method: "attachment/put", params: { name: "notes.txt", mimeType: "text/plain", dataBase64: "aGVsbG8=" } });
    expect(calls).toContainEqual({ method: "attachment/put", params: { name: "drop.txt", mimeType: "text/plain", dataBase64: "eA==" } });
    expect(el.querySelectorAll(".attachment-chip")).toHaveLength(2);
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Remove drop.txt"]')!.click());
    await type(el, "summarise this");
    await act(async () => sendButton(el).click());
    expect(calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "summarise this", attachmentIds: ["att-notes.txt"] } });
    expect(el.querySelector(".attachment-chip")).toBeNull();
  });

  it("rejects oversized files without uploading and keeps send id-free", async () => {
    const { calls, call } = fakeCall(() => ({ turnId: "turn" }));
    const { el } = await mount(<Composer thread={thread} />, call);
    const big = new File(["x"], "huge.bin");
    Object.defineProperty(big, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    await pick(el, [big]);
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("limited to 10 MB");
    expect(el.querySelector(".attachment-chip")).toBeNull();
    await type(el, "hi");
    await act(async () => sendButton(el).click());
    expect(calls).toEqual([{ method: "thread/prompt", params: { threadId: "t1", text: "hi" } }]);
  });

  it("shows an upload failure and drops the chip", async () => {
    const { call } = fakeCall((m) => {
      if (m === "attachment/put") throw new Error("too large for core");
      return { turnId: "turn" };
    });
    const { el } = await mount(<Composer thread={thread} />, call);
    await pick(el, [new File(["hello"], "notes.txt", { type: "text/plain" })]);
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("notes.txt");
    expect(el.querySelector(".attachment-chip")).toBeNull();
  });

  it("attaches pasted images and files dropped onto the composer, leaving text pastes alone", async () => {
    const { calls, call } = fakeCall((m, p) => (m === "attachment/put" ? put(p) : { turnId: "turn" }));
    const { el } = await mount(<Composer thread={thread} />, call);
    const area = el.querySelector("textarea")!;
    const textPaste = await fire(area, "paste", { types: ["text/plain", "Files"], files: [new File(["x"], "cells.png", { type: "image/png" })] });
    expect(textPaste.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
    const imagePaste = await fire(area, "paste", { types: ["Files"], files: [new File(["png"], "image.png", { type: "image/png" })] });
    expect(imagePaste.defaultPrevented).toBe(true);
    await fire(surface(el), "dragover", { types: ["Files"], files: [], dropEffect: "none" });
    expect(surface(el).classList.contains("dropping")).toBe(true);
    await fire(surface(el), "drop", { types: ["Files"], files: [new File(["a,b"], "data.csv", { type: "application/vnd.ms-excel" })] });
    expect(surface(el).classList.contains("dropping")).toBe(false);
    expect(calls).toEqual([
      { method: "attachment/put", params: { name: "image.png", mimeType: "image/png", dataBase64: "cG5n" } },
      { method: "attachment/put", params: { name: "data.csv", mimeType: "text/csv", dataBase64: "YSxi" } },
    ]);
    expect(document.activeElement).toBe(area);
    await type(el, "look");
    await act(async () => sendButton(el).click());
    expect(calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "look", attachmentIds: ["att-image.png", "att-data.csv"] } });
  });

  it("rejects disallowed types and more than ten files without uploading them", async () => {
    const { calls, call } = fakeCall((m, p) => (m === "attachment/put" ? put(p) : { turnId: "turn" }));
    const { el } = await mount(<Composer thread={thread} />, call);
    await pick(el, [new File(["%PDF"], "spec.pdf", { type: "application/pdf" })]);
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("spec.pdf");
    expect(calls).toEqual([]);
    await pick(el, Array.from({ length: 11 }, (_, i) => new File([String(i)], `n${i}.md`)));
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("1 not added");
    expect(calls.map((c) => c.params)).toEqual(Array.from({ length: 10 }, () => expect.objectContaining({ mimeType: "text/markdown" })));
    expect(el.querySelectorAll(".attachment-chip")).toHaveLength(10);
  });

  it("blocks send while uploading and restores draft and chips when the prompt fails, without re-uploading", async () => {
    let release = () => {};
    let fail = true;
    const { calls, call } = fakeCall(async (m, p) => {
      if (m === "attachment/put") {
        const { promise, resolve } = Promise.withResolvers<void>();
        release = resolve;
        await promise;
        return put(p);
      }
      if (fail) throw new Error("core offline");
      return { turnId: "turn" };
    });
    const { el } = await mount(<Composer thread={thread} />, call);
    await pick(el, [new File(["hello"], "notes.txt", { type: "text/plain" })]);
    await type(el, "summarise");
    expect(sendButton(el).disabled).toBe(true);
    await act(async () => release());
    await tick();
    await act(async () => sendButton(el).click());
    await tick();
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("core offline");
    expect(el.querySelector("textarea")!.value).toBe("summarise");
    expect(el.querySelectorAll(".attachment-chip")).toHaveLength(1);
    fail = false;
    await act(async () => sendButton(el).click());
    await tick();
    expect(calls.map((c) => c.method)).toEqual(["attachment/put", "thread/prompt", "thread/prompt"]);
    expect(calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "summarise", attachmentIds: ["att-notes.txt"] } });
  });

  it("Ctrl+Enter queues on a running turn and keeps both drafts when queueing fails; Stop stays while the run is active", async () => {
    const steers: PromiseWithResolvers<unknown>[] = [];
    const { calls, call } = fakeCall((m, p) => {
      if (m === "attachment/put") return put(p);
      if (m !== "thread/queue/add") return { ok: true };
      steers.push(Promise.withResolvers<unknown>());
      return steers.at(-1)!.promise;
    });
    const { el, render } = await mount(<Composer thread={{ ...thread, status: "running" }} />, call);
    const area = el.querySelector("textarea")!;
    expect(el.querySelector(".composer-status")!.textContent).toBe("Working…");
    expect(el.querySelector('button[aria-label="Send"]')).toBeNull();
    expect(el.querySelector('button[aria-label="Send into the running turn"]')).toBeNull();
    const abort = el.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!;
    expect(abort).toBe(el.querySelector(".dk-right .stop-button"));
    await act(async () => abort.click());
    expect(calls.at(-1)).toEqual({ method: "thread/abort", params: { threadId: "t1", pressedAt: expect.any(String) } });
    await pick(el, [new File(["hello"], "notes.txt", { type: "text/plain" })]);
    await type(el, "use the staging config");
    expect(el.querySelector<HTMLButtonElement>('button[aria-label="Send into the running turn"]')!.disabled).toBe(false);
    expect(el.querySelector('button[aria-label="Stop"]')).not.toBeNull();
    await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
    expect(calls.at(-1)).toEqual({ method: "thread/queue/add", params: { threadId: "t1", text: "use the staging config", attachmentIds: ["att-notes.txt"] } });
    expect(area.value).toBe("");
    // A second message typed while the first is in flight survives that one failing.
    await type(el, "and skip the slow tests");
    await act(async () => steers[0]!.reject(new Error("The turn already finished.")));
    await tick();
    expect(area.value).toBe("use the staging config\n\nand skip the slow tests");
    expect(el.querySelectorAll(".attachment-chip")).toHaveLength(1);
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("Not queued: The turn already finished. Your message is back in the composer.");

    expect(el.querySelector('button[aria-label="Stop"]')).not.toBeNull();

    // Once the turn ends, the same slot starts the next turn with the kept draft.
    await render(<Composer thread={thread} />);
    expect(el.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(el.querySelector(".run-status")).toBeNull();
    await act(async () => sendButton(el).click());
    expect(calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "t1", text: "use the staging config\n\nand skip the slow tests", attachmentIds: ["att-notes.txt"] } });
  });

  it("names the running turn's current step on the status line, then the approval it waits on", async () => {
    const running: Thread = { ...thread, status: "running" };
    const { el, render, store } = await mount(<LiveStatus threadId="t1" />, fakeCall().call);
    await act(async () => store.setThreads([running]));
    await render(<LiveStatus threadId="t1" />);
    const label = () => el.querySelector(".dk-status > span:nth-child(2)")!.textContent;
    expect(label()).toBe("Working");
    const startedAt = new Date(Date.now() - 75_000).toISOString();
    const current = { ...base, turnId: "u2" };
    let seq = 0;
    const emit = (event: ApolloEvent) => act(async () => void store.apply({ seq: ++seq, threadId: "t1", at: startedAt, event }));
    // A tool an earlier turn never finished is history, not what this run is doing.
    await emit({
      type: "item/started",
      item: { ...base, id: "c0", kind: "tool_call", toolCallId: "tc0", name: "bash", title: "old build", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: null, endedAt: null },
    });
    await emit({ type: "turn/started", turn: { id: "u2", threadId: "t1", index: 1, status: "running", startedAt, endedAt: null, error: null } });
    await emit({ type: "item/started", item: { ...current, id: "r2", kind: "reasoning", text: "", complete: false } });
    expect(label()).toBe("Thinking");
    await emit({
      type: "item/started",
      item: { ...current, id: "c2", kind: "tool_call", toolCallId: "tc2", name: "bash", title: "npm test", tier: "exec", status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt, endedAt: null },
    });
    expect(label()).toBe("Running command");
    expect(el.querySelector(".dk-st-time")!.textContent).toMatch(/^1m 1\ds$/);
    // The chevron opens the running call.
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-status")!.click());
    expect(el.querySelector(".dk-tool-card .tool-card")).not.toBeNull();
    await emit({
      type: "approval/requested",
      request: { ...current, id: "p2", kind: "approval_request", requestId: "rq2", toolCallId: "tc3", toolName: "bash", tier: "exec", title: "rm -r build", content: [], decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(label()).toBe("Waiting for your approval");
  });

});

describe("thinking view keeps working steps folded", () => {
  const tool = (id: string, status: "in_progress" | "completed"): Item => ({
    ...base, id, kind: "tool_call", toolCallId: `t${id}`, name: "bash", title: `bash ${id}`, tier: "exec", status,
    input: { cmd: "ls" }, content: [], locations: [], output: "out", error: null, startedAt: null, endedAt: null,
  });
  const fence = (text: string) => `Here:\n\n\`\`\`ts\n${text}\n\`\`\``;
  const turn: Item[] = [
    { ...base, id: "m1", kind: "user_message", text: "go" },
    { ...base, id: "s1", kind: "assistant_message", text: fence("const step = 1;"), complete: true },
    tool("c1", "completed"),
    { ...base, id: "f1", kind: "assistant_message", text: fence("const result = 2;"), complete: true },
    tool("c2", "in_progress"),
  ];

  it("keeps running tools collapsed in thinking and normal until explicitly opened", async () => {
    const running: Item[] = [turn[0]!, tool("c2", "in_progress")];
    const { el, render } = await mount(<Trajectory items={running} density="thinking" />, fakeCall().call);
    expect(el.querySelector(".tool-body")).toBeNull();
    expect(el.querySelector(".dk-sum")!.getAttribute("aria-expanded")).toBe("false");
    await render(<Trajectory items={running} density="normal" />);
    expect(el.querySelector(".tool-body")).toBeNull();
    expect(el.querySelector(".dk-sum")!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-sum")!.click());
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-tool")!.click());
    expect(el.querySelector(".tool-body")).not.toBeNull();
  });

  it("folds code in a working step, keeps the turn's last reply open, and opens on click", async () => {
    const final: Item[] = turn.slice(0, 4); // the reply after the tool is the turn's result
    const { el, render } = await mount(<Trajectory items={final} density="thinking" />, fakeCall().call);
    const blocks = () => [...el.querySelectorAll<HTMLElement>(".code-block")];
    expect(blocks().map((b) => b.querySelector("pre")?.textContent ?? null)).toEqual([null, "const result = 2;"]);
    expect(blocks()[0]!.textContent).toContain("ts · 1 line");
    await act(async () => blocks()[0]!.querySelector<HTMLButtonElement>(".code-toggle")!.click());
    expect(blocks()[0]!.querySelector("pre")!.textContent).toBe("const step = 1;");
    // A later tool in the same turn makes the second reply a working step too.
    await render(<Trajectory items={turn} density="thinking" />);
    expect(blocks()[1]!.querySelector("pre")).toBeNull();
    // Normal and verbose never fold code.
    await render(<Trajectory items={turn} density="verbose" />);
    expect(blocks().every((b) => b.querySelector("pre"))).toBe(true);
  });
});

describe("thinking view shows reasoning in full", () => {
  const reasoning = (id: string, text: string, complete = true, turnId = "u1"): Item => ({ ...base, turnId, id, kind: "reasoning", text, complete });
  const prompt: Item = { ...base, id: "m1", kind: "user_message", text: "go" };
  const answer: Item = { ...base, id: "a1", kind: "assistant_message", text: "Done.", complete: true };
  const call: Item = {
    ...base, id: "c1", kind: "tool_call", toolCallId: "tc1", name: "bash", title: "npm test", tier: "exec", status: "completed",
    input: { cmd: "npm test" }, content: [], locations: [], output: "ok", error: null, startedAt: null, endedAt: null,
  };
  const toggle = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".reasoning-toggle")!;

  it("opens when switching from Normal and resets a collapse when the density changes", async () => {
    const list = [prompt, reasoning("r1", "check the config"), answer];
    const { el, render } = await mount(<Trajectory items={list} density="normal" />, fakeCall().call);
    expect(el.querySelector(".reasoning")).toBeNull();
    await render(<Trajectory items={list} density="thinking" />);
    expect(toggle(el).getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("check the config");
    await act(async () => toggle(el).click());
    expect(el.querySelector(".reasoning-text")).toBeNull();
    await render(<Trajectory items={list} density="verbose" />);
    expect(el.querySelector(".reasoning-text")).not.toBeNull();
    await render(<Trajectory items={list} density="thinking" />);
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("check the config");
  });

  it("shows long reasoning whole, with no preview cut or show-more control", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `step ${i + 1}: ${"x".repeat(120)}`).join("\n");
    expect(long.length).toBeGreaterThan(4000);
    for (const density of ["thinking", "verbose"] as const) {
      const { el } = await mount(<Trajectory items={[prompt, reasoning("r1", long), answer]} density={density} />, fakeCall().call);
      expect(el.querySelector(".reasoning-text")!.textContent).toBe(long);
      expect(el.querySelector(".reasoning .text-button")).toBeNull();
      expect(el.textContent).not.toMatch(/Show full output|Show more/);
      act(() => root?.unmount());
      root = null;
      document.body.innerHTML = "";
    }
  });

  it("streams into the open block and keeps a reader's collapse while it streams", async () => {
    const { el, render } = await mount(<Trajectory items={[prompt, reasoning("r1", "", false)]} density="thinking" />, fakeCall().call);
    expect(toggle(el).textContent).toBe("Thinking…");
    expect(toggle(el).getAttribute("aria-expanded")).toBe("true");
    await render(<Trajectory items={[prompt, reasoning("r1", "first line", false)]} density="thinking" />);
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("first line");
    await render(<Trajectory items={[prompt, reasoning("r1", "first line\nsecond line", true)]} density="thinking" />);
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("first line\nsecond line");
    expect(toggle(el).textContent).toBe("Thinking");

    await render(<Trajectory items={[prompt, reasoning("r1", "first line\nsecond line"), reasoning("r2", "", false)]} density="thinking" />);
    const second = () => el.querySelectorAll<HTMLButtonElement>(".reasoning-toggle")[1]!;
    await act(async () => second().click());
    await render(<Trajectory items={[prompt, reasoning("r1", "first line\nsecond line"), reasoning("r2", "more thought", false)]} density="thinking" />);
    expect(second().getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelectorAll(".reasoning-text")).toHaveLength(1);
  });

  it("remembers a collapsed block when its row is drawn again", async () => {
    const list = [prompt, reasoning("r1", "keep me closed"), answer];
    const { el, render } = await mount(<Trajectory items={list} density="thinking" />, fakeCall().call);
    await act(async () => toggle(el).click());
    expect(toggle(el).getAttribute("aria-expanded")).toBe("false");
    // The row leaves and comes back (virtualized scrolling, a reloaded item list after reconnect).
    await render(<Trajectory items={[prompt, answer]} density="thinking" />);
    expect(el.querySelector(".reasoning")).toBeNull();
    await render(<Trajectory items={list.map((i) => ({ ...i }))} density="thinking" />);
    expect(toggle(el).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps a finished turn's reasoning in place beside its summary line, which says how long it worked, and Normal still hides it", async () => {
    const turns = [{ id: "u1", threadId: "t1", index: 0, status: "completed" as const, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:05.000Z", error: null }];
    const list = [prompt, reasoning("r1", "plan the test run"), call, reasoning("r2", "tests passed"), answer];
    const thread: Thread = { id: "t1", title: "t", status: "idle" } as unknown as Thread;
    const viewOf = (density: Density) => <Trajectory items={list} density={density} view={{ thread, turns, items: list, loaded: true, loadError: null, pendingApprovals: [], pendingQuestions: [] } as never} />;
    const { el, render } = await mount(viewOf("thinking"), fakeCall().call);
    expect([...el.querySelectorAll(".dk-sum .dk-sum-part > :last-child")].map((p) => p.textContent)).toEqual(["Worked 1m 5s", "1 tool call"]);
    expect(el.querySelector(".dk-worked")).toBeNull();
    expect([...el.querySelectorAll(".reasoning-text")].map((r) => r.textContent)).toEqual(["plan the test run", "tests passed"]);
    expect(el.querySelector(".tool-line")).toBeNull();
    await render(viewOf("normal"));
    expect(el.querySelector(".reasoning")).toBeNull();
  });

  it("shows nothing for a turn whose provider sent no reasoning", async () => {
    const { el } = await mount(<Trajectory items={[prompt, call, answer]} density="thinking" />, fakeCall().call);
    expect(el.querySelector(".reasoning")).toBeNull();
    expect(el.textContent).not.toContain("Thinking");
  });
});
