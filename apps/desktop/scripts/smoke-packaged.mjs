// Fresh-profile smoke of a packaged Apollo, in a new desktop profile, core home and updates folder (all temporary).
//
//   node apps/desktop/scripts/smoke-packaged.mjs <...\Apollo.exe>
//     The whole app, on an invisible Windows desktop (no window shown, no focus taken), driven over the DevTools protocol:
//     the window's bridge must name the core the app started, that core must answer hello with the app's token and
//     list the bundled plugins, and quitting the app must stop it.
//   ELECTRON_RUN_AS_NODE=1 Apollo.app/Contents/MacOS/Apollo apps/desktop/scripts/smoke-packaged.mjs --core-only <Apollo.app>
//     No window: the app's own binary and core.js prepare a fresh home and start the bundled core, then hello as above.
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const coreOnly = process.argv[2] === "--core-only";
const target = resolve(process.argv[coreOnly ? 3 : 2] ?? "");
const temp = mkdtempSync(join(tmpdir(), "apollo-smoke-"));
const home = join(temp, "home");
const fail = (message) => {
  console.error(`SMOKE_FAIL: ${message}`);
  process.exitCode = 1;
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}

/** One JSON-RPC session over the core's WebSocket. */
async function rpc(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(`${m.error.code}: ${m.error.message}`));
    else p.resolve(m.result);
  };
  await new Promise((ok, ko) => ((ws.onopen = ok), (ws.onerror = () => ko(new Error(`cannot connect to ${url}`)))));
  return {
    call: (method, params = {}) => {
      const { promise, resolve: ok, reject } = Promise.withResolvers();
      pending.set(++id, { resolve: ok, reject });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return promise;
    },
    close: () => ws.close(),
  };
}

async function until(what, ms, probe) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (e) {
      if (Date.now() > end) throw new Error(`${what}: ${e.message}`);
    }
    if (Date.now() > end) throw new Error(`${what}: timed out`);
    await sleep(500);
  }
}

/** hello with the token, then the plugin roster; a wrong token must be refused. */
async function checkCore(url, token, appRoot) {
  const intruder = await rpc(url);
  await intruder.call("hello", { protocolVersion: 1, token: "not-the-token" }).then(
    () => fail("the core accepted a wrong token"),
    (e) => console.log(`SMOKE_WRONG_TOKEN_REFUSED: ${e.message}`),
  );
  intruder.close();
  const client = await rpc(url);
  const hello = await client.call("hello", { protocolVersion: 1, token });
  client.close();
  console.log(`SMOKE_HELLO: serverVersion ${hello.serverVersion}, protocol ${hello.protocolVersion}, ${hello.plugins.length} plugins`);
  for (const p of hello.plugins) console.log(`  ${p.id.padEnd(22)} ${p.state.padEnd(9)} ${p.error ?? ""}`);
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  const disabled = config.plugins?.disabled ?? [];
  console.log(`SMOKE_FRESH_CONFIG: port ${config.port}, token ${config.token ? `${config.token.length} chars` : "MISSING"}, disabled [${disabled.join(", ")}]`);
  const shipped = createRequire(join(appRoot, "apps/desktop/dist/core.js"))("./core.js").freshDisabled(appRoot);
  if (disabled.join() !== shipped.join()) fail("the fresh home did not get the default plugin set");
  for (const p of hello.plugins) {
    if (disabled.includes(p.id) && p.state !== "disabled") fail(`${p.id} should start disabled`);
    if (!disabled.includes(p.id) && p.state !== "active") fail(`${p.id} is ${p.state}: ${p.error}`);
  }
  return hello;
}

async function closed(url) {
  await until("core still listening after quit", 15_000, async () => {
    try {
      (await rpc(url)).close();
      return false;
    } catch {
      return true;
    }
  });
  console.log("SMOKE_CORE_STOPPED");
}

try {
  if (coreOnly) {
    // Under the app's binary in Node mode, so spawnLocalCore starts the core exactly as the app does.
    const appRoot = join(target, "Contents/Resources/app");
    const { freshDisabled, prepareLocalCore, spawnLocalCore } = createRequire(join(appRoot, "apps/desktop/dist/core.js"))("./core.js");
    const local = await prepareLocalCore(home, undefined, freshDisabled(appRoot));
    const child = spawnLocalCore(appRoot, local);
    const url = `ws://127.0.0.1:${local.port}/rpc`;
    try {
      await until("core never answered", 60_000, () => checkCore(url, local.token, appRoot));
    } finally {
      child.kill();
      await once(child, "exit");
    }
    await closed(url);
    console.log(readFileSync(join(home, "logs/desktop-core.log"), "utf8").split("\n").filter((l) => /listening|error|warn/i.test(l)).join("\n"));
  } else {
    if (process.platform !== "win32") throw new Error("the windowed smoke runs on Windows; use --core-only elsewhere");
    const accountBuild = existsSync(join(dirname(target), "resources/app/account.json"));
    const cdp = await freePort();
    const env = { ...process.env, APOLLO_HOME: home, APOLLO_UPDATES_DIR: join(temp, "updates") };
    delete env.ELECTRON_RUN_AS_NODE;
    // Software rendering: on the hidden desktop the graphics process cannot get the card while something else is
    // using it (a game, a video encode), and the window then never loads. The smoke checks the app, not the GPU.
    const args = `--user-data-dir="${join(temp, "profile")}" --remote-debugging-port=${cdp} --disable-gpu`;
    const launcher = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "launch-hidden.ps1"), "-Exe", target, "-Arguments", args], { env, stdio: ["ignore", "pipe", "inherit"] });
    launcher.stdout.on("data", (b) => process.stdout.write(b));
    const exited = once(launcher, "exit");
    try {
      const page = await until("app window never loaded", 60_000, async () => {
        const list = await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json();
        return list.find((t) => t.type === "page" && t.url.startsWith("file:"));
      });
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await once(ws, "open");
      let n = 0;
      const evaluate = async (expression) => {
        const id = ++n;
        ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
        for (;;) {
          const [{ data }] = await once(ws, "message");
          const m = JSON.parse(data);
          if (m.id !== id) continue;
          if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? "evaluate failed");
          return m.result.result.value;
        }
      };
      // The page target appears before its preload bridge is ready when the PC is busy; wait for the bridge itself.
      await until("the preload bridge never appeared", 30_000, async () => {
        try {
          return await evaluate("typeof window.apollo?.getSettings === 'function'");
        } catch {
          return false;
        }
      });
      const settings = await evaluate("window.apollo.getSettings()");
      console.log(`SMOKE_BRIDGE: coreUrl ${settings.coreUrl}, token ${settings.token ? `${settings.token.length} chars` : "none"}`);
      await until("core never answered", 60_000, () => checkCore(settings.coreUrl, settings.token, join(dirname(target), "resources/app")));
      const shown = await until("window never connected", 30_000, async () => {
        const text = await evaluate("document.body.innerText");
        // A public build (account.json beside its app) holds its window on the Bay ID sign-in screen, whose status
        // reads "Sign in needed" instead of "Connected"; the core itself was checked just above.
        const reached = /\bConnected\b/.test(text) || (accountBuild && /\bSign in needed\b/.test(text));
        return reached && !/unauthori[sz]ed|cannot connect|disconnected|connecting/i.test(text) ? text : false;
      });
      console.log(`SMOKE_WINDOW: ${JSON.stringify(shown.replace(/\s+/g, " ").slice(0, 240))}`);
      const browser = await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json();
      const control = new WebSocket(browser.webSocketDebuggerUrl);
      await once(control, "open");
      control.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      const quitTimer = setTimeout(() => fail("the app did not quit"), 20_000);
      await exited;
      clearTimeout(quitTimer);
      console.log("SMOKE_APP_QUIT");
      await closed(settings.coreUrl);
    } finally {
      if (launcher.exitCode === null) spawn("taskkill", ["/T", "/F", "/PID", String(launcher.pid)]);
    }
    console.log(readFileSync(join(home, "logs/desktop-core.log"), "utf8").split("\n").filter((l) => /listening|error|warn/i.test(l)).join("\n"));
  }
  if (!process.exitCode) console.log("SMOKE_OK");
} catch (e) {
  fail(e.message);
} finally {
  if (process.env.SMOKE_KEEP) console.log(`SMOKE_TEMP: ${temp}`);
  else {
    // A killed app can hold its profile folder a little longer on Windows. A leftover temp folder is not a failed
    // smoke, and throwing here would hide the real result.
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (e) {
      console.log(`SMOKE_TEMP_LEFT: ${temp} (${e.code ?? e.message})`);
    }
  }
}
