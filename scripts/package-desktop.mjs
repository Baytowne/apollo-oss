#!/usr/bin/env node
// Packages the standalone Apollo desktop: the Electron shell, the web app, the core and every plugin, with exactly the
// runtime dependencies package-lock.json pins for the target platform. The app runs its core on its own Electron binary,
// so the installed machine needs no Node, repository, OMP or SSH.
//
//   npm run build && node scripts/package-desktop.mjs --platform win32    → <out>/Apollo-Setup-<version>-win32-x64.exe
//   (--version 1.0.1 stamps a release's version into the app; the installed app compares it with the release channel)
//   node scripts/package-desktop.mjs --platform darwin                     → <out>/darwin-arm64/ ; then on a Mac:
//   sh <out>/darwin-arm64/make-dmg.sh                                      → Apollo-<version>-darwin-arm64.dmg
//
// --app-only stops after the unpacked Windows app (<out>/win32-x64/Apollo.exe, what smoke-packaged.mjs runs).
// Downloads (Electron for another platform, lockfile tarballs missing locally, NSIS) are checked against pinned hashes
// and cached under --cache.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { copyWorkspace, download as downloadTo, pluginDirs, sha, stageCore } from "./lib/stage-app.mjs";

const REPO = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    platform: { type: "string", default: process.platform },
    arch: { type: "string" },
    out: { type: "string", default: join(REPO, "apps/desktop/out") },
    cache: { type: "string", default: join(REPO, "apps/desktop/out/cache") },
    "app-only": { type: "boolean", default: false },
    // Windows: only the NSIS installer, from an app folder an earlier --app-only run left in --out. Releases check the
    // unpacked app first, then compress it (most of a Windows build) while the Mac build is notarized.
    "installer-only": { type: "boolean", default: false },
    // canary: the side-by-side Windows dev build (own folder, profile, core home and port); stable is the default.
    product: { type: "string", default: "stable" },
    // A public build: the app offers Bay ID and needs an account, because access is decided by the bayuniverse server.
    account: { type: "boolean", default: false },
    // The release's version (major.minor.patch, as release/sign-release.mjs signs it); default: apps/desktop/package.json.
    version: { type: "string" },
  },
});
const PRODUCTS = {
  stable: { name: "Apollo", setupPrefix: "Apollo-Setup", aumid: "dev.apollo.desktop" },
  canary: { name: "Apollo Canary", setupPrefix: "Apollo-Canary-Setup", aumid: "dev.apollo.desktop.canary" },
};
const product = PRODUCTS[args.product];
if (product === undefined) throw new Error(`--product must be stable or canary, not ${args.product}`);
const platform = args.platform;
const arch = args.arch ?? (platform === "darwin" ? "arm64" : process.arch);
if (!["win32", "darwin"].includes(platform)) throw new Error(`--platform must be win32 or darwin, not ${platform}`);
const NSIS = { url: "https://downloads.sourceforge.net/project/nsis/NSIS%203/3.11/nsis-3.11.zip", sha256: "c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1" };
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const version = args.version ?? readJson(join(REPO, "apps/desktop/package.json")).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`--version must be major.minor.patch, not ${version}`);
const target = join(resolve(args.out), `${platform}-${arch}`);
const app = platform === "win32" ? join(target, "resources/app") : join(target, "app");
mkdirSync(args.cache, { recursive: true });

/** The per-user NSIS setup for the Windows app folder at `target`. */
async function buildInstaller() {
  const nsisZip = await download(NSIS.url, "nsis-3.11.zip", (file) => sha("sha256", file) === NSIS.sha256);
  const nsisDir = join(args.cache, "nsis-3.11");
  if (!existsSync(join(nsisDir, "makensis.exe"))) execFileSync("tar", ["-xf", nsisZip, "-C", args.cache]);
  const setup = join(resolve(args.out), `${product.setupPrefix}-${version}-win32-${arch}.exe`);
  const iconIco = join(REPO, "apps/desktop/assets/Apollo.ico");
  execFileSync(
    join(nsisDir, "makensis.exe"),
    ["-V2", "-INPUTCHARSET", "UTF8", `-DVERSION=${version}`, `-DSOURCE=${target}`, `-DOUTFILE=${setup}`, `-DICON=${iconIco}`, `-DPRODUCT=${product.name}`, `-DAUMID=${product.aumid}`, join(REPO, "apps/desktop/installer/apollo.nsi")],
    { stdio: "inherit" },
  );
  console.log(`APOLLO_SETUP:${setup} (${(statSync(setup).size / 1048576).toFixed(0)} MB, sha256 ${sha("sha256", setup)})`);
}
if (args["installer-only"]) {
  if (platform !== "win32" || process.platform !== "win32") throw new Error("--installer-only builds the Windows installer, on Windows");
  if (!existsSync(join(target, "Apollo.exe"))) throw new Error(`${target}\\Apollo.exe is missing: run with --app-only first`);
  await buildInstaller();
  process.exit(0);
}

/** Fetches into the cache once (scripts/lib/stage-app.mjs checks it). */
function download(url, name, check) {
  return downloadTo(args.cache, url, name, check);
}

// ---------- 1. Workspaces: the desktop shell, web build, core and every plugin ----------
for (const required of ["apps/web/dist/index.html", "apps/desktop/dist/loader.js", "packages/core/dist/bin.js", "packages/plugin-sdk/dist", "packages/protocol/dist"])
  if (!existsSync(join(REPO, required))) throw new Error(`${required} is missing; run npm run build first`);
rmSync(target, { recursive: true, force: true });
mkdirSync(app, { recursive: true });
if (args.account) writeFileSync(join(app, "account.json"), `${JSON.stringify({ required: true, issuer: "https://bayuniverse.com/oidc" }, null, 2)}\n`);
writeFileSync(join(app, "package.json"), `${JSON.stringify({ name: "@apollo/desktop", productName: product.name, version, main: "apps/desktop/dist/loader.js", private: true }, null, 2)}\n`);
cpSync(join(REPO, "apps/desktop/package.json"), join(app, "apps/desktop/package.json"));
copyWorkspace(join(REPO, "apps/desktop/dist"), join(app, "apps/desktop/dist"));
cpSync(join(REPO, "apps/desktop/assets"), join(app, "apps/desktop/assets"), { recursive: true });
cpSync(join(REPO, "apps/web/dist"), join(app, "apps/web/dist"), { recursive: true });

const plugins = pluginDirs(REPO);
const packages = await stageCore({
  repo: REPO,
  app,
  platform,
  arch,
  cache: args.cache,
  plugins,
  roots: [{ at: "apps/desktop", deps: readJson(join(REPO, "apps/desktop/package.json")).dependencies }],
  skip: new Set(["electron"]), // the runtime itself
});
console.log(`APOLLO_APP:${app} (${plugins.length} plugins, ${packages} packages)`);

// ---------- 3. Electron and the installer ----------
const electronPkg = join(REPO, "node_modules/electron");
const electronVersion = readJson(join(electronPkg, "package.json")).version;
const checksums = readJson(join(electronPkg, "checksums.json"));
const iconIco = join(REPO, "apps/desktop/assets/Apollo.ico");

if (platform === "win32") {
  if (process.platform !== "win32" || arch !== process.arch) throw new Error("build the Windows app on Windows for this machine's architecture");
  cpSync(join(electronPkg, "dist"), target, { recursive: true, filter: (src) => basename(src) !== "default_app.asar" });
  execFileSync(process.execPath, [join(REPO, "scripts/brand-windows-desktop.mjs"), join(target, "electron.exe"), iconIco, version], { stdio: "inherit" });
  const exe = join(target, "Apollo.exe");
  rmSync(exe, { force: true });
  cpSync(join(target, "electron.exe"), exe);
  rmSync(join(target, "electron.exe"));
  if (args["app-only"]) process.exit(0);
  await buildInstaller();
} else {
  // The Mac half needs macOS tools (ditto keeps the framework symlinks, codesign, hdiutil): stage what it needs.
  const zipName = `electron-v${electronVersion}-darwin-${arch}.zip`;
  const zip = await download(`https://github.com/electron/electron/releases/download/v${electronVersion}/${zipName}`, zipName, (file) => sha("sha256", file) === checksums[zipName]);
  cpSync(zip, join(target, "electron.zip"));
  cpSync(join(REPO, "apps/desktop/installer/make-dmg.sh"), join(target, "make-dmg.sh"));
  cpSync(join(REPO, "apps/desktop/scripts/smoke-packaged.mjs"), join(target, "smoke-packaged.mjs"));
  writeFileSync(join(target, "icon.png"), largestIcoPng(readFileSync(iconIco)));
  writeFileSync(join(target, "version"), `${version}\n`);
  console.log(`APOLLO_MAC_STAGE:${target} — copy it to a Mac and run: sh make-dmg.sh`);
}

/** The biggest PNG-encoded image in an .ico (the 256 px one), as the Mac icon source. */
function largestIcoPng(ico) {
  let best = null;
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const at = 6 + i * 16;
    const size = ico.readUInt32LE(at + 8);
    const offset = ico.readUInt32LE(at + 12);
    const data = ico.subarray(offset, offset + size);
    if (data.readUInt32BE(0) === 0x89504e47 && (best === null || data.length > best.length)) best = data;
  }
  if (best === null) throw new Error(`${relative(REPO, iconIco)} has no PNG image for the Mac icon`);
  return best;
}
