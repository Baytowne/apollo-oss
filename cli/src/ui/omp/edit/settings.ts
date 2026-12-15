// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's edit/settings.ts (the edit-mode normalizer only).
import type { EditMode } from "../tools/details/edit";

const EDIT_MODES = ["replace", "patch", "hashline", "apply_patch"] as const;

export function normalizeEditMode(mode?: string | null): EditMode | undefined {
  return EDIT_MODES.find((candidate) => candidate === mode) as EditMode | undefined;
}
