import { useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { findMagicKeywords, MAGIC_KEYWORDS } from "@apollo/protocol";

const STOPS = 6;
/** Box and type the mirror copies from the textarea, so its text lands under the textarea's glyphs. */
const TYPE = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "wordSpacing", "tabSize", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;

/** Each keyword's gradient: an HSL sweep across its hue range, as OMP paints it in the terminal. */
const GRADIENTS = Object.fromEntries(
  MAGIC_KEYWORDS.map(({ id, hue: [from, to] }) => {
    const stops = Array.from({ length: STOPS }, (_, i) => `hsl(${Math.round(from + (i / (STOPS - 1)) * (to - from)) % 360} 90% 72%)`);
    return [id, { "--kw-gradient": `linear-gradient(90deg, ${stops.join(", ")})`, "--kw-glow": `hsl(${Math.round((from + to) / 2) % 360} 90% 65% / 0.45)` } as CSSProperties];
  }),
);

/** `text` with every magic keyword standing as prose wrapped in a glowing span; everything else stays plain text. */
export function highlightKeywords(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of findMagicKeywords(text)) {
    if (m.start > at) out.push(text.slice(at, m.start));
    out.push(<span key={m.start} className="kw" data-keyword={m.id} style={GRADIENTS[m.id]}>{text.slice(m.start, m.end)}</span>);
    at = m.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * The glow behind a composer textarea: a mirror with the same box and wrapping that paints the text, keywords in
 * their gradients. While a keyword is present the textarea's own glyphs go transparent (caret, selection and IME stay
 * native); the mirror follows its width, height and scroll.
 */
export function KeywordMirror({ textRef, value }: { textRef: RefObject<HTMLTextAreaElement | null>; value: string }) {
  const mirror = useRef<HTMLDivElement>(null);
  const glowing = findMagicKeywords(value).length > 0;
  useLayoutEffect(() => {
    const el = textRef.current;
    const m = mirror.current;
    el?.classList.toggle("kw-input", glowing);
    if (!el || !m) return;
    const cs = getComputedStyle(el);
    for (const p of TYPE) m.style[p] = cs[p];
    const sync = () => {
      // clientWidth leaves out a scrollbar, so both wrap at the same width.
      m.style.width = `${el.clientWidth}px`;
      m.style.height = `${el.clientHeight}px`;
      m.scrollTop = el.scrollTop;
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [textRef, glowing]);
  useLayoutEffect(() => () => textRef.current?.classList.remove("kw-input"), [textRef]);
  if (!glowing) return null;
  // A trailing newline needs a character after it to take up its line, as it does in the textarea.
  return <div ref={mirror} className="kw-mirror" aria-hidden="true">{highlightKeywords(value)}{value.endsWith("\n") ? " " : ""}</div>;
}
