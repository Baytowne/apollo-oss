import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachmentInfo } from "@apollo/protocol";
import type { Runner, ToolConnectionShell } from "@apollo/plugin-sdk";
import { UPLOAD_CHUNK_BYTES, type AttachmentStore, type VideoInfo } from "./attachments.js";

/**
 * Video attachments for models that take images only: at upload finish, ffprobe reads the video's facts and ffmpeg
 * takes evenly spaced still frames (stored as ordinary JPEG attachments); before a request that offers a tool able to
 * use it, the original is copied onto the chat's own connection so the model's tools can run ffmpeg on it. ffmpeg is never bundled: when it is
 * missing or fails, the upload still succeeds and the model is told why there are no frames.
 */

export const MAX_FRAMES = 8;
/** Longest side of an extracted frame, in pixels. */
export const FRAME_EDGE = 768;
export const ANALYSIS_TIMEOUT_MS = 60_000;
/** Raw bytes per copy step over a runner; it travels as base64 text (`Runner.writeFile` is text-only). */
export const COPY_CHUNK_BYTES = 3 * 1024 * 1024;
const COPY_STEP_TIMEOUT_MS = 120_000;

export interface VideoTools {
  ffmpeg: string | null;
  ffprobe: string | null;
}

/**
 * ffmpeg or ffprobe on this (the core's) computer: PATH first, then the usual install folders, since an app's PATH
 * often lacks ~/.local/bin or Homebrew. Null when absent.
 */
export function findTool(name: "ffmpeg" | "ffprobe", env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const win = platform === "win32";
  const file = win ? `${name}.exe` : name;
  const path = env.PATH ?? env.Path ?? "";
  const extra = win
    ? [env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "", "C:\\ffmpeg\\bin"]
    : ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"), "/usr/bin"];
  for (const dir of [...path.split(win ? ";" : ":"), ...extra]) {
    if (!dir) continue;
    const candidate = join(dir, file);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

export const findVideoTools = (): VideoTools => ({ ffmpeg: findTool("ffmpeg"), ffprobe: findTool("ffprobe") });

function run(file: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "buffer", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const detail = stderr?.toString("utf8").trim().split("\n").at(-1);
      reject(new Error(err.killed ? `timed out after ${Math.round(timeoutMs / 1000)}s` : detail || err.message));
    });
  });
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** `count` evenly spaced timestamps: the middle of each of `count` equal slices, in tenths of a second. */
export function frameTimes(durationSeconds: number | null): number[] {
  if (!durationSeconds) return [0];
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.round(durationSeconds)));
  return Array.from({ length: count }, (_, i) => Math.round(((durationSeconds * (i + 0.5)) / count) * 10) / 10);
}

/** Frames and facts the uploading client took itself (a browser's video element, iOS AVAssetImageGenerator). */
export interface ClientFrames {
  frames: { attachmentId: string; atSeconds: number }[];
  durationSeconds?: number | null;
  width?: number | null;
  height?: number | null;
}

/**
 * Checks `attachment/finish` frames from a client: at most `MAX_FRAMES` stored image attachments with finite,
 * non-negative times. Returns them sorted by time, or a reason they are refused.
 */
export function checkClientFrames(store: AttachmentStore, raw: unknown): ClientFrames | string {
  const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const p = rec(raw);
  if (!Array.isArray(p.frames) || p.frames.length > MAX_FRAMES) return `frames must be an array of at most ${MAX_FRAMES}`;
  const frames: ClientFrames["frames"] = [];
  for (const f of p.frames) {
    const { attachmentId, atSeconds } = rec(f);
    if (typeof atSeconds !== "number" || !Number.isFinite(atSeconds) || atSeconds < 0) return "each frame needs a non-negative atSeconds";
    let mimeType: string;
    try {
      mimeType = store.info(attachmentId).mimeType;
    } catch (e) {
      return `frame ${String(attachmentId).slice(0, 80)}: ${(e as Error).message}`;
    }
    if (!/^image\/(jpeg|png|webp)$/.test(mimeType)) return "frames must be JPEG, PNG or WebP image attachments";
    frames.push({ attachmentId: attachmentId as string, atSeconds: Math.round(atSeconds * 10) / 10 });
  }
  const fact = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  return { frames: frames.sort((a, b) => a.atSeconds - b.atSeconds), durationSeconds: fact(p.durationSeconds), width: fact(p.width), height: fact(p.height) };
}

/**
 * Upload-finish analysis of a stored video. Frames the client took (`client`) are used as they are, with ffprobe only
 * adding the codec where it exists; otherwise ffprobe reads duration, size and codec and ffmpeg takes `frameTimes`
 * frames scaled to at most `FRAME_EDGE` px on the long side. Bounded by `timeoutMs` overall; never throws. The result
 * (or the reason there is none) is saved as the video's `video_info` record and returned. A video already analysed
 * keeps its record.
 */
export async function analyzeVideo(store: AttachmentStore, info: AttachmentInfo, opts: { tools?: VideoTools; timeoutMs?: number; client?: ClientFrames | null } = {}): Promise<VideoInfo> {
  const known = store.videoInfo(info.id);
  if (known?.frames.length) return known;
  if (opts.client?.frames.length) {
    const c = opts.client;
    const result: VideoInfo = { durationSeconds: c.durationSeconds ?? null, width: c.width ?? null, height: c.height ?? null, codec: null, frames: c.frames };
    const ffprobe = (opts.tools ?? findVideoTools()).ffprobe;
    if (ffprobe) {
      try {
        const { path } = store.blobFile(info.id);
        const probe = JSON.parse((await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "json", path], Math.min(10_000, opts.timeoutMs ?? ANALYSIS_TIMEOUT_MS))).toString("utf8")) as { streams?: { codec_name?: string }[] };
        result.codec = probe.streams?.[0]?.codec_name ?? null;
      } catch {
        // The codec is a nicety; the client's frames stand.
      }
    }
    store.setVideoInfo(info.id, result);
    return result;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? ANALYSIS_TIMEOUT_MS);
  const left = () => Math.max(1, deadline - Date.now());
  const result: VideoInfo = { durationSeconds: null, width: null, height: null, codec: null, frames: [] };
  let blobPath: string | null = null;
  try {
    const { ffmpeg, ffprobe } = opts.tools ?? findVideoTools();
    if (!ffmpeg || !ffprobe) {
      result.note = `the app did not send still frames and ${!ffmpeg ? "ffmpeg" : "ffprobe"} is not installed on the Apollo computer, so no frames were extracted`;
    } else {
      const { path } = store.blobFile(info.id);
      blobPath = path;
      const probe = JSON.parse((await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,duration:format=duration", "-of", "json", path], left())).toString("utf8")) as {
        streams?: { codec_name?: string; width?: number; height?: number; duration?: string }[];
        format?: { duration?: string };
      };
      const s = probe.streams?.[0];
      if (!s) throw new Error("no video stream found");
      result.durationSeconds = num(probe.format?.duration) ?? num(s.duration);
      result.width = num(s.width);
      result.height = num(s.height);
      result.codec = typeof s.codec_name === "string" ? s.codec_name : null;
      const times = frameTimes(result.durationSeconds);
      const scale = `scale=w='min(${FRAME_EDGE},iw)':h='min(${FRAME_EDGE},ih)':force_original_aspect_ratio=decrease`;
      for (const [i, at] of times.entries()) {
        if (Date.now() >= deadline) {
          result.note = `frame extraction stopped at the ${Math.round((opts.timeoutMs ?? ANALYSIS_TIMEOUT_MS) / 1000)}s limit: ${result.frames.length} of ${times.length} frames`;
          break;
        }
        const jpg = await run(ffmpeg, ["-v", "error", "-ss", String(at), "-i", path, "-frames:v", "1", "-vf", scale, "-pix_fmt", "yuvj420p", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], left());
        if (!jpg.length) continue;
        const frame = store.put(`${info.name.slice(0, 200)} frame ${i + 1} at ${at}s.jpg`, "image/jpeg", jpg.toString("base64"));
        result.frames.push({ attachmentId: frame.id, atSeconds: at });
      }
      if (!result.frames.length && !result.note) result.note = "ffmpeg produced no frames";
    }
  } catch (e) {
    // The model reads this note: ffmpeg names its input, so the core's blob path becomes the attachment's name.
    let message = (e as Error).message;
    if (blobPath) message = message.replaceAll(blobPath, info.name);
    message = message.replaceAll(store.dir, "<attachment store>");
    result.note = `video analysis failed: ${message.slice(0, 300)}`;
  }
  try {
    store.setVideoInfo(info.id, result);
  } catch {
    // The upload stands even when the record cannot be saved; the model is told analysis is unavailable.
  }
  return result;
}

/** Where a video was copied on a chat's connection, or why it is not there. */
export type VideoPlacement = { path: string } | { error: string };

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(-100) || "video";
/** File name on the connection: the id prefix keeps two uploads named alike apart. */
export const placedName = (info: AttachmentInfo) => `${info.id.slice(0, 12)}-${safe(info.name)}`;

const posixQ = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const psQ = (s: string) => `'${s.replaceAll("'", "''")}'`;

async function shell(runner: Runner, sh: ToolConnectionShell | null, script: string, signal?: AbortSignal): Promise<string> {
  // A cmd shell is a Windows core's own shell; the copy speaks PowerShell there through literal arguments.
  const r = sh === "cmd"
    ? await runner.exec("powershell.exe", { args: ["-NoProfile", "-NonInteractive", "-Command", script], timeoutMs: COPY_STEP_TIMEOUT_MS, signal })
    : await runner.exec(script, { timeoutMs: COPY_STEP_TIMEOUT_MS, signal });
  if (r.interrupted) throw new Error("stopped");
  if (r.timedOut) throw new Error("a copy step timed out");
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `exit code ${r.exitCode}`);
  return r.stdout;
}

const windowsShell = (sh: ToolConnectionShell | null) => sh === "powershell" || sh === "cmd";

/** True for a real directory (not a link) owned by this process's user (no owner check where there are no uids). */
async function privateDir(dir: string): Promise<boolean> {
  const st = await lstat(dir).catch(() => null);
  const uid = process.getuid?.();
  return !!st && st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
}

/** Lower-case hex SHA-256 of a file on this (the core's) computer, read as a stream. */
function localSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (b) => h.update(b)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}

/**
 * SHA-256 of a file on the connection, from its own tools (sha256sum, shasum -a 256 or openssl on POSIX; Get-FileHash
 * on Windows). Null when none of them answered: the caller then cannot trust a copy by its contents.
 */
async function remoteSha256(t: PlacementTarget, path: string): Promise<string | null> {
  const q = windowsShell(t.shell) ? psQ : posixQ;
  const out = await shell(t.runner, t.shell, windowsShell(t.shell)
    ? `(Get-FileHash -LiteralPath ${q(path)} -Algorithm SHA256).Hash`
    : `f=${q(path)}; sha256sum "$f" 2>/dev/null || shasum -a 256 "$f" 2>/dev/null || openssl dgst -sha256 -r "$f" 2>/dev/null`, t.signal).catch(() => "");
  return /\b([0-9a-fA-F]{64})\b/.exec(out)?.[1]?.toLowerCase() ?? null;
}

const POSIX_BASE = [
  "umask 077",
  't=${TMPDIR:-/tmp}; t=${t%/}',
  'for b in "${HOME:+$HOME/.cache/apollo-attachments}" "$t/apollo-attachments-$(id -u)"; do',
  '  [ -n "$b" ] && mkdir -p "$b" 2>/dev/null || continue',
  '  if [ -d "$b" ] && [ ! -L "$b" ] && [ -O "$b" ] && chmod 700 "$b"; then printf \'%s\' "$b"; exit 0; fi',
  "done",
  'echo "no folder owned by this user for video copies (tried ~/.cache/apollo-attachments and the temp folder)" >&2',
  "exit 1",
].join("\n");
const WINDOWS_BASE = "$b = Join-Path ([IO.Path]::GetTempPath()) 'apollo-attachments'; New-Item -ItemType Directory -Force -Path $b | Out-Null; if ((Get-Item -LiteralPath $b -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw \"refusing a linked folder: $b\" }; $b";

/**
 * The folder video copies go under on a chat's connection, only ever one its user owns: `~/.cache/apollo-attachments`
 * where it can be made, else `<temp>/apollo-attachments-<uid>`; either must be a real directory (not a link) owned by
 * that user, and is set to 0700. Windows uses the user's own temp folder (`apollo-attachments`), refusing a link.
 * Throws when there is no such folder. `local`: the core's own computer, checked with node instead of a shell.
 */
export async function placementBase(runner: Runner, sh: ToolConnectionShell | null, local: boolean, signal?: AbortSignal): Promise<string> {
  if (local) {
    const uid = process.getuid?.();
    for (const dir of [join(homedir(), ".cache", "apollo-attachments"), join(tmpdir(), `apollo-attachments${uid === undefined ? "" : `-${uid}`}`)]) {
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (!(await privateDir(dir))) continue;
        if (process.platform !== "win32") await chmod(dir, 0o700);
        return dir;
      } catch {
        // the next candidate
      }
    }
    throw new Error("there is no folder owned by this user for video copies");
  }
  const out = (await shell(runner, sh, windowsShell(sh) ? WINDOWS_BASE : POSIX_BASE, signal)).trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  if (!out) throw new Error("the connection reported no folder for video copies");
  return out.replace(/[\\/]+$/, "") || "/";
}

export interface PlacementTarget {
  /** The chat's own connection runner. */
  runner: Runner;
  shell: ToolConnectionShell | null;
  /** The connection is the core's own computer: a plain file copy, no runner round trips. */
  local: boolean;
  threadId: string;
  /** `placementBase`, cached by the caller per connection; computed here when absent. */
  baseDir?: () => Promise<string>;
  signal?: AbortSignal;
  /** A remote copy is about to start (nothing reusable was there), so a slow first request can be explained. */
  onCopy?: (info: AttachmentInfo) => void;
}

/**
 * Copies a stored video to `<base>/<thread>/<id prefix>-<name>` on the chat's connection (`placementBase`, never the
 * project folder). A file already there with the stored SHA-256 is reused, so later turns do not copy again; a size or
 * hash mismatch is copied over. Remote copies run under `umask 077` in a 0700 folder checked to be the user's own: the
 * partial file and the base64 chunk get unpredictable `mktemp` names (random names on Windows), each
 * `COPY_CHUNK_BYTES` slice is written as base64 text, decoded and appended by the connection's own shell, and the
 * finished file is renamed into place and checked. Never throws: a failure is returned as `{ error }`.
 */
export async function placeVideo(store: AttachmentStore, id: string, t: PlacementTarget): Promise<VideoPlacement> {
  let cleanup: (() => Promise<unknown>) | null = null;
  try {
    const { info, path: blob, sha256 } = store.blobFile(id);
    const name = placedName(info);
    const base = await (t.baseDir ?? (() => placementBase(t.runner, t.shell, t.local, t.signal)))();
    if (t.local) {
      const dir = join(base, safe(t.threadId));
      const dest = join(dir, name);
      const st = await lstat(dest).catch(() => null);
      if (st?.isFile() && st.size === info.size && (await localSha256(dest)) === sha256) return { path: dest };
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await privateDir(dir))) throw new Error(`${dir} is not a folder owned by this user`);
      const part = join(dir, `.${name}.partial-${randomBytes(8).toString("hex")}`);
      cleanup = () => rm(part, { force: true });
      await copyFile(blob, part, constants.COPYFILE_EXCL);
      await rename(part, dest);
      return { path: dest };
    }
    const windows = windowsShell(t.shell);
    const sep = windows ? "\\" : "/";
    const q = windows ? psQ : posixQ;
    const dir = `${base === "/" ? "" : base}${sep}${safe(t.threadId)}`;
    const dest = `${dir}${sep}${name}`;
    const existing = await t.runner.stat(dest);
    if (existing?.kind === "file" && existing.size === info.size && (await remoteSha256(t, dest)) === sha256) return { path: dest };
    t.onCopy?.(info);
    // The thread folder, checked to be the user's own, and two unpredictable names in it.
    const made = await shell(t.runner, t.shell, windows
      ? `$d=${q(dir)}; New-Item -ItemType Directory -Force -Path $d | Out-Null; if ((Get-Item -LiteralPath $d -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "refusing a linked folder: $d" }; $r=[IO.Path]::GetRandomFileName(); Join-Path $d ".${name}.partial.$r"; Join-Path $d ".${name}.chunk.$r"`
      : `umask 077; d=${q(dir)}; mkdir -p "$d" && [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && chmod 700 "$d" || { echo "refusing $d: not a folder owned by this user" >&2; exit 1; }; mktemp ${q(`${dir}/.${name}.partial.XXXXXX`)} && mktemp ${q(`${dir}/.${name}.chunk.XXXXXX`)}`, t.signal);
    const [part, b64] = made.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!part || !b64 || !part.startsWith(dir + sep) || !b64.startsWith(dir + sep)) throw new Error("the connection did not create the copy's temporary files");
    cleanup = () => shell(t.runner, t.shell, windows
      ? `Remove-Item -LiteralPath ${q(part)},${q(b64)} -Force -ErrorAction SilentlyContinue`
      : `rm -f ${q(part)} ${q(b64)}`).catch(() => {});
    const fh = await open(blob, "r");
    try {
      const buf = Buffer.alloc(Math.min(COPY_CHUNK_BYTES, UPLOAD_CHUNK_BYTES, info.size));
      for (let off = 0; off < info.size; ) {
        t.signal?.throwIfAborted();
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, info.size - off), off);
        if (bytesRead === 0) throw new Error("the stored video ended early");
        await t.runner.writeFile(b64, buf.subarray(0, bytesRead).toString("base64"));
        await shell(t.runner, t.shell, windows
          ? `$b=[Convert]::FromBase64String([IO.File]::ReadAllText(${q(b64)}));$f=[IO.File]::Open(${q(part)},[IO.FileMode]::${off === 0 ? "CreateNew" : "Append"},[IO.FileAccess]::Write);try{$f.Write($b,0,$b.Length)}finally{$f.Dispose()}`
          : `umask 077; base64 -d < ${q(b64)} >> ${q(part)}`, t.signal);
        off += bytesRead;
      }
    } finally {
      await fh.close();
    }
    await shell(t.runner, t.shell, windows
      ? `Move-Item -LiteralPath ${q(part)} -Destination ${q(dest)} -Force; Remove-Item -LiteralPath ${q(b64)} -Force -ErrorAction SilentlyContinue`
      : `mv -f ${q(part)} ${q(dest)} && rm -f ${q(b64)}`, t.signal);
    cleanup = null;
    const done = await t.runner.stat(dest);
    if (done?.kind !== "file" || done.size !== info.size) throw new Error(`the copy has ${done?.size ?? 0} bytes, expected ${info.size}`);
    // Contents too where the connection can hash; a connection without any SHA-256 tool keeps the size check.
    const got = await remoteSha256(t, dest);
    if (got !== null && got !== sha256) throw new Error("the copy's SHA-256 does not match the stored video");
    return { path: dest };
  } catch (e) {
    await cleanup?.();
    const reason = t.signal?.aborted ? "the turn was stopped" : (e as Error).message;
    return { error: `could not copy the video to this chat's computer: ${reason}`.slice(0, 400) };
  }
}
