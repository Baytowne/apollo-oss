// Shared helpers for smoke.mjs / e2e.mjs: start the built core on a temp home and talk JSON-RPC to it.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = resolve(coreDir, "../..");

export function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

/** Aborts the whole script if it runs longer than `ms`. */
export function deadline(ms) {
  setTimeout(() => fail(`timed out after ${ms} ms`), ms).unref();
}

export async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** Ids of the repo's own plugins, so scripts can disable them and run hermetically. */
export function repoPluginIds() {
  const dir = join(repoRoot, "plugins");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((d) => join(dir, d, "apollo.plugin.json"))
    .filter((p) => existsSync(p))
    .map((p) => JSON.parse(readFileSync(p, "utf8")).id);
}

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Starts `dist/bin.js` with `config` on a fresh temp home; resolves once it prints its listening line. */
export async function startCore(config) {
  const home = tempDir("apollo-home-");
  // `token: null` keeps tokenless direct-loopback hellos; without the key the core's first start writes a random token.
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: null, ...config }, null, 2));
  const port = await freePort();
  const proc = spawn(process.execPath, [join(coreDir, "dist/bin.js"), "--home", home, "--port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const url = await new Promise((resolveUrl, reject) => {
    const onData = (chunk) => {
      log += chunk.toString();
      const m = /\[apollo:core\] listening (ws:\/\/\S+\/rpc)/.exec(log);
      if (m) resolveUrl(m[1]);
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => reject(new Error(`core exited with ${code}:\n${log}`)));
  });
  proc.stdout.on("data", (c) => process.stderr.write(c));
  proc.stderr.on("data", (c) => process.stderr.write(c));
  return {
    url,
    httpBase: url.replace(/^ws:/, "http:").replace(/\/rpc$/, ""),
    async stop() {
      proc.removeAllListeners("exit");
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

/** Minimal JSON-RPC client over the global WebSocket; `events` collects every pushed envelope. */
export async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r, reject) => {
    ws.addEventListener("open", r, { once: true });
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  const waiters = [];
  ws.addEventListener("message", (msg) => {
    const data = JSON.parse(String(msg.data));
    if (data.method === "event") {
      events.push(data.params);
      for (const w of [...waiters])
        if (w.pred(data.params)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(data.params);
        }
      return;
    }
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.error) p.reject(Object.assign(new Error(`${data.error.message} (${data.error.data?.code ?? data.error.code})`), { rpc: data.error }));
    else p.resolve(data.result);
  });
  return {
    events,
    call(method, params = {}) {
      const id = nextId++;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return new Promise((resolveCall, reject) => pending.set(id, { resolve: resolveCall, reject }));
    },
    /** Resolves with the first received (or already received) envelope matching `pred`. */
    waitFor(pred) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolveWait) => waiters.push({ pred, resolve: resolveWait }));
    },
    close() {
      ws.close();
    },
  };
}
