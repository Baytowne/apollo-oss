// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's @oh-my-pi/pi-ai types,
// reduced to the fields the vendored looks read.
export interface ImageContent {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}
export interface Model {
  readonly id: string;
  readonly name?: string;
  readonly provider: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
  readonly [key: string]: unknown;
}
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Tool = any;
export type UsageLimit = any;
export type UsageReport = any;
