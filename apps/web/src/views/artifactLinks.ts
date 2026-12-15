// `apollo://artifact/<id>` links and the window event that opens a chat's Artifacts pane. No imports, so prose
// (common.tsx), the transcript card and the shell can all use it without an import cycle.

export interface ArtifactRef {
  id: string;
  /** A specific version; absent: the newest. */
  version?: number;
}

/** Fired on window with an ArtifactRef; App opens the Artifacts pane on it. */
export const OPEN_ARTIFACT_EVENT = "apollo:open-artifact";

const LINK = /^apollo:\/\/artifact\/(art_[0-9a-f]{16})(?:\?v=([1-9]\d{0,5}))?$/i;

/** The artifact an `apollo://artifact/<id>` (optionally `?v=<n>`) link names; null for anything else. */
export function parseArtifactLink(href: string | null | undefined): ArtifactRef | null {
  const m = typeof href === "string" ? LINK.exec(href.trim()) : null;
  if (!m) return null;
  return { id: m[1]!.toLowerCase(), ...(m[2] ? { version: Number(m[2]) } : {}) };
}

export function openArtifact(ref: ArtifactRef): void {
  window.dispatchEvent(new CustomEvent<ArtifactRef>(OPEN_ARTIFACT_EVENT, { detail: ref }));
}
