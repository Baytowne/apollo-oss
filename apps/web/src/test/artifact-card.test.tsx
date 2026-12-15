// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { AssistantMessageItem, ProviderArtifact, ToolCallItem, Turn } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { Store } from "../client/store";
import { ToolCard } from "../views/ToolCard";
import { artifactHeadline, artifactOf, isArtifactDeliverable } from "../views/ArtifactCard";
import { toEntries, withWorkHistory } from "../views/Trajectory";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; root = null; });

const URL_NEW = "https://claude.ai/code/artifact/4f6c2a8e-1b7d-4e0a-9c3f-2d5e8b1a7c90";
const at = "2026-11-11T17:00:00.000Z";
const tool = (over: Partial<ToolCallItem> = {}): ToolCallItem => ({
  id: "a1", threadId: "t", turnId: "turn", kind: "tool_call", createdAt: at, toolCallId: "toolu_a1", name: "Artifact", title: "Artifact", tier: "read",
  status: "completed", input: { file_path: "/Users/alex/Reports/q3.html", title: "Q3 Report", label: "Draft to legal" }, content: [], locations: [],
  output: `Published Q3 Report: ${URL_NEW} (version 1).`, error: null, startedAt: at, endedAt: at, ...over,
});
const published: ProviderArtifact = { action: "publish", url: URL_NEW, title: "Q3 Report", label: "Draft to legal", updated: false, refused: false };

async function mount(node: ReactNode) {
  const store = new Store();
  const call = (async () => ({ ok: true })) as unknown as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const render = async (n: ReactNode) => { await act(async () => root!.render(<AppContext value={{ store, call, openSettings: () => {} }}>{n}</AppContext>)); };
  await render(node);
  return { el, render };
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
const click = (b: HTMLElement | undefined) => act(async () => b!.click());

it("a published artifact shows its title, label and claude.ai link, and never embeds the page", async () => {
  const ui = await mount(<ToolCard item={tool({ artifact: published })} />);
  const card = ui.el.querySelector(".artifact-card")!;
  expect(card.querySelector(".artifact-state")!.textContent).toBe("Claude artifact · Published");
  expect(card.querySelector(".artifact-title")!.textContent).toBe("Q3 Report");
  expect(card.querySelector(".artifact-label")!.textContent).toBe("Draft to legal");
  const open = card.querySelector<HTMLAnchorElement>("a.artifact-open")!;
  expect([open.href, open.target, open.rel, open.textContent]).toEqual([URL_NEW, "_blank", "noopener noreferrer", "Open in Claude"]);
  // Nothing points at claude.ai until the owner follows the link: no frame and no src (claude.ai refuses to be framed anyway).
  expect(ui.el.querySelector("iframe")).toBeNull();
  expect(ui.el.querySelectorAll("[src]").length).toBe(0);
  expect(button(ui.el, "Preview")).toBeUndefined();
  // Input and output stay one click away.
  expect(ui.el.querySelector(".tool-body")).toBeNull();
  await click(button(ui.el, "Details"));
  expect(ui.el.querySelector(".tool-body")!.textContent).toContain("/Users/alex/Reports/q3.html");
});

it("a card recorded without the artifact field (an older core) derives the same link and title from its input and output", async () => {
  const item = tool();
  expect(item.artifact).toBeUndefined();
  expect(artifactOf(item)).toEqual(published);
  const ui = await mount(<ToolCard item={item} />);
  expect(ui.el.querySelector<HTMLAnchorElement>("a.artifact-open")!.href).toBe(URL_NEW);
  expect(ui.el.querySelector(".artifact-title")!.textContent).toBe("Q3 Report");
});

it("a refused publish says so with the grant instructions and offers no link or preview", async () => {
  const error = "Claude Code refused this Artifact publish: it needs an approval Claude Code cannot ask for inside Apollo, so nothing was published. To grant it, run claude in an interactive terminal on the Apollo host, ask it to do the same there and approve its prompt (or publish the file from claude.ai).";
  const refused = tool({
    status: "failed", input: { file_path: "/Users/alex/secret.html", title: "Secret" },
    output: "Permission to use Artifact has been denied because Claude Code is running in don't ask mode.", error,
    artifact: { action: "publish", url: null, title: "Secret", label: null, updated: false, refused: true },
  });
  const ui = await mount(<ToolCard item={refused} />);
  expect(ui.el.querySelector(".artifact-card")!.classList.contains("refused")).toBe(true);
  expect(ui.el.querySelector(".artifact-state")!.textContent).toBe("Claude artifact · Publish refused");
  expect(ui.el.querySelector(".tool-error")!.textContent).toBe(error);
  expect(ui.el.querySelector("a")).toBeNull();
  expect(button(ui.el, "Preview")).toBeUndefined();
  // The same from the recorded text alone: a refusal never reads as published.
  const old = { ...refused, artifact: undefined };
  expect(artifactOf(old)).toEqual({ action: "publish", url: null, title: "Secret", label: null, updated: false, refused: true });
  expect(artifactHeadline(old, artifactOf(old)!)).toBe("Publish refused");
});

it("only claude.ai links become links; a publish without one says it returned none", async () => {
  const ui = await mount(<ToolCard item={tool({ output: "Published: https://evil.example/code/artifact/4f6c" })} />);
  expect(ui.el.querySelector("a")).toBeNull();
  expect(ui.el.querySelector("iframe")).toBeNull();
  expect(ui.el.querySelector(".artifact-state")!.textContent).toBe("Claude artifact · Publish returned no link");
});

it("an update and a read name what happened; other tools keep their ordinary card", async () => {
  const updated = tool({ input: { file_path: "/r/plan.html", url: "https://claude.ai/artifact/9b1e7d2c4a" }, output: "Updated the Artifact at https://claude.ai/artifact/9b1e7d2c4a." });
  expect(artifactHeadline(updated, artifactOf(updated)!)).toBe("Updated");
  const ui = await mount(<ToolCard item={tool({ input: { action: "read", url: "https://claude.ai/artifact/shared1" }, output: "Totals: $4,200." })} />);
  expect(ui.el.querySelector(".artifact-state")!.textContent).toBe("Claude artifact · Read");
  expect(ui.el.querySelector<HTMLAnchorElement>("a.artifact-open")!.href).toBe("https://claude.ai/artifact/shared1");
  await ui.render(<ToolCard item={tool({ name: "ClaudeDesign", title: "Claude Design · list_projects", input: { operation: "list_projects" }, output: "[]" })} />);
  expect(ui.el.querySelector(".artifact-card")).toBeNull();
  expect(ui.el.querySelector(".tool-title")!.textContent).toBe("Claude Design · list_projects");
});

it("a published artifact stands alone in the transcript: never folded into a tool line or into finished work", () => {
  const read = (id: string): ToolCallItem => tool({ id, name: "read_file", title: `Read ${id}`, input: { path: id }, output: "x" });
  const artifact = tool({ id: "pub" });
  const listCall = tool({ id: "list", input: { action: "list" }, output: "2 artifacts" });
  const answer: AssistantMessageItem = { id: "ans", threadId: "t", turnId: "turn", kind: "assistant_message", createdAt: at, text: "Published.", complete: true };
  expect([isArtifactDeliverable(artifact), isArtifactDeliverable(listCall), isArtifactDeliverable(read("r"))]).toEqual([true, false, false]);
  const entries = toEntries([read("r1"), artifact, read("r2"), read("r3"), listCall, answer], "normal", new Set());
  expect(entries.map((e) => (e.kind === "tool_group" ? `group:${e.items.map((i) => i.id).join("+")}` : e.id))).toEqual(["r1", "pub", "group:r2+r3+list", "ans"]);
  const turn: Turn = { id: "turn", threadId: "t", index: 0, status: "completed", startedAt: at, endedAt: "2026-11-11T17:00:09.000Z", error: null };
  const shown = withWorkHistory(entries, [turn]);
  expect(shown.map((e) => (e.kind === "work_history" ? `work:${e.entries.map((x) => x.id).join("+")}` : e.id))).toEqual(["work:r1+r2", "pub", "ans"]);
});
