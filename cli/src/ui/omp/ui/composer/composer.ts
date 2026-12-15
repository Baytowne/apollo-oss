// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's ui/composer/composer.tsx (the decoration types the magic-keyword glow builds).
import type { TspEffect } from "@oh-my-pi/pi-wire";

export interface ComposerDecoration {
  readonly from: number;
  readonly to: number;
  /** Span style tokens (native and terminal). */
  readonly s: string;
  /** Terminal-only truecolor foreground (`#rrggbb`). */
  readonly fg?: string;
  /** Terminal-only gradient over the range's characters, cycling once per `periodMs`. */
  readonly gradient?: { readonly stops: readonly string[]; readonly periodMs?: number };
  readonly fx?: TspEffect;
  /** Terminal-only text drawn in place of the range. */
  readonly label?: string;
}

export type ComposerDecorator = (text: string) => readonly ComposerDecoration[];
