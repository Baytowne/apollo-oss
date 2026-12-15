import { createFalClient, type FalClient } from "@fal-ai/client";
import type { ToolHandler } from "@apollo/plugin-sdk";
import type { KeyStore } from "./credentials.js";

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10;
const MAX_PROMPT_INPUT_BYTES = 1024 * 1024;
const MAX_MODEL_CHARS = 300;
const MODEL = /^[a-z0-9][\w-]*(?:\/[\w.-]+)+$/i;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
};

type QueueClient = Pick<FalClient, "storage" | "queue">;
export interface FalVideoOptions { keys: KeyStore; timeoutMs: number }
type FileInput = { field: string; path?: string; url?: string; mimeType?: string };
type Input = { model?: unknown; input?: unknown; files?: unknown };

function rec(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function errorText(error: unknown, key: string): string {
  const e = error as { message?: unknown; status?: unknown; body?: unknown };
  let message = typeof e?.message === "string" ? e.message : String(error);
  if (typeof e?.status === "number") message = "fal HTTP " + e.status + ": " + message;
  if (typeof e?.body === "string") message += ": " + e.body.slice(0, 500);
  else if (e?.body !== undefined && e?.body !== null) {
    try { message += ": " + JSON.stringify(e.body).slice(0, 500); } catch { /* keep the status line */ }
  }
  return message.replaceAll(key, "[redacted]").slice(0, 700);
}

function fileInput(value: unknown): FileInput {
  const f = rec(value);
  if (typeof f.field !== "string" || !FIELD.test(f.field)) throw new Error("Each file needs a simple input field name.");
  const hasPath = typeof f.path === "string" && !!f.path.trim();
  const hasUrl = typeof f.url === "string" && !!f.url.trim();
  if (hasPath === hasUrl) throw new Error("File input " + f.field + " needs exactly one of path or url.");
  if (hasUrl) {
    let url: URL;
    try { url = new URL(f.url as string); } catch { throw new Error("File input " + f.field + " has an invalid URL."); }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("File input " + f.field + " must be an HTTPS media URL without credentials.");
  }
  if (f.mimeType !== undefined && (typeof f.mimeType !== "string" || !(/^(video\/(mp4|quicktime|webm|x-matroska)|image\/(png|jpeg|webp))$/.test(f.mimeType)))) {
    throw new Error("File input " + f.field + " has an unsupported MIME type.");
  }
  return { field: f.field, ...(hasPath ? { path: (f.path as string).trim() } : { url: (f.url as string).trim() }), ...(typeof f.mimeType === "string" ? { mimeType: f.mimeType } : {}) };
}

export function falVideoTool(
  opts: FalVideoOptions,
  makeClient: (key: string) => QueueClient = (key) => createFalClient({ credentials: key, retry: { maxRetries: 0 } }),
): ToolHandler {
  return async (raw, ctx) => {
    const key = opts.keys.key();
    if (!key) return { output: "Error: fal is not set up. Add a fal API key in Settings → Providers & Models.", isError: true };
    let requestId: string | null = null;
    let model = "";
    // Set once fal accepts the job, so Apollo's usage ledger counts it even when it then fails. fal reports no tokens.
    let sentAt: string | null = null;
    const usage = (error: string | null) => (sentAt ? [{ model: `fal/${model}`, startedAt: sentAt, endedAt: new Date().toISOString(), error }] : undefined);
    let requestSignal: AbortSignal | null = null;
    try {
      const args = rec(raw) as Input;
      if (typeof args.model !== "string" || !args.model.trim() || args.model.length > MAX_MODEL_CHARS || !MODEL.test(args.model)) {
        throw new Error("model must be a fal endpoint ID such as alibaba/wan-3.0/reference-to-video.");
      }
      model = args.model;
      const input = rec(args.input);
      if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_PROMPT_INPUT_BYTES) throw new Error("input JSON exceeds 1 MiB.");
      if (args.files !== undefined && (!Array.isArray(args.files) || args.files.length > MAX_FILES)) {
        throw new Error("files must be an array of at most " + MAX_FILES + " source file or media URL entries.");
      }
      const files = Array.isArray(args.files) ? args.files.map(fileInput) : [];
      if (input.enable_safety_checker === false) throw new Error("enable_safety_checker must stay enabled for fal video jobs.");
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(opts.timeoutMs)]);
      requestSignal = signal;
      const client = makeClient(key);
      const prepared: Record<string, unknown> = { ...input };

      for (const f of files) {
        let url = f.url;
        if (f.path) {
          const read = await ctx.runner.readFile(f.path, { maxBytes: MAX_INPUT_BYTES, encoding: "base64" });
          if (read.truncated) throw new Error("Source file " + f.path + " exceeds the 64 MiB upload limit.");
          const bytes = Buffer.from(read.text, "base64");
          if (!bytes.length) throw new Error("Source file " + f.path + " is empty or could not be read.");
          const ext = /\.([A-Za-z0-9]+)$/.exec(f.path)?.[1]?.toLowerCase();
          const mimeType = f.mimeType ?? (ext ? MIME_BY_EXT[ext] : undefined);
          if (!mimeType) throw new Error("Cannot determine media type for " + f.path + "; provide mimeType explicitly.");
          const filename = f.path.split(/[\\/]/).pop()!.replace(/[^A-Za-z0-9._-]/g, "_");
          ctx.progress({ type: "text", text: "Uploading " + filename + " to fal storage…" });
          url = await client.storage.upload(new File([bytes], filename, { type: mimeType }), { lifecycle: { expiresIn: "1d" } });
        }
        if (typeof url !== "string") throw new Error("File input " + f.field + " has no media URL.");
        const existing = prepared[f.field];
        // fal names a one-media field "<name>_url" (image_url) and a list "<name>_urls" (reference_image_urls).
        // A list sent to a one-URL field fails fal's input validation with HTTP 422.
        if (/_url$/.test(f.field)) {
          if (existing !== undefined) throw new Error("Input field " + f.field + " takes one URL; give it once, in input or as a single file.");
          prepared[f.field] = url;
        } else if (existing === undefined) prepared[f.field] = [url];
        else if (Array.isArray(existing) && existing.every((v) => typeof v === "string")) prepared[f.field] = [...existing, url];
        else throw new Error("Input field " + f.field + " must be omitted or an array of URLs when using files.");
      }

      ctx.progress({ type: "text", text: "Submitting " + model + " to fal…" });
      sentAt = new Date().toISOString();
      const submitted = await client.queue.submit(model, { input: prepared, abortSignal: signal, storageSettings: { expiresIn: "7d" } });
      requestId = submitted.request_id;
      ctx.progress({ type: "text", text: "fal accepted request " + requestId + "; waiting for the render…" });

      let previous = "";
      await client.queue.subscribeToStatus(model, {
        requestId,
        abortSignal: signal,
        pollInterval: 2000,
        logs: false,
        onQueueUpdate: (status) => {
          const label = status.status === "IN_QUEUE"
            ? "fal queue position " + status.queue_position
            : status.status === "IN_PROGRESS" ? "fal is rendering the video…" : "fal render finished; retrieving result details…";
          if (label !== previous) {
            previous = label;
            ctx.progress({ type: "text", text: label });
          }
        },
      });
      const result = await client.queue.result(model, { requestId, abortSignal: signal });
      const data = rec(result.data);
      const video = rec(data.video);
      const videoUrl = typeof video.url === "string" ? video.url : typeof data.video_url === "string" ? data.video_url : null;
      if (!videoUrl) {
        // Image and image-editing models return images[] (or one image) instead of a video
        const images = (Array.isArray(data.images) ? data.images : data.image !== undefined ? [data.image] : []).map(rec);
        const urls = images.map((image) => image.url);
        if (!urls.length || !urls.every((url): url is string => typeof url === "string" && url.startsWith("https://"))) {
          throw new Error("fal completed the job but returned no HTTPS video or image URL.");
        }
        return {
          output: [
            "fal image generation completed.",
            "model: " + model,
            "request_id: " + requestId,
            ...urls.map((url, index) => "image_url: " + url + (typeof images[index]!.content_type === "string" ? " (" + images[index]!.content_type + ")" : "")),
          ].join("\n"),
          usage: usage(null),
        };
      }
      if (!videoUrl.startsWith("https://")) throw new Error("fal completed the job but returned no HTTPS video URL.");
      return {
        output: [
          "fal video generation completed.",
          "model: " + model,
          "request_id: " + requestId,
          "video_url: " + videoUrl,
          typeof video.content_type === "string" ? "mime_type: " + video.content_type : null,
          typeof video.file_name === "string" ? "file_name: " + video.file_name : null,
          typeof video.file_size === "number" ? "bytes: " + video.file_size : null,
        ].filter(Boolean).join("\n"),
        usage: usage(null),
      };
    } catch (error) {
      const status = (error as { status?: unknown })?.status;
      if (status === 401 || status === 403) opts.keys.refuse(key);
      if (requestId && (ctx.signal.aborted || requestSignal?.aborted || (error as Error)?.name === "AbortError" || (error as Error)?.name === "TimeoutError")) {
        try {
          const client = makeClient(key);
          await client.queue.cancel(model, { requestId, abortSignal: AbortSignal.timeout(5_000) });
        } catch { /* Preserve the cancellation/timeout result; fal may already be processing. */ }
      }
      const prefix = requestId ? "fal request " + requestId + " did not finish: " : "fal video request failed: ";
      const text = errorText(error, key);
      const used = usage(text.slice(0, 500));
      return { output: "Error: " + prefix + text, isError: true, ...(used ? { usage: used } : {}) };
    }
  };
}
