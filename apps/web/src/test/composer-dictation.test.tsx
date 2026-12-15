// @vitest-environment jsdom
// The chat composer's dictation keys end to end: the real Composer and useDictation with a fake microphone, recorder
// and core. Ctrl+Space from anywhere, tap vs hold, Enter / Ctrl+Enter / Shift+Enter / Esc while listening, sending
// only a take whose final text arrived, and "Send when I let go" with its three-word guard.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { DICTATION_PREFS_KEY, FINAL_WAIT_MS, MISSING_FINAL } from "../views/Dictation";
import { drafts } from "../views/drafts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// jsdom 26's Blob has no arrayBuffer(); browsers and Electron do.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result as ArrayBuffer); r.readAsArrayBuffer(this); });
};

const { Composer } = await import("../views/Composer");

class FakeTrack { stopped = false; stop() { this.stopped = true; } }
class FakeStream { track = new FakeTrack(); getTracks() { return [this.track]; } }
class FakeRecorder {
  static made: FakeRecorder[] = [];
  static isTypeSupported(t: string) { return t === "audio/webm;codecs=opus"; }
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(readonly stream: FakeStream) { FakeRecorder.made.push(this); }
  start() { this.state = "recording"; }
  emit(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
  stop() { this.state = "inactive"; queueMicrotask(() => this.onstop?.()); }
}

let root: Root | null = null;
let now = 1_000;

beforeEach(() => {
  FakeRecorder.made = [];
  localStorage.clear();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(async () => new FakeStream()), enumerateDevices: async () => [] } });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  drafts.delete("t1");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const at = "2026-01-01T00:00:00.000Z";
const base: Thread = { id: "t1", title: "Work", projectRoot: "/repo", projectLabel: "repo", connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };

const flush = async () => {
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

type Handler = (params: any) => unknown;
/** A fake core: each chunk's bytes are words heard; stop answers with all of them; every other method answers ok. */
async function mount(thread: Thread = base, overrides: Partial<Record<string, Handler>> = {}) {
  const calls: { method: string; params: any }[] = [];
  let heard = "";
  const handlers: Record<string, Handler> = {
    "dictation/status": () => ({ available: true, reason: null, maxSeconds: 120 }),
    "dictation/start": () => { heard = ""; return { takeId: "take-1", maxSeconds: 120 }; },
    "dictation/chunk": (p) => { heard += atob(p.dataBase64); return { text: heard.trim(), full: false }; },
    "dictation/stop": () => ({ text: heard.trim() }),
    "dictation/cancel": () => ({ ok: true }),
    ...overrides,
  };
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    const h = handlers[method];
    return h ? h(params) : { ok: true };
  }) as unknown as Call;
  const store = new Store();
  store.patch({ connState: "open", connections: [{ id: "local", kind: "local", name: "Mac mini", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
  const el = document.createElement("div");
  document.body.append(el);
  // Something outside the composer to type in, as the sidebar search or a settings field would be.
  const elsewhere = document.createElement("input");
  document.body.append(elsewhere);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {}, openThread: () => {} }}><Composer thread={thread} /></AppContext>));
  await flush();

  const area = () => el.querySelector("textarea")!;
  const mic = () => el.querySelector<HTMLButtonElement>(".mic-button")!;
  const key = async (type: "keydown" | "keyup", init: KeyboardEventInit, target: EventTarget = document.activeElement ?? document.body) => {
    const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    await act(async () => void target.dispatchEvent(e));
    await flush();
    return e;
  };
  const ctrlSpace = (type: "keydown" | "keyup", target?: EventTarget) => key(type, { code: "Space", key: " ", ctrlKey: type === "keydown" }, target);
  const enter = (init: KeyboardEventInit = {}, target: EventTarget = area()) => key("keydown", { key: "Enter", ...init }, target);
  const pointer = async (type: "pointerdown" | "pointerup" | "pointercancel") => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
    Object.assign(e, { pointerType: "mouse", pointerId: 1 });
    await act(async () => void mic().dispatchEvent(e));
    await flush();
  };
  const speak = async (words: string) => { await act(async () => FakeRecorder.made.at(-1)!.emit(words)); await flush(); };
  const type = async (text: string) => {
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), text); area().dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const sent = () => calls.filter((c) => /^thread\/(prompt|steer|queue\/add)$/.test(c.method)).map((c) => [c.method, c.params.text]);
  const listening = () => mic().getAttribute("aria-pressed") === "true";
  const note = () => el.querySelector(".dk-dict-note")?.textContent ?? null;
  return { el, elsewhere, calls, area, mic, key, ctrlSpace, enter, pointer, speak, type, sent, listening, note };
}

const sendOnRelease = (on: boolean) => localStorage.setItem(DICTATION_PREFS_KEY, JSON.stringify({ deviceId: null, press: "hold", sendOnRelease: on }));

describe("Ctrl+Space", () => {
  it("works from anywhere: it focuses the composer and starts listening", async () => {
    const ui = await mount();
    ui.elsewhere.focus();
    const e = await ui.ctrlSpace("keydown", ui.elsewhere);
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(ui.area());
    expect(ui.listening()).toBe(true);
    // The keys sit in the chin under the box, so the live words have the box to themselves.
    expect(ui.area().placeholder).toBe("Listening…");
    expect(ui.el.querySelector(".dk-chin .dk-dict-keys")!.textContent).toBe("Enter to send · Shift+Enter to keep · Esc to cancel");
  });

  it("a quick tap keeps listening until the next Ctrl+Space, which stops and keeps the words", async () => {
    const ui = await mount();
    await ui.ctrlSpace("keydown");
    now += 120;
    await ui.ctrlSpace("keyup");
    expect(ui.listening()).toBe(true);
    expect(ui.mic().getAttribute("aria-label")).toBe("Stop dictating");
    await ui.speak("hello there");
    now += 4_000;
    await ui.ctrlSpace("keydown");
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("hello there");
    // The tap's own release does nothing more.
    await ui.ctrlSpace("keyup");
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.filter((c) => c.method === "dictation/start")).toHaveLength(1);
  });

  it("held, it is push-to-talk: letting go keeps the words and sends nothing while Send when I let go is off", async () => {
    const ui = await mount();
    await ui.type("Fix");
    await ui.ctrlSpace("keydown");
    // Key repeat while held starts nothing more.
    await ui.key("keydown", { code: "Space", key: " ", ctrlKey: true, repeat: true });
    await ui.speak("the mic button please");
    now += 900;
    // Letting go of Ctrl first counts too.
    await ui.key("keyup", { key: "Control", code: "ControlLeft" });
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("Fix the mic button please");
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.filter((c) => c.method === "dictation/start")).toHaveLength(1);
  });

  it("with Send when I let go on, a held take of three words or more sends; a shorter one stays in the box", async () => {
    sendOnRelease(true);
    const ui = await mount();
    await ui.ctrlSpace("keydown");
    await ui.speak("fix it");
    now += 900;
    await ui.ctrlSpace("keyup");
    expect(ui.area().value).toBe("fix it");
    expect(ui.sent()).toEqual([]);

    await ui.ctrlSpace("keydown");
    await ui.speak("and the mic");
    now += 900;
    await ui.ctrlSpace("keyup");
    expect(ui.sent()).toEqual([["thread/prompt", "fix it and the mic"]]);
    expect(ui.area().value).toBe("");

    // A quick tap is never a release, even with the setting on.
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("three words here");
    await ui.ctrlSpace("keydown");
    expect(ui.area().value).toBe("three words here");
    expect(ui.sent()).toHaveLength(1);
  });

  it("the window losing focus mid-hold stops and keeps the words", async () => {
    sendOnRelease(true);
    const ui = await mount();
    await ui.ctrlSpace("keydown");
    await ui.speak("lost the keys here");
    now += 900;
    await act(async () => void window.dispatchEvent(new Event("blur")));
    await flush();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("lost the keys here");
    expect(ui.sent()).toEqual([]);
  });
});

describe("the mic", () => {
  it("a held mic with Send when I let go on sends three words or more; a quick tap while listening stops and keeps", async () => {
    sendOnRelease(true);
    const ui = await mount();
    await ui.pointer("pointerdown");
    await ui.speak("two words");
    now += 900;
    await ui.pointer("pointerup");
    expect(ui.sent()).toEqual([]);
    expect(ui.area().value).toBe("two words");

    await ui.pointer("pointerdown");
    await ui.speak("now send it please");
    now += 900;
    await ui.pointer("pointerup");
    expect(ui.sent()).toEqual([["thread/prompt", "two words now send it please"]]);

    // Tap on, tap off: kept, never sent.
    await ui.pointer("pointerdown");
    now += 100;
    await ui.pointer("pointerup");
    await ui.speak("keep these words please");
    await ui.pointer("pointerdown");
    now += 100;
    await ui.pointer("pointerup");
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("keep these words please");
    expect(ui.sent()).toHaveLength(1);
  });

  it("a pointer the browser takes away (pointercancel) stops and keeps, even with Send when I let go on", async () => {
    sendOnRelease(true);
    const ui = await mount();
    await ui.pointer("pointerdown");
    await ui.speak("four words right here");
    now += 900;
    await ui.pointer("pointercancel");
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("four words right here");
    expect(ui.sent()).toEqual([]);
  });

  it("Ctrl+Enter during a held mic queues, and letting go afterwards does not turn it into a steer", async () => {
    sendOnRelease(true);
    let finish!: (v: { text: string }) => void;
    const ui = await mount({ ...base, status: "running" }, { "dictation/stop": () => new Promise((r) => { finish = r; }) });
    await ui.pointer("pointerdown");
    await ui.speak("queue this one please");
    await ui.enter({ ctrlKey: true });
    now += 900;
    await ui.pointer("pointerup");
    await act(async () => finish({ text: "queue this one please" }));
    await flush();
    expect(ui.sent()).toEqual([["thread/queue/add", "queue this one please"]]);
  });

  it("the tooltip names the shortcut, the keys while listening and the settings", async () => {
    const ui = await mount();
    expect(ui.mic().title).toBe("Hold to talk, or tap to start and stop · Ctrl+Space from anywhere · While listening, Enter sends and Shift+Enter keeps the words · Right-click for microphone settings");
    await ui.ctrlSpace("keydown");
    expect(ui.mic().title).toBe("Enter sends · Shift+Enter or a tap stops and keeps the words · Esc cancels");
    await ui.key("keydown", { key: "Escape" });
    sendOnRelease(true);
    await act(async () => { ui.mic().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 900, clientY: 700 })); });
    await act(async () => { ui.el.querySelector(".mic-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(ui.mic().title).toBe("Hold to talk and let go to send (3 words or more), or tap to start and stop · Ctrl+Space from anywhere · While listening, Enter sends and Shift+Enter keeps the words · Right-click for microphone settings");
  });
});

describe("keys while listening", () => {
  it("Enter stops and sends the box only once the final text arrives", async () => {
    let finish!: (v: { text: string }) => void;
    const ui = await mount(base, { "dictation/stop": () => new Promise((r) => { finish = r; }) });
    await ui.type("Fix");
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("the mic");
    const e = await ui.enter();
    expect(e.defaultPrevented).toBe(true);
    expect(ui.calls.some((c) => c.method === "dictation/stop")).toBe(true);
    expect(ui.sent()).toEqual([]);
    // Enter again while finishing changes nothing.
    await ui.enter();
    await act(async () => finish({ text: "the mic button" }));
    await flush();
    expect(ui.sent()).toEqual([["thread/prompt", "Fix the mic button"]]);
    expect(ui.area().value).toBe("");
  });

  it("during a run Enter steers and Ctrl/Cmd+Enter queues, as when typing", async () => {
    const ui = await mount({ ...base, status: "running" });
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    expect(ui.area().placeholder).toBe("Listening…");
    expect(ui.el.querySelector(".dk-chin .dk-dict-keys")!.textContent).toBe("Enter to steer · Ctrl+Enter to queue · Shift+Enter to keep · Esc to cancel");
    await ui.speak("look at the tests");
    await ui.enter();
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("then the docs");
    await ui.enter({ ctrlKey: true });
    await ui.pointer("pointerdown");
    now += 100;
    await ui.pointer("pointerup");
    await ui.speak("and the build");
    await ui.enter({ metaKey: true });
    expect(ui.sent()).toEqual([["thread/steer", "look at the tests"], ["thread/queue/add", "then the docs"], ["thread/queue/add", "and the build"]]);
  });

  it("Shift+Enter stops and keeps; Esc cancels and keeps only what was typed; neither sends or stops the run", async () => {
    const ui = await mount({ ...base, status: "running" });
    await ui.type("Note:");
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("keep this");
    await ui.enter({ shiftKey: true });
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("Note: keep this");

    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("throw this away");
    const esc = await ui.key("keydown", { key: "Escape" }, ui.area());
    expect(esc.defaultPrevented).toBe(true);
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("Note: keep this");
    expect(ui.note()).toBe("Dictation canceled");
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.some((c) => c.method === "thread/abort")).toBe(false);
  });

  it("Enter in a field outside the composer is left alone", async () => {
    const ui = await mount();
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("still listening");
    ui.elsewhere.focus();
    const e = await ui.enter({}, ui.elsewhere);
    expect(e.defaultPrevented).toBe(false);
    expect(ui.listening()).toBe(true);
  });
});

describe("a take that does not finish", () => {
  it("a failed stop keeps the words heard, shows why and sends nothing", async () => {
    const ui = await mount(base, { "dictation/stop": () => { throw new RpcError("Dictation failed: the recording couldn't be decoded", "plugin_unavailable"); } });
    await ui.type("Fix");
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("the mic");
    await ui.enter();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("Fix the mic");
    expect(ui.note()).toBe("Dictation failed: the recording couldn't be decoded");
    expect(ui.sent()).toEqual([]);
  });

  it("a chunk that fails after Enter keeps the words heard, shows why and sends nothing", async () => {
    let n = 0;
    let fail!: (e: unknown) => void;
    const ui = await mount(base, {
      "dictation/chunk": () => (n++ === 0 ? { text: "half a sentence", full: false } : new Promise((_, reject) => { fail = reject; })),
    });
    await ui.pointer("pointerdown");
    now += 100;
    await ui.pointer("pointerup");
    await ui.speak("a");
    await ui.speak("b");
    await ui.enter();
    expect(ui.sent()).toEqual([]);
    await act(async () => fail(new RpcError("Dictation failed: the engine stopped", "plugin_unavailable")));
    await flush();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("half a sentence");
    expect(ui.note()).toBe("Dictation failed: the engine stopped");
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.some((c) => c.method === "dictation/stop")).toBe(false);
  });

  it("a missing final keeps the words heard, says so and sends nothing", async () => {
    const ui = await mount(base, { "dictation/stop": () => ({ text: "" }) });
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("words so far");
    await ui.enter();
    expect(ui.area().value).toBe("words so far");
    expect(ui.note()).toBe(MISSING_FINAL);
    expect(ui.sent()).toEqual([]);
  });

  it("a final that never comes back ends the take after FINAL_WAIT_MS with the words heard and an error", async () => {
    const realSetTimeout = window.setTimeout;
    let expire: (() => void) | null = null;
    vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === FINAL_WAIT_MS) { expire = fn; return 999_999; }
      return realSetTimeout(fn, ms);
    }) as typeof window.setTimeout);
    const ui = await mount(base, { "dictation/stop": () => new Promise(() => {}) });
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("words before the hang");
    await ui.enter();
    expect(ui.listening()).toBe(true);
    expect(expire).not.toBeNull();
    await act(async () => expire!());
    await flush();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("words before the hang");
    expect(ui.note()).toBe(MISSING_FINAL);
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.some((c) => c.method === "dictation/cancel")).toBe(true);
  });

  it("a final chunk that never comes back is bounded the same way", async () => {
    const realSetTimeout = window.setTimeout;
    let expire: (() => void) | null = null;
    vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === FINAL_WAIT_MS) { expire = fn; return 999_999; }
      return realSetTimeout(fn, ms);
    }) as typeof window.setTimeout);
    let n = 0;
    const ui = await mount(base, { "dictation/chunk": () => (n++ === 0 ? { text: "first words", full: false } : new Promise(() => {})) });
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("a");
    await ui.speak("b");
    await ui.enter();
    await act(async () => expire!());
    await flush();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("first words");
    expect(ui.note()).toBe(MISSING_FINAL);
    expect(ui.sent()).toEqual([]);
    expect(ui.calls.some((c) => c.method === "dictation/stop")).toBe(false);
  });

  it("a dictated send that the core refuses puts the words back once, not twice", async () => {
    const ui = await mount(base, { "thread/prompt": () => { throw new RpcError("busy", null); } });
    await ui.type("Fix");
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("the mic");
    await ui.enter();
    expect(ui.sent()).toEqual([["thread/prompt", "Fix the mic"]]);
    expect(ui.area().value).toBe("Fix the mic");
  });

  it("an empty take sends nothing, not even what was typed", async () => {
    const ui = await mount(base, { "dictation/chunk": () => ({ text: "", full: false }), "dictation/stop": () => ({ text: "" }) });
    await ui.type("Typed first");
    await ui.ctrlSpace("keydown");
    now += 100;
    await ui.ctrlSpace("keyup");
    await ui.speak("…");
    await ui.enter();
    expect(ui.listening()).toBe(false);
    expect(ui.area().value).toBe("Typed first");
    expect(ui.note()).toBe("Nothing heard, so nothing was sent");
    expect(ui.sent()).toEqual([]);
    // Sending is back to normal afterwards.
    await ui.enter();
    expect(ui.sent()).toEqual([["thread/prompt", "Typed first"]]);
  });
});
