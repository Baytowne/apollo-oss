/** @jsxImportSource @oh-my-pi/pi-tui */
// The composer: Apollo's prompt field on omp's composer looks (`omp.editor` in a registered shape, the
// `omp.autocomplete` popup under it). Its node tree is omp's (ui/composer/composer.tsx: a `col` with the `line` row
// holding the `editor`, the popup as an `overlay` child), so the vendored painters draw it exactly as omp does.
//
// It owns the draft: text and caret, undo, prompt history (Up/Down at the edges), completion (`/command`, `@path`),
// the magic-keyword glow and submission. Keys it does not use go to the app (`onKey`).
import { batch, computed, type JSXNode, type KeyEvent, type PasteEvent, signal, type TextEdit, type UiNode } from "@oh-my-pi/pi-tui";
import type { EditorTerm, EditorTermRange } from "@oh-my-pi/pi-tui/term/painters/editor";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import "./omp/ui/styles/composer/chips";
import "./omp/ui/styles/composer/frame";
import "./omp/ui/styles/composer/popup";
import type { ComposerTerm } from "./omp/ui/styles/composer/frame";
import type { PopupItemTerm, PopupTerm } from "./omp/ui/styles/composer/popup";
import { caretOverflow, type ComposerStatus, composerShape } from "./omp/ui/styles/composer/shapes";
import type { ComposerDecoration } from "./omp/ui/composer/composer";
import { magicKeywordDecorator } from "./omp/ui/composer/magic-keywords";
import { MAGIC_KEYWORDS } from "./omp/modes/magic-keywords";
import type { Keymap } from "../keys.ts";

/** One completion row. */
export interface CompletionItem {
  /** Unique within the list (the popup's item key). */
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  /** A type glyph before the label (a folder, a file, a command icon). */
  readonly glyph?: string;
  /** What replaces the completed token. */
  readonly insert: string;
  /** Enter on it runs the line at once (a slash command without arguments). */
  readonly submit?: boolean;
  /** Accepting keeps completing (a directory). */
  readonly more?: boolean;
}

/** Completions for the token ending at the caret. */
export interface CompletionSet {
  /** The token being completed (`/he`, `@src/u`): its typed part is marked in the labels. */
  readonly prefix: string;
  /** Text range the accepted item replaces. */
  readonly from: number;
  readonly to: number;
  readonly items: readonly CompletionItem[];
  /** Popup column bounds (slash commands keep a narrow name column). */
  readonly columns?: readonly [number, number];
}

export interface ComposerOptions {
  readonly keymap: Keymap;
  /** The line to send (already trimmed of nothing; the app decides). */
  onSubmit(text: string): void;
  /** App keys: true when handled. */
  onKey?(key: KeyEvent): boolean;
  /** A paste the app takes (an image path becomes an attachment); true when handled. */
  onPaste?(paste: PasteEvent): boolean;
  /** Completions for `text` with the caret at `cursor`, or null. May resolve later (a directory listing). */
  complete(text: string, cursor: number): CompletionSet | null | Promise<CompletionSet | null>;
  /** Sent prompts, oldest first. */
  readonly history: () => readonly string[];
  readonly placeholder: () => string;
  /** A turn runs: the composer reads as pending. */
  readonly running: () => boolean;
  /** Decorative motion off: the keyword glow stands still. */
  readonly reduceMotion: () => boolean;
  /** A dialog above has the keys: every cell dims. */
  readonly faint?: () => boolean;
  /** Border color: a theme color key. */
  readonly border?: () => string | undefined;
  /** Known command names (a typed `/name` lights up). */
  readonly commands: () => ReadonlySet<string>;
}

/** Rows the popup shows before it scrolls. */
const POPUP_ROWS = 8;
/** Edits remembered for undo. */
const UNDO_LIMIT = 200;

export class Composer {
  readonly text = signal("");
  readonly cursor = signal(0);
  /** The shape the box is drawn in (`box`, `band`, … from omp's shapes). */
  readonly shape = signal("box");
  /** Status content for the shape's top chrome (the status line's composer status). */
  readonly status = signal<ComposerStatus | undefined>(undefined);
  readonly completion = signal<(CompletionSet & { selected: number }) | null>(null);
  readonly node: UiNode;
  field: UiNode | undefined;
  #dismissed = false;
  #request = 0;
  #undo: Array<{ text: string; cursor: number }> = [];
  #histIndex = -1;
  #stash: string | null = null;
  readonly #decorate = magicKeywordDecorator(() => MAGIC_KEYWORDS, () => !this.opts.reduceMotion());

  constructor(readonly opts: ComposerOptions) {
    this.node = this.#build();
  }

  /** Whether the completion popup is open. */
  completing(): boolean {
    return (this.completion()?.items.length ?? 0) > 0;
  }

  /** Replace the draft (caret at the end unless given). */
  setText(text: string, cursor = text.length): void {
    batch(() => {
      this.text.set(text);
      this.cursor.set(Math.max(0, Math.min(text.length, cursor)));
    });
    this.#histIndex = -1;
    this.#dismissed = false;
    this.#refreshCompletion();
  }

  /** Insert at the caret. */
  insert(text: string): void {
    const t = this.text.peek();
    const at = this.cursor.peek();
    this.#remember();
    this.setText(t.slice(0, at) + text + t.slice(at), at + text.length);
  }

  clear(): void {
    this.#remember();
    this.setText("");
  }

  undo(): void {
    const prev = this.#undo.pop();
    if (prev) this.setText(prev.text, prev.cursor);
  }

  #remember(): void {
    this.#undo.push({ text: this.text.peek(), cursor: this.cursor.peek() });
    if (this.#undo.length > UNDO_LIMIT) this.#undo.shift();
  }

  #onEdit(e: TextEdit): void {
    const t = this.text.peek();
    if (e.len !== undefined && e.len !== t.length) return;
    const changed = e.from !== e.to || e.text !== "";
    if (changed) this.#remember();
    batch(() => {
      this.text.set(t.slice(0, e.from) + e.text + t.slice(e.to));
      this.cursor.set(e.cursor);
    });
    if (changed) {
      this.#histIndex = -1;
      this.#dismissed = false;
    }
    this.#refreshCompletion();
  }

  #refreshCompletion(): void {
    const n = ++this.#request;
    if (this.#dismissed) return this.completion.set(null);
    const text = this.text.peek();
    const at = this.cursor.peek();
    const apply = (set: CompletionSet | null) => {
      if (n !== this.#request) return;
      if (!set || set.items.length === 0) return this.completion.set(null);
      const prev = this.completion.peek();
      // Keep the highlighted row while the list it was in narrows.
      const keep = prev ? set.items.findIndex((i) => i.value === prev.items[prev.selected]?.value) : -1;
      this.completion.set({ ...set, selected: keep >= 0 ? keep : 0 });
    };
    try {
      const out = this.opts.complete(text, at);
      if (out instanceof Promise) out.then(apply, () => apply(null));
      else apply(out);
    } catch {
      apply(null);
    }
  }

  /** Take the highlighted completion: the token becomes it; a directory keeps completing. Returns the item. */
  accept(): CompletionItem | undefined {
    const open = this.completion.peek();
    const item = open?.items[open.selected];
    if (!open || !item) return undefined;
    const t = this.text.peek();
    this.#remember();
    const next = t.slice(0, open.from) + item.insert + t.slice(open.to);
    batch(() => {
      this.text.set(next);
      this.cursor.set(open.from + item.insert.length);
    });
    this.#dismissed = !item.more;
    this.completion.set(null);
    if (item.more) this.#refreshCompletion();
    return item;
  }

  dismiss(): void {
    this.#dismissed = true;
    this.#request++;
    this.completion.set(null);
  }

  #move(by: number): void {
    const open = this.completion.peek();
    if (!open) return;
    const n = open.items.length;
    this.completion.set({ ...open, selected: (open.selected + by + n) % n });
  }

  /** Recall prompt history: `dir` -1 older, +1 newer. */
  #recall(dir: -1 | 1): boolean {
    const list = this.opts.history();
    const text = this.text.peek();
    if (dir === -1) {
      if (this.#histIndex === -1) {
        if (text !== "" && text !== this.#stash) return false;
        if (list.length === 0) return false;
        this.#stash = text;
      }
      if (this.#histIndex + 1 >= list.length) return true;
      this.#histIndex++;
    } else {
      if (this.#histIndex < 0) return false;
      this.#histIndex--;
    }
    const value = this.#histIndex < 0 ? (this.#stash ?? "") : (list[list.length - 1 - this.#histIndex] ?? "");
    const index = this.#histIndex;
    batch(() => {
      this.text.set(value);
      this.cursor.set(value.length);
    });
    this.#histIndex = index;
    if (index < 0) this.#stash = null;
    this.completion.set(null);
    return true;
  }

  #onKey(k: KeyEvent): boolean {
    if (k.kind === "release") return false;
    const km = this.opts.keymap;
    if (this.completing()) {
      if (k.id === "up" || k.id === "down") {
        this.#move(k.id === "down" ? 1 : -1);
        return true;
      }
      if (k.id === "pageDown" || k.id === "pageUp") {
        this.#move(k.id === "pageDown" ? POPUP_ROWS : -POPUP_ROWS);
        return true;
      }
      if (k.id === "escape") {
        this.dismiss();
        return true;
      }
      if (km.matches(k, "tui.input.tab")) {
        this.accept();
        return true;
      }
      if (km.matches(k, "tui.input.submit")) {
        const open = this.completion.peek()!;
        const item = open.items[open.selected];
        const exact = item && this.text.peek().slice(open.from, open.to) === item.insert.trimEnd();
        if (item && !(exact && !item.more && !item.submit)) {
          this.accept();
          if (item.submit) this.#submit();
          return true;
        }
        this.dismiss();
      }
    }
    if (this.opts.onKey?.(k)) return true;
    if (km.matches(k, "tui.input.submit")) {
      if (k.afterPaste) return false;
      this.#submit();
      return true;
    }
    const text = this.text.peek();
    const at = this.cursor.peek();
    if (k.id === "up" && !text.slice(0, at).includes("\n")) return this.#recall(-1);
    if (k.id === "down" && !text.slice(at).includes("\n")) return this.#recall(1);
    return false;
  }

  #submit(): void {
    const text = this.text.peek();
    this.dismiss();
    this.#histIndex = -1;
    this.#stash = null;
    this.opts.onSubmit(text);
  }

  #onPaste(paste: PasteEvent): boolean {
    if (this.opts.onPaste?.(paste)) return true;
    return false;
  }

  /** Terminal ranges: the keyword glow (a gradient per letter, cycling), a known `/command`, `@path` mentions. */
  #ranges(text: string): EditorTermRange[] {
    const out: EditorTermRange[] = [];
    const slash = /^\/(\S+)/.exec(text);
    if (slash && this.opts.commands().has(slash[1]!.toLowerCase())) out.push({ from: 0, to: slash[0].length, s: "accent strong" });
    for (const m of text.matchAll(/(?<![\w@])@(?:"[^"\n]+"|[^\s"]+)/g)) out.push({ from: m.index!, to: m.index! + m[0].length, s: "accent" });
    for (const d of this.#decorate(text)) out.push(...gradientRanges(text, d));
    return out;
  }

  #build(): UiNode {
    const fieldTerm = computed(
      (): EditorTerm => ({
        decor: this.#ranges(this.text()),
        caret: "none",
        caretEnd: "none",
        // The terminal paints `placeholder` flush right; Apollo wants it inside on the left, so it goes in as ghost text.
        placeholder: null,
        caretOverflow: caretOverflow(composerShape(this.shape()), composerShape(this.shape()).paddingX),
      }),
    );
    const composerTerm = computed(
      (): ComposerTerm => ({
        shape: this.shape(),
        ...(this.status() ? { status: this.status() } : {}),
        ...(this.opts.border?.() ? { border: this.opts.border()! } : {}),
        ...(this.opts.faint?.() ? { faint: true } : {}),
      }),
    );
    const popup = (): JSXNode => {
      const open = this.completion();
      if (!open || open.items.length === 0) return null;
      const mark = open.prefix.toLowerCase();
      const popupTerm: PopupTerm = { columns: open.columns ?? [12, 32], descriptionRows: 1 };
      return (
        <overlay key="complete" role="omp.autocomplete" anchor={{ caret: "line/input" }} term={popupTerm}>
          <col role="omp.select">
            <list key="list" empty="No matches" max={{ lines: POPUP_ROWS }} selected={open.items[open.selected]?.value}>
              {open.items.map((item) => {
                const marked = mark !== "" && item.label.toLowerCase().startsWith(mark) ? mark.length : 0;
                const spans: TspSpan[] = marked === 0 ? [{ t: item.label }] : [{ s: "mark", t: item.label.slice(0, marked) }, { t: item.label.slice(marked) }];
                const term: PopupItemTerm = { ...(item.glyph ? { glyph: item.glyph } : {}), label: item.label, detail: item.detail ?? "" };
                return <item key={item.value} label={spans} term={term} detail={item.detail ? [{ s: "muted", t: item.detail }] : undefined} />;
              })}
            </list>
          </col>
        </overlay>
      );
    };
    const field = (
      <editor
        key="input"
        ref={(node: UiNode) => {
          this.field = node;
        }}
        text={() => this.text()}
        cursor={() => this.cursor()}
        ghost={() => (this.text() === "" ? this.opts.placeholder() : undefined)}
        maxLines={12}
        term={fieldTerm}
        onEdit={(e: TextEdit) => this.#onEdit(e)}
        onUndo={() => this.undo()}
        onKey={(k: KeyEvent) => this.#onKey(k)}
        onPaste={(p: PasteEvent) => this.#onPaste(p)}
        onSend={() => this.#submit()}
      />
    ) as UiNode;
    return (
      <col role="omp.editor" tone={() => (this.opts.running() ? "pending" : undefined)} term={composerTerm}>
        <row key="line" role="omp.composer.line" align="start" gap="sm">
          {field}
        </row>
        {popup}
      </col>
    ) as UiNode;
  }
}

/**
 * One terminal range per character of `decoration`'s span, colored by its place in the gradient; with a period the
 * colors cycle on the terminal clock. Adapted from oh-my-pi (MIT) ui/composer/composer.tsx `gradientRanges`.
 */
function gradientRanges(text: string, decoration: ComposerDecoration): EditorTermRange[] {
  const gradient = decoration.gradient;
  if (!gradient) return [{ from: decoration.from, to: decoration.to, s: decoration.s }];
  const { stops, periodMs } = gradient;
  const chars = Array.from(text.slice(decoration.from, decoration.to));
  const out: EditorTermRange[] = [];
  let at = decoration.from;
  chars.forEach((char, i) => {
    const stop = (phase: number): string => stops[Math.floor(((i / chars.length + phase) % 1) * stops.length) % stops.length]!;
    const from = at;
    at += char.length;
    out.push(periodMs ? { from, to: at, s: decoration.s, fg: stop(0), fgAt: (now) => stop((now % periodMs) / periodMs) } : { from, to: at, s: decoration.s, fg: stop(0) });
  });
  return out;
}
