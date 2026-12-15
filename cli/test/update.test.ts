// `apollo update` against a fake release server on loopback, serving manifests signed with a throwaway key (the test-only
// `pinned` option; production verifies against the compiled-in release key). Real archives, real extraction with the
// platform's tar, and a real `current` junction (Windows) or symlink (macOS) in a temporary install root.
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliArtifactName, type ChannelPlatform } from "../../apps/desktop/src/channel-manifest.ts";
import { checkAndUpdate, findInstall, MARKER, REINSTALL, rollback, type Install } from "../src/update.ts";

const win = process.platform === "win32";
const platform: ChannelPlatform = win ? "win32-x64" : "darwin-arm64";
const exe = win ? "apollo.exe" : "apollo";
const tmp = mkdtempSync(join(tmpdir(), "apollo-cli-update-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

const keyFile = join(tmp, "test-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "apollo-cli-update-test", "-f", keyFile]);
const TEST_KEY = readFileSync(`${keyFile}.pub`, "utf8");
const sign = (bytes: Buffer, namespace = "apollo-release"): Buffer => {
  const file = join(tmp, `m-${n++}.json`);
  writeFileSync(file, bytes);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyFile, "-n", namespace, file], { stdio: "pipe" });
  return readFileSync(`${file}.sig`);
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const tar = win ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/** A release archive laid out as scripts/package-cli.mjs makes it. */
function archive(version: string): Buffer {
  const stage = join(tmp, `stage-${n++}`);
  mkdirSync(join(stage, "apollo-cli", "bin"), { recursive: true });
  mkdirSync(join(stage, "apollo-cli", "core"), { recursive: true });
  writeFileSync(join(stage, "apollo-cli", "bin", exe), `fake launcher ${version}`);
  writeFileSync(join(stage, "apollo-cli", "core", "README"), "engine");
  const file = join(tmp, cliArtifactName(version, platform));
  rmSync(file, { force: true });
  execFileSync(tar, win ? ["-a", "-c", "-f", file, "-C", stage, "apollo-cli"] : ["-czf", file, "-C", stage, "apollo-cli"]);
  return readFileSync(file);
}

interface Release {
  version: string;
  seq: number;
  expiresAt?: string;
  minVersion?: string;
  body?: Buffer;
  /** Serve other bytes than the manifest signs. */
  tamper?: boolean;
  status?: number;
}

/** The release server: GET /<platform>/latest/manifest.json(.sig) and /<platform>/<version>/<artifact>, bearer token only. */
function server(release: () => Release) {
  const seen: string[] = [];
  // One manifest, signature and archive per release, as a real server serves the same bytes on every request.
  const built = new WeakMap<Release, { manifest: Buffer; sig: Buffer; body: Buffer }>();
  const build = (r: Release) => {
    let b = built.get(r);
    if (!b) {
      const body = r.body ?? archive(r.version);
      const manifest = Buffer.from(`${JSON.stringify({
        schema: 1, product: "apollo", platform, version: r.version, seq: r.seq,
        releasedAt: new Date(Date.now() - 1000).toISOString(),
        expiresAt: r.expiresAt ?? new Date(Date.now() + 90 * 86_400_000).toISOString(),
        ...(r.minVersion && { minVersion: r.minVersion }),
        artifacts: [{ name: win ? `Apollo-Setup-${r.version}-win32-x64.exe` : `Apollo-${r.version}-darwin-arm64.zip`, size: 10, sha256: "0".repeat(64) }, { name: cliArtifactName(r.version, platform), size: body.length, sha256: sha(body) }],
      }, null, 2)}\n`);
      b = { manifest, sig: sign(manifest), body };
      built.set(r, b);
    }
    return b;
  };
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.headers.get("authorization")} ${url.pathname}`);
      const r = release();
      if (r.status) return new Response("no", { status: r.status });
      if (req.headers.get("authorization") !== "Bearer access-123") return new Response("no", { status: 401 });
      const { manifest, sig, body } = build(r);
      const name = cliArtifactName(r.version, platform);
      if (url.pathname === `/${platform}/latest/manifest.json`) return new Response(new Uint8Array(manifest));
      if (url.pathname === `/${platform}/latest/manifest.json.sig`) return new Response(new Uint8Array(sig));
      if (url.pathname === `/${platform}/${r.version}/${name}`) return new Response(new Uint8Array(r.tamper ? Buffer.concat([body.subarray(0, body.length - 1), Buffer.from([body.at(-1)! ^ 1])]) : body));
      return new Response("not found", { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${srv.port}`, seen, stop: () => srv.stop(true) };
}

/** An install root as the installer makes it: <root>/<version>/bin/apollo(.exe), `current` -> <version>. */
function installRoot(versions: string[], current: string): Install {
  const root = join(tmp, `root-${n++}`);
  for (const v of versions) {
    mkdirSync(join(root, v, "bin"), { recursive: true });
    writeFileSync(join(root, v, "bin", exe), `fake launcher ${v}`);
  }
  if (win) symlinkSync(join(root, current), join(root, "current"), "junction");
  else symlinkSync(current, join(root, "current"));
  const found = findInstall(join(root, "current", "bin", exe));
  expect(found).toEqual({ root: realpathSync(root), versionDir: realpathSync(join(root, current)), layout: "flat" });
  return found!;
}

const launched: string[] = [];
const options = (install: Install, base: string, over: Partial<Parameters<typeof checkAndUpdate>[0]> = {}) => ({
  install,
  current: "1.0.0",
  token: "access-123",
  platform,
  base,
  pinned: TEST_KEY,
  checkLauncher: async (file: string, version: string) => {
    expect(readFileSync(file, "utf8")).toBe(`fake launcher ${version}`);
    launched.push(version);
  },
  ...over,
});
const currentVersion = (install: Install) => realpathSync(join(install.root, "current")).split(/[\\/]/).pop();

test("a newer signed release is extracted beside the running one, checked, and current flips to it", async () => {
  const install = installRoot(["0.9.0", "1.0.0"], "1.0.0");
  const release: Release = { version: "1.1.0", seq: 5 };
  const srv = server(() => release);
  try {
    const r = await checkAndUpdate(options(install, srv.base));
    expect(r).toMatchObject({ kind: "updated", version: "1.1.0", from: "1.0.0" });
    expect(currentVersion(install)).toBe("1.1.0");
    expect(readFileSync(join(install.root, "1.1.0", "bin", exe), "utf8")).toBe("fake launcher 1.1.0");
    expect(readFileSync(join(install.root, "1.1.0", MARKER), "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(install.root, "1.1.0", "core", "README"))).toBe(true);
    // The running version stays for rollback; older ones go; nothing half-done is left behind.
    expect(readFileSync(join(install.root, "1.0.0", "bin", exe), "utf8")).toBe("fake launcher 1.0.0");
    expect(existsSync(join(install.root, "0.9.0"))).toBe(false);
    expect(existsSync(join(install.root, ".download"))).toBe(false);
    expect(existsSync(join(install.root, ".update.lock"))).toBe(false);
    expect(launched).toContain("1.1.0");
    expect(JSON.parse(readFileSync(join(install.root, "update-channel.json"), "utf8")).seq).toBe(5);
    expect(srv.seen.every((s) => s.startsWith("Bearer access-123 "))).toBe(true);
    if (!win) expect(readlinkSync(join(install.root, "current"))).toBe("1.1.0");

    // Rollback points current back at the previous version.
    expect(rollback(install)).toBe("1.0.0");
    expect(currentVersion(install)).toBe("1.0.0");
    // Updating again finds 1.1.0 already there with the same archive's marker: current moves, nothing is downloaded.
    const before = srv.seen.length;
    expect(await checkAndUpdate(options(install, srv.base))).toMatchObject({ kind: "updated", version: "1.1.0" });
    expect(currentVersion(install)).toBe("1.1.0");
    expect(srv.seen.slice(before).some((s) => s.endsWith(".zip") || s.endsWith(".tar.gz"))).toBe(false);
  } finally {
    srv.stop();
  }
});

test("a download that does not match the signed sha256 is refused and nothing changes", async () => {
  const install = installRoot(["1.0.0"], "1.0.0");
  const release: Release = { version: "1.1.0", seq: 5, tamper: true };
  const srv = server(() => release);
  try {
    await expect(checkAndUpdate(options(install, srv.base))).rejects.toThrow(/sha256 mismatch/);
    expect(currentVersion(install)).toBe("1.0.0");
    expect(existsSync(join(install.root, "1.1.0"))).toBe(false);
  } finally {
    srv.stop();
  }
});

test("the production pin refuses a manifest the release key did not sign", async () => {
  const install = installRoot(["1.0.0"], "1.0.0");
  const release: Release = { version: "1.1.0", seq: 5 };
  const srv = server(() => release);
  try {
    const { pinned: _, ...production } = options(install, srv.base);
    await expect(checkAndUpdate(production)).rejects.toThrow(/signature is invalid.*another key/);
    expect(currentVersion(install)).toBe("1.0.0");
  } finally {
    srv.stop();
  }
});

test("seq, expiry, minVersion, same version and sign-in are enforced like the desktop", async () => {
  const install = installRoot(["1.0.0"], "1.0.0");
  let release: Release = { version: "1.0.0", seq: 7 };
  const srv = server(() => release);
  try {
    expect(await checkAndUpdate(options(install, srv.base))).toEqual({ kind: "current", version: "1.0.0" });
    release = { version: "1.2.0", seq: 6 };
    await expect(checkAndUpdate(options(install, srv.base))).rejects.toThrow(/older than one already seen \(seq 6 < 7\)/);
    release = { version: "1.2.0", seq: 8, expiresAt: new Date(Date.now() - 1000).toISOString() };
    expect(await checkAndUpdate(options(install, srv.base))).toMatchObject({ kind: "stale", version: "1.2.0" });
    release = { version: "1.2.0", seq: 9, minVersion: "1.1.0" };
    await expect(checkAndUpdate(options(install, srv.base))).rejects.toThrow(`needs Apollo 1.1.0 or newer: ${REINSTALL}`);
    release = { version: "1.2.0", seq: 10, status: 401 };
    await expect(checkAndUpdate(options(install, srv.base))).rejects.toThrow(REINSTALL);
    expect(currentVersion(install)).toBe("1.0.0");
  } finally {
    srv.stop();
  }
});

test("only https, or http to this machine, is accepted as the release address", async () => {
  const install = installRoot(["1.0.0"], "1.0.0");
  await expect(checkAndUpdate(options(install, "http://example.com/api/apollo/release"))).rejects.toThrow(/not https/);
});

test("an executable outside the release layout is not an install", () => {
  expect(findInstall(join(tmp, "nowhere", "bin", exe))).toBeNull();
  const loose = join(tmp, `loose-${n++}`, "1.0.0", "bin");
  mkdirSync(loose, { recursive: true });
  writeFileSync(join(loose, exe), "x");
  expect(findInstall(join(loose, exe))).toBeNull(); // no `current` beside the version folder
});
