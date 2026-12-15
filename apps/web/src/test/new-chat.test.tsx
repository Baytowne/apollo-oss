// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { RpcMethods, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ACCESS } from "../views/Composer";
import { NewChat } from "../views/NewChat";
import { modelLabel } from "../views/common";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

it("opens a blank chat without creating a thread, then creates and prompts on send with no project until one is picked", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const thread: Thread = {
    id: "old", title: "Previous work", projectRoot: "C:/work/example", projectLabel: "example", connectionId: "local",
    model: "litellm/test", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
  };
  const store = new Store();
  store.patch({ connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }], models: [{ id: "litellm/test", provider: "litellm", contextWindow: null }], defaultModel: "litellm/test" });
  store.setThreads([thread]);
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "thread/create") return made("created", params);
    return { turnId: "turn" };
  }) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  let opened = "";
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><NewChat onOpen={(id) => { opened = id; }} /></AppContext>));
  expect(calls).toEqual([]);
  expect(el.textContent).toContain("No folder");
  // An idle chat is not work in progress.
  expect(el.querySelector(".active-work")).toBeNull();
  const area = el.querySelector("textarea")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setValue.call(area, "Fix the login bug"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());
  expect(calls).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Fix the login bug" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Fix the login bug" } },
  ]);
  expect(opened).toBe("created");
});

it("uploads dropped and pasted files before the thread exists, then retries the first prompt on the same thread without re-uploading", async () => {
  const calls: { method: string; params: unknown }[] = [];
  let release = () => {};
  let promptFails = true;
  const store = new Store();
  store.patch({ connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }], models: [{ id: "litellm/test", provider: "litellm", contextWindow: null }], defaultModel: "litellm/test" });
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "attachment/put") {
      if (calls.filter((c) => c.method === method).length === 2) {
        const { promise, resolve } = Promise.withResolvers<void>();
        release = resolve;
        await promise;
      }
      return { id: `att-${calls.length}`, name: "f", mimeType: "text/plain", size: 1 };
    }
    if (method === "thread/create") return made("created", params);
    if (promptFails) { promptFails = false; throw new Error("prompt rejected"); }
    return { turnId: "turn" };
  }) as Call;
  const tick = async () => {
    for (let i = 0; i < 5; i++) await act(async () => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 5); await promise; });
  };
  const fire = async (target: Element, type: string, data: Record<string, unknown>) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, type === "paste" ? "clipboardData" : "dataTransfer", { value: data });
    await act(async () => target.dispatchEvent(ev));
    await tick();
  };
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  let opened = "";
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><NewChat onOpen={(id) => { opened = id; }} /></AppContext>));
  const area = el.querySelector("textarea")!;
  const surface = el.querySelector(".composer-surface")!;
  // Start shows once there is something to send.
  const start = {
    get disabled() { return el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')?.disabled ?? true; },
    click: () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click(),
  };
  const big = new File(["x"], "huge.txt", { type: "text/plain" });
  Object.defineProperty(big, "size", { value: 10 * 1024 * 1024 + 1 });
  await fire(surface, "drop", { types: ["Files"], files: [new File(["hi"], "notes.md", { type: "text/markdown" }), big] });
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("limited to 10 MB");
  await fire(area, "paste", { types: ["Files"], files: [new File(["gif"], "image.gif", { type: "image/gif" })] });
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setValue.call(area, "Read these"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(start.disabled).toBe(true);
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(calls.map((c) => c.method)).toEqual(["attachment/put", "attachment/put"]);
  await act(async () => release());
  await tick();
  expect(el.querySelectorAll(".attachment-chip")).toHaveLength(2);
  await act(async () => start.click());
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("prompt rejected");
  expect(area.value).toBe("Read these");
  expect(el.querySelectorAll(".attachment-chip")).toHaveLength(2);
  expect(opened).toBe("");
  await act(async () => start.click());
  const prompt = { method: "thread/prompt", params: { threadId: "created", text: "Read these", attachmentIds: ["att-1", "att-2"] } };
  expect(calls.map((c) => c.method)).toEqual(["attachment/put", "attachment/put", "thread/create", "thread/prompt", "thread/prompt"]);
  expect(calls.slice(3)).toEqual([prompt, prompt]);
  expect(opened).toBe("created");
});

const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
const md = (name: string) => new File(["notes"], name, { type: "text/markdown" });
const info = (name: string) => ({ id: `att-${name}`, name, mimeType: "text/markdown", size: 5 });
const FULL_ACCESS = ACCESS.find((a) => a.id === "high")!.label;
const chat = (id: string, title: string, status: Thread["status"], updatedAt: string, extra: Partial<Thread> = {}): Thread => ({
  id, title, projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/test", mode: "normal", autonomy: "low",
  status, createdAt: "2026-01-01", updatedAt, usage: null, ...extra,
});
/** The core's answer to thread/create: the thread asked for, in the core's default mode and access (`chat`'s) unless `given`. */
const made = (id: string, params: unknown, given: Partial<Thread> = {}) => {
  const { connectionId, projectRoot, model = "", thinking, title = "" } = params as RpcMethods["thread/create"]["params"];
  return { thread: chat(id, title, "idle", "2026-01-04", { connectionId, projectRoot, model, thinking, ...given }) };
};
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 5); await promise; });
};
const dropOf = (files: File[]) => {
  const ev = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files } });
  return ev;
};
const deleted = (seq: number, threadId: string) => ({ seq, threadId, at: "2026-01-04T00:00:00Z", event: { type: "thread/deleted" as const, threadId } });

/**
 * New chat as the app shell shows it: `open` mounts a fresh instance (App re-keys it on every "New chat"), `leave`
 * puts another chat in its place, and `load` is what App fetches on each connect.
 */
async function shell(respond: (method: string, params: unknown) => unknown, threads: Thread[] = []) {
  const calls: { method: string; params: unknown }[] = [];
  const opened: string[] = [];
  const store = new Store();
  const load = () => store.patch({
    connections: [
      { id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
      { id: "box", kind: "ssh", name: "Build box", settings: {}, health: "ok", lastCheckedAt: null, lastError: null },
    ],
    models: [
      { id: "litellm/test", provider: "litellm", contextWindow: null, thinkingLevels: ["low", "high"] },
      { id: "litellm/other", provider: "litellm", contextWindow: null, thinkingLevels: ["low", "high"] },
    ],
    defaultModel: "litellm/test",
  });
  load();
  store.setThreads(threads);
  const call = (async (method: string, params: unknown) => {
    // The composer's one dictation probe is not part of what a send does.
    if (method !== "dictation/status") calls.push({ method, params });
    return respond(method, params);
  }) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  const show = (node: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{node}</AppContext>));
  const area = () => el.querySelector("textarea")!;
  let mounts = 0;
  const ui = {
    calls, opened, store, el, load, area,
    open: () => show(<NewChat key={++mounts} onOpen={(id) => opened.push(id)} />),
    leave: () => show(<p>Another chat</p>),
    start: () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!,
    chips: () => el.querySelectorAll(".attachment-chip"),
    alert: () => el.querySelector('[role="alert"]')?.textContent ?? null,
    click: (selector: string, text?: string) =>
      act(async () => [...el.querySelectorAll<HTMLElement>(selector)].find((b) => text === undefined || b.textContent!.includes(text))!.click()),
    type: (text: string) => act(async () => { setText.call(area(), text); area().dispatchEvent(new Event("input", { bubbles: true })); }),
    drop: async (...files: File[]) => {
      await act(async () => el.querySelector(".composer-surface")!.dispatchEvent(dropOf(files)));
      await settle();
    },
  };
  await ui.open();
  return ui;
}

it("keeps an unsent chat's text, settings and uploads through leaving New chat, coming back and a reconnect, then sends it once", async () => {
  const slow = Promise.withResolvers<unknown>();
  const ui = await shell((method, params) => {
    if (method === "attachment/put") {
      const { name } = params as { name: string };
      return name === "slow.md" ? slow.promise : info(name);
    }
    return method === "thread/create" ? made("created", params) : {};
  });
  await ui.type("Keep this");
  await ui.click('[aria-label="Model"]');
  await ui.click('.run-settings [role="option"]', modelLabel("litellm/other"));
  await ui.click('[aria-label="Model"]');
  await act(async () => {
    const effort = [...ui.el.querySelectorAll(".run-settings .sheet-field")].find((f) => f.textContent!.startsWith("Thinking effort"))!.querySelector("select")!;
    effort.value = "high";
    effort.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await ui.click("button.dk-mode");
  await ui.click('.dk-menu [role="menuitemradio"]', FULL_ACCESS);
  await ui.click('[aria-label="Computer"]');
  await ui.click('.connection-select [role="option"]', "Build box");
  await ui.drop(md("a.md"), md("slow.md"));
  expect(ui.chips()).toHaveLength(2);
  expect(ui.start().disabled).toBe(true);

  // Another chat is open while the second upload finishes and the event stream resyncs.
  await ui.leave();
  await act(async () => slow.resolve(info("slow.md")));
  await settle();
  await act(async () => ui.store.resync(42));
  await ui.open();

  expect(ui.area().value).toBe("Keep this");
  expect(ui.chips()).toHaveLength(2);
  expect(ui.el.querySelectorAll(".attachment-chip.uploading")).toHaveLength(0);
  expect(ui.el.querySelector(".connection-select .picker-value")!.textContent).toBe("Build box");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.filter((c) => c.method !== "attachment/put")).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "box", projectRoot: null, model: "litellm/other", thinking: "high", title: "Keep this" } },
    { method: "thread/update", params: { threadId: "created", autonomy: "high" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Keep this", attachmentIds: ["att-a.md", "att-slow.md"] } },
  ]);
  expect(ui.calls.filter((c) => c.method === "attachment/put")).toHaveLength(2);
  expect(ui.opened).toEqual(["created"]);
});

it("keeps the thread a failed first prompt created through leaving and coming back, so the retry prompts it instead of creating another", async () => {
  const project = (id: string, label: string, updatedAt: string): Thread => ({
    id, title: label, projectRoot: `C:/work/${label}`, projectLabel: label, connectionId: "local",
    model: "litellm/test", mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt, usage: null,
  });
  const firstPrompt = Promise.withResolvers<unknown>();
  let prompts = 0;
  const ui = await shell((method, params) => {
    if (method === "thread/create") return made("created", params);
    if (method === "thread/prompt") return prompts++ === 0 ? firstPrompt.promise : { turnId: "turn" };
    return {};
  }, [project("a", "alpha", "2026-01-02"), project("b", "beta", "2026-01-03")]);
  // The most recent project is the default; this chat goes to the older one.
  await ui.click(".project-trigger");
  await ui.click('.project-menu [role="menuitem"]', "alpha");
  await ui.type("Ship it");
  await ui.leave();
  await ui.open();
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: "C:/work/alpha", model: "litellm/test", title: "Ship it" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Ship it" } },
  ]);

  // Back on New chat while that prompt is in flight, it is still sending, so it cannot go twice.
  await ui.leave();
  await ui.open();
  expect(ui.area().value).toBe("Ship it");
  expect(ui.start().disabled).toBe(true);

  // It fails while another chat is open; the reason and the draft wait on New chat, the created thread's project fixed.
  await ui.leave();
  await act(async () => firstPrompt.reject(new Error("prompt rejected")));
  await ui.open();
  expect(ui.alert()).toContain("prompt rejected");
  expect(ui.area().value).toBe("Ship it");
  expect(ui.el.querySelector<HTMLButtonElement>(".project-trigger")!.disabled).toBe(true);
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.map((c) => c.method)).toEqual(["thread/create", "thread/prompt", "thread/prompt"]);
  expect(ui.calls[2]).toEqual(ui.calls[1]);
  expect(ui.opened).toEqual(["created"]);
});

it("starts the next new chat blank after a successful send, and a late upload result from the sent one never reaches it", async () => {
  const late = Promise.withResolvers<unknown>();
  let creates = 0;
  const ui = await shell((method, params) => {
    if (method === "attachment/put") return late.promise;
    return method === "thread/create" ? made(`created-${++creates}`, params) : {};
  });
  await ui.type("First chat");
  await ui.drop(md("late.md"));
  await ui.click(".chip-remove");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.opened).toEqual(["created-1"]);

  await ui.leave();
  await ui.open();
  expect(ui.area().value).toBe("");
  expect(ui.chips()).toHaveLength(0);
  await act(async () => late.reject(new Error("upload failed")));
  await settle();
  expect(ui.alert()).toBeNull();
  expect(ui.chips()).toHaveLength(0);

  await ui.type("Second chat");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.filter((c) => c.method === "thread/create")).toHaveLength(2);
  expect(ui.calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "created-2", text: "Second chat" } });
  expect(ui.opened).toEqual(["created-1", "created-2"]);
});

it("drops the draft when the store is cleared for another core or owner, and ignores what still arrives for it", async () => {
  const create = Promise.withResolvers<unknown>();
  const slow = Promise.withResolvers<unknown>();
  let creates = 0;
  const ui = await shell((method, params) => {
    if (method === "attachment/put") {
      const { name } = params as { name: string };
      return name === "slow.md" ? slow.promise : info(name);
    }
    if (method === "thread/create") return creates++ === 0 ? create.promise : made("fresh", params);
    return {};
  });
  await ui.click("button.dk-mode");
  await ui.click('.dk-menu [role="menuitemradio"]', FULL_ACCESS);
  await ui.type("Previous owner's plan");
  await ui.drop(md("plan.md"));
  await ui.click('button[aria-label="Start chat"]');
  await ui.drop(md("slow.md"));
  expect(ui.chips()).toHaveLength(2);

  // Signing out or switching cores clears the store, here while a third file is still being read; the next
  // connection loads the lists again.
  await act(async () => {
    ui.el.querySelector(".composer-surface")!.dispatchEvent(dropOf([md("reading.md")]));
    ui.store.clear();
    ui.load();
  });
  expect(ui.area().value).toBe("");
  expect(ui.chips()).toHaveLength(0);

  await act(async () => { create.resolve(made("stale", ui.calls[1].params)); slow.reject(new Error("upload failed")); });
  await settle();
  expect(ui.area().value).toBe("");
  expect(ui.chips()).toHaveLength(0);
  expect(ui.alert()).toBeNull();
  // reading.md finished reading after the clear and was never uploaded.
  expect(ui.calls.map((c) => c.method)).toEqual(["attachment/put", "thread/create", "attachment/put"]);

  await ui.type("New owner's question");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.slice(3)).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "New owner's question" } },
    { method: "thread/prompt", params: { threadId: "fresh", text: "New owner's question" } },
  ]);
  expect(ui.opened).toEqual(["fresh"]);
});

it("forgets only a created thread that gets deleted, keeping the draft so the next send starts a new chat", async () => {
  let creates = 0;
  let prompts = 0;
  const ui = await shell((method, params) => {
    if (method === "thread/create") return made(`created-${++creates}`, params);
    if (method === "thread/prompt" && prompts++ === 0) throw new Error("prompt rejected");
    return {};
  });
  const locked = () => ui.el.querySelector<HTMLButtonElement>(".project-trigger")!.disabled;
  await ui.type("Ship it");
  await ui.click('button[aria-label="Start chat"]');
  expect(locked()).toBe(true);
  await act(async () => void ui.store.apply(deleted(1, "elsewhere")));
  expect(locked()).toBe(true);

  await ui.leave();
  await act(async () => void ui.store.apply(deleted(2, "created-1")));
  await ui.open();
  expect(ui.area().value).toBe("Ship it");
  expect(locked()).toBe(false);
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.map((c) => c.method)).toEqual(["thread/create", "thread/prompt", "thread/create", "thread/prompt"]);
  expect(ui.calls[3]).toEqual({ method: "thread/prompt", params: { threadId: "created-2", text: "Ship it" } });
  expect(ui.opened).toEqual(["created-2"]);
});

it("does not bring back a created thread deleted while a retry's settings update is in flight", async () => {
  const firstUpdate = Promise.withResolvers<unknown>();
  let creates = 0;
  let updates = 0;
  let prompts = 0;
  const ui = await shell((method, params) => {
    if (method === "thread/create") return made(`created-${++creates}`, params);
    if (method === "thread/update") return updates++ === 0 ? firstUpdate.promise : {};
    // The first prompt fails; the second reaches the deleted thread.
    if (method === "thread/prompt" && prompts++ < 2) throw new Error("prompt rejected");
    return {};
  });
  await ui.type("Ship it");
  await ui.click('button[aria-label="Start chat"]');
  await ui.click("button.dk-mode");
  await ui.click('.dk-menu [role="menuitemradio"]', FULL_ACCESS);
  await ui.click('button[aria-label="Start chat"]');
  await act(async () => void ui.store.apply(deleted(1, "created-1")));
  await act(async () => firstUpdate.resolve({}));
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls.map((c) => c.method)).toEqual(["thread/create", "thread/prompt", "thread/update", "thread/prompt", "thread/create", "thread/update", "thread/prompt"]);
  expect(ui.calls.slice(4)).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Ship it" } },
    { method: "thread/update", params: { threadId: "created-2", autonomy: "high" } },
    { method: "thread/prompt", params: { threadId: "created-2", text: "Ship it" } },
  ]);
  expect(ui.opened).toEqual(["created-2"]);
});

it("shows the core's default access and mode once connected, and starts the chat in them without an update", async () => {
  const ui = await shell((method, params) => {
    if (method === "settings/get") return { settings: { defaultMode: "plan", defaultAutonomy: "high" } };
    return method === "thread/create" ? made("created", params, { mode: "plan", autonomy: "high" }) : {};
  });
  // Nothing is asked while still connecting.
  expect(ui.calls).toEqual([]);
  await act(async () => ui.store.patch({ connState: "open" }));
  await settle();
  // One permission mode stands for both: Plan (its access, Full access, applies when Plan is left).
  expect(ui.el.querySelector(".dk-mode")!.textContent).toBe("Plan");
  await ui.type("Map the codebase");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls).toEqual([
    { method: "settings/get", params: {} },
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Map the codebase" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Map the codebase" } },
  ]);
  expect(ui.opened).toEqual(["created"]);
});

it("applies the access and mode it showed when the core's defaults are unknown", async () => {
  const ui = await shell((method, params) => (method === "thread/create" ? made("created", params, { mode: "plan", autonomy: "high" }) : {}));
  expect(ui.el.querySelector(".mode-tag")).toBeNull();
  expect(ui.el.querySelector(".dk-mode")!.textContent).toBe("Accept edits");
  await ui.type("Map the codebase");
  await ui.click('button[aria-label="Start chat"]');
  expect(ui.calls).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Map the codebase" } },
    { method: "thread/update", params: { threadId: "created", autonomy: "low", mode: "normal" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Map the codebase" } },
  ]);
});

it("starts the chat in the mode picked for it with /plan", async () => {
  const ui = await shell((method, params) => (method === "thread/create" ? made("created", params) : {}));
  await ui.type("/plan");
  await act(async () => void ui.area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await settle();
  expect(ui.el.querySelector(".dk-mode")!.textContent).toBe("Plan");
  await ui.type("Plan the migration");
  await ui.click('button[aria-label="Start chat"]');
  // The slash menu reads skills and the owner's commands the first time "/" is typed.
  expect(ui.calls.filter((c) => c.method !== "profile/skills" && c.method !== "commands/list")).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Plan the migration" } },
    { method: "thread/update", params: { threadId: "created", mode: "plan" } },
    { method: "thread/prompt", params: { threadId: "created", text: "Plan the migration" } },
  ]);
});


it("leaves running and waiting chats to the sidebar: no In progress list on the new session screen", async () => {
  const ui = await shell(() => ({}), [
    chat("older", "Older run", "running", "2026-01-02"),
    chat("ask", "Deploy fix", "waiting_approval", "2026-01-03"),
  ]);
  // The sidebar's Needs you and Working sections list these (and pinned rows carry their dot), so the screen does not repeat them.
  expect(ui.el.querySelector(".active-work")).toBeNull();
  expect(ui.el.textContent).not.toMatch(/In progress|Older run|Deploy fix/);
  expect(ui.calls).toEqual([]);
});

it("walks the project menu with the arrow keys and closes it back onto its button with Escape", async () => {
  const ui = await shell(() => ({}), [chat("a", "Alpha", "idle", "2026-01-02", { projectRoot: "C:/work/alpha", projectLabel: "alpha" })]);
  const press = (key: string) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await ui.click(".project-trigger");
  const items = [...ui.el.querySelectorAll('.project-menu [role="menuitem"]')];
  // With two computers each project says which one it is on.
  expect(items.map((i) => i.querySelector("small")?.textContent)).toEqual(["C:/work/alpha · My PC", "Just chat", undefined]);
  expect(document.activeElement).toBe(items[0]);
  await press("ArrowUp");
  expect(document.activeElement).toBe(items[2]);
  await press("ArrowDown");
  await press("ArrowDown");
  expect(document.activeElement).toBe(items[1]);
  await press("Escape");
  expect(ui.el.querySelector(".project-menu")).toBeNull();
  expect(document.activeElement).toBe(ui.el.querySelector(".project-trigger"));
});

it("with no provider offering a model, points New task and its send at provider sign-in without starting one", async () => {
  const calls: string[] = [];
  const opened: (string | undefined)[] = [];
  const store = new Store();
  // Connected, with a Claude default configured, but no provider offers any model.
  store.patch({ connState: "open", connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }], models: [], defaultModel: "claude/opus" });
  const call = (async (method: string) => { if (method !== "dictation/status") calls.push(method); return {}; }) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: (section) => opened.push(section) }}><NewChat onOpen={() => {}} /></AppContext>));
  const note = () => el.querySelector(".new-chat-note");
  // Until models/list answers, an empty list proves nothing.
  expect(note()).toBeNull();
  await act(async () => store.patch({ modelsLoaded: true }));
  // A default no provider offers is not passed off as the model this chat starts on.
  expect(el.querySelector(".run-chip .chip-value")!.textContent).not.toContain(modelLabel("claude/opus"));
  await act(async () => note()!.querySelector("button")!.click());
  expect(opened).toEqual(["providers"]);
  const area = el.querySelector("textarea")!;
  await act(async () => { setText.call(area, "Fix the login bug"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());
  // Sending points the same way in; only the defaults read reached the core: no thread, no sign-in started.
  expect(el.querySelector('[role="alert"]')!.textContent).toBe(note()!.firstChild!.textContent);
  expect(calls).toEqual(["settings/get"]);
  expect(area.value).toBe("Fix the login bug");
  // A sign-in that offers models clears the way: the note goes and the chat starts on the core's default.
  await act(async () => store.patch({ models: [{ id: "claude/opus", provider: "claude", contextWindow: 200_000 }] }));
  expect(note()).toBeNull();
  expect(el.querySelector(".run-chip .chip-value")!.textContent).toContain(modelLabel("claude/opus"));
});

it("previews and sends an image without text", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const store = new Store();
  store.patch({ connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }], models: [{ id: "litellm/test", provider: "litellm", contextWindow: null }], defaultModel: "litellm/test" });
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "attachment/put") return { id: "image-id", name: "photo.png", mimeType: "image/png", size: 4 };
    if (method === "thread/create") return made("created", params);
    return { turnId: "turn" };
  }) as Call;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><NewChat onOpen={() => {}} /></AppContext>));
  // Start shows once there is something to send.
  const start = {
    get disabled() { return el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')?.disabled ?? true; },
    click: () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click(),
  };
  expect(start.disabled).toBe(true);
  await act(async () => el.querySelector(".composer-surface")!.dispatchEvent(dropOf([new File(["png!"], "photo.png", { type: "image/png" })])));
  await settle();
  expect(el.querySelector<HTMLImageElement>(".attachment-thumb")?.src).toContain("data:image/png;base64,");
  // The thumbnail opens the image full size, to check what is being sent, and closes without removing it.
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="View photo.png full size"]')!.click());
  const viewer = document.querySelector<HTMLDialogElement>('dialog[aria-label="photo.png"]')!;
  expect(viewer.querySelector<HTMLImageElement>(".image-viewer img")?.src).toBe(el.querySelector<HTMLImageElement>(".attachment-thumb")!.src);
  await act(async () => viewer.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  expect(document.querySelector('dialog[aria-label="photo.png"]')).toBeNull();
  expect(el.querySelector(".attachment-thumb")).not.toBeNull();
  expect(start.disabled).toBe(false);
  await act(async () => start.click());
  expect(calls.filter((c) => c.method === "thread/create" || c.method === "thread/prompt")).toEqual([
    { method: "thread/create", params: { autoTitle: true, connectionId: "local", projectRoot: null, model: "litellm/test", title: "Attachment chat" } },
    { method: "thread/prompt", params: { threadId: "created", text: "", attachmentIds: ["image-id"] } },
  ]);
});
