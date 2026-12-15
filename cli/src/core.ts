// Finding or starting the Apollo core the CLI talks to. The core always runs under Node
// (its WebSocket upgrade does not answer under Bun), never inside this process.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { freshDisabled, prepareLocalCore } from "../../apps/desktop/src/core.ts";
import { installTop } from "./account.ts";
import type { ClientInfo_v1, ServerInfo } from "./protocol.ts";
import { RpcClient, RpcError } from "./rpc.ts";
import { VERSION } from "./version.ts";

export const DEFAULT_PORT = 7345;

export function resolveHome(flag?: string): string {
  return resolve(flag ?? process.env.APOLLO_HOME ?? join(homedir(), ".apollo"));
}

export interface CoreConfig {
  exists: boolean;
  host: string;
  port: number | null;
  token: string | null;
}

/** `<home>/config.json` as the core reads it (host, port, token); missing fields fall back like the core. */
export function readCoreConfig(home: string): CoreConfig {
  const path = join(home, "config.json");
  if (!existsSync(path)) return { exists: false, host: "127.0.0.1", port: null, token: null };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return {
    exists: true,
    host: typeof raw.host === "string" && raw.host ? raw.host : "127.0.0.1",
    port: Number.isInteger(raw.port) ? (raw.port as number) : null,
    token: typeof raw.token === "string" && raw.token ? raw.token : null,
  };
}

/** The port the CLI picked for a home whose config names none (the default was taken). */
function savedPort(home: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(join(home, "cli", "core.json"), "utf8")) as { port?: unknown };
    return Number.isInteger(raw.port) ? (raw.port as number) : null;
  } catch {
    return null;
  }
}

function savePort(home: string, port: number): void {
  mkdirSync(join(home, "cli"), { recursive: true });
  writeFileSync(join(home, "cli", "core.json"), `${JSON.stringify({ port }, null, 2)}\n`);
}

/** How a core's address is said to a person: the computer's short name (`mac-mini` for wss://mac-mini.example.net:8443/rpc). */
export function hostLabel(input: string): string {
  try {
    const host = new URL(/^wss?:\/\//i.test(input) ? input : `wss://${input}`).hostname;
    return /^[\d.]+$|:/.test(host) ? host : host.split(".")[0]!;
  } catch {
    return input;
  }
}

/** The desktop app's settings file on this machine: `<appData>/@apollo/desktop/settings.json` (apps/desktop/src/product.ts). */
export function desktopSettingsPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const appData = platform === "win32" ? env.APPDATA : platform === "darwin" ? join(homedir(), "Library", "Application Support") : env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return appData ? join(appData, "@apollo", "desktop", "settings.json") : null;
}

/**
 * The Apollo this computer's desktop app talks to, when that runs on another computer: plain `apollo` then opens the
 * same chats without being told where they are. Null with no desktop app, or one that runs its own engine here
 * (local mode attaches to that engine through the home).
 */
export function desktopRemoteCore(path: string | null = desktopSettingsPath()): string | null {
  if (!path) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { coreUrl?: unknown };
    if (typeof raw.coreUrl !== "string" || !/^wss?:\/\//i.test(raw.coreUrl)) return null;
    const host = new URL(raw.coreUrl).hostname;
    return host === "localhost" || host === "[::1]" || /^127\./.test(host) ? null : raw.coreUrl;
  } catch {
    return null;
  }
}

const OS: Partial<Record<NodeJS.Platform, ClientInfo_v1["os"]>> = { win32: "windows", darwin: "macos", linux: "linux" };

/** What this terminal client says at hello: a native process on this machine, like the desktop app. */
export function clientInfo(): ClientInfo_v1 {
  const os = OS[process.platform];
  return { app: "cli", ...(os ? { os } : {}), hostname: hostname(), version: VERSION, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

/** The engine a release build carries: `<top>/core/node(.exe)` and `<top>/core/app/packages/core/dist/bin.js`. */
export function bundledCore(top = installTop()): { node: string; bin: string; appRoot: string } | null {
  const appRoot = join(top, "core", "app");
  const bin = join(appRoot, "packages", "core", "dist", "bin.js");
  const node = join(top, "core", process.platform === "win32" ? "node.exe" : "node");
  return existsSync(bin) && existsSync(node) ? { node, bin, appRoot } : null;
}

/** APOLLO_CORE_BIN, else the bundled engine's core, else this checkout's packages/core/dist/bin.js. */
export function coreBinPath(): string | null {
  const env = process.env.APOLLO_CORE_BIN;
  if (env) return resolve(env);
  const bundled = bundledCore();
  if (bundled) return bundled.bin;
  const dev = resolve(import.meta.dir, "..", "..", "packages", "core", "dist", "bin.js");
  return existsSync(dev) ? dev : null;
}

/** APOLLO_NODE, else the bundled Node when `bin` is the bundled core, else `node` from PATH. */
export function nodeFor(bin: string): string {
  if (process.env.APOLLO_NODE) return process.env.APOLLO_NODE;
  const bundled = bundledCore();
  return bundled && resolve(bundled.bin) === resolve(bin) ? bundled.node : "node";
}

export type ProbeResult = { ok: true; info: ServerInfo } | { ok: false; reason: "unreachable" | "refused"; message: string };

/** One connection attempt: hello (and subscribe) with this token, then close. */
export async function probeCore(url: string, token: string | null, timeoutMs = 3000): Promise<ProbeResult> {
  const rpc = new RpcClient({ url, token, client: clientInfo(), getAfter: () => 0, onEvent: () => {}, maxAttempts: 0 });
  // Cleared below: a timer left running held print mode open for the rest of its 8 s after the answer was out.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([
      rpc.whenReady(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RpcError("timed out", null)), timeoutMs); }),
    ]);
    return { ok: true, info };
  } catch (e) {
    const refused = e instanceof RpcError && e.rpcCode === "unauthorized";
    return { ok: false, reason: refused ? "refused" : "unreachable", message: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
    rpc.close();
  }
}

export function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, host, () => server.close(() => done(true)));
  });
}

export function freePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

export interface LocalCore {
  url: string;
  token: string | null;
  home: string;
  /** The CLI started this core (it may stop it on exit when nobody else uses it). */
  started: boolean;
  pid: number | null;
  logPath: string | null;
}

/** The URL the core for `home` serves, without starting one (for `apollo login` with no `--core`). */
export function localCoreUrl(home: string): string {
  const config = readCoreConfig(home);
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  return `ws://${host}:${config.port ?? savedPort(home) ?? DEFAULT_PORT}/rpc`;
}

/** Attach to the core already serving `home`, else start one with Node. One core per home. */
export async function connectLocalCore(home: string, log: (line: string) => void = () => {}): Promise<LocalCore> {
  mkdirSync(home, { recursive: true });
  let config = readCoreConfig(home);
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const port = config.port ?? savedPort(home) ?? DEFAULT_PORT;
  const url = `ws://${host}:${port}/rpc`;
  if (config.exists) {
    const probe = await probeCore(url, config.token, 2000);
    if (probe.ok) return { url, token: config.token, home, started: false, pid: null, logPath: null };
    if (probe.reason === "refused")
      throw new Error(`the Apollo on ${url} refused this home's token: it serves another Apollo home. Set "port" in ${join(home, "config.json")}.`);
  }
  const bin = coreBinPath();
  if (!bin) throw new Error("no Apollo core to start: set APOLLO_CORE_BIN to packages/core/dist/bin.js, or use --core <url>");
  // A home is made as the desktop makes it (apps/desktop/src/core.ts): a random hello token, so other local processes
  // cannot drive the agent, and plugins that need setting up first off. An existing token and keys are kept.
  await prepareLocalCore(home, DEFAULT_PORT, freshDisabled(resolve(dirname(bin), "..", "..", "..")));
  config = readCoreConfig(home);
  const args = [bin, "--home", home];
  let usePort = config.port ?? port;
  if (config.port === null && !(await portFree(port, host))) {
    usePort = await freePort(host);
    savePort(home, usePort);
    args.push("--port", String(usePort));
  } else if (config.port === null && savedPort(home) !== null) {
    args.push("--port", String(usePort));
  }
  mkdirSync(join(home, "logs"), { recursive: true });
  const logPath = join(home, "logs", "cli-core.log");
  const fd = openSync(logPath, "a");
  log(`starting Apollo for ${home} on port ${usePort}`);
  const child = spawn(nodeFor(bin), args, {
    env: { ...process.env, APOLLO_HOME: home },
    stdio: ["ignore", fd, fd],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  const startedUrl = `ws://${host}:${usePort}/rpc`;
  const deadline = Date.now() + 60_000;
  let exited: number | null = null;
  child.once("exit", (code) => { exited = code ?? -1; });
  while (Date.now() < deadline) {
    if (exited !== null) throw new Error(`the core exited (code ${exited}) before listening; see ${logPath}`);
    await Bun.sleep(300);
    config = readCoreConfig(home);
    const probe = await probeCore(startedUrl, config.token, 1500);
    if (probe.ok) return { url: startedUrl, token: config.token, home, started: true, pid: child.pid ?? null, logPath };
    if (probe.reason === "refused") throw new Error(`the Apollo on ${startedUrl} refused this home's token`);
  }
  throw new Error(`the core did not start listening within 60 s; see ${logPath}`);
}

/** Kill a process tree the CLI started. */
export function killTree(pid: number): void {
  try {
    if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(pid), "/t", "/f"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid); } catch { /* gone */ }
  }
}
