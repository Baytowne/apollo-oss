// fal_image_generate over fal's synchronous model API: POST https://fal.run/<model> with `Authorization: Key <key>`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolHandler } from "@apollo/plugin-sdk";
import { endpointUrl, homeOf, type KeyStore } from "./credentials.js";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // matches the core attachment ingress cap
const MAX_PROMPT_CHARS = 4_000;
const MAX_ERROR_CHARS = 500;
const VERIFY_TIMEOUT_MS = 15_000;
/** fal's named sizes (FLUX, SDXL and most text-to-image models take `image_size` as one of these or {width, height}). */
const PRESETS: Record<string, true> = { square_hd: true, square: true, portrait_4_3: true, portrait_16_9: true, landscape_4_3: true, landscape_16_9: true };
const PIXELS = /^(\d{2,4})x(\d{2,4})$/;
// Path segments start with a letter, digit or underscore: no "." or ".." can climb out of the model path.
const MODEL = /^[a-z0-9][\w-]*(?:\/\w[\w.-]*)+$/i;

export interface FalOptions {
  /** Synchronous run base, https://fal.run. */
  runUrl: string;
  /** Platform API base, https://api.fal.ai/v1 (key check and model lookup). */
  apiUrl: string;
  model: string;
  size: string;
  timeoutMs: number;
  outputDir: string;
  keys: KeyStore;
}

const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

/** `image_size` for a size setting or input, or null when it is neither a preset nor WIDTHxHEIGHT. */
function imageSize(size: string): string | { width: number; height: number } | null {
  if (PRESETS[size] === true) return size;
  const m = PIXELS.exec(size);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

export function falOptions(settings: Record<string, unknown>, keys: KeyStore, env: NodeJS.ProcessEnv = process.env): FalOptions {
  const model = typeof settings.model === "string" && settings.model.trim() ? settings.model.trim() : "fal-ai/flux/schnell";
  if (!MODEL.test(model)) throw new Error(`image-fal: model must be a fal endpoint id like fal-ai/flux/schnell, not ${JSON.stringify(model.slice(0, 80))}`);
  const size = typeof settings.size === "string" && settings.size ? settings.size : "square_hd";
  if (!imageSize(size)) throw new Error(`image-fal: invalid size setting ${JSON.stringify(size.slice(0, 40))}`);
  const timeoutMs = typeof settings.timeoutMs === "number" && Number.isInteger(settings.timeoutMs) ? Math.min(600_000, Math.max(5_000, settings.timeoutMs)) : 120_000;
  return {
    runUrl: endpointUrl(typeof settings.runUrl === "string" && settings.runUrl ? settings.runUrl : "https://fal.run", "runUrl"),
    apiUrl: endpointUrl(typeof settings.apiUrl === "string" && settings.apiUrl ? settings.apiUrl : "https://api.fal.ai/v1", "apiUrl"),
    model,
    size,
    timeoutMs,
    outputDir: typeof settings.outputDir === "string" && settings.outputDir ? settings.outputDir : join(homeOf(settings, env), "blobs", "image-fal"),
    keys,
  };
}

/** Reads a response body, failing once it exceeds `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new Error(`response is ${declared} bytes, over the ${max} byte cap`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body ?? []) {
    total += chunk.byteLength;
    if (total > max) throw new Error(`response exceeds the ${max} byte cap`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** fal's error detail (a string, or FastAPI's validation list), bounded and key-free. */
function falDetail(raw: string, key: string): string {
  let detail: unknown = raw;
  try {
    const body = rec(JSON.parse(raw));
    detail = body.detail ?? rec(body.error).message ?? raw;
  } catch {
    // Not JSON: the raw excerpt stands.
  }
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  return text.slice(0, MAX_ERROR_CHARS).replaceAll(key, "[redacted]").trim();
}

/** Throws a user-facing message unless fal accepts `key`; also proves the configured model exists. */
export async function verifyKey(opts: FalOptions, key: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(`${opts.apiUrl}/models?endpoint_id=${encodeURIComponent(opts.model)}`, {
      headers: { authorization: `Key ${key}` },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`Couldn't reach fal to check the key: ${(e as Error).message}`);
  }
  const raw = (await readCapped(res, MAX_RESPONSE_BYTES)).toString("utf8");
  if (res.status === 401 || res.status === 403) throw new Error("fal refused this key. Check it and paste it again.");
  if (!res.ok) throw new Error(`Couldn't check the key: fal HTTP ${res.status}: ${falDetail(raw, key)}`);
  const models = rec(JSON.parse(raw)).models;
  if (!Array.isArray(models) || !models.some((m) => rec(m).endpoint_id === opts.model)) throw new Error(`The key works, but fal has no model ${opts.model}. Change the image-fal model setting.`);
}

export function sniffImage(bytes: Buffer): { mimeType: string; ext: string } | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mimeType: "image/png", ext: "png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: "image/jpeg", ext: "jpg" };
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return { mimeType: "image/webp", ext: "webp" };
  return null;
}

export function createFalTool(opts: FalOptions, fetchImpl: typeof fetch = fetch): ToolHandler {
  return async (input, ctx) => {
    const key = opts.keys.key();
    // Set once the request is sent, so Apollo's usage ledger counts it even when it then fails. fal reports no tokens.
    let sentAt: string | null = null;
    const usage = (error: string | null) => (sentAt ? [{ model: `fal/${opts.model}`, startedAt: sentAt, endedAt: new Date().toISOString(), error }] : undefined);
    try {
      if (!key) throw new Error("fal is not set up. Ask the owner to add a fal API key in Settings.");
      const args = rec(input);
      const prompt = args.prompt;
      const size = args.size ?? opts.size;
      if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt must be a non-empty string");
      if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
      const image_size = typeof size === "string" ? imageSize(size) : null;
      if (!image_size) throw new Error(`size must be WIDTHxHEIGHT or one of ${Object.keys(PRESETS).join(", ")}`);
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(opts.timeoutMs)]);

      // sync_mode returns the image inline as a data URI, so fal keeps no hosted copy of it.
      sentAt = new Date().toISOString();
      const res = await fetchImpl(`${opts.runUrl}/${opts.model}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Key ${key}` },
        body: JSON.stringify({ prompt, image_size, num_images: 1, sync_mode: true }),
        signal,
      });
      const raw = (await readCapped(res, MAX_RESPONSE_BYTES)).toString("utf8");
      if (res.status === 401 || res.status === 403) {
        opts.keys.refuse(key);
        throw new Error(`fal refused the API key (HTTP ${res.status}). Ask the owner to enter a new key in Settings.`);
      }
      if (!res.ok) throw new Error(`image generation failed: fal HTTP ${res.status}: ${falDetail(raw, key)}`);
      const body = rec(JSON.parse(raw));
      if (Array.isArray(body.has_nsfw_concepts) && body.has_nsfw_concepts[0] === true) throw new Error("fal's safety checker blocked this image; try a different prompt");
      const url = Array.isArray(body.images) ? rec(body.images[0]).url : undefined;
      let bytes: Buffer;
      if (typeof url === "string" && url.startsWith("data:")) {
        const comma = url.indexOf(",");
        if (comma < 0 || !url.slice(0, comma).endsWith(";base64")) throw new Error("fal returned a data URI that is not base64");
        bytes = Buffer.from(url.slice(comma + 1), "base64");
      } else if (typeof url === "string" && url.startsWith("https://")) {
        const img = await fetchImpl(url, { signal });
        if (!img.ok) throw new Error(`image download failed: HTTP ${img.status}`);
        bytes = await readCapped(img, MAX_IMAGE_BYTES);
      } else {
        throw new Error("fal's response has no image");
      }
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`image is ${bytes.length} bytes, over the ${MAX_IMAGE_BYTES} byte cap`);
      const kind = sniffImage(bytes);
      if (!kind) throw new Error("fal returned bytes that are not PNG, JPEG or WebP");

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(opts.outputDir, { recursive: true, mode: 0o700 });
      const path = join(opts.outputDir, `${sha256}.${kind.ext}`);
      if (!existsSync(path)) {
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, bytes, { mode: 0o600 });
        renameSync(tmp, path);
      }
      return {
        output: [`image: ${path}`, `mimeType: ${kind.mimeType}`, `bytes: ${bytes.length}`, `sha256: ${sha256}`, `model: ${opts.model}`].join("\n"),
        images: [{ name: `${sha256}.${kind.ext}`, mimeType: kind.mimeType, dataBase64: bytes.toString("base64") }],
        locations: [path],
        usage: usage(null),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const shown = key ? msg.replaceAll(key, "[redacted]") : msg;
      const used = usage(shown.slice(0, 500));
      return { output: `Error: ${shown}`, isError: true, ...(used ? { usage: used } : {}) };
    }
  };
}
