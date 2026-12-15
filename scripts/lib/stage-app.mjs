// Stages the core and its plugins with exactly the runtime dependencies package-lock.json pins for a target platform:
// the part of an Apollo app folder both the desktop (scripts/package-desktop.mjs) and the terminal client's bundled engine
// (scripts/package-cli.mjs) ship. Downloads (lockfile tarballs missing locally) are checked against the lockfile's
// integrity and cached under `cache`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";

export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

export function sha(algorithm, file, encoding = "hex") {
  return createHash(algorithm).update(readFileSync(file)).digest(encoding);
}

/** Fetches into `cache` once; `check(file)` must pass or the download is deleted and the build stops. */
export async function download(cache, url, name, check) {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, name);
  if (!existsSync(file)) {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  if (!check(file)) {
    rmSync(file);
    throw new Error(`${name} failed its integrity check`);
  }
  return file;
}

// Workspace packages copy without sources, tests or build state.
const SKIP_WORKSPACE = new Set(["src", "node_modules", "out", "tsconfig.json", "tsconfig.tsbuildinfo", "test"]);
export function copyWorkspace(from, to) {
  cpSync(from, to, { recursive: true, dereference: true, filter: (src) => src === from || !SKIP_WORKSPACE.has(basename(src)) });
}

/** Plugin folders (those with an apollo.plugin.json) under `<repo>/plugins`. */
export const pluginDirs = (repo) => readdirSync(join(repo, "plugins")).filter((d) => existsSync(join(repo, "plugins", d, "apollo.plugin.json")));

/**
 * Copies `plugins` and packages/core into `app`, then every runtime dependency reachable from `roots` (extra
 * `{ at, deps }` starting points, e.g. the desktop shell), the core and those plugins, resolved through the lockfile
 * like Node resolves them. `skip` names packages never shipped (the desktop's own Electron runtime). Returns the
 * number of packages shipped.
 */
export async function stageCore({ repo, app, platform, arch, cache, plugins, roots = [], skip = new Set() }) {
  const lock = readJson(join(repo, "package-lock.json")).packages;
  /** Does a lockfile entry's os/cpu (with "!" exclusions) admit the target? */
  const runsOn = (entry) => {
    const ok = (list, value) => !list || (list.some((v) => !v.startsWith("!")) ? list.includes(value) : !list.includes(`!${value}`));
    return ok(entry.os, platform) && ok(entry.cpu, arch);
  };

  /** Workspace name -> repo-relative directory, from the files on disk (the lockfile may not list a brand-new plugin yet). */
  const workspaces = new Map();
  for (const group of ["packages", "plugins", "apps"])
    for (const dir of readdirSync(join(repo, group))) {
      const manifest = join(repo, group, dir, "package.json");
      if (existsSync(manifest)) workspaces.set(readJson(manifest).name, `${group}/${dir}`);
    }

  for (const id of plugins) {
    const manifest = readJson(join(repo, "plugins", id, "apollo.plugin.json"));
    if (!existsSync(join(repo, "plugins", id, manifest.server))) throw new Error(`plugins/${id}: ${manifest.server} is missing; run npm run build first`);
    copyWorkspace(join(repo, "plugins", id), join(app, "plugins", id));
  }
  copyWorkspace(join(repo, "packages/core"), join(app, "packages/core"));
  rmSync(join(app, "packages/core/scripts"), { recursive: true, force: true });

  const shipped = new Map(); // stage-relative path -> lock entry (or a workspace)
  const queue = [
    ...roots,
    { at: "packages/core", deps: readJson(join(repo, "packages/core/package.json")).dependencies },
    ...plugins.map((id) => ({ at: `plugins/${id}`, deps: readJson(join(repo, "plugins", id, "package.json")).dependencies })),
  ];
  const lookup = (from, name) => {
    for (let dir = from; ; dir = posix.dirname(dir)) {
      const path = posix.join(dir === "." ? "" : dir, "node_modules", name);
      if (lock[path]) return path;
      if (dir === "." || dir === "") return null;
    }
  };

  const fetches = [];
  while (queue.length > 0) {
    const { at, deps = {}, optional = {}, peers = {} } = queue.shift();
    for (const [name, kind] of [...Object.keys(deps).map((n) => [n, "dep"]), ...Object.keys(optional).map((n) => [n, "optional"]), ...Object.keys(peers).map((n) => [n, "peer"])]) {
      if (skip.has(name)) continue;
      if (workspaces.has(name)) {
        const path = `node_modules/${name}`;
        if (shipped.has(path)) continue;
        shipped.set(path, "workspace");
        copyWorkspace(join(repo, workspaces.get(name)), join(app, path));
        const pkg = readJson(join(repo, workspaces.get(name), "package.json"));
        queue.push({ at: path, deps: pkg.dependencies });
        continue;
      }
      const path = lookup(at, name);
      if (path === null) {
        if (kind !== "dep") continue; // an unmet optional or peer dependency
        throw new Error(`${at} needs ${name}, which package-lock.json does not have; update the lockfile`);
      }
      const entry = lock[path];
      if (shipped.has(path) || !runsOn(entry)) continue;
      shipped.set(path, entry);
      const local = join(repo, path);
      const localVersion = existsSync(join(local, "package.json")) ? readJson(join(local, "package.json")).version : null;
      if (localVersion === entry.version) {
        cpSync(local, join(app, path), { recursive: true, dereference: true, filter: (src) => src === local || basename(src) !== "node_modules" });
      } else {
        // Another platform's binary package, or an install that drifted from the lockfile: the pinned tarball.
        fetches.push(
          download(cache, entry.resolved, `${path.replaceAll("/", "+")}-${entry.version}.tgz`, (file) => `sha512-${sha("sha512", file, "base64")}` === entry.integrity).then((tgz) => {
            mkdirSync(join(app, path), { recursive: true });
            execFileSync("tar", ["-xzf", tgz, "-C", join(app, path), "--strip-components=1"]);
          }),
        );
      }
      const peersMeta = entry.peerDependenciesMeta ?? {};
      queue.push({
        at: path,
        deps: entry.dependencies,
        optional: entry.optionalDependencies,
        peers: Object.fromEntries(Object.entries(entry.peerDependencies ?? {}).filter(([n]) => !peersMeta[n]?.optional)),
      });
    }
  }
  await Promise.all(fetches);
  return shipped.size;
}
