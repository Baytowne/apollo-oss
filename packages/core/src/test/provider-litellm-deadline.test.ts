// A LiteLLM proxy that accepts connections and never answers (the owner's hung :4100, Nov 17, 2026) used to take the
// whole model-litellm listing past the core's 10 s limit, so custom APIs vanished from refreshes. Each source now has
// its own deadline (providers/litellm/deadline.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRegistry } from "../plugins.js";
import { MODEL_LITELLM } from "../providers/litellm/index.js";
import { SOURCE_DEADLINE_MS, within } from "../providers/litellm/deadline.js";

test("within: a late source gives its fallback, a rejected one too, a quick one its value", async () => {
  assert.deepEqual(await within(new Promise<number[]>(() => {}), [], 20), []);
  assert.deepEqual(await within(Promise.reject(new Error("x")), ["f"], 20), ["f"]);
  assert.deepEqual(await within(Promise.resolve([1]), [], 20), [1]);
  assert.ok(SOURCE_DEADLINE_MS < 10_000, "under the core's per-provider listing limit");
});

test("a hung proxy and a hung custom API do not hide a working custom API", { timeout: 30_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-deadline-"));
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/legacy/") || req.url?.startsWith("/hang/")) return; // accept, never answer
    if (req.url === "/ok/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "vendor/fast" }] })); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  try {
    const registry = new PluginRegistry();
    registry.addBuiltin(MODEL_LITELLM.def, MODEL_LITELLM.manifest);
    await registry.start([], { settings: () => ({ homeDir: home, baseUrl: base + "/legacy" }), disabled: [], env: {} });
    const handle = registry.get("model-litellm");
    assert.ok(handle?.provider);
    await handle.callRpc("connections/save", { name: "Ok", baseUrl: base + "/ok", apiKey: "key-ok-0123456789", modelIds: [] });
    await handle.callRpc("connections/save", { name: "Hang", baseUrl: base + "/hang", apiKey: "key-hang-0123456789", modelIds: ["vendor/saved"] });
    const started = Date.now();
    const models = await handle.provider.listModels();
    const took = Date.now() - started;
    assert.ok(took < 9_500, `listed in ${took} ms, inside the core's 10 s limit`);
    const ids = models.map((m) => m.id);
    assert.ok(ids.some((id) => id.endsWith("/vendor/fast")), "the working custom API lists its models");
    assert.ok(ids.some((id) => id.endsWith("/vendor/saved")), "the hung custom API still lists its saved model ids");
    assert.ok(!ids.some((id) => id.startsWith("litellm/")), "the hung proxy contributes nothing");
    await registry.stopAll();
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
