// Keybindings in omp's format: action id -> chord or list of chords, [] disables.
// Action ids, defaults and chord normalization are adapted from oh-my-pi (MIT):
// packages/coding-agent/src/config/keybindings/{tui-keybindings,app-keybindings,key-id,config-file}.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { setWidgetKeymap, type WidgetKeymap } from "@oh-my-pi/pi-tui/term/keymap";

export interface KeyDef {
  keys: string[];
  description: string;
}

const pasteKeys = process.platform === "win32" ? ["ctrl+v", "alt+v"] : process.platform === "darwin" ? ["ctrl+v", "super+v"] : ["ctrl+v"];

/** Editor and list actions; they drive pi-tui's widget keymap. */
export const TUI_KEYBINDINGS: Record<string, KeyDef> = {
  "tui.editor.selectAll": { keys: ["super+a"], description: "Select all text" },
  "tui.editor.cursorUp": { keys: ["up"], description: "Move cursor up" },
  "tui.editor.cursorDown": { keys: ["down"], description: "Move cursor down" },
  "tui.editor.cursorLeft": { keys: ["left", "ctrl+b"], description: "Move cursor left" },
  "tui.editor.cursorRight": { keys: ["right", "ctrl+f"], description: "Move cursor right" },
  "tui.editor.cursorWordLeft": { keys: ["alt+left", "ctrl+left", "alt+b"], description: "Move cursor word left" },
  "tui.editor.cursorWordRight": { keys: ["alt+right", "ctrl+right", "alt+f"], description: "Move cursor word right" },
  "tui.editor.cursorLineStart": { keys: ["home", "ctrl+a"], description: "Move to line start" },
  "tui.editor.cursorLineEnd": { keys: ["end", "ctrl+e"], description: "Move to line end" },
  "tui.editor.pageUp": { keys: ["pageUp"], description: "Page up" },
  "tui.editor.pageDown": { keys: ["pageDown"], description: "Page down" },
  "tui.editor.deleteCharBackward": { keys: ["backspace"], description: "Delete character backward" },
  "tui.editor.deleteCharForward": { keys: ["delete", "ctrl+d"], description: "Delete character forward" },
  "tui.editor.deleteWordBackward": { keys: ["ctrl+w", "alt+backspace", "ctrl+backspace", "super+alt+backspace"], description: "Delete word backward" },
  "tui.editor.deleteWordForward": { keys: ["alt+delete", "alt+d", "ctrl+delete", "super+alt+delete", "super+alt+d"], description: "Delete word forward" },
  "tui.editor.deleteToLineStart": { keys: ["ctrl+u"], description: "Delete to line start" },
  "tui.editor.deleteToLineEnd": { keys: ["ctrl+k"], description: "Delete to line end" },
  "tui.editor.yank": { keys: ["ctrl+y"], description: "Yank" },
  "tui.editor.yankPop": { keys: ["alt+y"], description: "Yank pop" },
  "tui.editor.undo": { keys: ["ctrl+-", "ctrl+_"], description: "Undo" },
  // Alt+Enter is omp's second newline key (its editor takes it outside the table).
  "tui.input.newLine": { keys: ["shift+enter", "ctrl+j", "alt+enter"], description: "Insert newline" },
  "tui.input.submit": { keys: ["enter"], description: "Submit input" },
  "tui.input.tab": { keys: ["tab"], description: "Tab / autocomplete" },
  "tui.select.up": { keys: ["up"], description: "Move selection up" },
  "tui.select.down": { keys: ["down"], description: "Move selection down" },
  "tui.select.pageUp": { keys: ["pageUp"], description: "Selection page up" },
  "tui.select.pageDown": { keys: ["pageDown"], description: "Selection page down" },
  "tui.select.confirm": { keys: ["enter"], description: "Confirm selection" },
  "tui.select.cancel": { keys: ["escape", "ctrl+c"], description: "Cancel selection" },
};

/** Application actions Apollo implements, with omp's ids and defaults. */
export const APP_KEYBINDINGS: Record<string, KeyDef> = {
  "app.interrupt": { keys: ["escape"], description: "Interrupt the reply / deny an approval" },
  "app.clear": { keys: ["ctrl+c"], description: "Clear the draft (twice on empty exits)" },
  "app.exit": { keys: ["ctrl+d"], description: "Exit on an empty draft" },
  "app.display.reset": { keys: ["alt+l"], description: "Redraw the screen" },
  "app.thinking.cycle": { keys: ["shift+tab"], description: "Cycle effort" },
  "app.thinking.toggle": { keys: ["ctrl+t"], description: "Show or hide thinking" },
  "app.model.cycleForward": { keys: ["ctrl+p"], description: "Next role model" },
  "app.model.cycleBackward": { keys: ["shift+ctrl+p"], description: "Previous role model" },
  // Ctrl+M is Enter in a terminal that cannot tell them apart; where it can (Windows Terminal 1.25, kitty), it opens the picker.
  "app.model.select": { keys: ["alt+m", "ctrl+m"], description: "Model picker" },
  "app.model.selectTemporary": { keys: ["alt+p"], description: "Model for this chat only" },
  "app.plan.toggle": { keys: ["alt+shift+p"], description: "Toggle plan mode" },
  "app.tools.expand": { keys: ["ctrl+o"], description: "Expand tool output" },
  "app.tools.toggleVisibility": { keys: ["ctrl+shift+o"], description: "Tool activity: detailed, concise, hidden" },
  "app.ask.hide": { keys: ["alt+h"], description: "Fold or show a pending question" },
  "app.approval.approve": { keys: ["ctrl+enter", "ctrl+q"], description: "Approve a pending tool call" },
  "app.message.followUp": { keys: ["ctrl+q", "ctrl+enter"], description: "Queue a follow-up while a reply runs" },
  "app.message.dequeue": { keys: ["alt+up", "shift+up"], description: "Dequeue the last queued message" },
  "app.retry": { keys: ["f5", "alt+r"], description: "Retry the last failed turn" },
  "app.history.search": { keys: ["ctrl+r"], description: "Search prompt history" },
  "app.editor.external": { keys: ["ctrl+g"], description: "Edit the draft in $VISUAL / $EDITOR" },
  "app.clipboard.pasteImage": { keys: pasteKeys, description: "Paste from the clipboard" },
  "app.clipboard.pasteTextRaw": { keys: ["ctrl+shift+v", "alt+shift+v"], description: "Paste the clipboard as text only" },
  "app.clipboard.copyLine": { keys: ["alt+shift+l"], description: "Copy the draft's current line" },
  "app.clipboard.copyPrompt": { keys: ["alt+shift+c"], description: "Copy the whole draft" },
  "app.agents.hub": { keys: ["alt+a"], description: "This chat's agents (also: Left twice on an empty draft)" },
  "app.session.observe": { keys: ["ctrl+s"], description: "This chat's agents" },
  "app.transcript.pageUp": { keys: ["pageUp"], description: "Scroll the transcript up (fullscreen only)" },
  "app.transcript.pageDown": { keys: ["pageDown"], description: "Scroll the transcript down (fullscreen only)" },
  "app.session.pin": { keys: ["alt+k"], description: "Pin the selected chat in /resume" },
  "app.session.unpin": { keys: ["alt+shift+k"], description: "Unpin the selected chat in /resume" },
  // Ctrl+D is omp's key; Backspace edits a typed search query first.
  "app.session.delete": { keys: ["ctrl+d", "backspace", "delete"], description: "Delete the selected chat in /resume (asks first)" },
};

export const KEYBINDINGS: Record<string, KeyDef> = { ...TUI_KEYBINDINGS, ...APP_KEYBINDINGS };

/** omp's pre-namespace action names. */
const NAME_MIGRATIONS: Record<string, string> = {
  interrupt: "app.interrupt", clear: "app.clear", exit: "app.exit", cycleThinkingLevel: "app.thinking.cycle",
  cycleModelForward: "app.model.cycleForward", cycleModelBackward: "app.model.cycleBackward", selectModel: "app.model.select",
  selectModelTemporary: "app.model.selectTemporary", togglePlanMode: "app.plan.toggle", historySearch: "app.history.search",
  expandTools: "app.tools.expand", toggleThinking: "app.thinking.toggle", externalEditor: "app.editor.external",
  followUp: "app.message.followUp", retry: "app.retry", dequeue: "app.message.dequeue", pasteImage: "app.clipboard.pasteImage",
  newLine: "tui.input.newLine", submit: "tui.input.submit", tab: "tui.input.tab",
};

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;
const SHIFTED_SYMBOLS = new Set(["!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "+", "{", "}", "|", ":", "<", ">", "?", "~"]);
const KEY_NAMES: Record<string, string> = { esc: "escape", return: "enter", pageup: "pageUp", pagedown: "pageDown" };

function modifierAt(key: string, offset: number, modifier: string): number {
  const end = offset + modifier.length;
  if (key.length <= end + 1 || key[end] !== "+") return 0;
  return key.slice(offset, end).toLowerCase() === modifier ? modifier.length + 1 : 0;
}

/** The pi-tui key id a configured chord stands for (`Shift+Ctrl+P` -> `ctrl+shift+p`). */
export function canonicalKeyId(key: string): string {
  const modifiers = new Set<string>();
  let offset = 0;
  for (let found = true; found;) {
    found = false;
    for (const modifier of MODIFIER_ORDER) {
      const length = modifierAt(key, offset, modifier);
      if (length === 0) continue;
      modifiers.add(modifier);
      offset += length;
      found = true;
      break;
    }
  }
  const raw = key.slice(offset);
  const lower = raw.toLowerCase();
  const base = KEY_NAMES[lower] ?? lower;
  if (/^[A-Z]$/.test(raw)) modifiers.add("shift");
  if (modifiers.size === 1 && modifiers.has("shift") && SHIFTED_SYMBOLS.has(base)) return base;
  let id = "";
  for (const modifier of MODIFIER_ORDER) if (modifiers.has(modifier)) id += `${modifier}+`;
  return id + base;
}

/** Display form of a key id (`ctrl+shift+o` -> `Ctrl+Shift+O`). */
export function keyLabel(id: string): string {
  return id
    .split("+")
    .map((p) => (p.length === 1 ? p.toUpperCase() : p === "pageUp" ? "PageUp" : p === "pageDown" ? "PageDown" : p[0]!.toUpperCase() + p.slice(1)))
    .join("+");
}

export type KeybindingsConfig = Record<string, string | string[]>;

/** Parse an omp-format keybindings file's text; unknown shapes are dropped, old names migrated. */
export function parseKeybindings(text: string): KeybindingsConfig {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (e) {
    throw new Error(`keybindings.yml is not valid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  const out: KeybindingsConfig = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = NAME_MIGRATIONS[name] ?? name;
    if (typeof value === "string") out[id] = value;
    else if (Array.isArray(value) && value.every((v) => typeof v === "string")) out[id] = value as string[];
  }
  return out;
}

export class Keymap {
  private bound = new Map<string, string[]>();
  readonly warnings: string[] = [];

  constructor(config: KeybindingsConfig = {}) {
    for (const [id, def] of Object.entries(KEYBINDINGS)) this.bound.set(id, def.keys.map(canonicalKeyId));
    for (const [id, value] of Object.entries(config)) {
      if (!KEYBINDINGS[id]) {
        this.warnings.push(`unknown action ${id} (ignored)`);
        continue;
      }
      // Config chords are case-insensitive (lowercased first, as omp does), then deduplicated.
      const keys = (Array.isArray(value) ? value : [value]).map((k) => canonicalKeyId(k.toLowerCase()));
      this.bound.set(id, [...new Set(keys)]);
    }
  }

  keysFor(action: string): readonly string[] {
    return this.bound.get(action) ?? [];
  }

  matches(key: KeyEvent | string, action: string): boolean {
    if (typeof key !== "string" && key.kind === "release") return false;
    const id = typeof key === "string" ? key : key.id;
    return this.keysFor(action).includes(id);
  }

  /** First app action bound to the key, in definition order. */
  actionOf(key: KeyEvent): string | undefined {
    if (key.kind === "release") return undefined;
    for (const id of Object.keys(APP_KEYBINDINGS)) if (this.keysFor(id).includes(key.id)) return id;
    return undefined;
  }

  /** Apply the tui.* bindings to pi-tui's widgets (editor, pickers). */
  applyToWidgets(): void {
    const map: Record<string, readonly string[]> = {};
    for (const id of Object.keys(TUI_KEYBINDINGS)) {
      const keys = this.keysFor(id);
      if (id.startsWith("tui.editor.")) map[`editor.${id.slice(11)}`] = keys;
      else if (id === "tui.input.newLine") map["editor.newLine"] = keys;
      else if (id.startsWith("tui.select.")) map[`select.${id.slice(11)}`] = keys.filter((k) => k !== "ctrl+c");
    }
    setWidgetKeymap(map as WidgetKeymap);
  }

  /** Rows for /hotkeys: action, live keys, description. */
  rows(): Array<{ id: string; keys: string; description: string }> {
    // App actions first: they are what people look up; editing keys follow.
    return [...Object.entries(APP_KEYBINDINGS), ...Object.entries(TUI_KEYBINDINGS)].map(([id, def]) => ({
      id,
      keys: this.keysFor(id).length ? this.keysFor(id).map(keyLabel).join(", ") : "(unbound)",
      description: def.description,
    }));
  }
}

export function keybindingsPath(home: string): string {
  return join(home, "keybindings.yml");
}

export const OMP_KEYBINDINGS = join(homedir(), ".omp", "agent", "keybindings.yml");

/** Load `<home>/keybindings.yml`; a missing file means defaults, a broken one keeps defaults with a warning. */
export function loadKeymap(home: string): Keymap {
  const path = keybindingsPath(home);
  if (!existsSync(path)) return new Keymap();
  try {
    return new Keymap(parseKeybindings(readFileSync(path, "utf8")));
  } catch (e) {
    const map = new Keymap();
    map.warnings.push(e instanceof Error ? e.message : String(e));
    return map;
  }
}

/** Whether to offer importing omp's bindings: omp has a file, Apollo has none and was never asked. */
export function shouldOfferOmpImport(home: string, ompPath = OMP_KEYBINDINGS): boolean {
  return existsSync(ompPath) && !existsSync(keybindingsPath(home)) && !existsSync(join(home, "cli", "omp-import-offered"));
}

export function markOmpImportOffered(home: string): void {
  const marker = join(home, "cli", "omp-import-offered");
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, new Date().toISOString());
}

/** Copy omp's keybindings into the Apollo home (only on the owner's request). */
export function importOmpKeybindings(home: string, ompPath = OMP_KEYBINDINGS): number {
  const text = readFileSync(ompPath, "utf8");
  const parsed = parseKeybindings(text);
  mkdirSync(home, { recursive: true });
  writeFileSync(keybindingsPath(home), text);
  return Object.keys(parsed).length;
}
