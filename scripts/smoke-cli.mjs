#!/usr/bin/env node
// Smoke test for a packaged terminal client folder (the archive's apollo-cli/, extracted anywhere):
//   node scripts/smoke-cli.mjs <apollo-cli dir> [<version>]
// 1. bin/apollo(.exe) --version says `apollo <version>`.
// 2. The bundled engine (core/node + core/app/packages/core/dist/bin.js) boots on a temporary home and a free port,
//    answers hello with that home's token, and takes `bayid/token/set` (the shared-models hand-over) from it.
// 3. `apollo -p` with that home starts the bundled core itself and fails cleanly: the core offers no models.
// The temporary home is deleted and every core it started is stopped. It never reads the owner's sign-in (a
// throwaway credential service) or home. Prints CLI_SMOKE_OK, or CLI_SMOKE_FAILED: <reason> and exits 1.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [dirArg, version] = process.argv.slice(2);
if (!dirArg) {
  console.error("usage: node scripts/smoke-cli.mjs <apollo-cli dir> [<version>]");
  process.exit(2);
}
const top = resolve(dirArg);
const win = process.platform === "win32";
const exe = join(top, "bin", win ? "apollo.exe" : "apollo");
const node = join(top, "core", win ? "node.exe" : "node");
const bin = join(top, "core", "app", "packages", "core", "dist", "bin.js");
// Plugins that would reach outside services, and the built-in model providers that find models by themselves (a local
// Ollama on 127.0.0.1:11434, keys in the environment); the rest (terminal sessions with node-pty, git, code navigation)
// load. model-bayuniverse stays on: it only offers models handed over with bayid/token/set, and this sends none.
const OFF = ["image-fal", "image-generate", "mcp-bridge", "hindsight-memory", "window-view", "browser-tools", "live-browser", "ssh-connections", "model-ollama", "model-openrouter", "model-anthropic", "model-litellm"];
const home = mkdtempSync(join(tmpdir(), "apollo-cli-smoke-"));
const children = [];
const env = { ...process.env, APOLLO_HOME: home, APOLLO_CLI_SECRET_SERVICE: `apollo-cli-smoke-${randomBytes(6).toString("hex")}`, APOLLO_NO_UPDATES: "1", PI_NATIVES_DIR: join(home, "natives") };
delete env.APOLLO_CORE_BIN;
delete env.APOLLO_NODE;

function fail(reason) {
  console.log(`CLI_SMOKE_FAILED: ${reason}`);
  cleanup();
  process.exit(1);
}
function cleanup() {
  for (const c of children) if (c.exitCode === null) killTree(c.pid);
  // A Windows core may hold its log open for a moment after it is killed.
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch {
      spawnSync(process.execPath, ["-e", "setTimeout(()=>{},250)"]);
    }
  }
}
function killTree(pid) {
  if (win) spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
  else try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
}
const freePort = () =>
  new Promise((ok, no) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on("error", no);
  });
const portFree = (port) =>
  new Promise((ok) => {
    const s = createServer().once("error", () => ok(false)).listen(port, "127.0.0.1", () => s.close(() => ok(true)));
  });

/** hello, then each call in order, on one socket; resolves with the results. */
function rpc(url, token, calls, timeoutMs = 15_000) {
  return new Promise((ok, no) => {
    const ws = new WebSocket(url);
    const results = [];
    let i = -1;
    const timer = setTimeout(() => (ws.close(), no(new Error("timed out"))), timeoutMs);
    const next = () => {
      i++;
      const [method, params] = i === 0 ? ["hello", { protocolVersion: 1, token }] : (calls[i - 1] ?? []);
      if (!method) return clearTimeout(timer), ws.close(), ok(results);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params }));
    };
    ws.onopen = next;
    ws.onerror = () => (clearTimeout(timer), no(new Error(`could not reach ${url}`)));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id !== i + 1) return;
      if (m.error) return clearTimeout(timer), ws.close(), no(new Error(`${i === 0 ? "hello" : calls[i - 1][0]}: ${m.error.message}`));
      results.push(m.result);
      next();
    };
  });
}

try {
  for (const f of [exe, node, bin, join(top, "account.json")]) if (!existsSync(f)) fail(`${f} is missing`);

  // 1. The launcher.
  const v = spawnSync(exe, ["--version"], { encoding: "utf8", env });
  const said = `${v.stdout ?? ""}`.trim();
  if (v.status !== 0 || !said.startsWith("apollo ")) fail(`apollo --version: exit ${v.status} "${said || v.stderr}"`);
  if (version && said !== `apollo ${version}`) fail(`apollo --version says "${said}", not "apollo ${version}"`);
  console.log(`launcher: ${said}`);

  // 2. The bundled engine on its own.
  const port = await freePort();
  const token = randomBytes(24).toString("base64url");
  writeFileSync(join(home, "config.json"), `${JSON.stringify({ port, token, plugins: { disabled: OFF } }, null, 2)}\n`);
  const core = spawn(node, [bin, "--home", home], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(core);
  let log = "";
  core.stdout.on("data", (d) => (log += d));
  core.stderr.on("data", (d) => (log += d));
  const url = `ws://127.0.0.1:${port}/rpc`;
  let info = null;
  for (const end = Date.now() + 60_000; Date.now() < end && core.exitCode === null; ) {
    try {
      [info] = await rpc(url, token, [], 3000);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (!info) fail(`the bundled core did not answer hello within 60 s (exit ${core.exitCode}): ${log.trim().split("\n").slice(-8).join(" | ")}`);
  console.log(`bundled core: hello ok (core ${info.serverVersion}, ${info.plugins?.length ?? 0} plugins) on port ${port}`);
  await rpc(url, randomBytes(8).toString("hex"), [], 5000).then(
    () => fail("the core accepted a wrong token"),
    () => {},
  );
  const [, handed, models] = await rpc(url, token, [["bayid/token/set", { token: null }], ["models/list", {}]]).catch((e) => fail(`after hello: ${e.message}`));
  console.log(`bundled core: bayid/token/set ${JSON.stringify(handed)}, ${models.models.length} models`);
  // A model here would answer step 3's prompt for real; stop before sending anything.
  if (models.models.length > 0) fail(`the core found ${models.models.length} models (${[...new Set(models.models.map((m) => m.provider))].join(", ")}) with every provider off`);
  killTree(core.pid);
  for (const end = Date.now() + 15_000; Date.now() < end && !(await portFree(port)); ) await new Promise((r) => setTimeout(r, 200));

  // 3. The launcher starts that engine itself; with no provider there is nothing to run the prompt on.
  const p = spawnSync(exe, ["-p", "say hi", "--cwd", home], { encoding: "utf8", env, timeout: 120_000 });
  const out = `${p.stdout ?? ""}${p.stderr ?? ""}`.trim();
  console.log(`apollo -p: exit ${p.status}: ${out.split("\n").slice(-3).join(" | ")}`);
  if (p.status === 0) fail("apollo -p succeeded with no provider configured");
  if (p.error) fail(`apollo -p did not finish: ${p.error.message}`);
  if (!/model/i.test(out)) fail("apollo -p failed, but not for want of a model");
  if (!(await portFree(port))) fail(`a core still holds port ${port} after apollo -p exited`);
  cleanup();
  console.log("CLI_SMOKE_OK");
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
