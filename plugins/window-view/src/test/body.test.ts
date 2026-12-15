import assert from "node:assert/strict";
import { test } from "node:test";
import { bounded } from "../body.js";

test("oversized helper image is rejected before allocating its complete body", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(512 * 1024));
      controller.enqueue(new Uint8Array(512 * 1024 + 1));
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(bounded(new Response(stream), 1024 * 1024), /too large/);
  assert.equal(cancelled, true);
});
