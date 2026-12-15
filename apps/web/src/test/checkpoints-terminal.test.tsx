// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Connection, Item, Thread, Turn } from "@apollo/protocol";
import { Store, type ThreadView } from "../client/store";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { CheckpointsSection } from "../views/Checkpoints";
import { Trajectory } from "../views/Trajectory";
import { TERMINAL_DEFAULT, TERMINAL_MAX, TERMINAL_MIN, clampTerminal } from "../views/TerminalPanel";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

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

const thread: Thread = {
  id: "t1", title: "Repo work", projectRoot: "/repo/apollo", projectLabel: "Apollo", connectionId: "local",
  model: "claude/opus", mode: "normal", autonomy: "low", status: "idle",
  createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:01:00Z", usage: null,
};

const turn1: Turn = {
  id: "turn1", threadId: "t1", index: 0, status: "completed",
  startedAt: "2026-12-04T00:00:00Z", endedAt: "2026-12-04T00:01:00Z", error: null,
  checkpoint: {
    tree: "1111111111111111111111111111111111111111",
    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    branch: "master",
    capturedAt: "2026-12-04T00:00:00Z",
    ref: "refs/apollo/checkpoints/t1/turn1",
  },
};

const msg1: Item = {
  kind: "user_message", id: "u1", threadId: "t1", turnId: "turn1",
  createdAt: "2026-12-04T00:00:00Z", text: "Refactor the header layout",
};

const view: ThreadView = {
  thread, turns: [turn1], items: [msg1], pendingApprovals: [], pendingQuestions: [], loaded: true,
};

describe("checkpoints and terminal drawer", () => {
  it("clamps terminal drawer height safely", () => {
    expect([clampTerminal(20), clampTerminal(300.4), clampTerminal(9999), clampTerminal(Number.NaN)]).toEqual([
      TERMINAL_MIN, 300, TERMINAL_MAX, TERMINAL_DEFAULT,
    ]);
  });

  it("shows checkpoint revert on user message, previews diff, restores and supports undo", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const call = (async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "thread/checkpoint/preview") {
        return { tree: turn1.checkpoint!.tree, files: [{ path: "src/App.tsx", status: "modified" }, { path: "src/new.ts", status: "added" }] };
      }
      if (method === "thread/checkpoint/restore") {
        return { ok: true, tree: turn1.checkpoint!.tree, backupTree: "2222222222222222222222222222222222222222", restored: ["src/App.tsx"], removed: ["src/new.ts"] };
      }
      return {};
    }) as unknown as Call;

    const store = new Store();
    store.patch({ connState: "open" });
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(
      <AppContext value={{ call, store, openSettings: () => {} }}>
        <Trajectory items={[msg1]} density="normal" view={view} />
      </AppContext>,
    ));

    const revertBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Restore checkpoint before this turn"]');
    expect(revertBtn).not.toBeNull();
    await act(async () => revertBtn!.click());
    await act(async () => { await Promise.resolve(); });

    expect(calls[0]).toEqual({ method: "thread/checkpoint/preview", params: { threadId: "t1", turnId: "turn1" } });
    expect(document.body.textContent).toContain("src/App.tsx");
    expect(document.body.textContent).toContain("src/new.ts");

    const restoreBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Restore files")!;
    await act(async () => restoreBtn.click());
    expect(calls[1]).toEqual({ method: "thread/checkpoint/restore", params: { threadId: "t1", turnId: "turn1" } });
    expect(document.body.textContent).toContain("Restored 1 file and removed 1 file");

    const undoBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo restore")!;
    await act(async () => undoBtn.click());
    expect(calls[2]).toEqual({
      method: "thread/checkpoint/restore",
      params: { threadId: "t1", tree: "2222222222222222222222222222222222222222" },
    });
  });

  it("lists turn checkpoints inside CheckpointsSection for the Changes pane", async () => {
    const store = new Store();
    store.patch({ connState: "open", connections: [{ id: "local", name: "PC", kind: "local", status: "connected" } as unknown as Connection] });
    const call = (async () => ({ tree: turn1.checkpoint!.tree, files: [] })) as unknown as Call;
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(
      <AppContext value={{ call, store, openSettings: () => {} }}>
        <CheckpointsSection view={view} />
      </AppContext>,
    ));
    expect(el.textContent).toContain("Checkpoints");
    expect(el.textContent).toContain("Turn 1");
    expect(el.textContent).toContain("Refactor the header layout");
  });
});
