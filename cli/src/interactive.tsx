// The interactive screen's lifecycle. The screen comes up first (the welcome card says the engine is starting); the
// core is found or started behind it and the session attached once it answers. /connect attaches another core in
// place. On exit the screen stops, then a core this CLI started is released.
import { join } from "node:path";
import type { Args } from "./args.ts";
import { findSignIn, releaseLocalCore, resolveRemote, resolveTarget, type Target, UnreachableError } from "./cli.ts";
import { hostLabel } from "./core.ts";
import { loadKeymap, markOmpImportOffered, OMP_KEYBINDINGS, shouldOfferOmpImport } from "./keys.ts";
import { errorText, Session } from "./session.ts";
import type { BayIdSignIn } from "./auth.ts";
import type { AccountConfig } from "./account.ts";
import { App } from "./ui/app.tsx";
import { now } from "./ui/clock.ts";
import { loadSettings } from "./ui/settings.ts";
import { initTheme } from "./ui/theme.ts";
import { VERSION } from "./version.ts";

export interface InteractiveOptions {
  readonly args: Args;
  readonly home: string;
  readonly cwd: string;
  /** The install's own account sign-in (local mode in a release build). */
  readonly account: { auth: BayIdSignIn; config: AccountConfig } | null;
  /** Wires a connected local session to the account (the token hand-over): stop it, push again, reset after a reconnect. */
  readonly connectAccount?: (session: Session, target: Target) => Promise<{ stop(): void; push(): void; reset(): void }>;
  /** The quiet daily update check, given a place to say what happened. */
  readonly dailyUpdate?: (note: (line: string) => void) => void;
  /** `apollo update` from the screen. */
  readonly update?: (say: (line: string) => void) => Promise<number>;
}

async function readClipboard() {
  const clip = await import("@oh-my-pi/pi-natives/clipboard");
  const image = await clip.readImageFromClipboard().catch(() => null);
  if (image?.data?.length) return { image: { data: image.data, mimeType: image.mimeType || "image/png" } };
  return { text: await clip.readTextFromClipboard().catch(() => null) };
}

export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  const { args, home } = opts;
  const settings = loadSettings(home);
  initTheme(settings.theme ? { name: settings.theme } : {});
  const keymap = loadKeymap(home);
  keymap.applyToWidgets();
  const notes: string[] = [];
  for (const w of keymap.warnings) notes.push(`keybindings: ${w}`);
  if (shouldOfferOmpImport(home)) {
    notes.push(`Found omp keybindings at ${OMP_KEYBINDINGS}: /hotkeys import copies them into ${join(home, "keybindings.yml")}.`);
    try { markOmpImportOffered(home); } catch { /* offer again next time */ }
  }
  const { promise: exited, resolve: exit } = Promise.withResolvers<void>();
  const app = new App({ keymap, home, version: VERSION, settings, notes, onExit: () => exit(), readClipboard });
  if (opts.account) {
    opts.account.auth.log = (line) => app.toast(line);
    app.accountOffered.set(true);
    void opts.account.auth.status().then((who) => app.accountName.set(who?.name ?? null), () => {});
  }
  app.boot.set({ kind: "starting", label: args.core ? `Connecting to Apollo on ${hostLabel(args.core)}…` : "Starting the engine…" });
  let closing = false;
  void exited.then(() => { closing = true; });
  await app.start();
  const tick = setInterval(() => { if (app.session()?.busy() || app.boot().kind === "starting") now.set(Date.now()); }, 1000);

  // Mutable through the async start and /connect (TypeScript does not follow assignments inside closures).
  const live: { session: Session | null; target: Target | null; stopAccount: (() => void) | null } = { session: null, target: null, stopAccount: null };
  const handover = { push: () => {}, reset: () => {} };
  const startedLocal: Target["local"][] = [];

  const showUrl = (url: string) => app.toast(`Signing in in your browser. If it did not open: ${url}`, "accent");
  const askToken = async (url: string) => await import("./ui/overlays.tsx").then((o) => o.askSecret(app, `Token for ${url}`));

  async function attach(t: Target, s: Session): Promise<void> {
    if (t.auth) t.auth.log = (line) => app.toast(line);
    if (s.auth) s.auth.log = (line) => app.toast(line);
    s.ui.connect = connect;
    app.attach(s);
    s.ui.connect = connect;
    s.refreshWorkspace();
  }

  async function connect(input: string): Promise<void> {
    let remote: Target;
    try {
      remote = await resolveRemote(input, { say: (line) => app.toast(line), askToken, interactive: true, showUrl });
    } catch (e) {
      app.toast(`Not connected: ${errorText(e)}`, "error");
      return;
    }
    const fresh = new Session({ url: remote.url, token: remote.token, coreLabel: remote.label, remote: true, cwd: opts.cwd, stateDir: join(home, "cli"), auth: remote.auth, findSignIn: () => findSignIn(remote.url) });
    try {
      await fresh.start();
    } catch (e) {
      fresh.close();
      app.toast(`Not connected: ${errorText(e)}`, "error");
      return;
    }
    live.stopAccount?.();
    live.stopAccount = null;
    const old = live.session;
    live.session = fresh;
    live.target = remote;
    await attach(remote, fresh);
    fresh.rule(`Connected to ${remote.label}`);
    old?.close();
  }
  app.connectHook = connect;
  if (opts.update) app.updateHook = async () => { await opts.update!((line) => app.toast(line, "accent")); };

  // The core, behind the screen.
  void (async () => {
    try {
      const target = await (async (): Promise<Target | null> => {
        for (let wait = 2000; ; wait = Math.min(wait * 2, 15_000)) {
          try {
            return await resolveTarget(args, home, (line) => {
              const port = /on port (\d+)/.exec(line)?.[1];
              app.boot.set({ kind: "starting", label: port ? `Starting the engine on port ${port}…` : line.charAt(0).toUpperCase() + line.slice(1) });
            }, { askToken, showUrl, interactive: true });
          } catch (e) {
            // The other computer is off, asleep or off the network: keep trying instead of leaving a dead screen.
            if (!(e instanceof UnreachableError)) throw e;
            if (closing) return null;
            app.boot.set({ kind: "starting", label: `${errorText(e)}. Trying again…` });
            await Bun.sleep(wait);
            if (closing) return null;
          }
        }
      })();
      if (!target) return;
      if (target.local?.started) startedLocal.push(target.local);
      const s = new Session({
        url: target.url,
        token: target.token,
        coreLabel: target.label,
        remote: target.remote,
        cwd: opts.cwd,
        stateDir: join(home, "cli"),
        ...(opts.account && !target.remote ? { auth: opts.account.auth, accountOnly: true } : { auth: target.auth, findSignIn: () => findSignIn(target.url) }),
        onAccountChange: () => {
          void opts.account?.auth.status().then((who) => app.accountName.set(who?.name ?? null), () => {});
          handover.push();
        },
        onReconnect: () => handover.reset(),
      });
      await s.start();
      live.session = s;
      live.target = target;
      if (opts.connectAccount && !target.remote) {
        const link = await opts.connectAccount(s, target);
        live.stopAccount = link.stop;
        handover.push = link.push;
        handover.reset = link.reset;
      }
      await applyLaunchArgs(s, args, app);
      await attach(target, s);
      if (args.prompt) void s.send(args.prompt).catch((e) => app.toast(errorText(e), "error"));
      if (args.resume === true) {
        const o = await import("./ui/overlays.tsx");
        o.openSessions(app, "resume");
      }
      if (settings.updateCheck) opts.dailyUpdate?.((line) => app.toast(line, "accent"));
    } catch (e) {
      app.boot.set({ kind: "failed", message: errorText(e) });
    }
  })();

  const onTerm = () => exit();
  process.once("SIGTERM", onTerm);
  await exited;
  process.off("SIGTERM", onTerm);
  clearInterval(tick);
  await app.stop();
  live.stopAccount?.();
  for (const local of startedLocal) {
    const note = await releaseLocalCore(live.target?.local === local ? live.session : null, local ?? null);
    if (note) process.stderr.write(`${note}\n`);
  }
  live.session?.close();
  return 0;
}

/** --model, --continue and --resume <id> once the core answers; what does not apply becomes a notice. */
async function applyLaunchArgs(s: Session, args: Args, app: App): Promise<void> {
  try {
    if (args.model) {
      const m = s.matchModel(args.model);
      if (!m) app.toast(`No model matches "${args.model}"; using the default.`, "warning");
      else s.draftModel.set(m.id);
    }
    if (args.continue) {
      const t = s.latestForCwd();
      if (t) await s.openThread(t.id);
      else app.toast("No chat for this folder yet; starting a new one.");
    } else if (typeof args.resume === "string") {
      const t = s.findThread(args.resume);
      if (!t) app.toast(`No single chat starts with ${args.resume}.`, "warning");
      else await s.openThread(t.id);
    }
    if (args.model && s.thread() && s.draftModel()) await s.setModel(s.draftModel()!);
  } catch (e) {
    app.toast(errorText(e), "error");
  }
}
