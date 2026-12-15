/** @jsxImportSource @oh-my-pi/pi-tui */
// The model hub (Alt+M, /model) and this chat's model picker (Alt+P), drawn as omp's /models hub: the hub frame
// (ui/omp/ui/styles/pickers/hub-frame.ts) with the scope sidebar (Roles, All models, then each provider with its dot
// and count), and a body pane with a status row over omp's model list (ui/omp/ui/styles/pickers/model-browser.ts:
// search field, rows with context and price columns, scrollbar, the selection's detail rows) or the Roles view; key
// hints in the footer. The painter is adapted from oh-my-pi (MIT) ui/styles/pickers/model-hub.ts at 19.4.1; the state
// is Apollo's own (models/list, the roles in settings/get), without omp's kind tabs, fallbacks and presets.
import { type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { definePickerLook } from "@oh-my-pi/pi-tui/term/painters/picker";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { keyLabel } from "./omp/ui/keys/hints";
import { bindingGlyph, keyLabels, selectNavGlyphs } from "./omp/ui/styles/panels/common";
import { type HubSidebarEntry, hubFrameRows, hubGeometry, hubSidebarRows } from "./omp/ui/styles/pickers/hub-frame";
import { modelBrowserRows } from "./omp/ui/styles/pickers/model-browser";
import type { ModelBrowserView, ModelRowView } from "./omp/ui/overlays/pickers/model-browser-state";
import { fuzzy, modelLabel, routeOf } from "../session.ts";
import type { ModelInfo, ModelRole } from "../protocol.ts";

/** A sidebar scope. */
export interface HubEntry extends HubSidebarEntry {
  readonly kind: "roles" | "all" | "provider" | "separator";
  readonly providerId?: string;
}

/** What the hub does with a choice. */
export interface HubCallbacks {
  /** A model chosen (`asDefault`: Alt+Enter). */
  onModel(id: string, asDefault: boolean): void;
  /** A role chosen: its model and effort for this chat. */
  onRole(role: ModelRole): void;
  onClose(): void;
}

/** Rows above the list window inside the body (the status row). */
const STATUS_ROWS = 1;
/** omp's model list: search row and blank above, blank and two detail rows under. */
const BROWSER_CHROME = 5;

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "ChatGPT",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  ollama: "Ollama",
  groq: "Groq",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  openai: "OpenAI API",
  gemini: "Gemini API",
  xai: "xAI API",
};

export function providerLabel(m: Pick<ModelInfo, "provider" | "providerName">): string {
  return m.providerName ?? PROVIDER_NAMES[m.provider] ?? m.provider.charAt(0).toUpperCase() + m.provider.slice(1);
}

/** `200k`, `1M`: omp's context cell. */
export function contextLabel(n: number | null | undefined): string | undefined {
  if (!n) return undefined;
  if (n >= 1_000_000) return `${Number.isInteger(n / 1_000_000) ? n / 1_000_000 : (n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}k`;
}

/** The price cell: `$3/$15` per million tokens in and out, `subscription`, or blank when unknown. */
export function priceLabel(m: ModelInfo): string {
  if (routeOf(m) === "subscription") return "subscription";
  const c = m.catalog_v1;
  if (c?.inputPerMTok === undefined) return "";
  const usd = (v: number) => (v === 0 ? "$0" : v < 1 ? `$${v.toFixed(2).replace(/0$/, "")}` : `$${Number.isInteger(v) ? v : v.toFixed(1)}`);
  return `${usd(c.inputPerMTok)}/${c.outputPerMTok === undefined ? "?" : usd(c.outputPerMTok)}`;
}

/** The hub's state: the sidebar scope, the focused pane, the query, the list and roles selections. */
export class ModelHubState {
  readonly version = signal(0);
  readonly entries: HubEntry[];
  activeId: string;
  focus: "scope" | "list" = "list";
  query = "";
  index = 0;
  start = 0;
  roleIndex = 0;
  #sidebarScroll = 0;

  constructor(
    readonly models: readonly ModelInfo[],
    readonly roles: readonly ModelRole[],
    readonly current: string | null,
    readonly defaultModel: string | null,
    readonly temporary: boolean,
    readonly terminalRows: () => number,
    readonly callbacks: HubCallbacks,
  ) {
    const providers = new Map<string, { label: string; count: number }>();
    for (const m of models) {
      const p = providers.get(m.provider) ?? { label: providerLabel(m), count: 0 };
      p.count++;
      providers.set(m.provider, p);
    }
    this.entries = [
      ...(temporary ? [] : [{ id: "roles", kind: "roles" as const, label: "Roles", annotation: String(roles.length) }]),
      { id: "all", kind: "all", label: "All models", annotation: String(models.length) },
      { id: "sep", kind: "separator", label: "" },
      ...[...providers.entries()].map(([id, p]) => ({ id: `p:${id}`, kind: "provider" as const, label: p.label, annotation: String(p.count), providerId: id })),
    ];
    this.activeId = "all";
    const at = this.visible().findIndex((m) => m.id === current);
    if (at >= 0) this.index = at;
  }

  #touch(): void {
    this.version.set(this.version.peek() + 1);
  }

  activeEntry(): HubEntry {
    return this.entries.find((e) => e.id === this.activeId) ?? this.entries[0]!;
  }

  rolesView(): boolean {
    return this.activeEntry().kind === "roles";
  }

  /** Rows between the title row and the footer divider (omp's: the terminal less the frame, at least 10). */
  contentRows(): number {
    return Math.max(10, this.terminalRows() - 4);
  }

  /** List rows the model browser shows. */
  listRows(): number {
    return Math.max(3, this.contentRows() - STATUS_ROWS - BROWSER_CHROME);
  }

  /** The models in scope that match the query, current and default first within their provider order. */
  visible(): ModelInfo[] {
    const entry = this.activeEntry();
    const scoped = entry.kind === "provider" ? this.models.filter((m) => m.provider === entry.providerId) : [...this.models];
    const q = this.query.trim().toLowerCase();
    if (!q) return scoped;
    const text = (m: ModelInfo) => `${m.id} ${m.displayName ?? ""} ${providerLabel(m)}`.toLowerCase();
    return [...scoped.filter((m) => text(m).includes(q)), ...scoped.filter((m) => !text(m).includes(q) && fuzzy(q, text(m)))];
  }

  sidebarScroll(): number {
    const rows = this.contentRows();
    const at = this.entries.findIndex((e) => e.id === this.activeId);
    if (at < this.#sidebarScroll) this.#sidebarScroll = at;
    if (at >= this.#sidebarScroll + rows) this.#sidebarScroll = at - rows + 1;
    return Math.max(0, Math.min(this.#sidebarScroll, Math.max(0, this.entries.length - rows)));
  }

  /** The scope after `by` steps, skipping separators. */
  #moveScope(by: number): void {
    const items = this.entries.filter((e) => e.kind !== "separator");
    const at = items.findIndex((e) => e.id === this.activeId);
    const next = items[Math.max(0, Math.min(items.length - 1, at + by))]!;
    if (next.id === this.activeId) return;
    this.activeId = next.id;
    this.index = 0;
    this.start = 0;
    this.roleIndex = 0;
  }

  #moveList(by: number): void {
    if (this.rolesView()) {
      this.roleIndex = Math.max(0, Math.min(this.roles.length - 1, this.roleIndex + by));
      return;
    }
    const n = this.visible().length;
    if (n === 0) return;
    this.index = Math.max(0, Math.min(n - 1, this.index + by));
  }

  /** The list window, keeping the selection in view. */
  #window(total: number): { start: number; end: number } {
    const rows = this.listRows();
    if (this.index < this.start) this.start = this.index;
    if (this.index >= this.start + rows) this.start = this.index - rows + 1;
    this.start = Math.max(0, Math.min(this.start, Math.max(0, total - rows)));
    return { start: this.start, end: Math.min(total, this.start + rows) };
  }

  #rolesHolding(id: string): ModelRole[] {
    return this.roles.filter((r) => r.model === id);
  }

  /** omp's browser view of the models in scope. */
  view(): ModelBrowserView {
    const list = this.visible();
    const { start, end } = this.#window(list.length);
    const entry = this.activeEntry();
    const rows: ModelRowView[] = list.slice(start, end).map((m) => ({
      selector: m.id,
      provider: m.provider,
      id: modelLabel(m.id, m),
      current: m.id === this.current,
      ...(contextLabel(m.contextWindow ?? m.catalog_v1?.contextWindow) ? { ctx: contextLabel(m.contextWindow ?? m.catalog_v1?.contextWindow) } : {}),
      cost: priceLabel(m),
      perf: { tps: "", full: "" },
    }));
    const sel = list[this.index];
    const facts = sel
      ? [
          sel.id,
          ...(contextLabel(sel.contextWindow ?? sel.catalog_v1?.contextWindow) ? [`${contextLabel(sel.contextWindow ?? sel.catalog_v1?.contextWindow)} context`] : []),
          routeOf(sel) === "subscription" ? "subscription" : priceLabel(sel) ? `${priceLabel(sel)} per 1M in/out` : "price not listed",
          ...((sel.thinkingLevels ?? []).length ? [`effort ${sel.thinkingLevels![0]}–${sel.thinkingLevels!.at(-1)}`] : []),
          ...(sel.inputModalities?.includes("image") ? ["vision"] : []),
        ]
      : [];
    return {
      query: this.query,
      cursor: this.query.length,
      focused: this.focus === "list",
      showProvider: entry.kind !== "provider",
      rows,
      total: list.length,
      start,
      maxVisible: this.listRows(),
      selected: this.index,
      hovered: null,
      empty: this.query ? "  No models match" : "  No models here",
      detail: sel
        ? {
            facts,
            current: sel.id === this.current,
            roles: [
              ...(sel.id === this.defaultModel ? [{ label: "default", color: "success", auto: false, level: "inherit" }] : []),
              ...this.#rolesHolding(sel.id).map((r) => ({ label: r.name, color: "accent", auto: false, level: r.thinking ?? "inherit" })),
            ],
          }
        : undefined,
    };
  }

  handleKey(k: KeyEvent): boolean {
    if (k.kind === "release") return false;
    const list = this.focus === "list";
    switch (k.id) {
      case "escape":
      case "ctrl+c":
        if (this.query && k.id === "escape") this.query = "";
        else this.callbacks.onClose();
        break;
      case "up":
      case "down":
        if (list) this.#moveList(k.id === "down" ? 1 : -1);
        else this.#moveScope(k.id === "down" ? 1 : -1);
        break;
      case "pageUp":
      case "pageDown":
        if (list) this.#moveList((k.id === "pageDown" ? 1 : -1) * this.listRows());
        else this.#moveScope(k.id === "pageDown" ? 5 : -5);
        break;
      case "home":
        if (list) this.#moveList(-1e6);
        break;
      case "end":
        if (list) this.#moveList(1e6);
        break;
      case "left":
        this.focus = "scope";
        break;
      case "right":
        this.focus = "list";
        break;
      case "tab":
      case "shift+tab":
        this.focus = this.focus === "list" ? "scope" : "list";
        break;
      case "enter":
      case "alt+enter":
        if (!list) {
          this.focus = "list";
          break;
        }
        this.#activate(k.id === "alt+enter");
        return true;
      case "backspace":
        this.query = this.query.slice(0, -1);
        this.index = 0;
        break;
      default:
        if (!k.text || /(?:^|\+)(?:ctrl|alt|super)\+/.test(k.id)) return false;
        // Typing searches every model from the Roles view, as omp's hub does.
        if (this.rolesView()) this.activeId = "all";
        this.query += k.text;
        this.index = 0;
        this.focus = "list";
    }
    this.#touch();
    return true;
  }

  #activate(asDefault: boolean): void {
    if (this.rolesView()) {
      const role = this.roles[this.roleIndex];
      if (role) this.callbacks.onRole(role);
      return;
    }
    const m = this.visible()[this.index];
    if (m) this.callbacks.onModel(m.id, asDefault && !this.temporary);
  }
}

// ---------- the look ----------

export type ApolloHubTerm = { readonly look: "apollo.model-hub"; readonly hub: ModelHubState };

function sidebarStyle(theme: Theme, entry: HubEntry) {
  const symbol = (key: string): string => theme.symbols.symbol(key);
  const icon = entry.kind === "roles" ? symbol("icon.extensionSkill") : entry.kind === "all" ? symbol("icon.model") : symbol("status.enabled");
  return {
    icon: theme.style(entry.kind === "provider" ? "success" : "accent", icon),
    annotation: theme.style("dim", entry.annotation ?? ""),
    muted: false,
    hovered: false,
  };
}

function statusRow(theme: Theme, hub: ModelHubState, width: number): string {
  const entry = hub.activeEntry();
  const n = hub.visible().length;
  const text =
    entry.kind === "roles"
      ? "Model roles — Enter uses a role's model and effort in this chat"
      : entry.kind === "provider"
        ? `${entry.label} · ${hub.query ? `${n} of ${entry.annotation}` : entry.annotation} models`
        : hub.query
          ? `${n} of ${hub.models.length} models match`
          : hub.temporary
            ? "Model for this chat only"
            : "All available models";
  return truncate(theme.style("muted", ` ${text}`), width, theme.symbols.ellipsis);
}

/** The Roles view: each role's dot, name, model and effort (omp's rows, without fallbacks and the cycle line). */
function rolesView(theme: Theme, hub: ModelHubState, width: number, rows: number): string[] {
  const symbol = (key: string): string => theme.symbols.symbol(key);
  const tagWidth = Math.max(0, ...hub.roles.map((r) => visibleWidth(r.name)));
  const lines: string[] = [""];
  if (hub.roles.length === 0) lines.push(theme.style("muted", "   No roles yet. Add them in Apollo's Settings."));
  hub.roles.forEach((role, i) => {
    const selected = i === hub.roleIndex;
    const cursor = selected && hub.focus === "list" ? theme.style("accent", symbol("nav.cursor")) : " ";
    const m = hub.models.find((x) => x.id === role.model);
    const dot = role.model ? theme.style("accent", symbol("status.enabled")) : theme.style("dim", symbol("status.shadowed"));
    const tag = role.model ? theme.style(selected ? "accent strong" : "text", role.name.padEnd(tagWidth)) : theme.style("dim", role.name.padEnd(tagWidth));
    const value = role.model
      ? `${theme.style("dim", `${m ? providerLabel(m) : role.model.split("/")[0]}/`)}${selected ? theme.style("accent", modelLabel(role.model, m)) : modelLabel(role.model, m)}`
      : theme.style("dim", "—");
    const right = role.thinking ? theme.style("dim", role.thinking) : "";
    const inUse = role.model === hub.current ? ` ${theme.style("success", symbol("status.enabled"))}` : "";
    let line = ` ${cursor} ${dot} ${tag}  ${value}${inUse}`;
    if (right && visibleWidth(line) + visibleWidth(right) + 2 <= width) line += `${" ".repeat(width - visibleWidth(line) - visibleWidth(right) - 1)}${right}`;
    lines.push(truncate(line, width, theme.symbols.ellipsis));
  });
  while (lines.length < rows) lines.push("");
  return lines.slice(0, rows);
}

function bodyRows(theme: Theme, hub: ModelHubState, width: number, rows: number): string[] {
  const lines = [statusRow(theme, hub, width)];
  if (hub.rolesView()) lines.push(...rolesView(theme, hub, width, rows - 1));
  else lines.push(...modelBrowserRows(theme, hub.view(), width));
  while (lines.length < rows) lines.push("");
  return lines.slice(0, rows);
}

function footerHint(theme: Theme, hub: ModelHubState): string {
  const enter = keyLabel(theme, "enter");
  const cancel = bindingGlyph("tui.select.cancel", "escape", theme);
  const upDown = selectNavGlyphs(theme);
  const left = keyLabel(theme, "left");
  const enterRight = keyLabels(theme, ["enter", "right"]);
  if (hub.focus === "scope") return `${enterRight} ${hub.rolesView() ? "roles" : "models"} · ${upDown} providers · type to search · ${cancel} close`;
  if (hub.rolesView()) return `${enter} use this role · ${upDown} roles · ${left} providers · type to search · ${cancel} close`;
  const asDefault = hub.temporary ? "" : ` · ${keyLabel(theme, "alt+enter")} also default`;
  return `${enter} use in this chat${asDefault} · ${upDown} models · ${left} providers · type to search · ${cancel} ${hub.query ? "clear" : "close"}`;
}

function paintHub(node: UiNode, cx: PaintContext): Block {
  const theme = cx.theme;
  const width = cx.width;
  const term = (node.props() as { term?: ApolloHubTerm }).term;
  if (!term || width < 20) return { rows: [] };
  const hub = term.hub;
  hub.version();
  const rows = hub.contentRows();
  const { sidebar, body } = hubGeometry(width, hub.entries);
  const side = hubSidebarRows(theme, hub.entries, sidebar, rows, { activeId: hub.activeId, focused: hub.focus === "scope", scroll: hub.sidebarScroll() }, (entry) => sidebarStyle(theme, entry));
  const pane = bodyRows(theme, hub, body, rows);
  const footer = truncate(theme.style("dim", footerHint(theme, hub)), width - 4, theme.symbols.ellipsis);
  const out = hubFrameRows(theme, width, hub.temporary ? "Model for this chat" : "Models", side, pane, footer, sidebar);
  return { rows: out, hits: [{ row: 0, col: 0, width, height: out.length, node }] };
}

definePickerLook("apollo.model-hub", paintHub);

/** The picker node the shell's layer shows (fullscreen, as omp's hub). */
export function ModelHub(props: { readonly hub: ModelHubState }): JSXNode {
  const term: ApolloHubTerm = { look: "apollo.model-hub", hub: props.hub };
  return (
    <picker
      title={props.hub.temporary ? "Model for this chat" : "Models"}
      noun="models"
      size="lg"
      items={[]}
      term={term}
      onKey={(k: KeyEvent) => props.hub.handleKey(k)}
    />
  );
}
