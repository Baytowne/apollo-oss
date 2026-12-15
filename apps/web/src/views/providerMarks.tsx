import { useSyncExternalStore, type CSSProperties } from "react";
import type { ProviderGlyph, ProviderLogo } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { PROVIDER_LOGOS } from "./providerLogos";

/**
 * Every provider gets a mark, in this order: Apollo's vendored LobeHub marks (bundled), then what the core resolves
 * (`providers/logos`: the owner's upload for a custom API, the models.dev mark, or the API site's icon), then a
 * monogram: the name's first letter on a colour derived from the name. Core marks are data, never markup: glyphs are
 * drawn as React path elements from checked path data, images as data: URLs of the image types the core allows.
 */

const logos = new Map<string, ProviderLogo | null>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => { version++; for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };

const SAFE_D = /^[MLCZ0-9.\s-]*$/;
const SAFE_PAINT = /^(?:#[0-9a-f]{6}|currentColor|none)$/;
const SAFE_IMAGE = /^image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)$/;

/** A core answer, checked again here: a glyph with anything but path data and plain colours is dropped. */
function usable(l: ProviderLogo): ProviderLogo | null {
  if (l.glyph) {
    const { viewBox, paths } = l.glyph;
    const ok = Array.isArray(viewBox) && viewBox.length === 4 && viewBox.every(Number.isFinite) && Array.isArray(paths)
      && paths.every((p) => typeof p.d === "string" && SAFE_D.test(p.d) && (p.fill === undefined || SAFE_PAINT.test(p.fill)) && (p.stroke === undefined || SAFE_PAINT.test(p.stroke)));
    return ok ? { ...l, image: undefined } : null;
  }
  if (l.image && SAFE_IMAGE.test(l.image.mimeType) && /^[A-Za-z0-9+/]*={0,2}$/.test(l.image.dataBase64)) return { ...l, glyph: undefined };
  return null;
}

let pending: Promise<void> | null = null;
const queued = new Set<string>();

/** Asks the core for the marks of providers not asked about yet (bundled ones never need asking). Older cores answer nothing. */
export function loadLogos(call: Call, providers: Iterable<string>, force = false): Promise<void> {
  for (const p of providers) if (p && (force || !logos.has(p)) && !Object.hasOwn(PROVIDER_LOGOS, p)) queued.add(p);
  if (!queued.size) return pending ?? Promise.resolve();
  // One request at a time; whatever arrives meanwhile goes in the next.
  const run = async (): Promise<void> => {
    while (queued.size) {
      const ids = [...queued].slice(0, 400);
      for (const id of ids) queued.delete(id);
      try {
        const r = await call("providers/logos", { providers: ids });
        for (const id of ids) logos.set(id, null);
        for (const l of r.logos ?? []) if (ids.includes(l.provider)) logos.set(l.provider, usable(l));
      } catch {
        for (const id of ids) logos.set(id, null);
      }
      emit();
    }
  };
  pending ??= run().finally(() => { pending = null; });
  return pending;
}

/** Replaces one provider's mark after an upload or reset. */
export function setLogo(provider: string, logo: ProviderLogo | null): void {
  logos.set(provider, logo ? usable(logo) : null);
  emit();
}

export function useLogos(): number { return useSyncExternalStore(subscribe, () => version); }
export function logoOf(provider: string): ProviderLogo | null { return logos.get(provider) ?? null; }

/** FNV-1a over the name's UTF-8, lower-cased and trimmed; iOS computes the same hash, so both clients agree. */
export function nameHash(name: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(name.trim().toLowerCase())) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h >>> 0;
}
/** The monogram for a name: its first letter or digit, upper-cased, and a hue from its hash. */
export function monogram(name: string): { letter: string; hue: number } {
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0]?.toLocaleUpperCase() ?? "?";
  return { letter, hue: nameHash(name) % 360 };
}

function Glyph({ glyph }: { glyph: ProviderGlyph }) {
  return (
    <svg viewBox={glyph.viewBox.join(" ")} aria-hidden="true" focusable="false">
      {glyph.paths.map((p, i) => (
        <path key={i} d={p.d} fill={p.fill ?? "currentColor"} fillRule={p.evenOdd ? "evenodd" : undefined} opacity={p.opacity}
          stroke={p.stroke} strokeWidth={p.stroke ? p.strokeWidth : undefined} />
      ))}
    </svg>
  );
}

/**
 * A provider's mark at the size of its container (`provider-mark`, sized by the caller's class). `name` feeds the
 * monogram, so a custom API with no mark still reads as itself.
 */
export function ProviderMark({ provider, name, className = "" }: { provider: string; name: string; className?: string }) {
  useLogos();
  const bundled = Object.hasOwn(PROVIDER_LOGOS, provider) ? PROVIDER_LOGOS[provider] : undefined;
  if (bundled) return <span className={`provider-mark ${className}`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: bundled }} />;
  const logo = logoOf(provider);
  if (logo?.glyph) return <span className={`provider-mark ${className}`} aria-hidden="true" data-source={logo.source}><Glyph glyph={logo.glyph} /></span>;
  if (logo?.image) return <span className={`provider-mark is-image ${className}`} aria-hidden="true" data-source={logo.source}><img alt="" src={`data:${logo.image.mimeType};base64,${logo.image.dataBase64}`} /></span>;
  const { letter, hue } = monogram(name);
  return <span className={`provider-mark is-monogram ${className}`} aria-hidden="true" style={{ "--mono-hue": hue } as CSSProperties}>{letter}</span>;
}
