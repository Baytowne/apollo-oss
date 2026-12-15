/** @jsxImportSource @oh-my-pi/pi-tui */
// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/welcome/welcome.tsx at 19.4.1. See cli/THIRD-PARTY-NOTICES.md.
// Apollo: the card carries an info line (account, core, models) under the version and notice rows (engine start,
// sign-in) under the tip; the brand is Apollo's.
/**
 * The welcome card (`omp.welcome`): the lockup — the Apollo mark beside the `apollo` wordmark with the version (and
 * any self-update activity) and the session's info line under it — then the tip and any notices.
 *
 * Terminal look (`src/ui/styles/welcome/welcome.ts`): the gradient logo and half-block wordmark centered, the tip and
 * notices under it. The intro sweeps the logo's gradient on the terminal clock for {@link INTRO_MS} from
 * `introStart`.
 */
import { type Accessor, computed, For, type JSXNode, Show, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { VersionUpdate } from "../../modes/view-model/prompt/welcome";
import "../styles/welcome";
import { INTRO_MS } from "./logo";
import { isNewTip, type TipKeyStyle, tipText } from "./tips";

export type { VersionUpdate };

/** A row under the tip: engine start (with a spinner), a sign-in call to action, a warning. */
export interface WelcomeNotice {
	readonly key: string;
	readonly spans: readonly TspSpan[];
	/** A spinner leads the row (work in flight). */
	readonly spinner?: boolean;
}

/** Terminal look facts of the card. */
export type WelcomeLook = {
	readonly version: string;
	readonly update: VersionUpdate | null;
	/** Terminal-clock ms the intro started; null at rest. */
	readonly introStart: number | null;
	/** The tip body (keys formatted, links as `link` spans). */
	readonly tip?: TspText;
	/** The tip is a `[NEW]` one (a rainbow tag follows it). */
	readonly isNew?: boolean;
	/** The line under the version (signed-in account, core, models). */
	readonly info?: readonly TspSpan[];
	readonly notices?: readonly WelcomeNotice[];
	/** NO_COLOR: the logo without its gradient. */
	readonly plain?: boolean;
};

/** Download percent, floored so 100% means every byte arrived. */
export function updatePercent(fraction: number): string {
	return `${Math.floor(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

/** Tone of an update: accent while running, success when ready, warning when failed. */
export function updateTone(update: VersionUpdate): "accent" | "success" | "warning" {
	return update.phase === "ready" ? "success" : update.phase === "failed" ? "warning" : "accent";
}

/** Native spans of an update after the version. */
function updateSpans(update: VersionUpdate): TspSpan[] {
	const tone = updateTone(update);
	const head: TspSpan = { t: ` → v${update.version}`, s: `${tone} mono` };
	if (update.phase === "ready") return [head, { t: " next launch", s: tone }];
	if (update.phase === "failed") return [head, { t: " update failed", s: tone }];
	if (update.fraction === undefined) return [head, { t: " updating…", s: "muted" }];
	return [head, { t: ` ${updatePercent(update.fraction)}`, s: `${tone} mono` }];
}

export interface WelcomeProps {
	readonly version: Accessor<string>;
	readonly update: Accessor<VersionUpdate | null>;
	/** The tips.txt line of the session (see `welcomeTip`); undefined shows none. */
	readonly tip: Accessor<string | undefined>;
	/** How the tip's keys read. */
	readonly keys: Accessor<TipKeyStyle>;
	/** Terminal-clock ms the intro started; null at rest. */
	readonly introStart: Accessor<number | null>;
	readonly info?: Accessor<readonly TspSpan[] | undefined>;
	readonly notices?: Accessor<readonly WelcomeNotice[]>;
	readonly plain?: boolean;
}

export function Welcome(props: WelcomeProps): JSXNode {
	const body = computed(() => {
		const tip = props.tip();
		return tip === undefined ? undefined : tipText(tip, props.keys());
	});
	const look = (): WelcomeLook => {
		const tip = props.tip();
		const text = body();
		const info = props.info?.();
		const notices = props.notices?.() ?? [];
		return {
			version: props.version(),
			update: props.update(),
			introStart: props.introStart(),
			...(tip !== undefined && text !== undefined ? { tip: text, isNew: isNewTip(tip) } : {}),
			...(info && info.length > 0 ? { info } : {}),
			...(notices.length > 0 ? { notices } : {}),
			...(props.plain ? { plain: true } : {}),
		};
	};
	return (
		<card role="omp.welcome" term={look}>
			<row key="lockup" role="omp.welcome.lockup" align="center" gap="md">
				<image key="logo" role="omp.welcome.logo" alt="apollo" w={128} />
				<col key="mark" role="omp.welcome.mark">
					<text key="omp.welcome.wordmark" role="omp.welcome.wordmark" spans={[{ t: "apollo", s: "strong" }]} wrap="none" />
					<text
						key="omp.welcome.version"
						role="omp.welcome.version"
						spans={() => {
							const update = props.update();
							const version: TspSpan = { t: `v${props.version()}`, s: "dim mono" };
							return update ? [version, ...updateSpans(update)] : [version];
						}}
						wrap="none"
					/>
					<text key="omp.welcome.info" role="omp.welcome.info" spans={() => [...(props.info?.() ?? [])]} wrap="none" />
				</col>
			</row>
			<Show when={() => props.tip() !== undefined}>
				<row key="tip" role="omp.welcome.tip" align="start" gap="sm">
					<icon role="omp.welcome.tip-icon" name="lightbulb" />
					<text
						role="omp.welcome.tip-text"
						text={() => {
							const text = body();
							return typeof text === "string" ? text : undefined;
						}}
						spans={() => {
							const text = body();
							return typeof text === "string" ? undefined : text;
						}}
						wrap="word"
					/>
				</row>
			</Show>
			<For each={() => props.notices?.() ?? []}>
				{notice => <text key={notice.key} role="omp.welcome.notice" spans={[...notice.spans]} wrap="word" />}
			</For>
		</card>
	);
}

/**
 * The welcome card's state: version, update activity, the latched tip and the intro. `playIntro` starts the sweep
 * on the terminal clock and settles it after {@link INTRO_MS}; a card built with an intro due stays {@link live}
 * until the intro played or was skipped.
 */
export class WelcomeModel {
	readonly version: Signal<string>;
	readonly update = signal<VersionUpdate | null>(null);
	readonly introStart = signal<number | null>(null);
	/** An intro is due: whoever owns startup will {@link playIntro} or {@link skipIntro}. */
	readonly #introDue: Signal<boolean>;
	#timer: Timer | undefined;

	/**
	 * Whether the card may still change: an intro is due or playing. Its transcript block holds its settle meanwhile,
	 * so a terminal keeps repainting it instead of retiring it to history.
	 */
	readonly live: Accessor<boolean> = () => this.#introDue() || this.introStart() !== null;

	constructor(version: string, options?: { readonly intro?: boolean }) {
		this.version = signal(version);
		this.#introDue = signal(options?.intro === true);
	}

	/** Play the intro from `now` (terminal clock); replays when already playing. */
	playIntro(now = Date.now()): void {
		clearTimeout(this.#timer);
		this.introStart.set(now);
		this.#introDue.set(false);
		this.#timer = setTimeout(() => this.stopIntro(), INTRO_MS);
	}

	/** Settle on the resting logo now. */
	stopIntro(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#introDue.set(false);
		this.introStart.set(null);
	}

	/** No intro this launch (reduced motion, a resumed chat): the card is final as it is. */
	skipIntro(): void {
		this.#introDue.set(false);
	}
}
