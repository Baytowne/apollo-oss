// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's modes/settings.ts (the magic-keyword switches).
// Apollo glows every keyword the core honours.
const on = { get: (_settings?: unknown) => true };

export const cfgMagicKeywordsEnabled = on;
export const cfgMagicKeyword: Readonly<Record<string, { get: (settings?: unknown) => boolean }>> = new Proxy({}, { get: () => on });
