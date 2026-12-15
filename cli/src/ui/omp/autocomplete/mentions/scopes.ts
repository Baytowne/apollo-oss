// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's autocomplete/mentions/scopes.ts.
// Apollo's composer has no mention scopes.
export function mentionScopeStyle(_id: string): { readonly symbol: string; readonly color: string } | undefined {
  return undefined;
}
