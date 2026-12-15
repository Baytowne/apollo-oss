import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnPlugin, type PluginHandle } from "@apollo/plugin-sdk";

test("one malformed helper window cannot hide a valid selected app", async () => {
  const home = await mkdtemp(join(tmpdir(), "apollo-window-proxy-"));
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(home, "capture.token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    if (req.url === "/windows") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ windows: [
        { id: "bad", app: "", title: "Unknown", width: 500, height: 400 },
        { id: "good", app: "Editor", title: "L".repeat(360), width: 1280, height: 720 },
      ] }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let handle: PluginHandle | undefined;
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("missing loopback listener");
    handle = await spawnPlugin({
      manifestPath: fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url)),
      settings: { hosts: [{ connectionId: "local", url: `http://127.0.0.1:${addr.port}/`, tokenFile }] },
      env: process.env, log: () => {}, onExit: () => {},
    });
    const value: unknown = await handle.callRpc("windows", { connectionId: "local" });
    assert.deepEqual(value, { windows: [{ id: "good", app: "Editor", title: "L".repeat(300), width: 1280, height: 720 }] });
  } finally {
    await handle?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
