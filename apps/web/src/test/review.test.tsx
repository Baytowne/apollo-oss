// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store, type ThreadView } from "../client/store";
import { AppContext } from "../context";
import { ReviewPane } from "../views/ReviewPane";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

it("labels repository-wide changes and leaves the diff folded until requested", async () => {
  const thread: Thread = { id: "t", title: "Check tests", projectRoot: "C:/work/repo", projectLabel: "repo", connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-01", usage: null };
  const view: ThreadView = { thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], loaded: true };
  const call = (async () => ({ files: [{ path: "old.txt", status: "modified", additions: 1, deletions: 0 }], diff: "diff --git a/old.txt b/old.txt\n+ unrelated" })) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><ReviewPane view={view} /></AppContext>));
  expect(el.querySelector(".work-changes-head h2")?.getAttribute("title")).toContain("All Git changes in this project folder");
  expect(el.textContent).toContain("old.txt");
  const details = el.querySelector<HTMLDetailsElement>(".review-diff")!;
  expect(details.open).toBe(false);
  await act(async () => details.querySelector("summary")!.click());
  expect(details.open).toBe(true);
});

it("lets a reviewer comment on a diff line and appends a formatted note to the chat composer", async () => {
  const thread: Thread = { id: "t-comment", title: "Review", projectRoot: "C:/work/repo", projectLabel: "repo", connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-01", usage: null };
  const view: ThreadView = { thread, turns: [], items: [], pendingApprovals: [], pendingQuestions: [], loaded: true };
  const call = (async (method: string) => {
    if (method === "plugin/git-workspaces/source/diff") {
      return { diff: "@@ -10,2 +10,2 @@\n-const a = 1;\n+const a = 2;", files: [{ path: "src/app.ts", additions: 1, deletions: 1 }] };
    }
    return { repo: true, root: "C:/work/repo", branch: "main", head: null, upstream: null, files: [{ path: "src/app.ts", status: "modified", staged: false, unstaged: true, additions: 1, deletions: 1 }], worktrees: [], base: null, branches: [], truncated: false };
  }) as unknown as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><ReviewPane view={view} /></AppContext>));
  await act(async () => {});
  const details = el.querySelector<HTMLDetailsElement>(".review-diff")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  await act(async () => {});
  const commentBtn = el.querySelector<HTMLButtonElement>("button[aria-label='Comment on line 10']")!;
  await act(async () => commentBtn.click());
  const input = el.querySelector<HTMLInputElement>(".diff-inline-comment input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Keep this as 1");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => el.querySelector<HTMLButtonElement>(".diff-inline-comment button.primary")!.click());
  expect(el.querySelector(".work-comment-notice")!.textContent).toContain("Added note on src/app.ts:10 to composer");
});
