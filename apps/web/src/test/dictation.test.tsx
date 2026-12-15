// @vitest-environment jsdom
// The composer's dictation (views/Dictation.tsx) with fake getUserMedia and MediaRecorder and a fake core: hold vs
// quick tap, Esc through cancel(), the core's partials and final text, errors in plain words, and the microphone menu.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError, type Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { DICTATION_PREFS_KEY, DROPPED, MISSING_FINAL, MicButton, readDictationPrefs, useDictation, type Dictation, type DictationEnd } from "../views/Dictation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// jsdom 26's Blob has no arrayBuffer(); browsers and Electron do.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result as ArrayBuffer); r.readAsArrayBuffer(this); });
};

class FakeTrack { stopped = false; stop() { this.stopped = true; } }
class FakeStream { track = new FakeTrack(); getTracks() { return [this.track]; } }

class FakeRecorder {
  static made: FakeRecorder[] = [];
  static isTypeSupported(t: string) { return t === "audio/webm;codecs=opus"; }
  state: "inactive" | "recording" = "inactive";
  timeslice = 0;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(readonly stream: FakeStream, readonly options?: { mimeType?: string }) { FakeRecorder.made.push(this); }
  start(ms: number) { this.state = "recording"; this.timeslice = ms; }
  emit(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
  stop() {
    this.state = "inactive";
    this.emit(" [last]");
    queueMicrotask(() => this.onstop?.());
  }
}

let root: Root | null = null;
let streams: FakeStream[] = [];
let getUserMedia: ReturnType<typeof vi.fn>;
let now = 1_000;

beforeEach(() => {
  FakeRecorder.made = [];
  streams = [];
  localStorage.clear();
  getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", label: "Default" },
        { kind: "audioinput", deviceId: "usb-1", label: "Blue Yeti" },
        { kind: "videoinput", deviceId: "cam", label: "Camera" },
      ],
    },
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A fake core: each chunk's bytes are words heard; stop answers with all of them. */
function fakeCore(overrides: Partial<Record<string, (params: any) => unknown>> = {}) {
  const calls: { method: string; params: any }[] = [];
  let heard = "";
  const handlers: Record<string, (params: any) => unknown> = {
    "dictation/status": () => ({ available: true, reason: null, maxSeconds: 120 }),
    "dictation/start": () => { heard = ""; return { takeId: "take-1", maxSeconds: 120 }; },
    "dictation/chunk": (p) => { heard += atob(p.dataBase64); return { text: heard.trim(), full: false }; },
    "dictation/stop": () => ({ text: heard.replace(" [last]", "").trim() }),
    "dictation/cancel": () => ({ ok: true }),
    ...overrides,
  };
  const call = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    const h = handlers[method];
    if (!h) throw new RpcError(`method not found: ${method}`, "not_found", -32601);
    return h(params);
  }) as unknown as Call;
  return { call, calls, methods: () => calls.map((c) => c.method) };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

/** A stand-in composer: the hook, the mic, Esc to cancel and the text the take puts in the box. */
async function mount(core = fakeCore(), opts: { conn?: "open" | "connecting" } = {}) {
  const store = new Store();
  store.patch({ connState: opts.conn ?? "open" });
  const ended: (string | null)[] = [];
  const ends: DictationEnd[] = [];
  const partials: string[] = [];
  let api!: Dictation;
  function Composer() {
    const [box, setBox] = useState("");
    api = useDictation({ onPartial: (t) => { partials.push(t); setBox(t); }, onEnd: (t, end) => { ended.push(t); ends.push(end); setBox(t ?? ""); } });
    return (
      <div onKeyDown={(e) => { if (e.key === "Escape") api.cancel(); }}>
        <textarea value={box} readOnly />
        <MicButton dictation={api} />
      </div>
    );
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call: core.call, store, openSettings: () => {} }}><Composer /></AppContext>));
  await flush();
  const mic = () => el.querySelector<HTMLButtonElement>(".mic-button")!;
  const pointer = async (type: "pointerdown" | "pointerup", pointerType = "mouse", button = 0) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    Object.assign(e, { pointerType, pointerId: 1 });
    await act(async () => { mic().dispatchEvent(e); });
    await flush();
  };
  const recorder = () => FakeRecorder.made.at(-1)!;
  const speak = async (words: string) => { await act(async () => recorder().emit(words)); await flush(); };
  return { el, store, core, ended, ends, partials, mic, pointer, recorder, speak, api: () => api, box: () => el.querySelector("textarea")!.value };
}

describe("dictation", () => {
  it("press and hold records, streams the words into the box and keeps them on release", async () => {
    const ui = await mount();
    expect(ui.core.methods()).toEqual(["dictation/status"]);
    expect(ui.api().state).toBe("idle");
    await ui.pointer("pointerdown");
    expect(ui.api().state).toBe("listening");
    expect(ui.api().mode).toBe("hold");
    expect(ui.mic().getAttribute("aria-pressed")).toBe("true");
    expect(ui.recorder().timeslice).toBe(250);
    expect(ui.recorder().options).toEqual({ mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 48_000 });
    expect(ui.core.calls.find((c) => c.method === "dictation/start")!.params).toMatchObject({ mimeType: "audio/webm;codecs=opus" });
    await ui.speak("keep the mic ");
    await ui.speak("on the right");
    expect(ui.partials).toEqual(["keep the mic", "keep the mic on the right"]);
    expect(ui.box()).toBe("keep the mic on the right");
    expect(ui.core.calls.filter((c) => c.method === "dictation/chunk").map((c) => c.params.seq)).toEqual([0, 1]);
    now += 2_000;
    await ui.pointer("pointerup");
    expect(ui.ended).toEqual(["keep the mic on the right"]);
    expect(ui.ends).toEqual(["final"]);
    expect(ui.api().state).toBe("idle");
    expect(streams[0]!.track.stopped).toBe(true);
    expect(ui.core.methods().slice(-2)).toEqual(["dictation/chunk", "dictation/stop"]);
  });

  it("a quick tap keeps listening until the next tap", async () => {
    const ui = await mount();
    await ui.pointer("pointerdown");
    now += 120;
    await ui.pointer("pointerup");
    expect(ui.api().state).toBe("listening");
    expect(ui.api().mode).toBe("toggle");
    await ui.speak("hello there");
    now += 5_000;
    await ui.pointer("pointerdown");
    expect(ui.api().state).toBe("listening");
    await ui.pointer("pointerup");
    expect(ui.ended).toEqual(["hello there"]);
    expect(ui.api().state).toBe("idle");
  });

  it("Esc cancels through cancel(): the words go, the mic closes and the core take ends", async () => {
    const ui = await mount();
    await ui.pointer("pointerdown");
    await ui.speak("throw this away");
    await act(async () => { ui.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
    expect(ui.ended).toEqual([null]);
    expect(ui.ends).toEqual(["canceled"]);
    expect(ui.box()).toBe("");
    expect(ui.api().notice).toBe("Dictation canceled");
    expect(ui.el.querySelector('[role="status"]')!.textContent).toBe("Dictation canceled");
    expect(streams[0]!.track.stopped).toBe(true);
    expect(ui.core.methods()).toContain("dictation/cancel");
    expect(ui.core.methods()).not.toContain("dictation/stop");
    // The release after Esc does nothing.
    now += 2_000;
    await ui.pointer("pointerup");
    expect(ui.ended).toEqual([null]);
  });

  it("a blocked microphone says how to allow it on Windows", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Apollo Electron/38");
    getUserMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    const ui = await mount();
    await ui.pointer("pointerdown");
    expect(ui.api().state).toBe("idle");
    expect(ui.api().error).toMatch(/Settings → Privacy & security → Microphone/);
    expect(ui.ended).toEqual([null]);
    expect(ui.core.methods()).toContain("dictation/cancel");
  });

  it("no microphone and a core that cannot transcribe are said in plain words", async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException("none", "NotFoundError"));
    const ui = await mount();
    await ui.pointer("pointerdown");
    expect(ui.api().error).toBe("No microphone found. Plug one in, or right-click the mic to pick another.");

    act(() => root!.unmount());
    const down = await mount(fakeCore({ "dictation/status": () => ({ available: false, reason: "ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)", maxSeconds: 120 }) }));
    expect(down.api().state).toBe("unavailable");
    expect(down.mic().disabled).toBe(true);
    expect(down.mic().title).toBe("Dictation unavailable: ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)");
    // Ctrl+Space from the composer while unavailable: nothing records, and the start still ends.
    await act(async () => down.api().start("hold"));
    expect(down.ended).toEqual([null]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    const old = await mount(fakeCore({ "dictation/status": undefined }));
    expect(old.api().state).toBe("unavailable");
    expect(old.api().error).toMatch(/older than dictation/);
  });

  it("an engine failure keeps the words heard so far and shows the core's reason", async () => {
    let n = 0;
    const ui = await mount(fakeCore({
      "dictation/chunk": () => { if (n++ === 0) return { text: "half a sentence", full: false }; throw new RpcError("Dictation failed: the recording couldn't be decoded", "plugin_unavailable"); },
    }));
    await ui.pointer("pointerdown");
    await ui.speak("a");
    await ui.speak("b");
    expect(ui.api().error).toBe("Dictation failed: the recording couldn't be decoded");
    expect(ui.ended).toEqual(["half a sentence"]);
    expect(ui.ends).toEqual(["failed"]);
    expect(ui.api().state).toBe("idle");
  });

  it("a final with no words after words were heard keeps them, says so and ends as failed, never final", async () => {
    const ui = await mount(fakeCore({ "dictation/stop": () => ({ text: "  " }) }));
    await ui.pointer("pointerdown");
    await ui.speak("half heard");
    now += 2_000;
    await ui.pointer("pointerup");
    expect(ui.ended).toEqual(["half heard [last]"]);
    expect(ui.ends).toEqual(["failed"]);
    expect(ui.api().error).toBe(MISSING_FINAL);
    expect(ui.api().state).toBe("idle");

    // (The fake recorder hands over a last " [last]" chunk as it stops: heard, so kept.) A core that answers stop without
    // any text at all is the same.
    act(() => root!.unmount());
    const bare = await mount(fakeCore({ "dictation/stop": () => ({}) }));
    await bare.pointer("pointerdown");
    await bare.speak("some words");
    now += 2_000;
    await bare.pointer("pointerup");
    expect(bare.ended).toEqual(["some words [last]"]);
    expect(bare.ends).toEqual(["failed"]);
    expect(bare.api().error).toBe(MISSING_FINAL);
  });

  it("an empty take ends as empty with no words and no error", async () => {
    const ui = await mount(fakeCore({ "dictation/chunk": () => ({ text: "", full: false }), "dictation/stop": () => ({ text: "" }) }));
    await ui.pointer("pointerdown");
    await ui.speak("…");
    now += 2_000;
    await ui.pointer("pointerup");
    expect(ui.ended).toEqual([null]);
    expect(ui.ends).toEqual(["empty"]);
    expect(ui.api().error).toBeNull();
  });

  it("a dropped connection mid-take ends it and keeps the words", async () => {
    const ui = await mount();
    await ui.pointer("pointerdown");
    await ui.speak("words so far");
    await act(async () => ui.store.patch({ connState: "closed" }));
    await flush();
    expect(ui.api().error).toBe(DROPPED);
    expect(ui.ended).toEqual(["words so far"]);
    expect(streams[0]!.track.stopped).toBe(true);
  });

  it("the core's length bound finishes the take with its words", async () => {
    const ui = await mount(fakeCore({ "dictation/chunk": () => ({ text: "a long take", full: true }), "dictation/stop": () => ({ text: "a long take." }) }));
    await ui.pointer("pointerdown");
    await ui.speak("x");
    expect(ui.ended).toEqual(["a long take."]);
    expect(ui.api().state).toBe("idle");
  });

  it("right-click opens microphone settings: the device and hold or tap, saved in this browser", async () => {
    const ui = await mount();
    await act(async () => { ui.mic().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 900, clientY: 700 })); });
    await flush();
    const menu = ui.el.querySelector('[role="menu"][aria-label="Microphone settings"]')!;
    expect(menu).not.toBeNull();
    const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(items().map((b) => b.textContent)).toEqual([
      "System default", "Blue Yeti", "Hold to talkRelease to keep the words. A quick tap keeps listening until the next tap.", "Tap to start and stopEach press starts or stops listening.",
    ]);
    expect(items()[0]!.getAttribute("aria-checked")).toBe("true");
    await act(async () => items()[1]!.click());
    await act(async () => items()[3]!.click());
    expect(JSON.parse(localStorage.getItem(DICTATION_PREFS_KEY)!)).toEqual({ deviceId: "usb-1", press: "tap", sendOnRelease: false });
    expect(items()[1]!.getAttribute("aria-checked")).toBe("true");
    await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(ui.el.querySelector(".mic-menu")).toBeNull();

    // Tap preference: a press starts a toggle on the chosen microphone; the next press stops.
    await ui.pointer("pointerdown");
    expect(ui.api().mode).toBe("toggle");
    expect(getUserMedia.mock.calls[0]![0]).toMatchObject({ audio: { deviceId: { exact: "usb-1" } } });
    now += 2_000;
    await ui.pointer("pointerup");
    expect(ui.api().state).toBe("listening");
    await ui.pointer("pointerdown");
    await ui.pointer("pointerup");
    expect(ui.api().state).toBe("idle");
  });

  it("Send when I let go is a saved checkbox in the mic menu, off by default, and the tooltip says what a press does", async () => {
    expect(readDictationPrefs()).toEqual({ deviceId: null, press: "hold", sendOnRelease: false });
    const ui = await mount();
    expect(ui.mic().title).toBe("Hold to talk, or tap to start and stop · Ctrl+Space from anywhere · While listening, Enter keeps the words · Right-click for microphone settings");
    await act(async () => { ui.mic().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 900, clientY: 700 })); });
    await flush();
    const box = () => ui.el.querySelector<HTMLButtonElement>('.mic-menu [role="menuitemcheckbox"]')!;
    expect(box().textContent).toBe("Send when I let goLetting go of a held mic or Ctrl+Space sends a take of 3 words or more. Shorter takes stay in the box.");
    expect(box().getAttribute("aria-checked")).toBe("false");
    await act(async () => box().click());
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(readDictationPrefs().sendOnRelease).toBe(true);
    // Arrow keys reach it with the other items.
    const all = [...ui.el.querySelectorAll<HTMLElement>('.mic-menu [role^="menuitem"]')];
    expect(all.at(-1)).toBe(box());
    await act(async () => { ui.el.querySelector(".mic-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    // Without a composer that sends, letting go never sends, so the tooltip does not promise it.
    expect(ui.mic().title).toBe("Hold to talk, or tap to start and stop · Ctrl+Space from anywhere · While listening, Enter keeps the words · Right-click for microphone settings");
    await ui.pointer("pointerdown");
    expect(ui.mic().title).toBe("Enter or a tap stops and keeps the words · Esc cancels");
    // Corrupt or old prefs read as off.
    localStorage.setItem(DICTATION_PREFS_KEY, JSON.stringify({ press: "tap", sendOnRelease: "yes" }));
    expect(readDictationPrefs()).toEqual({ deviceId: null, press: "tap", sendOnRelease: false });
  });

  it("a touch long-press records and never opens the menu", async () => {
    const ui = await mount();
    await ui.pointer("pointerdown", "touch");
    await act(async () => { ui.mic().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    expect(ui.el.querySelector(".mic-menu")).toBeNull();
    expect(ui.api().state).toBe("listening");
    await ui.speak("held on a touch screen");
    now += 1_000;
    await ui.pointer("pointerup", "touch");
    expect(ui.ended).toEqual(["held on a touch screen"]);
  });

  it("a right-click never starts a take", async () => {
    const ui = await mount();
    await ui.pointer("pointerdown", "mouse", 2);
    expect(ui.api().state).toBe("idle");
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
