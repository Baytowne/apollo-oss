import { test } from "node:test";
import assert from "node:assert/strict";
import { allocate, boundOutput, excerpt, StreamWindow, utf8End, utf8Start } from "../output.js";

const feed = (w: StreamWindow, text: string, chunk = 7) => {
  const b = Buffer.from(text);
  for (let i = 0; i < b.length; i += chunk) w.push(b.subarray(i, i + chunk));
  return w;
};

test("StreamWindow keeps the first and last max bytes and the exact total, however the stream is chunked", () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join("");
  for (const chunk of [1, 7, 4096]) {
    const w = feed(new StreamWindow(100), text, chunk);
    assert.equal(w.total, Buffer.byteLength(text));
    assert.equal(w.head().toString(), text.slice(0, 100));
    assert.equal(w.tail().toString(), text.slice(-100));
  }
  const small = feed(new StreamWindow(100), "short");
  assert.equal(small.head().toString(), "short");
  assert.equal(small.tail().toString(), "short");
});

test("allocate: both fit; a small stream leaves the rest to the other; two large ones split 3:1", () => {
  assert.deepEqual(allocate(10, 20, 100), [10, 20]);
  assert.deepEqual(allocate(1000, 10, 100), [90, 10]);
  assert.deepEqual(allocate(10, 1000, 100), [10, 90]);
  assert.deepEqual(allocate(1000, 1000, 100), [75, 25]);
  const [o, e] = allocate(123_456, 7_890, 48 * 1024);
  assert.ok(o + e <= 48 * 1024);
});

test("excerpt keeps head and tail with an exact omission count, and never splits a UTF-8 character", () => {
  const text = "é".repeat(200); // two bytes each
  const b = Buffer.from(text);
  const r = excerpt(b, b, b.length, 101, "stdout");
  assert.doesNotMatch(r.text, /�/, "no replacement characters at the cut");
  const [head, tail] = r.text.split(/\n…\[\d+ bytes of stdout omitted\]…\n/);
  assert.equal(Buffer.byteLength(head!) + Buffer.byteLength(tail!) + r.omitted, b.length);
  assert.ok(/^é+$/.test(head!) && /^é+$/.test(tail!));
  assert.equal(utf8End(b, 3), 2);
  assert.equal(utf8Start(b, 3), 4);
});

test("boundOutput: the failure at the end of a long log survives", () => {
  const out = new StreamWindow(1000);
  const err = new StreamWindow(1000);
  feed(out, `${"compiling...\n".repeat(5000)}FAILED: src/x.ts:12 expected ;\n`, 512);
  feed(err, "warning: deprecated\n");
  const b = boundOutput(out, err, 1000);
  assert.equal(b.truncated, true);
  assert.match(b.stdout, /^compiling\.\.\./);
  assert.match(b.stdout, /FAILED: src\/x\.ts:12 expected ;\n$/);
  assert.match(b.stdout, /bytes of stdout omitted/);
  assert.equal(b.stderr, "warning: deprecated\n");
  assert.equal(b.totalBytes.stderr, 20);
  const fits = boundOutput(feed(new StreamWindow(1000), "ok\n"), new StreamWindow(1000), 1000);
  assert.deepEqual(fits, { stdout: "ok\n", stderr: "", truncated: false, totalBytes: { stdout: 3, stderr: 0 } });
});
