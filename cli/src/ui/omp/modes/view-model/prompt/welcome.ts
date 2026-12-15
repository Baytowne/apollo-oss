// Adapted from oh-my-pi (MIT): packages/coding-agent/src/modes/view-model/prompt/welcome.ts at 19.4.1. See cli/THIRD-PARTY-NOTICES.md.
/**
 * Background self-update activity shown after the welcome banner's version
 * label: `updating` while a newer `version` downloads (`fraction` once bytes
 * are counted) or installs, `ready` once the next launch starts it, `failed`
 * when the attempt stopped.
 */
export type VersionUpdate =
	| { phase: "updating"; version: string; fraction?: number }
	| { phase: "ready"; version: string }
	| { phase: "failed"; version: string };
