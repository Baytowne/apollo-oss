# apollo: the Apollo terminal client

A terminal front end for an Apollo core, styled and controlled like omp. It talks to a core over the core's WebSocket JSON-RPC, as the desktop and web clients do; the core never runs inside this process.

This folder is its own Bun project, outside the root npm workspaces. It needs Bun 1.4.4 or newer. It shares a few desktop modules by source path (`apps/desktop/src/channel-manifest.ts`, `sshsig.ts`, `token-push.ts`, `core.ts`), so the release channel's rules, the shared-models hand-over and the home a local core gets are the desktop's own.

## Install (release builds)

Every public Apollo release ships the terminal client beside the desktop installers, in the same signed release manifests: `apollo-cli-<version>-win32-x64.zip` and `apollo-cli-<version>-darwin-arm64.tar.gz`. The install commands on bayuniverse.com/apollo (served from the website, `/api/apollo/cli/install.ps1` and `install.sh`; the scripts live with the website, not here) download one with a Bay ID access token and flatten its top-level `apollo-cli/` folder into a version folder:

- Windows: `%LOCALAPPDATA%\Apollo\cli\<version>\bin\apollo.exe`; `current` is a directory junction to `<version>`; the user Path has `%LOCALAPPDATA%\Apollo\cli\current\bin`.
- macOS: `~/.local/share/apollo-cli/<version>/bin/apollo`; `current` is a relative symlink to `<version>`; `~/.local/bin/apollo` links to `current/bin/apollo`.

Each version folder has `.apollo-cli-sha256` (its archive's sha256). The archive holds:

```
apollo-cli/bin/apollo(.exe)            the launcher (bun build --compile), with pi_natives.<platform>.node beside it
apollo-cli/core/node(.exe)             Node 24 LTS (scripts/package-cli.mjs pins the version and its sha256)
apollo-cli/core/app/                   packages/core, the public plugins and their pinned runtime dependencies
apollo-cli/account.json                the public sign-in: Bay ID (https://bayuniverse.com/oidc), client apollo-cli
```

`apollo update` installs the latest release the same way (see below); `apollo update --rollback` points `current` back at the previous version.

## Run from source

```
bun install
bun src/main.ts                      # open a chat in this folder (local core)
bun src/main.ts "prompt"             # open and send
bun src/main.ts -p "prompt"          # print mode: stream the reply to stdout
bun src/main.ts --core wss://host:8443/rpc
```

Local mode uses the Apollo home `--home <dir>` (default `~/.apollo` or `APOLLO_HOME`), so it shares chats with a desktop install. If a core already serves that home's port (the desktop's, say), apollo attaches to it; otherwise it starts one: `APOLLO_CORE_BIN` if set, else a release build's bundled engine (`core/node` running `core/app/packages/core/dist/bin.js`), else this checkout's `packages/core/dist/bin.js` with `node` from PATH (`APOLLO_NODE` picks the node binary). A home that has no `config.json` yet is made as the desktop makes it: a random hello token and plugins marked `offByDefault` off. A core apollo started stops when apollo exits, unless another client is connected to it.

A release build carries `account.json`. In local mode it is apollo's own Bay ID sign-in (`apollo login` / `apollo logout` without `--core`, and `/login` / `/logout`), kept in the OS credential store like any other. It is never sent in the local core's `hello` (that uses the home's token). When apollo started the core itself, the sign-in's access token is handed to it with `bayid/token/set`, as the desktop does (`apps/desktop/src/token-push.ts`: again after a refresh, a reconnect or a failed send, cleared on logout), so the models shared with the account appear. A core someone else started, such as the desktop's, keeps the token its own client gave it.

## Updates

With the account signed in, apollo checks for an update at most once a day when the interactive screen opens, quietly; `apollo update` checks now. It fetches `https://bayuniverse.com/api/apollo/release/<platform>/latest/manifest.json` and its `.sig` with `Authorization: Bearer <access token>`, verifies the SSH signature against the release key and namespace the desktop pins, enforces the desktop's seq, expiry and minVersion rules (the highest seq seen is kept in `<install root>/update-channel.json`), downloads its own archive from the manifest by exact name, checks size and sha256, extracts it into a new version folder, runs the new launcher's `--version`, writes `.apollo-cli-sha256` and moves `current` to it. The running files are never replaced. The version that was running stays for `apollo update --rollback`; older ones are removed. A version already installed with the same archive only gets `current` moved back to it. Not signed in, or refused by the server: apollo says to run the install command from bayuniverse.com/apollo again. A copy outside the install layout (from source, or moved) does not update itself. `APOLLO_UPDATE_BASE` points it at a test server (https, or http on loopback).

Remote mode (`--core <url>` or `/connect <url>`) uses, in order: a saved core token for that URL; a saved account sign-in; a token-less hello. When the core refuses that and offers an account sign-in for the terminal client (`clients.cli` at `GET <core origin>/auth/provider`, e.g. Bay ID's `apollo-cli`), apollo opens the system browser (OIDC code + PKCE S256, back to a one-shot listener on `http://127.0.0.1:<random port>/callback`) and prints the URL too; otherwise it asks for the core's token. `apollo login [--core <url>]` / `apollo logout` and `/login` / `/logout` do the same on demand. The sign-in is kept in the OS credential store (service `apollo-cli`, name `bayid:<issuer>`), refreshed a minute before it expires, and its fresh id_token is said again in `hello` on the open socket; logout revokes both tokens. A sign-in cannot reach the OS store from an SSH session on Windows (no logon credential set), so there it lasts until apollo exits. Without a terminal (no TTY on stderr) apollo does not start a sign-in and says to run `apollo login`. The browser must reach this machine's 127.0.0.1, so a sign-in from inside an SSH session needs a browser on that machine.

The core accepts the sign-in only when its owner sign-in plugin lists the client: for bay-id-auth, `audience` must include `apollo-cli`.

apollo says hello as `app: "cli"` with its OS, hostname, version and time zone, so the core treats it like the desktop app for the device context (save_to_device, new-work default). An older core that does not know `cli` reports it as a client that did not say what it is.

## The screen

The interactive screen is omp's UI layer, copied into `src/ui/omp/` (see THIRD-PARTY-NOTICES.md) and fed from Apollo's session (`src/ui/app.tsx`, `composer.tsx`, `status.ts`, `blocks.tsx`, `tools.tsx`, `overlays.tsx`):

- The welcome card: the Apollo mark (the favicon's capsule, porthole and crescent as half-block art) with omp's gradient sweep for 3 s, the `apollo` wordmark, the version and update state, `<name> · core <local|host> · N models` (or `not signed in`), a rotating tip (`src/ui/omp/ui/welcome/tips.txt`), and rows for the engine starting, a failed core and the Bay ID sign-in. Nothing is printed outside the screen.
- omp's composer box with the status line in its top border (brand and turn timer, `[effort] model`, plan/goal/vibe, the project path with `~` for home and its branch, the context gauge, subscription or API, queued messages, the access level, the account). `/` opens the command popup, `@` the file picker (this machine's files in local mode, the chat's computer through the core in remote mode), Up/Down and Ctrl+R recall prompts, and `ultrathink`, `orchestrate`, `workflowz`, `jevify` glow.
- The transcript: omp's user bubble, Markdown replies with framed code blocks, thinking (Ctrl+T), and omp's tool cards for Apollo's tools (bash/command_start, read_file, edit_file with a diff, write_file, grep, glob/list_dir, todo, web_search; everything else on omp's generic card). Ctrl+O expands them; Ctrl+Shift+O switches between detailed, concise and hidden. A failed turn shows omp's error rows and the retry key.
- Approvals and questions dock above the composer as omp's dialogs. Overlays: the model hub (Alt+M, models and roles), this chat's model (Alt+P), /resume and /switch pickers with a preview, /hotkeys, /settings, /theme, /context, /usage, /agents, /jobs.
- Images: Alt+V or Ctrl+V pastes a clipboard image; a pasted or dropped image path and `@path.png` attach one (PNG, JPEG, GIF, WebP, 10 MiB, uploaded with `attachment/put` as the web client does). Attachments and tool pictures (`attachment/get`) draw inline through pi-tui on terminals with kitty, SIXEL (Windows Terminal 1.22+) or iTerm2 images, else as `[name]` chips.
- Themes: `apollo` (dark) and `apollo-light` follow the terminal, `apollo-mono` is used under NO_COLOR, omp's themes are listed too, and `<home>/cli/themes/<name>.json` loads in omp's theme format. `/settings` keeps the theme, composer shape, tool density, thinking, reduced motion (no sweep, shimmer or glow) and the update check in `<home>/cli/settings.json`.

## Keys and commands

`/hotkeys` lists the live bindings; `/help` lists the commands. Bindings use omp's action ids and defaults and are remapped in `<home>/keybindings.yml` in omp's format (action id: chord or list, `[]` disables). `/hotkeys import` copies `~/.omp/agent/keybindings.yml`.

Commands follow omp's names and arguments where the core backs them: new, clear, resume, switch (this chat's model: `opus:high`, `@role`), fork, branch, tree, rename, delete, pin, unpin, session, copy (`code`, `cmd`, `link`), open, export, dump, compact, handoff, context, usage, stats, model, modelpreset, effort, plan, plan-review, goal, guided-goal, btw, vibe, advisor, queue, retry, todo, agents, hub, jobs, tools, mcp, skills, plugins, memory, computer (ssh), move, dirs, settings, theme, hotkeys, help, debug (trace), login, logout, restart, exit, quit; and Apollo's own connect, update, work, chat.

omp commands left out, because no core RPC or Apollo concept backs them: add-dir and remove-dir (a chat has one project folder; /move changes it), browser, changelog, cleanse, collab, commit (the agent commits, behind the owner's gate), extended-context, extensions, force, forget-approvals, fresh, git, join, leave, live, local, loop, marketplace, omfg, pause (only goals pause: `/goal pause`), prewalk, ratchet, record, reload-plugins, schedule, security, setup, shake, share, skillful, slow, tan, wt. copy-to is left out too: the core has no chat export/import.

## Test and build

```
bun test                        # event reduction (fake core), keybindings, screen, images, commands, themes, sign-in
bun x tsc --noEmit -p tsconfig.json
bun scripts/e2e-local.tsx       # against a temporary local core with no models
bun scripts/build.ts --version 1.2.3                              # dist/apollo(.exe) + native add-on, stamped 1.2.3
node ../scripts/package-cli.mjs --version 1.2.3                   # cli/out/apollo-cli-1.2.3-<platform>.zip|.tar.gz
node ../scripts/smoke-cli.mjs <extracted>/apollo-cli 1.2.3        # --version, bundled core boot, apollo -p (no models)
bun scripts/e2e-update.ts <old archive> <new archive>             # real archives through a fake signed release server
```

`scripts/package-cli.mjs` needs `npm run build` at the repository root first (the core and plugins) and stages them with `scripts/lib/stage-app.mjs`, the same code the desktop package uses. A release builds the Windows archive in `release/build-win.ps1` and the Mac one in `release/build-cli-mac.sh` (signed with the Developer ID identity, hardened runtime, `allow-jit` only, then notarized). Smoke and e2e runs use a throwaway credential service (`APOLLO_CLI_SECRET_SERVICE`), so they never read a real sign-in.

`scripts/pty-drive.ts` runs a command under a headless PTY and prints screens. `scripts/shoot.ts` runs one under ConPTY (no window), sends scripted keys as win32-input-mode records, and renders chosen screens to PNG as SVG through resvg, never a browser (a headless Edge launch on Windows logs a failed sign-in for the user each time, and ten lock the account). `--fake-core <welcome|nomodels|demo>` starts `scripts/fake-core-server.ts` on a throwaway home: `bun scripts/shoot.ts --fake-core demo --steps steps.json -- dist/apollo.exe --home {home} --cwd {home}/Colosseum`.
