/** @jsxImportSource @oh-my-pi/pi-tui */
// The chat picker of /resume and /switch on omp's session picker look (ui/omp/ui/styles/pickers/sessions.ts,
// `term.look = "omp.sessions"`): the framed sheet with its search field, one row per chat (pin, title, current and
// status badges, then the project and the age as aligned columns), a scrollbar, the delete question in place of the
// list, the key hints pinned to the bottom; and, on wide terminals, Apollo's preview pane with the highlighted chat's
// last messages (fetched once with thread/get). Fullscreen, as omp's picker.
import { type JSXNode, type KeyEvent, type Signal, signal } from "@oh-my-pi/pi-tui";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SessionSelectorEntry } from "./omp/modes/view-model/overlays/session-selector";
import type { SessionsLookRow, SessionsLookTerm } from "./omp/ui/styles/pickers/sessions";
import { formatKeyHint } from "./omp/ui/keys/hints";
import type { Item, Thread } from "../protocol.ts";
import { fuzzy } from "../session.ts";

export interface SessionPickerCallbacks {
  open(id: string): void;
  pin(id: string, on: boolean): void;
  remove(id: string): void;
  close(): void;
  /** The chat's items for the preview: undefined while loading, null when they cannot be read. */
  items(id: string): Signal<Item[] | null | undefined>;
  /** Pin and delete keys, as the keymap binds them. */
  keys: { pin: readonly string[]; unpin: readonly string[]; remove: readonly string[]; matches(k: KeyEvent, action: string): boolean };
}

/** `just now`, `5m`, `3h`, `2d`, `6w`: omp's picker ages. */
export function shortAge(iso: string, now = Date.now()): string {
  const ms = Math.max(0, now - Date.parse(iso));
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  if (ms < 14 * 86_400_000) return `${Math.floor(ms / 86_400_000)}d ago`;
  return `${Math.floor(ms / (7 * 86_400_000))}w ago`;
}

export function projectOf(t: Thread): string {
  return t.projectLabel ?? (t.projectRoot ? (t.projectRoot.split(/[\\/]/).filter(Boolean).pop() ?? t.projectRoot) : t.surface_v1 === "chat" ? "chat" : "no project");
}

export class SessionPickerState {
  readonly version = signal(0);
  query = "";
  selected: string | null;
  confirm: { id: string; name: string; answer: "yes" | "no" } | null = null;
  readonly #threads: () => readonly Thread[];

  constructor(
    threads: () => readonly Thread[],
    readonly current: string | null,
    readonly title: string,
    readonly terminalRows: () => number,
    readonly callbacks: SessionPickerCallbacks,
  ) {
    this.#threads = threads;
    const list = this.visible();
    this.selected = list.find((t) => t.id !== current)?.id ?? list[0]?.id ?? null;
  }

  touch(): void {
    this.version.set(this.version.peek() + 1);
  }

  /** Top-level chats and forks, pinned first then newest, matching the query. */
  visible(): Thread[] {
    const all = this.#threads()
      .filter((t) => !t.parentThreadId || t.lineageKind === "fork")
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const q = this.query.trim().toLowerCase();
    if (!q) return all;
    const text = (t: Thread) => `${t.title} ${projectOf(t)}`.toLowerCase();
    return [...all.filter((t) => text(t).includes(q)), ...all.filter((t) => !text(t).includes(q) && fuzzy(q, text(t)))];
  }

  #move(by: number): void {
    const list = this.visible();
    if (!list.length) return;
    const at = Math.max(0, list.findIndex((t) => t.id === this.selected));
    this.selected = list[Math.max(0, Math.min(list.length - 1, at + by))]!.id;
  }

  handleKey(k: KeyEvent): boolean {
    if (k.kind === "release") return false;
    const cb = this.callbacks;
    const conf = this.confirm;
    if (conf) {
      if (k.id === "left" || k.id === "right" || k.id === "tab" || k.id === "up" || k.id === "down") conf.answer = conf.answer === "yes" ? "no" : "yes";
      else if (k.id === "y" || (k.id === "enter" && conf.answer === "yes")) {
        this.confirm = null;
        this.#move(1);
        if (this.selected === conf.id) this.#move(-1);
        cb.remove(conf.id);
      } else if (k.id === "n" || k.id === "escape" || k.id === "enter") this.confirm = null;
      this.touch();
      return true;
    }
    const sel = this.visible().find((t) => t.id === this.selected);
    if (k.id === "escape" || k.id === "ctrl+c") {
      if (this.query && k.id === "escape") this.query = "";
      else return cb.close(), true;
    } else if (k.id === "up" || k.id === "down") this.#move(k.id === "down" ? 1 : -1);
    else if (k.id === "pageUp" || k.id === "pageDown") this.#move((k.id === "pageDown" ? 1 : -1) * Math.max(2, Math.floor((this.terminalRows() - 8) / 2)));
    else if (k.id === "enter") {
      if (sel) cb.open(sel.id);
      return true;
    } else if (sel && (cb.keys.matches(k, "app.session.pin") || cb.keys.matches(k, "app.session.unpin"))) cb.pin(sel.id, !sel.pinned);
    else if (sel && cb.keys.matches(k, "app.session.delete") && !(k.id === "backspace" && this.query)) this.confirm = { id: sel.id, name: sel.title || "Untitled", answer: "no" };
    else if (k.id === "backspace") {
      this.query = this.query.slice(0, -1);
      this.selected = this.visible()[0]?.id ?? null;
    } else if (k.text && !/(?:^|\+)(?:ctrl|alt|super)\+/.test(k.id)) {
      this.query += k.text;
      this.selected = this.visible()[0]?.id ?? null;
    } else return false;
    this.touch();
    return true;
  }

  /** The highlighted chat's preview rows: its title, project and age, then its last messages (newest at the bottom). */
  preview(width: number, rows: number): string[] {
    const theme = currentTheme();
    const t = this.visible().find((x) => x.id === this.selected);
    if (!t) return [];
    const head = [
      theme.style("strong accent", truncate(t.title || "Untitled", width, theme.symbols.ellipsis)),
      theme.style("dim", truncate(`${projectOf(t)} · ${shortAge(t.updatedAt)}${t.status !== "idle" ? ` · ${t.status.replace("_", " ")}` : ""}`, width, theme.symbols.ellipsis)),
      "",
    ];
    const items = this.callbacks.items(t.id)();
    if (items === undefined) return [...head, theme.style("dim", "Loading…")];
    if (items === null) return [...head, theme.style("error", "Could not load this chat.")];
    const messages = items.filter((i): i is Extract<Item, { kind: "user_message" | "assistant_message" }> => (i.kind === "user_message" || i.kind === "assistant_message") && !!i.text.trim());
    if (!messages.length) return [...head, theme.style("dim", "No messages yet.")];
    const body: string[] = [];
    for (const m of messages.slice(-8)) {
      const text = m.text.replace(/```[\s\S]*?```/g, "[code]").replace(/\s+/g, " ").trim();
      if (m.kind === "user_message") {
        const lines = wrap(text, Math.max(8, width - 2)).slice(0, 3);
        lines.forEach((l, i) => body.push(`${i === 0 ? theme.style("accent", `${theme.symbols.symbol("nav.cursor")} `) : "  "}${theme.style("strong", l.trimEnd())}`));
      } else {
        const all = wrap(text, Math.max(8, width - 2));
        const lines = all.slice(0, 6);
        if (all.length > lines.length) lines[lines.length - 1] = `${truncate(lines.at(-1)!.trimEnd(), Math.max(4, width - 3), "")}…`;
        for (const l of lines) body.push(`  ${theme.style("muted", l.trimEnd())}`);
      }
      body.push("");
    }
    const room = Math.max(0, rows - head.length);
    return [...head, ...body.slice(Math.max(0, body.length - 1 - room), body.length - 1)];
  }

  term(): SessionsLookTerm {
    this.version();
    const list = this.visible();
    const entries: SessionSelectorEntry[] = list.map((t) => ({ path: t.id, id: t.id, cwd: t.projectRoot ?? "", title: t.title, modified: new Date(t.updatedAt), size: 0, firstMessage: "", allMessagesText: "" }));
    const byId = new Map(list.map((t) => [t.id, t]));
    // The project and the age are right-aligned columns: the project padded to the widest one shown.
    const projectWidth = Math.min(18, Math.max(0, ...list.map((t) => visibleWidth(projectOf(t)))));
    const ageWidth = Math.max(0, ...list.map((t) => shortAge(t.updatedAt).length));
    const cb = this.callbacks;
    const sel = byId.get(this.selected ?? "");
    const pinKey = (sel?.pinned ? cb.keys.unpin : cb.keys.pin)[0];
    const hints = [
      // The Delete key reads better in the hint than Backspace's glyph.
      ...(cb.keys.remove[0] ? [`${formatKeyHint(cb.keys.remove.find((k) => k !== "backspace") ?? cb.keys.remove[0])} delete`] : []),
      ...(pinKey ? [`${formatKeyHint(pinKey)} ${sel?.pinned ? "unpin" : "pin"}`] : []),
      `${formatKeyHint("enter")} ${this.title.startsWith("Switch") ? "switch" : "resume"}`,
      `${formatKeyHint("escape")} ${this.query ? "clear" : "cancel"}`,
    ];
    const rows = this.terminalRows();
    return {
      look: "omp.sessions",
      title: this.title,
      field: { text: this.query, cursor: this.query.length },
      sessions: entries,
      tokens: this.query.trim() ? this.query.trim().toLowerCase().split(/\s+/) : [],
      describe: (e): SessionsLookRow => {
        const t = byId.get(e.id)!;
        const project = projectOf(t);
        return {
          id: t.id,
          title: t.title || "Untitled",
          detail: "",
          detailHits: [],
          age: (project.length > projectWidth ? `${project.slice(0, projectWidth - 1)}…` : project).padEnd(projectWidth),
          size: shortAge(t.updatedAt).padStart(ageWidth),
          current: t.id === this.current,
          pinned: !!t.pinned,
          ...(t.status === "running" || t.status === "waiting_approval" ? { status: "pending" } : t.status === "error" ? { status: "error" } : {}),
          fork: t.lineageKind === "fork",
        };
      },
      ...(this.confirm ? { confirm: { name: this.confirm.name, answer: this.confirm.answer } } : {}),
      empty: this.query ? "No matching chats" : "No chats yet",
      hints: `[${hints.join(" · ")}]`,
      budget: Math.max(4, rows - 8),
      fill: rows,
      preview: (width, n) => this.preview(width, n),
    };
  }
}

export function SessionPicker(props: { readonly state: SessionPickerState }): JSXNode {
  const s = props.state;
  return (
    <picker
      title={s.title}
      noun="chats"
      size="lg"
      items={[]}
      selected={() => (s.version(), s.selected)}
      term={() => s.term()}
      onKey={(k: KeyEvent) => s.handleKey(k)}
    />
  );
}
