import { MAX_IMAGE_BYTES, type ToolContext } from "@apollo/plugin-sdk";
import { resolvePath, str, tool } from "./util.js";

export const DEFAULT_FRAMES = 8;
export const MAX_FRAMES = 16;
/** Longest side of a returned frame, as for video attachments. */
export const FRAME_EDGE = 768;
const STEP_TIMEOUT_MS = 60_000;

export const INSTALL_HINT = "Install it on that computer (Windows: winget install Gyan.FFmpeg; macOS: brew install ffmpeg; Linux: the distribution's ffmpeg package), then try again.";

const windowsShell = (ctx: ToolContext) => ctx.connection?.shell === "powershell" || ctx.connection?.shell === "cmd";
const posixQ = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const psQ = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** A PowerShell script, through the connection's own shell or (a cmd shell) powershell.exe with literal arguments. */
async function ps(ctx: ToolContext, script: string): Promise<string> {
  const r = ctx.connection?.shell === "cmd"
    ? await ctx.runner.exec("powershell.exe", { args: ["-NoProfile", "-NonInteractive", "-Command", script], timeoutMs: STEP_TIMEOUT_MS, signal: ctx.signal })
    : await ctx.runner.exec(script, { timeoutMs: STEP_TIMEOUT_MS, signal: ctx.signal });
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `exit code ${r.exitCode}`);
  return r.stdout;
}

async function sh(ctx: ToolContext, script: string): Promise<string> {
  const r = await ctx.runner.exec(script, { timeoutMs: STEP_TIMEOUT_MS, signal: ctx.signal });
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `exit code ${r.exitCode}`);
  return r.stdout;
}

/** ffmpeg or ffprobe on the connection: its PATH, then the usual install folders. Null when absent. */
async function locate(ctx: ToolContext, name: "ffmpeg" | "ffprobe"): Promise<string | null> {
  const out = windowsShell(ctx)
    ? await ps(ctx, `$c = Get-Command ${name} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.Source } else { $l = Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Links\\${name}.exe'; if (Test-Path -LiteralPath $l) { $l } }`).catch(() => "")
    : await sh(ctx, `command -v ${name} 2>/dev/null || for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" /usr/bin; do [ -x "$d/${name}" ] && { echo "$d/${name}"; break; }; done; true`).catch(() => "");
  const path = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return path || null;
}

async function run(ctx: ToolContext, program: string, args: string[]): Promise<string> {
  const r = await ctx.runner.exec(program, { args, timeoutMs: STEP_TIMEOUT_MS, signal: ctx.signal });
  if (r.timedOut) throw new Error(`${program} timed out`);
  if (r.exitCode !== 0) throw new Error(`${program.split(/[\\/]/).pop()} failed: ${(r.stderr || r.stdout).trim().split("\n").at(-1)?.slice(0, 300) || `exit code ${r.exitCode}`}`);
  return r.stdout;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const seconds = (v: unknown, key: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${key} must be a number of seconds, 0 or more`);
  return v;
};

/** `count` times in [start, end]: the middle of each of `count` equal slices, in tenths of a second. */
export function sampleTimes(start: number, end: number, count: number): number[] {
  const span = Math.max(0, end - start);
  if (span === 0) return [Math.round(start * 10) / 10];
  return Array.from({ length: count }, (_, i) => Math.round((start + (span * (i + 0.5)) / count) * 10) / 10);
}

/**
 * Still frames of a video (or animated GIF) on the chat's connection, taken there with that computer's own ffmpeg, so
 * an agent can check a clip it made. Frames come back as tool images (shown inline in the chat) with their times and
 * the clip's facts. Temporary JPEGs go to a fresh folder in the connection's temp folder (mktemp -d, or a GUID folder on
 * Windows) and are deleted.
 */
export const viewVideo = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path"), ctx.projectRoot);
  const startIn = seconds(input.start, "start");
  const endIn = seconds(input.end, "end");
  const countIn = input.count;
  if (countIn !== undefined && (typeof countIn !== "number" || !Number.isInteger(countIn) || countIn < 1 || countIn > MAX_FRAMES)) throw new Error(`count must be a whole number from 1 to ${MAX_FRAMES}`);
  if (startIn !== undefined && endIn !== undefined && endIn <= startIn) throw new Error("end must be after start");
  const st = await ctx.runner.stat(path);
  if (!st) throw new Error(`${path} does not exist`);
  if (st.kind !== "file") throw new Error(`${path} is not a file`);
  const [ffmpeg, ffprobe] = await Promise.all([locate(ctx, "ffmpeg"), locate(ctx, "ffprobe")]);
  if (!ffmpeg || !ffprobe) throw new Error(`${!ffmpeg ? "ffmpeg" : "ffprobe"} is not installed on this chat's computer, so view_video cannot read ${path}. ${INSTALL_HINT}`);

  const probe = JSON.parse(await run(ctx, ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,duration,avg_frame_rate:format=duration,format_name", "-of", "json", path])) as {
    streams?: { codec_name?: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string }[];
    format?: { duration?: string; format_name?: string };
  };
  const s = probe.streams?.[0];
  if (!s) throw new Error(`${path} has no video stream`);
  const duration = num(probe.format?.duration) ?? num(s.duration);
  const start = Math.min(startIn ?? 0, duration ?? Infinity);
  const end = Math.min(endIn ?? duration ?? start, duration ?? Infinity);
  const times = sampleTimes(start, end, countIn as number | undefined ?? DEFAULT_FRAMES);

  const win = windowsShell(ctx);
  const sep = win ? "\\" : "/";
  // A fresh private folder the connection names itself: mktemp -d (0700) on POSIX, a new GUID folder in the user's own
  // temp folder on Windows (New-Item without -Force fails if it already exists).
  const dir = (win
    ? await ps(ctx, "$d = Join-Path ([IO.Path]::GetTempPath()) ('apollo-view-video-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $d | Out-Null; $d")
    : await sh(ctx, `mktemp -d "\${TMPDIR:-/tmp}/apollo-view-video.XXXXXXXX"`)).trim().split(/\r?\n/).at(-1)?.trim().replace(/[\\/]+$/, "") ?? "";
  if (!dir) throw new Error("the connection did not create a temporary folder for the frames");
  const scale = `scale=w='min(${FRAME_EDGE},iw)':h='min(${FRAME_EDGE},ih)':force_original_aspect_ratio=decrease`;
  const images: { name: string; mimeType: string; dataBase64: string }[] = [];
  const got: number[] = [];
  const base = path.split(/[\\/]/).pop() || "video";
  try {
    for (const [i, at] of times.entries()) {
      const out = `${dir}${sep}frame-${i + 1}.jpg`;
      await run(ctx, ffmpeg, ["-v", "error", "-y", "-ss", String(at), "-i", path, "-frames:v", "1", "-vf", scale, "-pix_fmt", "yuvj420p", "-q:v", "4", out]);
      const shot = await ctx.runner.stat(out);
      if (!shot || shot.kind !== "file" || shot.size === 0) continue;
      const { text, truncated } = await ctx.runner.readFile(out, { encoding: "base64", maxBytes: MAX_IMAGE_BYTES });
      if (truncated || !text) continue;
      images.push({ name: `${base} at ${at}s.jpg`, mimeType: "image/jpeg", dataBase64: text });
      got.push(at);
    }
  } finally {
    await (win ? ps(ctx, `Remove-Item -LiteralPath ${psQ(dir)} -Recurse -Force -ErrorAction SilentlyContinue`) : sh(ctx, `rm -rf ${posixQ(dir)}`)).catch(() => {});
  }
  if (!images.length) throw new Error(`ffmpeg took no frames from ${path} between ${start}s and ${end}s`);
  const facts = [
    `video: ${path}`,
    `format: ${probe.format?.format_name ?? "unknown"}${s.codec_name ? ` (${s.codec_name})` : ""}`,
    `duration: ${duration === null ? "unknown" : `${duration.toFixed(2)}s`}`,
    ...(s.width && s.height ? [`size: ${s.width}x${s.height}`] : []),
    ...(s.avg_frame_rate && s.avg_frame_rate !== "0/0" ? [`frame rate: ${s.avg_frame_rate}`] : []),
    `bytes: ${st.size}`,
    `frames (${images.length}, in order, at most ${FRAME_EDGE}px on the long side): ${got.map((t) => `${t}s`).join(", ")}`,
    "These are still frames, not the video itself.",
  ];
  return { output: facts.join("\n"), images, locations: [path] };
});
