// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's
// ui/overlays/pickers/model-browser-state.ts: the view types the model list look (ui/styles/pickers/model-browser.ts)
// draws, and its thinking glyph. Apollo's model hub state is cli/src/ui/model-hub.ts.
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";

/** What a row's perf column shows: nothing (narrow), output speed, or time-to-first-token and speed. */
export type PerfMode = "off" | "tps" | "full";

/** One model row of a view: what the row draws, before width decides the columns. */
export interface ModelRowView {
	readonly selector: string;
	readonly provider: string;
	readonly id: string;
	readonly displayName?: string;
	readonly labelColor?: string;
	readonly current: boolean;
	/** The context window the session exceeds (`4.1k`); undefined when it fits. */
	readonly overContext?: string;
	readonly intelligence?: number;
	/** Context window (`200k`); undefined when unknown. */
	readonly ctx?: string;
	readonly cost: string;
	/** Perf column text per mode. */
	readonly perf: { readonly tps: string; readonly full: string };
}

/** A role a model holds, as a detail chip. */
export interface RoleChip {
	readonly label: string;
	readonly color?: string;
	readonly auto: boolean;
	readonly level: ConfiguredThinkingLevel;
}

/** The selection's detail: its facts, then the over-context warning or its role chips. */
export interface DetailView {
	readonly facts: readonly string[];
	/** Over the context window: `[session tokens, model window]`. */
	readonly overContext?: readonly [string, string];
	readonly current: boolean;
	readonly roles: readonly RoleChip[];
}

/** A terminal snapshot of the browser. */
export interface ModelBrowserView {
	readonly query: string;
	readonly cursor: number;
	readonly focused: boolean;
	readonly showProvider: boolean;
	/** Rows in the window, from {@link start}. */
	readonly rows: readonly (ModelRowView | null)[];
	/** Visible rows in total (scrollbar). */
	readonly total: number;
	readonly start: number;
	/** Window rows (blank rows pad the list to it). */
	readonly maxVisible: number;
	/** Index into the visible rows; -1 when none. */
	readonly selected: number;
	readonly hovered: number | null;
	/** The empty list's text (with its indent). */
	readonly empty: string;
	readonly detail: DetailView | undefined;
}

/** omp's browser state class: Apollo's hub draws the list from {@link ModelBrowserView} only. */
export interface ModelBrowserState {
	view(symbol: (key: string) => string): ModelBrowserView;
	readonly maxVisible: number;
	wheel(delta: number, row: number | null): void;
	hover(row: number | null): void;
	click(row: number): void;
}

/** The glyph of a thinking level (`inherit` none, `off` the disabled mark), from the theme's symbols. */
export function thinkingGlyph(level: ConfiguredThinkingLevel, symbol: (key: string) => string): string {
	if (!level || level === "inherit") return "";
	if (level === "off" || level === "none") return symbol("status.disabled");
	const levelSymbol = symbol(`thinking.${level === "auto" ? "autoPending" : level}`);
	const space = levelSymbol.indexOf(" ");
	return space < 0 ? levelSymbol : levelSymbol.slice(0, space);
}
