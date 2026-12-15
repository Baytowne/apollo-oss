// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's config/keybindings/app-keybindings.ts.
// Apollo's action ids and defaults live in cli/src/keys.ts; here an action is any id string.
export type Keybinding = string;
export type AppKeybinding = string;
