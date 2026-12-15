// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's config/keybindings/keybindings.ts.
// cli/src/keys.ts registers Apollo's live Keymap here at startup (setKeybindings), so every key hint the vendored UI
// draws reads the owner's own bindings (<home>/keybindings.yml).
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { KeyId } from "./key-id";

export interface KeybindingsManager {
  keysFor(action: string): readonly KeyId[];
  matches(event: KeyEvent | string, action: string): boolean;
  matchesId(id: string, action: string): boolean;
}

const NONE: KeybindingsManager = { keysFor: () => [], matches: () => false, matchesId: () => false };
let current: KeybindingsManager = NONE;

export function setKeybindings(keybindings: KeybindingsManager): void {
  current = keybindings;
}

export function getKeybindings(): KeybindingsManager {
  return current;
}
