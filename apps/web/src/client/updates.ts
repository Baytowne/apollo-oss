// One update flow for the core and the app around this page. The core stages a release and restarts into it (by
// itself once every chat is idle, or on the owner's click); the desktop app then finds the matching bundle and either
// swaps its web app into this window ("reload") or restarts ("relaunch"). A plain browser page reloads itself.
import type { ServerInfo } from "@apollo/protocol";
import type { DesktopUpdates, UpdateState } from "../settings";

/** `update/status` and the `update/changed` event (owner-only). Mirrors the core's contract; widened here locally. */
export interface CoreUpdateStatus {
  current: string;
  staged: string | null;
  applying: boolean;
  blockedBy: string[];
  error: string | null;
}

export interface UpdateSnapshot {
  core: CoreUpdateStatus | null;
  desktop: UpdateState | null;
  /** Browser only: the core moved to another release since this page loaded, so the page is behind it. */
  stale: boolean;
  /** The owner clicked and the flow is still under way (the core restarting, the app checking or applying). */
  working: boolean;
  error: string | null;
  /** The release the core just moved to; shown for UPDATED_MS, then cleared. */
  justUpdated: string | null;
}

/** How long the "Updated to …" pill stays after the core moves to another release. */
export const UPDATED_MS = 8000;

const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/;
const SEMVER = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

/**
 * A release id readable at a glance: a core id such as `20261118T012907-consumer` (its UTC build time) becomes
 * "Nov 17, 7:29 PM build" in the viewer's locale and time zone; a semver ("1.0.2") and anything else pass through.
 */
export function releaseLabel(id: string, opts: { locale?: string; timeZone?: string } = {}): string {
  if (SEMVER.test(id)) return id;
  const m = STAMP.exec(id);
  if (!m) return id;
  const [y, mo, d, h, mi, sec] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  // Date.UTC rolls over out-of-range parts (month 13, hour 25); a real stamp reads back the same.
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi) return id;
  try {
    const when = new Intl.DateTimeFormat(opts.locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: opts.timeZone }).format(t);
    return `${when.replace(/[\u202f\u00a0]/g, " ")} build`;
  } catch {
    return id;
  }
}

export interface UpdateFlowDeps {
  /** A core call by method name; the update methods may be missing from an older protocol file. */
  call: (method: string, params: unknown) => Promise<unknown>;
  bridge?: DesktopUpdates;
  /** Some composer holds unsent text: an automatic update never swaps the page under it. */
  hasUnsentText: () => boolean;
  /** Saves drafts and the open chat/tabs before the page is replaced. */
  persist: () => void;
  /** Forgets that snapshot when the page was not replaced after all (the restart was refused or failed here). */
  forget?: () => void;
  /** A plain browser page reloads itself. */
  reloadPage: () => void;
  log?: (message: string, e?: unknown) => void;
}

export function readCoreStatus(raw: unknown): CoreUpdateStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.current !== "string") return null;
  return {
    current: r.current,
    staged: typeof r.staged === "string" ? r.staged : null,
    applying: r.applying === true,
    blockedBy: Array.isArray(r.blockedBy) ? r.blockedBy.filter((b): b is string => typeof b === "string") : [],
    error: typeof r.error === "string" ? r.error : null,
  };
}

/** sessionStorage: the release the core moved to, kept across this page's own reload so the new page can say so. */
const UPDATED_KEY = "apollo.updated";

function carry(release: string | null): void {
  try {
    if (release) sessionStorage.setItem(UPDATED_KEY, release);
    else sessionStorage.removeItem(UPDATED_KEY);
  } catch { /* storage off: the new page just doesn't say it */ }
}

function takeCarried(): string | null {
  try {
    const v = sessionStorage.getItem(UPDATED_KEY);
    sessionStorage.removeItem(UPDATED_KEY);
    return v;
  } catch {
    return null;
  }
}

export class UpdateFlow {
  private snap: UpdateSnapshot;
  private listeners = new Set<() => void>();
  private serverVersion: string | null = null;
  private coreVersion: string | null = null;
  /** The owner clicked: whatever this update needs next (reload or relaunch) is consented to. */
  private consented = false;
  /** The core moved by itself while the page was open: a web-only update may swap in if nothing is unsent. */
  private autoArmed = false;
  private applying = false;
  private offBridge: (() => void) | null = null;
  private updatedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: UpdateFlowDeps) {
    this.snap = { core: null, desktop: null, stale: false, working: false, error: null, justUpdated: null };
    const b = deps.bridge;
    if (b) {
      this.offBridge = b.onChange((s) => this.onDesktop(s));
      void b.state().then((s) => { if (this.snap.desktop === null) this.onDesktop(s); }, () => undefined);
    }
    const carried = takeCarried();
    if (carried) this.markUpdated(carried);
  }

  dispose(): void {
    this.offBridge?.();
    this.offBridge = null;
    if (this.updatedTimer) clearTimeout(this.updatedTimer);
    this.updatedTimer = null;
    this.listeners.clear();
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };

  get = (): UpdateSnapshot => this.snap;

  private set(p: Partial<UpdateSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const l of this.listeners) l();
  }

  /** Every `hello`: a different serverVersion than before means the core restarted into another build. */
  onHello(info: Pick<ServerInfo, "serverVersion">): void {
    const prev = this.serverVersion;
    this.serverVersion = info.serverVersion;
    if (prev === null || prev === info.serverVersion) return;
    // The release id comes with the next update/status; a core without one only has its package version to name.
    if (this.snap.core === null) this.markUpdated(info.serverVersion);
    this.coreMoved();
  }

  /** Every (re)connect: asks the core for its update status. Non-owners and older cores answer with an error. */
  async refresh(): Promise<void> {
    try {
      this.onCoreStatus(readCoreStatus(await this.deps.call("update/status", {})));
    } catch {
      this.onCoreStatus(null);
    }
  }

  /** From `update/status` or the `update/changed` event. */
  onCoreStatus(s: CoreUpdateStatus | null): void {
    if (s === null) return this.set({ core: null });
    const prev = this.coreVersion;
    this.coreVersion = s.current;
    this.set({ core: s, ...(s.error && this.snap.working && !s.applying ? { error: s.error, working: false } : {}) });
    if (prev !== null && prev !== s.current) {
      this.markUpdated(s.current);
      this.coreMoved();
    }
  }

  /** The core runs `release` now: say so for a few seconds; an earlier try's failure is over. */
  private markUpdated(release: string): void {
    if (this.updatedTimer) clearTimeout(this.updatedTimer);
    this.updatedTimer = setTimeout(() => {
      this.updatedTimer = null;
      this.set({ justUpdated: null });
    }, UPDATED_MS);
    this.set({ justUpdated: release, error: null });
  }

  /** The core runs another release now. The desktop checks for its bundle at once; a browser page is behind it. */
  private coreMoved(): void {
    if (!this.consented) this.autoArmed = true;
    const b = this.deps.bridge;
    if (!b) {
      this.set({ stale: true });
      if (this.consented || !this.deps.hasUnsentText()) this.reloadPage();
      return;
    }
    void b.check().then(
      (s) => {
        // The state itself arrives through onChange, in order; this only ends the flow when nothing is ready.
        if (s.status !== "ready" && s.status !== "checking" && s.status !== "downloading") this.settle();
      },
      (e: unknown) => {
        this.deps.log?.("desktop update check failed", e);
        this.settle(e);
      },
    );
  }

  private settle(e?: unknown): void {
    this.consented = false;
    this.autoArmed = false;
    this.set({ working: false, ...(e === undefined ? {} : { error: errorText(e) }) });
  }

  private onDesktop(s: UpdateState): void {
    this.set({ desktop: s });
    if (s.status !== "ready" || this.applying) return;
    if (this.consented) return void this.applyDesktop(false);
    // Automatic: only a swap in this window, and only with nothing unsent; otherwise the pill waits for a click.
    if (this.autoArmed && s.apply === "reload") {
      this.autoArmed = false;
      if (!this.deps.hasUnsentText()) void this.applyDesktop(true);
    }
  }

  private async applyDesktop(reloadOnly: boolean): Promise<void> {
    const b = this.deps.bridge;
    if (!b || this.applying) return;
    this.applying = true;
    this.consented = false;
    this.autoArmed = false;
    this.set({ working: true, error: null });
    try {
      // Saved even before a relaunch; a reload that falls back to this page finds them too.
      this.deps.persist();
      carry(this.snap.justUpdated);
      await b.restart(reloadOnly ? { reloadOnly: true } : undefined);
      this.set({ working: false });
    } catch (e) {
      // This page is still here, so no reload restored the snapshot; a later plain reload must not either.
      this.deps.forget?.();
      carry(null);
      this.set({ working: false, error: errorText(e) });
    } finally {
      this.applying = false;
    }
  }

  private reloadPage(): void {
    this.deps.persist();
    carry(this.snap.justUpdated);
    this.deps.reloadPage();
  }

  /** The pill: the core's staged release first (the app follows it), else the app's own ready update, else a stale page. */
  async click(): Promise<void> {
    const { core, desktop, stale } = this.snap;
    this.set({ error: null });
    if (core?.staged) {
      this.consented = true;
      this.autoArmed = false;
      this.set({ working: true });
      try {
        await this.deps.call("update/apply", {});
      } catch (e) {
        // The core restarting cuts the reply off; a refusal is a real error.
        if (!isDisconnect(e)) {
          this.consented = false;
          this.set({ working: false, error: errorText(e) });
        }
      }
      return;
    }
    if (desktop?.status === "ready") return this.applyDesktop(false);
    if (stale) this.reloadPage();
  }
}

function isDisconnect(e: unknown): boolean {
  return e instanceof Error && /disconnected|closed the connection/i.test(e.message);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type PillKind = "ready" | "downloading" | "installing" | "updated" | "failed";

/**
 * `busy`: under way (aria-busy; the installing pill also spins). `action`: what a click does: "apply" runs the flow's
 * click (install, or retry), "settings" opens Settings → Updates, null: not clickable.
 */
export type PillState = { kind: PillKind; label: string; title: string; busy: boolean; action: "apply" | "settings" | null } | null;

/** What the one titlebar pill shows, if anything. */
export function pillState(s: UpdateSnapshot, desktopApp: boolean): PillState {
  const { core, desktop } = s;
  if (core?.applying || s.working) {
    const target = core?.staged ?? desktop?.available ?? null;
    return {
      kind: "installing",
      label: `Installing ${target ? releaseLabel(target) : "update"}…`,
      busy: true,
      action: null,
      title: core?.applying ? `Apollo is restarting into ${core.staged ? releaseLabel(core.staged) : "the update"}; replies resume on their own` : "Applying the update…",
    };
  }
  const coreError = core?.error ?? null;
  const failure = s.error ?? coreError;
  // A desktop app with updates turned off has nothing of its own to retry; its errors stay in Settings.
  if (failure && (coreError || core?.staged || desktop?.status !== "disabled")) {
    const retry = !!core?.staged || desktop?.status === "ready" || (s.stale && !desktopApp);
    return { kind: "failed", label: "Update failed · Retry", busy: false, action: retry ? "apply" : "settings", title: failure };
  }
  const ready = (label: string, title: string): PillState => ({ kind: "ready", label, busy: false, action: "apply", title });
  if (core?.staged) {
    const then = desktopApp ? "; the app then picks up its matching update" : "; this page then reloads with your drafts kept";
    const waiting = core.blockedBy.length ? ` Otherwise it installs by itself once nothing blocks it (waiting on: ${core.blockedBy.join("; ")}).` : "";
    const name = releaseLabel(core.staged);
    return ready(`Update to ${name}`, `Restart Apollo into ${name} (${core.staged}); replies cut off resume on their own${then}.${waiting}`);
  }
  if (desktop?.status === "ready") {
    const name = desktop.available ? releaseLabel(desktop.available) : null;
    const label = name ? `Update to ${name}` : "Update ready · Restart";
    if (desktop.apply === "install") return ready(label, `Quit Apollo, install ${name ?? "the update"} and reopen it`);
    const what = desktop.apply === "reload"
      ? `Load ${name ?? "the update"} into this window; drafts and open chats are kept, the app keeps running`
      : `Restart the app into ${name ?? "the update"}`;
    return ready(label, what);
  }
  if (s.stale && !desktopApp) {
    const name = core ? releaseLabel(core.current) : null;
    return ready(name ? `Update to ${name}` : "Update ready · Restart", `Reload this page for Apollo ${name ?? "update"}; drafts and open chats are kept`);
  }
  // After the actions above: a page or app that still has to catch up says so first.
  if (s.justUpdated) {
    const name = releaseLabel(s.justUpdated);
    return { kind: "updated", label: `Updated to ${name}`, busy: false, action: null, title: `Apollo now runs ${name}${name === s.justUpdated ? "" : ` (${s.justUpdated})`}` };
  }
  if (desktop?.status === "downloading") {
    const pct = desktop.progress === null ? "" : ` · ${Math.round(desktop.progress * 100)}%`;
    const name = desktop.available ? releaseLabel(desktop.available) : "update";
    return { kind: "downloading", label: `Downloading ${name}${pct}`, busy: true, action: null, title: `Downloading ${name} in the background; nothing installs until it is ready` };
  }
  return null;
}
