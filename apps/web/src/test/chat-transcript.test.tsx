// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, ToolCallItem, ToolStatus } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Trajectory, toEntries, type Density } from "../views/Trajectory";
import { FileChips, foldTurns, retriedFailures, summaryParts, toolLine, type TurnWork } from "../views/desk/Transcript";
import { unreadStart } from "../views/desk/unread";
import { DeskContext, type DeskShell, type ReviewFocus } from "../views/desk/shell";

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

const call = (async () => ({ ok: true })) as unknown as Call;

async function mount(node: ReactNode, desk: DeskShell | null = null, openThread?: (id: string) => void) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const store = new Store();
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, ...(openThread ? { openThread } : {}) }}><DeskContext value={desk}>{n}</DeskContext></AppContext>));
  await render(node);
  return { el, render, store };
}

const base = { threadId: "t1", turnId: "u1", createdAt: "2026-01-01T00:00:00.000Z" };
const tool = (id: string, name: string, title: string, status: ToolStatus = "completed", extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
  ...base, id, kind: "tool_call", toolCallId: `tc-${id}`, name, title, tier: "read", status,
  input: {}, content: [], locations: [], output: "ok", error: status === "failed" ? "boom" : null, startedAt: null, endedAt: null, ...extra,
});
const prompt: Item = { ...base, id: "m1", kind: "user_message", text: "find the release notes" };
const thought: Item = { ...base, id: "r1", kind: "reasoning", text: "search first, then read", complete: true };
const answer = (id: string, text: string): Item => ({ ...base, id, kind: "assistant_message", text, complete: true });
const web = [tool("c1", "web_search", "release notes"), tool("c2", "web_fetch", "example.com/notes"), tool("c3", "web_fetch", "example.com/blog")];

const sums = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".dk-sum")];
/** The summary line's words, as the owner reads them. */
const sumText = (b: Element) => [...b.querySelectorAll(".dk-sum-part > :last-child")].map((p) => p.textContent).join(" · ");
const chat = (items: Item[], density: Density = "normal") => <Trajectory items={items} density={density} chat />;
const work = (items: Item[], density: Density = "normal") => <Trajectory items={items} density={density} />;
const turn = (over: Record<string, unknown> = {}) => ({ id: "u1", threadId: "t1", index: 0, status: "completed" as const, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:12.000Z", error: null, ...over });
const viewOf = (items: Item[], turns: unknown[], thread: Record<string, unknown> = {}) =>
  ({ thread: { id: "t1", title: "t", status: "idle", ...thread }, turns, items, loaded: true, loadError: null, pendingApprovals: [], pendingQuestions: [] }) as never;
const callRows = (el: Element) => [...el.querySelectorAll(".dk-wsec[aria-label='Tool calls'] .dk-tool")];
/** What each transcript row is, in order: the owner's message, a reply (its text), the summary, a tool card, a notice. */
const rowKinds = (el: HTMLElement) => [...el.querySelectorAll(".trajectory-rows > .row")].map((r) =>
  r.querySelector(".dk-sum") ? "summary" : r.querySelector(".msg.user") ? "user" : r.querySelector(".msg.assistant") ? r.textContent!.split(/[.,]/, 1)[0]! : r.querySelector(".tool-card") ? "tool card" : r.querySelector(".dk-status") ? "progress" : "other");
const threadOf = (status: string) => ({ id: "t1", title: "t", status, model: "m", mode: "normal", autonomy: "low", projectRoot: null, projectLabel: null, connectionId: "c", createdAt: "", updatedAt: "", usage: null }) as never;
const edit = (id: string, path: string, oldText: string, newText: string, extra: Partial<ToolCallItem> = {}) =>
  tool(id, newText && !oldText ? "write_file" : "edit_file", path, "completed", { input: { path }, content: [{ type: "diff", path, oldText, newText }], ...extra });
const agent = (id: string, title: string, status: ToolStatus, extra: Partial<ToolCallItem> = {}) =>
  tool(id, "task", title, status, { input: { title, task: title }, ...extra });

describe("one work summary per turn", () => {
  it("shows reasoning open on the Chat side, as the thinking view does, whatever the density", async () => {
    const { el } = await mount(chat([prompt, thought, answer("a1", "Here.")]));
    expect(el.querySelector(".reasoning-toggle")!.getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("search first, then read");
  });

  for (const side of ["Chat", "Work"] as const) {
    it(`${side}: folds a turn's tool calls into one summary line that opens to a card, and a call row opens its full card`, async () => {
      const items = [prompt, thought, ...web, answer("a1", "Found them.")];
      const { el } = await mount(side === "Chat" ? chat(items) : work(items));
      expect(sums(el)).toHaveLength(1);
      expect(sumText(sums(el)[0]!)).toBe("3 tool calls");
      expect(sums(el)[0]!.getAttribute("aria-expanded")).toBe("false");
      expect(el.querySelector(".dk-wcard")).toBeNull();
      expect(el.querySelector(".tool-card")).toBeNull();
      await act(async () => sums(el)[0]!.click());
      const rows = callRows(el);
      expect(rows.map((r) => [r.querySelector(".tk")!.textContent, r.querySelector(".td")!.textContent])).toEqual([
        ["Searched", "release notes"], ["Opened", "example.com/notes"], ["Opened", "example.com/blog"],
      ]);
      expect(el.querySelector(".tool-card")).toBeNull();
      await act(async () => (rows[2] as HTMLButtonElement).click());
      expect(el.querySelectorAll(".dk-tool-card .tool-card")).toHaveLength(1);
      expect(el.querySelector(".msg.assistant")!.textContent).toContain("Found them.");
      // No run sentences, file chips, agents card or Worked for line beside it.
      expect(el.querySelector(".dk-tools, .dk-files, .dk-agents, .dk-worked")).toBeNull();
    });
  }

  it("says the summary in words, leaving out zero parts", () => {
    const w = (over: Partial<TurnWork>): TurnWork => ({ turnId: "u1", calls: [], agents: [], files: [], todos: null, retried: new Set(), startedAt: null, elapsed: null, ...over });
    const calls = Array.from({ length: 12 }, (_, i) => tool(`c${i}`, "bash", `step ${i}`, i === 3 ? "failed" : "completed"));
    const files = ["a", "b", "c", "d", "e", "f"].map((n) => ({ path: `/r/${n}.ts`, added: 1, removed: 0, created: false, diffs: [] }));
    const agents = [agent("k1", "One", "completed"), agent("k2", "Two", "completed"), agent("k3", "Three", "failed"), tool("k4", "vibe_wait", "wait", "completed")];
    const busy = summaryParts(w({ elapsed: 401_000, calls, agents, files, retried: new Set(["c3"]) }));
    expect(busy).toEqual({ lead: "Worked 6m 41s", parts: [{ text: "3 agents" }, { text: "6 files changed" }, { text: "12 tool calls" }, { text: "1 call failed, retried", bad: true }] });
    expect(summaryParts(w({ calls: [tool("x", "read_file", "a")] }))).toEqual({ lead: null, parts: [{ text: "1 tool call" }] });
    expect(summaryParts(w({ elapsed: 5_000, files: files.slice(0, 1) }))).toEqual({ lead: "Worked 5s", parts: [{ text: "1 file changed" }] });
    expect(summaryParts(w({ calls: [tool("y", "bash", "a", "failed"), tool("z", "bash", "b", "denied")] })).parts).toEqual([{ text: "2 tool calls" }, { text: "2 failed calls", bad: true }]);
    // While it runs: no Worked lead, and the agents still running.
    expect(summaryParts(w({ elapsed: null, calls: calls.slice(0, 2), agents }), 1)).toEqual({ lead: null, parts: [{ text: "1 agent running" }, { text: "2 tool calls" }] });
    expect(JSON.stringify(busy)).not.toMatch(/left|remaining|ETA|estimate/i);
  });

  it("several work runs in one turn give one summary after the last run; the messages between runs stay in order", async () => {
    const items = [prompt, tool("b1", "bash", "npm test"), tool("b2", "bash", "npm run build"), answer("a1", "Tests pass, building now."), tool("e1", "edit_file", "src/a.ts"), answer("a2", "Done.")];
    const { el } = await mount(<Trajectory items={items} density="thinking" view={viewOf(items, [turn()])} chat />);
    expect(sums(el).map(sumText)).toEqual(["Worked 1m 12s · 3 tool calls"]);
    expect(rowKinds(el)).toEqual(["user", "Tests pass", "summary", "Done"]);
    expect(el.querySelector(".work-history, .dk-worked")).toBeNull();
    await act(async () => sums(el)[0]!.click());
    expect(callRows(el).map((r) => r.querySelector(".td")!.textContent)).toEqual(["npm test", "npm run build", "src/a.ts"]);
  });

  it("the card lists agents (a row opens its session), files changed (a row opens Changes), the checklist and timing", async () => {
    const opened: ReviewFocus[] = [];
    const threads: string[] = [];
    const desk: DeskShell = { activityOpen: true, toggleActivity: () => {}, openReview: (f) => opened.push(f) };
    const scout = agent("k1", "Scout the repo", "completed", { startedAt: "2026-01-01T00:00:01.000Z", endedAt: "2026-01-01T00:01:49.000Z", createdAt: "2026-01-01T00:00:01.000Z" });
    const todo = tool("t1x", "todo", "todo", "completed", { output: "Todos (2/2 done):\n1. [x] Read\n2. [x] Edit\n" });
    const items = [prompt, todo, scout, edit("e1", "/repo/src/app.ts", "a\nb\n", "a\nc\nd\n"), edit("w1", "/repo/src/desk.css", "", ".a{}\n"), answer("a1", "Done.")];
    const ui = await mount(<p />, desk, (id) => threads.push(id));
    ui.store.setThreads([{ ...(threadOf("idle") as object), id: "t1" } as never, { ...(threadOf("idle") as object), id: "kid", title: "Scout the repo", parentThreadId: "t1", lineageKind: "subagent", createdAt: "2026-01-01T00:00:02.000Z" } as never]);
    await ui.render(<Trajectory items={items} density="normal" view={viewOf(items, [turn()])} />);
    {
      const line = sums(ui.el)[0]!;
      expect(sumText(line)).toBe("Worked 1m 12s · 1 agent · 2 files changed · 3 tool calls");
      await act(async () => line.click());
      const card = ui.el.querySelector(".dk-wcard")!;
      expect([...card.querySelectorAll(".dk-wsec")].map((s) => s.getAttribute("aria-label"))).toEqual(["Agents", "Files changed", "Tool calls", "Checklist", "Timing"]);
      // Folders read relative to the session's project when it has one.
      const agentRow = card.querySelector<HTMLButtonElement>(".dk-mrow")!;
      expect([agentRow.querySelector(".dk-ag-title")!.textContent, agentRow.querySelector(".dk-ag-meta")!.textContent]).toEqual(["Scout the repo", "1m 48s"]);
      await act(async () => agentRow.click());
      expect(threads).toEqual(["kid"]);
      const files = [...card.querySelectorAll<HTMLButtonElement>(".dk-frow")];
      expect(files.map((f) => f.textContent)).toEqual(["app.tsrepo/src/+2 −1", "desk.cssrepo/src/new file"]);
      await act(async () => files[0]!.click());
      expect(opened.map((f) => [f.path, f.diffs.length])).toEqual([["/repo/src/app.ts", 1]]);
      expect([...card.querySelectorAll(".dk-check-list li")].map((li) => li.textContent)).toEqual(["Read", "Edit"]);
      expect(card.querySelector(".dk-wsec[aria-label='Timing']")!.textContent).toContain("Worked1m 12s");
      // Closing it and drawing the row again starts closed: nothing is remembered.
      await act(async () => line.click());
      expect(ui.el.querySelector(".dk-wcard")).toBeNull();
    }
  });

  it("without a project a file row opens its diff in place", async () => {
    const items = [prompt, edit("e1", "/repo/src/app.ts", "a\n", "b\n"), answer("a1", "Done.")];
    const { el } = await mount(<Trajectory items={items} density="normal" view={viewOf(items, [turn()])} />, { activityOpen: true, toggleActivity: () => {}, openReview: null });
    await act(async () => sums(el)[0]!.click());
    await act(async () => el.querySelector<HTMLButtonElement>(".dk-frow")!.click());
    expect(el.querySelector(".dk-wcard .dk-inline-diff")).not.toBeNull();
  });

  it("caps the tool list at the first eight with Show all N", async () => {
    const many = Array.from({ length: 11 }, (_, i) => tool(`r${i}`, "read_file", `f${i}`, "completed", { input: { path: `/r/f${i}.ts` } }));
    const { el } = await mount(work([prompt, ...many, answer("a1", "Read them.")]));
    await act(async () => sums(el)[0]!.click());
    expect(callRows(el)).toHaveLength(8);
    const all = el.querySelector<HTMLButtonElement>(".dk-show-all")!;
    expect(all.textContent).toBe("Show all 11");
    await act(async () => all.click());
    expect(callRows(el)).toHaveLength(11);
    expect(el.querySelector(".dk-show-all")).toBeNull();
  });

  it("a failed call that was not retried folds into the summary, counted in red, with its row and error in the card", async () => {
    const { el } = await mount(chat([prompt, tool("b0", "read_file", "a.ts"), tool("b1", "bash", "npm test", "failed", { input: { command: "npm test" } }), tool("b2", "bash", "npm run lint", "completed", { input: { command: "npm run lint" } }), answer("a1", "Tests fail.")]));
    // Nothing failed stays stuck in the transcript.
    expect(el.querySelector(".tool-card")).toBeNull();
    const line = sums(el)[0]!;
    expect(sumText(line)).toBe("3 tool calls · 1 failed call");
    expect(line.querySelector(".bad")!.textContent).toBe("1 failed call");
    await act(async () => line.click());
    const bad = el.querySelector(".dk-wcard .dk-tool.bad")!;
    expect(bad.querySelector(".td")!.textContent).toBe("npm test");
    expect(el.querySelector(".dk-call-err")!.textContent).toBe("boom");
  });

  it("a call that failed and then succeeded on retry folds in: the summary counts it in red and the card shows its row red", async () => {
    const items = [prompt, tool("b1", "bash", "npm run typecheck", "failed", { input: { command: "npm run  typecheck" }, error: "TS2322 in NewSession.tsx" }), edit("e1", "/r/NewSession.tsx", "a\n", "b\n"), tool("b2", "bash", "npm run typecheck", "completed", { input: { command: "npm run typecheck" } }), answer("a1", "Typechecks.")];
    const { el } = await mount(chat(items));
    expect(el.querySelector(".tool-card")).toBeNull();
    const line = sums(el)[0]!;
    expect(sumText(line)).toBe("1 file changed · 3 tool calls · 1 call failed, retried");
    expect(line.querySelector(".bad")!.textContent).toBe("1 call failed, retried");
    await act(async () => line.click());
    const bad = el.querySelector(".dk-wcard .dk-tool.bad")!;
    expect(bad.querySelector(".td")!.textContent).toBe("npm run typecheck");
    expect(bad.querySelector(".tm")!.textContent).toBe("failed, retried");
    expect(el.querySelector(".dk-call-err")!.textContent).toBe("TS2322 in NewSession.tsx");
    expect(el.querySelector(".dk-wsec[aria-label='Tool calls'] .dk-wsh")!.textContent).toBe("Tool calls3 · 1 failed");
  });

  it("a failed agent stays outside the fold as a red notice with Open", async () => {
    const threads: string[] = [];
    const failedAgent = agent("k1", "Composer field pass", "failed", { error: "Paused at its request budget after 3 failed edits.\nmore", output: "Subagent thread kid error" });
    const items = [prompt, agent("k0", "Prose pass", "completed"), failedAgent, answer("a1", "One pass failed.")];
    const ui = await mount(<p />, null, (id) => threads.push(id));
    ui.store.setThreads([{ ...(threadOf("idle") as object), id: "t1" } as never, { ...(threadOf("idle") as object), id: "kid", title: "Composer field pass", parentThreadId: "t1", lineageKind: "subagent", createdAt: "2026-01-01T00:00:02.000Z" } as never]);
    await ui.render(work(items));
    expect(sumText(sums(ui.el)[0]!)).toBe("2 agents");
    const alerts = [...ui.el.querySelectorAll<HTMLButtonElement>(".dk-alert.failed")];
    expect(alerts.map((a) => a.textContent)).toEqual(["Composer field pass failed. Paused at its request budget after 3 failed edits.Open"]);
    expect(ui.el.querySelector(".dk-wcard")).toBeNull();
    await act(async () => alerts[0]!.click());
    expect(threads).toEqual(["kid"]);
    // Opening the card keeps the notice and marks the agent's row red.
    await act(async () => sums(ui.el)[0]!.click());
    expect(ui.el.querySelector(".dk-alert.failed")).not.toBeNull();
    expect(ui.el.querySelector(".dk-mrow.failed .dk-ag-meta")!.textContent).toBe("Failed");
  });

  it("keeps a published artifact card and an approval request in the conversation, outside the summary", async () => {
    const publish = tool("p1", "artifact", "artifact index.html", "completed", {
      input: { action: "publish", path: "index.html" }, output: JSON.stringify({ id: "art1", title: "Sales dashboard", version: 2 }),
    });
    const approval: Item = {
      ...base, id: "q1", kind: "approval_request", requestId: "rq1", toolCallId: "tc-x", toolName: "bash", tier: "exec", title: "rm build",
      content: [{ type: "terminal", command: "rm -r build", output: "", exitCode: null }], decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const { el } = await mount(chat([prompt, tool("r1x", "read_file", "index.html"), publish, tool("b1", "bash", "ls"), approval]));
    expect(el.querySelector(".artifact-card-text")!.textContent).toBe("Published Sales dashboard v2");
    expect(el.querySelector(".dk-sum-wrap .artifact-card")).toBeNull();
    expect(sums(el).map(sumText)).toEqual(["2 tool calls"]);
    expect(el.textContent).toContain("rm build");
    expect(el.querySelector(".dk-sum-wrap")!.textContent).not.toContain("rm build");
  });

  it("keeps ask_user and model requests hidden", async () => {
    const ask = tool("a1x", "ask_user", "Which branch?");
    const request = { ...base, id: "mr1", kind: "model_request", model: "claude-opus" } as unknown as Item;
    const { el } = await mount(chat([prompt, request, ask, answer("a1", "Asked.")]));
    expect(sums(el)).toHaveLength(0);
    expect(el.textContent).not.toContain("claude-opus");
  });

  it("find opens the summary whose folded call matches, with every call shown", async () => {
    const { el } = await mount(<Trajectory items={[prompt, ...web, answer("a1", "Here.")]} density="normal" chat finding />);
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Find in chat"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "example.com/blog");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(el.querySelector(".find-count")!.textContent).toBe("1 of 1");
    expect(sums(el)[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(callRows(el)).toHaveLength(3);
  });

  it("Work: Normal hides reasoning, Thinking shows it, Verbose is unchanged: every call open, full agent cards, file chips and Worked for", async () => {
    const task = agent("k1", "Scout the repo", "completed");
    // Few rows: the test viewport draws about nine.
    const items: Item[] = [prompt, thought, web[0]!, task, edit("e1", "/repo/src/app.ts", "a\n", "b\n"), answer("a1", "Found them.")];
    const { el, render } = await mount(<Trajectory items={items} density="normal" view={viewOf(items, [turn()])} />);
    expect(el.querySelector(".reasoning")).toBeNull();
    expect(sums(el)).toHaveLength(1);
    expect(el.querySelector(".agent-group")).toBeNull();
    await render(<Trajectory items={items} density="thinking" view={viewOf(items, [turn()])} />);
    expect(el.querySelector(".reasoning-text")!.textContent).toBe("search first, then read");
    expect(sums(el)).toHaveLength(1);
    await render(<Trajectory items={items} density="verbose" view={viewOf(items, [turn()])} />);
    expect(sums(el)).toHaveLength(0);
    expect(el.querySelectorAll(".tool-card")).toHaveLength(2);
    expect(el.querySelector(".agent-group")).not.toBeNull();
    expect([...el.querySelectorAll(".dk-file-chip")].map((c) => c.textContent)).toEqual(["app.ts+1−1"]);
    expect(el.querySelector(".dk-worked")!.textContent).toBe("Worked for 1m 12s");
  });

  it("folds large file sets and opens the exact diff for repeated filenames", async () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: `task-${i}/GATES.md`, added: 1, removed: 0, created: true, diffs: [] }));
    let path = "";
    const { el } = await mount(<FileChips files={files} />, { openReview: (f: ReviewFocus) => { path = f.path; } } as DeskShell);
    const button = el.querySelector<HTMLButtonElement>(".dk-status")!;
    expect(button.textContent).toContain("40 files changed");
    expect(el.querySelector(".dk-frow")).toBeNull();
    act(() => button.click());
    const rows = el.querySelectorAll<HTMLButtonElement>(".dk-frow");
    expect(rows).toHaveLength(40);
    expect(rows[15]!.textContent).toContain("task-15/");
    act(() => rows[15]!.click());
    expect(path).toBe("task-15/GATES.md");
    act(() => button.click());
    expect(el.querySelector(".dk-frow")).toBeNull();
  });

  describe("while a turn runs the summary line is the progress line", () => {
    const checklist = (id: string, out: string, turnId = "u1") => ({ ...tool(id, "todo", "todo", "completed", { output: out }), turnId });
    const TODOS = "Todos (1/3 done):\n1. [x] Shell\n2. [~] Composer\n3. [ ] iPhone\n";
    const runningTurn = () => turn({ status: "running", endedAt: null, startedAt: new Date(Date.now() - 75_000).toISOString() });
    async function live(items: Item[], extra: { pendingApprovals?: unknown[]; status?: string; kids?: unknown[] } = {}) {
      const status = extra.status ?? "running";
      const view = viewOf(items, [runningTurn()], { status });
      const ui = await mount(<Trajectory items={items} density="normal" view={view} />);
      ui.store.applySnapshot({ thread: threadOf(status), turns: (view as { turns: never[] }).turns, items, pendingApprovals: (extra.pendingApprovals ?? []) as never[], pendingQuestions: [], seq: 1 });
      await ui.render(<Trajectory items={items} density="normal" view={view} />);
      return ui;
    }

    it("shows the current step once, N of M steps, the elapsed time, agents running and tool calls so far, never an estimate, and opens to the live card", async () => {
      const items = [prompt, answer("a0", "Starting."), checklist("t1x", TODOS), tool("b0", "bash", "npm run build"), tool("b1", "read_file", "read", "in_progress", { input: { path: "/repo/Composer.tsx" } })];
      const { el } = await live(items);
      // One line, no summary in place yet, and no checklist card beside it.
      expect(el.querySelectorAll(".dk-status")).toHaveLength(1);
      expect(sums(el)).toHaveLength(0);
      expect(el.querySelector(".dk-check, .dk-wcard")).toBeNull();
      expect(rowKinds(el)).toEqual(["user", "Starting", "progress"]);
      const line = el.querySelector<HTMLButtonElement>(".dk-status")!;
      expect(line.querySelector(".dk-st-label")!.textContent).toBe("Composer");
      expect(line.querySelector(".dk-st-steps")!.textContent).toBe("1 of 3 steps");
      expect(line.querySelector(".dk-st-time")!.textContent).toMatch(/^1m 1\ds$/);
      expect([...line.querySelectorAll(".dk-st-part")].map((p) => p.textContent)).toEqual(["3 tool calls"]);
      expect(line.querySelector(".dk-wm")).not.toBeNull();
      expect(line.textContent).not.toMatch(/left|remaining|ETA|about|estimate/i);
      expect(line.getAttribute("aria-expanded")).toBe("false");
      await act(async () => line.click());
      expect(line.getAttribute("aria-expanded")).toBe("true");
      const card = el.querySelector(".dk-status-wrap .dk-wcard")!;
      expect([...card.querySelectorAll(".dk-wsec")].map((s) => s.getAttribute("aria-label"))).toEqual(["Tool calls", "Checklist", "Timing"]);
      expect([...card.querySelectorAll(".dk-check-list li")].map((li) => [li.className, li.textContent])).toEqual([["st-done", "Shell"], ["st-in_progress", "Composer"], ["st-pending", "iPhone"]]);
      expect(card.querySelector(".tm.running")!.textContent).toBe("running");
      // What it is doing right now stays named inside, since the line shows the step.
      expect(card.querySelector(".dk-st-now dd")!.textContent).toBe("Reading Composer.tsx");
      expect(card.querySelector(".dk-wsec[aria-label='Timing']")!.textContent).toMatch(/Running1m 1\ds/);
      await act(async () => line.click());
      expect(el.querySelector(".dk-wcard")).toBeNull();
    });

    it("without a checklist names what it is doing with an activity indicator and no step count", async () => {
      const { el } = await live([prompt, tool("b1", "bash", "npm test", "in_progress")]);
      const line = el.querySelector(".dk-status")!;
      expect(line.querySelector(".dk-st-label")!.textContent).toBe("Running command");
      expect(line.querySelector(".dk-wm")).not.toBeNull();
      expect(line.querySelector(".dk-st-steps")).toBeNull();
      expect(line.textContent).not.toMatch(/left|remaining|ETA|about|estimate/i);
    });

    it("a waiting approval, an unresolved failed call and a failed agent stay on screen with the line folded", async () => {
      const failedAgent = agent("k1", "Scout the repo", "failed");
      const items = [prompt, checklist("t1x", TODOS), tool("b2", "bash", "npm run build", "failed"), failedAgent, tool("b3", "bash", "rm -r build", "pending")];
      const approval = { ...base, id: "p1", kind: "approval_request", requestId: "rq1", toolCallId: "tc-b3", toolName: "bash", tier: "exec", title: "rm -r build", content: [], decision: null, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      const { el } = await live(items, { pendingApprovals: [approval], status: "waiting_approval" });
      const wrap = el.querySelector(".dk-status-wrap")!;
      expect(wrap.classList.contains("waiting")).toBe(true);
      expect(wrap.querySelector(".dk-st-label")!.textContent).toBe("Waiting for your approval");
      expect(wrap.querySelector(".dk-st-steps")!.textContent).toBe("1 of 3 steps");
      expect(wrap.querySelector(".dk-status")!.getAttribute("aria-expanded")).toBe("false");
      expect([...wrap.querySelectorAll(".dk-st-part")].map((p) => p.textContent)).toEqual(["1 agent", "3 tool calls", "1 failed call"]);
      // The failed call folds into the line, counted in red; the failed agent keeps its notice outside the fold.
      expect([...el.querySelectorAll(".tool-card")].some((c) => c.textContent?.includes("npm run build"))).toBe(false);
      expect(el.querySelector(".dk-alert.failed")!.textContent).toContain("Scout the repo failed.");
    });

    it("a finished turn's checklist is in its summary card, which starts closed even when the turn failed", async () => {
      const done = "Todos (3/3 done):\n1. [x] Shell\n2. [x] Composer\n3. [x] iPhone\n";
      const items = [prompt, checklist("t1x", done), answer("a1", "All done.")];
      const { el, render } = await mount(<Trajectory items={items} density="normal" view={viewOf(items, [turn()])} />);
      expect(el.querySelector(".dk-status")).toBeNull();
      expect(sumText(sums(el)[0]!)).toBe("Worked 1m 12s · 1 tool call");
      expect(el.querySelector(".dk-check-list")).toBeNull();
      await act(async () => sums(el)[0]!.click());
      expect(el.querySelectorAll(".dk-wcard .dk-check-list.idle li.st-done")).toHaveLength(3);
      const stopped = [prompt, checklist("t2x", TODOS), answer("a1", "The build broke.")].map((i) => ({ ...i, turnId: "u9" }));
      await render(<Trajectory items={stopped} density="normal" view={viewOf(stopped, [turn({ id: "u9", status: "error" })])} />);
      expect(sums(el)[0]!.getAttribute("aria-expanded")).toBe("false");
    });
  });

  it("ends a running session with the live status line, and drops it when the run ends", async () => {
    const running = tool("b1", "read_file", "read", "in_progress", { input: { path: "/repo/src/views/Composer.tsx" } });
    const items = [prompt, running];
    const view = viewOf(items, [turn({ status: "running", endedAt: null, startedAt: new Date().toISOString() })], { status: "running" });
    const { el, store, render } = await mount(<Trajectory items={items} density="normal" view={view} />);
    store.applySnapshot({ thread: threadOf("running"), turns: (view as { turns: never[] }).turns, items, pendingApprovals: [], pendingQuestions: [], seq: 1 });
    await render(<Trajectory items={items} density="normal" view={view} />);
    expect(el.querySelector(".dk-status")!.textContent).toContain("Reading Composer.tsx");
    await render(<Trajectory items={items} density="normal" view={viewOf(items, [turn()])} />);
    expect(el.querySelector(".dk-status")).toBeNull();
    expect(sums(el)).toHaveLength(1);
  });
});

describe("foldTurns", () => {
  it("folds a turn's tool calls, tool groups, agents and unresolved failures into one summary after its last work, keeps messages in order, one per turn", () => {
    const task = agent("k1", "Scout", "completed");
    const next = { ...tool("b9", "bash", "ls"), turnId: "u2" };
    const entries = foldTurns(toEntries([prompt, ...web, task, answer("a1", "Hm."), tool("b1", "bash", "ls"), tool("b2", "bash", "x", "failed", { input: { command: "x" } }), tool("b3", "bash", "y", "completed", { input: { command: "y" } }), answer("a2", "Done."), next], "thinking", new Set()), [], [], { unreadFrom: null, running: false });
    expect(entries.map((e) => e.kind)).toEqual(["user_message", "assistant_message", "desk_summary", "assistant_message", "desk_summary"]);
    const first = entries[2]!;
    expect(first.kind === "desk_summary" && [first.id, first.work.calls.map((t) => t.id), first.work.agents.map((t) => t.id)]).toEqual(["summary:u1", ["c1", "c2", "c3", "b1", "b2", "b3"], ["k1"]]);
  });

  it("names each call with a verb, a target and a note", () => {
    expect(toolLine(tool("1", "read_file", "x", "completed", { input: { path: "/a/b/c/d/e.ts" } }))).toEqual({ verb: "Read", target: "c/d/e.ts", meta: "" });
    expect(toolLine(tool("2", "bash", "x", "in_progress", { input: { command: "npm   test" } }))).toEqual({ verb: "Ran", target: "npm test", meta: "running" });
    expect(toolLine(tool("3", "grep", "x", "completed", { input: { pattern: "Composer", path: "src" } })).target).toBe("Composer in src");
  });

  it("the retry rule: same tool, later, completed, same target where one exists", () => {
    const cmd = (id: string, command: string, status: ToolStatus = "completed") => tool(id, "bash", command, status, { input: { command } });
    // Same command later (whitespace aside): retried.
    expect([...retriedFailures([cmd("a", "npm  test", "failed"), cmd("b", "npm test")])]).toEqual(["a"]);
    // A different command, an earlier success, another failure or another tool: not retried.
    expect([...retriedFailures([cmd("a", "npm test", "failed"), cmd("b", "npm run lint")])]).toEqual([]);
    expect([...retriedFailures([cmd("b", "npm test"), cmd("a", "npm test", "failed")])]).toEqual([]);
    expect([...retriedFailures([cmd("a", "npm test", "failed"), cmd("b", "npm test", "failed")])]).toEqual([]);
    expect([...retriedFailures([tool("a", "edit_file", "x", "failed", { input: { path: "/r/a.ts" } }), tool("b", "write_file", "x", "completed", { input: { path: "/r/a.ts" } })])]).toEqual([]);
    // Same file edited again after a failed edit: retried; a provider prefix does not matter; denied counts too.
    expect([...retriedFailures([tool("a", "edit_file", "x", "denied", { input: { path: "/r/a.ts" } }), tool("b", "mcp__apollo__edit_file", "x", "completed", { input: { path: "/r/a.ts" } })])]).toEqual(["a"]);
    // No target on the failed call: any later completed call of that tool retries it.
    expect([...retriedFailures([tool("a", "lookup", "x", "failed"), tool("b", "lookup", "y")])]).toEqual(["a"]);
  });
});

describe("unread rule", () => {
  const items: Item[] = [prompt, { ...answer("a1", "Old"), createdAt: "2026-01-01T00:00:05.000Z" }, { ...prompt, id: "m2", turnId: "u2", createdAt: "2026-01-02T00:00:00.000Z" }, { ...answer("a2", "New"), turnId: "u2", createdAt: "2026-01-02T00:00:05.000Z" }];
  const turns = [{ id: "u1", endedAt: "2026-01-01T00:01:00.000Z" }, { id: "u2", endedAt: "2026-01-02T00:01:00.000Z" }];
  it("starts after this device last showed the session, else at the latest finished turn's reply, never at the owner's own message", () => {
    expect(unreadStart(items, turns, "2026-01-01T12:00:00.000Z")).toBe("a2");
    expect(unreadStart(items, turns, "2025-12-31T00:00:00.000Z")).toBe("a1");
    expect(unreadStart(items, turns, null)).toBe("a2");
  });

  it("draws the red New rule where unread starts", async () => {
    const { el, store, render } = await mount(<p />);
    store.setActivity([{ threadId: "t1", readSeq: 1, replySeq: 5, status: "completed" }]);
    await render(<Trajectory items={items} density="normal" view={viewOf(items, [turn(), turn({ id: "u2", index: 1, startedAt: "2026-01-02T00:00:00.000Z", endedAt: "2026-01-02T00:01:00.000Z" })])} />);
    const rows = [...el.querySelectorAll(".trajectory-rows > .row")].map((r) => r.querySelector(".dk-new") ? "NEW" : r.textContent);
    const at = rows.indexOf("NEW");
    expect(at).toBeGreaterThan(0);
    expect(rows[at + 1]).toContain("New");
    expect(rows[at - 1]).toContain("find the release notes");
  });
});
