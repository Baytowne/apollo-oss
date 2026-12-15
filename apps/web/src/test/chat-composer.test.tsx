// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { CHAT_DEFAULT_AUTONOMY, type ModelInfo, type RpcMethods, type Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { NewChat } from "../views/NewChat";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const MODELS: ModelInfo[] = [
  { id: "litellm/gpt-sol", provider: "litellm", contextWindow: 400_000, thinkingLevels: ["low", "medium", "high"] },
  { id: "ollama/llama3", provider: "ollama", contextWindow: 8_192 },
];

const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;

const makeThread = (over: Partial<Thread> = {}): Thread => ({
  id: "t1",
  title: "Quick chat",
  projectRoot: null,
  projectLabel: null,
  connectionId: "local",
  model: "litellm/gpt-sol",
  thinking: "auto",
  mode: "normal",
  autonomy: CHAT_DEFAULT_AUTONOMY,
  status: "idle",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-02",
  usage: null,
  ...over,
});

async function mount(node: ReactNode, opts: {
  setup?: (store: Store) => void;
  answer?: (method: string, params: unknown) => unknown;
} = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (opts.answer) return opts.answer(method, params);
    return method === "thread/create" ? { thread: makeThread({ id: "created" }) } : { ok: true };
  }) as Call;
  const store = new Store();
  store.patch({
    connState: "open",
    models: MODELS,
    modelsLoaded: true,
    defaultModel: "litellm/gpt-sol",
    connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }],
  });
  opts.setup?.(store);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = (n: ReactNode) => act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{n}</AppContext>));
  await render(node);
  return { el, calls, store, render };
}

it("Composer with chat hides the fallback/contained/vibe controls while keeping model, effort, the + menu, the permission mode, the Agent tag and Shift+Tab", async () => {
  const chatThread = makeThread({
    surface_v1: "chat",
    mode: "plan",
    lineageKind: "subagent",
    vibe: { on: true },
    contained_v1: { since: "2026-01-01T00:00:00.000Z", on: true, approvals: "mutating" },
  });
  const ui = await mount(<Composer thread={chatThread} chat />);

  expect(ui.el.querySelector(".status-line")).toBeNull();
  expect(ui.el.querySelector('footer[aria-label="Status"]')).toBeNull();
  expect(ui.el.querySelector('button[aria-label="Status details"]')).toBeNull();
  expect(ui.el.querySelector(".access-select")).toBeNull();
  expect(ui.el.querySelector(".fallback-control")).toBeNull();
  expect(ui.el.querySelector(".fallback-editor")).toBeNull();
  expect(ui.el.querySelector(".contained-editor")).toBeNull();
  expect(ui.el.querySelector(".mode-vibe")).toBeNull();
  expect(ui.el.querySelector(".contained-tag")).toBeNull();

  // Kept controls: the model chip and its own effort chip, the + menu, the permission mode (Plan), the Agent tag.
  expect(ui.el.querySelector("button.run-chip")?.textContent).toBe("GPT Sol");
  expect(ui.el.querySelector('button[aria-label="Effort: Auto"]')).not.toBeNull();
  expect(ui.el.querySelector('button[aria-label="Add files or commands"]')).not.toBeNull();
  expect(ui.el.querySelector(".dk-mode")?.textContent).toBe("Plan");
  expect(ui.el.querySelector(".agent-tag")?.textContent).toBe("Agent");

  // Model+effort picker opens without provider usage diagnostics or Fully local chip.
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button.run-chip")!.click());
  const sheet = ui.el.querySelector('[role="dialog"][aria-label="Model and thinking effort"]');
  expect(sheet).not.toBeNull();
  expect(sheet!.querySelector(".usage-glance")).toBeNull();
  expect(sheet!.querySelector(".local-host")).toBeNull();
  expect(ui.calls.some((c) => c.method === "usage/get" || c.method.includes("usage"))).toBe(false);
  await act(async () => sheet!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());

  // Local model in chat still shows only the single compact model+effort control.
  await ui.render(<Composer thread={makeThread({ model: "ollama/llama3", surface_v1: "chat" })} chat />);
  expect(ui.el.querySelector('button[aria-label="Fully local"]')).toBeNull();
  expect(ui.el.querySelectorAll(".run-settings button")).toHaveLength(1);

  // Shift+Tab cycles the permission mode: Auto (medium) goes to Full access in one update.
  await ui.render(<Composer thread={makeThread({ model: "litellm/gpt-sol", thinking: "auto", surface_v1: "chat" })} chat />);
  const area = ui.el.querySelector("textarea")!;
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true })));
  expect(ui.calls.at(-1)).toEqual({ method: "thread/update", params: { threadId: "t1", mode: "normal", autonomy: "high" } });
});

it("Composer without chat keeps the Vibe and Contained tags and the permission mode; status details live in the activity panel (Work)", async () => {
  const workThread = makeThread({
    mode: "plan",
    vibe: { on: true },
    contained_v1: { since: "2026-01-01T00:00:00.000Z", on: true, approvals: "mutating" },
  });
  const ui = await mount(<Composer thread={workThread} />);

  expect(ui.el.querySelector(".status-line")).toBeNull();
  expect(ui.el.querySelector(".dk-mode")?.textContent).toBe("Plan");
  expect(ui.el.querySelector(".mode-vibe")).not.toBeNull();
  expect(ui.el.querySelector(".contained-tag")).not.toBeNull();
  expect(ui.el.querySelector("button.run-chip")).not.toBeNull();
  expect(ui.el.querySelector('button[aria-label="Add files or commands"]')).not.toBeNull();
  expect(ui.el.querySelector(".dk-ring")).not.toBeNull();
});

it("NewChat with surface 'chat' hides project/computer/access pickers, skips computer checks, and creates with surface_v1 'chat' and no connectionId", async () => {
  let opened = "";
  const ui = await mount(<NewChat surface="chat" onOpen={(id) => { opened = id; }} />, {
    setup: (store) => {
      store.patch({ connections: [] });
      store.setThreads([makeThread({ id: "prev", projectRoot: "C:/work/example", projectLabel: "example" })]);
    },
    answer: (method, params) => {
      if (method === "settings/get") return { settings: { defaultAutonomy: "high", defaultMode: "normal" } };
      if (method === "thread/create") {
        const p = params as RpcMethods["thread/create"]["params"];
        return { thread: makeThread({ id: "chat-1", projectRoot: p.projectRoot ?? null, model: p.model ?? "litellm/gpt-sol", autonomy: CHAT_DEFAULT_AUTONOMY, mode: "normal", surface_v1: "chat" }) };
      }
      return { turnId: "turn-1" };
    },
  });

  expect(ui.el.querySelector(".new-task-head h1")?.textContent).toBe("What's on your mind?");
  expect(ui.el.querySelector(".project-select")).toBeNull();
  expect(ui.el.querySelector(".connection-select")).toBeNull();
  expect(ui.el.querySelector(".connection-name")).toBeNull();
  expect(ui.el.querySelector(".composer-options")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button.run-chip")!.click());
  // A Chat session has no fallback chain to set before it starts, as before.
  expect(ui.el.querySelector(".sheet-fallback-row")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button.run-chip")!.click());
  expect(ui.el.querySelector(".new-chat-where")).toBeNull();
  expect(ui.calls.some((c) => c.method === "client/newWork")).toBe(false);

  // Kept controls: model chip, the + menu, the permission mode (the Chat default, Auto), placeholder.
  expect(ui.el.querySelector("button.run-chip")).not.toBeNull();
  expect(ui.el.querySelector('button[aria-label="Add files or commands"]')).not.toBeNull();
  expect(ui.el.querySelector(".dk-mode")?.textContent).toBe("Auto");
  const area = ui.el.querySelector("textarea")!;
  expect(area.placeholder).toBe("Message Apollo");

  // Type and send without any connections or connectionId.
  await act(async () => { setText.call(area, "Hello Apollo"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  const sendBtn = ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!;
  expect(sendBtn.disabled).toBe(false);
  await act(async () => sendBtn.click());

  const createCall = ui.calls.find((c) => c.method === "thread/create");
  expect(createCall).toEqual({
    method: "thread/create",
    params: {
      surface_v1: "chat",
      projectRoot: null,
      model: "litellm/gpt-sol",
      title: "Hello Apollo",
      autoTitle: true,
    },
  });
  expect("connectionId" in (createCall!.params as Record<string, unknown>)).toBe(false);
  // Must NOT apply Work's defaultAutonomy or mode after thread/create.
  expect(ui.calls.some((c) => c.method === "thread/update")).toBe(false);
  expect(ui.calls.find((c) => c.method === "thread/prompt")).toEqual({
    method: "thread/prompt",
    params: { threadId: "chat-1", text: "Hello Apollo" },
  });
  expect(opened).toBe("chat-1");
});

it("NewChat with surface 'chat' supports slash /plan without overriding Chat autonomy", async () => {
  const ui = await mount(<NewChat surface="chat" onOpen={() => {}} />, {
    answer: (method, params) => {
      if (method === "settings/get") return { settings: { defaultAutonomy: "high", defaultMode: "normal" } };
      if (method === "thread/create") {
        const p = params as RpcMethods["thread/create"]["params"];
        return { thread: makeThread({ id: "chat-plan", projectRoot: p.projectRoot ?? null, model: p.model ?? "litellm/gpt-sol", autonomy: CHAT_DEFAULT_AUTONOMY, mode: "normal", surface_v1: "chat" }) };
      }
      return { ok: true };
    },
  });

  const area = ui.el.querySelector("textarea")!;
  await act(async () => { setText.call(area, "/plan"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(ui.el.querySelector(".dk-mode")?.textContent).toBe("Plan");

  await act(async () => { setText.call(area, "Plan my weekend"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());

  expect(ui.calls.find((c) => c.method === "thread/update")).toEqual({
    method: "thread/update",
    params: { threadId: "chat-plan", mode: "plan" },
  });
});

it("NewChat without surface stays Work: shows the folder, computer and permission mode and sends connectionId with no surface_v1", async () => {
  let opened = "";
  const ui = await mount(<NewChat onOpen={(id) => { opened = id; }} />, {
    setup: (store) => {
      store.setThreads([makeThread({ id: "prev", projectRoot: "C:/work/example", projectLabel: "example" })]);
    },
    answer: (method, params) => {
      if (method === "settings/get") return { settings: { defaultAutonomy: "low", defaultMode: "normal" } };
      if (method === "thread/create") {
        const p = params as RpcMethods["thread/create"]["params"];
        return { thread: makeThread({ id: "work-1", connectionId: p.connectionId ?? "local", projectRoot: p.projectRoot ?? null, model: p.model ?? "litellm/gpt-sol" }) };
      }
      return { turnId: "turn-1" };
    },
  });

  // One heading and placeholder for every new session (owner, 11 Dec 2026); the project menu says it is Work.
  expect(ui.el.querySelector(".new-task-head h1")?.textContent).toBe("What's on your mind?");
  expect(ui.el.querySelector("textarea")?.placeholder).toBe("Message Apollo");
  expect(ui.el.querySelector(".project-select")).not.toBeNull();
  expect(ui.el.querySelector(".connection-name")).not.toBeNull();
  expect(ui.el.querySelector(".dk-mode")?.textContent).toBe("Accept edits");
  // Fallback models moved from under the box into the model picker.
  expect(ui.el.querySelector(".composer-options")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button.run-chip")!.click());
  expect(ui.el.querySelector(".sheet-fallback-row")?.textContent).toBe("Fallback modelsNone");
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button.run-chip")!.click());

  const area = ui.el.querySelector("textarea")!;
  await act(async () => { setText.call(area, "Run tests"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => ui.el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());

  const createCall = ui.calls.find((c) => c.method === "thread/create");
  expect(createCall).toEqual({
    method: "thread/create",
    params: {
      connectionId: "local",
      projectRoot: null,
      model: "litellm/gpt-sol",
      title: "Run tests",
      autoTitle: true,
    },
  });
  expect("surface_v1" in (createCall!.params as Record<string, unknown>)).toBe(false);
  expect(opened).toBe("work-1");
});
