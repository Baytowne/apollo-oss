// Keybinding loading: omp-format remaps, [] disables, old names migrate, widget keymap follows.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setWidgetKeymap, widgetKeyBound } from "@oh-my-pi/pi-tui/term/keymap";
import { canonicalKeyId, importOmpKeybindings, Keymap, loadKeymap, parseKeybindings, shouldOfferOmpImport, markOmpImportOffered } from "../src/keys.ts";

const dirs: string[] = [];
const tempHome = () => {
  const d = mkdtempSync(join(tmpdir(), "apollo-cli-keys-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  setWidgetKeymap();
});

test("chords normalize the way omp's do", () => {
  expect(canonicalKeyId("Shift+Ctrl+P")).toBe("ctrl+shift+p");
  expect(canonicalKeyId("Alt+Shift+P")).toBe("alt+shift+p");
  expect(canonicalKeyId("Esc")).toBe("escape");
  expect(canonicalKeyId("Shift+?")).toBe("?");
  expect(canonicalKeyId("PageUp")).toBe("pageUp");
  expect(canonicalKeyId("Ctrl++")).toBe("ctrl++");
});

test("defaults match omp's action ids", () => {
  const k = new Keymap();
  // Every omp default for an action Apollo has, as omp 18.10.4 ships them (the owner: "the keybinds dont match omp").
  const omp: Record<string, string[]> = {
    "app.interrupt": ["escape"], "app.clear": ["ctrl+c"], "app.exit": ["ctrl+d"], "app.display.reset": ["alt+l"], "app.thinking.cycle": ["shift+tab"],
    "app.thinking.toggle": ["ctrl+t"], "app.model.cycleForward": ["ctrl+p"], "app.model.cycleBackward": ["ctrl+shift+p"], "app.model.select": ["alt+m"],
    "app.model.selectTemporary": ["alt+p"], "app.tools.expand": ["ctrl+o"], "app.tools.toggleVisibility": ["ctrl+shift+o"], "app.ask.hide": ["alt+h"],
    "app.approval.approve": ["ctrl+enter", "ctrl+q"], "app.editor.external": ["ctrl+g"], "app.message.followUp": ["ctrl+q", "ctrl+enter"], "app.retry": ["f5", "alt+r"],
    "app.message.dequeue": ["alt+up", "shift+up"], "app.clipboard.pasteTextRaw": ["ctrl+shift+v", "alt+shift+v"], "app.clipboard.copyLine": ["alt+shift+l"],
    "app.clipboard.copyPrompt": ["alt+shift+c"], "app.agents.hub": ["alt+a"], "app.session.observe": ["ctrl+s"], "app.session.delete": ["ctrl+d"],
    "app.plan.toggle": ["alt+shift+p"], "app.history.search": ["ctrl+r"], "tui.input.newLine": ["shift+enter", "ctrl+j", "alt+enter"], "tui.input.submit": ["enter"],
    "tui.editor.deleteWordBackward": ["ctrl+w", "alt+backspace", "ctrl+backspace"], "tui.editor.deleteToLineStart": ["ctrl+u"], "tui.editor.deleteToLineEnd": ["ctrl+k"],
    "tui.editor.undo": ["ctrl+-", "ctrl+_"], "tui.select.cancel": ["escape", "ctrl+c"],
  };
  for (const [action, keys] of Object.entries(omp)) for (const key of keys) expect(`${action} ${k.keysFor(action).includes(key) ? key : "(missing " + key + ")"}`).toBe(`${action} ${key}`);
  // A main-screen chord means one thing: the first action in the table that holds it.
  expect(k.actionOf({ id: "ctrl+d", kind: "press", raw: "" } as never)).toBe("app.exit");
  expect(k.actionOf({ id: "alt+a", kind: "press", raw: "" } as never)).toBe("app.agents.hub");
  expect(k.keysFor("app.thinking.cycle")).toEqual(["shift+tab"]);
  expect(k.keysFor("app.model.cycleBackward")).toEqual(["ctrl+shift+p"]);
  expect(k.keysFor("app.plan.toggle")).toEqual(["alt+shift+p"]);
  expect(k.keysFor("app.approval.approve")).toEqual(["ctrl+enter", "ctrl+q"]);
  expect(k.keysFor("app.message.followUp")).toEqual(["ctrl+q", "ctrl+enter"]);
  expect(k.keysFor("app.retry")).toEqual(["f5", "alt+r"]);
});

test("a keybindings.yml remaps, lists and [] disable; old names migrate; unknown ids warn", () => {
  const home = tempHome();
  writeFileSync(
    join(home, "keybindings.yml"),
    ["app.model.cycleForward: Ctrl+N", "app.history.search: []", "app.retry: [F6, Alt+Shift+R]", "toggleThinking: Alt+T", "app.not.real: Ctrl+Z", "tui.input.newLine: Alt+Enter"].join("\n"),
  );
  const k = loadKeymap(home);
  expect(k.keysFor("app.model.cycleForward")).toEqual(["ctrl+n"]);
  expect(k.matches("ctrl+p", "app.model.cycleForward")).toBe(false);
  expect(k.keysFor("app.history.search")).toEqual([]);
  expect(k.matches("ctrl+r", "app.history.search")).toBe(false);
  expect(k.keysFor("app.retry")).toEqual(["f6", "alt+shift+r"]);
  expect(k.keysFor("app.thinking.toggle")).toEqual(["alt+t"]);
  expect(k.warnings).toEqual(["unknown action app.not.real (ignored)"]);
  expect(k.rows().find((r) => r.id === "app.history.search")?.keys).toBe("(unbound)");
  k.applyToWidgets();
  expect(widgetKeyBound("alt+enter", "editor.newLine")).toBe(true);
  expect(widgetKeyBound("shift+enter", "editor.newLine")).toBe(false);
});

test("a broken file keeps the defaults and says why", () => {
  const home = tempHome();
  writeFileSync(join(home, "keybindings.yml"), "app.retry: [unclosed");
  const k = loadKeymap(home);
  expect(k.keysFor("app.retry")).toEqual(["f5", "alt+r"]);
  expect(k.warnings[0]).toContain("not valid YAML");
});

test("omp import is offered once and copies the file only when asked", () => {
  const home = tempHome();
  const omp = join(tempHome(), "keybindings.yml");
  writeFileSync(omp, "app.plan.toggle: Alt+P\n");
  expect(shouldOfferOmpImport(home, omp)).toBe(true);
  markOmpImportOffered(home);
  expect(shouldOfferOmpImport(home, omp)).toBe(false);
  expect(existsSync(join(home, "keybindings.yml"))).toBe(false);
  expect(importOmpKeybindings(home, omp)).toBe(1);
  expect(readFileSync(join(home, "keybindings.yml"), "utf8")).toBe("app.plan.toggle: Alt+P\n");
  expect(parseKeybindings("app.plan.toggle: Alt+P")).toEqual({ "app.plan.toggle": "Alt+P" });
  mkdirSync(join(home, "x"));
});
