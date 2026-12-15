// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's config/settings.ts (a type only).
export interface Settings {
  readonly [key: string]: unknown;
}
