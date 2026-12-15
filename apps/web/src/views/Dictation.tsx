import { use, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type Ref } from "react";
import { RpcError, type Call } from "../client/rpc";
import type { Store } from "../client/store";
import { AppContext } from "../context";
import { Icon } from "./common";

/**
 * Dictation for the composer, as Claude Code does it: press and hold the mic to record and release to keep the words;
 * a quick tap keeps listening until the next tap; Esc cancels ("Dictation canceled"). Words stream into the composer
 * while listening. Transcription runs on the core host, on-device: audio never leaves the owner's machines. Each take
 * ends with how it went (`DictationEnd`), so the composer sends only a take whose final text arrived.
 *
 * The browser records with MediaRecorder (webm/opus in Chromium and Electron) in 250 ms pieces and sends them with
 * `dictation/chunk`; each reply carries everything heard so far (`onPartial`), and `dictation/stop` the final text
 * (`onEnd`). The composer owns the keys (Ctrl+Space from anywhere, Enter, Shift+Enter and Esc while listening; see
 * `useComposerDictation`) and calls `start`/`stop`/`cancel`; `MicButton` owns the pointer and the microphone settings
 * (right-click). iPhone dictates natively and does not use this.
 */

export type DictationState = "idle" | "listening" | "finishing" | "unavailable";
/** "hold": recording while pressed. "toggle": a quick tap started it; the next tap stops it. */
export type DictationMode = "hold" | "toggle";

export interface Dictation {
  state: DictationState;
  mode: DictationMode;
  /** Live input level from 0 to 1, for the waveform; 0 when not listening. */
  level: number;
  /** Why dictation cannot run, or why the last take failed, in plain words; null when all is well. */
  error: string | null;
  /** A passing note for a live region, such as "Dictation canceled"; null otherwise. */
  notice: string | null;
  /** Starts a take; while listening it switches the take's mode instead (a quick tap turns a hold into a toggle). */
  start: (mode: DictationMode) => void;
  /** Stops listening and keeps the words: `onEnd` gets the final text. */
  stop: () => void;
  /** Stops listening and throws the words away: `onEnd` gets null. */
  cancel: () => void;
}

/**
 * How a take ended. "final": the core returned the final text. "empty": nothing was heard. "failed": the take went
 * wrong, or the core never sent the final text; the words heard so far come with it and `error` says why.
 * "canceled": Esc or `cancel()`.
 */
export type DictationEnd = "final" | "empty" | "failed" | "canceled";

export interface DictationOptions {
  /** Everything heard so far in this take; each call replaces the previous one. */
  onPartial: (text: string) => void;
  /** The take's text (the final text, or on a failure the words heard so far), or null when there are none. */
  onEnd: (text: string | null, end: DictationEnd) => void;
}

/** How the mic button answers a press: "hold" records while held (a quick tap still toggles); "tap" always toggles. */
export type MicPress = "hold" | "tap";
export interface DictationPrefs {
  /** An `enumerateDevices` audio input id; null for the system default. */
  deviceId: string | null;
  press: MicPress;
  /** Letting go of a held mic or Ctrl+Space sends a take of `SEND_MIN_WORDS` words or more. Off by default. */
  sendOnRelease: boolean;
}

export const DICTATION_PREFS_KEY = "apollo.dictation";
/** A press shorter than this is a tap. */
export const TAP_MS = 300;
/** A held take shorter than this stays in the box even with "Send when I let go" on: a stray word is never sent. */
export const SEND_MIN_WORDS = 3;
const CHUNK_MS = 250;
/** How long after stopping the final text may take before the take ends without it (words kept, error shown). */
export const FINAL_WAIT_MS = 20_000;
const NOTICE_MS = 3000;

export function readDictationPrefs(): DictationPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(DICTATION_PREFS_KEY) ?? "{}") as Partial<DictationPrefs>;
    return { deviceId: typeof raw.deviceId === "string" ? raw.deviceId : null, press: raw.press === "tap" ? "tap" : "hold", sendOnRelease: raw.sendOnRelease === true };
  } catch {
    return { deviceId: null, press: "hold", sendOnRelease: false };
  }
}

export function writeDictationPrefs(prefs: DictationPrefs) {
  localStorage.setItem(DICTATION_PREFS_KEY, JSON.stringify(prefs));
}

const onWindows = () => typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
export const DROPPED = "The connection to Apollo dropped mid-take. The words so far are kept.";
export const MISSING_FINAL = "Dictation didn't get the final words back from Apollo. The words heard so far are kept.";
const OLD_CORE = "Dictation unavailable: this Apollo core is older than dictation. Update it and try again.";

/** getUserMedia's failures in plain words. */
export function micMessage(e: unknown): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return onWindows()
      ? "Microphone access is blocked. In Windows, open Settings → Privacy & security → Microphone and turn on Microphone access and “Let desktop apps access your microphone”, then try again."
      : "Microphone access is blocked. Allow the microphone for Apollo in your system or browser settings, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found. Plug one in, or right-click the mic to pick another.";
  if (name === "NotReadableError" || name === "AbortError") return "The microphone is busy in another app or turned off.";
  return `The microphone couldn't start${e instanceof Error && e.message ? ` (${e.message})` : ""}.`;
}

/** The core's answer in plain words: its own reason when it gave one. */
function coreMessage(e: unknown): string {
  if (e instanceof RpcError) {
    if (e.code === -32601) return OLD_CORE;
    if (e.message === "disconnected" || e.rpcCode === "not_found") return DROPPED;
    if (/^Dictation /.test(e.message)) return e.message;
    return `Dictation failed: ${e.message}`;
  }
  return `Dictation failed: ${e instanceof Error ? e.message : String(e)}`;
}

class Failure extends Error {}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

interface Take {
  id: string | null;
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  seq: number;
  sending: Promise<void>;
  text: string;
  stopping: boolean;
  over: boolean;
  meter: { ctx: AudioContext; timer: number } | null;
  /** The `FINAL_WAIT_MS` timer, from the moment the take starts stopping. */
  deadline: number | null;
}

async function openMic(deviceId: string | null): Promise<MediaStream> {
  const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!media?.getUserMedia) throw new Failure("This page can't use the microphone. It needs the desktop app or an https page.");
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId) {
    try {
      return await media.getUserMedia({ audio: { ...audio, deviceId: { exact: deviceId } } });
    } catch (e) {
      // The chosen microphone is gone: the default one still works.
      if (!(e instanceof Error) || (e.name !== "NotFoundError" && e.name !== "OverconstrainedError")) throw e;
    }
  }
  return media.getUserMedia({ audio });
}

function recordingType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported?.(t)) ?? "";
}

/** Feeds `setLevel` about 20 times a second from the microphone's loudness; nothing where Web Audio is missing. */
function startMeter(stream: MediaStream, setLevel: (n: number) => void): Take["meter"] {
  const Ctx = typeof AudioContext !== "undefined" ? AudioContext : undefined;
  if (!Ctx) return null;
  try {
    const ctx = new Ctx();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let last = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      // Speech sits around 0.02–0.2 RMS; the square root spreads it across the bar.
      const level = Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length) * 6));
      if (Math.abs(level - last) > 0.02) setLevel((last = level));
    }, 50);
    return { ctx, timer };
  } catch {
    return null;
  }
}

function release(take: Take) {
  const rec = take.recorder;
  if (rec) {
    rec.ondataavailable = null;
    if (rec.state !== "inactive") {
      try { rec.stop(); } catch { /* already stopped */ }
    }
  }
  for (const track of take.stream?.getTracks() ?? []) track.stop();
  if (take.meter) {
    window.clearInterval(take.meter.timer);
    void take.meter.ctx.close().catch(() => {});
    take.meter = null;
  }
}

export function useDictation(options: DictationOptions): Dictation {
  const app = use(AppContext);
  const call: Call | null = app?.call ?? null;
  const store: Store | null = app?.store ?? null;
  const opts = useRef(options);
  opts.current = options;
  const [state, setState] = useState<DictationState>(app ? "idle" : "unavailable");
  const [mode, setMode] = useState<DictationMode>("hold");
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(app ? null : "Dictation needs a connection to Apollo.");
  const [notice, setNotice] = useState<string | null>(null);
  const takeRef = useRef<Take | null>(null);
  /** The core's reason it cannot transcribe, from `dictation/status`. */
  const blocked = useRef<string | null>(null);

  const settle = useCallback((take: Take, text: string | null, end: DictationEnd) => {
    if (take.deadline !== null) { window.clearTimeout(take.deadline); take.deadline = null; }
    if (takeRef.current !== take) return;
    takeRef.current = null;
    setLevel(0);
    setState(blocked.current ? "unavailable" : "idle");
    opts.current.onEnd(text, end);
  }, []);

  /** Ends a take that went wrong: the words heard so far stay in the box. */
  const fail = useCallback((take: Take, message: string) => {
    if (take.over) return;
    take.over = true;
    release(take);
    if (take.id && call) call("dictation/cancel", { takeId: take.id }).catch(() => {});
    if (/^Dictation unavailable/.test(message)) blocked.current = message;
    setError(message);
    settle(take, take.text.trim() || null, "failed");
  }, [call, settle]);

  /** Stopping has begun: the final text has `FINAL_WAIT_MS` to come back, or the take ends with the words heard. */
  const awaitFinal = useCallback((take: Take) => {
    take.stopping = true;
    setState("finishing");
    take.deadline ??= window.setTimeout(() => { take.deadline = null; fail(take, MISSING_FINAL); }, FINAL_WAIT_MS);
  }, [fail]);

  // Whether the core can transcribe at all, asked again each time the connection opens.
  const conn = useRef(store?.getState().connState);
  useEffect(() => {
    if (!call || !store) return;
    let live = true;
    const check = () => {
      call("dictation/status", {}).then(
        (s) => {
          if (!live) return;
          blocked.current = s.available ? null : `Dictation unavailable: ${s.reason ?? "unknown reason"}`;
          if (!takeRef.current) {
            setState(blocked.current ? "unavailable" : "idle");
            setError((e) => (blocked.current ?? (e && /^Dictation unavailable/.test(e) ? null : e)));
          }
        },
        (e: unknown) => {
          if (!live || (e instanceof RpcError && e.message === "disconnected")) return;
          if (e instanceof RpcError && e.code === -32601) {
            blocked.current = OLD_CORE;
            if (!takeRef.current) { setState("unavailable"); setError(blocked.current); }
          }
        },
      );
    };
    if (store.getState().connState === "open") check();
    const unsubscribe = store.subscribe(() => {
      const next = store.getState().connState;
      if (next === conn.current) return;
      conn.current = next;
      if (next === "open") check();
      else if (takeRef.current) fail(takeRef.current, DROPPED);
    });
    return () => { live = false; unsubscribe(); };
  }, [call, store, fail]);

  // A take never outlives the composer.
  useEffect(() => () => {
    const take = takeRef.current;
    if (!take) return;
    takeRef.current = null;
    take.over = true;
    if (take.deadline !== null) window.clearTimeout(take.deadline);
    release(take);
    if (take.id && call) call("dictation/cancel", { takeId: take.id }).catch(() => {});
  }, [call]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const finish = useCallback(async (take: Take) => {
    if (!call) return;
    try {
      const rec = take.recorder!;
      if (rec.state !== "inactive") {
        const stopped = new Promise<void>((resolve) => { rec.onstop = () => resolve(); });
        rec.stop();
        await stopped;
      }
      release(take);
      setLevel(0);
      await take.sending;
      if (take.over) return;
      const done = await call("dictation/stop", { takeId: take.id! });
      if (take.over) return;
      take.over = true;
      const final = typeof done?.text === "string" ? done.text.trim() : null;
      if (final) return settle(take, final, "final");
      const heard = take.text.trim();
      // No final text although words were heard (or no text at all): keep the words and say so, never pass them off as final.
      if (final === null || heard) {
        setError(MISSING_FINAL);
        return settle(take, heard || null, "failed");
      }
      settle(take, null, "empty");
    } catch (e) {
      fail(take, coreMessage(e));
    }
  }, [call, fail, settle]);

  const send = useCallback((take: Take, blob: Blob) => {
    if (!call) return;
    take.sending = take.sending.then(async () => {
      if (take.over) return;
      const dataBase64 = base64(new Uint8Array(await blob.arrayBuffer()));
      if (take.over) return;
      const r = await call("dictation/chunk", { takeId: take.id!, seq: take.seq++, dataBase64 });
      if (take.over) return;
      if (r.text !== take.text) {
        take.text = r.text;
        opts.current.onPartial(r.text);
      }
      // The core stopped listening at its length bound: keep what it heard.
      if (r.full && !take.stopping) {
        awaitFinal(take);
        void finish(take);
      }
    }).catch((e: unknown) => fail(take, coreMessage(e)));
  }, [awaitFinal, call, fail, finish]);

  const run = useCallback(async (take: Take) => {
    if (!call) return;
    const mimeType = recordingType();
    const [mic, core] = await Promise.allSettled([
      openMic(readDictationPrefs().deviceId),
      call("dictation/start", { locale: navigator.language || "en-US", ...(mimeType && { mimeType }) }),
    ]);
    if (mic.status === "fulfilled") take.stream = mic.value;
    if (core.status === "fulfilled") take.id = core.value.takeId;
    if (take.over) {
      // Canceled while the mic and the core were starting.
      release(take);
      if (take.id) call("dictation/cancel", { takeId: take.id }).catch(() => {});
      return;
    }
    if (mic.status === "rejected") return fail(take, mic.reason instanceof Failure ? mic.reason.message : micMessage(mic.reason));
    if (core.status === "rejected") return fail(take, coreMessage(core.reason));
    if (typeof MediaRecorder === "undefined") return fail(take, "This browser can't record audio.");
    try {
      // Chromium's default is about 128 kbit/s; speech needs far less, and a long take stays well inside the core's bound.
      const rec = new MediaRecorder(take.stream!, { ...(mimeType && { mimeType }), audioBitsPerSecond: 48_000 });
      take.recorder = rec;
      rec.ondataavailable = (e) => { if (e.data.size > 0) send(take, e.data); };
      rec.start(CHUNK_MS);
    } catch (e) {
      return fail(take, `This browser can't record audio${e instanceof Error && e.message ? ` (${e.message})` : ""}.`);
    }
    take.meter = startMeter(take.stream!, setLevel);
    // Released before the microphone opened.
    if (take.stopping) void finish(take);
  }, [call, fail, finish, send]);

  const start = useCallback((next: DictationMode) => {
    if (takeRef.current) {
      if (!takeRef.current.stopping) setMode(next);
      return;
    }
    if (!call || blocked.current) {
      // As before the voice work: a start that cannot run still ends, so the composer never waits on it.
      setError(blocked.current ?? "Dictation needs a connection to Apollo.");
      opts.current.onEnd(null, "failed");
      return;
    }
    const take: Take = { id: null, stream: null, recorder: null, seq: 0, sending: Promise.resolve(), text: "", stopping: false, over: false, meter: null, deadline: null };
    takeRef.current = take;
    setMode(next);
    setError(null);
    setNotice(null);
    setState("listening");
    void run(take);
  }, [call, run]);

  const stop = useCallback(() => {
    const take = takeRef.current;
    if (!take || take.stopping || take.over) return;
    awaitFinal(take);
    if (take.recorder) void finish(take);
  }, [awaitFinal, finish]);

  const cancel = useCallback(() => {
    const take = takeRef.current;
    if (!take) return;
    take.over = true;
    release(take);
    if (take.id && call) call("dictation/cancel", { takeId: take.id }).catch(() => {});
    setNotice("Dictation canceled");
    settle(take, null, "canceled");
  }, [call, settle]);

  return useMemo<Dictation>(() => ({ state, mode, level, error, notice, start, stop, cancel }), [state, mode, level, error, notice, start, stop, cancel]);
}

/**
 * The mic's tooltip: what a press does with the saved settings, the shortcut, the keys while listening (`sends`: the
 * composer sends on Enter) and the settings menu.
 */
export function micTitle(prefs: DictationPrefs, sends = false): string {
  const press = prefs.press === "tap" ? "Tap to start and stop"
    : prefs.sendOnRelease && sends ? `Hold to talk and let go to send (${SEND_MIN_WORDS} words or more), or tap to start and stop`
    : "Hold to talk, or tap to start and stop";
  return `${press} · Ctrl+Space from anywhere · ${sends ? "While listening, Enter sends and Shift+Enter keeps the words" : "While listening, Enter keeps the words"} · Right-click for microphone settings`;
}
/** The mic's tooltip while listening. */
export function micListeningTitle(sends = false): string {
  return sends ? "Enter sends · Shift+Enter or a tap stops and keeps the words · Esc cancels" : "Enter or a tap stops and keeps the words · Esc cancels";
}

/**
 * The composer's mic button. Owns the pointer gestures (press and hold, quick tap, right-click for microphone
 * settings); the composer owns the keys and calls `start`/`stop`/`cancel`. Letting go of a hold calls `onHoldRelease`
 * when given (the composer may send the take), else `stop`.
 */
export function MicButton({ dictation, disabled = false, onHoldRelease, buttonRef, sends = false }: {
  dictation: Dictation;
  disabled?: boolean;
  onHoldRelease?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  /** The composer sends on Enter while listening (and on letting go, with that setting): the tooltip says so. */
  sends?: boolean;
}) {
  const off = disabled || dictation.state === "unavailable";
  const busy = dictation.state === "listening" || dictation.state === "finishing";
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const press = useRef<{ at: number; stopOnUp: boolean; started: boolean } | null>(null);
  const lastPointer = useRef<string>("mouse");

  const down = (e: ReactPointerEvent<HTMLButtonElement>) => {
    lastPointer.current = e.pointerType;
    if (e.button !== 0 || off) return;
    // Keeps the caret in the composer while the words stream in.
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (busy) {
      press.current = { at: Date.now(), stopOnUp: true, started: false };
      return;
    }
    const tap = readDictationPrefs().press === "tap";
    press.current = { at: Date.now(), stopOnUp: false, started: !tap };
    dictation.start(tap ? "toggle" : "hold");
  };

  /** `canceled`: the browser took the pointer (pointercancel); that ends a hold and keeps the words, never sends. */
  const up = (canceled = false) => {
    const p = press.current;
    press.current = null;
    if (!p) return;
    if (p.stopOnUp) return dictation.stop();
    if (!p.started) return;
    if (canceled) return dictation.stop();
    // A quick tap keeps listening until the next tap; a hold ends when released.
    if (Date.now() - p.at < TAP_MS) dictation.start("toggle");
    else if (onHoldRelease) onHoldRelease();
    else dictation.stop();
  };

  const label = off && dictation.error ? `Dictate (${dictation.error})`
    : busy ? (dictation.mode === "toggle" ? "Stop dictating" : "Dictating. Release to keep the words.")
    : "Dictate. Press and hold to record, or tap to start and stop.";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`mic-button${busy ? " listening" : ""}`}
        aria-label={label}
        aria-pressed={busy}
        title={off && dictation.error ? dictation.error : busy ? micListeningTitle(sends) : micTitle(readDictationPrefs(), sends)}
        disabled={off}
        onPointerDown={down}
        onPointerUp={() => up()}
        onPointerCancel={() => up(true)}
        // Enter or Space on the focused button: start and stop like a tap.
        onClick={(e) => { if (e.detail === 0) (busy ? dictation.stop() : dictation.start("toggle")); }}
        onContextMenu={(e) => {
          e.preventDefault();
          // A touch long-press is a hold, never a menu.
          if (lastPointer.current === "touch" || lastPointer.current === "pen") return;
          lastPointer.current = "mouse";
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: e.clientX || r.right, y: e.clientY || r.top });
        }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
        </svg>
      </button>
      <span className="sr-only" role="status">{dictation.notice ?? (busy ? "" : (dictation.error ?? ""))}</span>
      {menu && <MicMenu at={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

/**
 * Right-click on the mic: which microphone, whether a press holds or toggles, and whether letting go of a hold sends.
 * Saved in this browser.
 */
function MicMenu({ at, onClose }: { at: { x: number; y: number }; onClose: () => void }) {
  const [prefs, setPrefs] = useState(readDictationPrefs);
  const [devices, setDevices] = useState<MediaDeviceInfo[] | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media?.enumerateDevices) { setDevices([]); return; }
    let live = true;
    media.enumerateDevices().then((all) => { if (live) setDevices(all.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications")); }, () => { if (live) setDevices([]); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [onClose]);

  const save = (next: DictationPrefs) => {
    setPrefs(next);
    writeDictationPrefs(next);
  };

  const keys = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const chosen = prefs.deviceId && devices?.some((d) => d.deviceId === prefs.deviceId) ? prefs.deviceId : null;
  const item = (checked: boolean, label: string, onPick: () => void, detail?: string) => (
    <button key={label} type="button" role="menuitemradio" aria-checked={checked} onClick={onPick}>
      <Icon name="check" /><span>{label}{detail && <small>{detail}</small>}</span>
    </button>
  );

  return (
    <div ref={ref} className="menu mic-menu" role="menu" aria-label="Microphone settings" onKeyDown={keys}
      style={{ right: Math.max(8, window.innerWidth - at.x), bottom: Math.max(8, window.innerHeight - at.y + 6) }}>
      <div className="menu-label">Microphone</div>
      {item(chosen === null, "System default", () => save({ ...prefs, deviceId: null }))}
      {devices === null && <div className="menu-label">Looking for microphones…</div>}
      {devices?.map((d, i) => item(chosen === d.deviceId, d.label || `Microphone ${i + 1}`, () => save({ ...prefs, deviceId: d.deviceId })))}
      {devices?.length === 0 && <div className="menu-label">No other microphones found</div>}
      <div className="menu-label">Mic button</div>
      {item(prefs.press === "hold", "Hold to talk", () => save({ ...prefs, press: "hold" }), "Release to keep the words. A quick tap keeps listening until the next tap.")}
      {item(prefs.press === "tap", "Tap to start and stop", () => save({ ...prefs, press: "tap" }), "Each press starts or stops listening.")}
      <button type="button" role="menuitemcheckbox" aria-checked={prefs.sendOnRelease} onClick={() => save({ ...prefs, sendOnRelease: !prefs.sendOnRelease })}>
        {/* The menu's styles hide a radio's check until chosen; a checkbox does the same here. */}
        <span style={{ display: "contents", visibility: prefs.sendOnRelease ? "visible" : "hidden" }}><Icon name="check" /></span>
        <span>Send when I let go<small style={{ display: "block", color: "var(--muted)", fontSize: "var(--text-sm)", lineHeight: 1.4 }}>Letting go of a held mic or Ctrl+Space sends a take of {SEND_MIN_WORDS} words or more. Shorter takes stay in the box.</small></span>
      </button>
    </div>
  );
}
