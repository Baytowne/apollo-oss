import type { ClientInfo_v1, NewWorkTarget } from "@apollo/protocol";
import type { Call } from "./client/rpc";

/** Mirror of the `window.apollo` bridge exposed by apps/desktop's preload (see apps/desktop/README.md). */
export interface CoreSettings {
  coreUrl: string;
  token: string | null;
}

/** Mirror of apps/desktop/src/auth.ts `AuthStatus`; carries claims only, never token material. */
export type AuthStatus =
  | { signedIn: false; pending: boolean }
  | { signedIn: true; pending: boolean; subject: string; name: string | null; roles: string[]; permissions: string[]; expiresAt: number };

/** Mirror of apps/desktop/src/updater.ts `UpdateState`. */
export interface UpdateState {
  /** "channel": the signed release channel (a build running its own core). Absent in builds before it: the core. */
  source?: "core" | "channel";
  current: string;
  status: "disabled" | "idle" | "checking" | "downloading" | "up-to-date" | "ready" | "error";
  available: string | null;
  progress: number | null;
  lastCheckedAt: number | null;
  error: string | null;
  /** Why nothing was checked, when that is not an error ("sign in to get updates", "updates stale…"). */
  notice?: string | null;
  /**
   * How the ready update applies: "reload" swaps its web app into this window, "relaunch" restarts the app, "install"
   * quits, runs the downloaded installer and reopens. Absent before in-place updates.
   */
  apply?: "reload" | "relaunch" | "install" | null;
}

export interface DesktopUpdates {
  state(): Promise<UpdateState>;
  check(): Promise<UpdateState>;
  /** Applies the ready update (in this window for "reload", else by relaunching); `reloadOnly` never relaunches. */
  restart(opts?: { reloadOnly?: boolean }): Promise<{ applied: "reload" | "relaunch" } | void>;
  onChange(cb: (state: UpdateState) => void): () => void;
}

interface ApolloDesktopBridge {
  windowControls?: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    isMaximized(): Promise<boolean>;
    close(): Promise<void>;
    onMaximizeChanged(cb: (value: boolean) => void): () => void;
  };
  getSettings(): Promise<CoreSettings>;
  choosePluginFolder?: () => Promise<string | null>;
  /** Desktop builds since device context: OS and hostname read in the main process. */
  deviceInfo?: () => Promise<{ os: "windows" | "macos" | "linux"; hostname: string; version: string }>;
  setSettings(patch: Partial<CoreSettings>): Promise<CoreSettings>;
  onDeepLink(cb: (url: string) => void): () => void;
  onOpenSettings(cb: () => void): () => void;
  /** Desktop builds since 1.0.10: the local core's shared models may have changed (the account sign-in reached it). */
  onModelsChanged?: (cb: () => void) => () => void;
  notify(n: { title: string; body: string; threadId: string }): Promise<void>;
  /** Desktop builds since suggested download folders: where the next Save dialog opens (null: the usual place). */
  prepareDownload?: (folder: string | null) => Promise<void>;
  downloadFolders?: () => Promise<Record<string, string>>;
  chooseDownloadFolder?: (project: string) => Promise<Record<string, string>>;
  clearDownloadFolder?: (project: string) => Promise<Record<string, string>>;
  /** Resolves once the system-browser sign-in completes (or rejects); getSettings() then carries the ID token. */
  signIn(): Promise<AuthStatus>;
  signOut(): Promise<AuthStatus>;
  authStatus(): Promise<AuthStatus>;
  /** The sign-in the configured core offers (its name), or null. Absent in desktop builds from before the core named it. */
  authProvider?: () => Promise<{ name: string } | null>;
  /** Absent in desktop builds from before app updates. */
  updates?: DesktopUpdates;
}

declare global {
  interface Window {
    apollo?: ApolloDesktopBridge;
  }
}

/** The core's own default port (config.json `port`): only the Vite dev server, which is not the core, needs it. */
const CORE_DEFAULT_PORT = 7345;
/** Where a page that is not the desktop app finds the core by default: the page's own origin when the core served it, else the dev default. */
export function defaultCoreUrl(): string {
  if (/^https?:$/.test(location.protocol) && !import.meta.env.DEV) return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`;
  return import.meta.env.VITE_APOLLO_CORE_URL || `ws://127.0.0.1:${CORE_DEFAULT_PORT}/rpc`;
}
export const DEEP_LINK_PREFIX = "apollo://thread/";
const LOOPBACK: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };

/** A browser page on a non-loopback http(s) origin is the web app served by the core, authenticated by its sign-in session cookie. */
export function servedByCore(): boolean {
  return !window.apollo && /^https?:$/.test(location.protocol) && LOOPBACK[location.hostname] !== true;
}

export async function loadSettings(): Promise<CoreSettings> {
  if (window.apollo) return window.apollo.getSettings();
  if (servedByCore()) return { coreUrl: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`, token: null };
  return { coreUrl: localStorage.getItem("apollo.coreUrl") || defaultCoreUrl(), token: localStorage.getItem("apollo.token") || null };
}

/** `token` undefined keeps the saved manual token (the desktop hides it while a sign-in session supplies `hello`). */
export async function saveSettings(s: { coreUrl: string; token?: string | null }): Promise<CoreSettings> {
  if (servedByCore()) return loadSettings();
  if (!/^wss?:\/\//i.test(s.coreUrl)) throw new Error("Core URL must start with ws:// or wss://");
  const token = s.token === undefined ? undefined : s.token?.trim() || null;
  if (window.apollo) return window.apollo.setSettings(token === undefined ? { coreUrl: s.coreUrl } : { coreUrl: s.coreUrl, token });
  localStorage.setItem("apollo.coreUrl", s.coreUrl);
  if (token) localStorage.setItem("apollo.token", token);
  else if (token === null) localStorage.removeItem("apollo.token");
  return { coreUrl: s.coreUrl, token: localStorage.getItem("apollo.token") || null };
}

/** The owner sign-in this client can use; `name` is empty when the client cannot learn it (an older desktop shell). */
export interface SignInOffer {
  name: string;
}

/**
 * What this client can sign in with, or null. The desktop asks its main process, which asks the configured core
 * (`/auth/provider`) or answers from its own build (a public build always offers Bay ID); a page the core serves asks
 * the same endpoint and counts it only when the core runs the browser sign-in itself. Older desktop shells keep their
 * old rule: any remote core.
 */
export async function signInOffer(coreUrl?: string): Promise<SignInOffer | null> {
  if (window.apollo) {
    // The desktop decides: its main process answers with a sign-in only when this build needs one (a public build
    // always does, a loopback core or not), so the page no longer guesses from the core URL.
    // An older shell without the lookup keeps its old rule: no sign-in for a local core, an unnamed one otherwise.
    if (!window.apollo.authProvider) {
      try { if (coreUrl && LOOPBACK[new URL(coreUrl).hostname]) return null; } catch { return null; }
      return { name: "" };
    }
    return window.apollo.authProvider().catch(() => null);
  }
  if (!servedByCore()) return null;
  try {
    const res = await fetch("/auth/provider", { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const body = (await res.json()) as { name?: unknown; web?: unknown } | null;
    return body?.web === true ? { name: typeof body.name === "string" ? body.name : "" } : null;
  } catch {
    return null;
  }
}

/**
 * Whether this client shows the sign-in screen. A sign-in the core offers must be completed: a desktop release build
 * offers Bay ID even though its own local core needs no account, and being signed in is what proves access. A remote
 * core's refusal (`unauthorized`) counts at once; the session answer arrives a moment later.
 */
export function needsSignIn(o: { offer: SignInOffer | null | undefined; connState: string; session: SignInState | null; accountBuild?: boolean }): boolean {
  // The launch marker a public desktop build puts on its page: an account is required, so the screen holds until the
  // session says an owner is signed in.
  if (o.accountBuild) return !o.session?.owner;
  if (!o.offer) return false;
  if (o.connState === "unauthorized") return true;
  return o.session !== null && !o.session.owner;
}

/** Whether the page was opened by a public desktop build that requires an account (its main process adds `?account`). */
export const accountBuild = (): boolean => {
  try { return new URLSearchParams(location.search).get("account") === "required"; } catch { return false; }
};

/** "Sign in with <name>", or plain "Sign in" when the name is unknown. */
export const signInLabel = (offer: SignInOffer | null | undefined) => (offer?.name ? `Sign in with ${offer.name}` : "Sign in");

export interface SignInState {
  /** Display name of the signed-in owner; null when signed out. */
  owner: string | null;
  pending: boolean;
}

interface WebStatus {
  authenticated?: unknown;
  owner?: { subject?: unknown; username?: unknown; name?: unknown; email?: unknown };
}

const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);

async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: "same-origin", headers: { accept: "application/json" }, ...init });
  if (!res.ok) throw new Error(`sign-in ${path} returned HTTP ${res.status}`);
  return res;
}

export async function signInStatus(): Promise<SignInState> {
  if (window.apollo) {
    const s = await window.apollo.authStatus();
    return { owner: s.signedIn ? s.name ?? s.subject : null, pending: s.pending };
  }
  const body = (await (await authFetch("/auth/status")).json()) as WebStatus | null;
  // Only an explicit authenticated session with a subject counts; anything else is signed out.
  const o = body?.authenticated === true ? body.owner : undefined;
  const subject = text(o?.subject);
  return { owner: subject && (text(o?.name) ?? text(o?.username) ?? text(o?.email) ?? subject), pending: false };
}

/** Desktop: resolves with settings carrying the new ID token. Web: navigates to the core's `/auth/start` and never resolves. */
export async function ownerSignIn(): Promise<CoreSettings> {
  if (!window.apollo) {
    location.assign("/auth/start");
    return Promise.withResolvers<never>().promise;
  }
  const s = await window.apollo.signIn();
  if (!s.signedIn) throw new Error("sign-in did not complete");
  return window.apollo.getSettings();
}

/** Ends the session and returns fresh settings to reconnect with. */
export async function ownerSignOut(): Promise<CoreSettings> {
  if (window.apollo) await window.apollo.signOut();
  // The browser adds this page's Origin to a same-origin POST; the core refuses logout from any other origin.
  else await authFetch("/auth/logout", { method: "POST" });
  return loadSettings();
}

/**
 * What this client tells the core at hello. The desktop app adds its OS and hostname from its main process; a plain
 * browser says only that it is the web app, since nothing a page can read proves which machine it is on.
 */
export async function clientInfo(): Promise<ClientInfo_v1> {
  const bridge = window.apollo;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tz = zone ? { timeZone: zone } : {};
  if (!bridge) return { app: "web", ...tz };
  const info = await bridge.deviceInfo?.().catch(() => null);
  return info ? { app: "desktop", os: info.os, hostname: info.hostname, version: info.version, ...tz } : { app: "desktop", ...tz };
}

/** Only the desktop app reports its machine at hello; a browser or the iPhone app keeps the existing explicit choices. */
export const reportsMachine = (): boolean => !!window.apollo;

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const named = (v: unknown): v is { id: string; name: string } => !!v && typeof v === "object" && str((v as { id?: unknown }).id) && str((v as { name?: unknown }).name);

export type { NewWorkTarget };

/** A well-formed `client/newWork` target, else null (a status this client does not know yet). */
export function parseNewWork(raw: unknown): NewWorkTarget | null {
  const t = (raw as { target?: unknown } | null)?.target as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object") return null;
  if (t.status === "matched" && str(t.hostname) && str(t.connectionId) && str(t.connectionName))
    return { status: "matched", hostname: t.hostname, connectionId: t.connectionId, connectionName: t.connectionName };
  if (t.status === "ambiguous" && str(t.hostname) && Array.isArray(t.connections) && t.connections.every(named))
    return { status: "ambiguous", hostname: t.hostname, connections: t.connections.map(({ id, name }) => ({ id, name })) };
  if (t.status === "unmatched" && str(t.hostname) && Array.isArray(t.unverified) && t.unverified.every((u) => named(u) && typeof (u as { error?: unknown }).error === "string"))
    return { status: "unmatched", hostname: t.hostname, unverified: (t.unverified as { id: string; name: string; error: string }[]).map(({ id, name, error }) => ({ id, name, error })) };
  if (t.status === "unknown") return { status: "unknown", app: t.app === "desktop" || t.app === "web" || t.app === "ios" ? t.app : "unknown" };
  return null;
}

/** Asks the core where new work from this client defaults; an older core without `client/newWork` rejects. */
export async function newWorkTarget(call: Call): Promise<NewWorkTarget | null> {
  return parseNewWork(await call("client/newWork", {}));
}
