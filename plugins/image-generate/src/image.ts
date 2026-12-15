// image_generate: an OpenAI-compatible POST /images/generations (a direct API key or LiteLLM), or, only when the owner
// chose `provider: "chatgpt"`, codex-agent's exported image/generate. With no provider configured there is no default
// route: activation fails with setup instructions and the tool is not offered.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginCalls, ToolContext, ToolHandler } from "@apollo/plugin-sdk";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // matches the core attachment ingress cap
const MAX_PROMPT_CHARS = 16_000;
const MAX_REFERENCES = 8;
const MAX_REFERENCE_TOTAL = 40 * 1024 * 1024;
const QUALITIES = ["auto", "low", "medium", "high"] as const;
type Quality = (typeof QUALITIES)[number];
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]|~)/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A reference image read from the chat's computer. */
export interface Reference { path: string; mimeType: string; dataBase64: string }
const VERIFY_TIMEOUT_MS = 5_000;
const SIZE = /^(?:\d{2,5}x\d{2,5}|auto)$/;

export interface ImageOptions {
  provider: "chatgpt" | "litellm" | "apiKey";
  baseUrl: string;
  model: string;
  apiKey: string;
  size: string;
  timeoutMs: number;
  outputDir: string;
}

/**
 * Settings + secrets ⇒ options; throws an explicit configuration error when an API provider lacks a model or key.
 * No provider set: LiteLLM when an image model is set (the older default), otherwise no provider at all (it throws).
 */
export function imageOptions(
  settings: Record<string, unknown>,
  secrets: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): ImageOptions {
  const model = typeof settings.model === "string" ? settings.model.trim() : "";
  const provider = settings.provider ?? (model ? "litellm" : undefined);
  if (provider === undefined)
    throw new Error('image-generate: no image provider configured; set plugins.settings["image-generate"].provider to "apiKey" (with APOLLO_IMAGE_API_KEY) or "litellm" (with APOLLO_LITELLM_KEY), and its image model');
  if (provider !== "chatgpt" && provider !== "litellm" && provider !== "apiKey") throw new Error("image-generate: provider must be chatgpt, litellm or apiKey");
  const size = typeof settings.size === "string" && settings.size ? settings.size : "1024x1024";
  if (!SIZE.test(size)) throw new Error(`image-generate: invalid size setting ${size}`);
  const timeoutMs = typeof settings.timeoutMs === "number" && Number.isInteger(settings.timeoutMs) ? Math.min(600_000, Math.max(5_000, settings.timeoutMs)) : 120_000;
  const home = env.APOLLO_HOME || join(homedir(), ".apollo");
  const outputDir = typeof settings.outputDir === "string" && settings.outputDir ? settings.outputDir : join(home, "blobs", "image-generate");
  if (provider === "chatgpt") return { provider, baseUrl: "", model: "", apiKey: "", size, timeoutMs, outputDir };
  if (!model) throw new Error('image-generate: no image model configured; set plugins.settings["image-generate"].model');
  const secretName = provider === "apiKey" ? "APOLLO_IMAGE_API_KEY" : "APOLLO_LITELLM_KEY";
  const apiKey = secrets[secretName] ?? "";
  if (!apiKey) throw new Error(`image-generate: ${secretName} is not set in the core environment`);
  const rawBase = typeof settings.baseUrl === "string" && settings.baseUrl ? settings.baseUrl : provider === "apiKey" ? "https://api.openai.com/v1" : "http://127.0.0.1:4100/v1";
  const base = URL.canParse(rawBase) ? new URL(rawBase) : null;
  if (!base || !["http:", "https:"].includes(base.protocol)) throw new Error("image-generate: baseUrl must be http(s)");
  if (base.username || base.password || base.search || base.hash) throw new Error("image-generate: baseUrl must not contain credentials, query or fragment");
  if (provider === "apiKey" && base.protocol !== "https:") throw new Error("image-generate: provider API keys require HTTPS");
  return { provider, baseUrl: rawBase.replace(/\/+$/, ""), model, apiKey, size, timeoutMs, outputDir };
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

/** The `data` array of an OpenAI-style list response, or [] for any other shape. */
const dataArray = (body: unknown): unknown[] =>
  typeof body === "object" && body !== null && "data" in body && Array.isArray(body.data) ? body.data : [];

/** Fails activation unless the proxy answers and lists the configured model. */
export async function verifyModel(opts: ImageOptions, fetchImpl: typeof fetch = fetch): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(`${opts.baseUrl}/models`, {
      headers: { authorization: `Bearer ${opts.apiKey}` },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`image-generate: image provider at ${opts.baseUrl} is unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(`image-generate: GET ${opts.baseUrl}/models returned HTTP ${res.status}`);
  const models = dataArray(JSON.parse((await readCapped(res, MAX_RESPONSE_BYTES)).toString("utf8")));
  if (!models.some((m) => typeof m === "object" && m !== null && "id" in m && m.id === opts.model)) throw new Error(`image-generate: model ${opts.model} is not served by ${opts.baseUrl}`);
}

export function sniffImage(bytes: Buffer): { mimeType: string; ext: string } | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mimeType: "image/png", ext: "png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: "image/jpeg", ext: "jpg" };
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return { mimeType: "image/webp", ext: "webp" };
  return null;
}

/** A path relative to the project root, as the file tools resolve it. */
function resolvePath(path: string, projectRoot: string | null): string {
  if (ABSOLUTE.test(path) || projectRoot === null) return path;
  const rel = path.replace(/^(?:\.[\\/])+/, "");
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return projectRoot.replace(/[\\/]+$/, "") + sep + rel;
}

/** Reads each reference through the chat's runner (local or remote), checking type and the size caps. */
export async function readReferences(paths: unknown, ctx: Pick<ToolContext, "runner" | "projectRoot">): Promise<Reference[]> {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p.trim())) throw new Error("images must be an array of file paths");
  if (paths.length > MAX_REFERENCES) throw new Error(`at most ${MAX_REFERENCES} reference images`);
  const refs: Reference[] = [];
  let total = 0;
  for (const raw of paths as string[]) {
    const path = resolvePath(raw.trim(), ctx.projectRoot);
    const { text, truncated } = await ctx.runner.readFile(path, { encoding: "base64", maxBytes: MAX_IMAGE_BYTES });
    if (truncated) throw new Error(`${path} is over the ${MAX_IMAGE_BYTES / 1024 / 1024} MiB image limit`);
    if (text.length % 4 !== 0 || !BASE64.test(text)) throw new Error(`the runner returned invalid image data for ${path}`);
    const bytes = Buffer.from(text, "base64");
    const kind = sniffImage(bytes);
    if (!kind) throw new Error(`${path} is not a PNG, JPEG or WebP image`);
    total += bytes.length;
    if (total > MAX_REFERENCE_TOTAL) throw new Error(`reference images exceed ${MAX_REFERENCE_TOTAL / 1024 / 1024} MiB in total`);
    refs.push({ path, mimeType: kind.mimeType, dataBase64: text });
  }
  return refs;
}

/** ChatGPT through codex-agent: the bytes, the image model it reports and any model text. */
async function chatgptImage(
  plugins: PluginCalls | undefined,
  prompt: string,
  size: string,
  references: Reference[],
  quality: Quality | undefined,
): Promise<{ bytes: Buffer; model: string; text: string | null; tokens: Tokens | null }> {
  if (!plugins) throw new Error('the "chatgpt" image provider needs the codex-agent plugin');
  const params: Record<string, unknown> = { prompt, size };
  if (references.length) params.references = references.map(({ mimeType, dataBase64 }) => ({ mimeType, dataBase64 }));
  if (quality) params.quality = quality;
  // ponytail: plugin calls carry no abort, so a cancelled turn waits out codex-agent's own 180 s request timeout.
  const r: unknown = await plugins.call("codex-agent", "image/generate", params).catch((e: unknown) => {
    throw new Error(`ChatGPT image generation failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  const res = typeof r === "object" && r !== null ? (r as Record<string, unknown>) : {};
  const first: unknown = Array.isArray(res.images) ? res.images[0] : undefined;
  const data = typeof first === "object" && first !== null && "dataBase64" in first && typeof first.dataBase64 === "string" ? first.dataBase64 : "";
  if (!data) throw new Error("ChatGPT returned no image");
  const carrier = typeof res.carrier === "string" ? res.carrier : "unknown";
  return { bytes: Buffer.from(data, "base64"), model: `${typeof res.model === "string" ? res.model : "ChatGPT image model"} (via ${carrier})`, text: typeof res.text === "string" ? res.text : null, tokens: tokensOf(res.usage, "camel") };
}

type Tokens = { inputTokens: number; outputTokens: number; cacheReadTokens: number | null };

/** Token counts a response reported: ChatGPT's relay (camelCase) or an OpenAI-compatible `usage` object. Null when absent. */
export function tokensOf(u: unknown, shape: "camel" | "openai"): Tokens | null {
  if (typeof u !== "object" || u === null) return null;
  const o = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const input = n(shape === "camel" ? o.inputTokens : o.input_tokens ?? o.prompt_tokens);
  const output = n(shape === "camel" ? o.outputTokens : o.output_tokens ?? o.completion_tokens);
  if (input === null || output === null) return null;
  const details = o.input_tokens_details;
  const cached = shape === "camel" ? n(o.cacheReadTokens) : typeof details === "object" && details !== null ? n((details as Record<string, unknown>).cached_tokens) : null;
  return { inputTokens: input, outputTokens: output, cacheReadTokens: cached };
}

export function createImageTool(opts: ImageOptions, fetchImpl: typeof fetch = fetch, plugins?: PluginCalls): ToolHandler {
  return async (input, ctx) => {
    // The model request this call made, once one was sent: recorded in Apollo's usage ledger even when it then failed.
    let sent: { model: string; startedAt: string } | null = null;
    let tokens: Tokens | null = null;
    const route = opts.provider === "chatgpt" ? "chatgpt" : opts.provider === "apiKey" ? "openai" : "litellm";
    const usage = (error: string | null) => (sent ? [{ model: sent.model, startedAt: sent.startedAt, endedAt: new Date().toISOString(), ...(tokens ?? {}), error }] : undefined);
    try {
      if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
      const prompt = "prompt" in input ? input.prompt : undefined;
      const size = "size" in input && input.size !== undefined ? input.size : opts.size;
      if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt must be a non-empty string");
      if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
      if (typeof size !== "string" || !SIZE.test(size)) throw new Error("size must be WIDTHxHEIGHT or auto");
      const rawQuality = "quality" in input ? input.quality : undefined;
      const quality = rawQuality === undefined ? undefined : QUALITIES.find((q) => q === rawQuality);
      if (rawQuality !== undefined && !quality) throw new Error(`quality must be one of ${QUALITIES.join(", ")}`);
      const references = await readReferences("images" in input ? input.images : undefined, ctx);
      let bytes: Buffer;
      let model = opts.model;
      let note: string | null = null;
      if (opts.provider === "chatgpt") {
        sent = { model: `${route}/image`, startedAt: new Date().toISOString() };
        ({ bytes, model, text: note, tokens } = await chatgptImage(plugins, prompt, size, references, quality));
        sent.model = `${route}/${model.replace(/ \(via .*\)$/, "")}`;
      } else {
        sent = { model: `${route}/${opts.model}`, startedAt: new Date().toISOString() };
        const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(opts.timeoutMs)]);
        // response_format is omitted on purpose: gpt-image models reject it and always return b64_json.
        let res: Response;
        if (references.length) {
          // OpenAI-compatible edits: multipart, every reference as image[] in order.
          const form = new FormData();
          form.set("model", opts.model);
          form.set("prompt", prompt);
          form.set("n", "1");
          form.set("size", size);
          if (quality) form.set("quality", quality);
          references.forEach((r, i) => form.append("image[]", new Blob([Buffer.from(r.dataBase64, "base64")], { type: r.mimeType }), `image-${i + 1}.${r.mimeType.split("/")[1]}`));
          res = await fetchImpl(`${opts.baseUrl}/images/edits`, { method: "POST", headers: { authorization: `Bearer ${opts.apiKey}` }, body: form, signal });
        } else {
          res = await fetchImpl(`${opts.baseUrl}/images/generations`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
            body: JSON.stringify({ model: opts.model, prompt, n: 1, size, ...(quality ? { quality } : {}) }),
            signal,
          });
        }
        const raw = (await readCapped(res, MAX_RESPONSE_BYTES)).toString("utf8");
        if (!res.ok) throw new Error(`image generation failed: HTTP ${res.status} ${raw.slice(0, 500).replaceAll(opts.apiKey, "[redacted]")}`);
        const parsed: unknown = JSON.parse(raw);
        tokens = tokensOf(typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).usage : null, "openai");
        const first = dataArray(parsed)[0];
        const item: Record<string, unknown> = typeof first === "object" && first !== null ? { ...first } : {};
        if (typeof item.b64_json === "string" && item.b64_json) {
          bytes = Buffer.from(item.b64_json, "base64");
        } else if (typeof item.url === "string" && /^https?:\/\//.test(item.url)) {
          const img = await fetchImpl(item.url, { signal });
          if (!img.ok) throw new Error(`image download failed: HTTP ${img.status}`);
          bytes = await readCapped(img, MAX_IMAGE_BYTES);
        } else {
          throw new Error("image generation response has no b64_json or http(s) url");
        }
        if (typeof item.revised_prompt === "string" && item.revised_prompt) note = item.revised_prompt;
      }
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`image is ${bytes.length} bytes, over the ${MAX_IMAGE_BYTES} byte cap`);
      const kind = sniffImage(bytes);
      if (!kind) throw new Error("image generation returned bytes that are not PNG, JPEG or WebP");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(opts.outputDir, { recursive: true, mode: 0o700 });
      const path = join(opts.outputDir, `${sha256}.${kind.ext}`);
      if (!existsSync(path)) {
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, bytes, { mode: 0o600 });
        renameSync(tmp, path);
      }
      const billing = opts.provider === "chatgpt" ? "ChatGPT subscription image limits (Codex sign-in), no API charge" : opts.provider === "apiKey" ? "provider API key, billed by the provider" : "LiteLLM route, billed by its upstream";
      const lines = [`image: ${path}`, `mimeType: ${kind.mimeType}`, `bytes: ${bytes.length}`, `sha256: ${sha256}`, `model: ${model}`, `billing: ${billing}`];
      if (references.length) lines.push(`references: ${references.map((r, i) => `image ${i + 1} = ${r.path}`).join("; ")}`);
      if (note) lines.push(`${opts.provider === "chatgpt" ? "modelText" : "revisedPrompt"}: ${note.slice(0, 1_000)}`);
      const name = `${sha256}.${kind.ext}`;
      return { output: lines.join("\n"), locations: [path], images: [{ name, mimeType: kind.mimeType, dataBase64: bytes.toString("base64") }], usage: usage(null) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const used = usage(message.slice(0, 500));
      return { output: `Error: ${message}`, isError: true, ...(used ? { usage: used } : {}) };
    }
  };
}
