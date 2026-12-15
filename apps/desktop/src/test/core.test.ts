import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { freshDisabled, loopbackPort, prepareLocalCore } from "../core.js";

const root = mkdtempSync(join(tmpdir(), "apollo-desktop-core-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(root, `case-${n++}`);
const readConfig = (home: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));

async function listening(): Promise<{ port: number; close(): void }> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as { port: number }).port, close: () => server.close() };
}

test("a fresh home gets a random token, the given plugins off, and the preferred port while it is free", async () => {
  const probe = await listening();
  probe.close();
  const home = freshDir();
  const core = await prepareLocalCore(home, probe.port, ["needs-server"]);
  assert.equal(core.port, probe.port);
  assert.match(core.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(readConfig(home), { port: probe.port, plugins: { disabled: ["needs-server"] }, token: core.token });
  assert.notEqual((await prepareLocalCore(freshDir(), probe.port)).token, core.token);
  // Read again, not regenerated.
  assert.deepEqual(await prepareLocalCore(home), core);
});

test("a fresh home whose preferred port another program holds takes a free one instead", async (t) => {
  const taken = await listening();
  t.after(() => taken.close());
  const home = freshDir();
  const core = await prepareLocalCore(home, taken.port);
  assert.notEqual(core.port, taken.port);
  assert.ok(core.port > 0);
  assert.equal(readConfig(home).port, core.port);
});

test("an existing home keeps every setting and its token; one without a token gets one added", async () => {
  const withToken = freshDir();
  mkdirSync(withToken);
  const original = '{"token":"mine","port":7400,"plugins":{"disabled":[]}}';
  writeFileSync(join(withToken, "config.json"), original);
  assert.deepEqual(await prepareLocalCore(withToken), { home: withToken, port: 7400, token: "mine" });
  assert.equal(readFileSync(join(withToken, "config.json"), "utf8"), original);

  const noToken = freshDir();
  mkdirSync(noToken);
  writeFileSync(join(noToken, "config.json"), JSON.stringify({ defaultModel: "a/b", plugins: { disabled: ["x"] } }));
  const core = await prepareLocalCore(noToken);
  assert.equal(core.port, 7345);
  assert.deepEqual(readConfig(noToken), { defaultModel: "a/b", plugins: { disabled: ["x"] }, token: core.token });
});

test("a malformed config is refused and left as it was", async () => {
  const home = freshDir();
  mkdirSync(home);
  for (const bad of ["{not json", "[1]", "null"]) {
    writeFileSync(join(home, "config.json"), bad);
    await assert.rejects(prepareLocalCore(home));
    assert.equal(readFileSync(join(home, "config.json"), "utf8"), bad);
  }
});

test("only plain ws:// URLs on this machine name a local core", () => {
  assert.equal(loopbackPort("ws://127.0.0.1:7345/rpc"), 7345);
  assert.equal(loopbackPort("ws://localhost:7391/rpc"), 7391);
  assert.equal(loopbackPort("ws://[::1]:7345/rpc"), 7345);
  for (const url of ["wss://127.0.0.1:7345/rpc", "ws://core.example:7345/rpc", "wss://mac.tailnet.example.com:8443/rpc", "ws://192.0.2.2:7345/rpc", "nope"])
    assert.equal(loopbackPort(url), null, url);
});


test("freshDisabled lists the bundled plugins whose manifest is offByDefault, by id", () => {
  const app = freshDir();
  const plugin = (dir: string, manifest: unknown) => {
    mkdirSync(join(app, "plugins", dir), { recursive: true });
    writeFileSync(join(app, "plugins", dir, "apollo.plugin.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  };
  assert.deepEqual(freshDisabled(app), [], "no plugins folder");
  plugin("b-folder", { id: "needs-server", offByDefault: true });
  plugin("a-folder", { id: "ready" });
  plugin("c-folder", "{ not json");
  plugin("d-folder", { id: "also-off", offByDefault: true });
  mkdirSync(join(app, "plugins", "e-empty"));
  assert.deepEqual(freshDisabled(app), ["needs-server", "also-off"]);
});
