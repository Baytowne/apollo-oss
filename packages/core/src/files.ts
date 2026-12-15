import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, extname, isAbsolute, normalize } from "node:path";
import { RpcError } from "./store.js";

/** Owner downloads of a file a reply links by absolute path on the core host (never a thread's SSH runner). */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const DOWNLOAD_CHUNK_BYTES = 256 * 1024;

// Only names the type for the saved file; any regular file downloads, unknown types as octet-stream.
const TYPES: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".srt": "application/x-subrip", ".vtt": "text/vtt", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
  ".json": "application/json", ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
};

export interface LocalFileInfo { path: string; name: string; size: number; mimeType: string; modifiedAt: number; host: string }

function fileError(cause: unknown): never {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new RpcError("not_found", `File not found on ${hostname()}.`);
  if (code === "EACCES" || code === "EPERM") throw new RpcError("invalid_params", "This file cannot be read: permission denied.");
  throw new RpcError("internal", "Could not read this file. Try again.");
}

function check(info: { isFile(): boolean; size: number }): void {
  if (!info.isFile()) throw new RpcError("invalid_params", "Only a regular file can be downloaded.");
  if (info.size > MAX_DOWNLOAD_BYTES) throw new RpcError("invalid_params", "File is too large to download through Apollo (limit 512 MiB).");
}

function absolute(input: unknown): string {
  if (typeof input !== "string" || !isAbsolute(input) || /[\x00-\x1f\x7f]/.test(input))
    throw new RpcError("invalid_params", "path must be an absolute path on the Apollo core's computer.");
  return normalize(input);
}

export async function localFileInfo(input: unknown): Promise<LocalFileInfo> {
  const path = absolute(input);
  const info = await stat(path).catch(fileError);
  check(info);
  return { path, name: basename(path), size: info.size, mimeType: TYPES[extname(path).toLowerCase()] ?? "application/octet-stream", modifiedAt: info.mtimeMs, host: hostname() };
}

/** One chunk at `offset`; refused when the file changed since `files/info` so a download never splices two versions. */
export async function localFileChunk(input: unknown, offset: number, modifiedAt: unknown): Promise<{ dataBase64: string }> {
  const path = absolute(input);
  // Nonblocking open keeps a swapped-in FIFO from hanging; fstat checks the handle actually read.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(fileError);
  try {
    const info = await handle.stat();
    check(info);
    if (modifiedAt !== info.mtimeMs || offset >= info.size) throw new RpcError("invalid_params", "File changed or offset is outside the file.");
    const bytes = Buffer.alloc(Math.min(DOWNLOAD_CHUNK_BYTES, info.size - offset));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, offset + length);
      if (!bytesRead) throw new RpcError("internal", "File changed while reading.");
      length += bytesRead;
    }
    return { dataBase64: bytes.toString("base64") };
  } catch (cause) {
    if (cause instanceof RpcError) throw cause;
    return fileError(cause);
  } finally {
    await handle.close();
  }
}
