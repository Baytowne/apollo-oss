import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DesktopUpdateManifest } from "@apollo/protocol";

const run = promisify(execFile);

/** Largest chunk one `desktop/update/bundle` call returns (before base64). */
export const MAX_CHUNK = 4 * 1024 * 1024;
export const DEFAULT_CHUNK = 1024 * 1024;

/**
 * The release id the desktop app compares against: `APOLLO_RELEASE_ID`, else the release directory's name when the core
 * runs from `…/releases/<id>`, else null (a development checkout; the bundle hash names it instead).
 */
export function releaseId(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.APOLLO_RELEASE_ID?.trim();
  if (fromEnv) return fromEnv;
  return basename(dirname(repoRoot)) === "releases" ? basename(repoRoot) : null;
}

/** Paths, relative to the repo root, that the bundle carries; it mirrors the installed `resources\app` layout. */
export function bundlePaths(repoRoot: string): string[] {
  const web = join(repoRoot, "apps/web/dist/index.html");
  const desktopDist = join(repoRoot, "apps/desktop/dist");
  if (!existsSync(web)) throw new Error("apps/web/dist is not built");
  const js = existsSync(desktopDist) ? readdirSync(desktopDist).filter((f) => f.endsWith(".js")).sort() : [];
  if (!js.includes("main.js") || !js.includes("preload.js")) throw new Error("apps/desktop/dist is not built");
  return [
    "apps/web/dist",
    ...js.map((f) => `apps/desktop/dist/${f}`),
    ...(existsSync(join(repoRoot, "apps/desktop/assets/Apollo.ico")) ? ["apps/desktop/assets/Apollo.ico"] : []),
    // The desktop main process imports jose; shipping it keeps the bundle loadable without the installed node_modules.
    ...(existsSync(join(repoRoot, "node_modules/jose/package.json")) ? ["node_modules/jose"] : []),
  ];
}

export interface DesktopUpdates {
  manifest(): Promise<DesktopUpdateManifest>;
  chunk(version: string, offset: number, limit: number): Promise<{ version: string; offset: number; size: number; dataBase64: string; done: boolean }>;
}

/** Builds the bundle lazily, once per process, with the system `tar` (bsdtar on macOS; Windows 10+ unpacks it with tar.exe). */
export function createDesktopUpdates(repoRoot: string, opts: { version?: string | null } = {}): DesktopUpdates {
  let built: Promise<{ manifest: DesktopUpdateManifest; bytes: Buffer }> | null = null;
  const build = () =>
    (built ??= (async () => {
      const paths = bundlePaths(repoRoot);
      // COPYFILE_DISABLE keeps macOS tar from adding ._ AppleDouble entries.
      const { stdout } = await run("tar", ["-czf", "-", "-C", repoRoot, ...paths], {
        encoding: "buffer",
        maxBuffer: 512 * 1024 * 1024,
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      const bytes = Buffer.from(stdout);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const version = opts.version ?? `dev-${sha256.slice(0, 12)}`;
      return { manifest: { version, sha256, size: bytes.length }, bytes };
    })().catch((e: unknown) => {
      built = null;
      throw e;
    }));
  return {
    manifest: async () => ({ ...(await build()).manifest }),
    async chunk(version, offset, limit) {
      const { manifest, bytes } = await build();
      if (version !== manifest.version) throw new Error(`stale: the core now serves ${manifest.version}`);
      if (offset > bytes.length) throw new Error(`offset ${offset} is past the end (${bytes.length})`);
      const end = Math.min(bytes.length, offset + Math.min(Math.max(limit, 1), MAX_CHUNK));
      return { version, offset, size: bytes.length, dataBase64: bytes.subarray(offset, end).toString("base64"), done: end === bytes.length };
    },
  };
}
