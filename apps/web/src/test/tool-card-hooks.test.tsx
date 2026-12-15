// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolCallItem } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ToolCard } from "../views/ToolCard";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

const base = {
  kind: "tool_call", id: "i1", threadId: "t", turnId: "u", toolCallId: "c1", name: "bash", title: "bash", tier: "exec",
  status: "in_progress", input: {}, content: [], locations: [], output: null, error: null, startedAt: "2026-12-10T08:00:00Z", endedAt: null,
} as unknown as ToolCallItem;

// The owner's crash card, 2:57 AM Dec 10: a running call that turned from a plain row into a command or diff card as its
// input streamed in skipped a hook, React error #300, and the chat view stopped drawing.
it.each([
  ["a command arrives", { ...base, input: { command: "npm test" } }],
  ["a diff arrives", { ...base, name: "edit_file", content: [{ type: "diff", path: "a.ts", oldText: "a", newText: "b" }] }],
] as [string, ToolCallItem][])("a running tool card keeps drawing when %s", async (_what, next) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const ctx = { call: (async () => null) as unknown as Call, store: new Store(), openSettings: () => {} };
  const draw = (item: ToolCallItem) => act(async () => root!.render(<AppContext value={ctx}><ToolCard item={item} /></AppContext>));
  await draw({ ...base, name: next.name });
  await draw(next);
  expect(host.querySelector(".tool-card")).not.toBeNull();
  expect(errors.mock.calls.flat().join(" ")).not.toMatch(/fewer hooks|#300|change in the order of Hooks/);
});
