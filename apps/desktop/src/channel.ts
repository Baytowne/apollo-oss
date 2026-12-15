// The signed release channel for the closed Apollo release (bayuniverse.com/apollo): a stable build with its own bundled
// core asks the bayuniverse.com release server for the latest signed manifest, verifies it against the pinned release key (sshsig.ts),
// downloads the full installer it names into the profile, checks its sha256 and offers it. Installing waits for the
// owner's click (channel-apply.ts). Nothing is requested before the owner signs in with Bay ID, and nothing but the
// manifest, its signature and the artifact is ever requested: no telemetry. The manifest rules themselves live in
// channel-manifest.ts, which the terminal client shares.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { VERIFIED, writeMarker } from "./bundles.js";
import type { ProductId } from "./product.js";
import { UpdateNotice, type BundleChunk, type UpdateManifest, type UpdateSource, type UpdateState } from "./updater.js";
import { DEFAULT_SCOPE, DESKTOP_CLIENT_ID, type SignInConfig } from "./auth.js";
import { ChannelError, channelBase, installerArtifact, PLATFORMS, verifyManifest, type ChannelArtifact, type ChannelManifest, type ChannelPlatform, type SeqStore, type VerifyContext } from "./channel-manifest.js";

export {
  ChannelError,
  channelBase,
  cliArtifact,
  cliArtifactName,
  CLI_ARCHIVE_EXT,
  compareSemver,
  INSTALLER_EXT,
  installerArtifact,
  parseManifest,
  PLATFORMS,
  SeqStore,
  validSemver,
  verifyManifest,
  type ChannelArtifact,
  type ChannelManifest,
  type ChannelPlatform,
  type Seen,
  type Verified,
  type VerifyContext,
} from "./channel-manifest.js";

/** Build constant: where the channel lives. `APOLLO_UPDATE_BASE` overrides it for tests only. */
export const DEFAULT_UPDATE_BASE = "https://bayuniverse.com/api/apollo/release";
/** The sign-in a local-core stable build offers, so the owner can sign in for updates (the bundled core needs none). */
export const BAY_ID: SignInConfig = { name: "Bay ID", issuer: "https://bayuniverse.com/oidc", clientId: DESKTOP_CLIENT_ID, scope: DEFAULT_SCOPE };
/**
 * A public Apollo build (the one bayuniverse.com serves) carries `account.json` beside its app: an account is required,
 * so the app offers Bay ID whatever the local core needs, and stays unsigned-in until it is done.
 */
export function isAccountBuild(appRoot: string): boolean {
  return existsSync(join(appRoot, "account.json"));
}
/** Marker beside VERIFIED naming the artifact file in `<root>/<version>/`. */
export const ARTIFACT = "ARTIFACT";

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const BACKOFF_START_MS = 60_000;
const HTTP_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_MANIFEST = 64 * 1024;
const MAX_SIG = 16 * 1024;

export type Verdict =
  | { kind: "update"; manifest: ChannelManifest; artifact: ChannelArtifact }
  | { kind: "current"; manifest: ChannelManifest; artifact: ChannelArtifact }
  | { kind: "stale"; manifest: ChannelManifest };

export type AcceptContext = VerifyContext;

/** verifyManifest (signature, platform, seq, expiry, versions), then the one installer for this platform. */
export function acceptManifest(bytes: Buffer, sig: Buffer, ctx: AcceptContext): Verdict {
  const v = verifyManifest(bytes, sig, ctx);
  if (v.kind === "stale") return v;
  return { kind: v.kind, manifest: v.manifest, artifact: installerArtifact(v.manifest) };
}

// ---------- Where the channel is ----------

export type UpdatePlan =
  | { kind: "channel"; platform: ChannelPlatform; base: string }
  | { kind: "core"; root: string }
  | { kind: "off"; reason: string };

/**
 * Which updates this launch takes. A profile on a remote core keeps the core's `desktop/update/*` path (the owner's own
 * install); a packaged stable build running its own core takes the signed channel; Canary and development builds take
 * none.
 */
export function chooseUpdates(o: {
  product: ProductId;
  packaged: boolean;
  dev: boolean;
  localCore: boolean;
  /** APOLLO_UPDATES_DIR, set by the stable loader. */
  loaderRoot: string | null;
  platform: string;
  arch: string;
  env: NodeJS.ProcessEnv;
}): UpdatePlan {
  if (o.dev) return { kind: "off", reason: "updates are off in development" };
  if (!o.localCore) return o.loaderRoot !== null ? { kind: "core", root: o.loaderRoot } : { kind: "off", reason: "this install predates updates; install the current Apollo once" };
  if (o.product !== "stable") return { kind: "off", reason: "Apollo Canary takes no channel updates; install a newer Canary build" };
  if (!o.packaged || o.env.APOLLO_NO_UPDATES === "1") return { kind: "off", reason: "updates are off in development" };
  const platform = `${o.platform}-${o.arch}`;
  if (!(PLATFORMS as readonly string[]).includes(platform)) return { kind: "off", reason: `there is no release channel for ${platform}` };
  const base = channelBase(o.env.APOLLO_UPDATE_BASE ?? DEFAULT_UPDATE_BASE);
  if (base === null) return { kind: "off", reason: "the update address is not https" };
  return { kind: "channel", platform: platform as ChannelPlatform, base };
}

// ---------- The source ----------

export interface ChannelSourceOptions {
  base: string;
  platform: ChannelPlatform;
  current: string;
  /** The Bay ID access token while signed in, else null (then nothing is requested). */
  accessToken: () => Promise<string | null>;
  seen: SeqStore;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests only; see AcceptContext.pinned. */
  pinned?: string;
  log?: (message: string) => void;
}

const readCapped = async (res: Response, max: number, what: string): Promise<Buffer> => {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > max) throw new ChannelError(`the ${what} is too large`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > max) throw new ChannelError(`the ${what} is too large`);
  return body;
};

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

/** One check against the channel. `manifest()` verifies; `fetch()` downloads the installer, resuming a partial one. */
export class SignedChannelSource implements UpdateSource {
  private readonly fetchImpl: typeof fetch;
  private token: string | null = null;
  private artifact: ChannelArtifact | null = null;
  private readonly abort = new AbortController();

  constructor(private readonly opts: ChannelSourceOptions) {
    if (channelBase(opts.base) === null) throw new ChannelError("the update address is not https");
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private url(...segments: string[]): string {
    return [this.opts.base, this.opts.platform, ...segments.map(encodeURIComponent)].join("/");
  }

  private async get(url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    const res = await this.fetchImpl(url, {
      headers: { authorization: `Bearer ${this.token}`, ...headers },
      redirect: "error",
      cache: "no-store",
      signal: signal ?? AbortSignal.any([this.abort.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
    });
    if (res.status === 401 || res.status === 403) throw new ChannelError(`Bay ID did not allow the update check (HTTP ${res.status}); sign in again`);
    return res;
  }

  async manifest(): Promise<UpdateManifest> {
    this.token = await this.opts.accessToken();
    if (this.token === null) throw new UpdateNotice("sign in to get updates");
    const manifestRes = await this.get(this.url("latest", "manifest.json"), { accept: "application/json" });
    if (!manifestRes.ok) throw new ChannelError(`the update server returned HTTP ${manifestRes.status}`);
    const bytes = await readCapped(manifestRes, MAX_MANIFEST, "manifest");
    const sigRes = await this.get(this.url("latest", "manifest.json.sig"));
    if (!sigRes.ok) throw new ChannelError(`the update server returned HTTP ${sigRes.status} for the signature`);
    const sig = await readCapped(sigRes, MAX_SIG, "signature");
    const now = (this.opts.now ?? Date.now)();
    const v = acceptManifest(bytes, sig, { platform: this.opts.platform, current: this.opts.current, seen: this.opts.seen, now, ...(this.opts.pinned && { pinned: this.opts.pinned }) });
    if (v.kind === "stale") {
      throw new UpdateNotice(`updates stale: the release channel expired on ${new Date(v.manifest.expiresAt).toISOString().slice(0, 10)}; Apollo keeps working`);
    }
    this.artifact = v.artifact;
    return { version: v.manifest.version, sha256: v.artifact.sha256, size: v.artifact.size };
  }

  chunk(): Promise<BundleChunk> {
    return Promise.reject(new Error("the release channel downloads with fetch()"));
  }

  /**
   * Downloads the installer into `<root>/<version>/<name>.part`, continuing a partial file with a Range request, checks
   * size and sha256 against the signed manifest, renames it into place and writes ARTIFACT then VERIFIED. A mismatch
   * deletes the download.
   */
  async fetch(root: string, m: UpdateManifest, progress: (fraction: number) => void): Promise<void> {
    const a = this.artifact;
    if (a === null || a.sha256 !== m.sha256 || a.size !== m.size) throw new ChannelError("fetch() needs the manifest checked first");
    const dir = join(root, m.version);
    mkdirSync(dir, { recursive: true });
    const final = join(dir, a.name);
    const part = `${final}.part`;
    const want = `${part}.sha256`;
    // A partial download of another build of this version is useless.
    if (!existsSync(want) || readFileSync(want, "utf8").trim() !== a.sha256) {
      rmSync(part, { force: true });
      writeFileSync(want, a.sha256);
    }
    let have = existsSync(part) ? statSync(part).size : 0;
    if (have > a.size) {
      rmSync(part, { force: true });
      have = 0;
    }
    if (have < a.size) await this.download(this.url(m.version, a.name), part, have, a.size, progress);
    progress(1);
    const size = statSync(part).size;
    const sha = await sha256File(part);
    if (size !== a.size || sha !== a.sha256) {
      rmSync(part, { force: true });
      throw new ChannelError(size !== a.size ? `size mismatch: got ${size} bytes, expected ${a.size}` : "sha256 mismatch: the download does not match the signed manifest");
    }
    renameSync(part, final);
    rmSync(want, { force: true });
    writeMarker(dir, ARTIFACT, a.name);
    writeMarker(dir, VERIFIED, a.sha256);
    this.opts.log?.(`downloaded and verified ${a.name}`);
  }

  private async download(url: string, part: string, from: number, size: number, progress: (fraction: number) => void): Promise<void> {
    const idle = new AbortController();
    let timer = setTimeout(() => idle.abort(new Error("the download stalled")), IDLE_TIMEOUT_MS);
    const signal = AbortSignal.any([this.abort.signal, idle.signal]);
    try {
      const res = await this.get(url, from > 0 ? { range: `bytes=${from}-` } : {}, signal);
      let offset = from;
      if (from > 0 && res.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get("content-range") ?? "");
        if (!range || Number(range[1]) !== from || (range[3] !== "*" && Number(range[3]) !== size)) throw new ChannelError("the update server sent the wrong range");
      } else if (res.status === 200) {
        offset = 0;
      } else if (res.status === 416) {
        rmSync(part, { force: true });
        throw new ChannelError("the partial download no longer matches; it starts over at the next check");
      } else {
        throw new ChannelError(`the update server returned HTTP ${res.status} for the installer`);
      }
      if (res.body === null) throw new ChannelError("the update server sent no installer");
      const fd = openSync(part, offset === 0 ? "w" : "a");
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(timer);
          timer = setTimeout(() => idle.abort(new Error("the download stalled")), IDLE_TIMEOUT_MS);
          offset += chunk.length;
          if (offset > size) throw new ChannelError("the installer is larger than the signed manifest says");
          writeSync(fd, chunk);
          progress(offset / size);
        }
      } finally {
        closeSync(fd);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.abort.abort(new Error("the update check ended"));
  }
}

// ---------- When to check ----------

/**
 * Runs `check` about 30 s after launch, then every ~6 h (±10 %). After a failure the next try comes sooner, doubling
 * from a minute up to the normal interval, each delay jittered (×0.75–1.25). Returns a stop function.
 */
export function scheduleChecks(
  check: () => Promise<UpdateState>,
  opts: { firstMs?: number; everyMs?: number; random?: () => number; setTimer?: (fn: () => void, ms: number) => { unref?: () => void }; clearTimer?: (t: unknown) => void } = {},
): () => void {
  const every = opts.everyMs ?? CHECK_EVERY_MS;
  const random = opts.random ?? Math.random;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let failures = 0;
  let stopped = false;
  let timer: unknown = null;
  const arm = (ms: number) => {
    if (stopped) return;
    const t = setTimer(() => void run(), Math.round(ms));
    t.unref?.();
    timer = t;
  };
  const run = async () => {
    let failed = false;
    try {
      const s = await check();
      failed = s.status === "error" || s.error !== null;
    } catch {
      failed = true;
    }
    failures = failed ? failures + 1 : 0;
    arm(failed ? Math.min(every, BACKOFF_START_MS * 2 ** (failures - 1)) * (0.75 + random() * 0.5) : every * (0.9 + random() * 0.2));
  };
  arm(opts.firstMs ?? FIRST_CHECK_MS);
  return () => {
    stopped = true;
    if (timer !== null) clearTimer(timer);
  };
}
