// Installs a verified channel update on the owner's click: checks the downloaded installer once more, then starts a
// detached helper that waits for Apollo to exit, installs and reopens Apollo. Windows starts the per-user NSIS setup
// itself with /S /UPDATE into the folder Apollo runs from: the setup waits for Apollo.exe to be free and reopens it
// (apollo.nsi). A PowerShell helper did this through 1.0.9 and never ran: started detached, PowerShell has no console
// and exits at once, so the click only closed Apollo. macOS swaps Apollo.app for the one in the zip after codesign
// confirms it is signed by Team ID ABCDE00000. Every process is started through the injected `spawn`/`run`, so tests
// never run one.
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { ARTIFACT } from "./channel.js";
import { VERIFIED } from "./bundles.js";

export const TEAM_ID = "ABCDE00000";
export const BUNDLE_ID = "com.example.apollo.desktop";
/** codesign's designated-requirement check: Apple-anchored, this bundle id, this team. */
export const MAC_REQUIREMENT = `identifier "${BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "${TEAM_ID}"`;
/** How long the helper waits for Apollo (and its core) to exit before giving up and reopening it. */
const WAIT_SECONDS = 120;

export interface SpawnLike {
  (command: string, args: string[], options: { detached: boolean; stdio: "ignore"; windowsHide: boolean; windowsVerbatimArguments?: boolean; argv0?: string }): { unref(): void };
}
export type RunLike = (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface ApplyDeps {
  platform: NodeJS.Platform;
  /** process.execPath: <install dir>\Apollo.exe, or Apollo.app/Contents/MacOS/Apollo. */
  execPath: string;
  pid: number;
  env: NodeJS.ProcessEnv;
  spawn: SpawnLike;
  run: RunLike;
}

export interface InstallPlan {
  command: string;
  args: string[];
  /** Starts the helper. Call it, then exit the app at once. */
  launch(): void;
}

function sha256File(file: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (c) => h.update(c)).on("error", fail).on("end", () => ok(h.digest("hex")));
  });
}

/**
 * The setup's arguments for an update: silent, /UPDATE (wait up to two minutes for Apollo.exe to be free, reopen Apollo
 * afterwards, also when the wait ran out) and the folder Apollo runs from. NSIS reads /D= to the end of the command
 * line and refuses quotes there, so it goes last and the line is passed as written.
 */
export function windowsArgs(exe: string): string[] {
  return ["/S", "/UPDATE", `/D=${win32.dirname(exe)}`];
}

/** The helper's shell script ($1 pid, $2 new app, $3 installed app, $4 requirement): wait, re-verify, swap, reopen. */
export const MAC_SCRIPT = [
  `i=0; while kill -0 "$1" 2>/dev/null && [ $i -lt ${WAIT_SECONDS * 2} ]; do sleep 0.5; i=$((i+1)); done`,
  `if /usr/bin/codesign --verify --deep --strict -R="$4" "$2"; then`,
  `  old="$3.old-$$"`,
  `  if mv "$3" "$old"; then`,
  `    if mv "$2" "$3"; then rm -rf "$old"; else mv "$old" "$3"; fi`,
  `  fi`,
  `fi`,
  `/usr/bin/open "$3"`,
].join("\n");

/**
 * Checks the ready update in `<root>/<version>` and returns the helper that installs it. Throws (and the app keeps
 * running) when the file is missing or changed, it is the wrong kind for this platform, or (macOS) the new app is not
 * signed by the team or the app's folder is not writable.
 */
export async function prepareInstall(dir: string, deps: ApplyDeps): Promise<InstallPlan> {
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8").trim();
    } catch {
      return null;
    }
  };
  const name = read(ARTIFACT);
  const sha = read(VERIFIED);
  if (name === null || sha === null || basename(name) !== name) throw new Error("the downloaded update is incomplete; it downloads again at the next check");
  const file = join(dir, name);
  if (!existsSync(file) || (await sha256File(file)) !== sha) {
    rmSync(join(dir, VERIFIED), { force: true });
    throw new Error("the downloaded update changed on disk; it downloads again at the next check");
  }
  const plan = (command: string, args: string[], extra: { windowsVerbatimArguments?: boolean; argv0?: string } = {}): InstallPlan => ({
    command,
    args,
    launch: () => deps.spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, ...extra }).unref(),
  });

  if (deps.platform === "win32") {
    if (!name.toLowerCase().endsWith(".exe")) throw new Error("this update is not a Windows installer");
    // Verbatim, so /D= stays unquoted; the setup's own path is quoted by hand as the line's first word.
    return plan(file, windowsArgs(deps.execPath), { windowsVerbatimArguments: true, argv0: `"${file}"` });
  }

  if (deps.platform === "darwin") {
    if (!name.toLowerCase().endsWith(".zip")) throw new Error("this update is not a zipped Apollo.app");
    const app = resolve(deps.execPath, "../../..");
    if (!app.endsWith(".app")) throw new Error("Apollo is not running from an app bundle");
    try {
      accessSync(dirname(app), constants.W_OK);
    } catch {
      throw new Error(`Apollo cannot replace itself in ${dirname(app)}; move Apollo to Applications and try again`);
    }
    const stage = join(dir, "staged");
    rmSync(stage, { recursive: true, force: true });
    // Absolute paths: an app opened from Finder gets launchd's bare PATH.
    const unzip = await deps.run("/usr/bin/ditto", ["-x", "-k", file, stage]);
    if (unzip.code !== 0) throw new Error(`could not unpack the update: ${unzip.stderr.trim() || `ditto exited ${unzip.code}`}`);
    const next = join(stage, "Apollo.app");
    if (!existsSync(next)) throw new Error("the update holds no Apollo.app");
    const check = await deps.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${MAC_REQUIREMENT}`, next]);
    if (check.code !== 0) throw new Error(`the update is not signed by Apollo's developer: ${check.stderr.trim() || `codesign exited ${check.code}`}`);
    const info = await deps.run("/usr/bin/codesign", ["-dv", "--verbose=2", next]);
    const team = /^TeamIdentifier=(.+)$/m.exec(`${info.stdout}\n${info.stderr}`)?.[1]?.trim();
    if (info.code !== 0 || team !== TEAM_ID) throw new Error(`the update is signed by team ${team ?? "none"}, not ${TEAM_ID}`);
    return plan("/bin/sh", ["-c", MAC_SCRIPT, "apollo-update", String(deps.pid), next, app, MAC_REQUIREMENT]);
  }

  throw new Error(`updates cannot be installed on ${deps.platform}`);
}
