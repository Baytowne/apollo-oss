/** @jsxImportSource @oh-my-pi/pi-tui */
// The interactive screen on omp's UI shell (ui/shell: transcript in `main`, the dock's slots, overlays in `layer`):
// the welcome card at the top of the transcript, one block per session entry, and in the dock the queued messages,
// the todo HUD, a waiting question, the working row (or a transient notice), the attachment chips, then the composer
// column (a waiting approval over the composer, whose top border carries the status line).
//
// The screen starts before the core is reachable: the card shows the engine starting, the composer takes typing,
// and `attach` wires the session in once it is up (and again after /connect).
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { batch, computed, createRoot, effect, type JSXNode, type KeyEvent, type PasteEvent, signal, type Signal, untrack, type UiNode } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { markdownLook, setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import "./looks.ts";
import { holdSettle, Shell, type TranscriptBlock } from "./omp/ui/shell";
import { setKeybindings } from "./omp/config/keybindings/keybindings";
import { Welcome, WelcomeModel, type WelcomeNotice } from "./omp/ui/welcome/welcome";
import { welcomeTip } from "./omp/ui/welcome/tips";
import { activeKeyStyle } from "./omp/ui/keys/hints";
import { WorkingRow } from "./omp/ui/dock/working";
import { QueueModel, QueuedMessages } from "./omp/ui/dock/queue";
import { TodoHud, TodoHudModel } from "./omp/ui/dock/todo";
import { ApprovalDialog, type ApprovalChoice } from "./omp/ui/overlays/panels/approval-dialog";
import { AskDialog, AskDialogModel } from "./omp/ui/overlays/panels/ask-dialog";
import { readImageHeaderDimensions } from "./omp/utils/image-resize";
import { Composer, type CompletionItem, type CompletionSet } from "./composer.tsx";
import { apolloStatusLine } from "./status.ts";
import { type BlockContext, EntryBlock } from "./blocks.tsx";
import { todoPhases } from "./tools.tsx";
import { now } from "./clock.ts";
import { type CliSettings, saveSettings } from "./settings.ts";
import { followTerminal } from "./theme.ts";
import type { Keymap } from "../keys.ts";
import { keyLabel } from "../keys.ts";
import { IMAGE_TYPES, errorText, type Entry, type Session } from "../session.ts";
import type { ApprovalRequestItem, QuestionRequestItem } from "../protocol.ts";
import { completions as commandCompletions, COMMANDS, copy as copyText, runCommand } from "../commands.ts";
import * as Overlays from "./overlays.tsx";

export interface AppOptions {
  readonly keymap: Keymap;
  readonly home: string;
  readonly version: string;
  readonly settings: CliSettings;
  onExit(): void;
  /** The clipboard: an image when it holds one, else its text. */
  readClipboard?(): Promise<{ text?: string | null; image?: { data: Uint8Array; mimeType: string } | null }>;
  /** Notes for the welcome card (keybinding warnings, the omp import offer). */
  readonly notes?: readonly string[];
}

/** What the card says while the screen waits for its core. */
export type BootState =
  | { readonly kind: "starting"; readonly label: string }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly message: string };

const TOAST_MS = 3200;

export class App {
  readonly shell = new Shell();
  readonly composer: Composer;
  readonly welcome: WelcomeModel;
  readonly session = signal<Session | null>(null);
  readonly boot = signal<BootState>({ kind: "starting", label: "Starting the engine…" });
  readonly notes = signal<readonly string[]>([]);
  readonly settings: Signal<CliSettings>;
  readonly toastText = signal<{ text: string; tone: string } | null>(null);
  /** Signed-in name of the install's account (local mode), when the card should show it. */
  readonly accountName = signal<string | null>(null);
  /** The install has an account sign-in (Bay ID) to offer. */
  readonly accountOffered = signal(false);
  readonly coreLabel = signal("");
  /** The owner sent something: the welcome card may retire into history. */
  readonly #started = signal(false);
  readonly #queue = new QueueModel();
  readonly #todo = new TodoHudModel();
  #toastTimer: ReturnType<typeof setTimeout> | undefined;
  #lastCtrlC = 0;
  #lastLeft = 0;
  #detach: (() => void) | undefined;
  #blocks = new Map<string, { block: TranscriptBlock; dispose: () => void }>();
  #order: string[] = [];
  #rolls = { nag: Math.random(), tip: Math.random() };
  #stopFollow: (() => void) | undefined;
  #customAnswer: ((text: string | undefined) => void) | null = null;
  /** /connect: attach another core (set by the screen's lifecycle). */
  connectHook?: (url: string) => Promise<void>;
  /** /update: check the release channel now. */
  updateHook?: () => Promise<void>;

  constructor(readonly opts: AppOptions) {
    this.settings = signal(opts.settings);
    this.notes.set(opts.notes ?? []);
    setKeybindings({
      keysFor: (a) => opts.keymap.keysFor(a) as never,
      matches: (k, a) => opts.keymap.matches(k, a),
      matchesId: (id, a) => opts.keymap.matches(id, a),
    });
    // Code blocks as framed cells (a hairline carrying the language), never literal ``` rows, while streaming too.
    setMarkdownLook({ ...markdownLook(), codeFrame: true });
    this.welcome = new WelcomeModel(opts.version, { intro: !opts.settings.reducedMotion });
    this.composer = new Composer({
      keymap: opts.keymap,
      onSubmit: (text) => void this.submit(text),
      onKey: (k) => this.onKey(k),
      onPaste: (p) => this.onPaste(p),
      complete: (text, cursor) => this.complete(text, cursor),
      history: () => this.session()?.history ?? [],
      placeholder: () => this.placeholder(),
      running: () => this.session()?.busy() ?? false,
      reduceMotion: () => this.settings().reducedMotion,
      faint: () => {
        const s = this.session();
        return !!s && ((s.pendingApproval() !== null) || (s.pendingQuestion() !== null && !this.#askFolded()));
      },
      border: () => {
        const s = this.session();
        if (!s) return undefined;
        if (s.currentMode() === "plan") return "thinkingHigh";
        // omp paints the composer in the session accent; Apollo's is the mark's gold, brightening to amber while a reply runs.
        return s.busy() ? "borderAccent" : "border";
      },
      commands: () => new Set(COMMANDS.map((c) => c.name)),
    });
    this.composer.shape.set(opts.settings.composerShape);
    this.#mountWelcome();
    this.#mountDock();
  }

  readonly #askFolded = signal(false);

  // ---------- lifecycle ----------

  async start(): Promise<void> {
    if (this.composer.field) this.shell.setHome(this.composer.field);
    await this.shell.start({
      theme: currentTheme,
      title: "apollo",
      onKey: (k) => this.onKey(k),
      reduceMotion: () => this.settings().reducedMotion,
    });
    if (this.shell.host) this.#stopFollow = followTerminal(this.shell.host.driver);
    if (this.settings().reducedMotion) this.welcome.skipIntro();
    else this.welcome.playIntro();
  }

  async stop(): Promise<void> {
    this.#stopFollow?.();
    this.#detach?.();
    await this.shell.stop();
  }

  /** Wire a connected session into the screen (and drop the one before it). */
  attach(s: Session): void {
    this.#detach?.();
    this.#clearTranscript();
    s.toolMode.set(this.settings().toolDensity);
    s.showThinking.set(this.settings().showThinking);
    this.session.set(s);
    this.boot.set({ kind: "ready" });
    this.coreLabel.set(s.opts.coreLabel);
    const line = apolloStatusLine(s, () => this.composer.shape(), () => this.composer.completing(), now);
    this.composer.status.set(line.chrome.composerStatus);
    this.#statusPanel.set(line.panel);
    this.#detach = createRoot((dispose) => {
      effect(() => this.#sync(s.entries()));
      effect(() => {
        const t = s.thread();
        this.#queue.groups.set(t?.queue?.length ? [{ label: "Queued", messages: t.queue.map((q) => q.text) }] : []);
        this.#queue.dequeueKey.set(this.opts.keymap.keysFor("app.message.dequeue")[0] ?? "alt+up");
        const todos = t?.todos ?? [];
        this.#todo.phases.set(todos.length && todos.some((i) => i.status !== "done") ? todoPhases(todos) : []);
      });
      // A waiting approval or question takes the keys; the composer gets them back when it is answered.
      effect(() => {
        const a = s.pendingApproval();
        const q = s.pendingQuestion();
        untrack(() => this.#focusDialogs(a, q));
      });
      return dispose;
    });
    s.ui = {
      exit: () => this.opts.onExit(),
      openHotkeys: () => Overlays.openHotkeys(this),
      openResume: () => Overlays.openSessions(this, "resume"),
      openModelPicker: (temporary) => Overlays.openModelHub(this, temporary),
      confirm: (text) => Overlays.confirm(this, text),
      askSecret: (label) => Overlays.askSecret(this, label),
      connect: s.ui.connect,
    };
  }

  // ---------- welcome ----------

  #mountWelcome(): void {
    const info = computed((): TspSpan[] => {
      const s = this.session();
      const account = s ? (s.account() ?? this.accountName()) : this.accountName();
      // Who, then where: the signed-in name (or that nobody is), the core without its port (`local`, a remote host).
      const spans: TspSpan[] = account ? [{ t: account, s: "muted" }] : [{ t: "not signed in", s: "dim" }];
      const core = this.coreLabel();
      if (core) spans.push({ t: " · ", s: "dim" }, { t: "on ", s: "dim" }, { t: welcomeCore(core), s: "muted" });
      // A count of models says nothing (1,124 on one install); only having none is worth a word.
      if (s && s.models().length === 0) spans.push({ t: " · ", s: "dim" }, { t: "no models", s: "warning" });
      return spans;
    });
    const notices = computed((): WelcomeNotice[] => {
      const boot = this.boot();
      const out: WelcomeNotice[] = [];
      if (boot.kind === "starting") out.push({ key: "boot", spinner: true, spans: [{ t: boot.label, s: "muted" }] });
      if (boot.kind === "failed") out.push({ key: "boot", spans: [{ t: "Couldn't connect: ", s: "error" }, { t: boot.message, s: "muted" }] }, { key: "boot2", spans: [{ t: "/connect <address>", s: "accent" }, { t: " uses the Apollo on another computer · ", s: "dim" }, { t: `${keyLabel(this.opts.keymap.keysFor("app.clear")[0] ?? "ctrl+c")} twice`, s: "accent" }, { t: " exits", s: "dim" }] });
      const s = this.session();
      if (s && boot.kind === "ready") {
        const signedIn = !!(s.account() ?? this.accountName());
        if (s.models().length === 0) {
          if (!signedIn && (this.accountOffered() || s.auth)) out.push({ key: "login", spans: [{ t: "Sign in with Bay ID: ", s: "muted" }, { t: "/login", s: "accent strong" }, { t: "   Enter runs it", s: "dim" }] });
          else out.push({ key: "models", spans: [{ t: "No models yet. Add a provider in Apollo's Settings.", s: "warning" }] });
        }
      }
      for (const [i, note] of this.notes().entries()) out.push({ key: `note${i}`, spans: [{ t: note, s: "dim" }] });
      return out;
    });
    this.shell.transcript.append(
      () => {
        // The card keeps repainting (engine start, sign-in) until the intro is over and the owner sent something.
        holdSettle(() => this.welcome.live() || !this.#started() || this.boot().kind === "starting");
        return (
          <col role="omp.welcome.block">
            <spacer size="sm" />
            <Welcome
              version={this.welcome.version}
              update={this.welcome.update}
              tip={() => welcomeTip({ nagRoll: 1, tipRoll: this.#rolls.tip, preset: currentTheme().symbols.preset, tern: false })}
              keys={() => ({ ...activeKeyStyle(), action: (action: string) => { const k = this.opts.keymap.keysFor(action)[0]; return k ? keyLabel(k) : undefined; } })}
              introStart={this.welcome.introStart}
              info={info}
              notices={notices}
              plain={!!process.env.NO_COLOR}
            />
            <spacer size="sm" />
          </col>
        );
      },
      { spacedBelow: true, head: true, inline: true },
    );
    const block = this.shell.transcript.blocks().at(-1);
    if (block) this.shell.transcript.settle(block);
  }

  // ---------- transcript ----------

  #ctx(): BlockContext {
    return { session: this.session()!, keymap: this.opts.keymap };
  }

  #clearTranscript(): void {
    for (const { block, dispose } of this.#blocks.values()) {
      dispose();
      this.shell.transcript.remove(block);
    }
    this.#blocks.clear();
    this.#order = [];
  }

  /** Mirror the session's entries: new ones become blocks, a switched chat starts over. */
  #sync(entries: readonly Entry[]): void {
    untrack(() => {
      const keys = entries.map((e) => e.key);
      const prefix = this.#order.every((k, i) => keys[i] === k);
      if (!prefix) this.#clearTranscript();
      for (const entry of entries.slice(this.#order.length)) {
        const ctx = this.#ctx();
        const block = this.shell.transcript.append(() => <EntryBlock entry={entry} ctx={ctx} />, entry.kind === "item" && entry.item.peek().kind === "user_message" ? { prompt: true } : undefined);
        const dispose = createRoot((d) => {
          effect(() => {
            if (entry.final()) untrack(() => this.shell.transcript.settle(block));
          });
          return d;
        });
        this.#blocks.set(entry.key, { block, dispose });
        this.#order.push(entry.key);
      }
    });
  }

  // ---------- dock ----------

  readonly #statusPanel = signal<JSXNode>(undefined);

  #mountDock(): void {
    const dock = this.shell.dock;
    dock.slot("pendingMessages").set(() => <QueuedMessages model={this.#queue} />);
    dock.slot("todo").set(() => <TodoHud model={this.#todo} />);
    dock.slot("ask").set(() => this.#askView());
    dock.slot("status").set(() => this.#statusRow());
    dock.slot("attachments").set(() => this.#chips());
    dock.slot("approval").set(() => this.#approvalView());
    dock.slot("composer").set(() => (
      <col key="composer">
        <spacer size="sm" />
        {dock.slot("approval").view}
        {this.composer.node}
        {() => this.#statusPanel()}
      </col>
    ));
  }

  #statusRow(): JSXNode {
    return () => {
      const s = this.session();
      const toast = this.toastText();
      if (s?.busy() && !s.pendingApproval() && !s.pendingQuestion()) {
        const turn = s.view()?.turns.findLast((t) => t.status === "running");
        const startedAt = turn ? Date.parse(turn.startedAt) : Date.now();
        const phase = s.thread()?.phase_v1;
        return (
          <WorkingRow
            spec={{
              label: () => s.thread()?.phase_v1 || phase || "Working…",
              startedAt,
              interruptKey: this.opts.keymap.keysFor("app.interrupt")[0] ?? "escape",
              shimmer: this.settings().reducedMotion ? "disabled" : "classic",
              trailer: () => {
                const follow = this.opts.keymap.keysFor("app.message.followUp")[0];
                return currentTheme().style("dim", `type to steer${follow ? ` · ${keyLabel(follow)} queues` : ""}`);
              },
            }}
            onInterrupt={() => void s.abort()}
          />
        );
      }
      if (s?.pendingPlan()) {
        const approve = keyLabel(this.opts.keymap.keysFor("app.approval.approve")[0] ?? "ctrl+enter");
        return <text spans={[{ t: " Plan ready: ", s: "accent strong" }, { t: `${approve} approves and runs it · type changes and Enter to refine · Esc keeps planning`, s: "muted" }]} wrap="word" />;
      }
      if (toast) return <text spans={[{ t: ` ${toast.text}`, s: toast.tone }]} wrap="word" />;
      return null;
    };
  }

  #chips(): JSXNode {
    return () => {
      const list = this.session()?.attachments() ?? [];
      if (list.length === 0) return null;
      return (
        <row role="omp.composer.chips" gap="sm" wrap={true}>
          {list.map((a, i) => (
            <card key={a.id} role="omp.composer.chip" head={[{ t: `Image ${i + 1}` }]} term={{ color: "#f2b544", kind: "image" }}>
              {a.data ? <image blob={registerBlob(a.data, a.mimeType)} w={a.width} h={a.height} alt={a.name} /> : null}
              <text text={a.width && a.height ? `${a.width}×${a.height}` : basename(a.name)} />
            </card>
          ))}
        </row>
      );
    };
  }

  #approvalView(): JSXNode {
    return () => {
      const s = this.session();
      const a = s?.pendingApproval();
      if (!s || !a) return null;
      const node = (
        <col key={a.requestId}>
          <ApprovalDialog
            prompt={approvalPrompt(a)}
            options={{
              session: { label: "Approve for this chat" },
              ...(approvalNote(s) ? { note: approvalNote(s)! } : {}),
              draft: {
                hasDraft: () => this.composer.text() !== "",
                handleInput: (k: KeyEvent) => {
                  if (k.text && !/(?:^|\+)(?:ctrl|alt|super)\+/.test(k.id)) this.composer.insert(k.text);
                  else if (k.id === "backspace") {
                    const t = this.composer.text.peek();
                    this.composer.setText(t.slice(0, -1));
                  }
                },
                handlePaste: (p: PasteEvent) => this.composer.insert(p.text),
              },
            }}
            onApprove={(choice: ApprovalChoice) => void s.resolveApproval(choice.kind === "session" ? "allow_session" : "allow_once").catch((e) => this.toast(errorText(e), "error"))}
            onDeny={() => {
              const steer = this.composer.text.peek().trim();
              void s.resolveApproval("deny").then(() => (steer ? s.send(steer).then(() => this.composer.clear()) : undefined)).catch((e) => this.toast(errorText(e), "error"));
            }}
          />
        </col>
      ) as UiNode;
      queueMicrotask(() => this.#focusIfUnfocused(node));
      return node;
    };
  }

  #askView(): JSXNode {
    return () => {
      const s = this.session();
      const q = s?.pendingQuestion();
      if (!s || !q || this.#askFolded()) return null;
      const model = new AskDialogModel(
        [{ id: q.requestId, question: q.question, options: q.options.map((label) => ({ label })), multi: !!q.multiple }],
        {
          onSubmit: (result) => {
            if (result.kind !== "submit") return;
            const r = result.results[0];
            if (!r) return;
            const own = r.customInput?.trim();
            const answer = q.multiple ? s.answerQuestion(own ?? null, r.selectedOptions) : s.answerQuestion(own || r.selectedOptions[0] || "");
            void answer.catch((e) => this.toast(errorText(e), "error"));
          },
          onCancel: () => {
            this.#askFolded.set(true);
            this.#focusComposer();
          },
          onPrompt: () =>
            new Promise<string | undefined>((resolve) => {
              this.#customAnswer = resolve;
              this.toast("Type your answer and press Enter (Esc cancels).", "accent");
              this.#focusComposer();
            }),
        },
        {
          releaseKeys: () => this.#focusComposer(),
          terminalRows: () => this.shell.size().rows,
        },
      );
      const node = (
        <col key={q.requestId}>
          <AskDialog model={model} />
        </col>
      ) as UiNode;
      queueMicrotask(() => this.#focusIfUnfocused(node));
      return node;
    };
  }

  #focusIfUnfocused(node: UiNode): void {
    // The first focusable node inside: the dialog's own keys need it.
    const target = findFocusable(node) ?? node;
    if (!target.disposed) this.shell.focus(target);
  }

  #focusComposer(): void {
    this.shell.focus(this.composer.field ?? null);
  }

  #focusDialogs(a: ApprovalRequestItem | null, q: QuestionRequestItem | null): void {
    if (!q) this.#askFolded.set(false);
    if (!a && (!q || this.#askFolded())) this.#focusComposer();
  }

  // ---------- notices ----------

  /** A transient line where the working row goes (omp's status HUD row). */
  toast(text: string, tone = "muted"): void {
    clearTimeout(this.#toastTimer);
    this.toastText.set({ text, tone });
    this.#toastTimer = setTimeout(() => this.toastText.set(null), TOAST_MS);
    (this.#toastTimer as { unref?: () => void }).unref?.();
  }

  saveSettings(patch: Partial<CliSettings>): void {
    const next = { ...this.settings(), ...patch };
    this.settings.set(next);
    try {
      saveSettings(this.opts.home, next);
    } catch (e) {
      this.toast(`Could not save the settings: ${errorText(e)}`, "error");
    }
  }

  placeholder(): string {
    const s = this.session();
    if (!s) return this.boot().kind === "failed" ? "/connect <address>, or /exit" : "Type while Apollo starts…";
    if (this.#customAnswer) return "Your answer…";
    if (s.models().length === 0 && (this.accountOffered() || s.auth) && !(s.account() ?? this.accountName())) return "Press Enter to sign in with Bay ID (/login)";
    if (s.busy()) return "Steer the reply, or queue a follow-up";
    if (s.pendingQuestion()) return "Type your own answer…";
    return "Ask Apollo anything…   / for commands · @ for files";
  }

  // ---------- input ----------

  async submit(raw: string): Promise<void> {
    const s = this.session();
    const text = raw.replace(/\s+$/, "");
    if (this.#customAnswer) {
      const resolveAnswer = this.#customAnswer;
      this.#customAnswer = null;
      this.composer.clear();
      resolveAnswer(text.trim() || undefined);
      return;
    }
    if (!text.trim() && (!s || s.attachments().length === 0)) {
      // An empty Enter while the card offers the sign-in runs it.
      if (s && s.models().length === 0 && (this.accountOffered() || s.auth) && !(s.account() ?? this.accountName())) {
        this.composer.clear();
        await runCommand(s, "/login", this.opts.home, this);
      }
      return;
    }
    this.#started.set(true);
    if (text.trimStart().startsWith("/")) {
      this.composer.clear();
      await runCommand(s, text.trim(), this.opts.home, this);
      return;
    }
    if (!s) {
      this.toast(this.boot().kind === "failed" ? "Not connected: /connect <address> first." : "Apollo is still starting; your message stays in the box.", "warning");
      return;
    }
    this.composer.clear();
    try {
      const body = await this.attachMentionedImages(s, text);
      if (s.pendingPlan() && body.trim()) await s.resolvePlan("refine", body.trim());
      else await s.send(body);
    } catch (e) {
      this.composer.setText(text);
      this.toast(errorText(e), "error");
    }
  }

  /** `@path` tokens naming image files on this machine become attachments (the token leaves the text). */
  async attachMentionedImages(s: Session, text: string): Promise<string> {
    let out = text;
    for (const m of text.matchAll(/(?<![\w@])@("([^"\n]+)"|[^\s"]+)/g)) {
      const path = m[2] ?? m[1]!;
      const file = imageFile(path, this.cwd());
      if (!file) continue;
      await this.attachFile(s, file);
      out = out.replace(m[0], "").replace(/[ \t]{2,}/g, " ");
    }
    return out.trim();
  }

  async attachFile(s: Session, file: string): Promise<void> {
    const data = new Uint8Array(readFileSync(file));
    const mime = IMAGE_TYPES[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";
    const dims = readImageHeaderDimensions(data);
    await s.attachImage(data, mime, basename(file), dims ? { width: dims.width, height: dims.height } : undefined);
  }

  cwd(): string {
    const s = this.session();
    return (s && !s.opts.remote ? s.thread()?.projectRoot : null) ?? s?.opts.cwd ?? process.cwd();
  }

  /** Pasted file paths (drag and drop) naming images become attachments. */
  onPaste(p: PasteEvent): boolean {
    const s = this.session();
    if (!s) return false;
    const parts = splitPaths(p.text);
    if (parts.length === 0) return false;
    const files = parts.map((part) => imageFile(part, this.cwd()));
    if (files.some((f) => !f)) return false;
    void (async () => {
      for (const f of files) await this.attachFile(s, f!);
      this.toast(`Attached ${files.length === 1 ? basename(files[0]!) : `${files.length} images`}.`, "accent");
    })().catch((e) => this.toast(errorText(e), "error"));
    return true;
  }

  async pasteClipboard(textOnly = false): Promise<void> {
    const s = this.session();
    if (!this.opts.readClipboard) return;
    const clip = await this.opts.readClipboard();
    if (clip.image && s && !textOnly) {
      const dims = readImageHeaderDimensions(clip.image.data);
      await s.attachImage(clip.image.data, clip.image.mimeType || "image/png", undefined, dims ? { width: dims.width, height: dims.height } : undefined);
      this.toast(`Attached the clipboard image${dims ? ` (${dims.width}×${dims.height})` : ""}.`, "accent");
      return;
    }
    if (clip.text) this.composer.insert(clip.text.replace(/\r\n?/g, "\n"));
    else this.toast("The clipboard holds no image or text.", "muted");
  }

  complete(text: string, cursor: number): CompletionSet | null | Promise<CompletionSet | null> {
    const head = text.slice(0, cursor);
    const slash = /^\/(\S*)$/.exec(head);
    if (slash) {
      const items: CompletionItem[] = commandCompletions(text.slice(0, cursor)).map((c) => ({
        value: `/${c.name}`,
        label: `/${c.name}`,
        detail: c.args ? `${c.args}  ${c.description}` : c.description,
        insert: c.args ? `/${c.name} ` : `/${c.name}`,
        submit: !c.args,
      }));
      return { prefix: head, from: 0, to: cursor, items, columns: [12, 24] };
    }
    const at = /(?:^|\s)@("?[^\s"]*)$/.exec(head);
    if (at) {
      const typed = at[1]!.replace(/^"/, "");
      const from = cursor - at[1]!.length - 1;
      return this.fileCompletions(typed).then((items) => (items.length ? { prefix: `@${typed}`, from, to: cursor, items, columns: [32, 48] } : null));
    }
    return null;
  }

  /** `@path` completions: this machine's files in local mode, the chat's connection through the core otherwise. */
  async fileCompletions(typed: string): Promise<CompletionItem[]> {
    const s = this.session();
    const slash = Math.max(typed.lastIndexOf("/"), typed.lastIndexOf("\\"));
    const dir = slash >= 0 ? typed.slice(0, slash + 1) : "";
    const leaf = typed.slice(slash + 1).toLowerCase();
    let entries: { name: string; kind: "dir" | "file" }[] = [];
    const remote = !!s?.opts.remote;
    if (!remote) {
      const base = isAbsolute(dir) ? dir : join(this.cwd(), dir);
      try {
        const { readdirSync } = await import("node:fs");
        entries = readdirSync(base, { withFileTypes: true })
          .filter((d) => !d.name.startsWith(".") || leaf.startsWith("."))
          .map((d) => ({ name: d.name, kind: d.isDirectory() ? "dir" : "file" }));
      } catch {
        return [];
      }
    } else if (s) {
      const t = s.thread();
      const conn = t?.connectionId ?? s.workspaceFor()?.connectionId;
      const root = t?.projectRoot ?? s.workspaceFor()?.projectRoot;
      if (!conn || !root) return [];
      try {
        const r = await s.rpc.call("connections/listDir", { connectionId: conn, path: isAbsolute(dir) ? dir : join(root, dir) });
        entries = r.entries;
      } catch {
        return [];
      }
    }
    const theme = currentTheme();
    return entries
      .filter((e) => e.name.toLowerCase().includes(leaf))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(leaf)) - Number(a.name.toLowerCase().startsWith(leaf)) || Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((e) => {
        const path = `${dir}${e.name}${e.kind === "dir" ? "/" : ""}`;
        const quoted = /\s/.test(path) ? `"${path}"` : path;
        return {
          value: path,
          label: `@${path}`,
          glyph: theme.symbols.symbol(e.kind === "dir" ? "icon.folder" : "icon.file") || (e.kind === "dir" ? "▸" : "·"),
          ...(IMAGE_TYPES[extname(e.name).slice(1).toLowerCase()] ? { detail: "image: attached when sent" } : {}),
          insert: `@${quoted}${e.kind === "dir" ? "" : " "}`,
          ...(e.kind === "dir" ? { more: true } : {}),
        };
      });
  }

  /** App keys (the composer's leftovers, and keys nothing focused took). */
  onKey(k: KeyEvent): boolean {
    if (k.kind === "release") return false;
    const km = this.opts.keymap;
    const s = this.session();
    const text = this.composer.text.peek();
    if (this.#customAnswer && k.id === "escape") {
      const done = this.#customAnswer;
      this.#customAnswer = null;
      done(undefined);
      return true;
    }
    // omp: Left twice on an empty draft opens the agent hub.
    if (k.id === "left" && !text) {
      const at = Date.now();
      if (at - this.#lastLeft < 400) {
        this.#lastLeft = 0;
        void Overlays.openAgents(this);
        return true;
      }
      this.#lastLeft = at;
    }
    const action = km.actionOf(k);
    switch (action) {
      case "app.display.reset":
        this.shell.host?.driver.resetDisplay();
        return true;
      case "app.agents.hub":
      case "app.session.observe":
        void Overlays.openAgents(this);
        return true;
      case "app.clipboard.pasteTextRaw":
        void this.pasteClipboard(true).catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.clipboard.copyLine":
      case "app.clipboard.copyPrompt": {
        const at = this.composer.cursor.peek();
        const end = text.indexOf("\n", at);
        const out = action === "app.clipboard.copyPrompt" ? text : text.slice(text.lastIndexOf("\n", at - 1) + 1, end < 0 ? text.length : end);
        if (!out) this.toast("Nothing to copy.");
        else void copyText(out).then(() => this.toast(action === "app.clipboard.copyPrompt" ? "Copied the draft." : "Copied the line."), (e) => this.toast(errorText(e), "error"));
        return true;
      }
      case "app.interrupt":
        if (s?.busy()) { void s.abort(); return true; }
        if (s?.pendingPlan()) { void s.resolvePlan("keep_planning"); return true; }
        return false;
      case "app.clear":
        if (text) { this.composer.clear(); this.#lastCtrlC = 0; return true; }
        if (Date.now() - this.#lastCtrlC < 1500) { this.opts.onExit(); return true; }
        this.#lastCtrlC = Date.now();
        this.toast(`Press ${keyLabel(km.keysFor("app.clear")[0] ?? "ctrl+c")} again to exit.`);
        return true;
      case "app.exit":
        if (text) return false;
        this.opts.onExit();
        return true;
      case "app.thinking.cycle":
        if (s) void s.cycleEffort().catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.thinking.toggle": {
        const on = !(s?.showThinking() ?? this.settings().showThinking);
        s?.showThinking.set(on);
        this.saveSettings({ showThinking: on });
        this.toast(on ? "Thinking shown." : "Thinking hidden.");
        return true;
      }
      case "app.model.cycleForward":
      case "app.model.cycleBackward":
        if (s) void s.cycleRoleModel(action === "app.model.cycleForward" ? 1 : -1).catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.model.select":
        Overlays.openModelHub(this, false);
        return true;
      case "app.model.selectTemporary":
        Overlays.openModelHub(this, true);
        return true;
      case "app.plan.toggle":
        if (s) void s.togglePlan().catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.tools.expand":
        // Said in words too: with short outputs the cards look the same either way, and the key seemed dead.
        if (s) {
          s.toolsExpanded.set(!s.toolsExpanded());
          this.toast(s.toolsExpanded() ? "Tool output: full" : "Tool output: preview");
        }
        return true;
      case "app.tools.toggleVisibility": {
        if (!s) return true;
        const order = ["detailed", "concise", "hidden"] as const;
        const next = order[(order.indexOf(s.toolMode()) + 1) % 3]!;
        s.toolMode.set(next);
        this.saveSettings({ toolDensity: next });
        this.toast(`Tool activity: ${next}.`);
        return true;
      }
      case "app.approval.approve":
        if (s?.pendingApproval()) { void s.resolveApproval("allow_once"); return true; }
        if (s?.pendingPlan()) { void s.resolvePlan("approved"); return true; }
        if (km.matches(k, "app.message.followUp") && s && (text.trim() || s.attachments().length)) { void this.followUp(text); return true; }
        return false;
      case "app.message.followUp":
        if (s && (text.trim() || s.attachments().length)) void this.followUp(text);
        return true;
      case "app.message.dequeue":
        if (!s?.thread()?.queue?.length) return false;
        void s.dequeue().then((t) => { if (t !== null) this.composer.setText(text ? `${t}\n${text}` : t); });
        return true;
      case "app.retry":
        if (s) void s.retry().catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.history.search":
        Overlays.openHistory(this);
        return true;
      case "app.editor.external":
        void this.externalEditor();
        return true;
      case "app.clipboard.pasteImage":
        void this.pasteClipboard().catch((e) => this.toast(errorText(e), "error"));
        return true;
      case "app.ask.hide":
        if (s?.pendingQuestion()) {
          this.#askFolded.set(!this.#askFolded());
          if (this.#askFolded()) this.#focusComposer();
          return true;
        }
        return false;
      case "app.transcript.pageUp":
      case "app.transcript.pageDown":
        return this.shell.scrollTranscript(action === "app.transcript.pageUp" ? "page-up" : "page-down");
    }
    return false;
  }

  async followUp(text: string): Promise<void> {
    const s = this.session();
    if (!s) return;
    this.composer.clear();
    try {
      const body = await this.attachMentionedImages(s, text);
      if (s.busy()) await s.followUp(body);
      else await s.send(body);
    } catch (e) {
      this.composer.setText(text);
      this.toast(errorText(e), "error");
    }
  }

  async externalEditor(): Promise<void> {
    const host = this.shell.host;
    if (!host) return;
    const { mkdtempSync, writeFileSync, readFileSync: read, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "apollo-draft-"));
    const file = join(dir, "draft.md");
    writeFileSync(file, this.composer.text.peek());
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
    try {
      await host.suspend(async () => {
        const parts = editor.split(" ").filter(Boolean);
        const proc = Bun.spawn([...parts, file], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        await proc.exited;
      });
      this.composer.setText(read(file, "utf8").replace(/\r?\n$/, ""));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Where Apollo runs, as the welcome card says it: `local :7345` is `this computer`, `host:443` is `host`. */
export function welcomeCore(label: string): string {
  if (/^local\b/.test(label)) return "this computer";
  return label.replace(/:\d+$/, "");
}

/**
 * The approval card's prompt, each fact once: a short title (Apollo's reason when it gave one, else what kind of call
 * it is), then the exact command or change. A reason that ends with the command it asks about keeps only its lead.
 */
export function approvalPrompt(a: ApprovalRequestItem): string {
  const commands = a.content.flatMap((c) => (c.type === "terminal" ? [c.command] : []));
  const diffs = a.content.flatMap((c) => (c.type === "diff" ? [c] : []));
  let title = a.reason?.trim() || (commands.length > 0 ? "Run a command" : diffs.length === 1 ? `Edit ${basename(diffs[0]!.path)}` : a.title);
  const colon = title.indexOf(": ");
  if (colon > 0 && commands.some((c) => c.trim() === title.slice(colon + 2).trim())) title = title.slice(0, colon);
  const lines = [title];
  for (const command of commands.slice(0, 3)) lines.push(...command.split("\n").map((l, i) => (i === 0 ? `$ ${l}` : `  ${l}`)));
  for (const c of diffs.slice(0, 3)) {
    if (diffs.length > 1 || !title.endsWith(basename(c.path))) lines.push(c.path);
    for (const l of c.oldText.split("\n").slice(0, 6)) if (l) lines.push(`- ${l}`);
    for (const l of c.newText.split("\n").slice(0, 6)) if (l) lines.push(`+ ${l}`);
  }
  for (const c of a.content.slice(0, 3)) if (c.type === "text" && c.text.trim()) lines.push(c.text.trim().slice(0, 600));
  // A title that is not the call itself (a tool's own wording) stays visible as the first detail.
  if (commands.length === 0 && diffs.length === 0 && a.title && a.title !== title) lines.splice(1, 0, a.title);
  return lines.join("\n");
}

/** Where a call runs, for the approval card's dim row: the chat's folder, the home folder as `~`. */
function approvalNote(s: Session): string | undefined {
  const dir = s.thread()?.projectRoot ?? (s.opts.remote ? undefined : s.opts.cwd);
  if (!dir) return undefined;
  const home = homedir();
  const shown = !s.opts.remote && (dir === home || dir.toLowerCase().startsWith(`${home.toLowerCase()}${dir.includes("\\") ? "\\" : "/"}`)) ? `~${dir.slice(home.length)}` : dir;
  return `in ${shown}`;
}

function findFocusable(node: UiNode): UiNode | undefined {
  const stack = [node];
  while (stack.length) {
    const n = stack.shift()!;
    if (n.handlers.onKey && n !== node) return n;
    stack.push(...n.children());
  }
  return undefined;
}

/** Paths in pasted text: one per line, or space-separated with quotes (Windows Terminal's drag and drop). */
export function splitPaths(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 4096) return [];
  const out: string[] = [];
  for (const m of trimmed.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)) out.push((m[1] ?? m[2] ?? m[3])!);
  return out;
}

/** `path` as an image file on this machine (absolute, or under `cwd`; `~` for home), else null. */
export function imageFile(path: string, cwd: string): string | null {
  const expanded = path.replace(/^~(?=$|[\\/])/, homedir()).replace(/^file:\/\/\/?/, "");
  if (!IMAGE_TYPES[extname(expanded).slice(1).toLowerCase()]) return null;
  const full = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  try {
    return existsSync(full) && statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

export { batch };
