// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Item, Thread, ToolCallItem } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, type ThreadView } from "../client/store";
import { AppContext } from "../context";
import { Composer, editInComposer } from "../views/Composer";
import { Trajectory } from "../views/Trajectory";
import { failureSummary, modelLabel } from "../views/common";
import { toolSummary } from "../views/ToolCard";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout; give the virtualizer a viewport so it renders rows.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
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
  vi.restoreAllMocks();
});

const RAW_429 = `LiteLLM HTTP 429: {"error":{"message":"litellm.RateLimitError: RateLimitError: AnthropicException - rate limited. Received Model Group=claude-opus\\nAvailable Model Group Fallbacks=None","code":"429"}}`;
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/m",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};
const at = "2026-01-01T00:00:00.000Z";
const prompt: Item = { id: "u1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "user_message", text: "Fix the login bug", attachments: [{ id: "att-1", name: "trace.txt", mimeType: "text/plain", size: 12 }] };
const failure: Item = { id: "n1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "notice", level: "error", text: `Provider error: ${RAW_429}` };
const tool = (id: string, name: string, title: string, status: ToolCallItem["status"]): ToolCallItem => ({
  id, threadId: "t1", turnId: "turn1", createdAt: at, kind: "tool_call", toolCallId: id, name, title, tier: "read", status,
  input: {}, content: [], locations: [], output: null, error: null, startedAt: null, endedAt: null,
});
const viewOf = (items: Item[], status: Thread["status"] = "idle"): ThreadView => ({
  thread: { ...thread, status }, turns: [], items, pendingApprovals: [], pendingQuestions: [], loaded: true,
});

async function mount(node: ReactNode, reply: (method: string, params: unknown) => unknown = () => ({ turnId: "turn2" })) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return reply(method, params);
  }) as unknown as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{n}</AppContext>));
  await render(node);
  const button = (label: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  return { el, calls, render, button };
}

describe("failures", () => {
  it("summarises a provider failure truthfully and keeps the whole original", () => {
    expect(failureSummary(`Provider error: ${RAW_429}`)).toEqual({ title: "Model request failed · HTTP 429 Too many requests", detail: RAW_429 });
    expect(failureSummary("Provider error: LiteLLM request failed: fetch failed")).toEqual({ title: "Model request failed", detail: "LiteLLM request failed: fetch failed" });
    // A sentence Apollo wrote is the heading itself, with nothing hidden under Technical details.
    const dropped = "The connection to the shared-model relay dropped before the reply finished.";
    expect(failureSummary(`Provider error: ${dropped}`)).toEqual({ title: dropped, detail: null });
    expect(failureSummary("Tool runner crashed")).toEqual({ title: "Tool runner crashed", detail: null });
    expect(failureSummary("x".repeat(200)).title).toBe("The run stopped with an error");
  });

  it("shows the heading, selectable details and a retry that resends the failed prompt with its attachments", async () => {
    const ui = await mount(<Trajectory items={[prompt, failure]} density="normal" view={viewOf([prompt, failure])} />);
    expect(ui.el.querySelector(".run-error-head")!.textContent).toBe("Model request failed · HTTP 429 Too many requests");
    expect(ui.el.querySelector(".run-error-detail pre")!.textContent).toBe(RAW_429);
    expect(ui.el.textContent).not.toMatch(/credit|subscription|exhausted/i);
    const retry = [...ui.el.querySelectorAll<HTMLButtonElement>(".run-error-actions button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    expect(ui.calls).toEqual([{ method: "thread/prompt", params: { threadId: "t1", text: "Fix the login bug", attachmentIds: ["att-1"] } }]);

    // Busy chats cannot retry yet; a newer prompt retires the old failure's retry altogether.
    await ui.render(<Trajectory items={[prompt, failure]} density="normal" view={viewOf([prompt, failure], "running")} />);
    expect(ui.el.querySelector<HTMLButtonElement>(".run-error-actions button")!.disabled).toBe(true);
    const later: Item = { ...prompt, id: "u2", turnId: "turn2", text: "Try something else" };
    await ui.render(<Trajectory items={[prompt, failure, later]} density="normal" view={viewOf([prompt, failure, later])} />);
    expect(ui.el.querySelector(".run-error-actions")).toBeNull();
  });
});

describe("message actions", () => {
  it("opens the Sing Generation local video link inside the chat", async () => {
    const path = "/Users/alex/Devices/pc/D:/Projects/SingGeneration/READY/StreamerRave/01-Mikal-StreamerRave-14s-end.mp4";
    const data = btoa("video");
    const objectUrl = vi.fn(() => "blob:video");
    const revoke = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: objectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
    const answer: Item = { id: "video1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "assistant_message", complete: true, text: `[Watch the clip](${path})` };
    const ui = await mount(<Trajectory items={[answer]} density="normal" />, (method) => method === "media/info"
      ? { size: 5, mimeType: "video/mp4", modifiedAt: 1 }
      : { dataBase64: data });
    const link = ui.el.querySelector<HTMLAnchorElement>(".prose a")!;
    expect(link.getAttribute("href")).toBe(path);
    await act(async () => link.click());
    expect(ui.calls).toEqual([
      { method: "media/info", params: { path } },
      { method: "media/chunk", params: { path, offset: 0, modifiedAt: 1 } },
    ]);
    expect(ui.el.querySelector<HTMLVideoElement>("video")?.src).toBe("blob:video");
    expect(objectUrl).toHaveBeenCalledOnce();
    await act(async () => link.click());
    expect(ui.el.querySelector("video")).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("copies messages and code blocks exactly", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const answer: Item = { id: "a1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "assistant_message", complete: true, text: "Run this:\n\n```bash\nnpm test\n```" };
    const ui = await mount(<Trajectory items={[prompt, answer]} density="normal" />);
    await act(async () => ui.button("Copy message")!.click());
    await act(async () => ui.button("Copy code")!.click());
    await act(async () => ui.button("Copy response")!.click());
    expect(writeText.mock.calls.map((c) => c[0])).toEqual(["Fix the login bug", "npm test", answer.text]);
    expect(ui.el.querySelector(".code-toggle")!.textContent).toBe("bash · 1 line");
    expect(ui.el.querySelector(".code-line-count")!.textContent).toBe("1 line");
    expect(ui.button("Copied")).not.toBeNull();
  });

  it("puts an earlier message and its attachments back in the composer to edit, without touching history", async () => {
    const ui = await mount(
      <>
        <Trajectory items={[prompt]} density="normal" onEdit={(item) => editInComposer(item.threadId, item.text, item.attachments)} />
        <Composer thread={thread} />
      </>,
    );
    await act(async () => ui.button("Edit message")!.click());
    expect(ui.el.querySelector("textarea")!.value).toBe("Fix the login bug");
    expect(document.activeElement).toBe(ui.el.querySelector("textarea"));
    await act(async () => ui.button("Send")!.click());
    expect(ui.calls).toEqual([{ method: "thread/prompt", params: { threadId: "t1", text: "Fix the login bug", attachmentIds: ["att-1"] } }]);
  });
});

describe("tool disclosure", () => {
  it("folds a turn's tool calls into its summary line that opens only on owner disclosure, even while one runs", async () => {
    const tools = [tool("c1", "read_file", "read src/a.ts", "completed"), tool("c2", "read_file", "read src/b.ts", "completed"), tool("c3", "bash", "npm test", "in_progress")];
    expect(toolSummary(tools)).toBe("Read 2 files, ran 1 command");
    expect(toolSummary([tool("x", "mcp__browser", "open", "completed"), tool("y", "mcp__browser", "open", "completed")])).toBe("Used mcp__browser ×2");
    const ui = await mount(<Trajectory items={tools} density="normal" />);
    const line = ui.el.querySelector<HTMLButtonElement>(".dk-sum")!;
    const rows = () => ui.el.querySelectorAll(".dk-wcard .dk-tool");
    // Normal density starts folded, even while a call runs.
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(line.textContent).toBe("3 tool calls");
    expect(rows()).toHaveLength(0);
    await act(async () => line.click());
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect([...ui.el.querySelectorAll(".dk-wcard .tm")].map((m) => m.textContent)).toEqual(["running"]);
    expect(rows()).toHaveLength(3);
    await act(async () => line.click());
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
    // Verbose shows every call on its own, opened.
    await ui.render(<Trajectory items={tools} density="verbose" />);
    expect(ui.el.querySelector(".dk-sum")).toBeNull();
    expect(ui.el.querySelectorAll(".tool-body")).toHaveLength(3);
  });
});

describe("find in chat", () => {
  it("counts matches across the whole transcript and marks the current one", async () => {
    const answer: Item = { id: "a1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "assistant_message", complete: true, text: "The login bug is fixed." };
    const ui = await mount(<Trajectory items={[prompt, answer]} density="normal" finding onCloseFind={() => {}} />);
    const input = ui.el.querySelector<HTMLInputElement>(".find-bar input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "login");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(ui.el.querySelector(".find-count")!.textContent).toBe("2 of 2");
    expect(ui.el.querySelector(".row.found")!.textContent).toContain("The login bug is fixed.");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(ui.el.querySelector(".find-count")!.textContent).toBe("1 of 2");
    expect(ui.el.querySelector(".row.found")!.textContent).toContain("Fix the login bug");
  });
});

describe("run boundaries and labels", () => {
  it("marks a turn that stopped early and labels direct Claude API models apart from subscription routes", async () => {
    const answer: Item = { id: "a1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "assistant_message", complete: false, text: "Half an answer" };
    const view: ThreadView = { ...viewOf([prompt, answer]), turns: [{ id: "turn1", threadId: "t1", index: 0, status: "aborted", startedAt: at, endedAt: at, error: null }] };
    const ui = await mount(<Trajectory items={view.items} density="normal" view={view} />);
    expect(ui.el.querySelector(".event-note.interrupted")!.textContent).toBe("Interrupted before it finished");
    expect([modelLabel("anthropic/claude-sonnet-4-5-20250929"), modelLabel("anthropic/claude-opus-5-5"), modelLabel("claude/opus"), modelLabel("claude/claude-fable-5-1[1m]"), modelLabel("claude/default"), modelLabel("litellm/claude-opus"), modelLabel("litellm/or-kimi-k2")])
      .toEqual(["Claude Sonnet 4.5 (API)", "Claude Opus 5.5 (API)", "Claude Opus", "Claude Fable 5.1 (1M)", "Claude (plan default)", "Claude Opus", "Kimi K2 via OpenRouter"]);
  });
});

describe("imported context", () => {
  it("labels another harness's messages as imported history, never as the owner", async () => {
    const note = { id: "n2", threadId: "t1", turnId: "turn1", createdAt: at, kind: "notice", level: "info", text: "Reminder from the old harness\nsecond line", context: { source: "omp", speaker: "developer" } } as Item;
    const ui = await mount(<Trajectory items={[note]} density="normal" />);
    expect(ui.el.querySelector(".note-origin")!.textContent).toBe("Imported · developer");
    expect(ui.el.querySelector(".note-excerpt")!.textContent).toBe("Reminder from the old harness");
    expect(ui.el.querySelector(".bubble")).toBeNull();
  });
});
