// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/styles/welcome/welcome.ts at 19.4.1. See cli/THIRD-PARTY-NOTICES.md.
// Apollo: an 8-row mark with a 4-row wordmark beside it, the info line under the version, a lightbulb before the
// tip, and notice rows (a spinner while work runs) under it.
/**
 * Terminal look of the welcome card (`omp.welcome`, `src/ui/welcome/welcome.tsx`).
 *
 * Content keeps a column clear on each side and centers in the full width:
 * - the gradient logo with the bold `apollo` wordmark beside it, the dim version and the info line under the
 *   wordmark — the version and info under the logo when they do not fit beside it, the logo alone when the
 *   wordmark does not, nothing below four columns; centered as one block;
 * - after the version, the widest form of any self-update activity that still fits (bar and percent, then just
 *   the percent);
 * - from 50 columns, a blank row and the tip, `💡 Tip:` in the label color and the body muted, italic, wrapped to
 *   at most 72 columns, each row centered;
 * - each notice under it, centered, led by a spinner frame while its work runs.
 *
 * While the intro runs the logo follows the terminal clock.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { spinnerIndex } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { replaceTabs, spaces, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { ColorDepth } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { gradientSgr, INTRO_MS, introLogo, LOGO_WIDTH, WORDMARK, WORDMARK_WIDTH } from "../../welcome/logo";
import { updatePercent, updateTone, type VersionUpdate, type WelcomeLook } from "../../welcome/welcome";

/** Columns between the logo and the wordmark. */
const LOCKUP_GAP = 4;
/** Lockup row holding the version: under the wordmark, which starts on the logo's second row. */
const VERSION_ROW = WORDMARK.length + 1;
/** Cells of the download bar. */
const UPDATE_BAR = 10;
/** Widest a tip wraps. */
const TIP_MEASURE = 72;
/** Narrowest terminal that shows the tip. */
const TIP_MIN_COLUMNS = 50;
const TIP_LABEL = "Tip: ";
/** Text of the `[NEW]` tag and one hue turn of its rainbow. */
const NEW_TAG = "NEW!";
const NEW_GLOW_MS = 1500;

/** `lines` indented as one block whose widest line centers in `width`. */
function centered(lines: readonly string[], width: number): string[] {
	const widest = lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
	const indent = spaces(Math.max(0, Math.floor((width - widest) / 2)));
	return lines.map(line => indent + line);
}

/** Update indicator forms, widest first. */
function updateForms(theme: Theme, update: VersionUpdate): string[] {
	const head = theme.style(updateTone(update), `→ v${update.version}`);
	if (update.phase === "ready")
		return [`${head} ${theme.style("success", `${theme.symbols.symbol("status.success")} next launch`)}`, head];
	if (update.phase === "failed") {
		return [`${head} ${theme.style("warning", `${theme.symbols.symbol("status.warning")} update failed`)}`, head];
	}
	if (update.fraction === undefined) return [`${head} ${theme.style("muted", "updating…")}`, head];
	const fraction = Math.min(1, Math.max(0, update.fraction));
	const filled = Math.round(fraction * UPDATE_BAR);
	const bar =
		theme.style("accent", theme.symbols.symbol("progress.filled").repeat(filled)) +
		theme.style("dim", theme.symbols.symbol("progress.empty").repeat(UPDATE_BAR - filled));
	const percent = theme.style("accent", updatePercent(fraction));
	return [`${head} ${bar} ${percent}`, `${head} ${percent}`];
}

/** The `NEW!` tag in the mark's gradient (cream → amber → orange, Apollo's in place of omp's rainbow) at offset `phase`. */
function newTag(phase: number, depth: ColorDepth): string {
	const chars = [...NEW_TAG];
	let out = "\x1b[1m";
	chars.forEach((ch, i) => {
		out += `${gradientSgr((i / chars.length + (((phase % 1) + 1) % 1)) % 1, depth)}${ch}`;
	});
	return `${out}\x1b[0m`;
}

/** The tip body as terminal text: links underlined and linked, or `label (url)` where the terminal cannot link. */
function tipBody(tip: TspText, cx: PaintContext): string {
	if (typeof tip === "string") return tip;
	let out = "";
	for (const span of tip) {
		if (!span.href) out += span.t;
		else if (cx.hyperlinks) out += `\x1b]8;;${span.href}\x07${cx.theme.style("underline", span.t)}\x1b]8;;\x07`;
		else out += `${span.t} (${span.href})`;
	}
	return out;
}

/** The glyph before the tip: a lightbulb, `*` in the ASCII preset. */
function tipGlyph(theme: Theme): string {
	// Apollo: no glyph; the label says it is a tip.
	void theme;
	return "";
}

/** The tip rows at `width` (at most), before centering; none when the width leaves no useful line. */
function tipRows(look: WelcomeLook, width: number, cx: PaintContext, phase: number): string[] {
	if (look.tip === undefined || width - TIP_LABEL.length < 8) return [];
	const { theme } = cx;
	const mark = tipGlyph(theme);
	const glyph = mark ? `${mark} ` : "";
	const lead = visibleWidth(glyph);
	const lines = wrap(replaceTabs(`${TIP_LABEL}${tipBody(look.tip, cx)}`), width - lead).map(line => line.trimEnd());
	const rows = lines.map((line, index) => {
		const body =
			index === 0 && line.startsWith(TIP_LABEL)
				? `${theme.style("customMessageLabel", TIP_LABEL)}${theme.style("muted", line.slice(TIP_LABEL.length))}`
				: theme.style("muted", line);
		return (index === 0 ? glyph : spaces(lead)) + theme.style("em", body);
	});
	if (look.isNew && rows.length > 0) {
		const tag = newTag(phase, theme.depth);
		const last = rows[rows.length - 1]!;
		if (visibleWidth(last) + 1 + NEW_TAG.length <= width) rows[rows.length - 1] = `${last} ${tag}`;
		else rows.push(tag);
	}
	return rows;
}

/** Spans in the theme's styles. */
function styled(theme: Theme, spans: readonly TspSpan[]): string {
	return spans.map(span => theme.style(span.s, span.t)).join("");
}

function paintWelcome(node: UiNode, cx: PaintContext): Block {
	const props = node.props() as { term?: WelcomeLook };
	const look = props.term;
	const { theme, width } = cx;
	const room = width - 2;
	if (!look || room < 4) return EMPTY_BLOCK;
	const depth = theme.depth;
	// Reading the clock only while the intro runs keeps the resting card still.
	const elapsed = look.introStart === null ? INTRO_MS : cx.reduceMotion ? INTRO_MS : cx.now(true) - look.introStart;
	const logo = introLogo(Math.max(0, elapsed) / INTRO_MS, depth, look.plain === true);
	let version = theme.style("dim", `v${look.version}`);
	const info = look.info ? styled(theme, look.info) : "";
	const besideWidth = Math.max(WORDMARK_WIDTH, visibleWidth(version), visibleWidth(info));
	const hasWordmark = room >= LOGO_WIDTH + LOCKUP_GAP + WORDMARK_WIDTH;
	const textBeside = room >= LOGO_WIDTH + LOCKUP_GAP + besideWidth;
	if (look.update) {
		const free = (textBeside ? room - LOGO_WIDTH - LOCKUP_GAP : room) - visibleWidth(version) - 1;
		const form = updateForms(theme, look.update).find(candidate => visibleWidth(candidate) <= free);
		if (form) version = `${version} ${form}`;
	}
	let art: string[] = [];
	const under: string[] = [];
	if (hasWordmark) {
		const beside = ["", ...WORDMARK.map(row => theme.style("text strong", row))];
		if (textBeside) beside.push(version, ...(info ? [info] : []));
		else under.push(version, ...(info ? [info] : []));
		art = logo.map((row, index) => `${row}${spaces(LOCKUP_GAP)}${beside[index] ?? ""}`);
	} else if (room >= LOGO_WIDTH) {
		art = logo;
		under.push(version, ...(info ? [info] : []));
	} else under.push(version, ...(info ? [info] : []));
	const rows = centered(art, width);
	for (const line of under) rows.push(...centered([line], width));
	if (width >= TIP_MIN_COLUMNS) {
		const phase = look.isNew && look.introStart !== null ? cx.now() / NEW_GLOW_MS : 0;
		const tip = tipRows(look, Math.min(room, TIP_MEASURE), cx, phase);
		if (tip.length > 0) rows.push("", ...tip.flatMap(line => centered([line], width)));
	}
	if (look.notices && look.notices.length > 0) {
		const frames = theme.symbols.spinnerFrames;
		rows.push("");
		for (const notice of look.notices) {
			const lead = notice.spinner && frames.length > 0 ? `${theme.style("accent", frames[spinnerIndex(cx, frames.length)] ?? "")} ` : "";
			const text = wrap(`${lead}${styled(theme, notice.spans)}`, Math.max(8, Math.min(room, TIP_MEASURE + 8)));
			for (const line of text) rows.push(...centered([line.trimEnd()], width));
		}
	}
	return rows.length > 0 ? { rows } : EMPTY_BLOCK;
}

defineRolePainter("card", "omp.welcome", paintWelcome);
