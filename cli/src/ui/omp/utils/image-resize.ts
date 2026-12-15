// Adapted from oh-my-pi (MIT): packages/coding-agent/src/utils/image-resize.ts at 19.4.1 (the header readers only).
// See cli/THIRD-PARTY-NOTICES.md. Apollo: GIF and WebP headers are read here rather than through pi-utils.

/** An image's size and format as its header declares them. */
export interface ImageHeaderDimensions {
  width: number;
  height: number;
  mimeType: string;
}

function readUint16BE(buffer: Uint8Array, offset: number): number {
  return (buffer[offset]! << 8) | buffer[offset + 1]!;
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
  return ((buffer[offset]! << 24) | (buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!) >>> 0;
}

const readUint16LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const readUint24LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);

function readPngHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
  if (buffer.length < 24) return undefined;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (sig.some((byte, i) => buffer[i] !== byte)) return undefined;
  if (readUint32BE(buffer, 8) !== 13) return undefined;
  if (buffer[12] !== 0x49 || buffer[13] !== 0x48 || buffer[14] !== 0x44 || buffer[15] !== 0x52) return undefined;
  const width = readUint32BE(buffer, 16);
  const height = readUint32BE(buffer, 20);
  if (width === 0 || height === 0) return undefined;
  return { width, height, mimeType: "image/png" };
}

function isJpegStartOfFrame(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
}

function readJpegHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 3 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset++;
    if (offset >= buffer.length) return undefined;
    const marker = buffer[offset++]!;
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= buffer.length) return undefined;
    const segmentLength = readUint16BE(buffer, offset);
    if (segmentLength < 2) return undefined;
    if (isJpegStartOfFrame(marker)) {
      if (offset + 7 >= buffer.length) return undefined;
      const height = readUint16BE(buffer, offset + 3);
      const width = readUint16BE(buffer, offset + 5);
      if (width === 0 || height === 0) return undefined;
      return { width, height, mimeType: "image/jpeg" };
    }
    offset += segmentLength;
  }
  return undefined;
}

function readGifHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
  if (buffer.length < 10) return undefined;
  const tag = String.fromCharCode(...buffer.subarray(0, 6));
  if (tag !== "GIF87a" && tag !== "GIF89a") return undefined;
  const width = readUint16LE(buffer, 6);
  const height = readUint16LE(buffer, 8);
  return width && height ? { width, height, mimeType: "image/gif" } : undefined;
}

function readWebpHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
  if (buffer.length < 30) return undefined;
  if (String.fromCharCode(...buffer.subarray(0, 4)) !== "RIFF" || String.fromCharCode(...buffer.subarray(8, 12)) !== "WEBP") return undefined;
  const chunk = String.fromCharCode(...buffer.subarray(12, 16));
  let width = 0;
  let height = 0;
  if (chunk === "VP8X") {
    width = readUint24LE(buffer, 24) + 1;
    height = readUint24LE(buffer, 27) + 1;
  } else if (chunk === "VP8 ") {
    // Lossy: the key frame's start code, then 14-bit sizes.
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return undefined;
    width = readUint16LE(buffer, 26) & 0x3fff;
    height = readUint16LE(buffer, 28) & 0x3fff;
  } else if (chunk === "VP8L") {
    // Lossless: signature 0x2f, then 14-bit width-1 and height-1 packed little-endian.
    if (buffer[20] !== 0x2f) return undefined;
    const bits = buffer[21]! | (buffer[22]! << 8) | (buffer[23]! << 16) | (buffer[24]! << 24);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else return undefined;
  return width && height ? { width, height, mimeType: "image/webp" } : undefined;
}

/** The size an image header declares, without decoding the image; `undefined` when unavailable. */
export function readImageHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
  if (buffer[0] === 0x89) return readPngHeaderDimensions(buffer);
  if (buffer[0] === 0xff) return readJpegHeaderDimensions(buffer);
  return readGifHeaderDimensions(buffer) ?? readWebpHeaderDimensions(buffer);
}
