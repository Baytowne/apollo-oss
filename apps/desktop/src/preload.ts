// Sandboxed preload: CommonJS, and may only require "electron" — no local imports.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
// Type-only: erased at compile time, so the preload still requires nothing but "electron".
import type { AuthStatus } from "./auth.js";
import type { UpdateState } from "./updater.js";

interface DesktopSettings {
  coreUrl: string;
  token: string | null;
}

// A deep link can arrive before the web app subscribes (cold start via apollo://); hold the latest one.
const deepLinkListeners = new Set<(url: string) => void>();
let pendingDeepLink: string | null = null;

ipcRenderer.on("apollo:deep-link", (_event: IpcRendererEvent, url: unknown) => {
  if (typeof url !== "string") return;
  if (deepLinkListeners.size === 0) pendingDeepLink = url;
  for (const listener of deepLinkListeners) listener(url);
});

function requireFunction(cb: unknown): asserts cb is (...args: never[]) => void {
  if (typeof cb !== "function") throw new TypeError("callback must be a function");
}

contextBridge.exposeInMainWorld("apollo", {
  windowControls: process.platform === "win32" ? {
    minimize: (): Promise<void> => ipcRenderer.invoke("apollo:window-minimize"),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke("apollo:window-toggle-maximize"),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke("apollo:window-is-maximized"),
    close: (): Promise<void> => ipcRenderer.invoke("apollo:window-close"),
    onMaximizeChanged: (cb: (value: boolean) => void): (() => void) => {
      requireFunction(cb);
      const listener = (_event: IpcRendererEvent, value: boolean) => cb(value);
      ipcRenderer.on("apollo:window-maximized", listener);
      return () => void ipcRenderer.removeListener("apollo:window-maximized", listener);
    },
  } : undefined,
  getSettings: (): Promise<DesktopSettings> => ipcRenderer.invoke("apollo:get-settings"),
  setSettings: (patch: Partial<DesktopSettings>): Promise<DesktopSettings> => ipcRenderer.invoke("apollo:set-settings", patch),
  /** This machine's OS and hostname from the main process, sent to the core at hello. */
  deviceInfo: (): Promise<{ os: "windows" | "macos" | "linux"; hostname: string; version: string }> => ipcRenderer.invoke("apollo:device-info"),
  notify: (n: { title: string; body: string; threadId: string }): Promise<void> => ipcRenderer.invoke("apollo:notify", n),
  /** Where the next download's Save dialog opens (null: the usual place). The owner still confirms the location. */
  prepareDownload: (folder: string | null): Promise<void> => ipcRenderer.invoke("apollo:prepare-download", folder),
  /** Default download folder per project, kept on this machine. */
  downloadFolders: (): Promise<Record<string, string>> => ipcRenderer.invoke("apollo:download-folders"),
  chooseDownloadFolder: (project: string): Promise<Record<string, string>> =>
    navigator.userActivation.isActive ? ipcRenderer.invoke("apollo:choose-download-folder", project) : Promise.reject(new Error("chooseDownloadFolder needs a user click")),
  clearDownloadFolder: (project: string): Promise<Record<string, string>> => ipcRenderer.invoke("apollo:clear-download-folder", project),
  signIn: (): Promise<AuthStatus> => ipcRenderer.invoke("apollo:sign-in"),
  signOut: (): Promise<AuthStatus> => ipcRenderer.invoke("apollo:sign-out"),
  authStatus: (): Promise<AuthStatus> => ipcRenderer.invoke("apollo:auth-status"),
  authProvider: (): Promise<{ name: string } | null> => ipcRenderer.invoke("apollo:auth-provider"),
  /** Folder picker for installing a plugin; only honoured during a click or key press (user activation), never on its own. */
  choosePluginFolder: (): Promise<string | null> =>
    navigator.userActivation.isActive ? ipcRenderer.invoke("apollo:choose-plugin-folder") : Promise.reject(new Error("choosePluginFolder needs a user click")),
  onDeepLink: (cb: (url: string) => void): (() => void) => {
    requireFunction(cb);
    deepLinkListeners.add(cb);
    if (pendingDeepLink !== null) {
      const url = pendingDeepLink;
      pendingDeepLink = null;
      cb(url);
    }
    return () => void deepLinkListeners.delete(cb);
  },
  updates: {
    state: (): Promise<UpdateState> => ipcRenderer.invoke("apollo:update-state"),
    check: (): Promise<UpdateState> => ipcRenderer.invoke("apollo:update-check"),
    /** Applies the ready update: in this window when its `apply` is "reload", else by relaunching. `reloadOnly` never relaunches. */
    restart: (opts?: { reloadOnly?: boolean }): Promise<{ applied: "reload" | "relaunch" }> =>
      ipcRenderer.invoke("apollo:update-restart", { reloadOnly: opts?.reloadOnly === true }),
    onChange: (cb: (state: UpdateState) => void): (() => void) => {
      requireFunction(cb);
      const listener = (_event: IpcRendererEvent, state: UpdateState) => cb(state);
      ipcRenderer.on("apollo:update-changed", listener);
      return () => void ipcRenderer.removeListener("apollo:update-changed", listener);
    },
  },
  onOpenSettings: (cb: () => void): (() => void) => {
    requireFunction(cb);
    const listener = () => cb();
    ipcRenderer.on("apollo:open-settings", listener);
    return () => void ipcRenderer.removeListener("apollo:open-settings", listener);
  },
  /** The local core took the account sign-in (or lost it): the models it offers may have changed. */
  onModelsChanged: (cb: () => void): (() => void) => {
    requireFunction(cb);
    const listener = () => cb();
    ipcRenderer.on("apollo:models-changed", listener);
    return () => void ipcRenderer.removeListener("apollo:models-changed", listener);
  },
});
