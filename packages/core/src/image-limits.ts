import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import type { Provider, ProviderMessage, ProviderToolResult } from "@apollo/plugin-sdk";
import { MAX_INLINE_VIDEO_BYTES } from "./video-input.js";

/**
 * The longest side any model API is sent, in pixels: the Claude API's limit (DeepSeek's is 8192). A full-page browser
 * screenshot is easily 1280 x 13785, and because a chat's history is resent every turn, one such image would fail every
 * later request. This is request-only: the stored attachment keeps its full size.
 */
export const MAX_IMAGE_SIDE = 8000;
/** Same cap as the providers' own per-image limit; a shrunk image larger than this is left out instead. */
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
/** Never decode more than this; larger images are left out with a note. */
const MAX_DECODE_PIXELS = 120_000_000;
const MAX_CACHE = 16;
/** Enough of the file for every format's size header, EXIF-heavy JPEGs included (a multiple of 4 base64 characters). */
const HEADER_CHARS = 512 * 1024;

type Image = { mimeType: string; dataBase64: string };
export interface Size { width: number; height: number }

/** Pixel size from the file's own header (PNG, JPEG, GIF, WebP), or null when it can't be read. */
export function imageSize(b: Buffer): Size | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("latin1", 12, 16) === "IHDR") return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString("latin1", 0, 4) === "GIF8") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const chunk = b.toString("latin1", 12, 16);
    if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") return { width: 1 + (((b[22]! & 0x3f) << 8) | b[21]!), height: 1 + (((b[24]! & 0xf) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6)) };
    if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      // Start of frame (every SOFn except DHT C4, JPG C8 and DAC CC) carries height then width.
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A PNG as 8-bit RGBA, or null for what this reader doesn't handle (interlaced, under 8 bits per sample, broken). */
export function decodePng(b: Buffer): { width: number; height: number; rgba: Uint8Array } | null {
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) return null;
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  let palette: Buffer | null = null, trns: Buffer | null = null;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at), type = b.toString("latin1", at + 4, at + 8);
    const data = b.subarray(at + 8, at + 8 + len);
    if (data.length !== len) return null;
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]!; color = data[9]!; interlace = data[12]!; }
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (!channels || interlace !== 0 || !(depth === 8 || (depth === 16 && color !== 3)) || (color === 3 && !palette)) return null;
  if (!width || !height || width * height > MAX_DECODE_PIXELS) return null;
  const bpp = (channels * depth) / 8, stride = width * bpp;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) }); } catch { return null; }
  if (raw.length < height * (stride + 1)) return null;
  // Undo each row's filter, in place, into `px`.
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!, src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp]! : 0, u = y ? px[up + x]! : 0, c = x >= bpp && y ? px[up + x - bpp]! : 0;
      let v = raw[src + x]!;
      if (f === 1) v += a;
      else if (f === 2) v += u;
      else if (f === 3) v += (a + u) >> 1;
      else if (f === 4) { const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
      else if (f !== 0) return null;
      px[row + x] = v & 0xff;
    }
  }
  const step = depth / 8, sample = (i: number) => (depth === 16 ? (px[i]! << 8) | px[i + 1]! : px[i]!);
  const key = trns && (color === 0 || color === 2) ? Array.from({ length: color === 0 ? 1 : 3 }, (_, k) => trns!.readUInt16BE(k * 2)) : null;
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0, i = 0; p < width * height; p++, i += bpp) {
    let r: number, g: number, bl: number, al = 255;
    if (color === 3) { const n = px[i]!; r = palette![n * 3] ?? 0; g = palette![n * 3 + 1] ?? 0; bl = palette![n * 3 + 2] ?? 0; al = trns && n < trns.length ? trns[n]! : 255; }
    else if (color === 0 || color === 4) { r = g = bl = px[i]!; if (color === 4) al = px[i + step]!; else if (key && sample(i) === key[0]) al = 0; }
    else { r = px[i]!; g = px[i + step]!; bl = px[i + 2 * step]!; if (color === 6) al = px[i + 3 * step]!; else if (key && sample(i) === key[0] && sample(i + step) === key[1] && sample(i + 2 * step) === key[2]) al = 0; }
    rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = bl; rgba[p * 4 + 3] = al;
  }
  return { width, height, rgba };
}

/** Area-average `src` down to `w` x `h` (alpha-weighted, so transparent pixels don't darken edges). */
export function downscale(src: { width: number; height: number; rgba: Uint8Array }, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const xs = Array.from({ length: w + 1 }, (_, x) => Math.min(src.width, Math.floor((x * src.width) / w)));
  const sums = new Float64Array(w * 5);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * src.height) / h), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * src.height) / h));
    sums.fill(0);
    for (let y = y0; y < y1; y++) {
      const row = y * src.width * 4;
      for (let tx = 0; tx < w; tx++) {
        const x1 = Math.max(xs[tx]! + 1, xs[tx + 1]!), s = tx * 5;
        for (let x = xs[tx]!; x < x1; x++) {
          const i = row + x * 4, a = src.rgba[i + 3]!;
          sums[s]! += src.rgba[i]! * a; sums[s + 1]! += src.rgba[i + 1]! * a; sums[s + 2]! += src.rgba[i + 2]! * a; sums[s + 3]! += a; sums[s + 4]!++;
        }
      }
    }
    for (let tx = 0; tx < w; tx++) {
      const s = tx * 5, o = (ty * w + tx) * 4, a = sums[s + 3]!;
      if (a) { out[o] = Math.round(sums[s]! / a); out[o + 1] = Math.round(sums[s + 1]! / a); out[o + 2] = Math.round(sums[s + 2]! / a); }
      out[o + 3] = Math.round(a / sums[s + 4]!);
    }
  }
  return out;
}

export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Base64 characters of images one request may carry in total. Each image can be under every per-image limit and the
 * request still fail: four 4 MB PNGs made xAI answer "HTTP 413: length limit exceeded" on every later request of a chat,
 * because history is resent each turn. Over this budget the oldest images are left out first, with a note.
 */
export const MAX_REQUEST_IMAGE_CHARS = 12 * 1024 * 1024;

/** `messages` with the oldest images left out (newest kept) until their base64 fits `budget`; the input when it fits. */
export function withinImageBudget(messages: ProviderMessage[], budget: number): ProviderMessage[] {
  let total = 0;
  for (const m of messages) for (const img of m.images ?? []) total += img.dataBase64.length;
  if (total <= budget) return messages;
  const out = messages.slice();
  for (let i = 0; i < out.length && total > budget; i++) {
    const m = out[i]!;
    if (!m.images?.length) continue;
    const kept = m.images.slice();
    let dropped = 0;
    // The newest image of the whole request stays even alone over budget: the per-image limits govern it.
    const lastWithImages = out.findLastIndex((x) => x.images?.length);
    while (kept.length && total > budget && !(i === lastWithImages && kept.length === 1)) {
      total -= kept.shift()!.dataBase64.length;
      dropped++;
    }
    if (!dropped) continue;
    const { images: _old, ...rest } = m;
    const note = `[${dropped === 1 ? "An earlier image was" : `${dropped} earlier images were`} left out of this request: together with the newer images it would pass the ${Math.round(budget / 1024 / 1024)} MB of images one request may carry. The original attachment${dropped === 1 ? " is" : "s are"} preserved; view ${dropped === 1 ? "it" : "them"} again if you still need ${dropped === 1 ? "it" : "them"}.]`;
    out[i] = { ...rest, content: [m.content, note].filter(Boolean).join("\n\n"), ...(kept.length ? { images: kept } : {}) };
  }
  return out;
}

/** What one image becomes for a request: unchanged, shrunk with a note, or left out with a note. */
type Fitted = { image: Image | null; note: string | null };

/**
 * Request-only image fitting for every provider: an image over `maxSide` on either side is shrunk to fit (PNG) or
 * left out with a note the model reads (any other format, or a PNG this reader can't handle). Smaller images and
 * images whose size can't be read pass through untouched. Results are cached, so a chat's history costs one shrink.
 */
export function withImageLimits(provider: Provider, maxSide = MAX_IMAGE_SIDE, maxVideoBytes = MAX_INLINE_VIDEO_BYTES, maxRequestImageChars = MAX_REQUEST_IMAGE_CHARS): Provider {
  const cache = new Map<string, Fitted>();

  function fit(img: Image): Fitted {
    const head = imageSize(Buffer.from(img.dataBase64.slice(0, HEADER_CHARS), "base64")) ?? (img.dataBase64.length > HEADER_CHARS ? imageSize(Buffer.from(img.dataBase64, "base64")) : null);
    if (!head || (head.width <= maxSide && head.height <= maxSide)) return { image: img, note: null };
    const key = createHash("sha256").update(img.dataBase64).digest("hex");
    const hit = cache.get(key);
    if (hit) return hit;
    const scale = maxSide / Math.max(head.width, head.height);
    const w = Math.max(1, Math.min(maxSide, Math.round(head.width * scale))), h = Math.max(1, Math.min(maxSide, Math.round(head.height * scale)));
    let result: Fitted = {
      image: null,
      note: `[An image of ${head.width}x${head.height} pixels was left out of this request: it is larger than the model accepts (${maxSide} pixels per side) and Apollo could not shrink it. The original attachment is preserved; describe what you need from it or ask the owner for a smaller one.]`,
    };
    const png = decodePng(Buffer.from(img.dataBase64, "base64"));
    if (png) {
      const out = encodePng(w, h, downscale(png, w, h));
      if (out.length <= MAX_OUTPUT_BYTES)
        result = {
          image: { ...img, mimeType: "image/png", dataBase64: out.toString("base64") },
          note: `[An image was shrunk from ${head.width}x${head.height} to ${w}x${h} pixels for this request, to fit the model's ${maxSide}-pixel limit; small text in it may be unreadable.]`,
        };
    }
    cache.set(key, result);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
    return result;
  }

  /** `images` fitted, plus the notes to append to the text that carries them. */
  function fitAll<T extends Image>(images: T[]): { images: T[]; notes: string[] } | null {
    const fitted = images.map(fit);
    if (fitted.every((f, i) => f.image === images[i])) return null;
    return {
      images: fitted.flatMap((f, i) => (f.image === images[i] ? [images[i]!] : f.image ? [{ ...images[i]!, ...f.image } as T] : [])),
      notes: fitted.flatMap((f) => (f.note ? [f.note] : [])),
    };
  }

  /** Inline videos over the request limit are left out with a note (video-input.ts keeps within it; this is the backstop). */
  const fitVideos = (m: ProviderMessage): ProviderMessage => {
    const over = (m.videos ?? []).filter((v) => Math.floor(((v.dataBase64?.length ?? 0) * 3) / 4) > maxVideoBytes);
    if (!over.length) return m;
    const { videos: _old, ...rest } = m;
    const kept = (m.videos ?? []).filter((v) => !over.includes(v));
    const note = `[A video of ${(over[0]!.bytes / 1024 / 1024).toFixed(1)} MB was left out of this request: it is larger than the ${(maxVideoBytes / 1024 / 1024).toFixed(0)} MB a request may carry inline. The original attachment is preserved.]`;
    return { ...rest, content: [m.content, note].filter(Boolean).join("\n\n"), ...(kept.length ? { videos: kept } : {}) };
  };

  const fitMessage = (input: ProviderMessage): ProviderMessage => {
    const m = fitVideos(input);
    const done = m.images?.length ? fitAll(m.images) : null;
    if (!done) return m;
    const { images: _old, ...rest } = m;
    return { ...rest, content: [m.content, ...done.notes].filter(Boolean).join("\n\n"), ...(done.images.length ? { images: done.images } : {}) };
  };

  return {
    listModels: () => provider.listModels(),
    stream: (req) => provider.stream({ ...req, messages: withinImageBudget(req.messages.map(fitMessage), maxRequestImageChars) }),
    ...(provider.toolResult
      ? {
          toolResult(id: string, result: ProviderToolResult) {
            const done = result.images?.length ? fitAll(result.images) : null;
            if (!done) return provider.toolResult!(id, result);
            const { images: _old, ...rest } = result;
            return provider.toolResult!(id, { ...rest, output: [result.output, ...done.notes].filter(Boolean).join("\n\n"), ...(done.images.length ? { images: done.images } : {}) });
          },
        }
      : {}),
  };
}
