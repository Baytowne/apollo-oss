# @apollo/desktop

Electron shell around `apps/web`. The main process owns window state, OS notifications,
`apollo://` deep links, the core URL/token settings and the bundled local core; the web app owns everything else.

```sh
npm run build && npm start -w apps/desktop          # production bundle; starts this checkout's core as below
npm run dev:web    # in one terminal (Vite on http://127.0.0.1:5173)
npm run dev -w apps/desktop                         # loads the dev server
```

## Standalone app and its core

Apollo installs as one self-contained app: Electron, the web app, `packages/core` and every `plugins/*` with the
runtime dependencies `package-lock.json` pins for that OS/arch (including the Codex and Claude CLI binaries). It needs no
Node, repository, OMP, SSH, account or server.

While the profile's core URL is a plain `ws://` URL on this machine (a new profile's default), the app runs its own core:
its Electron binary with `ELECTRON_RUN_AS_NODE=1` on `packages/core/dist/bin.js --home <home>`, where home is
`APOLLO_HOME` or `~/.apollo` (the command-line core's home). Before starting it, the app reads `<home>/config.json`:

- missing: created with a random 256-bit `token`, `port` 7345 (or a free port when another program holds 7345, the
  profile's URL following it) and `plugins.disabled` = every bundled plugin whose manifest says `"offByDefault": true`
  (`freshDisabled`: they need a service or server set up first; Settings turns them on). `image-generate` stays on:
  with no provider set it draws through the ChatGPT sign-in;
- present without a token: a token is added, every other key kept; malformed: left alone, logged, no core.

The window says hello with the manual token if one is set, else that core token, so other local programs and pages
cannot drive the agent. The core listens on its configured host (127.0.0.1 by default); its output goes to
`<home>/logs/desktop-core.log` (5 MB, then `.old`). It stops when the app quits and restarts if it dies after running
30 s (an earlier exit, such as a taken port, is only logged). A profile pointed at a remote `wss://` core never starts or
touches the local one. Plugins forked by that core get `ELECTRON_RUN_AS_NODE` back from the plugin host; shell
commands and tools never inherit it.

## Packaging

```sh
npm run build
node scripts/package-desktop.mjs --platform win32    # apps/desktop/out/Apollo-Setup-<version>-win32-x64.exe
node scripts/package-desktop.mjs --platform darwin   # apps/desktop/out/darwin-arm64/, then on a Mac:
sh apps/desktop/out/darwin-arm64/make-dmg.sh         # Apollo.app + Apollo-<version>-darwin-arm64.dmg
```

Third-party packages come from the local install when it matches the lockfile, else from the lockfile's tarball checked
against its integrity hash; Electron for another platform is checked against `electron/checksums.json`, NSIS 3.11
against a pinned sha256 (all cached in `apps/desktop/out/cache`). Every plugin must be built.

- **Windows** (`installer/apollo.nsi`): per-user, no administrator rights, installs `Apollo.exe` (branded with the
  Apollo capsule icon and version resources) into `%LOCALAPPDATA%\Programs\Apollo`, a **Start Menu → Apollo** shortcut
  and an Apps & features uninstall entry. It refuses while Apollo runs and clears `%LOCALAPPDATA%\Apollo\app-updates`.
  It never touches the profile or core home. `/S` is silent.
  `scripts/install-windows-desktop.ps1 [-CoreUrl wss://…/rpc] [-SkipBuild]` builds it from source and runs it silently;
  `-CoreUrl` points the profile at a remote core, otherwise the profile's own choice is kept. The setup executable is
  not Authenticode-signed, so SmartScreen warns on other machines.
- **macOS** (`installer/make-dmg.sh`): `Apollo.app` with `Contents/MacOS/Apollo` and `Apollo Helper*.app` helpers, bundle
  id `com.example.apollo.desktop`, `apollo://` URL scheme. Without
  `SIGN_IDENTITY` it is ad-hoc signed (no hardened runtime: its library validation would refuse Electron's own framework
  without a team): it runs on the Mac that built it, but Gatekeeper blocks it elsewhere. A distributable DMG needs a
  "Developer ID Application" identity (`SIGN_IDENTITY=…`: hardened runtime with V8's JIT entitlements, every bundled
  Mach-O signed) and then `xcrun notarytool submit … --wait` and `xcrun stapler staple` on the DMG.

`node apps/desktop/scripts/smoke-packaged.mjs apps/desktop/out/win32-x64/Apollo.exe` runs the packaged app with a new
profile, core home and updates folder on an invisible desktop (no window shown, no focus taken) and checks over DevTools
that the window's bridge names the core the app started, that it refuses a wrong token, answers hello with the app's and
lists every bundled plugin as active (or disabled per the fresh defaults), and that quitting stops it. On a Mac,
`ELECTRON_RUN_AS_NODE=1 Apollo.app/Contents/MacOS/Apollo smoke-packaged.mjs --core-only Apollo.app` does the same
without a window, using the app's own `core.js`.

Open **Apollo** from Start. **Sign in with <name>** appears for a remote core that offers a sign-in: the desktop asks that core's `GET /auth/provider` (its `owner-auth` plugin's issuer, scope and `clients.desktop` id) and signs in there. A local core, or a core that offers none, shows no account sign-in. A packaged stable build running its own core has **Settings → Updates → Sign in with Bay ID** instead (`https://bayuniverse.com/oidc`, client `apollo-desktop`), used only for its release-channel updates; the bundled core itself never needs an account. Session tokens remain encrypted in `%APPDATA%\@apollo\desktop\settings.json`, separate from Apollo history-archive key escrow.

## Updates

The installed `package.json` "main" is `apps/desktop/dist/loader.js`, a small stable loader that never needs updating. On launch it runs the newest verified bundle under `%LOCALAPPDATA%\Apollo\app-updates\<version>\` (one with a `VERIFIED` marker holding its sha256 and no `BAD` marker), else the copy the installer bundled, by requiring that bundle's `apps/desktop/dist/main.js`; that file loads its sibling `apps/web/dist/index.html`.

The main process asks the core for `desktop/update/manifest` on launch, every 30 minutes and from **Settings → Updates → Check for updates**, with the same credential the window uses. A newer release is downloaded in the background through `desktop/update/bundle`, checked against the manifest's size and sha256, unpacked with `tar.exe` into a temp directory, renamed into place and only then marked `VERIFIED`. The window also asks for a check at once when it reconnects to a core that now runs another release (its `serverVersion` or `update/status` `current` changed, or an `update/changed` event says so).

A ready update says how it applies (`UpdateState.apply`). When the bundle's main-process files (every compiled file in `apps/desktop/dist` except maps, declarations and tests, plus `node_modules/jose`) hash the same as the running bundle's, it is a **reload**: the main process stays and the window loads the new bundle's `apps/web/dist/index.html` under the same trial (TRIAL first; a finished load writes GOOD; a failed load or 30 s without one writes BAD and loads the previous web root back; closing the window mid-swap abandons it, removing TRIAL without BAD). The next launch picks that bundle through the loader's normal newest-good selection; nothing else records it. Anything else is a **relaunch**. The app never relaunches by itself; the titlebar's one pill, **Update ready · Restart**, covers the core's staged release (`update/apply`, after which the app follows) and the app's own update. After an automatic core update a reload applies by itself only while no composer has unsent text; drafts and open chats are saved to `sessionStorage` before any reload and restored after it. In the app the snapshot is kept until the swap settles (the main process clears it once the new page is good or the previous one is back), so a timed-out swap does not lose them. The next normal launch also uses the update.

A bundle's first start must finish loading its window within 30 seconds; if `main.js` throws, the window fails, or the time runs out, the bundle is marked `BAD` and the app relaunches into the previous good bundle or the bundled copy. The two newest good bundles are kept; older ones are deleted, and a bad one keeps only its marker so it is never downloaded again. That bundle path is only for a profile on a remote core.

### Signed release channel

A packaged **stable** build whose profile runs its own core (the closed release from bayuniverse.com/apollo) updates from the signed release channel instead (`src/channel.ts`, `src/channel-apply.ts`, `src/sshsig.ts`). Apollo Canary and development builds take no channel updates; a profile on a remote core keeps the core path above.

- **When:** once about 30 s after launch, then about every 6 hours (jittered), sooner with doubling backoff after a failure, at once after signing in, and from **Settings → Updates → Check for updates**. Signed out, it makes no request and Settings → Updates says *Sign in to get updates* beside its **Sign in with Bay ID** button.
- **What it fetches:** `GET <base>/<platform>/latest/manifest.json` and `.sig`, then `GET <base>/<platform>/<version>/<artifact>` (Range-resumed), each with `Authorization: Bearer <Bay ID access token>`, `redirect: error`. `<base>` is `https://bayuniverse.com/api/apollo/release`; `APOLLO_UPDATE_BASE` overrides it for tests (https only, or http to loopback). Platforms: `win32-x64`, `darwin-arm64`. Nothing else is sent: no telemetry.
- **What it trusts:** the manifest's SSHSIG must verify over its exact bytes against the compiled-in `RELEASE_KEY` (`sk-ssh-ed25519@openssh.com`, `SHA256:SAyL8JfFs2WBY8ls8b0Axjn86d394a/DBtiics5FNpY`), namespace `apollo-release`, sha512 or sha256, with the key's user-presence flag set. Then: `schema` 1, `product` "apollo", this platform; `seq` not below the highest seen (kept in `<profile>/update-channel.json`; the same manifest again is fine, other contents under the same seq are not); `version` not older than this app and this app not older than `minVersion`. Past `expiresAt` nothing is offered and Settings says *updates stale*; the app keeps working.
- **Download:** the platform's one installer (`.exe` on Windows, `.zip` holding `Apollo.app` on macOS) goes to `<profile>/channel-updates/<version>/<name>.part`, resumes with `Range`, and is renamed into place and marked `VERIFIED` only when its size and sha256 match the signed manifest.
- **Install:** only on the owner's click. The titlebar shows **Update** (top right) once a verified installer is downloaded. The click re-hashes the file, starts a detached helper and exits the app and its core. Windows: PowerShell waits for every process running this `Apollo.exe`, runs the setup with `/S /D=<install folder>`, then reopens Apollo. macOS: the zip is unpacked and must pass `codesign --verify --deep --strict` with the requirement `identifier "com.example.apollo.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE00000"` (and report `TeamIdentifier=ABCDE00000`) before the app quits; the helper checks it again, swaps `Apollo.app` (restoring the old one if the move fails) and reopens it. Apollo must be in a folder it can write (e.g. /Applications), not run from the DMG.

| Env | Effect |
|---|---|
| `APOLLO_WEB_DEV=1` | load `http://127.0.0.1:5173` instead of `apps/web/dist/index.html` (set by `npm run dev`) |
| `APOLLO_NO_UPDATES=1` | the loader runs the bundled copy and updates stay off (the release channel too) |
| `APOLLO_UPDATE_BASE` | tests only: the release channel's base URL (https, or http to loopback) |
| `APOLLO_UPDATES_DIR` | where downloaded bundles live (default above; beside the profile on other platforms) |
| `APOLLO_HOME` | the bundled core's home (default `~/.apollo`) |
| `--user-data-dir=<dir>` | use another desktop profile; such a profile leaves the `apollo://` handler to the installed app |

## Renderer contract: `window.apollo`

The preload (`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`) exposes exactly
one global, and only when running inside the desktop app. The web app must feature-detect it
(`window.apollo?.…`) and keep working in a plain browser.

```ts
interface ApolloDesktopSettings {
  coreUrl: string;        // ws:// or wss:// URL; default "ws://127.0.0.1:7345/rpc"
  token: string | null;   // hello.token. Local core: the manual token, else the core's own. Remote: the sign-in token while signed in, else manual
}

interface ApolloDesktopBridge {
  getSettings(): Promise<ApolloDesktopSettings>;
  /** Partial update; omitted fields are kept. Rejects (nothing saved) on a non-ws(s) URL, a
   *  non-string token or a token > 4096 chars. A blank token is stored as null. Resolves to the saved settings. */
  setSettings(patch: Partial<ApolloDesktopSettings>): Promise<ApolloDesktopSettings>;
  signIn(): Promise<AuthStatus>;      // the core's sign-in: auth-code + PKCE in the system browser
  authProvider(): Promise<{ name: string } | null>; // what the configured core offers, or null
  signOut(): Promise<AuthStatus>;     // revoke the desktop session
  authStatus(): Promise<AuthStatus>;  // owner claims only; never refresh material
  /** Folder picker for installing a plugin; rejects unless called during a click or key press. null = cancelled. */
  choosePluginFolder(): Promise<string | null>;
  /** cb receives "apollo://thread/<threadId>". A link that arrived before the first subscriber
   *  (cold start from a link) is replayed to that subscriber. Returns an unsubscribe function. */
  onDeepLink(cb: (url: string) => void): () => void;
  /** Fired by the app menu's "Settings…" (Ctrl/Cmd+,). Returns an unsubscribe function. */
  onOpenSettings(cb: () => void): () => void;
  /** Shows an OS notification; clicking it focuses the window and emits the thread's deep link
   *  through onDeepLink. title is cut to 256 chars, body to 1024; threadId must match /^[A-Za-z0-9_-]{1,128}$/. */
  notify(n: { title: string; body: string; threadId: string }): Promise<void>;
  /** App updates (see Updates above). restart() rejects unless status is "ready". */
  updates?: {
    state(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    restart(): Promise<void>;
    onChange(cb: (state: UpdateState) => void): () => void;
  };
}

declare global {
  interface Window { apollo?: ApolloDesktopBridge }
}
```

What the web app is expected to do when `window.apollo` exists:

- **Startup:** call `getSettings()` and connect to `coreUrl` with `token`, instead of the
  `localStorage` values (`apollo.coreUrl`, `apollo.token`). Its Settings screen saves through
  `setSettings()` and reconnects with the returned values.
- **Notifications:** on `approval/requested` and `turn/ended` events for a thread that is not the
  focused one (or when `document.hasFocus()` is false), call `notify({ title, body, threadId })`.
  The main process does not filter; the renderer decides.
- **Deep links:** subscribe with `onDeepLink` once at startup and open the thread named by
  `url.slice("apollo://thread/".length)`.
- **Settings menu:** subscribe with `onOpenSettings` and open the Settings screen.

Requirements on the web build: Vite `base: "./"` so `dist/index.html` loads its assets over
`file://`, and the dev server on `127.0.0.1:5173` (the shell loads exactly that origin).

## Security

- Only the app page (the `apps/web/dist` directory, or the dev-server origin) may navigate in the
  window or call the IPC handlers; any other navigation or `window.open` is denied, and http(s)
  links open in the system browser.
- A manual development token is encrypted with Electron `safeStorage` when available
  (plaintext fallback in `settings.json`); sign-in refresh material is stored only when
  `safeStorage` is available and never sent to the renderer. An undecryptable token
  reads as `null`.
- `settings.json` lives in `app.getPath("userData")` and also holds the last window bounds.
