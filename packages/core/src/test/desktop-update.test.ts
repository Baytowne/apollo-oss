import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { JsonRpcResponse } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { createDesktopUpdates, MAX_CHUNK, releaseId } from "../desktop-update.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-desktop-update-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** A built checkout: web dist, desktop dist (with a test dir and .d.ts that must stay out), icon and jose. */
function fakeRepo(extra: Record<string, string | Buffer> = {}): string {
  const root = join(tmp, `repo-${n++}`);
  const files: Record<string, string | Buffer> = {
    "apps/web/dist/index.html": "<!doctype html><title>Apollo</title>",
    "apps/web/dist/assets/app-abc.js": "console.log('web')",
    "apps/desktop/dist/main.js": "require('./preload.js')",
    "apps/desktop/dist/preload.js": "// preload",
    "apps/desktop/dist/loader.js": "// loader",
    "apps/desktop/dist/main.d.ts": "export {}",
    "apps/desktop/dist/main.js.map": "{}",
    "apps/desktop/dist/test/x.test.js": "// test",
    "apps/desktop/assets/Apollo.ico": "ico",
    "node_modules/jose/package.json": "{}",
    "packages/core/dist/secret.js": "// not shipped",
    ...extra,
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

async function wholeBundle(u: ReturnType<typeof createDesktopUpdates>, version: string, limit: number) {
  const parts: Buffer[] = [];
  let offset = 0;
  let calls = 0;
  for (;;) {
    const c = await u.chunk(version, offset, limit);
    calls++;
    assert.equal(c.offset, offset);
    const bytes = Buffer.from(c.dataBase64, "base64");
    parts.push(bytes);
    offset += bytes.length;
    if (c.done) break;
  }
  return { bytes: Buffer.concat(parts), calls };
}

test("release id comes from env, then the releases/<id> directory, else null", () => {
  assert.equal(releaseId("/x/releases/20261012T174321-consumer", {}), "20261012T174321-consumer");
  assert.equal(releaseId("/x/releases/abc", { APOLLO_RELEASE_ID: " pinned " }), "pinned");
  assert.equal(releaseId("/Users/me/src/apollo", {}), null);
});

test("manifest hash and size cover exactly the bundle bytes, which hold only the desktop and web build", async () => {
  const root = fakeRepo();
  const u = createDesktopUpdates(root, { version: "20261012T174321-consumer" });
  const m = await u.manifest();
  assert.equal(m.version, "20261012T174321-consumer");
  const { bytes } = await wholeBundle(u, m.version, 7);
  assert.equal(bytes.length, m.size);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), m.sha256);
  const file = join(tmp, `bundle-${n++}.tar.gz`);
  writeFileSync(file, bytes);
  const listed = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split(/\r?\n/).filter((l) => l && !l.endsWith("/")).sort();
  assert.deepEqual(listed, [
    "apps/desktop/assets/Apollo.ico",
    "apps/desktop/dist/loader.js",
    "apps/desktop/dist/main.js",
    "apps/desktop/dist/preload.js",
    "apps/web/dist/assets/app-abc.js",
    "apps/web/dist/index.html",
    "node_modules/jose/package.json",
  ]);
  // Cached for the process: a rebuild on disk does not change what this core serves.
  writeFileSync(join(root, "apps/web/dist/index.html"), "changed");
  assert.deepEqual(await u.manifest(), m);
});

test("chunks reassemble at any size, cap at MAX_CHUNK and refuse a stale version or a bad offset", async () => {
  const big = randomBytes(MAX_CHUNK + 4096); // incompressible
  const u = createDesktopUpdates(fakeRepo({ "apps/web/dist/assets/big.bin": big }), { version: "v1" });
  const m = await u.manifest();
  assert.ok(m.size > MAX_CHUNK);
  const capped = await u.chunk("v1", 0, MAX_CHUNK * 10);
  assert.equal(Buffer.from(capped.dataBase64, "base64").length, MAX_CHUNK);
  assert.equal(capped.done, false);
  for (const limit of [MAX_CHUNK, 1 << 20, 333_333]) {
    const { bytes, calls } = await wholeBundle(u, "v1", limit);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), m.sha256);
    assert.equal(calls, Math.ceil(m.size / Math.min(limit, MAX_CHUNK)));
  }
  await assert.rejects(u.chunk("v0", 0, 10), /stale/);
  await assert.rejects(u.chunk("v1", m.size + 1, 10), /past the end/);
  const end = await u.chunk("v1", m.size, 10);
  assert.equal(end.dataBase64, "");
  assert.equal(end.done, true);
});

test("a development checkout names the bundle by its hash; an unbuilt one fails without caching the failure", async () => {
  const root = fakeRepo();
  const m = await createDesktopUpdates(root).manifest();
  assert.equal(m.version, `dev-${m.sha256.slice(0, 12)}`);
  const bare = join(tmp, `bare-${n++}`);
  mkdirSync(bare);
  const u = createDesktopUpdates(bare, { version: "v" });
  await assert.rejects(u.manifest(), /not built/);
  mkdirSync(join(bare, "apps/web/dist"), { recursive: true });
  writeFileSync(join(bare, "apps/web/dist/index.html"), "x");
  mkdirSync(join(bare, "apps/desktop/dist"), { recursive: true });
  writeFileSync(join(bare, "apps/desktop/dist/main.js"), "x");
  writeFileSync(join(bare, "apps/desktop/dist/preload.js"), "x");
  assert.equal((await u.manifest()).version, "v");
});

test("the update RPCs are owner only", async () => {
  const home = mkdtempSync(join(tmp, "home-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: null }));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  const connections = new Connections(store, plugins);
  connections.ensureDefault();
  const agent = new Agent({ store, plugins, runnerFor: () => { throw new Error("no runner"); } });
  const attachments = new AttachmentStore(home, store.db);
  const desktopUpdates = createDesktopUpdates(fakeRepo(), { version: "rel-1" });
  const server = await startServer({ store, plugins, connections, agent, config, serverVersion: "test", home, attachments, desktopUpdates }, "127.0.0.1", 0);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  await once(ws, "open");
  let id = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }));
    });
  const code = (r: JsonRpcResponse) => ((r as { error?: { data?: { code?: string } } }).error?.data?.code);
  try {
    // Admitted (loopback, no token configured) but not the owner until hello.
    assert.equal(code(await raw("desktop/update/manifest", {})), "unauthorized");
    assert.equal(code(await raw("desktop/update/bundle", { version: "rel-1", offset: 0 })), "unauthorized");
    await raw("hello", { protocolVersion: 1 });
    const m = (await raw("desktop/update/manifest", {})) as { result: { version: string; size: number; sha256: string } };
    assert.equal(m.result.version, "rel-1");
    const c = (await raw("desktop/update/bundle", { version: "rel-1", offset: 0, limit: m.result.size })) as { result: { dataBase64: string; done: boolean } };
    assert.equal(c.result.done, true);
    assert.equal(createHash("sha256").update(Buffer.from(c.result.dataBase64, "base64")).digest("hex"), m.result.sha256);
    assert.equal(code(await raw("desktop/update/bundle", { version: "rel-0", offset: 0 })), "invalid_params");
    assert.equal(code(await raw("desktop/update/bundle", { version: "rel-1", offset: -1 })), "invalid_params");
  } finally {
    ws.close();
    await server.close();
    store.close();
  }
});
