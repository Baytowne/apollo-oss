import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecOptions, ExecResult, PluginHandle, Provider, ProviderEvent, ProviderMessage, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { AttachmentInfo, Item, JsonRpcResponse, ModelInfo } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent, attachmentTokens, toProviderMessages } from "../agent.js";
import { AttachmentStore, MAX_VIDEO_BYTES, UPLOAD_CHUNK_BYTES, UPLOAD_IDLE_MS, videoMagic } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { imageSize, withImageLimits } from "../image-limits.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { createLocalRunner } from "../runner-local.js";
import { Store } from "../store.js";
import { analyzeVideo, checkClientFrames, findTool, frameTimes, placedName, placementBase, placeVideo, type VideoPlacement } from "../video.js";
import { MAX_INLINE_VIDEO_BYTES, payloadTooLarge, withVideoInput } from "../video-input.js";

const FFMPEG = findTool("ffmpeg");
const FFPROBE = findTool("ffprobe");
const NO_FFMPEG = !FFMPEG || !FFPROBE ? "ffmpeg/ffprobe not installed on this machine" : false;

/** The smallest bytes that pass each signature check (an ISO-BMFF ftyp box; the EBML magic). */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(300, 7)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(100, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("frame")]);
const b64 = (b: Buffer) => b.toString("base64");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function withHome<T>(fn: (home: string, store: AttachmentStore) => Promise<T> | T): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "apollo-video-"));
  const store = new AttachmentStore(home);
  return Promise.resolve()
    .then(() => fn(home, store))
    .finally(() => {
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
}
const uploads = (home: string) => readdirSync(join(home, "blobs")).filter((n) => n.startsWith(".upload-"));

function uploadAll(store: AttachmentStore, name: string, mime: string, bytes: Buffer, step = 64 * 1024): Promise<AttachmentInfo> {
  const { uploadId } = store.begin(name, mime, bytes.length);
  for (let off = 0; off < bytes.length; off += step) store.chunk(uploadId, off, b64(bytes.subarray(off, off + step)));
  return store.finish(uploadId);
}

/** A clip generated with ffmpeg in `dir`. */
function clip(dir: string, name: string, args: string[]): Buffer {
  const out = join(dir, name);
  execFileSync(FFMPEG!, ["-v", "error", "-y", "-f", "lavfi", ...args, out]);
  return readFileSync(out);
}

test("video signatures: ISO-BMFF box types for MP4/MOV, the EBML magic for WebM", () => {
  const boxed = (type: string) => Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from(type), Buffer.alloc(8)]);
  assert.equal(videoMagic("video/mp4", boxed("ftyp")), true);
  assert.equal(videoMagic("video/mp4", boxed("moov")), false, "an mp4 opens with ftyp");
  for (const t of ["ftyp", "moov", "mdat", "wide", "free", "skip"]) assert.equal(videoMagic("video/quicktime", boxed(t)), true, t);
  assert.equal(videoMagic("video/quicktime", boxed("abcd")), false);
  assert.equal(videoMagic("video/webm", WEBM), true);
  assert.equal(videoMagic("video/webm", MP4), false);
  assert.equal(videoMagic("video/mp4", Buffer.from("ftyp")), false, "too short");
  assert.equal(videoMagic("image/png", MP4), false, "not a video type");
});

test("chunked upload: in order to the same id scheme as put, ranged reads, and read() refuses the video", () =>
  withHome(async (home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(200_000, 3)]);
    const info = await uploadAll(store, "clip.mp4", "VIDEO/MP4", bytes);
    assert.deepEqual(info, { id: sha(`${sha(bytes)}\0video/mp4\0clip.mp4`), name: "clip.mp4", mimeType: "video/mp4", size: bytes.length });
    assert.equal(readFileSync(join(home, "blobs", sha(bytes))).equals(bytes), true);
    assert.deepEqual(uploads(home), [], "no temp file left");
    assert.deepEqual(store.info(info.id), info);
    assert.deepEqual(store.readRange(info.id, 10, 20), bytes.subarray(10, 30));
    assert.deepEqual(store.readRange(info.id, bytes.length - 5, 1000), bytes.subarray(bytes.length - 5));
    assert.throws(() => store.readRange(info.id, bytes.length, 1), /outside/);
    assert.throws(() => store.readRange(info.id, 0, UPLOAD_CHUNK_BYTES + 1), /length/);
    assert.throws(() => store.read(info.id), /is a video; read it in chunks/);
    assert.throws(() => store.get(info.id), /is a video/);
    assert.equal(store.blobFile(info.id).path, join(home, "blobs", sha(bytes)));
    // The same bytes again dedupe onto the blob; a second name gets its own id.
    assert.deepEqual(await uploadAll(store, "clip.mp4", "video/mp4", bytes, 50_000), info);
    assert.notEqual((await uploadAll(store, "other.mp4", "video/mp4", bytes)).id, info.id);
    assert.equal(readdirSync(join(home, "blobs")).filter((n) => /^[0-9a-f]{64}$/.test(n)).length, 1);
    // A reopened store reads it without treating the large size as corrupt.
    const again = new AttachmentStore(home);
    try {
      assert.deepEqual(again.info(info.id), info);
    } finally {
      again.close();
    }
  }));

test("chunked upload refusals: types, sizes, order, signature, abort and expiry delete the temp file", () =>
  withHome(async (home, store) => {
    assert.throws(() => store.begin("x.mp4", "image/png", 10), /chunked upload takes/);
    assert.throws(() => store.begin("../x.mp4", "video/mp4", 10), /name/);
    assert.throws(() => store.begin("x.mp4", "video/mp4", 0), /positive/);
    assert.throws(() => store.begin("x.mp4", "video/mp4", MAX_VIDEO_BYTES + 1), /512 MB/);
    assert.throws(() => store.put("x.mp4", "video/mp4", b64(MP4)), /upload in chunks/);

    const order = store.begin("x.mp4", "video/mp4", MP4.length);
    assert.throws(() => store.chunk(order.uploadId, 10, b64(MP4.subarray(10))), /out of order: expected offset 0/);
    store.chunk(order.uploadId, 0, b64(MP4.subarray(0, 100)));
    assert.throws(() => store.chunk(order.uploadId, 0, b64(MP4.subarray(0, 100))), /expected offset 100/);
    await assert.rejects(store.finish(order.uploadId), /incomplete: 100 of/);
    assert.throws(() => store.chunk(order.uploadId, 100, "@@@@"), /strict base64/);
    assert.throws(() => store.chunk(order.uploadId, 100, b64(Buffer.alloc(UPLOAD_CHUNK_BYTES + 1))), /exceeds/);
    assert.throws(() => store.chunk(order.uploadId, 100, b64(Buffer.alloc(MP4.length))), /declared size/);
    assert.throws(() => store.chunk(order.uploadId, 100, b64(Buffer.alloc(1))), /not found/, "an overrun aborts the upload");

    const spoof = store.begin("x.mp4", "video/mp4", 64);
    assert.throws(() => store.chunk(spoof.uploadId, 0, b64(Buffer.alloc(64, 0x41))), /does not match video\/mp4/);
    await assert.rejects(store.finish(spoof.uploadId), /not found/);
    // A file shorter than the head check is still checked at finish.
    const tiny = store.begin("x.webm", "video/webm", 4);
    store.chunk(tiny.uploadId, 0, b64(Buffer.from("abcd")));
    await assert.rejects(store.finish(tiny.uploadId), /does not match video\/webm/);

    const aborted = store.begin("x.mp4", "video/mp4", MP4.length);
    store.chunk(aborted.uploadId, 0, b64(MP4.subarray(0, 50)));
    assert.equal(uploads(home).length, 1);
    assert.deepEqual(store.abort(aborted.uploadId), { aborted: true });
    assert.deepEqual(store.abort(aborted.uploadId), { aborted: false });
    assert.deepEqual(store.abort(42), { aborted: false });

    const idle = store.begin("x.mp4", "video/mp4", MP4.length);
    store.chunk(idle.uploadId, 0, b64(MP4.subarray(0, 50)));
    store.sweep(Date.now() + UPLOAD_IDLE_MS - 1000);
    store.chunk(idle.uploadId, 50, b64(MP4.subarray(50, 60)));
    store.sweep(Date.now() + UPLOAD_IDLE_MS + 1);
    assert.throws(() => store.chunk(idle.uploadId, 60, b64(MP4.subarray(60))), /expired/);
    assert.deepEqual(uploads(home), [], "every refused, aborted or expired upload left nothing behind");

    // A temp file from an earlier core process is removed at start.
    writeFileSync(join(home, "blobs", ".upload-stale"), "x");
    new AttachmentStore(home).close();
    assert.deepEqual(uploads(home), []);
  }));

test("a failed chunk write aborts the upload, so a retried chunk cannot land at the wrong place; finish checks the size on disk", () =>
  withHome(async (home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(300_000, 6)]);
    const step = 100_000;
    const internal = (id: string) => (store as unknown as { uploads: Map<string, { fd: number; tmp: string }> }).uploads.get(id)!;
    const failing = store.begin("clip.mp4", "video/mp4", bytes.length);
    store.chunk(failing.uploadId, 0, b64(bytes.subarray(0, step)));
    // The write fails (here: its file descriptor is gone, as after a disk error) ...
    closeSync(internal(failing.uploadId).fd);
    assert.throws(() => store.chunk(failing.uploadId, step, b64(bytes.subarray(step, 2 * step))), /could not write the upload \(EBADF\); it was aborted/);
    assert.deepEqual(uploads(home), [], "the partial file is deleted at once");
    // ... and the client's retry of the same chunk is refused instead of appending after half-written bytes.
    assert.throws(() => store.chunk(failing.uploadId, step, b64(bytes.subarray(step, 2 * step))), /upload not found/);
    await assert.rejects(store.finish(failing.uploadId), /upload not found/);
    // Starting over stores exactly the original bytes.
    const info = await uploadAll(store, "clip.mp4", "video/mp4", bytes, step);
    assert.equal(readFileSync(store.blobFile(info.id).path).equals(bytes), true);
    assert.equal(store.blobFile(info.id).sha256, sha(bytes));

    // A file whose size on disk differs from what was received (bytes written behind the upload's back) is refused.
    const grown = store.begin("grown.mp4", "video/mp4", MP4.length);
    store.chunk(grown.uploadId, 0, b64(MP4));
    appendFileSync(internal(grown.uploadId).tmp, "extra");
    await assert.rejects(store.finish(grown.uploadId), /upload file has \d+ bytes, expected \d+; it was aborted/);
    assert.deepEqual(uploads(home), []);
    // Positioned writes: a chunk lands at its own offset whatever the descriptor's position (a write at the current
    // position, as a half-done earlier write would leave it, would otherwise shift every later chunk).
    const placedUp = store.begin("pos.mp4", "video/mp4", bytes.length);
    store.chunk(placedUp.uploadId, 0, b64(bytes.subarray(0, step)));
    writeSync(internal(placedUp.uploadId).fd, Buffer.from("junk"));
    writeSync(internal(placedUp.uploadId).fd, bytes.subarray(0, 4), 0, 4, 0);
    for (let off = step; off < bytes.length; off += step) store.chunk(placedUp.uploadId, off, b64(bytes.subarray(off, off + step)));
    const pos = await store.finish(placedUp.uploadId);
    assert.equal(readFileSync(store.blobFile(pos.id).path).equals(bytes), true);
  }));

test("re-uploading a stored video reuses the blob after an async check; a damaged blob is replaced", () =>
  withHome(async (home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(2 * 1024 * 1024 + 7, 8)]);
    const info = await uploadAll(store, "clip.mp4", "video/mp4", bytes, UPLOAD_CHUNK_BYTES);
    const blob = join(home, "blobs", sha(bytes));
    writeFileSync(blob, Buffer.alloc(bytes.length, 0));
    assert.deepEqual(await uploadAll(store, "clip.mp4", "video/mp4", bytes, UPLOAD_CHUNK_BYTES), info);
    assert.equal(readFileSync(blob).equals(bytes), true, "the damaged blob was rewritten from the new upload");
  }));

test("frame times: one per second, 1 to 8, at the middle of equal slices", () => {
  assert.deepEqual(frameTimes(6), [0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
  assert.deepEqual(frameTimes(0.3), [0.2]);
  assert.deepEqual(frameTimes(null), [0]);
  assert.deepEqual(frameTimes(80), [5, 15, 25, 35, 45, 55, 65, 75]);
});

test("analysis of generated clips: frame count, times and sizes; a big one scales to 768 px", { skip: NO_FFMPEG }, () =>
  withHome(async (home, store) => {
    const mp4 = clip(home, "clip.mp4", ["-i", "testsrc=duration=6:size=640x360:rate=25", "-pix_fmt", "yuv420p"]);
    const info = await uploadAll(store, "clip.mp4", "video/mp4", mp4);
    const v = await analyzeVideo(store, info);
    assert.equal(v.note, undefined, v.note);
    assert.equal(v.durationSeconds, 6);
    assert.deepEqual([v.width, v.height, v.codec], [640, 360, "h264"]);
    assert.deepEqual(v.frames.map((f) => f.atSeconds), [0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
    for (const f of v.frames) {
      const frame = store.read(f.attachmentId);
      assert.equal(frame.info.mimeType, "image/jpeg");
      assert.deepEqual(imageSize(frame.bytes), { width: 640, height: 360 });
    }
    assert.deepEqual(store.videoInfo(info.id), v, "saved once as the video's record");

    const webm = clip(home, "big.webm", ["-i", "testsrc=duration=2:size=1920x1080:rate=25"]);
    const big = await analyzeVideo(store, await uploadAll(store, "big.webm", "video/webm", webm, UPLOAD_CHUNK_BYTES));
    assert.deepEqual(big.frames.map((f) => f.atSeconds), [0.5, 1.5]);
    assert.deepEqual(imageSize(store.read(big.frames[0]!.attachmentId).bytes), { width: 768, height: 432 });

    // A tight limit stops between frames and says so; the upload stands.
    const slow = await analyzeVideo(store, await uploadAll(store, "slow.mp4", "video/mp4", mp4), { timeoutMs: 1 });
    assert.ok(slow.note, "a note says why frames are missing");
  }));

test("analysis without ffmpeg, a broken file, and frames the client took itself", () =>
  withHome(async (_home, store) => {
    const info = await uploadAll(store, "fake.mp4", "video/mp4", MP4);
    const none = await analyzeVideo(store, info, { tools: { ffmpeg: null, ffprobe: null } });
    assert.deepEqual(none.frames, []);
    assert.match(none.note ?? "", /ffmpeg is not installed on the Apollo computer/);
    if (!NO_FFMPEG) {
      const broken = await analyzeVideo(store, await uploadAll(store, "broken.mp4", "video/mp4", MP4));
      assert.match(broken.note ?? "", /video analysis failed/);
      assert.ok(!broken.note!.includes(store.dir) && !broken.note!.includes(sha(MP4)), `no core blob path in the note the model reads: ${broken.note}`);
    }
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    const text = store.put("t.txt", "text/plain", b64(Buffer.from("x")));
    assert.match(String(checkClientFrames(store, { frames: [{ attachmentId: text.id, atSeconds: 1 }] })), /JPEG, PNG or WebP/);
    assert.match(String(checkClientFrames(store, { frames: [{ attachmentId: frame.id, atSeconds: -1 }] })), /non-negative/);
    assert.match(String(checkClientFrames(store, { frames: Array(9).fill({ attachmentId: frame.id, atSeconds: 1 }) })), /at most 8/);
    assert.match(String(checkClientFrames(store, { frames: [{ attachmentId: "0".repeat(64), atSeconds: 1 }] })), /not found/);
    const client = checkClientFrames(store, { frames: [{ attachmentId: frame.id, atSeconds: 2.04 }, { attachmentId: frame.id, atSeconds: 0.5 }], durationSeconds: 3, width: 320, height: 240 });
    assert.ok(typeof client !== "string");
    const other = await uploadAll(store, "phone.mp4", "video/mp4", Buffer.concat([MP4, Buffer.from("x")]));
    const v = await analyzeVideo(store, other, { client, tools: { ffmpeg: null, ffprobe: null } });
    assert.deepEqual(v, { durationSeconds: 3, width: 320, height: 240, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 0.5 }, { attachmentId: frame.id, atSeconds: 2 }] });
  }));

const userItem = (attachments: AttachmentInfo[], text = "make a gif"): Item =>
  ({ id: "u1", threadId: "t", turnId: "turn", kind: "user_message", text, attachments, createdAt: "2026-11-20T00:00:00Z", status: "completed" }) as unknown as Item;

test("model input: the tag names facts, frame times and the copied path; frames ride as the fallback", () =>
  withHome(async (_home, store) => {
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    const info = await uploadAll(store, "clip.mp4", "video/mp4", MP4);
    store.setVideoInfo(info.id, { durationSeconds: 6, width: 640, height: 360, codec: "h264", frames: [{ attachmentId: frame.id, atSeconds: 0.5 }, { attachmentId: frame.id, atSeconds: 1.5 }] });
    const placed = new Map<string, VideoPlacement>([[info.id, { path: "/tmp/apollo-attachments/t/clip.mp4" }]]);
    const [msg] = toProviderMessages([userItem([info])], store, null, ["bash"], [], placed) as [ProviderMessage];
    assert.match(msg.content, /<attachment name="clip.mp4" mimeType="video\/mp4" bytes="\d+" duration="6.0s" size="640x360" codec="h264" frames="0.5s, 1.5s" path="\/tmp\/apollo-attachments\/t\/clip.mp4" \/>/);
    assert.match(msg.content, /run ffmpeg with your tools on the original at path on your computer\./);
    assert.doesNotMatch(msg.content, /view_video/, "view_video is not offered");
    const [both] = toProviderMessages([userItem([info])], store, null, ["command_start", "view_video"], [], placed) as [ProviderMessage];
    assert.match(both.content, /run ffmpeg with your tools on the original at path on your computer, or view_video on it for more frames\./);
    // view_video alone: the path, for view_video, and no ffmpeg sentence.
    const [viewOnly] = toProviderMessages([userItem([info])], store, null, ["view_video"], [], placed) as [ProviderMessage];
    assert.match(viewOnly.content, /path="\/tmp\/apollo-attachments\/t\/clip.mp4" \/>\nThis is a video\. For more or sharper frames, call view_video on the original at path/);
    assert.doesNotMatch(viewOnly.content, /ffmpeg/);
    // No tool that can open the file: no path at all, no ffmpeg sentence, and the frames are all there is.
    const [noTools] = toProviderMessages([userItem([info])], store, null, ["read_file", "grep"], [], placed) as [ProviderMessage];
    assert.doesNotMatch(noTools.content, /path=|path_unavailable=|ffmpeg|view_video/);
    assert.match(noTools.content, /frames="0.5s, 1.5s" \/>\nThis is a video\. No tool offered this turn can open the original file\./);
    assert.match(noTools.videos![0]!.fallback!.note, /are still frames taken at the times in frames, not the video itself, and they are all you have of it\./);
    assert.doesNotMatch(msg.videos![0]!.fallback!.note, /all you have/);
    assert.equal(msg.images, undefined, "frames are resolved per request by the video wrapper");
    assert.equal(msg.videos?.length, 1);
    const v = msg.videos![0]!;
    assert.equal(v.path, store.blobFile(info.id).path);
    assert.deepEqual(v.fallback?.images, [{ mimeType: "image/jpeg", dataBase64: b64(JPEG) }, { mimeType: "image/jpeg", dataBase64: b64(JPEG) }]);
    assert.match(v.fallback?.note ?? "", /2 images attached for it are still frames/);

    // Not analysed and not copied: both say so.
    const bare = await uploadAll(store, "bare.webm", "video/webm", WEBM);
    store.setVideoInfo(bare.id, { durationSeconds: null, width: null, height: null, codec: null, frames: [], note: "ffmpeg is not installed on the Apollo computer, so no frames were extracted" });
    const [none] = toProviderMessages([userItem([bare])], store, null, ["bash"], [], new Map([[bare.id, { error: "could not copy the video to this chat's computer: disk full" }]])) as [ProviderMessage];
    assert.match(none.content, /frames="ffmpeg is not installed on the Apollo computer, so no frames were extracted" path_unavailable="could not copy the video to this chat's computer: disk full"/);
    assert.match(none.content, /The original is not on your computer, so your tools cannot open it/);
    assert.match(none.videos![0]!.fallback!.note, /No still frames could be attached/);
    const [unplaced] = toProviderMessages([userItem([bare])], store, null, ["bash"]) as [ProviderMessage];
    assert.match(unplaced.content, /path_unavailable="the video has not been copied to this chat's computer yet"/);
  }));

test("token estimate: frames for a model without video input, about 300 tokens a second for one with it", () =>
  withHome(async (_home, store) => {
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    const long = await uploadAll(store, "long.mp4", "video/mp4", MP4);
    store.setVideoInfo(long.id, { durationSeconds: 60, width: 2, height: 2, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 1 }, { attachmentId: frame.id, atSeconds: 2 }] });
    const short = await uploadAll(store, "short.mp4", "video/mp4", Buffer.concat([MP4, Buffer.from("s")]));
    store.setVideoInfo(short.id, { durationSeconds: 5, width: 2, height: 2, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 1 }, { attachmentId: frame.id, atSeconds: 2 }] });
    const tag = 150;
    assert.equal(attachmentTokens([userItem([long])], store), 2 * 1500 + tag, "frames x IMAGE_TOKENS");
    assert.equal(attachmentTokens([userItem([long])], store, true), 60 * 300 + tag, "native: duration x 300");
    assert.equal(attachmentTokens([userItem([short])], store, true), 2 * 1500 + tag, "never less than the frames");
    const unknown = await uploadAll(store, "unknown.mp4", "video/mp4", Buffer.concat([MP4, Buffer.from("u")]));
    assert.equal(attachmentTokens([userItem([unknown])], store, true), 8 * 1500 + tag, "no facts: the most frames");
    // Too large to go inline: it goes as frames, so it is counted as frames.
    const huge = { ...long, size: MAX_INLINE_VIDEO_BYTES + 1 };
    assert.equal(attachmentTokens([userItem([huge])], store, true), 2 * 1500 + tag);
  }));

function fakeProvider(models: ModelInfo[], requests: ProviderRequest[], first?: ProviderEvent): Provider {
  let n = 0;
  return {
    listModels: async () => models,
    async *stream(req) {
      requests.push(req);
      if (first && n++ === 0) return yield first;
      yield { type: "text", text: "ok" };
      yield { type: "done", finishReason: "stop", usage: null };
    },
  };
}

test("video wrapper: frames for a model without video input, the bytes for one with it, within the inline budget", () =>
  withHome(async (home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(1000, 9)]);
    const info = await uploadAll(store, "clip.mp4", "video/mp4", bytes);
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    store.setVideoInfo(info.id, { durationSeconds: 1, width: 2, height: 2, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 0.5 }] });
    const messages = toProviderMessages([userItem([info])], store);
    const models: ModelInfo[] = [{ id: "p/plain", provider: "p", contextWindow: null, inputModalities: ["text", "image"] }, { id: "p/vid", provider: "p", contextWindow: null, inputModalities: ["text", "image", "video"] }];
    const run = async (p: Provider, model: string) => {
      for await (const _ of p.stream({ model, messages, tools: [] }));
    };

    const plain: ProviderRequest[] = [];
    await run(withVideoInput(fakeProvider(models, plain)), "p/plain");
    const sent = plain[0]!.messages[0]!;
    assert.equal(sent.videos, undefined, "a model without video input never sees videos");
    assert.deepEqual(sent.images, [{ mimeType: "image/jpeg", dataBase64: b64(JPEG) }]);
    assert.match(sent.content, /1 image attached for it is a still frame/);

    const vid: ProviderRequest[] = [];
    await run(withVideoInput(fakeProvider(models, vid)), "p/vid");
    const native = vid[0]!.messages[0]!;
    assert.deepEqual(native.videos, [{ mimeType: "video/mp4", bytes: bytes.length, dataBase64: b64(bytes) }], "bytes only: no core path or fallback reaches the provider");
    assert.equal(native.images, undefined);
    assert.match(native.content, /The video itself is attached/);

    const small: ProviderRequest[] = [];
    await run(withVideoInput(fakeProvider(models, small), { maxBytes: 100 }), "p/vid");
    assert.equal(small[0]!.messages[0]!.videos, undefined);
    assert.match(small[0]!.messages[0]!.content, /over the 0.0 MB this model takes inline in one request, so it went as frames/);

    // A precise rejection before any output replays once with frames, and that model then gets frames.
    const rejected: ProviderRequest[] = [];
    const wrapped = withVideoInput(fakeProvider(models, rejected, { type: "error", message: "no video", retryable: false, code: "video_input_unsupported" }));
    await run(wrapped, "p/vid");
    assert.equal(rejected.length, 2);
    assert.ok(rejected[0]!.messages[0]!.videos);
    assert.equal(rejected[1]!.messages[0]!.videos, undefined);
    assert.equal(rejected[1]!.messages[0]!.images?.length, 1);
    await run(wrapped, "p/vid");
    assert.equal(rejected[2]!.messages[0]!.videos, undefined, "remembered for the model");
    void home;
  }));

test("inline budget: the request's other images and text count; a 13 MB video with two 3 MB PNGs goes as frames", () =>
  withHome(async (_home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(13 * 1024 * 1024 - MP4.length, 1)]);
    const info = await uploadAll(store, "big.mp4", "video/mp4", bytes, UPLOAD_CHUNK_BYTES);
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    store.setVideoInfo(info.id, { durationSeconds: 10, width: 2, height: 2, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 5 }] });
    const models: ModelInfo[] = [{ id: "p/vid", provider: "p", contextWindow: null, inputModalities: ["text", "image", "video"] }];
    const png = { mimeType: "image/png", dataBase64: b64(Buffer.alloc(3 * 1024 * 1024, 2)) };
    const send = async (messages: ProviderMessage[]) => {
      const requests: ProviderRequest[] = [];
      for await (const _ of withVideoInput(fakeProvider(models, requests)).stream({ model: "p/vid", messages, tools: [] }));
      return requests[0]!.messages.at(-1)!;
    };
    const alone = await send(toProviderMessages([userItem([info])], store));
    assert.equal(alone.videos?.length, 1, "13 MB alone fits the 14 MiB budget");
    const withPngs = toProviderMessages([userItem([info])], store);
    withPngs[0]!.images = [png, png];
    const framed = await send(withPngs);
    assert.equal(framed.videos, undefined, "13 MB + 6 MB of images is over the budget");
    assert.equal(framed.images?.length, 3, "the two PNGs and the video's frame");
    assert.match(framed.content, /It is 13.0 MB, and with the rest of this request \(text, images and other videos\) that is over the 14.0 MB this model takes inline in one request, so it went as frames\./);
    // Text counts as well.
    const long = toProviderMessages([userItem([info], "x".repeat(2 * 1024 * 1024))], store);
    assert.equal((await send(long)).videos, undefined);
  }));

test("a payload-too-large refusal before any output is replayed with frames, and the model still gets video next time", () =>
  withHome(async (_home, store) => {
    assert.equal(payloadTooLarge("Gem HTTP 413: Request Entity Too Large"), true);
    assert.equal(payloadTooLarge("x", 413), true);
    assert.equal(payloadTooLarge("Google HTTP 400: Request payload size exceeds the limit: 20971520 bytes."), true);
    assert.equal(payloadTooLarge("OpenRouter HTTP 400: The request is too large for this model"), true);
    assert.equal(payloadTooLarge("Google HTTP 400: Unsupported MIME type: video/webm"), false);
    assert.equal(payloadTooLarge("OpenRouter HTTP 500: request too large"), false, "only a 400 or 413");
    const info = await uploadAll(store, "clip.mp4", "video/mp4", Buffer.concat([MP4, Buffer.alloc(100, 1)]));
    const frame = store.put("f.jpg", "image/jpeg", b64(JPEG));
    store.setVideoInfo(info.id, { durationSeconds: 1, width: 2, height: 2, codec: null, frames: [{ attachmentId: frame.id, atSeconds: 0.5 }] });
    const models: ModelInfo[] = [{ id: "p/vid", provider: "p", contextWindow: null, inputModalities: ["text", "image", "video"] }];
    const messages = toProviderMessages([userItem([info])], store);
    for (const first of [
      { type: "error" as const, message: "Gem HTTP 413: Request Entity Too Large", retryable: false },
      { type: "error" as const, message: "Gem HTTP 400: Request payload size exceeds the limit: 20971520 bytes.", retryable: false, code: "video_input_unsupported" as const },
    ]) {
      const requests: ProviderRequest[] = [];
      const wrapped = withVideoInput(fakeProvider(models, requests, first));
      const events: ProviderEvent[] = [];
      for await (const e of wrapped.stream({ model: "p/vid", messages, tools: [] })) events.push(e);
      assert.equal(requests.length, 2, first.message);
      assert.ok(requests[0]!.messages[0]!.videos);
      assert.equal(requests[1]!.messages[0]!.videos, undefined);
      assert.equal(requests[1]!.messages[0]!.images?.length, 1);
      assert.ok(!events.some((e) => e.type === "error"), "the refusal never reaches the turn");
      for await (const _ of wrapped.stream({ model: "p/vid", messages, tools: [] }));
      assert.ok(requests[2]!.messages[0]!.videos, "too large is about that request, not the model: video again");
    }
  }));

test("image limits: an inline video over the request limit is left out with a note", async () => {
  const requests: ProviderRequest[] = [];
  const p = withImageLimits(fakeProvider([], requests), undefined, 10);
  const big = { mimeType: "video/mp4", bytes: 30, dataBase64: b64(Buffer.alloc(30)) };
  const ok = { mimeType: "video/mp4", bytes: 3, dataBase64: b64(Buffer.alloc(3)) };
  for await (const _ of p.stream({ model: "m", tools: [], messages: [{ role: "user", content: "x", videos: [big, ok] }] }));
  assert.deepEqual(requests[0]!.messages[0]!.videos, [ok]);
  assert.match(requests[0]!.messages[0]!.content, /A video of 0.0 MB was left out of this request/);
  assert.ok(MAX_INLINE_VIDEO_BYTES < 20 * 1024 * 1024);
});

/** A connection reached through a runner only: it keeps files in memory and plays the copy's shell steps itself. */
class FakeRunner implements Runner {
  files = new Map<string, Buffer>();
  writes = 0;
  execs: string[] = [];
  fail: RegExp | null = null;
  /** No SHA-256 tool on this connection. */
  noHash = false;
  async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
    this.execs.push(command);
    const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false });
    const bad = (stderr: string, exitCode = 1): ExecResult => ({ exitCode, stdout: "", stderr, truncated: false, timedOut: false });
    if (this.fail?.test(command)) return bad("No space left on device");
    const q = [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
    if (command.includes("for b in")) return ok("/tmp/fake/apollo-attachments");
    if (command.includes("mktemp")) {
      // d='<dir>'; ... mktemp '<dir>/.<name>.partial.XXXXXX' && mktemp '<dir>/.<name>.chunk.XXXXXX'
      const made = q.slice(1).map((t) => t.replace(/X{6}$/, randomBytes(3).toString("hex")));
      for (const m of made) this.files.set(m, Buffer.alloc(0));
      return ok(`${made.join("\n")}\n`);
    }
    if (command.includes("base64 -d")) {
      const [from, to] = q as [string, string];
      const piece = Buffer.from(this.files.get(from)!.toString("utf8"), "base64");
      this.files.set(to, Buffer.concat([this.files.get(to) ?? Buffer.alloc(0), piece]));
      return ok();
    }
    if (command.includes("sha256sum")) {
      const f = this.files.get(q[0]!);
      return this.noHash || !f ? bad("sha256sum: not found", 127) : ok(`${sha(f)}  ${q[0]}\n`);
    }
    if (command.startsWith("mv -f")) {
      const [from, to, chunk] = q as [string, string, string];
      this.files.set(to, this.files.get(from)!);
      this.files.delete(from);
      this.files.delete(chunk);
      return ok();
    }
    if (command.startsWith("rm -f")) {
      for (const p of q) this.files.delete(p);
      return ok();
    }
    return bad(`unexpected: ${command}`, 127);
  }
  async readFile(): Promise<{ text: string; truncated: boolean }> {
    throw new Error("not used");
  }
  async writeFile(path: string, text: string) {
    this.writes++;
    this.files.set(path, Buffer.from(text, "utf8"));
  }
  async stat(path: string) {
    const f = this.files.get(path);
    return f ? { kind: "file" as const, size: f.length } : null;
  }
  async listDir() {
    return [];
  }
  async home() {
    return "/home/u";
  }
}

test("copy to the chat's computer: in slices through the runner, under umask 077 with mktemp names, reused only by SHA-256; a failure is a note", () =>
  withHome(async (_home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(7 * 1024 * 1024 + 123, 5)]);
    const info = await uploadAll(store, "my clip (1).mp4", "video/mp4", bytes, UPLOAD_CHUNK_BYTES);
    const runner = new FakeRunner();
    const copies: string[] = [];
    const target = { runner, shell: "sh" as const, local: false, threadId: "thread-1", onCopy: (i: AttachmentInfo) => copies.push(i.name) };
    const placed = await placeVideo(store, info.id, target);
    const path = `/tmp/fake/apollo-attachments/thread-1/${placedName(info)}`;
    assert.deepEqual(placed, { path });
    assert.match(path, /\/[0-9a-f]{12}-my_clip_1_.mp4$/);
    assert.equal(runner.files.get(path)?.equals(bytes), true, "the bytes arrive intact");
    assert.equal(runner.writes, 3, "three 3 MiB slices");
    assert.deepEqual([...runner.files.keys()], [path], "no part or chunk files left");
    assert.deepEqual(copies, ["my clip (1).mp4"], "the caller hears of the copy before it starts");
    const made = runner.execs.find((c) => c.includes("mktemp"))!;
    assert.match(made, /^umask 077; d='\/tmp\/fake\/apollo-attachments\/thread-1'; mkdir -p "\$d" && \[ -d "\$d" \] && \[ ! -L "\$d" \] && \[ -O "\$d" \] && chmod 700 "\$d"/);
    const decodes = runner.execs.filter((c) => c.includes("base64 -d"));
    assert.equal(decodes.length, 3);
    for (const c of decodes) assert.match(c, /^umask 077; base64 -d < '\/tmp\/fake\/apollo-attachments\/thread-1\/\.[^']+\.chunk\.[0-9a-f]{6}' >> '\/tmp\/fake\/apollo-attachments\/thread-1\/\.[^']+\.partial\.[0-9a-f]{6}'$/);

    // The same file there: checked by its SHA-256 and kept.
    assert.deepEqual(await placeVideo(store, info.id, target), { path });
    assert.equal(runner.writes, 3, "the same contents already there: no second copy");
    assert.equal(copies.length, 1);
    // Same size, other contents: copied again.
    runner.files.set(path, Buffer.alloc(bytes.length, 0));
    assert.deepEqual(await placeVideo(store, info.id, target), { path });
    assert.equal(runner.writes, 6);
    assert.equal(runner.files.get(path)?.equals(bytes), true, "the mismatched copy was replaced");
    // A connection that cannot hash: a copy there cannot be trusted, so it is copied again (size still checked).
    runner.noHash = true;
    assert.deepEqual(await placeVideo(store, info.id, target), { path });
    assert.equal(runner.writes, 9);

    const broken = new FakeRunner();
    broken.fail = /base64 -d/;
    const failed = await placeVideo(store, info.id, { ...target, runner: broken });
    assert.match("error" in failed ? failed.error : "", /could not copy the video to this chat's computer: No space left on device/);
    assert.equal([...broken.files.keys()].length, 0, "the partial copy and the chunk are removed");
  }));

/** A local POSIX connection whose shell sees `env` (a temp HOME and TMPDIR), so the copy folder rules run for real. */
function envRunner(env: Record<string, string>): Runner {
  const base = createLocalRunner(tmpdir());
  return {
    ...base,
    exec: (command: string, opts: ExecOptions = {}) =>
      new Promise<ExecResult>((resolve) => {
        const [file, args] = opts.args ? [command, opts.args] : ["/bin/sh", ["-c", command]];
        execFile(file, args, { encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
          resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, truncated: false, timedOut: false }));
      }),
  };
}

test("the copy folder is the user's own: ~/.cache/apollo-attachments, else a 0700 temp folder; links are refused", { skip: process.platform === "win32" ? "POSIX steps" : false }, () =>
  withHome(async (home, store) => {
    const fakeHome = join(home, "h");
    const tmp = join(home, "t");
    const elsewhere = join(home, "elsewhere");
    for (const d of [fakeHome, tmp, elsewhere]) mkdirSync(d);
    const runner = envRunner({ HOME: fakeHome, TMPDIR: `${tmp}/` });
    const preferred = await placementBase(runner, "sh", false);
    assert.equal(preferred, join(fakeHome, ".cache", "apollo-attachments"));
    assert.equal(statSync(preferred).mode & 0o777, 0o700);
    // A link where that folder should be (another user could have planted it): the temp folder instead.
    rmSync(preferred, { recursive: true });
    symlinkSync(elsewhere, preferred);
    const fallback = await placementBase(runner, "sh", false);
    assert.equal(fallback, join(tmp, `apollo-attachments-${process.getuid!()}`));
    assert.ok(lstatSync(fallback).isDirectory());
    assert.equal(statSync(fallback).mode & 0o777, 0o700);
    // A link there too: refused, nothing is copied.
    rmSync(fallback, { recursive: true });
    symlinkSync(elsewhere, fallback);
    await assert.rejects(placementBase(runner, "sh", false), /no folder owned by this user for video copies/);
    // The core's own computer applies the same rules with node, under its HOME and TMPDIR.
    const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
    process.env.HOME = fakeHome;
    process.env.TMPDIR = tmp;
    try {
      await assert.rejects(placementBase(runner, "sh", true), /no folder owned by this user/);
      rmSync(preferred);
      assert.equal(await placementBase(runner, "sh", true), preferred);
      assert.equal(statSync(preferred).mode & 0o777, 0o700);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved.TMPDIR;
    }
    // A thread folder that is a link is refused as well.
    const info = await uploadAll(store, "clip.mp4", "video/mp4", Buffer.concat([MP4, Buffer.alloc(100, 3)]));
    symlinkSync(elsewhere, join(preferred, "linked"));
    const refused = await placeVideo(store, info.id, { runner, shell: "sh", local: false, threadId: "linked", baseDir: async () => preferred });
    assert.match("error" in refused ? refused.error : "", /refusing .*linked: not a folder owned by this user/);
    assert.deepEqual(readdirSync(elsewhere), [], "nothing was written through the link");
  }));

test("copy through a real local runner (POSIX shell steps) and to the core's own folder", { skip: process.platform === "win32" ? "POSIX steps" : false }, () =>
  withHome(async (home, store) => {
    const bytes = Buffer.concat([MP4, Buffer.alloc(4 * 1024 * 1024, 2), Buffer.from("tail")]);
    const info = await uploadAll(store, "clip.mp4", "video/mp4", bytes, UPLOAD_CHUNK_BYTES);
    const threadId = `test-${Date.now()}`;
    const remoteBase = join(home, "conn-base");
    const runner = createLocalRunner(home);
    const viaRunner = await placeVideo(store, info.id, { runner, shell: "sh", local: false, threadId, baseDir: async () => remoteBase });
    assert.ok("path" in viaRunner, JSON.stringify(viaRunner));
    const remotePath = (viaRunner as { path: string }).path;
    assert.equal(remotePath, join(remoteBase, threadId, placedName(info)));
    assert.equal(readFileSync(remotePath).equals(bytes), true);
    assert.equal(statSync(join(remoteBase, threadId)).mode & 0o777, 0o700, "the thread folder is the user's own");
    assert.equal(statSync(remotePath).mode & 0o077, 0, "the copy is readable by its user only (umask 077)");
    assert.deepEqual(readdirSync(join(remoteBase, threadId)), [placedName(info)], "no partial or chunk file left");
    // Reused by hash through the connection's own sha256sum/shasum; a changed file is copied over.
    assert.deepEqual(await placeVideo(store, info.id, { runner, shell: "sh", local: false, threadId, baseDir: async () => remoteBase }), viaRunner);
    writeFileSync(remotePath, Buffer.alloc(bytes.length, 0));
    assert.deepEqual(await placeVideo(store, info.id, { runner, shell: "sh", local: false, threadId, baseDir: async () => remoteBase }), viaRunner);
    assert.equal(readFileSync(remotePath).equals(bytes), true);

    const localBase = join(home, "local-base");
    const local = await placeVideo(store, info.id, { runner, shell: "sh", local: true, threadId, baseDir: async () => localBase });
    assert.ok("path" in local, JSON.stringify(local));
    const localPath = (local as { path: string }).path;
    assert.equal(localPath, join(localBase, threadId, placedName(info)));
    assert.equal(readFileSync(localPath).equals(bytes), true);
    writeFileSync(localPath, Buffer.alloc(bytes.length, 1));
    assert.deepEqual(await placeVideo(store, info.id, { runner, shell: "sh", local: true, threadId, baseDir: async () => localBase }), local);
    assert.equal(readFileSync(localPath).equals(bytes), true, "a same-size file with other contents is replaced");
  }));

/** A served core with a fake provider plugin and a fake connection runner, as rpc-capabilities.test.ts boots one. */
async function boot(runner: Runner) {
  const home = mkdtempSync(join(tmpdir(), "apollo-video-rpc-"));
  const config = loadConfig(home);
  const store = new Store(join(home, "apollo.db"));
  const requests: ProviderRequest[] = [];
  const models: ModelInfo[] = [
    { id: "fake/test", provider: "fake", contextWindow: null, inputModalities: ["text", "image"] },
    { id: "fake/video", provider: "fake", contextWindow: null, inputModalities: ["text", "image", "video"] },
  ];
  const fake: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [{ name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } }] } },
    state: "active",
    error: null,
    provider: fakeProvider(models, requests),
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(fake);
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const attachments = new AttachmentStore(home, store.db);
  const agent = new Agent({ store, plugins, attachments, runnerFor: () => runner });
  const server = await startServer({ store, plugins, connections, agent, attachments, config, serverVersion: "test", home }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let next = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = ++next;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const call = async (method: string, params?: unknown): Promise<any> => {
    const r = await raw(method, params);
    assert.equal(r.error, undefined, `${method}: ${JSON.stringify(r.error)}`);
    return r.result;
  };
  await call("hello", { protocolVersion: 1 });
  return {
    home, requests, agent, call, raw, store,
    async thread(model = "fake/test") {
      const { connections: list } = await call("connections/list");
      return (await call("thread/create", { connectionId: list[0].id, projectRoot: null, model })).thread as { id: string };
    },
    async close() {
      ws.close();
      await server.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("over the RPCs: chunked upload with the client's frames, then each turn's request gets frames, tag and a copy made once", async () => {
  const runner = new FakeRunner();
  const t = await boot(runner);
  try {
    const frame = await t.call("attachment/put", { name: "clip.mp4 frame 1 at 0.5s.jpg", mimeType: "image/jpeg", dataBase64: b64(JPEG) });
    const bytes = Buffer.concat([MP4, Buffer.alloc(5000, 4)]);
    const begun = await t.call("attachment/begin", { name: "clip.mp4", mimeType: "video/mp4", size: bytes.length });
    assert.equal(begun.chunkBytes, UPLOAD_CHUNK_BYTES);
    for (let off = 0; off < bytes.length; off += 2000) await t.call("attachment/chunk", { uploadId: begun.uploadId, offset: off, dataBase64: b64(bytes.subarray(off, off + 2000)) });
    const video = await t.call("attachment/finish", { uploadId: begun.uploadId, frames: [{ attachmentId: frame.id, atSeconds: 0.5 }], durationSeconds: 1, width: 640, height: 360 });
    assert.deepEqual(video.video, { durationSeconds: 1, width: 640, height: 360, codec: video.video.codec, frames: 1 });
    assert.equal((await t.call("attachment/chunk-read", { id: video.id, offset: 4, length: 4 })).dataBase64, b64(Buffer.from("ftyp")));
    assert.deepEqual(await t.call("attachment/info", { id: video.id }), { id: video.id, name: "clip.mp4", mimeType: "video/mp4", size: bytes.length });
    assert.equal(((await t.raw("attachment/get", { id: video.id })).error?.data as { code?: string })?.code, "invalid_params");
    const badFrames = await t.call("attachment/begin", { name: "x.mp4", mimeType: "video/mp4", size: MP4.length });
    await t.call("attachment/chunk", { uploadId: badFrames.uploadId, offset: 0, dataBase64: b64(MP4) });
    assert.equal(((await t.raw("attachment/finish", { uploadId: badFrames.uploadId, frames: [{ attachmentId: video.id, atSeconds: 0 }] })).error?.data as { code?: string })?.code, "invalid_params");

    // The turn's own requests (a chat-title request has no attachment tag).
    const turnUser = () => t.requests.filter((r) => r.messages.some((m) => m.content.includes("<attachment "))).at(-1)!.messages.filter((m) => m.role === "user");
    const thread = await t.thread();
    await t.call("thread/prompt", { threadId: thread.id, text: "convert this to a gif", attachmentIds: [video.id] });
    await t.agent.whenIdle(thread.id);
    const first = turnUser().at(-1)!;
    const path = `/tmp/fake/apollo-attachments/${thread.id}/${placedName(video)}`;
    assert.match(first.content, new RegExp(`frames="0.5s" path="${path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`));
    assert.deepEqual(first.images, [{ mimeType: "image/jpeg", dataBase64: b64(JPEG) }]);
    assert.equal(first.videos, undefined);
    assert.equal(runner.files.get(path)?.equals(bytes), true);
    const writes = runner.writes;
    await t.call("thread/prompt", { threadId: thread.id, text: "and smaller", attachmentIds: [] });
    await t.agent.whenIdle(thread.id);
    assert.equal(runner.writes, writes, "the next turn finds the copy and does not copy again");
    const again = turnUser()[0]!;
    assert.equal(turnUser().at(-1)!.content.includes("and smaller"), true);
    assert.match(again.content, /path="\/tmp\/fake/);

    // No tool this turn that can use the file (plan mode keeps read-tier tools only, so no bash): no copy and no path.
    const planned = await t.thread();
    await t.call("thread/update", { threadId: planned.id, mode: "plan" });
    const execsBefore = runner.execs.length;
    await t.call("thread/prompt", { threadId: planned.id, text: "what is in it?", attachmentIds: [video.id] });
    await t.agent.whenIdle(planned.id);
    const bare = turnUser().at(-1)!;
    assert.ok(bare.content.includes("what is in it?"));
    assert.doesNotMatch(bare.content, /path=|path_unavailable=|ffmpeg/);
    assert.match(bare.content, /No tool offered this turn can open the original file\.\nThe 1 image attached for it is a still frame taken at the times in frames, not the video itself, and it is all you have of it\./);
    assert.equal(runner.execs.length, execsBefore, "nothing ran on the connection");

    // A model with video input gets the video itself.
    const native = await t.thread("fake/video");
    await t.call("thread/prompt", { threadId: native.id, text: "watch", attachmentIds: [video.id] });
    await t.agent.whenIdle(native.id);
    const watched = turnUser().at(-1)!;
    assert.deepEqual(watched.videos, [{ mimeType: "video/mp4", bytes: bytes.length, dataBase64: b64(bytes) }]);
    assert.equal(watched.images, undefined);

    // A connection the copy cannot reach: frames still go, the tag says why there is no path.
    runner.fail = /base64 -d/;
    const offline = await t.thread();
    await t.call("thread/prompt", { threadId: offline.id, text: "gif please", attachmentIds: [video.id] });
    await t.agent.whenIdle(offline.id);
    const noCopy = turnUser().at(-1)!;
    assert.match(noCopy.content, /path_unavailable="could not copy the video to this chat's computer: No space left on device"/);
    assert.equal(noCopy.images?.length, 1);
    // The failure is remembered for this connection and video: the next turn names it again without retrying.
    runner.fail = null;
    const writesAfterFailure = runner.writes;
    await t.call("thread/prompt", { threadId: offline.id, text: "try again", attachmentIds: [] });
    await t.agent.whenIdle(offline.id);
    assert.match(turnUser()[0]!.content, /path_unavailable="could not copy the video to this chat's computer: No space left on device"/);
    assert.equal(runner.writes, writesAfterFailure, "not retried within 10 minutes");
    assert.equal(existsSync(join(t.home, "blobs")), true);

    // A remote copy over 20 MB says so in the chat before it starts; a reused one does not.
    const big = Buffer.concat([MP4, Buffer.alloc(21 * 1024 * 1024, 6)]);
    const up = await t.call("attachment/begin", { name: "big clip.mp4", mimeType: "video/mp4", size: big.length });
    for (let off = 0; off < big.length; off += UPLOAD_CHUNK_BYTES) await t.call("attachment/chunk", { uploadId: up.uploadId, offset: off, dataBase64: b64(big.subarray(off, off + UPLOAD_CHUNK_BYTES)) });
    const bigVideo = await t.call("attachment/finish", { uploadId: up.uploadId, frames: [{ attachmentId: frame.id, atSeconds: 0.5 }], durationSeconds: 1, width: 640, height: 360 });
    const copying = await t.thread();
    await t.call("thread/prompt", { threadId: copying.id, text: "trim it", attachmentIds: [bigVideo.id] });
    await t.agent.whenIdle(copying.id);
    const notices = () => t.store.items(copying.id).filter((it) => it.kind === "notice" && /^Copying /.test(it.text));
    const name = t.store.listConnections()[0]!.name;
    assert.deepEqual(notices().map((n) => n.kind === "notice" && [n.level, n.text]), [["info", `Copying big clip.mp4 (21 MB) to ${name}…`]]);
    await t.call("thread/prompt", { threadId: copying.id, text: "again", attachmentIds: [] });
    await t.agent.whenIdle(copying.id);
    assert.equal(notices().length, 1, "the copy is reused: no second notice");
  } finally {
    await t.close();
  }
});
