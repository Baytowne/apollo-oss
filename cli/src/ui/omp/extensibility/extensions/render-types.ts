// Adapted from oh-my-pi (MIT): packages/coding-agent/src/extensibility/extensions/render-types.ts at 19.4.1 (the two
// types the vendored tool looks read). See cli/THIRD-PARTY-NOTICES.md.
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

export interface ExtensionRows {
  /** Rows at `width` (ANSI styling allowed). */
  render(width: number): readonly string[];
  /** In the transcript: pack against neighbouring compact blocks while this returns true. */
  isTranscriptBlockCompact?(): boolean;
  handleInput?(data: string): void;
  dispose?(): void;
}

export interface ExtensionTheme extends Theme {
  bold(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  strikethrough(text: string): string;
  inverse(text: string): string;
}
