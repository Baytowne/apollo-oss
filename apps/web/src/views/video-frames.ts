/**
 * Still frames for a video attachment, taken in the browser so a core without ffmpeg (most Windows installs) still
 * gives the model pictures. The same rules as the core's own ffmpeg analysis (packages/core/src/video.ts): one frame
 * per second of video, at least 1 and at most 8, at the middle of equal slices, at most 768 px on the long side, JPEG.
 */
export const MAX_FRAMES = 8;
export const FRAME_EDGE = 768;

export interface ExtractedFrames {
  durationSeconds: number | null;
  width: number;
  height: number;
  frames: { blob: Blob; atSeconds: number }[];
}

export function frameTimes(durationSeconds: number | null): number[] {
  if (!durationSeconds) return [0];
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.round(durationSeconds)));
  return Array.from({ length: count }, (_, i) => Math.round(((durationSeconds * (i + 0.5)) / count) * 10) / 10);
}

/** The frame size: the video's own when it fits, else scaled so the long side is `FRAME_EDGE`. */
export function frameSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, FRAME_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Seeks a muted, detached `<video>` through the file and draws each frame onto a canvas. Null when this browser
 * cannot decode it (an HEVC .mov in Chrome on Windows, say) or it takes longer than `timeoutMs`; the core then uses
 * ffmpeg where it has it.
 */
export async function extractFrames(file: Blob, timeoutMs = 20_000): Promise<ExtractedFrames | null> {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return null;
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const deadline = Date.now() + timeoutMs;
  const wait = (event: "loadeddata" | "seeked") =>
    new Promise<void>((resolve, reject) => {
      const done = (ok: boolean) => () => {
        clearTimeout(timer);
        video.removeEventListener(event, onOk);
        video.removeEventListener("error", onError);
        if (ok) resolve();
        else reject(new Error("This browser cannot decode the video"));
      };
      const onOk = done(true), onError = done(false);
      const timer = setTimeout(done(false), Math.max(1, deadline - Date.now()));
      video.addEventListener(event, onOk, { once: true });
      video.addEventListener("error", onError, { once: true });
    });
  try {
    const loaded = wait("loadeddata");
    video.src = url;
    await loaded;
    const width = video.videoWidth, height = video.videoHeight;
    if (!width || !height) return null;
    const durationSeconds = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
    const size = frameSize(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const frames: ExtractedFrames["frames"] = [];
    for (const at of frameTimes(durationSeconds)) {
      const seeked = wait("seeked");
      video.currentTime = durationSeconds ? Math.min(at, Math.max(0, durationSeconds - 0.05)) : at;
      await seeked;
      ctx.drawImage(video, 0, 0, size.width, size.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
      if (blob?.size) frames.push({ blob, atSeconds: at });
    }
    return frames.length ? { durationSeconds, width, height, frames } : null;
  } catch {
    return null;
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Swappable for tests (jsdom decodes no video). */
export const frameSource = { extract: (file: Blob) => extractFrames(file) };
