// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's modes/magic-keywords.ts.
// Apollo's keywords are the core's (packages/protocol MAGIC_KEYWORDS: ultrathink, orchestrate, workflowz, jevify): the
// composer glows exactly the words that change what the core does with a message.
import { MAGIC_KEYWORDS as APOLLO_KEYWORDS } from "../../../../../packages/protocol/src/index.ts";

export interface MagicKeyword {
  readonly id: string;
  readonly word: string;
  readonly hue: readonly [number, number];
}

export const MAGIC_KEYWORDS: readonly MagicKeyword[] = APOLLO_KEYWORDS.map((k) => ({ id: k.id, word: k.word, hue: [k.hue[0], k.hue[1]] as const }));
