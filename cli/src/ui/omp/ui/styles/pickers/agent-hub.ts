// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/styles/pickers/agent-hub.ts at 19.4.1 (the recent-activity
// row the tool block's concise form draws, and its types). See cli/THIRD-PARTY-NOTICES.md.
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";

const LINE_WIDTH = 96;

export interface HubGlyph {
	readonly symbol?: string;
	readonly text?: string;
	readonly color: string;
}

/** One recent-activity line of the inspector. */
export interface HubRecentLine {
	readonly clock: string;
	readonly glyph?: HubGlyph;
	readonly title: string;
	readonly summary: string;
}

function oneLine(text: string, width = LINE_WIDTH): string {
	return truncate(sanitizeDisplaySingleLine(text), width);
}

function glyphText(theme: Theme, glyph: HubGlyph | undefined): string {
	if (!glyph) return "";
	return theme.fg(glyph.color, glyph.text ?? theme.symbols.symbol(glyph.symbol!));
}

/**
 * One recent-activity row, `21:59:20 ✓ bash Checking repo states`, cut to `width`: the transcript's tool calls under
 * the concise tool density.
 */
export function recentActivityRow(theme: Theme, line: HubRecentLine, width: number): string {
	const prefix = `${theme.fg("dim", line.clock)} ${glyphText(theme, line.glyph)} ${theme.fg("muted", oneLine(line.title, width))} `;
	return `${prefix}${oneLine(line.summary, Math.max(1, width - visibleWidth(prefix)))}`;
}
