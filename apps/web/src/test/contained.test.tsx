// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Connection, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext, type AppApi } from "../context";
import { Composer } from "../views/Composer";
import { ActivityPanel } from "../views/desk/ActivityPanel";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { looksLikeOwnMachine, retentionLockText } from "../views/retention";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
});

const DAY = 86_400_000;
const at = "2026-01-01T00:00:00.000Z";
const conn = (id: string, name: string, kind: Connection["kind"]): Connection => ({ id, kind, name, settings: {}, health: "ok", lastCheckedAt: null, lastError: null });
const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "lab", model: "m",
  mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null,
};
const contained = (over: Partial<NonNullable<Thread["contained_v1"]>> = {}): Thread => ({ ...thread, contained_v1: { since: new Date().toISOString(), on: true, approvals: "mutating", ...over } });

/** The activity panel, where the containment editor lives (Session details → Context → Request details). */
function Panel({ id }: { id: string }) {
  const { store } = useApp();
  const view = useStore(store, (s) => s.threads[id]);
  return view ? <ActivityPanel view={view} branch={null} onReview={null} review={false} onArtifact={null} artifacts={null} tab="chat" onTab={null} redzone={false} terminal={null} onClose={() => {}} /> : null;
}
async function openDetails(ui: { el: HTMLElement; click: (t: Element | null) => Promise<void> }) {
  const group = ui.el.querySelector(".dk-details-head");
  if (group?.getAttribute("aria-expanded") !== "true") await ui.click(group);
  const head = ui.el.querySelector('.dk-ps[aria-label="Context"] .dk-ps-head');
  if (head?.getAttribute("aria-expanded") !== "true") await ui.click(head);
  await ui.click(ui.el.querySelector(".status-toggle"));
}

async function mount(node: ReactNode, opts: { threads?: Thread[]; connections?: Connection[]; reply?: (method: string, params: any) => unknown } = {}) {
  const calls: { method: string; params: any }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "profile/skills") return { skills: [] };
    const r = opts.reply?.(method, params);
    if (r instanceof Error) throw r;
    return r ?? { ok: true };
  }) as Call;
  const store = new Store();
  store.setThreads(opts.threads ?? [thread]);
  store.patch({ connections: opts.connections ?? [conn("lab", "Lab VM", "ssh")] });
  const api: AppApi = { call, store, openSettings: () => {} };
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={api}>{node}</AppContext>));
  const click = async (target: Element | null) => { expect(target).not.toBeNull(); await act(async () => void (target as HTMLElement).click()); };
  const button = (text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) ?? null;
  const type = async (area: HTMLTextAreaElement, value: string) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { setValue.call(area, value); area.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  return { el, calls, click, button, type };
}

it("retentionLockText: none for an ordinary chat, open-ended while contained, a date for 30 days after it ends", () => {
  expect(retentionLockText(thread)).toBeNull();
  expect(retentionLockText(contained())).toMatch(/contained, so it can't be deleted. Turn containment off first/);
  expect(retentionLockText(contained(), "cleared")).toMatch(/can't be cleared/);
  const offAt = "2026-11-05T00:00:00.000Z";
  const off = contained({ on: false, since: "2026-11-01T00:00:00.000Z", offAt });
  expect(retentionLockText(off, "deleted", Date.parse(offAt) + DAY)).toBe("This chat was contained, so its history is kept until Dec 5, 2026. It can't be deleted before then.");
  expect(retentionLockText(off, "deleted", Date.parse(offAt) + 31 * DAY)).toBeNull();
});

it("looksLikeOwnMachine warns for everyday machines, not for sandbox-named ones", () => {
  expect(looksLikeOwnMachine(conn("a", "Windows PC", "ssh"))).toBe(true);
  expect(looksLikeOwnMachine(conn("b", "Mac mini", "ssh"))).toBe(true);
  expect(looksLikeOwnMachine(conn("c", "This computer", "local"))).toBe(true);
  expect(looksLikeOwnMachine(conn("d", "Lab VM", "ssh"))).toBe(false);
  expect(looksLikeOwnMachine(conn("e", "kali sandbox", "ssh"))).toBe(false);
  expect(looksLikeOwnMachine(undefined)).toBe(false);
});

it("a contained chat shows the Contained badge in the composer and its locked connection in the activity panel", async () => {
  const ui = await mount(<><Composer thread={contained()} /><Panel id="t1" /></>, { threads: [contained()] });
  const tag = ui.el.querySelector(".contained-tag");
  expect(tag?.textContent).toBe("Contained");
  expect(tag?.getAttribute("title")).toMatch(/tools run only on Lab VM/);
  await openDetails(ui);
  expect(ui.button("Contained · Lab VM")).not.toBeNull();
  act(() => root?.unmount());
  const plain = await mount(<><Composer thread={thread} /><Panel id="t1" /></>);
  expect(plain.el.querySelector(".contained-tag")).toBeNull();
  await openDetails(plain);
  expect(plain.button("Contain this chat…")).not.toBeNull();
});

it("turning containment on sends the approvals and scope, and warns on an everyday machine without blocking", async () => {
  const pc = { ...thread, connectionId: "pc" };
  const ui = await mount(<Panel id="t1" />, {
    threads: [pc], connections: [conn("pc", "Windows PC", "ssh")],
    reply: (method, params) => (method === "thread/update" ? { thread: { ...pc, contained_v1: { since: at, on: params.contained, approvals: params.containedApprovals } } } : undefined),
  });
  await openDetails(ui);
  await ui.click(ui.button("Contain this chat…"));
  const editor = ui.el.querySelector<HTMLElement>(".contained-editor")!;
  expect(editor.textContent).toMatch(/Would lock to Windows PC/);
  await ui.click(editor.querySelector('input[type="checkbox"]'));
  expect(editor.querySelector(".contained-warning")?.textContent).toMatch(/looks like one of your own machines/);
  await ui.click([...editor.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Don't ask"))!.querySelector("input"));
  await ui.type(editor.querySelector("textarea")!, "Only 10.9.0.0/24.");
  await ui.click(ui.button("Save"));
  expect(ui.calls.filter((c) => c.method === "thread/update").map((c) => c.params)).toEqual([{ threadId: "t1", contained: true, containedApprovals: "off", containedScope: "Only 10.9.0.0/24." }]);
  expect(ui.el.querySelector(".contained-editor")).toBeNull();
});

it("a save the server did not confirm stays open with an error (an older core ignores the field)", async () => {
  const ui = await mount(<Panel id="t1" />, { reply: (method) => (method === "thread/update" ? { thread } : undefined) });
  await openDetails(ui);
  await ui.click(ui.button("Contain this chat…"));
  await ui.click(ui.el.querySelector('.contained-editor input[type="checkbox"]'));
  await ui.click(ui.button("Save"));
  expect(ui.el.querySelector(".contained-editor .error")?.textContent).toMatch(/did not confirm containment/);
});

it("/clear and /delete on a retention-locked chat say until when instead of calling the core", async () => {
  const offAt = new Date(Date.now() - DAY).toISOString();
  const locked = contained({ on: false, since: offAt, offAt });
  for (const command of ["/clear", "/delete"]) {
    const ui = await mount(<Composer thread={locked} />, { threads: [locked] });
    const area = ui.el.querySelector("textarea")!;
    await ui.type(area, command);
    await act(async () => void area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(ui.calls.some((c) => c.method === "thread/reset" || c.method === "thread/delete")).toBe(false);
    expect(ui.el.textContent).toMatch(/its history is kept until/);
    act(() => root?.unmount());
  }
});
