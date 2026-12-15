// `apollo update` and the daily check: the signed release channel the desktop uses (apps/desktop/src/channel-manifest.ts
// and sshsig.ts: same release key, namespace, seq and expiry rules), with the terminal client's own archive from the
// same manifest. A new version is extracted into its own folder beside the running one, checked, and `current` is
// flipped to it; the running files are never replaced, and the previous version stays for rollback.
//
// Install layout (the installers from bayuniverse.com/apollo make it): the archive's apollo-cli/ folder flattened into
// <root>/<version>/ (so <root>/<version>/bin/apollo(.exe)), a `.apollo-cli-sha256` marker holding the archive's sha256,
// and <root>/current pointing at <version> (a directory junction on Windows, a relative symlink on macOS). A root
// whose `current` points at <root>/<version>/apollo-cli (the archive extracted whole) is handled too.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ChannelError, channelBase, cliArtifact, compareSemver, PLATFORMS, SeqStore, validSemver, verifyManifest, type ChannelArtifact, type ChannelPlatform } from "../../apps/desktop/src/channel-manifest.ts";

export const DEFAULT_UPDATE_BASE = "https://bayuniverse.com/api/apollo/release";
export const REINSTALL = "run the install command from bayuniverse.com/apollo again";
export const MARKER = ".apollo-cli-sha256";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_MANIFEST = 64 * 1024;
const MAX_SIG = 16 * 1024;
const LOCK_STALE_MS = 15 * 60_000;

export class UpdateError extends Error {}

export interface Install {
  /** The install root holding the version folders and `current`. */
  root: string;
  /** The version folder this program runs from. */
  versionDir: string;
  /** "flat": `current` -> <root>/<version> (the installers); "nested": `current` -> <root>/<version>/apollo-cli. */
  layout: "flat" | "nested";
}

/** The install this executable runs from, or null when it was not installed in the release layout (source, a copy). */
export function findInstall(execPath = process.execPath): Install | null {
  let exe: string;
  try {
    exe = realpathSync(execPath);
  } catch {
    return null;
  }
  const top = dirname(dirname(exe));
  const nested = basename(top) === "apollo-cli" && validSemver(basename(dirname(top)));
  const versionDir = nested ? dirname(top) : top;
  if (!validSemver(basename(versionDir))) return null;
  const root = dirname(versionDir);
  if (!existsSync(join(root, "current"))) return null;
  return { root, versionDir, layout: nested ? "nested" : "flat" };
}

export function channelPlatform(): ChannelPlatform | null {
  const p = `${process.platform}-${process.arch}`;
  return (PLATFORMS as readonly string[]).includes(p) ? (p as ChannelPlatform) : null;
}

export type CheckResult =
  | { kind: "current"; version: string }
  | { kind: "stale"; version: string; expiresAt: string }
  | { kind: "updated"; version: string; from: string; dir: string };

export interface UpdateOptions {
  install: Install;
  /** The running version. */
  current: string;
  /** The Bay ID access token (client apollo-cli). */
  token: string;
  platform: ChannelPlatform;
  /** Default https://bayuniverse.com/api/apollo/release; APOLLO_UPDATE_BASE (https, or http to loopback) for tests. */
  base?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests only: production always verifies against the compiled-in release key. */
  pinned?: string;
  /** Runs the new launcher to check it says its version; tests may replace it. */
  checkLauncher?: (exe: string, version: string) => Promise<void>;
  log?: (line: string) => void;
}

/** Fetch the latest signed manifest; when it names a newer version, install it beside this one and flip `current`. */
export async function checkAndUpdate(o: UpdateOptions): Promise<CheckResult> {
  const base = channelBase(o.base ?? DEFAULT_UPDATE_BASE);
  if (base === null) throw new UpdateError("the update address is not https");
  const fetchImpl = o.fetch ?? globalThis.fetch.bind(globalThis);
  const url = (...segments: string[]) => [base, o.platform, ...segments.map(encodeURIComponent)].join("/");
  const get = async (target: string, accept?: string, signal?: AbortSignal): Promise<Response> => {
    const res = await fetchImpl(target, {
      headers: { authorization: `Bearer ${o.token}`, ...(accept ? { accept } : {}) },
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) throw new UpdateError(`bayuniverse.com did not allow the download (HTTP ${res.status}): sign in again with apollo login, or ${REINSTALL}`);
    if (!res.ok) throw new UpdateError(`the update server returned HTTP ${res.status}`);
    return res;
  };

  const bytes = await capped(await get(url("latest", "manifest.json"), "application/json"), MAX_MANIFEST, "manifest");
  const sig = await capped(await get(url("latest", "manifest.json.sig")), MAX_SIG, "signature");
  const now = (o.now ?? Date.now)();
  let verdict;
  try {
    verdict = verifyManifest(bytes, sig, { platform: o.platform, current: o.current, seen: new SeqStore(join(o.install.root, "update-channel.json")), now, ...(o.pinned && { pinned: o.pinned }) });
  } catch (e) {
    const message = (e as Error).message;
    throw new UpdateError(e instanceof ChannelError && /needs Apollo/.test(message) ? `${message.replace(/; install it.*$/, "")}: ${REINSTALL}` : message);
  }
  if (verdict.kind === "stale") return { kind: "stale", version: verdict.manifest.version, expiresAt: verdict.manifest.expiresAt };
  if (verdict.kind === "current") return { kind: "current", version: verdict.manifest.version };
  const version = verdict.manifest.version;
  const artifact = cliArtifact(verdict.manifest);

  const release = takeLock(o.install.root);
  try {
    // Already here (installed earlier, then rolled back): like the installer, only `current` moves.
    const have = join(o.install.root, version);
    if (readMarker(have) === artifact.sha256 && existsSync(join(have, "bin", launcherName())) && o.install.layout === "flat") {
      flipCurrent(o.install, version);
      return { kind: "updated", version, from: o.current, dir: have };
    }
    const archive = await downloadArtifact(o.install.root, artifact, (signal) => get(url(version, artifact.name), undefined, signal), o.log);
    const dir = await installVersion(o.install, version, archive, artifact.sha256, o.checkLauncher ?? checkLauncher);
    rmSync(join(o.install.root, ".download"), { recursive: true, force: true });
    flipCurrent(o.install, version);
    prune(o.install, version);
    return { kind: "updated", version, from: o.current, dir };
  } finally {
    release();
  }
}

async function capped(res: Response, max: number, what: string): Promise<Buffer> {
  if (Number(res.headers.get("content-length") ?? "0") > max) throw new UpdateError(`the ${what} is too large`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > max) throw new UpdateError(`the ${what} is too large`);
  return body;
}

/** One update at a time per install root; a lock older than 15 minutes is a crashed run's. */
function takeLock(root: string): () => void {
  const file = join(root, ".update.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(file, "wx"));
      return () => rmSync(file, { force: true });
    } catch {
      const age = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age < LOCK_STALE_MS) throw new UpdateError("another apollo is updating right now; try again in a minute");
      rmSync(file, { force: true });
    }
  }
  throw new UpdateError("could not take the update lock");
}

function sha256File(file: string): Promise<string> {
  return new Promise((ok, no) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("error", no)
      .on("end", () => ok(h.digest("hex")));
  });
}

/** Downloads the archive into <root>/.download, refusing more bytes than the signed size; checks size and sha256. */
async function downloadArtifact(root: string, a: ChannelArtifact, get: (signal: AbortSignal) => Promise<Response>, log?: (line: string) => void): Promise<string> {
  const dir = join(root, ".download");
  mkdirSync(dir, { recursive: true });
  const final = join(dir, a.name);
  const part = `${final}.part`;
  rmSync(part, { force: true });
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(new Error("the download stalled")), IDLE_TIMEOUT_MS);
  try {
    log?.(`downloading ${a.name} (${(a.size / 1_048_576).toFixed(0)} MB)`);
    const res = await get(idle.signal);
    if (res.body === null) throw new UpdateError("the update server sent no archive");
    const fd = openSync(part, "w");
    let got = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(new Error("the download stalled")), IDLE_TIMEOUT_MS);
        got += chunk.length;
        if (got > a.size) throw new UpdateError("the archive is larger than the signed manifest says");
        writeSync(fd, chunk);
      }
    } finally {
      closeSync(fd);
    }
    const sha = await sha256File(part);
    if (got !== a.size || sha !== a.sha256) throw new UpdateError(got !== a.size ? `size mismatch: got ${got} bytes, expected ${a.size}` : "sha256 mismatch: the download does not match the signed manifest");
    renameSync(part, final);
    return final;
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function readMarker(dir: string): string | null {
  try {
    return readFileSync(join(dir, MARKER), "utf8").trim();
  } catch {
    return null;
  }
}

const launcherName = () => (process.platform === "win32" ? "apollo.exe" : "apollo");

function run(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((ok, no) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.once("error", no);
    child.once("exit", (code) => ok({ code: code ?? -1, out }));
  });
}

async function checkLauncher(exe: string, version: string): Promise<void> {
  const { code, out } = await run(exe, ["--version"]);
  if (code !== 0 || out.trim() !== `apollo ${version}`) throw new UpdateError(`the new apollo did not start (${out.trim().slice(0, 200) || `exit ${code}`})`);
}

/**
 * Extracts the archive (bsdtar: Windows' own tar.exe reads zip; it refuses `..` and absolute paths) into a temporary
 * folder, checks the launcher, then renames it to <root>/<version> with the installers' sha256 marker.
 */
async function installVersion(install: Install, version: string, archive: string, sha256: string, check: (exe: string, version: string) => Promise<void>): Promise<string> {
  const { root, versionDir } = install;
  const dest = join(root, version);
  if (resolve(dest) === resolve(versionDir)) throw new UpdateError(`${version} is the running version`);
  const tmp = join(root, `.${version}.${process.pid}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const { code, out } = await run(tar, ["-xf", archive, "-C", tmp]);
    if (code !== 0) throw new UpdateError(`could not extract the update: ${out.trim().slice(0, 200)}`);
    const top = join(tmp, "apollo-cli");
    if (!existsSync(join(top, "bin", launcherName()))) throw new UpdateError("the update archive has no apollo-cli/bin launcher");
    await check(join(top, "bin", launcherName()), version);
    writeFileSync(join(install.layout === "flat" ? top : tmp, MARKER), `${sha256}\n`);
    rmSync(dest, { recursive: true, force: true });
    renameSync(install.layout === "flat" ? top : tmp, dest);
    return dest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const targetFor = (install: Install, version: string) => (install.layout === "flat" ? join(install.root, version) : join(install.root, version, "apollo-cli"));

/** Where `current` points now (absolute, resolved), or null. */
function currentTarget(root: string): string | null {
  try {
    return realpathSync(join(root, "current"));
  } catch {
    return null;
  }
}

/**
 * Points `current` at `version`. macOS: a new relative symlink renamed over the old one (atomic). Windows: the junction
 * is removed (a running apollo keeps its open files: they are in its own version folder) and made again; if that fails
 * the old one is put back.
 */
export function flipCurrent(install: Install, version: string): void {
  const current = join(install.root, "current");
  const target = targetFor(install, version);
  if (process.platform === "win32") {
    const before = currentTarget(install.root);
    unlinkSync(current);
    try {
      symlinkSync(target, current, "junction");
    } catch (e) {
      if (before) symlinkSync(before, current, "junction");
      throw new UpdateError(`could not point ${current} at ${version}: ${(e as Error).message}`);
    }
  } else {
    const next = `${current}.${process.pid}.new`;
    rmSync(next, { force: true });
    symlinkSync(install.layout === "flat" ? version : join(version, "apollo-cli"), next);
    renameSync(next, current);
  }
  const now = currentTarget(install.root);
  if (now === null || resolve(now) !== resolve(realpathSync(target))) throw new UpdateError(`${current} does not point at ${version}`);
}

/** Keeps the new version and the running one (for rollback); removes older version folders. */
function prune(install: Install, version: string): void {
  const keep = new Set([version, basename(install.versionDir)]);
  for (const name of readdirSync(install.root)) {
    if (!validSemver(name) || keep.has(name)) continue;
    if (compareSemver(name, version) > 0) continue; // a newer one installed by hand
    try {
      rmSync(join(install.root, name), { recursive: true, force: true });
    } catch {
      /* still in use (a core an older apollo started): the next update removes it */
    }
  }
}

/** Points `current` back at the newest other installed version (after a bad update); null when there is none. */
export function rollback(install: Install): string | null {
  const now = currentTarget(install.root);
  const others = readdirSync(install.root)
    .filter(validSemver)
    .filter((v) => existsSync(join(targetFor(install, v), "bin", launcherName())))
    .filter((v) => now === null || resolve(realpathSync(targetFor(install, v))) !== resolve(now))
    .sort(compareSemver);
  const previous = others.at(-1);
  if (!previous) return null;
  flipCurrent(install, previous);
  return previous;
}

// ---------- The daily check ----------

export function dueForCheck(root: string, now = Date.now()): boolean {
  try {
    const v = JSON.parse(readFileSync(join(root, "update-check.json"), "utf8")) as { checkedAt?: unknown };
    return typeof v.checkedAt !== "number" || now - v.checkedAt >= CHECK_EVERY_MS || v.checkedAt > now;
  } catch {
    return true;
  }
}

export function markChecked(root: string, now = Date.now()): void {
  try {
    writeFileSync(join(root, "update-check.json"), `${JSON.stringify({ checkedAt: now })}\n`);
  } catch {
    /* a read-only root checks again next time */
  }
}

/** Where it is installed and what `current` names. */
export function describeInstall(install: Install): string {
  let link: string;
  try {
    link = readlinkSync(join(install.root, "current"));
  } catch {
    link = currentTarget(install.root) ?? "?";
  }
  return `${install.root} (current -> ${link})`;
}
