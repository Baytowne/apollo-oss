// The core the desktop bundles and runs itself, on its own Electron binary as Node (no system Node needed).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { readdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

/**
 * Plugins in `<appRoot>/plugins` whose manifest says `"offByDefault": true` (they need a service or server set up
 * first); a home the desktop creates starts with them off. Unreadable manifests are skipped.
 */
export function freshDisabled(appRoot: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(appRoot, "plugins"));
  } catch {
    return [];
  }
  return names.sort().flatMap((name) => {
    try {
      const m = JSON.parse(readFileSync(join(appRoot, "plugins", name, "apollo.plugin.json"), "utf8")) as { id?: unknown; offByDefault?: unknown };
      return m.offByDefault === true && typeof m.id === "string" ? [m.id] : [];
    } catch {
      return [];
    }
  });
}
export const DEFAULT_PORT = 7345;
const LOOPBACK: Record<string, true> = { "127.0.0.1": true, localhost: true, "[::1]": true };
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export interface LocalCore {
  home: string;
  port: number;
  /** The core's `token`: required on every hello, so other local processes and pages cannot drive the agent. */
  token: string;
}

/** `APOLLO_HOME`, else `<home>/<folder>`: `~/.apollo` for stable, `~/.apollo-canary` for a side-by-side build. */
export function coreHome(env: NodeJS.ProcessEnv = process.env, folder = ".apollo"): string {
  return resolve(env.APOLLO_HOME || join(homedir(), folder));
}

/** The port of a plain ws:// URL on this machine, else null (a remote or TLS core). */
export function loopbackPort(url: string): number | null {
  try {
    const u = new URL(url);
    return u.protocol === "ws:" && LOOPBACK[u.hostname] === true ? Number(u.port || 80) : null;
  } catch {
    return null;
  }
}

/** `port` on loopback if nothing holds it now, else one the OS picks. ponytail: probed, not reserved; a race loses to a restart. */
async function freePort(port: number): Promise<number> {
  const server = createServer().listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (err) {
    if (port === 0) throw err;
    return freePort(0);
  }
  const address = server.address();
  await once(server.close(), "close");
  if (address === null || typeof address === "string") throw new Error("loopback listener has no port");
  return address.port;
}

/**
 * Reads `<home>/config.json` for the port and token. A missing file is created: random token, `disabled` plugins off,
 * and `preferredPort` unless another program holds it. One without a token gets one, every other key kept. A malformed
 * file throws untouched, as the core would refuse it too.
 */
export async function prepareLocalCore(home: string, preferredPort = DEFAULT_PORT, disabled: string[] = []): Promise<LocalCore> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, "config.json");
  const config: unknown = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { port: await freePort(preferredPort), plugins: { disabled } };
  if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error(`${file} is not a JSON object`);
  const c = config as Record<string, unknown>;
  const port = Number.isInteger(c.port) ? (c.port as number) : DEFAULT_PORT;
  if (typeof c.token === "string" && c.token !== "") return { home, port, token: c.token };
  const token = randomBytes(32).toString("base64url");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...c, token }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
  return { home, port, token };
}

/**
 * Starts `packages/core/dist/bin.js` under `appRoot` with this Electron binary in Node mode, output appended to
 * `<home>/logs/desktop-core.log` (the previous 5 MB kept as `.old`). Null when the app ships no core.
 */
export function spawnLocalCore(appRoot: string, core: LocalCore): ChildProcess | null {
  const bin = join(appRoot, "packages/core/dist/bin.js");
  if (!existsSync(bin)) return null;
  const logs = join(core.home, "logs");
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, "desktop-core.log");
  if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) renameSync(logFile, `${logFile}.old`);
  const out = openSync(logFile, "a", 0o600);
  // ponytail: Finder/Dock launches get launchd's bare PATH; Homebrew's usual prefixes cover git and friends, a login-shell PATH probe if not.
  const path = process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin", process.env.PATH].filter(Boolean).join(delimiter) : process.env.PATH;
  try {
    return spawn(process.execPath, [bin, "--home", core.home], {
      cwd: core.home,
      env: { ...process.env, PATH: path, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", out, out],
      windowsHide: true,
    });
  } finally {
    closeSync(out);
  }
}
