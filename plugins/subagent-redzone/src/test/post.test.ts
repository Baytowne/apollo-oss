import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolContext } from "@apollo/plugin-sdk";
import { redzonePost } from "../post.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64").toString("base64");
const ctx = (text: string, reads: string[] = []) => ({ projectRoot: "/repo", runner: { readFile: async (path: string) => { reads.push(path); return { text, truncated: false }; } } }) as unknown as ToolContext;

test("a post returns its picture for display only, and tells the model nothing about the pixels", async () => {
  const reads: string[] = [];
  const r = await redzonePost({ path: "shots/a.png", caption: " The gate holds " }, ctx(PNG, reads));
  assert.deepEqual(reads, ["/repo/shots/a.png"]);
  assert.equal(r.imagesDisplayOnly, true);
  assert.deepEqual(r.images?.map((i) => [i.name, i.mimeType]), [["a.png", "image/png"]]);
  assert.equal(r.output, "Posted /repo/shots/a.png to the owner: The gate holds");
});

test("an absolute path is used as given, and a bad call says why", async () => {
  const reads: string[] = [];
  await redzonePost({ path: "C:\\shots\\a.png", caption: "x" }, ctx(PNG, reads));
  assert.deepEqual(reads, ["C:\\shots\\a.png"]);
  await assert.rejects(redzonePost({ path: "a.png" }, ctx(PNG)), /caption is required/);
  await assert.rejects(redzonePost({ caption: "x" }, ctx(PNG)), /path is required/);
  await assert.rejects(redzonePost({ path: "a.png", caption: "x" }, ctx(Buffer.from("not an image").toString("base64"))));
});
