// @vitest-environment jsdom
// Desk depth 2 (docs/design/claude-code-desk/DEPTH2.md): the Worktree block and its actions, the delete guard, the
// new session's worktree toggle, rewind (sheet, composer, banner, the deleted/created pair), commands (slash menu, run,
// chips, the Commands screen) and the Instructions section, against a fake core.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CommandInfo_v1, InstructionFile_v1, Item, QueuedMessage, RewindPreview_v1, SessionWorktree_v1, Thread, UserMessageItem, WorktreePreview_v1, WorktreeStatus_v1 } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ThreadMenu } from "../App";
import { Composer } from "../views/Composer";
import { NewChat } from "../views/NewChat";
import { QueueChips } from "../views/QueueChips";
import { Trajectory } from "../views/Trajectory";
import { OPEN_WORKTREE_EVENT, WorktreeBlock } from "../views/desk/Worktree";
import { RewindBanner, RewindSheet, choiceText } from "../views/desk/Rewind";
import { CommandsScreen, openCommand, unsupportedText } from "../views/desk/Commands";
import { InstructionsBody, readOnlyText, relativePath } from "../views/desk/Instructions";
import { ownerCommands, parseSlash, COMMANDS } from "../views/slash";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// jsdom has no layout; give the transcript's virtualizer a viewport so it renders rows.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => { for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 }); });
afterAll(() => { sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p))); });

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

const at = "2026-12-11T15:00:00.000Z";
const base: Thread = { id: "t1", title: "Work", projectRoot: "/repo", projectLabel: "repo", connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
const wt: SessionWorktree_v1 = { id: "t1-abc", branch: "apollo/session-t1-abc", worktree: "/wt/repo", repoRoot: "/repo", checkoutRoot: "/repo", baseHead: "abcdef1234567", baseTree: "tree0", carried: 1, excluded: [], excludedCount: 0, ignoredCount: 0, createdAt: at, applied: null };
const inWt: Thread = { ...base, projectRoot: "/wt/repo", worktree_v1: wt };
const status = (over: Partial<WorktreeStatus_v1> = {}): WorktreeStatus_v1 => ({ worktree: wt, state: "ready", files: 3, added: 1, modified: 1, deleted: 1, conflicts: ["src/a.ts"], blocked: [], notes: ["The checkout's HEAD moved since base."], unapplied: true, ...over });
const preview: WorktreePreview_v1 = {
  worktree: wt, resultTree: "tree9", state: "ready",
  files: [{ path: "src/a.ts", change: "modified", parent: "drifted" }, { path: "new.txt", change: "added", parent: "unchanged" }, { path: "old.txt", change: "deleted", parent: "unchanged" }],
  conflicts: ["src/a.ts"], excluded: [], sessionCommits: false, blocked: [], notes: [], stat: "",
};

type Reply = (method: string, params: unknown) => unknown;
async function mount(node: ReactNode, reply: Reply = () => ({ ok: true }), setup?: (s: Store) => void) {
  const store = new Store();
  store.patch({
    connState: "open",
    connections: [{ id: "local", kind: "local", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }],
    models: [{ id: "m", provider: "p", contextWindow: null }],
    defaultModel: "m",
  });
  setup?.(store);
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    const r = reply(method, params);
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as Call;
  const settings: (string | undefined)[] = [];
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: (s) => void settings.push(s), openThread: () => {} }}>{n}</AppContext>));
  await render(node);
  const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
  await flush();
  const byText = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === text) ?? null;
  const click = async (b: HTMLElement | null) => { expect(b).not.toBeNull(); await act(async () => b!.click()); await flush(); };
  const methods = (m: string) => calls.filter((c) => c.method === m).map((c) => c.params);
  return { el, store, calls, settings, render, flush, byText, click, methods };
}

async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (el: Element, key: string) => act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

describe("worktree block", () => {
  it("shows the branch, base and status with counts, conflicts and notes", async () => {
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) => (m === "thread/worktree/status" ? status() : {}));
    const block = ui.el.querySelector('[role="group"][aria-label="Worktree"]')!;
    expect(ui.methods("thread/worktree/status")).toEqual([{ threadId: "t1" }]);
    expect(block.textContent).toContain("apollo/session-t1-abc");
    expect(block.textContent).toContain("abcdef1 · repo");
    expect(block.querySelector(".dk2-wt-counts")!.textContent).toBe("3 files changed+1 added~1 modified−1 deleted");
    expect(block.textContent).toContain("Also changed in your checkout: src/a.ts.");
    expect(block.textContent).toContain("The checkout's HEAD moved since base.");
    expect(block.querySelector(".dk2-badge")!.textContent).toBe("Not applied");
  });

  it("reads the status again when a turn ends", async () => {
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) => (m === "thread/worktree/status" ? status() : {}));
    await ui.render(<WorktreeBlock thread={inWt} ended={1} onReview={() => {}} />);
    await ui.flush();
    expect(ui.methods("thread/worktree/status")).toHaveLength(2);
  });

  it("Review lists each file with its change and opens it in Changes with this session's edits", async () => {
    const opened: unknown[] = [];
    const diff = { path: "/wt/repo/new.txt", oldText: "", newText: "hi\n", added: 1, removed: 0 } as never;
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={(f) => void opened.push(f)} edited={[{ path: "/wt/repo/new.txt", diffs: [diff] }]} />,
      (m) => (m === "thread/worktree/status" ? status() : m === "thread/worktree/preview" ? preview : {}));
    await ui.click(ui.byText("Review"));
    const rows = [...ui.el.querySelectorAll<HTMLButtonElement>(".dk2-wt-review .dk2-file")];
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
      "Modified: src/a.ts, also changed in your checkout. Open in Changes",
      "Added: new.txt. Open in Changes",
      "Deleted: old.txt. Open in Changes",
    ]);
    await ui.click(rows[1]!);
    expect(opened).toEqual([{ path: "/wt/repo/new.txt", diffs: [diff] }]);
  });

  it("Apply asks first, passes the preview's resultTree and says what it wrote, skipped and could not match", async () => {
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) =>
      m === "thread/worktree/status" ? status() : m === "thread/worktree/preview" ? preview
        : m === "thread/worktree/apply" ? { status: "applied", resultTree: "tree9", written: ["src/a.ts", "new.txt"], skippedSame: ["old.txt"], mismatched: ["x.txt"], thread: inWt } : {});
    await ui.click(ui.byText("Apply to checkout"));
    expect(ui.methods("thread/worktree/apply")).toEqual([]);
    expect(ui.el.querySelector('[aria-label="Apply to checkout"][role="group"]')!.textContent).toContain("Write 3 files into /repo? Nothing is committed");
    await ui.click(ui.byText("Apply"));
    expect(ui.methods("thread/worktree/apply")).toEqual([{ threadId: "t1", resultTree: "tree9" }]);
    expect(ui.el.querySelector('[role="status"].dk2-done')!.textContent).toBe("Applied to repo: wrote 2 files (src/a.ts, new.txt). 1 file was already the same: old.txt. 1 file changed while writing, so check it: x.txt. Nothing was committed.");
  });

  it("Apply waits for the run to end and shows why it is blocked", async () => {
    const ui = await mount(<WorktreeBlock thread={{ ...inWt, status: "running" }} ended={0} onReview={() => {}} />, (m) => (m === "thread/worktree/status" ? status() : {}));
    expect(ui.byText("Apply to checkout")!.disabled).toBe(true);
    expect(ui.byText("Apply to checkout")!.title).toBe("Available when the run ends");
    expect(ui.el.textContent).toContain("Apply, undo and remove wait until the run ends.");
    await ui.render(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />);
    const blocked = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) => (m === "thread/worktree/status" ? status({ blocked: ["src/a.ts was changed in the checkout too"] }) : {}));
    expect(blocked.el.textContent).toContain("Can't apply: src/a.ts was changed in the checkout too");
  });

  it("Undo apply shows after an apply and says what it put back", async () => {
    const applied = { ...inWt, worktree_v1: { ...wt, applied: { resultTree: "tree9", at, files: 2 } } };
    const ui = await mount(<WorktreeBlock thread={applied} ended={0} onReview={() => {}} />, (m) =>
      m === "thread/worktree/status" ? status({ state: "applied", unapplied: false }) : m === "thread/worktree/undo" ? { restored: ["src/a.ts", "new.txt"], alreadyBefore: [], mismatched: [], thread: inWt } : {});
    expect(ui.el.querySelector(".dk2-badge")!.textContent).toBe("Applied");
    await ui.click(ui.byText("Undo apply"));
    expect(ui.methods("thread/worktree/undo")).toEqual([{ threadId: "t1" }]);
    expect(ui.el.textContent).toContain("Undid the apply: put back 2 files (src/a.ts, new.txt).");
  });

  it("Remove with unapplied work asks first, then sends discard and says the work stays as a ref", async () => {
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) =>
      m === "thread/worktree/status" ? status() : m === "thread/worktree/remove" ? { worktree: "/wt/repo", branchDeleted: true, keptRefs: ["refs/apollo/sessions/t1-abc/discarded"], removedIgnored: [], thread: base } : {});
    await ui.click(ui.byText("Remove worktree…"));
    const confirm = ui.el.querySelector('[aria-label="Remove worktree with unapplied work"]')!;
    expect(confirm.textContent).toContain("This worktree has work that isn't in your checkout (3 files). Remove it anyway? The work stays recoverable as a Git ref (refs/apollo/sessions/t1-abc/discarded).");
    expect(ui.methods("thread/worktree/remove")).toEqual([]);
    await ui.click(ui.byText("Remove and keep as a ref"));
    expect(ui.methods("thread/worktree/remove")).toEqual([{ threadId: "t1", discard: true }]);
    // The session left its worktree: the block goes, the result stays where the owner looked.
    await ui.render(<WorktreeBlock thread={base} ended={0} onReview={() => {}} />);
    expect(ui.el.textContent).toBe("Removed the worktree. This session works in /repo again. Its work is kept as the Git ref refs/apollo/sessions/t1-abc/discarded.");
  });

  it("Remove with nothing unapplied removes without discard, and a refusal is shown", async () => {
    let refuse = true;
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) =>
      m === "thread/worktree/status" ? status({ files: 0, added: 0, modified: 0, deleted: 0, conflicts: [], notes: [], unapplied: false })
        : m === "thread/worktree/remove" ? (refuse ? new Error("The session's worktree has unapplied work; remove it with Discard to drop it.") : {}) : {});
    expect(ui.el.textContent).toContain("No changes from the base yet.");
    await ui.click(ui.byText("Remove worktree…"));
    await ui.click(ui.byText("Remove"));
    expect(ui.methods("thread/worktree/remove")).toEqual([{ threadId: "t1" }]);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Remove failed: The session's worktree has unapplied work; remove it with Discard to drop it.");
    refuse = false;
  });

  it("says plainly when the status can't be read, with Retry", async () => {
    let fail = true;
    const ui = await mount(<WorktreeBlock thread={inWt} ended={0} onReview={() => {}} />, (m) => (m === "thread/worktree/status" ? (fail ? new Error("Session worktrees need the git-workspaces plugin, which is not running.") : status()) : {}));
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("Couldn't read the worktree's status: Session worktrees need the git-workspaces plugin, which is not running.");
    fail = false;
    await ui.click(ui.byText("Retry"));
    expect(ui.el.querySelector(".dk2-wt-counts")).not.toBeNull();
  });
});

describe("session menu: worktree, rewinds and the delete guard", () => {
  const menu = (thread: Thread) => <ThreadMenu thread={thread} density="normal" onDensity={() => {}} onFind={() => {}} onOpen={() => {}} />;
  const openMenu = async (ui: Awaited<ReturnType<typeof mount>>) => ui.click(ui.el.querySelector<HTMLButtonElement>('button[aria-label="More for this chat"]'));

  it("Work in a worktree creates one while idle and opens its block; it waits while running", async () => {
    const opened: string[] = [];
    const listen = (e: Event) => void opened.push((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_WORKTREE_EVENT, listen);
    const ui = await mount(menu(base), (m) => (m === "thread/worktree/create" ? { thread: inWt, worktree: wt } : {}));
    await openMenu(ui);
    await ui.click(ui.byText("Work in a worktree"));
    expect(ui.methods("thread/worktree/create")).toEqual([{ threadId: "t1" }]);
    expect(opened).toEqual(["t1"]);
    await ui.render(menu({ ...base, status: "running" }));
    await openMenu(ui);
    expect(ui.byText("Work in a worktree")!.disabled).toBe(true);
    expect(ui.byText("Work in a worktree")!.title).toBe("Available when the run ends");
    window.removeEventListener(OPEN_WORKTREE_EVENT, listen);
  });

  it("a failed create says why in the menu", async () => {
    const ui = await mount(menu(base), (m) => (m === "thread/worktree/create" ? new Error("The session's project folder is not in a Git repository, so it cannot have a worktree.") : {}));
    await openMenu(ui);
    await ui.click(ui.byText("Work in a worktree"));
    expect(ui.el.querySelector('.menu [role="alert"]')!.textContent).toBe("The session's project folder is not in a Git repository, so it cannot have a worktree.");
  });

  it("a refused delete shows the core's reason and offers the Worktree block", async () => {
    const reason = "Not deleted: this session works in its own worktree (/wt/repo) and it could not be removed without losing work. Apply its changes or remove the worktree from the session menu first.";
    const opened: string[] = [];
    const listen = (e: Event) => void opened.push((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_WORKTREE_EVENT, listen);
    const ui = await mount(menu(inWt), (m) => (m === "thread/delete" ? new Error(reason) : {}));
    await openMenu(ui);
    await ui.click(ui.byText("Delete chat…"));
    await ui.click(ui.byText("Delete"));
    const guard = ui.el.querySelector('[role="alertdialog"][aria-label="Not deleted"]')!;
    expect(guard.textContent).toContain(reason);
    await ui.click(ui.byText("Open the Worktree block"));
    expect(opened).toEqual(["t1"]);
    expect(ui.el.querySelector('[role="alertdialog"]')).toBeNull();
    window.removeEventListener(OPEN_WORKTREE_EVENT, listen);
  });

  it("Rewinds lists every rewind with Undo for the newest and Restore as a new session", async () => {
    const r1 = { id: "r1", at, mode: "both" as const, itemId: "u2", preview: "Second message", turnsRemoved: 2, backupTree: "b1", undoneAt: null };
    const r0 = { id: "r0", at, mode: "code" as const, itemId: "u1", preview: "First message", turnsRemoved: 0, backupTree: "b0", undoneAt: at };
    const thread = { ...base, lastRewind_v1: r1 };
    const ui = await mount(menu(thread), (m) => (m === "thread/rewind/list" ? { rewinds: [r1, r0] } : m === "thread/rewind/undo" ? { rewind: r1, thread: { ...base, id: "fork" }, code: null } : {}));
    await openMenu(ui);
    await ui.click(ui.byText("Rewinds…"));
    const rows = [...document.querySelectorAll(".dk2-rewind")];
    expect(rows).toHaveLength(2);
    expect(ui.byText("Undo", rows[0]!)).not.toBeNull();
    expect(ui.byText("Undo", rows[1]!)).toBeNull();
    expect(ui.byText("Restore as a new session", rows[1]!)!.disabled).toBe(true);
    await ui.click(ui.byText("Restore as a new session", rows[0]!));
    expect(ui.methods("thread/rewind/undo")).toEqual([{ threadId: "t1", rewindId: "r1", asFork: true }]);
  });
});

describe("rewind", () => {
  const user = (id: string, text: string, turnId: string, over: Partial<UserMessageItem> = {}): UserMessageItem => ({ id, threadId: "t1", turnId, createdAt: at, kind: "user_message", text, ...over });
  const att = { id: "a1", name: "trace.txt", mimeType: "text/plain", size: 12 };
  const msg = user("u1", "Fix the login bug", "turn1", { attachments: [att] });
  const pv = (code: RewindPreview_v1["code"]): RewindPreview_v1 => ({ itemId: "u1", turnId: "turn1", turnIndex: 0, text: msg.text, attachments: [att], turnsRemoved: 3, itemsRemoved: 41, code });
  const codeOk = { available: true as const, tree: "t0", files: [{ path: "a.txt", status: "modified" as const }, { path: "b.txt", status: "added" as const }, { path: "c.txt", status: "deleted" as const }, { path: "d.txt", status: "modified" as const }] };

  it("says what each choice does with the preview's numbers", () => {
    expect(choiceText(pv(codeOk), "both")).toBe("Removes 3 turns and 41 items from the conversation, and restores 4 files.");
    expect(choiceText(pv(codeOk), "conversation")).toBe("Removes 3 turns and 41 items from the conversation. Files stay as they are.");
    expect(choiceText(pv(codeOk), "code")).toBe("Restores 4 files to before this message. The conversation stays.");
  });

  it("offers three choices; a conversation rewind puts the message and its files back in the composer, unsent", async () => {
    const ui = await mount(<><Composer thread={base} /><RewindSheet thread={base} item={msg} onClose={() => {}} /></>, (m, p) =>
      m === "thread/rewind/preview" ? pv(codeOk)
        : m === "thread/rewind" ? { rewind: { id: "r1", at, mode: (p as { mode: string }).mode, itemId: "u1", preview: msg.text, turnsRemoved: 3, backupTree: null, undoneAt: null }, text: msg.text, attachments: [att], thread: base, code: null } : {});
    expect(ui.methods("thread/rewind/preview")).toEqual([{ threadId: "t1", itemId: "u1" }]);
    const choices = [...document.querySelectorAll<HTMLButtonElement>(".dk2-choice")];
    expect(choices.map((c) => [c.querySelector(".dk2-choice-l")!.textContent, c.disabled])).toEqual([["Code and conversation", false], ["Conversation only", false], ["Code only", false]]);
    await ui.click(choices[1]!);
    expect(ui.methods("thread/rewind")).toEqual([{ threadId: "t1", itemId: "u1", mode: "conversation" }]);
    expect(ui.el.querySelector("textarea")!.value).toBe("Fix the login bug");
    expect(ui.el.querySelector(".attachment-chip")!.textContent).toContain("trace.txt");
    expect(ui.methods("thread/prompt")).toEqual([]);
  });

  it("disables both code choices with the reason when code can't be restored, and shows a refusal", async () => {
    const reason = "Files changed since this session's last reply ended (a.txt); rewinding the code would overwrite those changes, so nothing was restored.";
    const ui = await mount(<RewindSheet thread={base} item={msg} onClose={() => {}} />, (m) =>
      m === "thread/rewind/preview" ? pv({ available: false, reason }) : m === "thread/rewind" ? new Error("This session is working; stop it or wait for it to finish before rewinding.") : {});
    const choices = [...document.querySelectorAll<HTMLButtonElement>(".dk2-choice")];
    expect(choices.map((c) => c.disabled)).toEqual([true, false, true]);
    expect(document.getElementById("dk2-code-why")!.textContent).toBe(`Code can't be rewound: ${reason}`);
    await ui.click(choices[1]!);
    expect(document.querySelector('.dk2-sheet [role="alert"]')!.textContent).toBe("This session is working; stop it or wait for it to finish before rewinding.");
  });

  it("while a reply runs every choice waits, with the reason", async () => {
    await mount(<RewindSheet thread={{ ...base, status: "running" }} item={msg} onClose={() => {}} />, (m) => (m === "thread/rewind/preview" ? pv(codeOk) : {}));
    expect([...document.querySelectorAll<HTMLButtonElement>(".dk2-choice")].every((c) => c.disabled)).toBe(true);
    expect(document.querySelector(".dk2-sheet .dk2-warn")!.textContent).toContain("Rewind works once the reply ends");
  });

  it("the hover action opens the sheet on a message that started its turn and explains a steer", async () => {
    const steer = user("u2", "also check the logout", "turn1", { steered: true });
    const items: Item[] = [msg, steer];
    const ui = await mount(<Trajectory items={items} density="normal" view={{ thread: base, turns: [], items, pendingApprovals: [], pendingQuestions: [], loaded: true }} />, (m) => (m === "thread/rewind/preview" ? pv(codeOk) : {}));
    const buttons = [...ui.el.querySelectorAll<HTMLButtonElement>('button[aria-label="Rewind to here"]')];
    expect(buttons).toHaveLength(2);
    expect(buttons[1]!.getAttribute("aria-disabled")).toBe("true");
    expect(buttons[1]!.title).toContain("sent into a running reply");
    await ui.click(buttons[1]!);
    expect(document.querySelector(".dk2-sheet")).toBeNull();
    await ui.click(buttons[0]!);
    expect(document.querySelector('dialog[aria-label="Rewind to here"]')).not.toBeNull();
  });

  it("after Undo the message leaves the composer again, unless it was edited", async () => {
    const last = { id: "r1", at, mode: "conversation" as const, itemId: "u1", preview: msg.text, turnsRemoved: 1, backupTree: null, undoneAt: null };
    const reply: Reply = (m) => m === "thread/rewind/preview" ? pv(codeOk)
      : m === "thread/rewind" ? { rewind: last, text: msg.text, attachments: [], thread: base, code: null }
        : m === "thread/rewind/undo" ? { rewind: { ...last, undoneAt: at }, thread: base, code: null } : {};
    const ui = await mount(<><Composer thread={base} /><RewindSheet thread={base} item={msg} onClose={() => {}} /></>, reply);
    await ui.click(document.querySelectorAll<HTMLButtonElement>(".dk2-choice")[1]!);
    const area = ui.el.querySelector("textarea")!;
    expect(area.value).toBe("Fix the login bug");
    await ui.render(<><Composer thread={{ ...base, lastRewind_v1: last }} /><RewindBanner thread={{ ...base, lastRewind_v1: last }} /></>);
    await ui.click(ui.byText("Undo"));
    expect(area.value).toBe("");
  });

  it("the banner shows while lastRewind_v1 is set and Undo calls thread/rewind/undo", async () => {
    const last = { id: "r1", at, mode: "both" as const, itemId: "u1", preview: "Fix the login bug", turnsRemoved: 3, backupTree: "b", undoneAt: null };
    const ui = await mount(<RewindBanner thread={{ ...base, lastRewind_v1: last }} />, () => ({ rewind: { ...last, undoneAt: at }, thread: base, code: null }));
    expect(ui.el.textContent).toBe("Rewound to “Fix the login bug”·Undo");
    await ui.click(ui.byText("Undo"));
    expect(ui.methods("thread/rewind/undo")).toEqual([{ threadId: "t1" }]);
    await ui.render(<RewindBanner thread={base} />);
    expect(ui.el.textContent).toBe("");
  });

  it("keeps the open session across the thread/deleted + thread/created pair a rewind sends, and reloads it", () => {
    const store = new Store();
    store.applySnapshot({ thread: base, turns: [], items: [msg], pendingApprovals: [], pendingQuestions: [], seq: 1 });
    const done = store.expectReset("t1");
    store.apply({ seq: 2, threadId: "t1", event: { type: "thread/deleted", threadId: "t1" } } as never);
    expect(store.getState().threads.t1?.resetting).toBe(true);
    expect(store.getState().threads.t1?.items).toEqual([msg]);
    store.apply({ seq: 3, event: { type: "thread/created", thread: { ...base, lastRewind_v1: null } } } as never);
    const v = store.getState().threads.t1!;
    expect([v.loaded, v.items, v.resetting, v.resetCount]).toEqual([false, [], undefined, 1]);
    done();
    // An ordinary delete still removes the chat.
    store.apply({ seq: 4, threadId: "t1", event: { type: "thread/deleted", threadId: "t1" } } as never);
    expect(store.getState().threads.t1).toBeUndefined();
  });
});

describe("commands", () => {
  const cmd = (name: string, source: CommandInfo_v1["source"], over: Partial<CommandInfo_v1> = {}): CommandInfo_v1 => ({
    name, description: `${name} desc`, argumentHint: null, source, path: `/p/${name}.md`, location: source === "personal" ? "core" : "thread", editable: source === "project" || source === "personal", unsupported: [], ...over,
  });
  const list = {
    commands: [cmd("compact", "project"), cmd("fe:card", "project", { argumentHint: "<name>" }), cmd("fix", "claude-project"), cmd("standup", "personal")],
    shadowed: [cmd("standup", "claude-project", { unsupported: ["model"] })],
    errors: [{ path: "/repo/.apollo/commands/bad.md", error: "larger than 64 KB" }],
  };

  it("lists the owner's commands after the built-ins with their source; a built-in wins a shared name and says so", async () => {
    const ui = await mount(<Composer thread={base} />, (m) => (m === "commands/list" ? list : m === "profile/skills" ? { skills: [] } : m === "commands/get" ? { command: list.shadowed[0], body: "x", raw: "x" } : {}));
    const area = ui.el.querySelector("textarea")!;
    await typeInto(area, "/");
    await ui.flush();
    expect(ui.methods("commands/list")).toEqual([{ threadId: "t1" }]);
    const rows = [...ui.el.querySelectorAll(".slash-item")];
    const row = (n: string) => rows.filter((r) => r.querySelector(".slash-name")!.textContent === `/${n}`);
    expect(row("fe:card")[0]!.querySelector(".dk2-slash-src")!.textContent).toBe("Project");
    expect(row("fix")[0]!.querySelector(".dk2-slash-src")!.textContent).toBe("Claude Code");
    expect(row("standup")[0]!.querySelector(".dk2-slash-src")!.textContent).toBe("Personal");
    const shadowed = row("compact")[1]!;
    // A command a built-in shadows still opens, to rename it.
    expect(shadowed.getAttribute("aria-disabled")).toBeNull();
    expect(shadowed.querySelector(".slash-desc")!.textContent).toBe("The built-in /compact wins this name; open it to rename it");
    // A command another command shadows is listed with its source and opens in Settings → Commands; it never runs.
    const loser = row("standup")[1]! as HTMLElement;
    expect(loser.querySelector(".dk2-slash-src")!.textContent).toBe("Claude Code");
    expect(loser.querySelector(".slash-desc")!.textContent).toBe("Not used: the personal /standup wins. Open it to read or copy it");
    await ui.click(loser);
    expect(ui.settings).toEqual(["commands"]);
    expect(ui.methods("thread/command/run")).toEqual([]);
    expect(area.value).toBe("");
    // Settings → Commands then shows that command, fetched by its source.
    await ui.render(<CommandsScreen thread={base} />);
    expect(ui.methods("commands/get")).toEqual([{ threadId: "t1", name: "standup", source: "claude-project" }]);
  });

  it("sends /name arguments through thread/command/run, and a built-in still runs as itself", async () => {
    const ui = await mount(<Composer thread={base} />, (m) => (m === "commands/list" ? list : m === "profile/skills" ? { skills: [] } : m === "thread/command/run" ? { turnId: "turn2", queued: null, text: "x" } : {}));
    const area = ui.el.querySelector("textarea")!;
    await typeInto(area, "/fe:card Hero big");
    await ui.flush();
    await press(area, "Enter");
    await ui.flush();
    expect(ui.methods("thread/command/run")).toEqual([{ threadId: "t1", name: "fe:card", arguments: "Hero big" }]);
    expect(area.value).toBe("");
    expect(parseSlash([...COMMANDS, ...ownerCommands(list.commands)], "/compact")!.command).toBe(COMMANDS.find((c) => c.name === "compact"));
  });

  it("lists the owner's commands first, where \"/\" shows them, and a shadowed one after its built-in", async () => {
    const ui = await mount(<Composer thread={base} />, (m) => (m === "commands/list" ? list : m === "profile/skills" ? { skills: [] } : {}));
    await typeInto(ui.el.querySelector("textarea")!, "/");
    await ui.flush();
    const names = [...ui.el.querySelectorAll(".slash-item .slash-name")].map((n) => n.textContent);
    expect(names.slice(0, 3)).toEqual(["/fe:card", "/fix", "/standup"]);
    expect(names.indexOf("/compact")).toBeLessThan(names.lastIndexOf("/compact"));
    const rows = [...ui.el.querySelectorAll(".slash-item")];
    expect(rows[names.lastIndexOf("/compact")]!.classList.contains("opens")).toBe(true);
    // Typing a shadowed name runs the winner: parseSlash never sees the shadowed rows.
    expect(names.filter((n) => n === "/standup")).toHaveLength(2);
  });

  it("a failed run puts the command back in the box and says why", async () => {
    const ui = await mount(<Composer thread={base} />, (m) => (m === "commands/list" ? list : m === "profile/skills" ? { skills: [] } : m === "thread/command/run" ? new Error("No command named /fix here.") : {}));
    const area = ui.el.querySelector("textarea")!;
    await typeInto(area, "/fix the header");
    await ui.flush();
    await press(area, "Enter");
    await ui.flush();
    expect(area.value).toBe("/fix the header");
    expect(ui.el.querySelector(".slash-error")!.textContent).toContain("/fix: No command named /fix here. The command is back in the box.");
  });

  it("shows /name arguments as a chip on a message and a queued message, the expanded text one click away", async () => {
    const sent: Item = { id: "u1", threadId: "t1", turnId: "turn1", createdAt: at, kind: "user_message", text: "Make a card called Hero (Hero big).", command_v1: { name: "fe:card", arguments: "Hero big", source: "project" } };
    const ui = await mount(<Trajectory items={[sent]} density="normal" view={{ thread: base, turns: [], items: [sent], pendingApprovals: [], pendingQuestions: [], loaded: true }} />);
    const chip = ui.el.querySelector<HTMLButtonElement>(".dk2-cmd-chip")!;
    expect(chip.textContent).toBe("/fe:card Hero big");
    expect(ui.el.querySelector(".msg.user .bubble")).toBeNull();
    await ui.click(chip);
    expect(ui.el.querySelector(".dk2-cmd-text")!.textContent).toBe("Make a card called Hero (Hero big).");
    const q: QueuedMessage = { id: "q1", text: "Fix the header", createdAt: at, command_v1: { name: "fix", arguments: "the header", source: "claude-project" } };
    const edited: QueuedMessage[] = [];
    await ui.render(<QueueChips queue={[q]} onSteer={() => {}} onEdit={(x) => void edited.push(x)} onRemove={() => {}} />);
    expect(ui.el.querySelector(".queue-chip.command .queue-chip-text")!.textContent).toBe("/fix the header");
    await ui.click(ui.el.querySelector<HTMLButtonElement>(".queue-chip-expand"));
    expect(ui.el.querySelector(".queue-chip-expanded")!.textContent).toBe("Fix the header");
  });

  it("says each ignored key plainly", () => {
    expect(unsupportedText("model")).toBe("model: is ignored: Apollo can't switch the model for one message.");
    expect(unsupportedText("shell lines (!`…`)")).toBe("Shell lines (!`…`) are sent as written: Apollo doesn't run them before the message.");
    expect(unsupportedText("argument-schema")).toBe("argument-schema: is ignored: Apollo doesn't use this setting.");
  });
});

describe("Commands screen", () => {
  const cmd = (name: string, source: CommandInfo_v1["source"], over: Partial<CommandInfo_v1> = {}): CommandInfo_v1 => ({
    name, description: `${name} desc`, argumentHint: null, source, path: `/repo/.apollo/commands/${name}.md`, location: "thread", editable: source === "project" || source === "personal", unsupported: [], ...over,
  });
  const list = {
    commands: [cmd("review", "project", { argumentHint: "<file>" }), cmd("fix", "claude-project", { unsupported: ["model", "allowed-tools"] }), cmd("standup", "personal")],
    shadowed: [cmd("standup", "claude-personal")],
    errors: [{ path: "/repo/.apollo/commands/bad.md", error: "larger than 64 KB" }],
  };
  const reply: Reply = (m, p) => {
    const name = (p as { name?: string }).name;
    if (m === "commands/list") return list;
    if (m === "commands/get" && name === "review") return { command: list.commands[0], body: "Review $1 closely.", raw: "---\ndescription: review desc\nargument-hint: <file>\n---\n\nReview $1 closely.\n" };
    if (m === "commands/get" && name === "fix") return { command: list.commands[1], body: "Fix $ARGUMENTS\n", raw: "---\nmodel: opus\nallowed-tools: Bash\n---\nFix $ARGUMENTS\n" };
    if (m === "commands/save") return { command: cmd(name!, (p as { scope: "project" }).scope) };
    if (m === "commands/delete") return { ok: true, path: "/x" };
    return {};
  };

  it("groups by source, shows read errors and shadowed names, and New saves a project command", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, reply);
    expect([...ui.el.querySelectorAll(".dk2-group h4")].map((h) => h.textContent)).toEqual(["Project", "Personal", "Claude Code"]);
    expect(ui.el.textContent).toContain("Couldn't read /repo/.apollo/commands/bad.md: larger than 64 KB");
    const shadowed = ui.el.querySelector(".dk2-cmd-row.shadowed")!;
    expect(shadowed.textContent).toContain("Not used: the personal /standup wins");
    await ui.click(ui.byText("New command"));
    const [name, desc, hint] = [...ui.el.querySelectorAll<HTMLInputElement>(".dk2-field input:not([type=radio])")];
    await typeInto(name!, "fe:card");
    await typeInto(desc!, "Make a card");
    await typeInto(hint!, "<name>");
    await typeInto(ui.el.querySelector("textarea")!, "Make a card called $1.");
    expect(ui.el.textContent).toContain("$ARGUMENTS is everything typed after the name; $1 to $9 are its words");
    await ui.click(ui.byText("Save"));
    expect(ui.methods("commands/save")).toEqual([{ threadId: "t1", scope: "project", name: "fe:card", body: "Make a card called $1.", description: "Make a card", argumentHint: "<name>" }]);
  });

  it("says when a built-in wins a command's name", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, (m) => (m === "commands/list" ? { commands: [cmd("compact", "project")], shadowed: [], errors: [] } : {}));
    expect(ui.el.querySelector(".dk2-cmd-row")!.textContent).toContain("Built-in /compact wins");
  });

  it("Project scope needs a session with a folder", async () => {
    const ui = await mount(<CommandsScreen thread={null} />, reply);
    expect(ui.methods("commands/list")).toEqual([{}]);
    await ui.click(ui.byText("New command"));
    const radios = [...ui.el.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => [r.parentElement!.textContent, r.checked, r.disabled])).toEqual([["Project", false, true], ["Personal (every project)", true, false]]);
    expect(ui.el.textContent).toContain("Project commands need an open session with a project folder.");
  });

  it("opens a command from its file, renames it with previousName and deletes it after asking", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, reply);
    await ui.click(ui.el.querySelector<HTMLButtonElement>(".dk2-cmd-row"));
    expect(ui.methods("commands/get")).toEqual([{ threadId: "t1", name: "review", source: "project" }]);
    const [name, desc, hint] = [...ui.el.querySelectorAll<HTMLInputElement>(".dk2-field input:not([type=radio])")];
    expect([name!.value, desc!.value, hint!.value, ui.el.querySelector("textarea")!.value]).toEqual(["review", "review desc", "<file>", "Review $1 closely."]);
    await typeInto(name!, "code:review");
    await ui.click(ui.byText("Save"));
    expect(ui.methods("commands/save")).toEqual([{ threadId: "t1", scope: "project", name: "code:review", body: "Review $1 closely.", description: "review desc", argumentHint: "<file>", previousName: "review" }]);
    await ui.click(ui.el.querySelector<HTMLButtonElement>(".dk2-cmd-row"));
    await ui.click(ui.byText("Delete…"));
    expect(ui.methods("commands/delete")).toEqual([]);
    expect(ui.el.querySelector('[aria-label="Delete command"]')!.textContent).toContain("Delete /review? Its file is removed.");
    await ui.click(ui.byText("Delete"));
    expect(ui.methods("commands/delete")).toEqual([{ threadId: "t1", scope: "project", name: "review" }]);
  });

  it("refuses to save a new command over an existing one of the same name", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, reply);
    await ui.click(ui.byText("New command"));
    await typeInto(ui.el.querySelector<HTMLInputElement>(".dk2-field input")!, "review");
    await typeInto(ui.el.querySelector("textarea")!, "Again");
    await ui.click(ui.byText("Save"));
    expect(ui.methods("commands/save")).toEqual([]);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Not saved: a project command named /review already exists. Pick another name or edit that one.");
  });

  it("opens Claude Code's commands read only, with the ignored keys and Copy to Apollo", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, reply);
    await ui.click([...ui.el.querySelectorAll<HTMLButtonElement>(".dk2-cmd-row")].find((b) => b.textContent!.startsWith("/fix"))!);
    expect(ui.el.querySelector('[role="form"]')!.getAttribute("aria-label")).toBe("/fix (read only)");
    expect([...ui.el.querySelectorAll(".dk2-unsupported li")].map((l) => l.textContent)).toEqual([
      "model: is ignored: Apollo can't switch the model for one message.",
      "allowed-tools: is ignored: every message uses the session's permission mode.",
    ]);
    expect(ui.el.querySelector("textarea")!.readOnly).toBe(true);
    expect(ui.byText("Save")).toBeNull();
    await ui.click(ui.byText("Copy to Apollo"));
    expect(ui.methods("commands/save")).toEqual([{ threadId: "t1", scope: "project", name: "fix", body: "Fix $ARGUMENTS\n" }]);
    expect(ui.el.querySelector(".dk2-done")!.textContent).toContain("Apollo's copy now wins over the Claude Code one");
  });

  it("a shadowed Claude Code command opens by its source, read only; Copy to Apollo refuses to replace the owner's own", async () => {
    const ui = await mount(<CommandsScreen thread={base} />, (m, p) => (m === "commands/get" && (p as { source?: string }).source === "claude-personal"
      ? { command: list.shadowed[0], body: "Claude standup\n", raw: "Claude standup\n" } : reply(m, p)));
    await ui.click(ui.el.querySelector<HTMLButtonElement>(".dk2-cmd-row.shadowed"));
    expect(ui.methods("commands/get")).toEqual([{ threadId: "t1", name: "standup", source: "claude-personal" }]);
    expect(ui.el.querySelector('[role="form"]')!.getAttribute("aria-label")).toBe("/standup (read only)");
    expect(ui.el.querySelector("textarea")!.value).toBe("Claude standup\n");
    expect(ui.el.querySelector("textarea")!.readOnly).toBe(true);
    // /standup is taken by the owner's personal command only, so the project copy is free; a taken name is refused.
    const name = ui.el.querySelector<HTMLInputElement>(".dk2-field input")!;
    await typeInto(name, "review");
    await ui.click(ui.byText("Copy to Apollo"));
    expect(ui.methods("commands/save")).toEqual([]);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toBe("Not copied: a project command named /review already exists. Change the name to copy it under another one.");
    await typeInto(name, "standup:claude");
    await ui.click(ui.byText("Copy to Apollo"));
    expect(ui.methods("commands/save")).toEqual([{ threadId: "t1", scope: "project", name: "standup:claude", body: "Claude standup\n" }]);
    expect(ui.el.querySelector(".dk2-done")!.textContent).toContain("Copied as /standup:claude");
  });

  it("openCommand opens one command straight in the Commands screen (the slash menu's shadowed rows)", async () => {
    openCommand(list.shadowed[0]!);
    const ui = await mount(<CommandsScreen thread={base} />, (m, p) => (m === "commands/get" ? { command: list.shadowed[0], body: "Claude standup", raw: "Claude standup" } : reply(m, p)));
    expect(ui.methods("commands/get")).toEqual([{ threadId: "t1", name: "standup", source: "claude-personal" }]);
    expect(ui.el.querySelector('[role="form"]')!.getAttribute("aria-label")).toBe("/standup (read only)");
  });

  it("the + menu's Commands… opens the Commands screen in Settings", async () => {
    const ui = await mount(<Composer thread={base} />);
    await ui.click(ui.el.querySelector<HTMLButtonElement>('button[aria-label="Add files or commands"]'));
    await ui.click([...ui.el.querySelectorAll<HTMLButtonElement>('.dk-menu [role="menuitem"]')].find((b) => b.textContent!.includes("Commands…"))!);
    expect(ui.settings).toEqual(["commands"]);
  });
});

describe("instructions", () => {
  const CLAUDE_REASON = "This is Claude Code's file. Apollo reads it for compatibility but never edits it: change it in Claude Code, or put Apollo's instructions in AGENTS.md, which wins a conflict with it.";
  const file = (path: string, over: Partial<InstructionFile_v1> = {}): InstructionFile_v1 => ({ path, scope: "project", kind: "apollo", size: 1200, chars: 1200, truncated: false, loaded: true, location: "thread", editable: true, ...over });
  const list = {
    files: [
      file("/Users/me/.omp/agent/AGENTS.md", { scope: "user", size: null, chars: 900, location: "core", editable: false }),
      file("/repo/CLAUDE.md", { kind: "claude", size: 340, chars: 340, truncated: true, editable: false, readOnlyReason_v1: CLAUDE_REASON }),
      file("/repo/.claude/CLAUDE.md", { kind: "claude", loaded: false, reason: "duplicate", duplicateOf: "/repo/CLAUDE.md", chars: 0, editable: false }),
      file("/repo/.omp/RULES.md", { size: 30, chars: 30 }),
    ],
    budgetChars: 40_000, usedChars: 1240,
  };

  it("lists each file with path, scope, size and whether it loads, the budget, and Create AGENTS.md when there is none", async () => {
    const ui = await mount(<InstructionsBody thread={base} list={list} error={null} reload={() => {}} />);
    expect([...ui.el.querySelectorAll(".dk2-ins:not(.create)")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "/Users/me/.omp/agent/AGENTS.md, Your user rules, Loaded, read only. Open",
      "CLAUDE.md, Project, Loaded, cut short to fit, read only. Open",
      ".claude/CLAUDE.md, Project, Same as CLAUDE.md, read only. Open",
      ".omp/RULES.md, Project, Loaded. Open",
    ]);
    expect(ui.el.querySelector(".dk2-budget")!.textContent).toBe("1.2K of 40K characters");
    expect(ui.byText("Create AGENTS.mdInstructions Apollo reads at the start of every turn in this project")).not.toBeNull();
    expect(relativePath("/work/AGENTS.md", "/work/repo")).toBe("../AGENTS.md");
  });

  it("edits a file, saves it and shows the note that it applies from the next message", async () => {
    let reloaded = 0;
    const note = "Saved. Apollo reads instruction files at the start of each turn, so this applies from the next message; a reply already running keeps what it loaded.";
    const ui = await mount(<InstructionsBody thread={base} list={list} error={null} reload={() => void reloaded++} />, (m) =>
      m === "instructions/read" ? { path: "/repo/.omp/RULES.md", text: "Prefer small commits.\n", exists: true, truncated: false }
        : m === "instructions/save" ? { path: "/repo/.omp/RULES.md", created: false, size: 30, note } : {});
    await ui.click(ui.el.querySelectorAll<HTMLButtonElement>(".dk2-ins")[3]!);
    expect(ui.methods("instructions/read")).toEqual([{ threadId: "t1", path: "/repo/.omp/RULES.md" }]);
    const area = document.querySelector<HTMLTextAreaElement>(".dk2-ins-editor textarea")!;
    expect(area.value).toBe("Prefer small commits.\n");
    await typeInto(area, "Prefer small commits.\nRun the tests.\n");
    await ui.click(ui.byText("Save"));
    expect(ui.methods("instructions/save")).toEqual([{ threadId: "t1", path: "/repo/.omp/RULES.md", text: "Prefer small commits.\nRun the tests.\n" }]);
    expect(document.querySelector(".dk2-ins-editor .dk2-done")!.textContent).toBe(note);
    expect(reloaded).toBe(1);
  });

  it("opens a read-only file read only", async () => {
    const ui = await mount(<InstructionsBody thread={base} list={list} error={null} reload={() => {}} />, (m) => (m === "instructions/read" ? { path: list.files[0]!.path, text: "Be terse.", exists: true, truncated: false } : {}));
    await ui.click(ui.el.querySelectorAll<HTMLButtonElement>(".dk2-ins")[0]!);
    expect(document.querySelector<HTMLTextAreaElement>(".dk2-ins-editor textarea")!.readOnly).toBe(true);
    expect(ui.byText("Save")).toBeNull();
    expect(document.querySelector(".dk2-ins-editor")!.textContent).toContain("edit the original and import again");
  });

  it("opens Claude Code's files read only with the core's reason, and says it without one", async () => {
    const ui = await mount(<InstructionsBody thread={base} list={list} error={null} reload={() => {}} />, (m) => (m === "instructions/read" ? { path: "/repo/CLAUDE.md", text: "Use tabs.", exists: true, truncated: false } : {}));
    await ui.click(ui.el.querySelectorAll<HTMLButtonElement>(".dk2-ins")[1]!);
    expect(document.querySelector<HTMLTextAreaElement>(".dk2-ins-editor textarea")!.readOnly).toBe(true);
    expect(ui.byText("Save")).toBeNull();
    expect(document.querySelector(".dk2-ins-editor")!.textContent).toContain(CLAUDE_REASON);
    // An older core sends no reason: the app still says it is Claude Code's file.
    expect(readOnlyText(list.files[2])).toBe("This is Claude Code's file. Apollo reads it for compatibility but never edits it.");
  });

  it("Create AGENTS.md reads the project's AGENTS.md (not there yet) and creates it", async () => {
    const ui = await mount(<InstructionsBody thread={base} list={list} error={null} reload={() => {}} />, (m) =>
      m === "instructions/read" ? { path: "/repo/AGENTS.md", text: "", exists: false, truncated: false } : m === "instructions/save" ? { path: "/repo/AGENTS.md", created: true, size: 10, note: "Saved." } : {});
    await ui.click(ui.el.querySelector<HTMLButtonElement>(".dk2-ins.create"));
    expect(ui.methods("instructions/read")).toEqual([{ threadId: "t1" }]);
    await typeInto(document.querySelector<HTMLTextAreaElement>(".dk2-ins-editor textarea")!, "# Rules\n");
    await ui.click(ui.byText("Create"));
    expect(ui.methods("instructions/save")).toEqual([{ threadId: "t1", text: "# Rules\n" }]);
  });

  it("says plainly when the list can't be read", async () => {
    const ui = await mount(<InstructionsBody thread={base} list={null} error="Could not reach this session's computer to read its instruction files: timed out" reload={() => {}} />);
    expect(ui.el.querySelector('[role="alert"]')!.textContent).toContain("Couldn't read the instruction files: Could not reach this session's computer");
  });
});

describe("new session worktree toggle", () => {
  const draft = { text: "", picked: { path: "/repo", label: "repo", connectionId: "local" }, chosenConnection: "", model: "", thinking: "auto" as const, access: null, mode: null, attachments: [], created: null, error: null, busy: false };

  it("shows for a Git project and starts the session in a worktree", async () => {
    const ui = await mount(<NewChat onOpen={() => {}} />, (m) =>
      m === "plugin/git-workspaces/source/overview" ? { repo: true, branch: "main" } : m === "thread/create" ? { thread: { ...inWt, id: "new" } } : m === "settings/get" ? {} : {},
    (s) => s.patch({ newChat: draft }));
    const toggle = ui.el.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.textContent).toBe("Use a worktree");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await ui.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await typeInto(ui.el.querySelector("textarea")!, "Refactor the parser");
    await ui.click(ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]'));
    expect(ui.methods("thread/create")[0]).toMatchObject({ projectRoot: "/repo", worktree_v1: true });
  });

  it("running a personal command from the new session creates the session, then runs it there", async () => {
    const standup = { name: "standup", description: "My standup", argumentHint: null, source: "personal" as const, path: "/h/commands/standup.md", location: "core" as const, editable: true, unsupported: [] };
    const ui = await mount(<NewChat onOpen={() => {}} />, (m) =>
      m === "commands/list" ? { commands: [standup], shadowed: [], errors: [] } : m === "profile/skills" ? { skills: [] }
        : m === "thread/create" ? { thread: { ...base, id: "new" } } : m === "thread/command/run" ? { turnId: "t", queued: null, text: "x" } : {},
    (s) => s.patch({ newChat: { ...draft, picked: null } }));
    const area = ui.el.querySelector("textarea")!;
    await typeInto(area, "/standup for Friday");
    await ui.flush();
    // No folder picked, but a computer: its personal and Claude Code personal commands.
    expect(ui.methods("commands/list")).toEqual([{ connectionId: "local" }]);
    await press(area, "Enter");
    await ui.flush();
    expect(ui.calls.map((c) => c.method).filter((m) => m === "thread/create" || m === "thread/command/run" || m === "thread/prompt")).toEqual(["thread/create", "thread/command/run"]);
    expect(ui.methods("thread/command/run")).toEqual([{ threadId: "new", name: "standup", arguments: "for Friday" }]);
  });

  it("lists the picked folder's project commands before the session exists; a shadowed one opens from that folder", async () => {
    const review = { name: "review", description: "Review it", argumentHint: null, source: "project" as const, path: "/repo/.apollo/commands/review.md", location: "thread" as const, editable: true, unsupported: [] };
    const claude = { ...review, source: "claude-project" as const, path: "/repo/.claude/commands/review.md", editable: false };
    const ui = await mount(<NewChat onOpen={() => {}} />, (m, p) =>
      m === "commands/list" ? ((p as { projectRoot?: string }).projectRoot === "/repo" ? { commands: [review], shadowed: [claude], errors: [] } : { commands: [], shadowed: [], errors: [] })
        : m === "profile/skills" ? { skills: [] } : m === "plugin/git-workspaces/source/overview" ? { repo: true }
        : m === "commands/get" ? { command: claude, body: "Claude review", raw: "Claude review" } : {},
    (s) => s.patch({ newChat: draft }));
    await typeInto(ui.el.querySelector("textarea")!, "/rev");
    await ui.flush();
    expect(ui.methods("commands/list")).toEqual([{ connectionId: "local", projectRoot: "/repo" }]);
    const rows = [...ui.el.querySelectorAll(".slash-item")].filter((r) => r.querySelector(".slash-name")!.textContent === "/review");
    expect(rows.map((r) => r.querySelector(".dk2-slash-src")!.textContent)).toEqual(["Project", "Claude Code"]);
    // Claude Code's shadowed /review opens in Settings → Commands, read from the picked folder.
    await ui.click(rows[1] as HTMLElement);
    expect(ui.settings).toEqual(["commands"]);
    await ui.render(<CommandsScreen thread={null} />);
    expect(ui.methods("commands/get")).toEqual([{ connectionId: "local", projectRoot: "/repo", name: "review", source: "claude-project" }]);
  });

  it("is absent outside a Git repository, and a failed create leaves no session and says why", async () => {
    const none = await mount(<NewChat onOpen={() => {}} />, (m) => (m === "plugin/git-workspaces/source/overview" ? { repo: false } : {}), (s) => s.patch({ newChat: draft }));
    expect(none.el.querySelector('[role="switch"]')).toBeNull();
    act(() => root?.unmount());
    const ui = await mount(<NewChat onOpen={() => {}} />, (m) =>
      m === "plugin/git-workspaces/source/overview" ? { repo: true } : m === "thread/create" ? new Error("Session worktrees need the git-workspaces plugin, which is not running. Turn it on in Settings → Plugins.") : {},
    (s) => s.patch({ newChat: { ...draft, worktree: true, text: "Go" } }));
    await ui.click(ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]'));
    expect(ui.store.getState().newChat!.created).toBeNull();
    expect(ui.el.querySelector(".composer-error")!.textContent).toBe("Session worktrees need the git-workspaces plugin, which is not running. Turn it on in Settings → Plugins.");
    expect(ui.methods("thread/prompt")).toEqual([]);
  });
});
