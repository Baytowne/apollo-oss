// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's autocomplete/mentions/style.ts.
// Apollo's composer has no mention categories.
export function mentionStyle(_group: string): { readonly symbol: string; readonly color: string } | undefined {
  return undefined;
}
