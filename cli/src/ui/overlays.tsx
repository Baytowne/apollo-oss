/** @jsxImportSource @oh-my-pi/pi-tui */
// Overlays in the shell's layer: pickers (pi-tui's `picker` sheet: search, groups, fact columns, a preview pane),
// omp's `prefs` settings window, and framed sheets. Each opens with focus and gives it back when it closes.
import { computed, type JSXNode, type KeyEvent, type Signal, signal, untrack, type UiNode } from "@oh-my-pi/pi-tui";
import type { TspPickerAction, TspPickerGroup, TspPickerItem, TspPrefsRow, TspPrefsSection } from "@oh-my-pi/pi-wire";
import type { App } from "./app.tsx";
import { COMPOSER_SHAPES, type ToolDensity } from "./settings.ts";
import { currentThemeName, endPreview, previewTheme, setTheme, themeIsAuto, themeNames } from "./theme.ts";
import { errorText, fuzzy, modelLabel, routeOf } from "../session.ts";
import { importOmpKeybindings, keyLabel, OMP_KEYBINDINGS } from "../keys.ts";
import type { Item, ModelInfo, Thread, ThinkingLevel, UsageStatus_v1 } from "../protocol.ts";
import { existsSync } from "node:fs";
import { ModelHub, ModelHubState } from "./model-hub.tsx";
import { SessionPicker, SessionPickerState } from "./sessions.tsx";

/** A picker's live state. */
interface PickerState {
  readonly title: string;
  readonly noun: string;
  readonly items: () => TspPickerItem[];
  readonly query: Signal<string>;
  readonly selected: Signal<string | null>;
  readonly current?: readonly string[];
  readonly actions?: readonly TspPickerAction[];
  readonly groups?: (items: readonly TspPickerItem[]) => (string | TspPickerGroup)[];
  readonly tabs?: readonly { id: string; label: string }[];
  readonly tab?: Signal<string>;
  readonly columns?: readonly { id: string; head?: string; format?: "text" | "num" | "price" | "dim"; priority?: number }[];
  readonly confirm: Signal<{ text: string; id: string } | null>;
  readonly preview?: (id: string) => JSXNode;
  activate(id: string, alt: boolean): void | Promise<void>;
  onKey?(k: KeyEvent, selected: string | null): boolean;
  onConfirm?(id: string): void | Promise<void>;
  onClose?(): void;
  /** The highlighted row moved (a live preview). */
  onSelectItem?(id: string): void;
  /** Terminal look facts of the sheet (pi-tui's `PickerTerm`: label column width, hint, notes). */
  readonly term?: () => Record<string, unknown>;
}

const labelText = (i: TspPickerItem) => `${typeof i.label === "string" ? i.label : i.label.map((x) => x.t).join("")} ${typeof i.detail === "string" ? i.detail : (i.detail ?? []).map((x) => x.t).join("")} ${i.id}`.toLowerCase();

function filtered(p: PickerState): TspPickerItem[] {
  const q = p.query().trim().toLowerCase();
  const items = p.items();
  if (!q) return items;
  const exact = items.filter((i) => labelText(i).includes(q));
  const loose = items.filter((i) => !exact.includes(i) && fuzzy(q, labelText(i)));
  return [...exact, ...loose];
}

const plainKey = (k: KeyEvent) => k.text && !/(?:^|\+)(?:ctrl|alt|super)\+/.test(k.id);

/** The sheet's tab row (pi-tui's default sheet draws no tabs): the open tab in the accent, Tab to switch. */
function tabStrip(tabs: readonly { id: string; label: string }[], open: string): { t: string; s?: string }[] {
  const spans: { t: string; s?: string }[] = [];
  tabs.forEach((tab, i) => {
    if (i > 0) spans.push({ t: "  │  ", s: "dim" });
    spans.push(tab.id === open ? { t: tab.label, s: "accent strong" } : { t: tab.label, s: "muted" });
  });
  spans.push({ t: "     Tab switches", s: "dim" });
  return spans;
}

/** Open a picker sheet over the screen. */
export function openPicker(app: App, p: PickerState): () => void {
  const order = computed(() => {
    const list = filtered(p);
    return p.groups && !p.query() ? p.groups(list) : list.map((i) => i.id);
  });
  const handle = app.shell.overlays.show(
    () => (
      <picker
        title={p.title}
        noun={p.noun}
        size="lg"
        items={p.items}
        query={p.query}
        selected={p.selected}
        current={p.current}
        order={order}
        total={() => p.items().length}
        actions={p.actions}
        columns={p.columns}
        tabs={p.tabs}
        tab={p.tab}
        preview={p.preview ? "side" : "none"}
        term={() => ({ ...(p.tabs && p.tab ? { head: [tabStrip(p.tabs, p.tab())] } : {}), ...(p.term?.() ?? {}) })}
        confirm={() => {
          const c = p.confirm();
          return c ? { text: c.text, act: "confirm", label: "Delete" } : null;
        }}
        empty={`No ${p.noun} match`}
        onSelect={(id: string) => {
          p.selected.set(id);
          p.onSelectItem?.(id);
        }}
        onActivate={(id: string) => void Promise.resolve(p.activate(id, false)).catch((e) => app.toast(errorText(e), "error"))}
        onAction={(act: string) => {
          const sel = p.selected();
          if (act === "close") close();
          else if (act === "default" && sel) void Promise.resolve(p.activate(sel, true)).catch((e) => app.toast(errorText(e), "error"));
          else if (act === "choose" && sel) void Promise.resolve(p.activate(sel, false)).catch((e) => app.toast(errorText(e), "error"));
        }}
        onKey={(k: KeyEvent) => {
          if (k.kind === "release") return false;
          const conf = p.confirm();
          if (conf) {
            if (k.id === "y" || k.id === "enter") {
              p.confirm.set(null);
              void Promise.resolve(p.onConfirm?.(conf.id)).catch((e) => app.toast(errorText(e), "error"));
            } else if (k.id === "n" || k.id === "escape") p.confirm.set(null);
            return true;
          }
          if (k.id === "escape" || k.id === "ctrl+c") { close(); return true; }
          const sel = p.selected();
          if (k.id === "alt+enter" && sel) { void Promise.resolve(p.activate(sel, true)).catch((e) => app.toast(errorText(e), "error")); return true; }
          if (p.tabs && p.tab && (k.id === "tab" || k.id === "shift+tab")) {
            const at = p.tabs.findIndex((t) => t.id === p.tab!());
            const next = p.tabs[(at + (k.id === "tab" ? 1 : p.tabs.length - 1)) % p.tabs.length]!;
            p.tab.set(next.id);
            p.selected.set(filtered(p)[0]?.id ?? null);
            return true;
          }
          if (p.onKey?.(k, sel)) return true;
          if (k.id === "backspace") {
            p.query.set(p.query().slice(0, -1));
            p.selected.set(filtered(p)[0]?.id ?? null);
            return true;
          }
          if (plainKey(k)) {
            p.query.set(p.query() + k.text);
            p.selected.set(filtered(p)[0]?.id ?? null);
            return true;
          }
          return false;
        }}
      >
        {() => {
          const sel = p.selected();
          return sel && p.preview ? p.preview(sel) : null;
        }}
      </picker>
    ),
    { onClose: () => p.onClose?.() },
  );
  function close() {
    handle.close();
  }
  return close;
}

/** A simple list picker: Enter runs `activate` with the row's id and closes. */
export function pickList(app: App, o: { title: string; noun: string; items: TspPickerItem[]; current?: string[]; selected?: string; activate: (id: string) => void | Promise<void> }): void {
  const close = openPicker(
    app,
    mkState({
      title: o.title,
      noun: o.noun,
      items: signal(o.items),
      ...(o.current ? { current: o.current } : {}),
      ...(o.selected ? { selected: o.selected } : {}),
      activate: async (id) => {
        close();
        await o.activate(id);
      },
    }),
  );
}

function mkState(init: Omit<PickerState, "query" | "selected" | "confirm"> & { query?: string; selected?: string | null }): PickerState {
  return { ...init, query: signal(init.query ?? ""), selected: signal(init.selected ?? untrack(init.items)[0]?.id ?? null), confirm: signal(null) };
}

// ---------- model hub ----------

const fmtCtx = (n: number | undefined) => (n ? (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : `${Math.round(n / 1000)}K`) : "");

/** The model hub (Alt+M) or this chat's model picker (Alt+P): omp's /models hub over Apollo's catalog and roles. */
export function openModelHub(app: App, temporary: boolean): void {
  const s = app.session();
  if (!s) return app.toast("The engine is still starting.", "warning");
  const models = s.models();
  if (!models.length) return app.toast(s.auth && !s.account() ? "No models yet: /login signs in with Bay ID." : "No models yet. Add a provider in Apollo's Settings.", "warning");
  const label = (id: string) => modelLabel(id, models.find((m) => m.id === id));
  const hub = new ModelHubState(models, s.settings()?.modelRoles_v1 ?? [], s.currentModel(), s.defaultModel(), temporary, () => app.shell.size().rows, {
    onClose: () => handle.close(),
    onModel: (id, asDefault) => {
      handle.close();
      void s.setModel(id, { asDefault }).then(
        () => app.toast(`Model: ${label(id)}${asDefault ? " · now the default" : ""}`),
        (e) => app.toast(errorText(e), "error"),
      );
    },
    onRole: (role) => {
      handle.close();
      if (!role.model) return app.toast("That role has no model.", "warning");
      void (async () => {
        await s.setModel(role.model!);
        if (role.thinking) await s.setEffort(role.thinking);
        app.toast(`Model: ${label(role.model!)} (${role.name})`);
      })().catch((e) => app.toast(errorText(e), "error"));
    },
  });
  const handle = app.shell.overlays.show(() => <ModelHub hub={hub} />);
}

// ---------- chats ----------

const ago = (iso: string) => {
  const ms = Date.now() - Date.parse(iso);
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
};

/** The chat picker of /resume and /switch: omp's session picker, pinned first, a preview pane, Alt+K pins, Delete asks. */
export function openSessions(app: App, mode: "resume" | "switch"): void {
  const s = app.session();
  if (!s) return app.toast("The engine is still starting.", "warning");
  const km = app.opts.keymap;
  const previews = new Map<string, Signal<Item[] | null | undefined>>();
  const state = new SessionPickerState(() => s.threadList(), s.thread()?.id ?? null, mode === "switch" ? "Switch chat (all projects)" : "Resume a chat (all projects)", () => app.shell.size().rows, {
    close: () => handle.close(),
    open: (id) => {
      handle.close();
      if (id !== s.thread()?.id) void s.openThread(id).catch((e) => app.toast(errorText(e), "error"));
    },
    pin: (id, on) => void s.setPinned(id, on).catch((e) => app.toast(errorText(e), "error")),
    remove: (id) => void s.deleteThread(id).catch((e) => app.toast(errorText(e), "error")),
    items: (id) => {
      let slot = previews.get(id);
      if (!slot) {
        const target = signal<Item[] | null | undefined>(undefined);
        slot = target;
        previews.set(id, target);
        void s.rpc.call("thread/get", { threadId: id, turnLimit_v1: 3 }).then((snap) => target.set(snap.items), () => target.set(null));
      }
      return slot;
    },
    keys: { pin: km.keysFor("app.session.pin"), unpin: km.keysFor("app.session.unpin"), remove: km.keysFor("app.session.delete"), matches: (k, a) => km.matches(k, a) },
  });
  const handle = app.shell.overlays.show(() => <SessionPicker state={state} />);
}

// ---------- history ----------

export function openHistory(app: App): void {
  const s = app.session();
  const seen = new Set<string>();
  const list = [...(s?.history ?? [])].reverse().filter((h) => (seen.has(h) ? false : (seen.add(h), true)));
  if (!list.length) return app.toast("No prompt history yet.");
  const close = openPicker(
    app,
    mkState({
      title: "Prompt history",
      noun: "prompts",
      items: signal(list.map((h, i) => ({ id: String(i), label: h.replace(/\s+/g, " ").slice(0, 200) }))),
      query: app.composer.text.peek(),
      activate: (id) => {
        close();
        app.composer.setText(list[Number(id)] ?? "");
      },
    }),
  );
}

// ---------- turns (for /branch) ----------

export function pickTurn(app: App, onPick: (turnId: string) => void | Promise<void>): void {
  const s = app.session();
  const v = s?.view();
  if (!s || !v) return app.toast("No chat yet.");
  const prompts = v.items.filter((i) => i.kind === "user_message" && !i.steered);
  if (!prompts.length) return app.toast("Nothing to branch from yet.");
  const close = openPicker(
    app,
    mkState({
      title: "Branch from a message",
      noun: "messages",
      items: signal(prompts.reverse().map((i) => ({ id: i.turnId, label: (i as { text: string }).text.replace(/\s+/g, " ").slice(0, 160), detail: ago(i.createdAt) }))),
      activate: async (id) => {
        close();
        await onPick(id);
      },
    }),
  );
}

// ---------- sheets ----------

/** A framed sheet over the screen; any key that is not a scroll closes it. */
export function openSheet(app: App, head: string, body: () => JSXNode, opts: { size?: "sm" | "md" | "lg" | "full" } = {}): () => void {
  const handle = app.shell.overlays.show(() => (
    <overlay head={head} anchor="center" size={opts.size ?? "lg"} onKey={(k: KeyEvent) => {
      if (k.kind === "release") return false;
      handle.close();
      return true;
    }}>
      {body()}
    </overlay>
  ));
  return () => handle.close();
}

export function openHotkeys(app: App): void {
  const rows = app.opts.keymap.rows();
  const group = (pred: (id: string) => boolean, title: string) => (
    <section head={title} role="omp.hotkeys.group">
      <table
        role="omp.hotkeys.table"
        cols={[{ id: "keys", head: "Key" }, { id: "action", head: "Action", grow: 1 }, { id: "id", head: "Id" }]}
        rows={rows.filter((r) => pred(r.id)).map((r, i) => ({ id: String(i), cells: { keys: [{ t: r.keys, s: r.keys === "(unbound)" ? "dim" : "accent" }], action: r.description, id: [{ t: r.id, s: "dim" }] } }))}
      />
    </section>
  );
  openSheet(app, "Hotkeys · keybindings.yml in your Apollo home remaps them (omp's format) · any key closes", () => (
    <col gap="md">
      {group((id) => id.startsWith("app."), "App")}
      {group((id) => id.startsWith("tui."), "Editing")}
    </col>
  ), { size: "full" });
}

export function openHelp(app: App, markdown: string): void {
  openSheet(app, "Help · any key closes", () => <md text={markdown} />, { size: "full" });
}

export function openMarkdownSheet(app: App, head: string, markdown: string): void {
  openSheet(app, `${head} · any key closes`, () => <md text={markdown} />, { size: "lg" });
}

/** /context: the window as a meter, then what fills it. */
export function openContext(app: App): void {
  const s = app.session();
  if (!s?.thread()) return app.toast("No chat yet.");
  const ctx = s.contextInfo();
  const t = s.thread()!;
  const u = t.usage;
  const value = ctx.percent === null ? null : ctx.percent / 100;
  openSheet(app, "Context · any key closes", () => (
    <col gap="md">
      <text spans={[{ t: modelLabel(t.model, s.modelInfo()), s: "accent strong" }, { t: ctx.window ? `  ·  ${fmtCtx(ctx.window)} window` : "", s: "muted" }]} />
      <meter value={value} style="bar" size="lg" label={ctx.percent === null ? "not reported yet" : `${ctx.percent.toFixed(0)}%`} total={ctx.window ? fmtCtx(ctx.window) : undefined} thresholds={{ warn: 0.7, bad: 0.9 }} />
      <kv items={[
        { k: "Last request", v: ctx.tokens ? `${ctx.tokens.toLocaleString()} tokens in` : "—" },
        { k: "Output", v: u ? `${u.outputTokens.toLocaleString()} tokens` : "—" },
        { k: "Cached", v: u ? `${u.cacheReadTokens.toLocaleString()} tokens` : "—" },
        { k: "History", v: t.summary ? "older turns summarized (compacted)" : "full" },
      ]} />
      <text spans={[{ t: "/compact summarizes older history to free the window.", s: "dim" }]} />
    </col>
  ));
}

/** /usage: the core's live provider quota windows (`usage/status`). */
export async function openUsage(app: App): Promise<void> {
  const s = app.session();
  if (!s) return app.toast("The engine is still starting.", "warning");
  let status: UsageStatus_v1;
  try {
    status = await s.rpc.call("usage/status", { refresh: true });
  } catch (e) {
    return app.toast(`This core does not report usage: ${errorText(e)}`, "warning");
  }
  const lines = usageMarkdown(status);
  openMarkdownSheet(app, "Usage", lines);
}

/** The usage report as Markdown: each provider's quota windows, saved resets and balance, then recent limits and spend. */
export function usageMarkdown(status: UsageStatus_v1): string {
  const out: string[] = [];
  if (!status.providers.length) out.push("The core reported no provider quotas.");
  const bar = (f: number) => `${"█".repeat(Math.round(Math.min(1, f) * 10))}${"░".repeat(10 - Math.round(Math.min(1, f) * 10))}`;
  for (const p of status.providers) {
    out.push(`**${p.provider}**${p.plan ? ` · ${p.plan}` : ""}`);
    for (const w of p.windows) {
      const reset = w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : "";
      out.push(`- ${w.label}: \`${bar(w.usedFraction)}\` ${Math.round(w.usedFraction * 100)}%${w.status === "exhausted" ? " · **exhausted**" : ""}${reset}`);
    }
    for (const r of p.resets) out.push(`- saved reset: ${r.label} (${r.usable} usable)`);
    if (p.balance) out.push(`- balance: ${p.balance.label}`);
    if (p.error) out.push(`- ${p.error}`);
    out.push("");
  }
  if (status.limits.length) {
    out.push("**Recent limits**");
    for (const l of status.limits.slice(0, 8)) out.push(`- ${l.provider} · ${l.kind}: ${l.message}${l.resetsAt ? ` · resets ${new Date(l.resetsAt).toLocaleString()}` : ""}`);
    out.push("");
  }
  const week = status.spend.filter((s) => s.window === "7d");
  if (week.length) {
    out.push("**Last 7 days**");
    for (const s of week) out.push(`- ${s.provider}: ${s.modelCalls} calls · ${s.inputTokens.toLocaleString()} in · ${s.outputTokens.toLocaleString()} out${s.costUsd ? ` · ${s.costUsd.toFixed(2)} reported` : ""}`);
  }
  return out.join("\n");
}

/** /agents and Alt+A: the chat's subagents with their state; Enter opens one's own chat. */
export async function openAgents(app: App): Promise<void> {
  const s = app.session();
  const t = s?.thread();
  if (!s || !t) return app.toast("No chat yet.");
  let threads: Thread[] = [];
  try {
    threads = (await s.rpc.call("subagents/list", { threadId: t.id })).threads;
  } catch {
    threads = s.store.childrenOf(t.id);
  }
  if (!threads.length) return app.toast("This chat has no agents.");
  const close = openPicker(
    app,
    mkState({
      title: "Agents",
      noun: "agents",
      items: signal(
        threads.map((a) => ({
          id: a.id,
          label: a.title || "Agent",
          detail: [a.role ?? "agent", modelLabel(a.model, s.models().find((m) => m.id === a.model)), a.task_v1?.requestsUsed !== undefined ? `${a.task_v1.requestsUsed} req` : "", ago(a.updatedAt)].filter(Boolean).join(" · "),
          dot: a.status === "running" ? ("info" as const) : a.status === "error" ? ("error" as const) : a.status === "waiting_approval" ? ("warning" as const) : ("success" as const),
          ...(a.agentPaused ? { badges: [{ text: "paused", tone: "muted" as const }] } : {}),
        })),
      ),
      activate: async (id) => {
        close();
        await s.openThread(id);
        app.toast("Viewing the agent's chat · /switch goes back.");
      },
    }),
  );
}

/** /jobs: the chat's background command jobs (`command_jobs/list`); Delete stops the selected one. */
export async function openJobs(app: App): Promise<void> {
  const s = app.session();
  if (!s) return;
  const t = s.thread();
  let jobs: Awaited<ReturnType<typeof s.rpc.call<"command_jobs/list">>>["jobs"] = [];
  try {
    jobs = (await s.rpc.call("command_jobs/list", t ? { threadId: t.id } : {})).jobs;
  } catch (e) {
    return app.toast(`This core does not list jobs: ${errorText(e)}`, "warning");
  }
  if (!jobs.length) return app.toast("No background jobs.");
  const st = mkState({
    title: "Background jobs",
    noun: "jobs",
    items: signal(jobs.map((j) => ({ id: j.id, label: j.label, detail: `${j.status}${j.startedAt ? ` · ${ago(j.startedAt)}` : ""}`, dot: j.status === "running" ? ("info" as const) : j.status === "failed" ? ("error" as const) : ("muted" as const) }))),
    actions: [{ id: "close", label: "Close", keys: ["esc"], end: true }, { id: "stop", label: "Stop", keys: ["delete"], danger: true }],
    activate: () => {},
    onKey: (k, sel) => {
      if (!sel || (k.id !== "delete" && k.id !== "backspace")) return false;
      const job = jobs.find((j) => j.id === sel);
      if (!job) return true;
      void s.rpc.call("command_jobs/cancel", { threadId: job.threadId, jobId: job.id }).then(() => app.toast(`Stopping ${job.label}.`), (e) => app.toast(errorText(e), "error"));
      return true;
    },
  });
  openPicker(app, st);
}

/** /theme: Apollo's themes first, previewed as the selection moves. */
export async function openThemes(app: App): Promise<void> {
  const names = await themeNames();
  const before = currentThemeName();
  const selected = signal<string | null>(themeIsAuto() ? "auto" : before);
  const items = signal<TspPickerItem[]>([{ id: "auto", label: "auto", detail: "follow the terminal: apollo on dark, apollo-light on light" }, ...names.map((n) => ({ id: n, label: n, ...(n.startsWith("apollo") ? { badges: [{ text: "Apollo", tone: "accent" as const }] } : {}) }))]);
  let chosen = false;
  const st: PickerState = {
    title: "Theme",
    noun: "themes",
    items,
    query: signal(""),
    selected,
    confirm: signal(null),
    current: [themeIsAuto() ? "auto" : before],
    activate: async (id) => {
      chosen = true;
      close();
      const r = await setTheme(id);
      if (!r.success) return app.toast(`Theme ${id} did not load: ${r.error ?? "unknown error"}`, "error");
      app.saveSettings({ theme: id === "auto" ? undefined : id });
      app.toast(`Theme: ${id}`);
    },
    onClose: () => {
      if (!chosen) void endPreview();
    },
    onSelectItem: (id) => {
      if (id !== "auto") void previewTheme(id);
    },
  };
  const close = openPicker(app, st);
}

// ---------- settings ----------

/** /settings on omp's prefs window: the terminal client's own preferences. */
export function openSettings(app: App): void {
  const focus = signal<string | null>("theme");
  const editing = signal<{ row: string; option?: string } | null>(null);
  const sections = computed((): TspPrefsSection[] => {
    const c = app.settings();
    const s = app.session();
    const theme = themeIsAuto() ? "auto" : currentThemeName();
    const rows: TspPrefsRow[] = [
      { id: "theme", label: "Theme", hint: "apollo on dark terminals, apollo-light on light ones; your own in cli/themes", control: { k: "choice", value: theme, style: "menu", options: [{ value: "auto", label: "auto" }, { value: "apollo", label: "apollo" }, { value: "apollo-light", label: "apollo-light" }, { value: "apollo-mono", label: "apollo-mono" }, { value: "dark", label: "omp dark" }, { value: "light", label: "omp light" }] } },
      { id: "composerShape", label: "Composer shape", hint: "omp's prompt shapes", control: { k: "choice", value: c.composerShape, style: "menu", options: COMPOSER_SHAPES.map((v) => ({ value: v, label: v })) } },
      { id: "toolDensity", label: "Tool activity", hint: "detailed cards, one concise row per call, or hidden once done", control: { k: "choice", value: s?.toolMode() ?? c.toolDensity, style: "segmented", options: [{ value: "detailed", label: "detailed" }, { value: "concise", label: "concise" }, { value: "hidden", label: "hidden" }] } },
      { id: "showThinking", label: "Show thinking", control: { k: "switch", on: s?.showThinking() ?? c.showThinking } },
      { id: "reducedMotion", label: "Reduced motion", hint: "no logo sweep, shimmer or keyword glow", control: { k: "switch", on: c.reducedMotion } },
      { id: "updateCheck", label: "Check for updates", hint: "once a day when signed in", control: { k: "switch", on: c.updateCheck } },
      ...(existsSync(OMP_KEYBINDINGS) ? [{ id: "importKeys", label: "Import omp's keybindings", hint: OMP_KEYBINDINGS, control: { k: "action" as const, label: "Import", act: "importKeys" } }] : []),
    ];
    return [{ id: "terminal", title: "Terminal client", rows }];
  });
  const apply = (row: string, value: unknown) => {
    const s = app.session();
    if (row === "theme" && typeof value === "string") {
      void setTheme(value).then((r) => (r.success ? app.saveSettings({ theme: value === "auto" ? undefined : value }) : app.toast(r.error ?? "That theme did not load.", "error")));
    } else if (row === "composerShape" && typeof value === "string") {
      app.composer.shape.set(value);
      app.saveSettings({ composerShape: value });
    } else if (row === "toolDensity" && typeof value === "string") {
      s?.toolMode.set(value as ToolDensity);
      app.saveSettings({ toolDensity: value as ToolDensity });
    } else if (row === "showThinking") {
      s?.showThinking.set(value === true);
      app.saveSettings({ showThinking: value === true });
    } else if (row === "reducedMotion") app.saveSettings({ reducedMotion: value === true });
    else if (row === "updateCheck") app.saveSettings({ updateCheck: value === true });
  };
  const handle = app.shell.overlays.show(() => (
    <overlay head="Settings · Esc closes" anchor="center" size="lg">
      <prefs
        title="Settings"
        pages={[{ id: "terminal", label: "Terminal" }]}
        page="terminal"
        sections={sections}
        focus={focus}
        editing={editing}
        onSelect={(item: string) => {
          if (item.includes("=")) {
            const [row, option] = item.split("=") as [string, string];
            editing.set({ row, option });
          } else focus.set(item);
        }}
        onChange={(e: { item?: string; value?: unknown }) => {
          if (e.item) apply(e.item, e.value);
          editing.set(null);
        }}
        onActivate={(item: string) => {
          const row = sections().flatMap((sec) => sec.rows).find((r) => r.id === item);
          if (row?.control.k === "choice") editing.set({ row: item, option: row.control.value });
        }}
        onAction={(act: string, e: { value?: string }) => {
          if (act === "close") {
            if (editing()) editing.set(null);
            else handle.close();
          } else if (act === "importKeys") {
            try {
              const n = importOmpKeybindings(app.opts.home);
              app.toast(`Imported ${n} bindings from omp. Restart apollo to use them.`, "accent");
            } catch (err) {
              app.toast(errorText(err), "error");
            }
          }
          void e;
        }}
      />
    </overlay>
  ));
}

// ---------- confirm, secret ----------

export function confirm(app: App, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = app.shell.overlays.show(() => (
      <overlay head="Confirm" anchor="center" size="sm" onKey={(k: KeyEvent) => {
        if (k.kind === "release") return false;
        if (k.id === "y" || k.id === "shift+y" || k.id === "enter") { handle.close(); resolve(true); }
        else if (k.id === "n" || k.id === "escape" || k.id === "ctrl+c") { handle.close(); resolve(false); }
        return true;
      }}>
        <text text={text} wrap="word" />
        <text spans={[{ t: "y", s: "accent" }, { t: " yes · ", s: "dim" }, { t: "n", s: "accent" }, { t: " / Esc no", s: "dim" }]} />
      </overlay>
    ));
  });
}

export function askSecret(app: App, label: string): Promise<string | null> {
  return new Promise((resolve) => {
    const value = signal("");
    const handle = app.shell.overlays.show(() => (
      <overlay head={label} anchor="center" size="md" onKey={(k: KeyEvent) => {
        if (k.kind === "release") return false;
        if (k.id === "enter") { handle.close(); resolve(value()); }
        else if (k.id === "escape" || k.id === "ctrl+c") { handle.close(); resolve(null); }
        else if (k.id === "backspace") value.set(value().slice(0, -1));
        else if (plainKey(k)) value.set(value() + k.text);
        return true;
      }}>
        <text spans={() => [{ t: "•".repeat(value().length) || " ", s: "accent" }]} />
        <text spans={[{ t: "Enter saves · Esc cancels · kept in the OS credential store", s: "dim" }]} wrap="word" />
      </overlay>
    ));
  });
}

export function effortLevels(levels: readonly ThinkingLevel[]): string {
  return levels.join(", ");
}

export { keyLabel };
