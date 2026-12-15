// Mode dispatch: connect to a core, then run the screen or print mode.
import { join, resolve } from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { HELP, parseArgs, UsageError, type Args } from "./args.ts";
import { TokenPush } from "../../apps/desktop/src/token-push.ts";
import { accountSignIn, readAccount } from "./account.ts";
import { BayIdSignIn, credentialStore, fetchSignInProvider } from "./auth.ts";
import { clientInfo, connectLocalCore, desktopRemoteCore, hostLabel, killTree, type LocalCore, localCoreUrl, probeCore, resolveHome } from "./core.ts";
import { RpcClient } from "./rpc.ts";
import { EXIT, runPrint } from "./print.ts";
import { deleteToken, getToken, normalizeCoreUrl, promptSecret, setToken } from "./secrets.ts";
import { errorText, modelLabel, Session } from "./session.ts";
import { channelPlatform, checkAndUpdate, describeInstall, dueForCheck, findInstall, markChecked, REINSTALL, rollback } from "./update.ts";
import { VERSION } from "./version.ts";

export interface Target {
  url: string;
  token: string | null;
  remote: boolean;
  label: string;
  local: LocalCore | null;
  /** The core's account sign-in, when it offers one. */
  auth: BayIdSignIn | null;
}

/** The other computer did not answer (off, asleep, off the network): worth trying again, unlike a refusal. */
export class UnreachableError extends Error {
  constructor(readonly url: string, detail: string) {
    super(`Can't reach Apollo on ${hostLabel(url)} (${detail.replace(`cannot reach ${url}`, "no answer")})`);
    this.name = "UnreachableError";
  }
}

export interface RemoteDeps {
  say: (line: string) => void;
  /** Asks for the core's token (masked); null when the owner gives none. */
  askToken: (url: string) => Promise<string | null>;
  /** A browser sign-in may start (a terminal is there to show its URL). */
  interactive: boolean;
  /** Shows the authorization URL for a terminal without a browser. */
  showUrl: (url: string) => void;
  findSignIn?: (url: string) => Promise<BayIdSignIn | null>;
  /** Saved core tokens by URL; default the OS credential store. */
  tokens?: { get: typeof getToken; set: typeof setToken; delete: typeof deleteToken };
}

/** The core's account sign-in for this terminal client, or null when it offers none (or cannot be asked). */
export async function findSignIn(url: string): Promise<BayIdSignIn | null> {
  const config = await fetchSignInProvider(url).catch(() => null);
  return config ? new BayIdSignIn({ config, store: credentialStore() }) : null;
}

/**
 * A remote core: a saved core token, else a saved account sign-in, else a token-less hello; when that is refused, a
 * browser sign-in if the core offers one, else the token prompt.
 */
export async function resolveRemote(input: string, deps: RemoteDeps): Promise<Target> {
  const url = normalizeCoreUrl(input);
  const where = `Apollo on ${hostLabel(url)}`;
  const target = (token: string | null, auth: BayIdSignIn | null): Target => ({ url, token, remote: true, label: hostLabel(url), local: null, auth });
  const unreachable = (message: string) => new UnreachableError(url, message);
  const tokens = deps.tokens ?? { get: getToken, set: setToken, delete: deleteToken };

  let token = await tokens.get(url);
  if (token) {
    const probe = await probeCore(url, token, 8000);
    if (probe.ok) return target(token, null);
    if (probe.reason === "unreachable") throw unreachable(probe.message);
    deps.say(`${where} refused the saved token.`);
    await tokens.delete(url);
    token = null;
  }

  const auth = await (deps.findSignIn ?? findSignIn)(url);
  if (auth) {
    const saved = await auth.helloToken();
    const probe = await probeCore(url, saved, 8000);
    if (probe.ok) return target(null, auth);
    if (probe.reason === "unreachable") throw unreachable(probe.message);
    if (saved) deps.say(`${where} did not take the saved ${auth.config.name} sign-in.`);
    if (!deps.interactive) throw new Error(`${where} needs your ${auth.config.name} sign-in: open apollo in a terminal once, or run apollo login --core ${url}`);
    deps.say(`${where} needs your ${auth.config.name} sign-in: opening your browser…`);
    await auth.signIn(deps.showUrl);
    const signed = await probeCore(url, await auth.helloToken(), 8000);
    if (signed.ok) return target(null, auth);
    if (signed.reason === "unreachable") throw unreachable(signed.message);
    throw new Error(`${where} refused your ${auth.config.name} sign-in: only its owner can connect (and its bay-id-auth "audience" must list ${auth.config.clientId}).`);
  }

  const open = await probeCore(url, null, 8000);
  if (open.ok) return target(null, null);
  if (open.reason === "unreachable") throw unreachable(open.message);
  for (let attempt = 0; attempt < 2; attempt++) {
    token = await deps.askToken(url);
    if (!token) throw new Error(`${url} needs a token`);
    const probe = await probeCore(url, token, 8000);
    if (probe.ok) {
      await tokens.set(url, token).catch(() => deps.say("could not save the token in the OS credential store"));
      return target(token, null);
    }
    if (probe.reason === "unreachable") throw unreachable(probe.message);
    deps.say(`${where} refused that token.`);
  }
  throw new Error(`${url} refused the token`);
}

const showUrlOnStderr = (url: string) => process.stderr.write(`apollo: opening your browser to sign in. If it does not open, visit:\n${url}\n`);

/**
 * Resolve the core to talk to: `--core <url>` (or the one main found through the desktop app), else the local home's core. The screen passes its own token prompt and
 * sign-in notice (`deps`) so nothing is written outside it.
 */
export async function resolveTarget(args: Args, home: string, say: (line: string) => void, deps: Partial<Pick<RemoteDeps, "askToken" | "showUrl" | "interactive">> = {}): Promise<Target> {
  if (args.core) {
    return resolveRemote(args.core, {
      say,
      askToken: deps.askToken ?? ((url) => promptSecret(`Token for ${url}: `)),
      interactive: deps.interactive ?? !!process.stderr.isTTY,
      showUrl: deps.showUrl ?? showUrlOnStderr,
    });
  }
  const local = await connectLocalCore(home, say);
  const port = new URL(local.url).port;
  return { url: local.url, token: local.token, remote: false, label: `local :${port}`, local, auth: null };
}

/** `apollo login` / `apollo logout` against `--core <url>`, else this install's account sign-in, else the local home's core. */
export async function runAuthCommand(command: "login" | "logout", core: string | null, home: string, say: (line: string) => void): Promise<number> {
  const account = core ? null : readAccount();
  if (account) {
    const auth = accountSignIn(account, credentialStore(), say);
    if (command === "logout") {
      const who = await auth.status();
      await auth.signOut();
      say(who ? `signed out of ${account.name} (${who.name}); its tokens were revoked.` : `not signed in to ${account.name}.`);
      return 0;
    }
    const session = await auth.signIn(showUrlOnStderr);
    say(`signed in to ${account.name} as ${session.name ?? session.subject}.`);
    return 0;
  }
  const url = core ? normalizeCoreUrl(core) : localCoreUrl(home);
  let config: Awaited<ReturnType<typeof fetchSignInProvider>>;
  try {
    config = await fetchSignInProvider(url);
  } catch (e) {
    say(`could not ask ${url} for its sign-in: ${errorText(e)}${core ? "" : " (is the local core running? or pass --core <url>)"}`);
    return EXIT.failed;
  }
  if (!config) {
    say(`${url} offers no account sign-in for the terminal client.`);
    return EXIT.failed;
  }
  const auth = new BayIdSignIn({ config, store: credentialStore(), log: say });
  if (command === "logout") {
    const who = await auth.status();
    await auth.signOut();
    say(who ? `signed out of ${auth.config.name} (${who.name}); its tokens were revoked.` : `not signed in to ${auth.config.name}.`);
    return 0;
  }
  const session = await auth.signIn(showUrlOnStderr);
  say(`signed in to ${auth.config.name} as ${session.name ?? session.subject}.`);
  const probe = await probeCore(url, await auth.helloToken(), 8000);
  if (probe.ok) say(`${url} accepts this sign-in.`);
  else if (probe.reason === "refused") say(`${url} refused this sign-in: its owner sign-in must accept the client ${auth.config.clientId} (bay-id-auth "audience").`);
  else say(`could not check ${url}: ${probe.message}`);
  return probe.ok ? 0 : EXIT.failed;
}

/** Stop a core this CLI started when no other client is connected to it; otherwise say why it stays. */
export async function releaseLocalCore(s: Session | null, local: LocalCore | null): Promise<string | null> {
  if (!local?.started || !local.pid) return null;
  let others = 0;
  const rpc = s?.rpc ?? new RpcClient({ url: local.url, token: local.token, client: clientInfo(), getAfter: () => 0, onEvent: () => {}, maxAttempts: 0 });
  try {
    const r = await Promise.race([rpc.call("client/list", {}), Bun.sleep(3000).then(() => null)]);
    others = r ? r.clients.filter((c) => c.connected && !c.self).length : 0;
  } catch {
    others = 0;
  } finally {
    if (!s) rpc.close();
  }
  if (others > 0) return `apollo: left Apollo for ${local.home} running (pid ${local.pid}): ${others} other client${others > 1 ? "s" : ""} connected.`;
  s?.close();
  killTree(local.pid);
  return null;
}

/** `apollo update [--rollback]`: the signed release channel, with this install's account sign-in. */
export async function runUpdateCommand(back: boolean, say: (line: string) => void): Promise<number> {
  const install = findInstall();
  const platform = channelPlatform();
  const account = readAccount();
  if (!install || !platform || !account) {
    say(`this apollo was not installed from bayuniverse.com/apollo, so it cannot update itself: ${REINSTALL}.`);
    return EXIT.failed;
  }
  if (back) {
    const previous = rollback(install);
    say(previous ? `apollo ${previous} is current again; run apollo update to go forward.` : "there is no other installed version to go back to.");
    return previous ? 0 : EXIT.failed;
  }
  const access = await accountSignIn(account, credentialStore(), say).accessSession();
  if (!access) {
    say(`not signed in to ${account.name}: ${REINSTALL} (or run apollo login, then apollo update).`);
    return EXIT.failed;
  }
  try {
    const r = await checkAndUpdate({ install, current: VERSION, token: access.token, platform, base: process.env.APOLLO_UPDATE_BASE, log: say });
    markChecked(install.root);
    if (r.kind === "current") say(`apollo ${VERSION} is the latest release.`);
    else if (r.kind === "stale") say(`the release channel expired on ${r.expiresAt.slice(0, 10)}, so there is nothing to install; apollo ${VERSION} keeps working.`);
    else say(`installed apollo ${r.version} (was ${r.from}) in ${describeInstall(install)}; it runs from the next apollo you start.`);
    return 0;
  } catch (e) {
    say(`update failed: ${errorText(e)}`);
    return EXIT.failed;
  }
}

/** The quiet daily check when the screen opens: only signed in, at most once a day, never a prompt. */
export async function dailyUpdateCheck(account: BayIdSignIn, note: (line: string) => void): Promise<void> {
  const install = findInstall();
  const platform = channelPlatform();
  if (!install || !platform || !dueForCheck(install.root)) return;
  const access = await account.accessSession().catch(() => null);
  if (!access) return;
  markChecked(install.root);
  try {
    const r = await checkAndUpdate({ install, current: VERSION, token: access.token, platform, base: process.env.APOLLO_UPDATE_BASE });
    if (r.kind === "updated") note(`Installed apollo ${r.version}; it runs from the next apollo you start.`);
    else if (r.kind === "stale") note(`Updates are stale: the release channel expired on ${r.expiresAt.slice(0, 10)}. apollo keeps working.`);
  } catch {
    /* quiet: apollo update says why */
  }
}

/**
 * Models shared with the account: its access token goes to a core this CLI started (memory there, never disk), as the
 * desktop hands it to its own core. A core someone else started (the desktop's) gets its token from them; sending
 * ours there, or clearing it on logout, would replace theirs.
 */
function startTokenPush(session: Session, account: BayIdSignIn, log: (line: string) => void): { push: TokenPush; stop: () => void } {
  const push = new TokenPush({
    session: () => account.accessSession(),
    send: async (params) => {
      if (session.rpc.isClosed) return false;
      await Promise.race([session.rpc.call("bayid/token/set", params), Bun.sleep(10_000).then(() => Promise.reject(new Error("bayid/token/set timed out")))]);
      return true;
    },
    onDelivered: () => void session.refreshModels(),
    log,
  });
  return { push, stop: push.start() };
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`apollo: ${e.message}\n${HELP}\n`);
      return EXIT.usage;
    }
    throw e;
  }
  if (args.help) { process.stdout.write(`${HELP}\n`); return 0; }
  if (args.version) { process.stdout.write(`apollo ${VERSION}\n`); return 0; }

  const home = resolveHome(args.home ?? undefined);
  const cwd = resolve(args.cwd ?? process.cwd());
  // pi-tui logs to ~/.omp by default; keep the CLI's own logs out of omp's folder.
  logger.setTransports(process.env.APOLLO_CLI_LOG ? { file: join(home, "logs", "cli") } : { file: false });
  // pi-utils' agent dir (custom themes, anything else pi-tui reads by path) is the CLI's own folder, never ~/.omp.
  setAgentDir(join(home, "cli"));

  const say = (line: string) => process.stderr.write(`apollo: ${line}\n`);
  if (args.command === "update") return runUpdateCommand(args.rollback, say);
  if (args.command) {
    try {
      return await runAuthCommand(args.command, args.core, home, say);
    } catch (e) {
      say(`${args.command === "login" ? "sign-in" : "sign-out"} failed: ${errorText(e)}`);
      return EXIT.failed;
    }
  }

  // Plain `apollo` talks to the Apollo this computer's desktop app uses when that runs on another computer, so the
  // same chats open without naming it. Naming a home (--home, APOLLO_HOME) always means this computer's own engine.
  if (!args.core && !args.home && !process.env.APOLLO_HOME) args.core = desktopRemoteCore();

  if (args.print && !args.prompt && !process.stdin.isTTY) args.prompt = (await Bun.stdin.text()).trim() || null;
  if (args.print && !args.prompt) {
    process.stderr.write("apollo: --print needs a prompt\n");
    return EXIT.usage;
  }
  if (args.print && args.resume === true) {
    process.stderr.write("apollo: --print with --resume needs an id prefix\n");
    return EXIT.usage;
  }

  if (!args.print) {
    // Local mode in a release build: the install's own Bay ID sign-in, kept apart from the core's hello.
    const accountConfig = args.core ? null : readAccount();
    const account = accountConfig ? { auth: accountSignIn(accountConfig, credentialStore(), () => {}), config: accountConfig } : null;
    const { runInteractive } = await import("./interactive.tsx");
    return runInteractive({
      args,
      home,
      cwd,
      account,
      // The account's access token goes to a core this CLI started, as the desktop hands it to its own core.
      connectAccount: async (session, target) => {
        if (!account || !target.local?.started) return { stop: () => {}, push: () => {}, reset: () => {} };
        const tp = startTokenPush(session, account.auth, (line) => session.local(line, "muted"));
        await Promise.race([tp.push.push(), Bun.sleep(5000)]);
        await session.refreshModels();
        return { stop: tp.stop, push: () => void tp.push.push(), reset: () => void tp.push.reset() };
      },
      ...(account && { dailyUpdate: (note: (line: string) => void) => void dailyUpdateCheck(account.auth, note) }),
      update: (line) => runUpdateCommand(false, line),
    });
  }

  let target: Target;
  try {
    target = await resolveTarget(args, home, say);
  } catch (e) {
    say(errorText(e));
    return EXIT.failed;
  }
  if (target.auth) target.auth.log = say;

  const accountConfig = target.remote ? null : readAccount();
  const account = accountConfig ? accountSignIn(accountConfig, credentialStore(), say) : null;
  let tokenPush: { push: TokenPush; stop: () => void } | null = null;
  const session = new Session({
    url: target.url,
    token: target.token,
    coreLabel: target.label,
    remote: target.remote,
    cwd,
    stateDir: join(home, "cli"),
    ...(account ? { auth: account, accountOnly: true } : { auth: target.auth, findSignIn: () => findSignIn(target.url) }),
    onAccountChange: () => void tokenPush?.push.push(),
    onReconnect: () => void tokenPush?.push.reset(),
  });
  try {
    await session.start();
  } catch (e) {
    say(`could not connect: ${errorText(e)}`);
    session.close();
    return EXIT.failed;
  }
  if (account && target.local?.started) {
    tokenPush = startTokenPush(session, account, () => undefined);
    // The first hand-over before anything reads the models; a core that refuses it still serves the rest.
    await Promise.race([tokenPush.push.push(), Bun.sleep(5000)]);
    await session.refreshModels();
  }

  try {
    if (args.model) {
      const m = session.matchModel(args.model);
      if (m) session.draftModel.set(m.id);
    }
    if (args.continue) {
      const t = session.latestForCwd();
      if (t) await session.openThread(t.id);
    } else if (typeof args.resume === "string") {
      const t = session.findThread(args.resume);
      if (!t) {
        say(`no single chat starts with ${args.resume}`);
        session.close();
        return EXIT.usage;
      }
      await session.openThread(t.id);
    }
    if (args.model && session.thread() && session.draftModel()) await session.setModel(session.draftModel()!);
  } catch (e) {
    say(errorText(e));
  }

  const code = await runPrint(session, args.prompt!);
  tokenPush?.stop();
  const note = await releaseLocalCore(session, target.local);
  if (note) process.stderr.write(`${note}\n`);
  session.close();
  return code;
}

export { modelLabel };
