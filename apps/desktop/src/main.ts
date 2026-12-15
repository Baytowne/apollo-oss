import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { fetchSignInProvider, isAuthCallback, OwnerSignIn, type SignInConfig } from "./auth.js";
import { coreHome, freshDisabled, loopbackPort, prepareLocalCore, spawnLocalCore, type LocalCore } from "./core.js";
import { findDeepLink, parseDeepLink, parseNotifyRequest, threadLink } from "./input.js";
import { SettingsStore, validFolder, type DesktopSettings } from "./settings.js";
import { coreUrlOn, productFrom, profileDir } from "./product.js";
import { applyInPlace, applyMode, RELOAD_KEY, runningOnTrial, webIndexOf } from "./inplace.js";
import { rpcSource, Updater } from "./updater.js";
import { BAY_ID, chooseUpdates, isAccountBuild, scheduleChecks, SeqStore, SignedChannelSource } from "./channel.js";
import { prepareInstall } from "./channel-apply.js";
import { onRescueOrigin, rescueUrlFor, unreachablePage } from "./rescue.js";
import { coreCall, TokenPush } from "./token-push.js";
import { watchRenderer } from "./renderer-health.js";

const DEV = process.env.APOLLO_WEB_DEV === "1";
/** Stable Apollo, or Apollo Canary installed beside it: its own name, profile, core home, port and notification id. */
const PRODUCT = productFrom(app.getName());
app.setName(PRODUCT.name);
const DEV_URL = "http://127.0.0.1:5173";
// The bundle whose main process this is; its main-process files are what an update must match to apply in place.
const MAIN_DIR = resolve(__dirname, "../../..");
const MAIN_VERSION = process.env.APOLLO_APP_VERSION ?? "bundled";
/** The web app the window shows: this bundle's, until an in-place update swaps in a newer bundle's. */
let webIndex = webIndexOf(MAIN_DIR);
const webRootUrl = (index: string) => pathToFileURL(dirname(index)).href + "/";
/** Pages whose IPC is trusted: the current web root, plus the one a swap is loading. */
let trustedRoots = [webRootUrl(webIndex)];
let swapping = false;
// The installed app's root, even while a downloaded update bundle runs; a source checkout's root in development.
const APP_ROOT = app.isPackaged ? app.getAppPath() : resolve(__dirname, "../../..");
/** A core that dies after running this long is restarted; one that dies sooner (e.g. its port is taken) is not. */
const CORE_RESTART_AFTER_MS = 30_000;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;

// Keep the existing desktop profile separate from the Apollo archive-key escrow. `--user-data-dir` picks another profile.
const userData = app.commandLine.hasSwitch("user-data-dir") ? app.getPath("userData") : profileDir(app.getPath("appData"), PRODUCT);
mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
const settings = new SettingsStore(join(userData, "settings.json"), safeStorage, coreUrlOn(PRODUCT.port));
/** Set by `apollo:prepare-download` just before the page starts a download; used once, by the next one. */
let nextDownloadFolder: { folder: string; until: number } | null = null;

function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** Opens each download's Save dialog in the suggested folder, when one was set for it and exists here. */
function suggestDownloadFolders(): void {
  session.defaultSession.on("will-download", (_event, item) => {
    const hint = nextDownloadFolder;
    nextDownloadFolder = null;
    if (!hint || Date.now() > hint.until || !isFolder(hint.folder)) return;
    item.setSaveDialogOptions({ defaultPath: join(hint.folder, item.getFilename()) });
  });
}
const liveNotifications = new Set<Notification>();
let win: BrowserWindow | null = null;
let pendingLink: string | null = findDeepLink(process.argv);
let core: ChildProcess | null = null;
let localCore: Promise<LocalCore | null> | null = null;
let quitting = false;

function log(message: string): void {
  console.error(`[apollo:desktop] ${message}`);
}

// What the configured core offers at /auth/provider, cached per core URL; a failed lookup is retried next time.
const providers = new Map<string, Promise<SignInConfig | null>>();
/** A public build ships `account.json` beside the app: Bay ID is what proves access, so it is always offered. */
const ACCOUNT_REQUIRED = isAccountBuild(app.getAppPath());
function signInProvider(): Promise<SignInConfig | null> {
  const { coreUrl } = settings.getSettings();
  // The bundled core on this machine never needs an account for itself. A public build's account.json says access is
  // decided by Bay ID; otherwise only a release-channel build signs in (for updates).
  if (ACCOUNT_REQUIRED) return Promise.resolve(BAY_ID);
  if (loopbackPort(coreUrl) !== null) return Promise.resolve(updatePlan.kind === "channel" ? BAY_ID : null);
  let found = providers.get(coreUrl);
  if (!found) {
    found = fetchSignInProvider(coreUrl).catch((err: unknown) => {
      providers.delete(coreUrl);
      log(`sign-in lookup failed: ${err instanceof Error ? err.message : "unknown error"}`);
      return null;
    });
    providers.set(coreUrl, found);
  }
  return found;
}

const auth = new OwnerSignIn({ store: settings, openExternal: (url) => shell.openExternal(url), log, provider: signInProvider });

// Models shared with this account: the sign-in's access token goes to the local core only (memory there, never disk).
const tokenPush = new TokenPush({
  // The window read the model list when it connected, possibly before the core had the token: it reads it again.
  onDelivered: () => {
    if (win && !win.isDestroyed()) win.webContents.send("apollo:models-changed");
  },
  session: async () => ((await localCoreFor(settings.getSettings().coreUrl)) === null ? null : auth.accessSession()),
  send: async (params) => {
    const s = settings.getSettings();
    const local = await localCoreFor(s.coreUrl);
    if (local === null) return false;
    await coreCall(s.coreUrl, s.token ?? local.token, "bayid/token/set", params);
    return true;
  },
  log,
});
let stopTokenPush: (() => void) | null = null;

// A profile on a remote core takes app bundles from that core (`desktop/update/*`; the stable loader sets
// APOLLO_UPDATES_DIR when it started this bundle). A packaged stable build running its own core takes the next full
// installer from the signed release channel (channel.ts). Canary and development builds take neither.
const localAtStart = loopbackPort(settings.getSettings().coreUrl) !== null;
const updatePlan = chooseUpdates({
  product: PRODUCT.id,
  packaged: app.isPackaged,
  dev: DEV,
  localCore: localAtStart,
  loaderRoot: process.env.APOLLO_UPDATES_DIR ?? null,
  platform: process.platform,
  arch: process.arch,
  env: process.env,
});
const updatesDir = updatePlan.kind === "core" ? updatePlan.root : null;
/** Downloaded installers, in the profile; the seq of the newest manifest seen sits beside it, outside any update. */
const channelRoot = updatePlan.kind === "channel" ? join(userData, "channel-updates") : null;
const sendUpdate = (state: ReturnType<Updater["get"]>) => win?.webContents.send("apollo:update-changed", state);
const updater =
  updatePlan.kind === "channel"
    ? new Updater({
        root: channelRoot,
        source: "channel",
        current: app.getVersion(),
        applyMode: () => "install",
        connect: async () =>
          new SignedChannelSource({
            base: updatePlan.base,
            platform: updatePlan.platform,
            current: app.getVersion(),
            accessToken: () => auth.accessToken(),
            seen: new SeqStore(join(userData, "update-channel.json")),
            log,
          }),
        onChange: sendUpdate,
        log,
      })
    : new Updater({
        root: updatesDir,
        current: MAIN_VERSION,
        applyMode: (version) => (updatesDir === null ? "relaunch" : applyMode(MAIN_DIR, join(updatesDir, version), runningOnTrial(MAIN_DIR, MAIN_VERSION))),
        protect: () => [MAIN_VERSION],
        ...(updatePlan.kind === "off" && { disabledReason: updatePlan.reason }),
        connect: async () => {
          const s = await withHelloToken(settings.getSettings());
          return rpcSource(s.coreUrl, s.token);
        },
        onChange: sendUpdate,
        log,
      });
let stopChannelChecks: (() => void) | null = null;

/** Stops the core and exits now, for the installer helper that waits for this app to be gone. */
function exitForInstall(): void {
  quitting = true;
  stopChannelChecks?.();
  updater.stop();
  core?.kill();
  core = null;
  app.exit(0);
}

/** The owner clicked Update: check the downloaded installer, start the helper, exit. The helper reopens Apollo. */
async function installChannelUpdate(version: string): Promise<{ applied: "relaunch" }> {
  if (channelRoot === null) throw new Error("this install takes no channel updates");
  const plan = await prepareInstall(join(channelRoot, version), {
    platform: process.platform,
    execPath: process.execPath,
    pid: process.pid,
    env: process.env,
    spawn: (command, args, options) => spawn(command, args, options),
    run: (command, args) =>
      new Promise((done) =>
        execFile(command, args, { timeout: 120_000, windowsHide: true }, (err, stdout, stderr) =>
          done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
        ),
      ),
  });
  log(`installing ${version}: ${plan.command}`);
  plan.launch();
  setImmediate(exitForInstall);
  return { applied: "relaunch" };
}

/**
 * The local core's home settings (token, port), prepared once; null for a URL off this machine or at another port.
 * A malformed core config is logged and left alone, so the renderer just fails to connect, as the core would refuse it too.
 */
async function localCoreFor(coreUrl: string): Promise<LocalCore | null> {
  const port = loopbackPort(coreUrl);
  if (port === null) return null;
  localCore ??= prepareLocalCore(coreHome(process.env, PRODUCT.homeDir), PRODUCT.port, freshDisabled(APP_ROOT)).catch((err: Error) => {
    localCore = null;
    log(`local core config unreadable: ${err.message}`);
    return null;
  });
  const local = await localCore;
  return local?.port === port ? local : null;
}

/** Consecutive core runs shorter than CORE_RESTART_AFTER_MS; sets the wait before the next start. */
let coreQuickExits = 0;

/**
 * Starts the bundled core when the settings name a core on this machine and it is not already running. A profile still
 * on the default URL follows the port its core home uses (a fresh home avoids a port another program holds).
 */
async function ensureLocalCore(): Promise<void> {
  let { coreUrl } = settings.getSettings();
  if (core !== null || quitting || loopbackPort(coreUrl) === null) return;
  if (coreUrl === coreUrlOn(PRODUCT.port) && (await localCoreFor(coreUrl)) === null) {
    const port = (await localCore)?.port;
    if (port !== undefined) coreUrl = settings.setSettings({ coreUrl: `ws://127.0.0.1:${port}/rpc` }).coreUrl;
  }
  const target = await localCoreFor(coreUrl);
  if (target === null || core !== null || quitting) return;
  const child = spawnLocalCore(APP_ROOT, target);
  if (child === null) return log(`no bundled core under ${APP_ROOT}; connecting to ${coreUrl} as is`);
  const started = Date.now();
  core = child;
  log(`local core started (pid ${child.pid}, home ${target.home})`);
  // A fresh core holds no sign-in token; the push retries until it listens.
  void tokenPush.reset();
  child.on("error", (err) => log(`local core failed to start: ${err.message}`));
  child.on("exit", (code, signal) => {
    if (core === child) core = null;
    if (quitting) return;
    log(`local core exited (${code ?? signal}); see ${join(target.home, "logs", "desktop-core.log")}`);
    if (Date.now() - started >= CORE_RESTART_AFTER_MS) {
      coreQuickExits = 0;
      void ensureLocalCore();
      return;
    }
    // A core that dies soon after starting is started again, more and more slowly (2 s up to a minute), never given
    // up on: left alone, the window sat on "Connecting…" until Apollo was closed and reopened.
    const wait = Math.min(60_000, 2_000 * 2 ** coreQuickExits++);
    log(`local core ran under ${CORE_RESTART_AFTER_MS / 1000} s; starting it again in ${wait / 1000} s`);
    setTimeout(() => void ensureLocalCore(), wait).unref();
  });
}

/**
 * The `hello` token the renderer and updater use: for the bundled core, a manual token or else the core's own; for
 * another core, the current sign-in token while signed in, else the manual one.
 */
async function withHelloToken(current: DesktopSettings): Promise<DesktopSettings> {
  const local = await localCoreFor(current.coreUrl);
  if (local !== null) return { ...current, token: current.token ?? local.token };
  const idToken = await auth.idToken();
  return idToken === null ? current : { ...current, token: idToken };
}

/** The browser's redirect back to `apollo://auth/callback`; never routed as a thread link. */
function receiveAuthCallback(url: string): void {
  auth.handleCallback(url);
  if (app.isReady()) focusWindow();
}

function isAppUrl(url: string): boolean {
  if (DEV) {
    try {
      return new URL(url).origin === DEV_URL;
    } catch {
      return false;
    }
  }
  return trustedRoots.some((root) => url.startsWith(root));
}

/**
 * Applies the ready update: a web-only one loads into this window under the bundle trial (falling back to the web app
 * shown now if it fails), any other relaunches. `reloadOnly` (an automatic apply) never relaunches.
 */
async function applyUpdate(reloadOnly: boolean): Promise<{ applied: "reload" | "relaunch" }> {
  const state = updater.get();
  if (state.status !== "ready" || state.available === null) throw new Error("no update is ready");
  if (state.apply === "install") {
    if (reloadOnly) throw new Error("this update needs the app to restart");
    return installChannelUpdate(state.available);
  }
  if (state.apply !== "reload" || updatesDir === null || win === null) {
    if (reloadOnly) throw new Error("this update needs the app to restart");
    app.relaunch();
    app.exit(0);
    return { applied: "relaunch" };
  }
  if (swapping) throw new Error("an update is already being applied");
  swapping = true;
  const w = win;
  const previousIndex = webIndex;
  try {
    const result = await applyInPlace({
      host: { loadFile: (path) => w.loadFile(path), isDestroyed: () => w.isDestroyed() },
      bundle: { version: state.available, dir: join(updatesDir, state.available) },
      previousIndex,
      // While a page loads, the one it replaces may still be talking; both are this app's.
      onWebRoot: (index) => {
        webIndex = index;
        trustedRoots = [...new Set([webRootUrl(index), ...trustedRoots])];
      },
      // The page now showing has restored the drafts saved before the swap; only now is the snapshot done with.
      onSettled: () => {
        if (!w.isDestroyed()) w.webContents.executeJavaScript(`sessionStorage.removeItem(${JSON.stringify(RELOAD_KEY)})`).catch((e: Error) => log(`could not clear the saved drafts: ${e.message}`));
      },
      log,
    });
    trustedRoots = [webRootUrl(webIndex)];
    if (!result.ok) throw new Error(`the update failed to load (${result.reason}); still on ${state.current}`);
    updater.adopt(result.version);
    return { applied: "reload" };
  } finally {
    swapping = false;
  }
}

/** IPC is only honoured from the app's own window showing the app's own page. */
function assertTrusted(event: IpcMainInvokeEvent): void {
  if (win === null || event.sender !== win.webContents || !isAppUrl(event.senderFrame?.url ?? "")) {
    throw new Error("untrusted IPC sender");
  }
}

function openExternal(url: string): void {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
}

let rescueWin: BrowserWindow | null = null;
const rescueUrl = () => rescueUrlFor(settings.getSettings().coreUrl);

/**
 * The rescue page in its own window, so the owner can restart or roll back a frozen core without leaving the app. It gets no
 * preload and its own session: it is a web page on the Mac, not part of the app, and never sees the app's IPC or token.
 */
function openRescue(): void {
  const url = rescueUrl();
  if (!url) {
    void dialog.showMessageBox({ type: "info", title: "Apollo Rescue", message: "This core has no rescue page.", detail: "The rescue page is on the Mac that runs the core, reached over Tailscale (wss://) or on the Mac itself." });
    return;
  }
  if (rescueWin && !rescueWin.isDestroyed()) {
    if (rescueWin.isMinimized()) rescueWin.restore();
    rescueWin.show();
    rescueWin.focus();
    void rescueWin.loadURL(url).catch(() => undefined);
    return;
  }
  const w = new BrowserWindow({
    width: 1000,
    height: 820,
    minWidth: 420,
    minHeight: 480,
    backgroundColor: "#171717",
    title: "Apollo Rescue",
    autoHideMenuBar: true,
    ...(process.platform === "win32" ? { icon: join(__dirname, "../assets/Apollo.ico") } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: "persist:apollo-rescue" },
  });
  rescueWin = w;
  w.on("closed", () => {
    if (rescueWin === w) rescueWin = null;
  });
  w.on("page-title-updated", (event) => event.preventDefault());
  w.webContents.on("will-navigate", (event, next) => {
    if (onRescueOrigin(next, rescueUrl())) return;
    event.preventDefault();
    openExternal(next);
  });
  w.webContents.setWindowOpenHandler(({ url: next }) => {
    openExternal(next);
    return { action: "deny" };
  });
  w.webContents.on("did-fail-load", (_event, code, reason, failed, mainFrame) => {
    // -3 is an aborted load (a newer navigation replaced it), not a failure.
    if (!mainFrame || code === -3 || !onRescueOrigin(failed, url)) return;
    log(`rescue page did not load: ${reason} (${code})`);
    void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(unreachablePage(url, `${reason} (${code})`))}`).catch(() => undefined);
  });
  void w.loadURL(url).catch(() => undefined);
}

function focusWindow(): BrowserWindow {
  const w = win ?? createWindow();
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  return w;
}

function deliverLink(url: string): void {
  if (!app.isReady()) {
    pendingLink = url;
    return;
  }
  const w = focusWindow();
  if (w.webContents.isLoading()) pendingLink = url;
  else w.webContents.send("apollo:deep-link", url);
}

function createWindow(): BrowserWindow {
  const saved = settings.getBounds();
  const onScreen =
    saved?.x !== undefined &&
    saved.y !== undefined &&
    screen.getAllDisplays().some(({ workArea: a }) => {
      const x = saved.x!;
      const y = saved.y!;
      return x < a.x + a.width && x + saved.width > a.x && y < a.y + a.height && y + saved.height > a.y;
    });

  const w = new BrowserWindow({
    width: Math.max(saved?.width ?? 1440, MIN_WIDTH),
    height: Math.max(saved?.height ?? 900, MIN_HEIGHT),
    ...(onScreen ? { x: saved!.x, y: saved!.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: "#171717",
    title: PRODUCT.name,
    ...(process.platform === "win32" ? { icon: join(__dirname, "../assets/Apollo.ico"), frame: false } : {}),
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, "preload.js"),
    },
  });
  win = w;
  if (saved?.maximized) w.maximize();
  w.once("ready-to-show", () => w.show());
  w.on("maximize", () => w.webContents.send("apollo:window-maximized", true));
  w.on("unmaximize", () => w.webContents.send("apollo:window-maximized", false));

  w.on("close", () => {
    try {
      settings.setBounds({ ...w.getNormalBounds(), maximized: w.isMaximized() });
    } catch (err) {
      log(`could not save window bounds: ${(err as Error).message}`);
    }
  });
  w.on("closed", () => {
    if (win === w) win = null;
  });
  // A crashed page reloads itself instead of leaving a blank window; crashes, hangs and page errors go to renderer.log.
  watchRenderer(w.webContents, join(app.getPath("logs"), "renderer.log"), log);

  w.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (onRescueOrigin(url, rescueUrl())) openRescue();
    else openExternal(url);
  });
  // A sandboxed frame (a ```widget, an artifact) never navigates off the app: from file:// the web app has no page CSP
  // whose frame-src would stop it, so a page's script could otherwise load a remote URL into its own frame.
  w.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || isAppUrl(event.url) || event.url === "about:blank" || event.url.startsWith("about:srcdoc")) return;
    event.preventDefault();
  });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (onRescueOrigin(url, rescueUrl())) openRescue();
    else openExternal(url);
    return { action: "deny" };
  });
  w.webContents.on("did-finish-load", () => {
    if (pendingLink === null) return;
    w.webContents.send("apollo:deep-link", pendingLink);
    pendingLink = null;
  });

  const index = webIndex;
  // A public build tells the page an account is required, so it holds the sign-in screen without having to ask the
  // main process (which answers an IPC call only after the page has mounted).
  const load = DEV ? w.loadURL(DEV_URL) : w.loadFile(index, ACCOUNT_REQUIRED ? { query: { account: "required" } } : undefined);
  load.catch((err: Error) =>
    log(DEV ? `could not load ${DEV_URL} (is the web dev server running?): ${err.message}` : `could not load ${index} (run npm run build -w apps/web): ${err.message}`),
  );
  return w;
}

function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: PRODUCT.name,
        submenu: [
          {
            label: "Settings…",
            accelerator: "CmdOrCtrl+,",
            click: () => focusWindow().webContents.send("apollo:open-settings"),
          },
          // Also in the command palette (Ctrl+K), since Windows hides this menu behind the custom title bar.
          { label: "Rescue Page…", click: () => openRescue() },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      { role: "editMenu" },
      { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }] },
    ]),
  );
}

function registerIpc(): void {
  ipcMain.handle("apollo:get-settings", async (event) => {
    assertTrusted(event);
    return withHelloToken(settings.getSettings());
  });
  ipcMain.handle("apollo:set-settings", async (event, patch: unknown) => {
    assertTrusted(event);
    // The renderer echoes getSettings() back; never persist a token it was handed (a sign-in token or the local core's) as the manual one.
    const injected = (await withHelloToken({ ...settings.getSettings(), token: null })).token;
    if (injected !== null && patch !== null && typeof patch === "object" && "token" in patch && patch.token === injected) {
      const { token: _injected, ...rest } = patch;
      patch = rest;
    }
    settings.setSettings(patch);
    await ensureLocalCore();
    return withHelloToken(settings.getSettings());
  });
  // What this machine is, for the core's device context: read here, where Node can, not guessed from the page.
  ipcMain.handle("apollo:device-info", (event) => {
    assertTrusted(event);
    const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
    return { os, hostname: hostname(), version: app.getVersion() };
  });
  ipcMain.handle("apollo:sign-in", async (event) => {
    assertTrusted(event);
    const status = await auth.signIn();
    // Signed in now: the release channel checks at once instead of at its next turn.
    if (updatePlan.kind === "channel" && status.signedIn) void updater.check();
    void tokenPush.push();
    return status;
  });
  ipcMain.handle("apollo:choose-plugin-folder", async (event) => {
    assertTrusted(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, { title: "Choose a plugin folder", properties: ["openDirectory"] });
    return canceled ? null : (filePaths[0] ?? null);
  });
  ipcMain.handle("apollo:sign-out", async (event) => {
    assertTrusted(event);
    const status = await auth.signOut();
    // Signed out: the release channel's state says so at once (that check makes no request).
    if (updatePlan.kind === "channel") void updater.check();
    void tokenPush.push();
    return status;
  });
  ipcMain.handle("apollo:auth-status", (event) => {
    assertTrusted(event);
    return auth.status();
  });
  // The name of the sign-in the configured core offers, or null (local core, none offered, or unreachable).
  ipcMain.handle("apollo:auth-provider", async (event) => {
    assertTrusted(event);
    const p = await signInProvider();
    return p === null ? null : { name: p.name };
  });
  ipcMain.handle("apollo:window-minimize", (event) => { assertTrusted(event); win?.minimize(); });
  ipcMain.handle("apollo:window-toggle-maximize", (event) => {
    assertTrusted(event);
    if (win?.isMaximized()) win.unmaximize(); else win?.maximize();
    return win?.isMaximized() ?? false;
  });
  ipcMain.handle("apollo:window-is-maximized", (event) => { assertTrusted(event); return win?.isMaximized() ?? false; });
  ipcMain.handle("apollo:window-close", (event) => { assertTrusted(event); win?.close(); });
  ipcMain.handle("apollo:update-state", (event) => { assertTrusted(event); return updater.get(); });
  ipcMain.handle("apollo:update-check", (event) => { assertTrusted(event); return updater.check(); });
  ipcMain.handle("apollo:update-restart", (event, opts: unknown) => {
    assertTrusted(event);
    const reloadOnly = opts !== null && typeof opts === "object" && (opts as { reloadOnly?: unknown }).reloadOnly === true;
    return applyUpdate(reloadOnly);
  });
  // Suggested folder for the next download's Save dialog. It only picks where the dialog opens; the owner still
  // confirms (or changes) the location, and a folder that is missing on this machine falls back to the usual place.
  ipcMain.handle("apollo:prepare-download", (event, raw: unknown) => {
    assertTrusted(event);
    const folder = validFolder(raw);
    nextDownloadFolder = folder ? { folder, until: Date.now() + 120_000 } : null;
  });
  ipcMain.handle("apollo:download-folders", (event) => { assertTrusted(event); return settings.getDownloadFolders(); });
  ipcMain.handle("apollo:choose-download-folder", async (event, raw: unknown) => {
    assertTrusted(event);
    const project = typeof raw === "string" ? raw : "";
    const current = settings.getDownloadFolders()[project];
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, { title: "Default download folder for this project", ...(current ? { defaultPath: current } : {}), properties: ["openDirectory", "createDirectory"] });
    return canceled || !filePaths[0] ? settings.getDownloadFolders() : settings.setDownloadFolder(project, filePaths[0]);
  });
  ipcMain.handle("apollo:clear-download-folder", (event, raw: unknown) => {
    assertTrusted(event);
    return settings.setDownloadFolder(typeof raw === "string" ? raw : "", null);
  });

  ipcMain.handle("apollo:notify", (event, raw: unknown) => {
    assertTrusted(event);
    const { title, body, threadId } = parseNotifyRequest(raw);
    if (!Notification.isSupported()) return;
    // Held until clicked/closed so Windows does not garbage-collect it and drop the click handler.
    const note = new Notification({ title, body });
    liveNotifications.add(note);
    note.on("click", () => {
      liveNotifications.delete(note);
      deliverLink(threadLink(threadId));
    });
    note.on("close", () => liveNotifications.delete(note));
    note.show();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // An alternate profile (--user-data-dir: tests, a second copy) and Apollo Canary never take the machine's apollo:// links
  // from the installed app.
  if (!PRODUCT.protocol) log(`${PRODUCT.name}: apollo:// links stay with the stable app`);
  else if (app.commandLine.hasSwitch("user-data-dir")) log("alternate profile: apollo:// links stay with the installed app");
  else if (process.defaultApp && process.argv[1] !== undefined) app.setAsDefaultProtocolClient("apollo", process.execPath, [resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient("apollo");
  if (process.platform === "win32") app.setAppUserModelId(PRODUCT.aumid);

  app.on("second-instance", (_event, argv) => {
    const callback = argv.find(isAuthCallback);
    if (callback !== undefined) return receiveAuthCallback(callback);
    const link = findDeepLink(argv);
    if (link) deliverLink(link);
    else if (app.isReady()) focusWindow();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (isAuthCallback(url)) return receiveAuthCallback(url);
    const link = parseDeepLink(url);
    if (link) deliverLink(link);
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = "dark";
    // Before the window: its first getSettings() must already name the port and token of the core starting here.
    await ensureLocalCore();
    registerIpc();
    suggestDownloadFolders();
    buildMenu();
    createWindow();
    if (updatePlan.kind === "channel") stopChannelChecks = scheduleChecks(() => updater.check());
    else updater.start();
    stopTokenPush = tokenPush.start();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("will-quit", () => {
    quitting = true;
    stopChannelChecks?.();
    stopTokenPush?.();
    updater.stop();
    core?.kill();
    core = null;
  });
}
