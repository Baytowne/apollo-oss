import { readFile } from "node:fs/promises";
import type { ModelInfo } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderMessage, ProviderRequest, ProviderVideo } from "@apollo/plugin-sdk";

/**
 * Bytes a request may carry inline with its videos: base64 makes 14 MiB about 19 MB, under Gemini's roughly 20 MB inline
 * request limit (OpenRouter forwards to the same upstreams). The request's other images and its text count against it
 * too (`resolveVideos`). Newer videos win when several do not fit together.
 */
export const MAX_INLINE_VIDEO_BYTES = 14 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_CACHE = 128;

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const imageBytes = (images: readonly { dataBase64: string }[] | undefined) => (images ?? []).reduce((n, i) => n + Math.floor((i.dataBase64.length * 3) / 4), 0);

/**
 * A provider's refusal of a request for its size: HTTP 413, or a 400 whose message says the request or payload is too
 * large (Gemini: "Request payload size exceeds the limit"). Matched on the message the provider adapters build
 * ("<name> HTTP <status>: <detail>") when no status is given.
 */
export function payloadTooLarge(message: string, status?: number): boolean {
  const code = status ?? Number(/\bHTTP (\d{3})\b/.exec(message)?.[1] ?? NaN);
  if (code === 413) return true;
  return code === 400 && /\b(request|payload)\b[^.\n]{0,60}\b(too large|exceeds? the (size )?limit)|\btoo large\b[^.\n]{0,30}\b(request|payload)\b/i.test(message);
}

/**
 * Request-only resolution of `ProviderMessage.videos`; stored messages and blobs are never changed. The inline budget
 * starts at `maxBytes` less everything else the request carries: its text (`extraBytes`: tool definitions and the
 * like), every image already on a message and every video's fallback frames; a video going inline then gets its own
 * frames' bytes back.
 */
export function resolveVideos(messages: ProviderMessage[], native: (v: ProviderVideo) => string | null, maxBytes = MAX_INLINE_VIDEO_BYTES, extraBytes = 0): { messages: ProviderMessage[]; native: number; reads: Promise<void>[] } {
  let budget = maxBytes - extraBytes;
  for (const m of messages) {
    budget -= Buffer.byteLength(m.content) + imageBytes(m.images);
    for (const c of m.toolCalls ?? []) budget -= Buffer.byteLength(c.arguments) + c.name.length;
    for (const v of m.videos ?? []) budget -= imageBytes(v.fallback?.images);
  }
  let count = 0;
  const reads: Promise<void>[] = [];
  const out = messages.map((m) => m);
  // Newest first, so the video the owner just sent is the one that goes inline.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (!m.videos?.length) continue;
    const { videos, ...rest } = m;
    const copy: ProviderMessage = { ...rest, ...(m.images ? { images: [...m.images] } : {}) };
    const sent: ProviderVideo[] = [];
    for (const v of videos) {
      const refused = native(v);
      const frames = imageBytes(v.fallback?.images);
      if (refused === null && v.bytes <= budget + frames && (v.dataBase64 || v.path)) {
        budget -= v.bytes - frames;
        count++;
        const entry: ProviderVideo = { mimeType: v.mimeType, bytes: v.bytes, ...(v.dataBase64 ? { dataBase64: v.dataBase64 } : {}) };
        if (!entry.dataBase64 && v.path) reads.push(readFile(v.path).then((b) => { entry.dataBase64 = b.toString("base64"); }));
        sent.push(entry);
        if (v.note) copy.content += `\n${v.note}`;
        continue;
      }
      const why = refused ?? (v.bytes > budget + frames
        ? v.bytes <= maxBytes
          ? `It is ${mb(v.bytes)}, and with the rest of this request (text, images and other videos) that is over the ${mb(maxBytes)} this model takes inline in one request, so it went as frames.`
          : `It is ${mb(v.bytes)}, over the ${mb(maxBytes)} this model takes inline in one request, so it went as frames.`
        : "");
      if (v.fallback?.images.length) copy.images = [...(copy.images ?? []), ...v.fallback.images];
      if (v.fallback?.note) copy.content += `\n${v.fallback.note}`;
      if (why && refused !== "") copy.content += ` ${why}`;
    }
    if (sent.length) copy.videos = sent;
    if (copy.images && !copy.images.length) delete copy.images;
    out[i] = copy;
  }
  return { messages: out, native: count, reads };
}

/**
 * Outermost provider wrapper for video attachments: a model whose catalog entry lists "video" input gets each video
 * natively (bytes inline, within `MAX_INLINE_VIDEO_BYTES` per request with everything else it carries); every other
 * model gets the still frames and the tag's frame note instead, so providers that cannot take video never see
 * `videos`. A precise pre-output `video_input_unsupported` rejection is replayed once with frames, and that model then
 * gets frames (as `image-input.ts` does for images). A pre-output payload-too-large rejection (`payloadTooLarge`) of a
 * request carrying video is treated as `video_input_unsupported` for that request: replayed once with frames, but the
 * model keeps getting video when it fits.
 */
export function withVideoInput(provider: Provider, opts: { timeoutMs?: number; maxBytes?: number } = {}): Provider {
  const rejected = new Set<string>();

  async function takesVideo(model: string, signal?: AbortSignal): Promise<boolean> {
    if (rejected.has(model)) return false;
    const limit = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)]);
    try {
      const models: ModelInfo[] = await Promise.race([
        provider.listModels(),
        new Promise<never>((_, reject) => limit.addEventListener("abort", () => reject(limit.reason), { once: true })),
      ]);
      return models.find((m) => m.id === model)?.inputModalities?.includes("video") === true;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  async function prepare(req: ProviderRequest, native: boolean) {
    const done = resolveVideos(req.messages, () => (native ? null : ""), opts.maxBytes, Buffer.byteLength(JSON.stringify(req.tools ?? [])));
    try {
      await Promise.all(done.reads);
      return done;
    } catch {
      // The stored original could not be read: frames for every video in this request.
      return resolveVideos(req.messages, () => "");
    }
  }

  async function* stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    if (!req.messages.some((m) => m.videos?.length)) return yield* provider.stream(req);
    let prepared = await prepare(req, await takesVideo(req.model, req.signal));
    for (let attempt = 0; attempt < 2; attempt++) {
      let emitted = false;
      let retry = false;
      for await (const event of provider.stream({ ...req, messages: prepared.messages })) {
        if (event.type === "error" && prepared.native && !emitted && attempt === 0 && (event.code === "video_input_unsupported" || payloadTooLarge(event.message))) {
          // Too large is this request's size, not the model's ability: only a real refusal is remembered.
          if (!payloadTooLarge(event.message)) {
            rejected.add(req.model);
            if (rejected.size > MAX_CACHE) rejected.delete(rejected.values().next().value!);
          }
          retry = true;
          break;
        }
        emitted = true;
        yield event;
      }
      if (!retry) return;
      prepared = await prepare(req, false);
    }
  }

  return {
    listModels: () => provider.listModels(),
    stream,
    ...(provider.toolResult ? { toolResult: provider.toolResult.bind(provider) } : {}),
  };
}
