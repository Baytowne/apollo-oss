// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's tools/html-form/parse.ts.
// Apollo's ask_user sends plain options, never an HTML form, so parsing finds none and the form paths stay unused.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HtmlForm = any;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseHtmlForm(_text: string): any {
  return undefined;
}
