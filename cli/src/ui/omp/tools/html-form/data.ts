// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's tools/html-form/data.ts.
// Apollo's ask_user sends plain options, never an HTML form; these are never reached.
/* eslint-disable @typescript-eslint/no-explicit-any */
export type FormAnswer = any;
export type OptionNote = any;
export function cardQuestion(..._args: any[]): any {
  return undefined;
}
export function fieldQuestions(..._args: any[]): any {
  return [];
}
export function formContext(..._args: any[]): any {
  return undefined;
}
