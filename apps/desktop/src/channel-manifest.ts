// The signed release channel's manifest rules, shared by the desktop (channel.ts) and the terminal client (cli/src/update.ts):
// versions, the manifest's shape, the seq store and the signature/seq/expiry verdict. Node's crypto and fs only, so the
// CLI can bundle it without the rest of the desktop.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RELEASE_KEY, RELEASE_NAMESPACE, verifySshSig } from "./sshsig.js";

export const PLATFORMS = ["win32-x64", "darwin-arm64"] as const;
export type ChannelPlatform = (typeof PLATFORMS)[number];
/** The installer each platform's release ships: the per-user NSIS setup, or Apollo.app in a zip. */
export const INSTALLER_EXT: Record<ChannelPlatform, string> = { "win32-x64": ".exe", "darwin-arm64": ".zip" };
/**
 * The terminal client's archive in the same manifest. Its name must never end in the platform's installer extension:
 * installed desktops take the one artifact that does (acceptManifest), and a second one would stop their updates.
 */
export const CLI_ARCHIVE_EXT: Record<ChannelPlatform, string> = { "win32-x64": ".zip", "darwin-arm64": ".tar.gz" };
export const cliArtifactName = (version: string, platform: ChannelPlatform): string => `apollo-cli-${version}-${platform}${CLI_ARCHIVE_EXT[platform]}`;

const LOOPBACK: Record<string, true> = { "127.0.0.1": true, localhost: true, "[::1]": true };
const MAX_ARTIFACT = 4 * 1024 * 1024 * 1024;

export class ChannelError extends Error {}

// ---------- Versions ----------

const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export const validSemver = (v: unknown): v is string => typeof v === "string" && SEMVER.test(v);

/** Negative, zero or positive as `a` is older, equal or newer than `b` (major.minor.patch only). */
export function compareSemver(a: string, b: string): number {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new ChannelError(`not a version: ${JSON.stringify(pa ? b : a)}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

// ---------- Manifest ----------

export interface ChannelArtifact {
  name: string;
  size: number;
  sha256: string;
}

export interface ChannelManifest {
  schema: 1;
  product: "apollo";
  platform: ChannelPlatform;
  version: string;
  seq: number;
  releasedAt: string;
  expiresAt: string;
  minVersion?: string;
  artifacts: ChannelArtifact[];
}

/** File names are one safe path segment, so they are also safe URL segments. */
const validName = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v) && !v.endsWith(".part");
const validTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

/** The manifest's shape; throws on anything else. Expects the bytes the signature already covers. */
export function parseManifest(bytes: Buffer): ChannelManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ChannelError("the manifest is not JSON");
  }
  const m = raw as Record<string, unknown> | null;
  const bad = (what: string) => new ChannelError(`the manifest has an invalid ${what}`);
  if (m === null || typeof m !== "object" || Array.isArray(m)) throw new ChannelError("the manifest is not an object");
  if (m.schema !== 1) throw bad("schema");
  if (m.product !== "apollo") throw bad("product");
  if (typeof m.platform !== "string" || !(PLATFORMS as readonly string[]).includes(m.platform)) throw bad("platform");
  if (!validSemver(m.version)) throw bad("version");
  if (!Number.isSafeInteger(m.seq) || (m.seq as number) < 1) throw bad("seq");
  if (!validTime(m.releasedAt)) throw bad("releasedAt");
  if (!validTime(m.expiresAt)) throw bad("expiresAt");
  if (m.minVersion !== undefined && !validSemver(m.minVersion)) throw bad("minVersion");
  if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) throw bad("artifacts list");
  const names = new Set<string>();
  const artifacts = m.artifacts.map((a: unknown) => {
    const { name, size, sha256 } = (a ?? {}) as Record<string, unknown>;
    if (!validName(name) || names.has(name)) throw bad("artifact name");
    if (!Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > MAX_ARTIFACT) throw bad("artifact size");
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw bad("artifact sha256");
    names.add(name);
    return { name, size: size as number, sha256 };
  });
  return {
    schema: 1,
    product: "apollo",
    platform: m.platform as ChannelPlatform,
    version: m.version,
    seq: m.seq as number,
    releasedAt: m.releasedAt,
    expiresAt: m.expiresAt,
    ...(m.minVersion !== undefined && { minVersion: m.minVersion as string }),
    artifacts,
  };
}

/** The highest manifest accepted so far, kept outside any update: seq plus the manifest's sha256. */
export interface Seen {
  seq: number;
  digest: string;
}

/** A JSON file holding Seen. An unreadable file counts as nothing seen yet, which only ever lets a newer seq in. */
export class SeqStore {
  constructor(readonly file: string) {}
  get(): Seen | null {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Seen>;
      return Number.isSafeInteger(v.seq) && typeof v.digest === "string" ? { seq: v.seq!, digest: v.digest } : null;
    } catch {
      return null;
    }
  }
  set(seen: Seen): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(seen)}\n`);
    renameSync(tmp, this.file);
  }
}

export interface VerifyContext {
  platform: ChannelPlatform;
  /** The running program's version. */
  current: string;
  seen: SeqStore;
  now: number;
  /** Tests only: production always verifies against the compiled-in RELEASE_KEY. */
  pinned?: string;
}

export type Verified = { kind: "stale"; manifest: ChannelManifest } | { kind: "update" | "current"; manifest: ChannelManifest };

/**
 * Verifies the signature over the exact bytes, then the manifest. Rejected: another key, namespace or platform; a seq
 * below the highest seen, or equal to it with different contents (the same manifest served again is fine); a version
 * older than this program; this program older than `minVersion`. Past `expiresAt` it is "stale": nothing is offered and
 * the program carries on. A fresh, valid manifest raises the stored seq even when it offers nothing. Which artifact to
 * take is the caller's choice.
 */
export function verifyManifest(bytes: Buffer, sig: Buffer, ctx: VerifyContext): Verified {
  try {
    verifySshSig({ message: bytes, armored: sig, pinned: ctx.pinned ?? RELEASE_KEY, namespace: RELEASE_NAMESPACE });
  } catch (e) {
    throw new ChannelError(`the release manifest's signature is invalid: ${(e as Error).message}`);
  }
  const manifest = parseManifest(bytes);
  if (manifest.platform !== ctx.platform) throw new ChannelError(`the manifest is for ${manifest.platform}, not ${ctx.platform}`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const seen = ctx.seen.get();
  if (seen !== null && manifest.seq < seen.seq) throw new ChannelError(`the manifest is older than one already seen (seq ${manifest.seq} < ${seen.seq})`);
  if (seen !== null && manifest.seq === seen.seq && digest !== seen.digest) throw new ChannelError(`the manifest changed without a new seq (${manifest.seq})`);
  if (Date.parse(manifest.expiresAt) <= ctx.now) return { kind: "stale", manifest };
  if (seen === null || manifest.seq > seen.seq) ctx.seen.set({ seq: manifest.seq, digest });
  if (manifest.minVersion !== undefined && compareSemver(ctx.current, manifest.minVersion) < 0) {
    throw new ChannelError(`${manifest.version} needs Apollo ${manifest.minVersion} or newer; install it from bayuniverse.com/apollo`);
  }
  const order = compareSemver(manifest.version, ctx.current);
  if (order < 0) throw new ChannelError(`the channel offers ${manifest.version}, older than this Apollo (${ctx.current})`);
  return { kind: order === 0 ? "current" : "update", manifest };
}

/** The desktop installer a manifest names: exactly one artifact with the platform's installer extension. */
export function installerArtifact(manifest: ChannelManifest): ChannelArtifact {
  const ext = INSTALLER_EXT[manifest.platform];
  const matches = manifest.artifacts.filter((a) => a.name.toLowerCase().endsWith(ext));
  if (matches.length !== 1) throw new ChannelError(`the manifest must name exactly one ${ext} installer`);
  return matches[0]!;
}

/** The terminal client's archive a manifest names, by its exact name for that version and platform. */
export function cliArtifact(manifest: ChannelManifest): ChannelArtifact {
  const name = cliArtifactName(manifest.version, manifest.platform);
  const found = manifest.artifacts.find((a) => a.name === name);
  if (!found) throw new ChannelError(`the release ${manifest.version} has no terminal client for ${manifest.platform} (${name})`);
  return found;
}

// ---------- Where the channel is ----------

/** The base URL, if usable: https, or plain http to this machine's loopback (a test server). No query or credentials. */
export function channelBase(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const ok = u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK[u.hostname] === true);
  if (!ok || u.username || u.password || u.search || u.hash) return null;
  return u.href.replace(/\/+$/, "");
}
