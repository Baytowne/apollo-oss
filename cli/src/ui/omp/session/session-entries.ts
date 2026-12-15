// Adapted from oh-my-pi (MIT): packages/coding-agent/src/session/session-entries.ts at 19.4.1 (the spend type only).
// See cli/THIRD-PARTY-NOTICES.md.
import type { AiuTotals } from "./aiu-billing";

export interface SessionSpend {
  own: number;
  subagents: number;
  aiu?: AiuTotals;
}
