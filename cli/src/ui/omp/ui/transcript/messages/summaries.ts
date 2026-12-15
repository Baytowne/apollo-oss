// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's ui/transcript/messages/summaries.tsx (the type the summary look reads).
export interface SummaryTerm {
  /** Symbol key of the label's glyph. */
  readonly glyph: string;
  readonly label: string;
  /** A warning glyph ends the label. */
  readonly warning?: boolean;
  /** The expanded detail, as Markdown. */
  readonly detail: string;
}
