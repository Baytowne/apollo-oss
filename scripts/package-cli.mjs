#!/usr/bin/env node
// Packages the Apollo terminal client for this machine's platform as the release ships it: the compiled launcher, its
// native add-on, and a bundled engine (an official Node runtime plus the core and the public plugins with their pinned
// runtime dependencies, staged like the desktop's app folder by scripts/lib/stage-app.mjs), so it needs no desktop app.
//
//   npm run build && (cd cli && bun install --frozen-lockfile && bun scripts/build.ts --version 1.2.3)
//   node scripts/package-cli.mjs --version 1.2.3            -> <out>/apollo-cli-1.2.3-<platform>.zip | .tar.gz
//
// Layout (everything under apollo-cli/; installers and `apollo update` extract it into <install root>/<version>/):
//   apollo-cli/bin/apollo(.exe)          the launcher (cli/dist), with pi_natives.<platform>.node beside it
//   apollo-cli/core/node(.exe)           Node, checked against the hash pinned below
//   apollo-cli/core/app/                 packages/core, the public plugins, node_modules
//   apollo-cli/account.json              the public sign-in: Bay ID, client apollo-cli
//
// --no-archive stops after the folder (a Mac build signs it first); --archive-only archives a folder an earlier
// --no-archive run left. In this private repository plugins release/public-manifest.json marks private are left out;
// the public export has only public ones. Prints APOLLO_CLI_ARCHIVE: <path> <bytes> <sha256>.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { download, pluginDirs, readJson, sha, stageCore } from "./lib/stage-app.mjs";

const REPO = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    version: { type: "string" },
    "cli-dist": { type: "string", default: join(REPO, "cli/dist") },
    out: { type: "string", default: join(REPO, "cli/out") },
    cache: { type: "string", default: join(REPO, "apps/desktop/out/cache") },
    "no-archive": { type: "boolean", default: false },
    "archive-only": { type: "boolean", default: false },
  },
});

// The project targets Node 24 (package.json engines); the current 24 LTS. Hashes from nodejs.org's SHASUMS256.txt for
// that release, whose clearsigned SHASUMS256.txt.asc was checked against the Node release keys when they were pinned.
const NODE = {
  version: "24.23.0",
  "win32-x64": { file: "node-v24.23.0-win-x64.zip", sha256: "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772" },
  "darwin-arm64": { file: "node-v24.23.0-darwin-arm64.tar.gz", sha256: "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6" },
};
const ARCHIVE_EXT = { "win32-x64": ".zip", "darwin-arm64": ".tar.gz" };
const ISSUER = "https://bayuniverse.com/oidc";
const CLIENT_ID = "apollo-cli";

const platform = `${process.platform}-${process.arch}`;
if (!NODE[platform]) throw new Error(`the terminal client is released for ${Object.keys(ARCHIVE_EXT).join(" and ")}, not ${platform}`);
const version = args.version;
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("--version must be major.minor.patch, as the release is signed");
const win = process.platform === "win32";
const out = resolve(args.out);
const top = join(out, platform, "apollo-cli");
const archive = join(out, `apollo-cli-${version}-${platform}${ARCHIVE_EXT[platform]}`);
// Windows' own tar.exe (bsdtar) writes zip files; Git Bash's GNU tar on PATH does neither zip nor C:\ paths.
const tar = win ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

if (!args["archive-only"]) {
  const dist = resolve(args["cli-dist"]);
  const exe = win ? "apollo.exe" : "apollo";
  const addon = `pi_natives.${platform}.node`;
  for (const f of [exe, addon]) if (!existsSync(join(dist, f))) throw new Error(`${join(dist, f)} is missing: run bun scripts/build.ts --version ${version} in cli/ first`);
  for (const required of ["packages/core/dist/bin.js", "packages/plugin-sdk/dist", "packages/protocol/dist"])
    if (!existsSync(join(REPO, required))) throw new Error(`${required} is missing; run npm run build first`);
  // The launcher says its version; it must be the release's, or `apollo update` would loop on it.
  const said = execFileSync(join(dist, exe), ["--version"], { encoding: "utf8" }).trim();
  if (said !== `apollo ${version}`) throw new Error(`${exe} says "${said}", not "apollo ${version}": build it with --version ${version}`);

  rmSync(join(out, platform), { recursive: true, force: true });
  mkdirSync(join(top, "bin"), { recursive: true });
  cpSync(join(dist, exe), join(top, "bin", exe));
  cpSync(join(dist, addon), join(top, "bin", addon));
  cpSync(join(REPO, "cli/THIRD-PARTY-NOTICES.md"), join(top, "THIRD-PARTY-NOTICES.md"));
  writeFileSync(join(top, "account.json"), `${JSON.stringify({ required: true, name: "Bay ID", issuer: ISSUER, clientId: CLIENT_ID }, null, 2)}\n`);

  // Node: only the runtime and its license.
  const n = NODE[platform];
  const tarball = await download(resolve(args.cache), `https://nodejs.org/dist/v${NODE.version}/${n.file}`, n.file, (file) => sha("sha256", file) === n.sha256);
  const unpack = join(out, platform, "node-unpack");
  mkdirSync(unpack, { recursive: true });
  execFileSync(tar, ["-xf", tarball, "-C", unpack]);
  const nodeDir = join(unpack, n.file.replace(/\.(zip|tar\.gz)$/, ""));
  mkdirSync(join(top, "core"), { recursive: true });
  cpSync(join(nodeDir, win ? "node.exe" : "bin/node"), join(top, "core", win ? "node.exe" : "node"));
  cpSync(join(nodeDir, "LICENSE"), join(top, "core", "NODE-LICENSE"));
  rmSync(unpack, { recursive: true, force: true });

  // The core and the public plugins.
  const manifestFile = join(REPO, "release/public-manifest.json");
  const classes = existsSync(manifestFile) ? readJson(manifestFile).plugins : null;
  const all = pluginDirs(REPO);
  const unknown = classes ? all.filter((d) => classes[d] !== "public" && classes[d] !== "private") : [];
  if (unknown.length) throw new Error(`plugins not classified in release/public-manifest.json: ${unknown.join(", ")}`);
  const plugins = classes ? all.filter((d) => classes[d] === "public") : all;
  const app = join(top, "core", "app");
  const packages = await stageCore({ repo: REPO, app, platform: process.platform, arch: process.arch, cache: resolve(args.cache), plugins });
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ name: "@apollo/cli-engine", version, private: true }, null, 2)}\n`);
  console.log(`APOLLO_CLI_STAGE:${top} (Node ${NODE.version}, ${plugins.length} plugins, ${packages} packages)`);
}

if (!args["no-archive"]) {
  if (!existsSync(join(top, "bin"))) throw new Error(`${top} is missing: run without --archive-only first`);
  rmSync(archive, { force: true });
  // -a picks zip from the name on Windows; the Mac archive leaves out Finder metadata (AppleDouble ._ files).
  if (win) execFileSync(tar, ["-a", "-c", "-f", archive, "-C", join(out, platform), "apollo-cli"]);
  else execFileSync(tar, ["--no-mac-metadata", "-czf", archive, "-C", join(out, platform), "apollo-cli"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  console.log(`APOLLO_CLI_ARCHIVE: ${archive} ${statSync(archive).size} ${sha("sha256", archive)}`);
}
