// Apollo's terminal themes on pi-tui's theme system (the format omp's theme files use).
// - `apollo` (dark, the default) and `apollo-light`: cream text, the amber accent of the Apollo mark, warm greys; no
//   background of their own, so they sit on whatever the terminal paints.
// - `apollo-mono`: every color at the terminal default, chosen when NO_COLOR is set.
// - Custom themes: `<home>/cli/themes/<name>.json` in omp's theme format (pi-utils' agent dir is pointed at
//   `<home>/cli` before any theme loads, see cli.ts), reloaded when the file changes.
import { builtinThemes, listThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { setCurrentTheme, type ThemeCapabilities, ThemeController, type ThemeResult } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ThemeJson } from "@oh-my-pi/pi-tui/theme/schema";
import { capabilitiesFromEnv, isWsl } from "@oh-my-pi/pi-tui/driver/caps/env";
import { detectTerminalId } from "@oh-my-pi/pi-tui/driver/caps/identity";
import type { TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";

/**
 * Apollo's icons. 137 of the unicode preset's 296 symbols draw as colour emoji, which a terminal paints in its own
 * font and palette (a yellow folder and a purple badge in an amber status line, Windows Terminal 2026-12-02). Each of
 * those takes a plain glyph here, else the ascii preset's text, so the screen is one typeface and the theme's colors.
 */
const PLAIN: Record<string, string> = {
  "icon.omp": "apollo",
  "status.success": "✓",
  "status.done": "✓",
  "status.warning": "!",
  "status.pending": "○",
  "status.aborted": "■",
  "icon.warning": "!",
  "icon.folder": "",
  "icon.scratchFolder": "",
  "icon.worktree": "",
  "icon.file": "",
  "icon.search": "",
  "icon.session": "",
  "icon.package": "",
  "icon.camera": "",
  "icon.pause": "paused",
  "sep.powerlineLeft": "›",
  "sep.powerlineRight": "‹",
};
const EMOJI = /\p{Extended_Pictographic}|\uFE0F/u;

export function plainSymbols(): Record<string, string> {
  const unicode = presetSymbols("unicode") as unknown as Record<string, unknown>;
  const ascii = presetSymbols("ascii") as unknown as Record<string, unknown>;
  const out: Record<string, string> = { ...PLAIN };
  for (const [key, glyph] of Object.entries(unicode)) {
    if (key in out || typeof glyph !== "string" || !EMOJI.test(glyph)) continue;
    const text = ascii[key];
    out[key] = typeof text === "string" ? text : "";
  }
  return out;
}

const APOLLO_SYMBOLS = { overrides: plainSymbols() } as ThemeJson["symbols"];

const SYNTAX = {
  syntaxComment: "#8b9a72",
  syntaxKeyword: "#e3a35f",
  syntaxFunction: "#e9d38c",
  syntaxVariable: "#dcd3bd",
  syntaxString: "#b8cb7c",
  syntaxNumber: "#e89c6e",
  syntaxType: "#8ec5b1",
  syntaxOperator: "#cfc8b8",
  syntaxPunctuation: "#aaa293",
};

export const APOLLO_DARK: ThemeJson = {
  name: "apollo",
  vars: {
    cream: "#ecebe6",
    amber: "#f2b544",
    orange: "#e8833a",
    gold: "#c9963a",
    grey: "#a7a296",
    dimGrey: "#8c877d",
    darkGrey: "#3f3b35",
    green: "#93c86d",
    red: "#ef6f5c",
    yellow: "#e9c84b",
    blue: "#86b6e6",
    teal: "#8ec5b1",
    violet: "#c6a0e2",
  },
  colors: {
    accent: "amber",
    border: "gold",
    borderAccent: "amber",
    borderMuted: "darkGrey",
    success: "green",
    error: "red",
    warning: "yellow",
    muted: "grey",
    dim: "dimGrey",
    text: "cream",
    assistantMessageText: "cream",
    thinkingText: "grey",
    selectedBg: "#2b2620",
    userMessageBg: "#221e18",
    userMessageText: "cream",
    customMessageBg: "#262119",
    customMessageText: "cream",
    customMessageLabel: "amber",
    toolPendingBg: "#1c1a16",
    toolSuccessBg: "#171614",
    toolErrorBg: "#2a1a17",
    toolTitle: "cream",
    toolOutput: "grey",
    mdHeading: "amber",
    mdLink: "blue",
    mdLinkUrl: "dimGrey",
    mdCode: "#ecc99a",
    mdCodeBlock: "#d9d2c3",
    mdCodeBlockBorder: "dimGrey",
    mdQuote: "grey",
    mdQuoteBorder: "darkGrey",
    mdHr: "darkGrey",
    mdListBullet: "amber",
    toolDiffAdded: "green",
    toolDiffRemoved: "red",
    toolDiffContext: "grey",
    ...SYNTAX,
    thinkingOff: "dimGrey",
    thinkingMinimal: "#9e988c",
    // Effort climbs the mark's warm ramp (sand, gold, amber, orange), never omp's blue-to-violet.
    thinkingLow: "#b8ae97",
    thinkingMedium: "gold",
    thinkingHigh: "amber",
    thinkingXhigh: "orange",
    thinkingMax: "#f09a4a",
    bashMode: "amber",
    pythonMode: "yellow",
    btwMode: "amber",
    statusLineBg: "#141311",
    statusLineSep: "#5c574e",
    statusLineModel: "amber",
    statusLinePath: "teal",
    statusLineGitClean: "green",
    statusLineGitDirty: "yellow",
    statusLineContext: "grey",
    statusLineSpend: "blue",
    statusLineStaged: "green",
    statusLineDirty: "yellow",
    statusLineUntracked: "blue",
    statusLineOutput: "orange",
    statusLineCost: "orange",
    statusLineSubagents: "amber",
  },
  export: { pageBg: "#141311", cardBg: "#1c1a16", infoBg: "#262119" },
  terminal: {
    background: "#0c0c0c",
    foreground: "#ecebe6",
    chrome: "#141311",
    widget: "#1c1a16",
    ansi: ["#0c0c0c", "#ef6f5c", "#93c86d", "#e9c84b", "#86b6e6", "#c6a0e2", "#8ec5b1", "#ecebe6", "#8c877d", "#f58a79", "#a9d888", "#f2d873", "#a3c8ef", "#d7b8ec", "#a7d6c5", "#fbfaf6"],
  },
  // Apollo's mark leads the status line where omp shows its pi.
  symbols: APOLLO_SYMBOLS,
};

export const APOLLO_LIGHT: ThemeJson = {
  name: "apollo-light",
  vars: {
    ink: "#2b2620",
    amber: "#a86e0d",
    orange: "#b5561a",
    grey: "#6f695e",
    dimGrey: "#8a8377",
    lightGrey: "#d6d0c4",
    green: "#3f7a2a",
    red: "#b8392a",
    yellow: "#8c6d00",
    blue: "#2f6aa8",
    teal: "#2c7a68",
    violet: "#7b4ea6",
  },
  colors: {
    accent: "amber",
    border: "#b89a6a",
    borderAccent: "amber",
    borderMuted: "lightGrey",
    success: "green",
    error: "red",
    warning: "yellow",
    muted: "grey",
    dim: "dimGrey",
    text: "ink",
    assistantMessageText: "ink",
    thinkingText: "grey",
    selectedBg: "#efe7d8",
    userMessageBg: "#f4efe5",
    userMessageText: "ink",
    customMessageBg: "#f1ebdf",
    customMessageText: "ink",
    customMessageLabel: "amber",
    toolPendingBg: "#f6f2ea",
    toolSuccessBg: "#f8f5ef",
    toolErrorBg: "#f8e6e2",
    toolTitle: "ink",
    toolOutput: "grey",
    mdHeading: "amber",
    mdLink: "blue",
    mdLinkUrl: "dimGrey",
    mdCode: "#8a4f12",
    mdCodeBlock: "#3d3730",
    mdCodeBlockBorder: "dimGrey",
    mdQuote: "grey",
    mdQuoteBorder: "lightGrey",
    mdHr: "lightGrey",
    mdListBullet: "amber",
    toolDiffAdded: "green",
    toolDiffRemoved: "red",
    toolDiffContext: "grey",
    syntaxComment: "#6f7d55",
    syntaxKeyword: "#a4561c",
    syntaxFunction: "#7a6300",
    syntaxVariable: "#3d3730",
    syntaxString: "#4d7420",
    syntaxNumber: "#a84f1f",
    syntaxType: "#2c7a68",
    syntaxOperator: "#4f483e",
    syntaxPunctuation: "#6f695e",
    thinkingOff: "dimGrey",
    thinkingMinimal: "#7d776b",
    thinkingLow: "#8a7f66",
    thinkingMedium: "#8f6a1c",
    thinkingHigh: "amber",
    thinkingXhigh: "orange",
    thinkingMax: "#c4471a",
    bashMode: "amber",
    pythonMode: "yellow",
    btwMode: "amber",
    statusLineBg: "#f1ece2",
    statusLineSep: "#b3ab9c",
    statusLineModel: "amber",
    statusLinePath: "teal",
    statusLineGitClean: "green",
    statusLineGitDirty: "yellow",
    statusLineContext: "grey",
    statusLineSpend: "blue",
    statusLineStaged: "green",
    statusLineDirty: "yellow",
    statusLineUntracked: "blue",
    statusLineOutput: "orange",
    statusLineCost: "orange",
    statusLineSubagents: "amber",
  },
  export: { pageBg: "#fbf9f4", cardBg: "#f4efe5", infoBg: "#efe7d8" },
  terminal: {
    background: "#fbf9f4",
    foreground: "#2b2620",
    chrome: "#f1ece2",
    widget: "#f4efe5",
    ansi: ["#2b2620", "#b8392a", "#3f7a2a", "#8c6d00", "#2f6aa8", "#7b4ea6", "#2c7a68", "#d6d0c4", "#6f695e", "#d04a39", "#4f9036", "#a8850a", "#3f80c4", "#9363c1", "#36917c", "#fbf9f4"],
  },
  symbols: APOLLO_SYMBOLS,
};

/** Every color at the terminal default (NO_COLOR): attributes (bold, dim, italic) still separate the parts. */
export const APOLLO_MONO: ThemeJson = {
  name: "apollo-mono",
  colors: Object.fromEntries(Object.keys(APOLLO_DARK.colors).map((key) => [key, ""])) as ThemeJson["colors"],
  symbols: APOLLO_SYMBOLS,
};

/** Apollo's own themes, listed first in /theme. */
export const APOLLO_THEMES = ["apollo", "apollo-light", "apollo-mono"] as const;

let registered = false;

/**
 * Make Apollo's themes built-ins of pi-tui's loader. The loader keeps its built-ins in one plain object, read on
 * every lookup, so adding to it is what lets `ThemeController`, `loadTheme` and `listThemes` know them by name.
 */
export function registerApolloThemes(): void {
  if (registered) return;
  registered = true;
  const builtins = builtinThemes() as Record<string, ThemeJson>;
  builtins.apollo = APOLLO_DARK;
  builtins["apollo-light"] = APOLLO_LIGHT;
  builtins["apollo-mono"] = APOLLO_MONO;
}

/** NO_COLOR (https://no-color.org): any non-empty value turns color off. */
export const noColor = (): boolean => !!process.env.NO_COLOR;

export interface ThemeChoice {
  /** An explicit theme; unset follows the terminal's appearance (apollo / apollo-light). */
  readonly name?: string;
}

let controller: ThemeController | undefined;

/**
 * The terminal's capabilities with emoji icons kept in their bare one-cell form: the two-cell U+FE0F form is measured
 * by the ConPTY in front of the terminal, and a terminal that draws it differently (VS Code's, an older conhost) shifts
 * the composer's right border by a cell. Emoji-presentation glyphs (📁, 💡) are two cells everywhere and stay.
 */
function steady(caps: ThemeCapabilities): ThemeCapabilities {
  return { ...caps, emoji: CONSERVATIVE_EMOJI };
}

function environmentCapabilities(): ThemeCapabilities {
  const env = Bun.env;
  return steady(capabilitiesFromEnv(env, { id: detectTerminalId(env), platform: process.platform, wsl: isWsl(env, process.platform), tmuxPassthrough: false }));
}

/** The first theme, before the screen starts (from the environment's capabilities); NO_COLOR wins over a choice. */
export function initTheme(choice: ThemeChoice = {}): void {
  registerApolloThemes();
  controller?.dispose();
  controller = new ThemeController({ dark: "apollo", light: "apollo-light" }, (theme) => setCurrentTheme(theme));
  controller.initSync(environmentCapabilities());
  const name = noColor() ? "apollo-mono" : choice.name;
  if (name) void controller.setTheme(name);
  controller.watch();
}

/** Follow the terminal's probed capabilities (color depth, appearance, emoji widths) once the screen runs. */
export function followTerminal(driver: Pick<TerminalDriver, "capabilities" | "onCapabilities">): () => void {
  void controller?.applyCapabilities(steady(driver.capabilities));
  return driver.onCapabilities((caps) => void controller?.applyCapabilities(steady(caps)));
}

export function currentThemeName(): string {
  return controller?.name ?? "apollo";
}

export function themeIsAuto(): boolean {
  return controller?.auto ?? true;
}

/** Switch to `name` (built-in or `<home>/cli/themes/<name>.json`); on failure the dark built-in stands in. */
export async function setTheme(name: string): Promise<ThemeResult> {
  registerApolloThemes();
  if (!controller) initTheme();
  if (name === "auto") {
    await controller!.enableAuto();
    return { success: true };
  }
  return controller!.setTheme(name);
}

export async function previewTheme(name: string): Promise<ThemeResult> {
  if (!controller) initTheme();
  return controller!.preview(name);
}

export async function endPreview(): Promise<void> {
  await controller?.restore();
}

/** Apollo's themes first, then omp's built-ins and the custom files, each once. */
export async function themeNames(): Promise<string[]> {
  registerApolloThemes();
  const all = await listThemes().catch(() => Object.keys(builtinThemes()));
  return [...APOLLO_THEMES, ...all.filter((n) => !(APOLLO_THEMES as readonly string[]).includes(n))];
}

export function disposeTheme(): void {
  controller?.dispose();
  controller = undefined;
}
