import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { MicButton, SEND_MIN_WORDS, TAP_MS, readDictationPrefs, useDictation, type Dictation, type DictationEnd } from "../Dictation";
import { Waveform } from "./Chin";

/** Appends dictated words to what was typed, with one space between. */
export function joinDictated(typed: string, heard: string): string {
  const words = heard.trim();
  if (!words) return typed;
  return typed.trim() ? `${typed.replace(/\s+$/, "")} ${words}` : words;
}

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** Enter's modifiers when a take is sent: Ctrl/Cmd+Enter queues while a run is active (the composer's `SubmitHow`). */
export interface DictationSendHow { queue: boolean }

export interface ComposerDictationOptions {
  /** False turns the keys off and disables the mic. Default true. */
  enabled?: boolean;
  /**
   * Sends the box after a take whose final text arrived. `heard` is that text, already appended to the box (the update
   * is queued, so compose with `joinDictated(typedText, heard)`). Without it Enter while listening keeps the words.
   */
  onSend?: (heard: string, how: DictationSendHow) => void;
  /** The composer's text box, which Ctrl+Space focuses; found from the mic when not given. */
  textRef?: RefObject<HTMLTextAreaElement | null>;
}

/** What the composer does with a take once its final text comes back. */
type Intent = { kind: "keep" } | { kind: "send"; how: DictationSendHow } | { kind: "release" };

const isCtrlSpace = (e: KeyboardEvent) => e.code === "Space" && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;

/**
 * The composer's side of dictation (SPEC "Dictation"): words from `onPartial` show live after the typed text and the
 * take's words are kept in the box to edit. The keys, from anywhere in the window:
 * - Ctrl+Space focuses the composer and starts a take. Held, it is push-to-talk and letting go keeps the words (or sends
 *   them, when "Send when I let go" is on and the take has `SEND_MIN_WORDS` words or more); a quick tap (under
 *   `TAP_MS`) keeps listening until the next Ctrl+Space or mic tap, which stops and keeps.
 * - While listening or finishing, in the composer: Enter stops and sends what is in the box once the final text arrives
 *   (Enter steers a running turn and Ctrl/Cmd+Enter queues, as when typing); Shift+Enter stops and keeps; Esc cancels
 *   (it never reaches the window, where Escape would stop the run).
 * A take that fails or comes back without its final text keeps the words heard and shows why; it and an empty take
 * never send. The mic button owns its own pointer gestures.
 */
export function useComposerDictation(setText: (change: (current: string) => string) => void, config: boolean | ComposerDictationOptions = true): {
  dictation: Dictation;
  listening: boolean;
  partial: string | null;
  mic: ReactNode;
  wave: ReactNode;
  notice: string | null;
} {
  const { enabled = true, onSend, textRef } = typeof config === "boolean" ? { enabled: config } : config;
  const areaRef = useRef(textRef);
  areaRef.current = textRef;
  const [partial, setPartial] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const setTextRef = useRef(setText);
  setTextRef.current = setText;
  const sendRef = useRef(onSend);
  sendRef.current = onSend;
  const intent = useRef<Intent | null>(null);
  /** A Ctrl+Space press in progress: when it went down. */
  const keyPress = useRef<{ at: number } | null>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  // One options object for the hook's lifetime: the callbacks read the latest setter through the ref.
  const options = useMemo(() => ({
    onPartial: (text: string) => { setNotice(null); setPartial(text); },
    onEnd: (text: string | null, end?: DictationEnd) => {
      setPartial(null);
      const want = intent.current;
      intent.current = null;
      keyPress.current = null;
      const words = text?.trim() ?? "";
      if (words) setTextRef.current((current) => joinDictated(current, words));
      // Only a take whose final text arrived is ever sent; a failure or an empty take keeps the box as it is.
      if (end !== "final" || !words) {
        if (want?.kind === "send" && end === "empty") setNotice("Nothing heard, so nothing was sent");
        return;
      }
      const send = sendRef.current;
      if (!send) return;
      if (want?.kind === "send") send(words, want.how);
      else if (want?.kind === "release" && readDictationPrefs().sendOnRelease && wordCount(words) >= SEND_MIN_WORDS) send(words, { queue: false });
    },
  }), []);
  const dictation = useDictation(options);
  const listening = dictation.state === "listening" || dictation.state === "finishing";
  const ref = useRef(dictation);
  ref.current = dictation;

  useEffect(() => {
    if (!enabled) return;
    const area = () => areaRef.current?.current ?? micRef.current?.closest(".dk-box")?.querySelector("textarea") ?? null;
    const box = () => micRef.current?.closest<HTMLElement>(".dk-box") ?? area()?.closest<HTMLElement>(".dk-box") ?? area();
    const focusComposer = () => {
      const el = area();
      if (!el || document.activeElement === el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    };
    /** Enter belongs to the composer while listening: in its box, or with nothing else focused. */
    const inComposer = (target: EventTarget | null) =>
      target === document.body || target === document.documentElement || (target instanceof Node && !!box()?.contains(target));
    const down = (e: KeyboardEvent) => {
      const d = ref.current;
      const live = d.state === "listening" || d.state === "finishing";
      if (e.key === "Escape" && live) {
        // Capture phase: this runs before the window's own Escape (stop the run) and keeps it from seeing the key.
        e.preventDefault();
        e.stopPropagation();
        intent.current = null;
        keyPress.current = null;
        d.cancel();
        setPartial(null);
        setNotice("Dictation canceled");
        return;
      }
      if (e.key === "Enter" && live && !e.altKey && !e.isComposing && inComposer(e.target)) {
        // Before the box's own Enter: the take ends first, then the send goes through the composer's usual path.
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        keyPress.current = null;
        intent.current = e.shiftKey || !sendRef.current ? { kind: "keep" } : { kind: "send", how: { queue: e.ctrlKey || e.metaKey } };
        d.stop();
        return;
      }
      if (!isCtrlSpace(e)) return;
      e.preventDefault();
      if (e.repeat) return;
      focusComposer();
      if (d.state === "listening") {
        // The second tap of a toggle: stop and keep.
        if (!keyPress.current) { intent.current = { kind: "keep" }; d.stop(); }
        return;
      }
      if (d.state === "finishing") return;
      setNotice(null);
      intent.current = null;
      keyPress.current = { at: Date.now() };
      d.start("hold");
    };
    const up = (e: KeyboardEvent) => {
      const p = keyPress.current;
      if (!p || (e.code !== "Space" && e.key !== "Control")) return;
      keyPress.current = null;
      const d = ref.current;
      if (d.state !== "listening") return;
      // A quick tap keeps listening until the next tap; a hold ends when let go.
      if (Date.now() - p.at < TAP_MS) d.start("toggle");
      else { intent.current = { kind: "release" }; d.stop(); }
    };
    // The window lost the keys mid-hold: the release never comes, so stop and keep.
    const blur = () => {
      if (!keyPress.current) return;
      keyPress.current = null;
      if (ref.current.state !== "listening") return;
      intent.current = { kind: "keep" };
      ref.current.stop();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
    };
  }, [enabled]);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 2200);
    return () => window.clearTimeout(t);
  }, [notice]);

  const failed = dictation.state !== "unavailable" && dictation.error ? dictation.error : null;
  // Letting go of a held mic: a take Enter already ended keeps what Enter asked for (send, steer or queue).
  const holdRelease = () => {
    if (intent.current || ref.current.state !== "listening") return;
    intent.current = { kind: "release" };
    ref.current.stop();
  };
  return {
    dictation,
    listening,
    partial,
    mic: <MicButton dictation={dictation} disabled={!enabled} onHoldRelease={holdRelease} buttonRef={micRef} sends={!!onSend} />,
    wave: listening ? <Waveform level={dictation.level} /> : null,
    notice: failed ?? notice,
  };
}
