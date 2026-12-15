// Image bytes read through a runner, checked before they become a tool image (ToolResult.images), which the core
// stores as a content-addressed attachment and clients show inline. Shared by view_image and command job previews.
import { createHash } from "node:crypto";

/** Matches the core attachment ingress cap. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

/** MIME type of complete PNG, JPEG, GIF or WebP bytes; null for anything else, including cut-off files. */
export function sniffImage(b: Buffer): string | null {
  const n = b.length;
  if (n >= 45 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString("latin1", 12, 16) === "IHDR" && b.toString("latin1", n - 8, n - 4) === "IEND") return "image/png";
  if (n >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b.lastIndexOf(JPEG_EOI) > 2) return "image/jpeg";
  if (n >= 14 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6)) && b[n - 1] === 0x3b) return "image/gif";
  if (n >= 20 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" && b.readUInt32LE(4) + 8 <= n) return "image/webp";
  return null;
}

export interface CheckedImage {
  bytes: Buffer;
  mimeType: string;
  /** SHA-256 hex of the bytes: the core's attachment blob has this same hash, so it identifies what was shown. */
  sha256: string;
  /** Canonical base64 of the bytes, as `ToolImage.dataBase64` needs it. */
  dataBase64: string;
}

/** Validates a runner's `readFile(..., { encoding: "base64", maxBytes: MAX_IMAGE_BYTES })` answer for `path`. */
export function checkImage(read: { text: string; truncated: boolean }, path: string): CheckedImage {
  if (read.truncated) throw new Error(`${path} is over the ${MAX_IMAGE_BYTES / 1024 / 1024} MiB image limit`);
  const text = read.text;
  if (text.length % 4 !== 0 || !BASE64.test(text)) throw new Error(`the runner returned invalid image data for ${path}`);
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw new Error(`the runner returned invalid image data for ${path}`);
  const mimeType = sniffImage(bytes);
  if (!mimeType) throw new Error(`${path} is not a complete PNG, JPEG, GIF or WebP image`);
  return { bytes, mimeType, sha256: createHash("sha256").update(bytes).digest("hex"), dataBase64: text };
}

/** Last path segment on either separator: an attachment name never holds a path. */
export function imageName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || "image";
}
