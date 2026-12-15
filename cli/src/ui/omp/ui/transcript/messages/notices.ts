// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's ui/transcript/messages/notices.tsx (the types the notice look reads).
import type { TspSpan } from "@oh-my-pi/pi-wire";

export type NoticeTone = "info" | "warning" | "error" | "success" | "muted" | "pending";

export interface StatusRow {
  readonly parts: readonly ({ readonly text: string; readonly color?: string } | undefined)[];
  /** Cells before the row (and its wrapped continuations); default 1. */
  readonly indent?: number;
  readonly native: {
    readonly tone: NoticeTone;
    readonly icon?: string;
    readonly message: readonly TspSpan[];
    readonly body?: boolean;
  };
}

export interface NoticeBox {
  /** Header (may carry SGR attributes; colors conflict with the inverse fill). */
  readonly header: string;
  /** Symbol key of the glyph before the header. */
  readonly icon?: string;
  /** Body texts under a blank row. */
  readonly body?: readonly string[];
}
