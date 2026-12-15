// The terminal client's own preferences: `<home>/cli/settings.json`. The core's settings stay the core's.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ToolDensity = "detailed" | "concise" | "hidden";

export interface CliSettings {
  /** An explicit theme; unset follows the terminal (apollo / apollo-light). */
  theme?: string;
  toolDensity: ToolDensity;
  showThinking: boolean;
  /** No logo sweep, shimmer or keyword glow. */
  reducedMotion: boolean;
  /** omp's composer shapes: claude (default: a prompt between two rules, the status line under it), box, band, pi, borderless, rule, field, rail. */
  composerShape: string;
  /** Check for a CLI update once a day when the screen opens (signed in only). */
  updateCheck: boolean;
}

export const DEFAULT_SETTINGS: CliSettings = {
  toolDensity: "detailed",
  showThinking: false,
  reducedMotion: false,
  composerShape: "claude",
  updateCheck: true,
};

const SHAPES = new Set(["box", "band", "claude", "pi", "borderless", "rule", "field", "rail"]);

export function settingsPath(home: string): string {
  return join(home, "cli", "settings.json");
}

/** The saved preferences over the defaults; a broken file keeps the defaults. */
export function loadSettings(home: string): CliSettings {
  const path = settingsPath(home);
  if (!existsSync(path)) return { ...DEFAULT_SETTINGS };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return {
      ...(typeof raw.theme === "string" && raw.theme ? { theme: raw.theme } : {}),
      toolDensity: raw.toolDensity === "concise" || raw.toolDensity === "hidden" ? raw.toolDensity : "detailed",
      showThinking: raw.showThinking === true,
      reducedMotion: raw.reducedMotion === true,
      composerShape: typeof raw.composerShape === "string" && SHAPES.has(raw.composerShape) ? raw.composerShape : DEFAULT_SETTINGS.composerShape,
      updateCheck: raw.updateCheck !== false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(home: string, settings: CliSettings): void {
  const path = settingsPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}

export const COMPOSER_SHAPES = [...SHAPES];
