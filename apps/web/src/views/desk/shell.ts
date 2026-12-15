import { createContext, use } from "react";
import type { ExtractedDiff } from "../ToolCard";

/** A file a session edited, opened in review: its path and the edits this session made to it. */
export interface ReviewFocus { path: string; diffs: readonly ExtractedDiff[] }

/** Shell state the chat and composer reach: the activity panel and the review pane. Absent outside the shell (tests). */
export interface DeskShell {
  activityOpen: boolean;
  toggleActivity: () => void;
  /** Opens review on one file; null when this session has no project to review. */
  openReview: ((focus: ReviewFocus) => void) | null;
}

export const DeskContext = createContext<DeskShell | null>(null);

export function useDesk(): DeskShell | null {
  return use(DeskContext);
}
