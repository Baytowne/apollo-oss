import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyStore } from "../credentials.js";
import { falVideoTool } from "../video.js";
import type { ToolContext, ToolResult } from "@apollo/plugin-sdk";

const KEY = "a".repeat(48);
const MODEL = "alibaba/wan-3.0/reference-to-video";
const options = (key: string | undefined) => {
  const keys = new KeyStore("unused", key, "fal");
  return { keys, timeoutMs: 20_000 };
};
function context(over: Partial<ToolContext> = {}) {
  const progress: string[] = [];
  const ctx = {
    threadId: "t", toolCallId: "c", projectRoot: "D:/Project", signal: new AbortController().signal,
    progress: (x: { text?: string }) => { if (x.text) progress.push(x.text); },
    runner: {
      readFile: async (path: string) => {
        assert.equal(path, "D:/Project/source.mp4");
        return { text: Buffer.from("source-video").toString("base64"), truncated: false };
      },
    },
    ...over,
  } as unknown as ToolContext;
  return { ctx, progress };
}
function fakeClient() {
  const uploaded: { name: string; mime: string; bytes: string }[] = [];
  const submitted: { model: string; input: Record<string, unknown> }[] = [];
  const progressStatuses: string[] = [];
  const client = {
    storage: { upload: async (file: Blob) => {
      const f = file as File;
      uploaded.push({ name: f.name, mime: f.type, bytes: Buffer.from(await f.arrayBuffer()).toString() });
      return "https://v3b.fal.media/files/video.mp4";
    } },
    queue: {
      submit: async (model: string, args: { input: Record<string, unknown> }) => {
        submitted.push({ model, input: args.input });
        return { request_id: "req-123", status: "IN_QUEUE", queue_position: 1, response_url: "", status_url: "", cancel_url: "" };
      },
      subscribeToStatus: async (_model: string, args: { onQueueUpdate?: (x: unknown) => void }) => {
        args.onQueueUpdate?.({ status: "IN_QUEUE", queue_position: 1 });
        args.onQueueUpdate?.({ status: "IN_PROGRESS", logs: [] });
        args.onQueueUpdate?.({ status: "COMPLETED", logs: [] });
        return { status: "COMPLETED", request_id: "req-123", response_url: "", status_url: "", cancel_url: "", logs: [] };
      },
      result: async () => ({ requestId: "req-123", data: { video: { url: "https://v3.fal.media/files/generated.mp4", content_type: "video/mp4", file_name: "generated.mp4", file_size: 12345 } } }),
      cancel: async () => {},
    },
  };
  return { client, uploaded, submitted, progressStatuses };
}

test("uploads a source through the selected connection runner, queues fal video, streams real progress and returns its URL", async () => {
  const { ctx, progress } = context();
  const f = fakeClient();
  const result = await falVideoTool(options(KEY), () => f.client as never)({
    model: MODEL,
    input: { prompt: "Replace the main performer", duration: 12, resolution: "720p", aspect_ratio: "9:16" },
    files: [{ field: "reference_video_urls", path: "D:/Project/source.mp4" }, { field: "reference_image_urls", url: "https://example.test/mikal.png" }],
  }, ctx);
  assert.equal(result.isError, undefined, result.output);
  assert.deepEqual(f.uploaded, [{ name: "source.mp4", mime: "video/mp4", bytes: "source-video" }]);
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0]!.model, MODEL);
  assert.deepEqual(f.submitted[0]!.input, {
    prompt: "Replace the main performer", duration: 12, resolution: "720p", aspect_ratio: "9:16",
    reference_video_urls: ["https://v3b.fal.media/files/video.mp4"],
    reference_image_urls: ["https://example.test/mikal.png"],
  });
  assert.match(result.output, /request_id: req-123/);
  assert.match(result.output, /video_url: https:\/\/v3\.fal\.media\/files\/generated\.mp4/);
  assert.equal(progress[0], "Uploading source.mp4 to fal storage…");
  assert.ok(progress.includes("fal is rendering the video…"));
});

test("uses provided HTTPS media URLs without uploading and appends to existing URL arrays", async () => {
  const { ctx } = context();
  const f = fakeClient();
  const result = await falVideoTool(options(KEY), () => f.client as never)({
    model: MODEL, input: { prompt: "test", reference_video_urls: ["https://source.test/clip.mp4"] },
    files: [{ field: "reference_video_urls", url: "https://source.test/other.mp4" }],
  }, ctx);
  assert.equal(result.isError, undefined, result.output);
  assert.deepEqual(f.uploaded, []);
  assert.deepEqual(f.submitted[0]!.input.reference_video_urls, ["https://source.test/clip.mp4", "https://source.test/other.mp4"]);
});

test("fails before network calls for missing key, invalid model, malformed local file or unsafe URL", async () => {
  let calls = 0;
  const client = () => { calls++; return fakeClient().client as never; };
  const { ctx } = context();
  const missing = await falVideoTool(options(undefined), client)({ model: MODEL, input: {}, files: [] }, ctx);
  assert.match(missing.output, /fal is not set up/);
  assert.equal(calls, 0);
  const invalidModel = await falVideoTool(options(KEY), client)({ model: "../admin", input: {}, files: [{ field: "videos", url: "https://x.test/a.mp4" }] }, ctx);
  assert.match(invalidModel.output, /model must be a fal endpoint ID/);
  const unsafe = await falVideoTool(options(KEY), client)({ model: MODEL, input: {}, files: [{ field: "videos", url: "http:\/\/127.0.0.1\/secret" }] }, ctx);
  assert.match(unsafe.output, /HTTPS media URL/);
  assert.equal(calls, 0);
});

test("redacts fal credentials from provider errors and marks a refused key", async () => {
  const o = options(KEY);
  const client = {
    storage: { upload: async () => { throw Object.assign(new Error("credential " + KEY), { status: 401 }); } },
    queue: { submit: async () => assert.fail("must not submit"), subscribeToStatus: async () => assert.fail("must not poll"), result: async () => assert.fail("must not retrieve"), cancel: async () => {} },
  };
  const { ctx } = context();
  const result = await falVideoTool(o, () => client as never)({
    model: MODEL, input: {}, files: [{ field: "video", path: "D:/Project/source.mp4" }],
  }, ctx);
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.output, new RegExp(KEY));
  assert.equal(o.keys.state().phase, "needs_reauth");
});

test("a file for a one-media *_url field is sent as a single URL, and image results return their URLs", async () => {
  const { ctx } = context();
  const f = fakeClient();
  f.client.queue.result = async () => ({ requestId: "req-123", data: { images: [{ url: "https://v3.fal.media/files/painted.png", content_type: "image/png" }] } }) as never;
  const result = await falVideoTool(options(KEY), () => f.client as never)({
    model: "fal-ai/flux-pro/kontext", input: { prompt: "repaint" },
    files: [{ field: "image_url", url: "https://source.test/shot.png" }],
  }, ctx);
  assert.equal(result.isError, undefined, result.output);
  assert.equal(f.submitted[0]!.input.image_url, "https://source.test/shot.png");
  assert.match(result.output, /fal image generation completed/);
  assert.match(result.output, /image_url: https:\/\/v3\.fal\.media\/files\/painted\.png \(image\/png\)/);
  const twice = await falVideoTool(options(KEY), () => fakeClient().client as never)({
    model: "fal-ai/flux-pro/kontext", input: { image_url: "https://source.test/a.png" },
    files: [{ field: "image_url", url: "https://source.test/b.png" }],
  }, ctx);
  assert.equal(twice.isError, true);
  assert.match(twice.output, /takes one URL/);
});

test("shows fal's validation details when it rejects a job", async () => {
  const f = fakeClient();
  f.client.queue.result = async () => { throw Object.assign(new Error("Unprocessable Entity"), { status: 422, body: { detail: [{ loc: ["body", "image_url"], msg: "Input should be a valid string" }] } }); };
  const { ctx } = context();
  const result = await falVideoTool(options(KEY), () => f.client as never)({ model: MODEL, input: { prompt: "x" } }, ctx);
  assert.equal(result.isError, true);
  assert.match(result.output, /fal HTTP 422: Unprocessable Entity: .*Input should be a valid string/);
});

test("rejects unexpected result URLs rather than returning untrusted media links", async () => {
  const f = fakeClient();
  f.client.queue.result = async () => ({ requestId: "req-123", data: { video: { url: "http://evil.test/output.mp4" } } }) as never;
  const { ctx } = context();
  const result = await falVideoTool(options(KEY), () => f.client as never)({
    model: MODEL, input: {}, files: [{ field: "video", url: "https://source.test/input.mp4" }],
  }, ctx);
  assert.equal(result.isError, true);
  assert.match(result.output, /no HTTPS video URL/);
});

test("a video job fal accepted is reported for Apollo's usage ledger, finished or not; one never sent is not", async () => {
  const { ctx } = context();
  const f = fakeClient();
  const done = await falVideoTool(options(KEY), () => f.client as never)({ model: MODEL, input: { prompt: "x" } }, ctx);
  assert.equal(done.usage?.length, 1);
  assert.deepEqual([done.usage![0]!.model, done.usage![0]!.error], [`fal/${MODEL}`, null]);
  const broken = fakeClient();
  broken.client.queue.result = async () => { throw new Error("render failed"); };
  const failed = await falVideoTool(options(KEY), () => broken.client as never)({ model: MODEL, input: { prompt: "x" } }, ctx);
  assert.equal(failed.isError, true);
  assert.match(failed.usage?.[0]?.error ?? "", /render failed/);
  const invalid = await falVideoTool(options(KEY), () => f.client as never)({ model: "not a model", input: {} }, ctx);
  assert.equal(invalid.usage, undefined);
});
