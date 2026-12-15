// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's ui/transcript/messages/chips.ts (the chip type the user-message look reads).
export interface TermChip {
  readonly t: string;
  /** `#rrggbb` for attachment chips, else TSP span tokens. */
  readonly color: string;
  /** Drawn as a soft pill (on the custom-message tint). */
  readonly pill?: boolean;
  /** The file the chip links to. */
  readonly link?: { readonly path: string; readonly line?: number };
}
