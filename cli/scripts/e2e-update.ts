// End-to-end self-update with real release archives (scripts/package-cli.mjs output), on this machine only:
//   bun scripts/e2e-update.ts <old archive> <new archive>
// Lays the old archive out as the bayuniverse.com installer does (apollo-cli/ flattened into <root>/<version>/,
// `.apollo-cli-sha256`, `current` as a junction or relative symlink), serves the new one from a fake release server on
// loopback with a manifest signed by a throwaway key (passed as the test-only `pinned`; the shipped binary only takes
// the release key), updates, runs the new launcher through `current`, then checks the shipped binary's own
// `apollo update` (not signed in: the plain reinstall message) and `apollo update --rollback`. Deletes everything after.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { cliArtifactName, type ChannelPlatform } from "../../apps/desktop/src/channel-manifest.ts";
import { checkAndUpdate, findInstall, MARKER, REINSTALL } from "../src/update.ts";

const [oldArg, newArg] = process.argv.slice(2);
if (!oldArg || !newArg) throw new Error("usage: bun scripts/e2e-update.ts <old archive> <new archive>");
const win = process.platform === "win32";
const platform = `${process.platform}-${process.arch}` as ChannelPlatform;
const exe = win ? "apollo.exe" : "apollo";
const tar = win ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const versionOf = (file: string) => /^apollo-cli-(\d+\.\d+\.\d+)-/.exec(basename(file))?.[1] ?? "";
const [oldFile, newFile] = [resolve(oldArg), resolve(newArg)];
const [from, to] = [versionOf(oldFile), versionOf(newFile)];
if (!from || !to || basename(newFile) !== cliArtifactName(to, platform)) throw new Error("both arguments must be apollo-cli-<version>-<platform> archives for this platform");
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const check = (ok: unknown, what: string) => {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok   ${what}`);
};

const work = mkdtempSync(join(tmpdir(), "apollo-cli-e2e-update-"));
const root = join(work, "cli");
let server: ReturnType<typeof Bun.serve> | null = null;
try {
  // The installer's layout.
  mkdirSync(join(work, "x"), { recursive: true });
  execFileSync(tar, ["-xf", oldFile, "-C", join(work, "x")]);
  mkdirSync(root, { recursive: true });
  renameSync(join(work, "x", "apollo-cli"), join(root, from));
  writeFileSync(join(root, from, MARKER), `${sha(oldFile)}\n`);
  if (win) symlinkSync(join(root, from), join(root, "current"), "junction");
  else symlinkSync(from, join(root, "current"));
  const launcher = join(root, "current", "bin", exe);
  const install = findInstall(launcher);
  check(install?.layout === "flat" && basename(install.versionDir) === from, `the installed ${from} is found through current`);

  // The release server, with a throwaway key.
  const key = join(work, "key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "apollo-e2e-update", "-f", key]);
  const body = readFileSync(newFile);
  const manifest = Buffer.from(`${JSON.stringify({
    schema: 1, product: "apollo", platform, version: to, seq: 1,
    releasedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    artifacts: [{ name: win ? `Apollo-Setup-${to}-win32-x64.exe` : `Apollo-${to}-darwin-arm64.zip`, size: 1, sha256: "0".repeat(64) }, { name: basename(newFile), size: body.length, sha256: sha(newFile) }],
  }, null, 2)}\n`);
  writeFileSync(join(work, "manifest.json"), manifest);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "apollo-release", join(work, "manifest.json")], { stdio: "pipe" });
  const sig = readFileSync(join(work, "manifest.json.sig"));
  const hits: string[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(path);
      if (req.headers.get("authorization") !== "Bearer e2e-access") return new Response("sign in", { status: 401 });
      if (path === `/${platform}/latest/manifest.json`) return new Response(new Uint8Array(manifest));
      if (path === `/${platform}/latest/manifest.json.sig`) return new Response(new Uint8Array(sig));
      if (path === `/${platform}/${to}/${basename(newFile)}`) return new Response(new Uint8Array(body));
      return new Response("not found", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  // The update, with the real launcher check (the new apollo runs and says its version).
  const r = await checkAndUpdate({ install: install!, current: from, token: "e2e-access", platform, base, pinned: readFileSync(`${key}.pub`, "utf8"), log: (l) => console.log(`     ${l}`) });
  check(r.kind === "updated" && r.version === to, `updated ${from} -> ${to}`);
  check(resolve(realpathSync(join(root, "current"))) === resolve(realpathSync(join(root, to))), `current points at ${to}`);
  if (!win) check(readlinkSync(join(root, "current")) === to, "current is the relative symlink the installer makes");
  check(readFileSync(join(root, to, MARKER), "utf8").trim() === sha(newFile), `${to}/${MARKER} holds the archive's sha256`);
  check(existsSync(join(root, from, "bin", exe)), `${from} is kept for rollback`);
  const said = spawnSync(launcher, ["--version"], { encoding: "utf8" }).stdout.trim();
  check(said === `apollo ${to}`, `current/bin/${exe} now says "${said}"`);

  // The shipped binary: no sign-in (a throwaway credential service), so it says how to get back on track.
  const env = { ...process.env, APOLLO_UPDATE_BASE: base, APOLLO_CLI_SECRET_SERVICE: `apollo-e2e-${Date.now()}` };
  const signedOut = spawnSync(launcher, ["update"], { encoding: "utf8", env });
  check(signedOut.status !== 0 && signedOut.stderr.includes(REINSTALL), `apollo update signed out: "${signedOut.stderr.trim()}"`);
  const back = spawnSync(launcher, ["update", "--rollback"], { encoding: "utf8", env });
  check(back.status === 0 && resolve(realpathSync(join(root, "current"))) === resolve(realpathSync(join(root, from))), `apollo update --rollback: "${back.stderr.trim()}"`);
  check(spawnSync(launcher, ["--version"], { encoding: "utf8" }).stdout.trim() === `apollo ${from}`, `current/bin/${exe} says ${from} again`);
  console.log(`E2E_UPDATE_OK (${hits.length} requests)`);
} finally {
  server?.stop(true);
  rmSync(work, { recursive: true, force: true });
}
