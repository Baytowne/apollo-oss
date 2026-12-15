// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/welcome/logo.ts at 19.4.1. See cli/THIRD-PARTY-NOTICES.md.
// Apollo: the Apollo mark and wordmark replace omp's, painted cream → amber → orange; the gradient, sweep and shine
// are omp's.
/**
 * The Apollo mark for terminals: the capsule with its porthole standing on the crescent (apps/web/public/favicon.svg,
 * rasterized to half blocks, 15 × 8 cells), painted with a diagonal cream → amber → orange gradient; the half-block
 * `apollo` wordmark; and the intro animation (the gradient sweeping round while a highlight crosses it).
 */
import type { ColorDepth } from "@oh-my-pi/pi-tui/theme/color";

/**
 * The block-grid logo: 15 × 16 pixels of the mark as half blocks, the porthole a square window (a 3-pixel window
 * with its corners cut reads as a plus sign at terminal size); quadrant blocks lift the crescent's tips a sub-cell
 * above its middle and round its underside.
 */
export const LOGO: readonly string[] = [
	"     ▄███▄     ",
	"    ▄█████▄    ",
	"   ▄███████▄   ",
	"  ▄███   ███▄  ",
	" ▄████▄▄▄████▄ ",
	"▄█████████████▄",
	"▗▄▀▀▀▀▀▀▀▀▀▀▀▄▖",
	" ▀▀▜███████▛▀▀ ",
];

/** Columns of {@link LOGO}. */
export const LOGO_WIDTH = 15;

/**
 * The `apollo` wordmark in half blocks: the `l`s' ascenders on the first row, the x-height on the next two, the
 * `p`'s descender on the last.
 */
export const WORDMARK: readonly string[] = [
	"               █ █     ",
	"▄▀▀█ █▀▀▄ ▄▀▀▄ █ █ ▄▀▀▄",
	"▀▄▄█ █▄▄▀ ▀▄▄▀ █ █ ▀▄▄▀",
	"     █                 ",
];

/** Columns of {@link WORDMARK}. */
export const WORDMARK_WIDTH = 23;

/** Gradient stops along the diagonal (truecolor): cream, amber, a warm orange. */
const STOPS: readonly (readonly [number, number, number])[] = [
	[236, 235, 230],
	[242, 181, 68],
	[232, 131, 58],
];

/** The gradient on the 256-color palette. */
const RAMP_256 = [230, 229, 223, 222, 221, 215, 214, 208];

/** Half-width of the highlight band along the diagonal. */
const SHINE_HALF_WIDTH = 0.18;

/** A white highlight band: `strength` in [0, 1] at diagonal position `pos`. */
export interface Shine {
	readonly strength: number;
	readonly pos: number;
}

/** Foreground SGR of the gradient at diagonal position `t` in [0, 1], under an optional highlight. */
export function gradientSgr(t: number, depth: ColorDepth, shine?: Shine): string {
	const intensity =
		shine && shine.strength > 0 ? Math.max(0, 1 - Math.abs(t - shine.pos) / SHINE_HALF_WIDTH) * shine.strength : 0;
	if (depth === "truecolor") {
		const at = t * (STOPS.length - 1);
		const i = Math.min(STOPS.length - 2, Math.floor(at));
		const f = at - i;
		const from = STOPS[i]!;
		const to = STOPS[i + 1]!;
		const channel = (c: number) => {
			const value = from[c]! + (to[c]! - from[c]!) * f;
			return Math.round(value + (255 - value) * intensity);
		};
		return `\x1b[38;2;${channel(0)};${channel(1)};${channel(2)}m`;
	}
	if (depth === "16") return intensity > 0.5 ? "\x1b[97m" : t < 0.5 ? "\x1b[37m" : "\x1b[33m";
	const index =
		intensity > 0.5
			? 0
			: Math.min(RAMP_256.length - 1, Math.max(0, Math.floor(t * (RAMP_256.length - 1) + 0.5)));
	return `\x1b[38;5;${intensity > 0.5 ? 231 : RAMP_256[index]}m`;
}

/**
 * `art` painted with the gradient running top-left to bottom-right, shifted by `phase` (wrapping at 1). `plain`
 * draws the characters alone (NO_COLOR).
 */
export function gradientArt(art: readonly string[], depth: ColorDepth, phase = 0, shine?: Shine, plain = false): string[] {
	if (plain) return [...art];
	const width = Math.max(...art.map(row => row.length));
	const xSpan = Math.max(1, width - 1);
	const ySpan = Math.max(1, art.length - 1);
	const shift = ((phase % 1) + 1) % 1;
	return art.map((row, y) => {
		let out = "";
		for (let x = 0; x < row.length; x++) {
			const ch = row[x]!;
			if (ch === " ") {
				out += ch;
				continue;
			}
			const base = (x / xSpan + y / ySpan) / 2;
			out += `${gradientSgr(shift === 0 ? base : (base + shift) % 1, depth, shine)}${ch}\x1b[0m`;
		}
		return out;
	});
}

/** Length of the intro animation. */
export const INTRO_MS = 3000;
/** Full gradient turns the intro sweeps through. */
const INTRO_SWEEPS = 2.5;
/** Times the highlight crosses the logo during the intro. */
const INTRO_SHINE_PASSES = 3;

/** The logo at intro progress `progress` in [0, 1): an eased-out sweep and a fading highlight; at 1, the resting logo. */
export function introLogo(progress: number, depth: ColorDepth, plain = false): string[] {
	if (progress >= 1 || plain) return gradientArt(LOGO, depth, 0, undefined, plain);
	const eased = 1 - (1 - progress) ** 3;
	const phase = ((((1 - eased) * INTRO_SWEEPS) % 1) + 1) % 1;
	const pos = (((progress * INTRO_SHINE_PASSES) % 1) + 1) % 1;
	return gradientArt(LOGO, depth, phase, { strength: (1 - eased) ** 1.5, pos });
}
