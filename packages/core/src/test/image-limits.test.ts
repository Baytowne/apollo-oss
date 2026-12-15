import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { Provider, ProviderRequest, ProviderToolResult } from "@apollo/plugin-sdk";
import { decodePng, encodePng, imageSize, MAX_IMAGE_SIDE, withImageLimits, withinImageBudget } from "../image-limits.js";

const sizeOf = (b64: string) => imageSize(Buffer.from(b64, "base64"));

/** A PNG with row filters 0-4 in turn, so the reader's every unfilter path runs (color 2 = RGB, 6 = RGBA). */
function filteredPng(width: number, height: number, color: 2 | 6, pixel: (x: number, y: number) => number[]): Buffer {
  const bpp = color === 6 ? 4 : 3, stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) px.set(pixel(x, y).slice(0, bpp), y * stride + x * bpp);
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const f = y % 5;
    raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const v = px[y * stride + x]!, a = x >= bpp ? px[y * stride + x - bpp]! : 0, u = y ? px[(y - 1) * stride + x]! : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp]! : 0;
      const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c);
      const pred = [0, a, u, (a + u) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? u : c][f]!;
      raw[y * (stride + 1) + 1 + x] = (v - pred) & 0xff;
    }
  }
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length); h.write(type, 4, "latin1"); const t = Buffer.alloc(4); t.writeUInt32BE(crc(Buffer.concat([h.subarray(4), data]))); return Buffer.concat([h, data, t]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = color;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** A fake provider that records what it was sent. */
function recorder() {
  const sent: ProviderRequest[] = [];
  const results: ProviderToolResult[] = [];
  const provider: Provider = {
    listModels: async () => [],
    async *stream(req) { sent.push(req); yield { type: "done", finishReason: "stop" } as never; },
    async toolResult(_id, result) { results.push(result); return { delivered: true }; },
  };
  return { provider, sent, results };
}
const drain = async (it: AsyncIterable<unknown>) => { for await (const _ of it) { /* consume */ } };

test("reads pixel sizes from PNG, GIF, JPEG and WebP headers; anything else is unknown", () => {
  assert.deepEqual(imageSize(filteredPng(7, 3, 2, () => [1, 2, 3])), { width: 7, height: 3 });
  const gif = Buffer.from("GIF89a\x40\x1f\x02\x00", "latin1");
  assert.deepEqual(imageSize(gif), { width: 8000, height: 2 });
  // SOI, an APP0 segment to skip, then SOF0 with height 9000 and width 1200.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x23, 0x28, 0x04, 0xb0, 0x03, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { width: 1200, height: 9000 });
  const vp8x = Buffer.alloc(30); vp8x.write("RIFF", 0, "latin1"); vp8x.write("WEBP", 8, "latin1"); vp8x.write("VP8X", 12, "latin1"); vp8x.writeUIntLE(8999, 24, 3); vp8x.writeUIntLE(99, 27, 3);
  assert.deepEqual(imageSize(vp8x), { width: 9000, height: 100 });
  assert.equal(imageSize(Buffer.from("not an image")), null);
});

test("decodes every PNG row filter and re-encodes losslessly", () => {
  const pixel = (x: number, y: number) => [(x * 37 + y) & 0xff, (y * 11) & 0xff, (x ^ y) & 0xff, (x * y) & 0xff];
  for (const color of [2, 6] as const) {
    const img = decodePng(filteredPng(23, 17, color, pixel));
    assert.ok(img);
    for (let y = 0; y < 17; y++) for (let x = 0; x < 23; x++) {
      const want = color === 6 ? pixel(x, y) : [...pixel(x, y).slice(0, 3), 255];
      assert.deepEqual([...img.rgba.subarray((y * 23 + x) * 4, (y * 23 + x) * 4 + 4)], want, `color ${color} at ${x},${y}`);
    }
    const again = decodePng(encodePng(img.width, img.height, img.rgba));
    assert.deepEqual(again?.rgba, img.rgba);
  }
});

test("a full-page screenshot over the limit is shrunk for the request, with a note; small images pass untouched", async () => {
  const { provider, sent, results } = recorder();
  const fitted = withImageLimits(provider);
  // 300 x 9000, top half red and bottom half blue, like a tall page.
  const tall = filteredPng(300, 9000, 2, (_x, y) => (y < 4500 ? [255, 0, 0] : [0, 0, 255])).toString("base64");
  const small = filteredPng(40, 30, 6, () => [9, 9, 9, 255]).toString("base64");
  const smallImage = { mimeType: "image/png", dataBase64: small };
  const req: ProviderRequest = {
    model: "deepseek/deepseek-v4-flash", tools: [], maxTokens: 100,
    messages: [
      { role: "user", content: "look", images: [{ mimeType: "image/png", dataBase64: tall }, smallImage] },
      { role: "user", content: "and this", images: [smallImage] },
    ],
  };
  const original = JSON.stringify(req);
  await drain(fitted.stream(req));
  assert.equal(JSON.stringify(req), original, "the stored request is never changed");
  const [first, second] = sent[0]!.messages;
  assert.equal(second, req.messages[1], "a message with only small images is passed as is");
  assert.equal(first!.images!.length, 2);
  assert.equal(first!.images![1], smallImage);
  assert.deepEqual(sizeOf(first!.images![0]!.dataBase64), { width: 267, height: MAX_IMAGE_SIDE });
  const shrunk = decodePng(Buffer.from(first!.images![0]!.dataBase64, "base64"))!;
  assert.deepEqual([...shrunk.rgba.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...shrunk.rgba.subarray(shrunk.rgba.length - 4)], [0, 0, 255, 255]);
  assert.match(first!.content, /^look\n\n\[An image was shrunk from 300x9000 to 267x8000 pixels/);

  // The next turn resends the same history; the cached result is reused, byte for byte.
  await drain(fitted.stream(req));
  assert.equal(sent[1]!.messages[0]!.images![0]!.dataBase64, first!.images![0]!.dataBase64);

  // Tool results (a browser_screenshot handed to a tool-loop provider) are fitted too.
  await fitted.toolResult!("call1", { output: "screenshot saved", isError: false, images: [{ name: "page.png", mimeType: "image/png", dataBase64: tall }] });
  assert.equal(results[0]!.images![0]!.name, "page.png");
  assert.deepEqual(sizeOf(results[0]!.images![0]!.dataBase64), { width: 267, height: 8000 });
  assert.match(results[0]!.output, /^screenshot saved\n\n\[An image was shrunk/);
});

test("an oversized image Apollo can't shrink (not a PNG) is left out with a note instead of failing the request", async () => {
  const { provider, sent } = recorder();
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x35, 0xd9, 0x05, 0x00, 0x03, 0, 0, 0, 0, 0, 0]).toString("base64");
  await drain(withImageLimits(provider).stream({ model: "m", tools: [], maxTokens: 1, messages: [{ role: "user", content: "", images: [{ mimeType: "image/jpeg", dataBase64: jpeg }] }] }));
  const m = sent[0]!.messages[0]!;
  assert.equal(m.images, undefined);
  assert.match(m.content, /^\[An image of 1280x13785 pixels was left out of this request/);
});

test("images past the per-request budget are left out oldest first, newest kept, so a chat's history cannot 413 every turn", () => {
  const img = (c: string) => ({ mimeType: "image/png", dataBase64: c.repeat(400) });
  const messages = [
    { role: "user" as const, content: "start" },
    { role: "tool" as const, content: "sheet 0", images: [img("a")] },
    { role: "tool" as const, content: "sheets 1-2", images: [img("b"), img("c")] },
    { role: "tool" as const, content: "sheet 3", images: [img("d")] },
  ];
  assert.equal(withinImageBudget(messages, 1600), messages, "within budget: unchanged");
  const out = withinImageBudget(messages, 900);
  assert.equal(out[1]!.images, undefined);
  assert.match(out[1]!.content, /^sheet 0\n\n\[An earlier image was left out of this request/);
  assert.deepEqual(out[2]!.images!.map((i) => i.dataBase64[0]), ["c"]);
  assert.match(out[2]!.content, /An earlier image was left out/);
  assert.equal(out[3], messages[3], "the newest image stays");
  assert.equal(messages[1]!.images!.length, 1, "the stored messages are never changed");
  // A newest image alone over budget is still sent; per-image limits govern it.
  const solo = withinImageBudget([{ role: "user", content: "x", images: [img("z")] }], 10);
  assert.equal(solo[0]!.images!.length, 1);
});
