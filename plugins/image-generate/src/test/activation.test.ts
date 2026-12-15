import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawnPlugin } from "@apollo/plugin-sdk";

const manifestPath = fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url));
const start = (settings: Record<string, unknown>) => spawnPlugin({ manifestPath, settings, env: {}, log: () => {}, onExit: () => {} });

test("a fresh install has no image route: activation fails with setup instructions, so image_generate is not offered", async () => {
  // The plugin process logs the setup instructions (imageOptions, tested in image.test.ts) and exits before it is ready,
  // so the registry marks it errored and its tool never reaches the catalog.
  await assert.rejects(start({}), /plugin image-generate exited \(code 1\)/);
});

test("the chatgpt route activates only when chosen explicitly", async () => {
  const handle = await start({ provider: "chatgpt" });
  try {
    assert.equal(handle.state, "active");
    assert.ok(handle.manifest.contributes.tools?.some((t) => t.name === "image_generate"));
    assert.doesNotMatch(handle.manifest.contributes.tools![0]!.description, /subscription/i);
  } finally {
    await handle.stop();
  }
});
