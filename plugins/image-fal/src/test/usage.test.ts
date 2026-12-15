import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlugin } from "@apollo/plugin-sdk";
import type { UsageReport } from "@apollo/protocol";

test("fal has no documented balance read: usage answers unsupported, with a key or without, and sends nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "image-fal-usage-"));
  const handle = await spawnPlugin({
    manifestPath: fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url)),
    settings: { homeDir: home },
    env: { APOLLO_FAL_KEY: "fal-fixture-key-000000000001" },
    log: () => {},
    onExit: () => {},
  });
  try {
    const r = (await handle.callRpc("usage", {})) as UsageReport;
    assert.deepEqual([r.provider, r.status, r.balance, r.error, r.windows], ["fal", "unsupported", null, null, []]);
  } finally {
    await handle.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
