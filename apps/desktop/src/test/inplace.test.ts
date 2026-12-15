import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BAD, GOOD, TRIAL, VERIFIED, planLaunch } from "../bundles.js";
import { applyInPlace, applyMode, mainFingerprint, runningOnTrial, webIndexOf, type WebHost } from "../inplace.js";
import { Updater, type UpdateSource } from "../updater.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-inplace-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

const MAIN = {
  "apps/desktop/dist/main.js": "require('./auth.js')",
  "apps/desktop/dist/preload.js": "preload",
  "apps/desktop/dist/auth.js": "auth",
  "apps/desktop/dist/bundles.js": "bundles",
  "node_modules/jose/package.json": '{"version":"6.2.12"}',
  "node_modules/jose/dist/index.js": "jose",
};

/** An app root: main-process files plus a web app tagged `web`; `extra` overrides or adds files. */
function appRoot(web: string, extra: Record<string, string> = {}, at = join(tmp, `app-${n++}`)) {
  for (const [f, body] of Object.entries({ ...MAIN, "apps/web/dist/index.html": `<p>${web}</p>`, "apps/web/dist/assets/app.js": web, ...extra })) {
    mkdirSync(dirname(join(at, f)), { recursive: true });
    writeFileSync(join(at, f), body);
  }
  return at;
}

function installed(root: string, version: string, web: string, extra: Record<string, string> = {}) {
  const dir = appRoot(web, extra, join(root, version));
  writeFileSync(join(dir, VERIFIED), "a".repeat(64));
  return dir;
}

test("main-process files decide: a web-only change reloads, any main, preload or jose change relaunches", () => {
  const running = appRoot("v1");
  assert.equal(mainFingerprint(running), mainFingerprint(appRoot("v2")), "web files are not part of the fingerprint");
  assert.equal(applyMode(running, appRoot("v2")), "reload");
  // Maps, declarations and tests are never loaded, so they do not count.
  assert.equal(applyMode(running, appRoot("v2", { "apps/desktop/dist/main.js.map": "{}", "apps/desktop/dist/main.d.ts": "x", "apps/desktop/dist/test/a.test.js": "t" })), "reload");
  assert.equal(applyMode(running, appRoot("v2", { "apps/desktop/dist/main.js": "changed" })), "relaunch");
  assert.equal(applyMode(running, appRoot("v2", { "apps/desktop/dist/preload.js": "changed" })), "relaunch");
  assert.equal(applyMode(running, appRoot("v2", { "apps/desktop/dist/updater.js": "a new module" })), "relaunch", "an added main module");
  assert.equal(applyMode(running, appRoot("v2", { "node_modules/jose/dist/index.js": "jose 7" })), "relaunch");
  assert.equal(applyMode(running, join(tmp, "missing")), "relaunch", "an unreadable bundle never reloads");
  assert.equal(applyMode(running, appRoot("v2"), true), "relaunch", "while the running bundle is still on trial");
});

test("a running bundle without GOOD is on trial; the installer's copy never is", () => {
  const root = join(tmp, `root-${n++}`);
  const dir = installed(root, "20261012T105244-consumer", "v1");
  assert.equal(runningOnTrial(dir, "20261012T105244-consumer"), true);
  writeFileSync(join(dir, GOOD), "now");
  assert.equal(runningOnTrial(dir, "20261012T105244-consumer"), false);
  assert.equal(runningOnTrial(appRoot("x"), "bundled"), false);
});

/** A window whose loads succeed unless the path is in `failing`; `hang` paths never finish. `close()` destroys it. */
function fakeWindow(opts: { failing?: string[]; hang?: string[] } = {}) {
  const loads: string[] = [];
  let destroyed = false;
  let cut: ((e: Error) => void) | null = null;
  const host: WebHost = {
    loadFile(path) {
      // Electron throws synchronously on a destroyed BrowserWindow.
      if (destroyed) throw new TypeError("Object has been destroyed");
      loads.push(path);
      if (opts.hang?.includes(path)) return new Promise((_, reject) => (cut = reject));
      if (opts.failing?.includes(path)) return Promise.reject(new Error("ERR_FILE_NOT_FOUND"));
      return Promise.resolve();
    },
    isDestroyed: () => destroyed,
  };
  /** Closing the window aborts the load under way, as Electron's loadFile does (ERR_ABORTED). */
  const close = () => {
    destroyed = true;
    cut?.(new Error("ERR_ABORTED (-3) loading 'file:///index.html'"));
  };
  return { host, loads, close };
}

test("in-place apply loads the new web root into the same window, marks it good and the next launch picks it", async () => {
  let settled = 0;
  const root = join(tmp, `root-${n++}`);
  const old = installed(root, "20261012T105244-consumer", "v1");
  writeFileSync(join(old, GOOD), "x");
  const next = installed(root, "20261012T174321-consumer", "v2");
  const { host, loads } = fakeWindow();
  const roots: string[] = [];
  const result = await applyInPlace({ host, onSettled: () => settled++, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: webIndexOf(old), onWebRoot: (i) => roots.push(i) });
  assert.deepEqual(result, { ok: true, version: "20261012T174321-consumer" });
  assert.deepEqual(loads, [webIndexOf(next)], "one load, no relaunch");
  assert.deepEqual(roots, [webIndexOf(next)]);
  assert.ok(existsSync(join(next, GOOD)));
  assert.ok(!existsSync(join(next, TRIAL)), "the trial marker is gone once it loaded");
  assert.ok(!existsSync(join(root, ".active")), "nothing beside the bundles: the loader's own selection is the record");
  assert.equal(settled, 1, "drafts are cleared only once the swap is good");
  assert.equal(planLaunch(root, "/bundled").version, "20261012T174321-consumer", "the loader's normal selection picks the same bundle");
  assert.equal(planLaunch(root, "/bundled").trial, false);
});

test("a swap that fails to load marks the bundle bad and loads the previous web root back", async () => {
  let settled = 0;
  const root = join(tmp, `root-${n++}`);
  const old = installed(root, "20261012T105244-consumer", "v1");
  writeFileSync(join(old, GOOD), "x");
  const next = installed(root, "20261012T174321-consumer", "v2");
  const { host, loads } = fakeWindow({ failing: [webIndexOf(next)] });
  const roots: string[] = [];
  const result = await applyInPlace({ host, onSettled: () => settled++, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: webIndexOf(old), onWebRoot: (i) => roots.push(i) });
  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /failed to load \(ERR_FILE_NOT_FOUND\)/);
  assert.deepEqual(loads, [webIndexOf(next), webIndexOf(old)]);
  assert.deepEqual(roots, [webIndexOf(next), webIndexOf(old)], "IPC trust follows the page back");
  assert.ok(existsSync(join(next, BAD)));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, 1, "the previous page loaded back, then the drafts are cleared");
  assert.equal(planLaunch(root, "/bundled").version, "20261012T105244-consumer", "the next launch stays on the previous bundle");
});

test("a swap that never finishes loading times out into the same fallback", async () => {
  let settled = 0;
  const root = join(tmp, `root-${n++}`);
  const old = appRoot("bundled-web");
  const next = installed(root, "20261012T174321-consumer", "v2");
  const { host, loads } = fakeWindow({ hang: [webIndexOf(next)] });
  const result = await applyInPlace({ host, onSettled: () => settled++, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: webIndexOf(old), timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /did not finish loading/);
  assert.deepEqual(loads, [webIndexOf(next), webIndexOf(old)]);
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, 1, "not cleared while the new page was up; cleared once the previous page is back");
  assert.ok(existsSync(join(next, BAD)));
  assert.equal(planLaunch(root, "/bundled").version, "bundled");
});

test("closing the window mid-swap abandons it: no BAD, no TRIAL, and the destroyed window is never loaded", async () => {
  const root = join(tmp, `root-${n++}`);
  const old = installed(root, "20261012T105244-consumer", "v1");
  writeFileSync(join(old, GOOD), "x");
  const next = installed(root, "20261012T174321-consumer", "v2");
  const { host, loads, close } = fakeWindow({ hang: [webIndexOf(next)] });
  const roots: string[] = [];
  const logs: string[] = [];
  let settled = 0;
  const pending = applyInPlace({ host, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: webIndexOf(old), onWebRoot: (i) => roots.push(i), onSettled: () => settled++, log: (m) => logs.push(m) });
  assert.ok(existsSync(join(next, TRIAL)));
  close();
  const result = await pending;
  assert.deepEqual(result, { ok: false, reason: "the window was closed", abandoned: true });
  assert.deepEqual(loads, [webIndexOf(next)], "no fallback load into the destroyed window");
  assert.deepEqual(roots, [webIndexOf(next), webIndexOf(old)], "a later window opens the last known good web root");
  assert.ok(!existsSync(join(next, BAD)), "a good bundle is not refused for a closed window");
  assert.ok(!existsSync(join(next, TRIAL)));
  assert.equal(settled, 0);
  assert.ok(logs.some((m) => /abandoned/.test(m)));
  // Still untried: the next launch gives it its own trial.
  const plan = planLaunch(root, "/bundled");
  assert.equal(plan.version, "20261012T174321-consumer");
  assert.equal(plan.trial, true);
});

test("a window closed while the swap times out is abandoned too", async () => {
  const root = join(tmp, `root-${n++}`);
  const next = installed(root, "20261012T174321-consumer", "v2");
  let destroyed = false;
  const host: WebHost = {
    loadFile: () => new Promise(() => {}),
    isDestroyed: () => destroyed,
  };
  const pending = applyInPlace({ host, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: "/old/index.html", timeoutMs: 20 });
  destroyed = true;
  assert.equal((await pending as { abandoned?: true }).abandoned, true);
  assert.ok(!existsSync(join(next, BAD)));
  assert.ok(!existsSync(join(next, TRIAL)));
});

test("a fallback load that throws synchronously is logged, not an uncaught exception", async () => {
  const root = join(tmp, `root-${n++}`);
  const next = installed(root, "20261012T174321-consumer", "v2");
  const logs: string[] = [];
  const host: WebHost = {
    loadFile: (path) => {
      if (path === "/old/index.html") throw new TypeError("Object has been destroyed");
      return Promise.reject(new Error("ERR_FAILED"));
    },
    isDestroyed: () => false,
  };
  const result = await applyInPlace({ host, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: "/old/index.html", log: (m) => logs.push(m) });
  assert.equal(result.ok, false);
  assert.ok(existsSync(join(next, BAD)), "the new page really failed to load");
  assert.ok(logs.some((m) => /could not load the previous web app back: Object has been destroyed/.test(m)));
});

test("a crash during the swap leaves TRIAL, which the next launch marks bad", async () => {
  const root = join(tmp, `root-${n++}`);
  const next = installed(root, "20261012T174321-consumer", "v2");
  const { host } = fakeWindow({ hang: [webIndexOf(next)] });
  const pending = applyInPlace({ host, bundle: { version: "20261012T174321-consumer", dir: next }, previousIndex: "/old/index.html", timeoutMs: 50 });
  assert.equal(readFileSync(join(next, TRIAL), "utf8"), String(process.pid));
  // As a later process sees it once this one is gone: the TRIAL pid is dead.
  writeFileSync(join(next, TRIAL), "999999999");
  assert.equal(planLaunch(root, "/bundled").version, "bundled");
  assert.ok(existsSync(join(next, BAD)));
  assert.equal((await pending).ok, false);
});

test("the updater reports how a ready update applies, and adopt() makes an in-place update current", async () => {
  const root = join(tmp, `root-${n++}`);
  installed(root, "20261012T174321-consumer", "v2");
  const source: UpdateSource = {
    manifest: async () => ({ version: "20261012T174321-consumer", sha256: "a".repeat(64), size: 10 }),
    chunk: async () => { throw new Error("no download expected"); },
    close: () => {},
  };
  const modes: string[] = [];
  const u = new Updater({ root, current: "20261012T105244-consumer", connect: async () => source, applyMode: (v) => (modes.push(v), "reload") });
  const ready = await u.check();
  assert.equal(ready.status, "ready");
  assert.equal(ready.apply, "reload");
  assert.deepEqual(modes, ["20261012T174321-consumer"]);
  u.adopt("20261012T174321-consumer");
  assert.deepEqual({ current: u.get().current, status: u.get().status, available: u.get().available, apply: u.get().apply },
    { current: "20261012T174321-consumer", status: "up-to-date", available: null, apply: null });
  assert.equal((await u.check()).status, "up-to-date", "the adopted version is no longer an update");

  const throwing = new Updater({ root, current: "20261012T105244-consumer", connect: async () => source, applyMode: () => { throw new Error("EACCES"); } });
  assert.equal((await throwing.check()).apply, "relaunch", "a comparison that fails relaunches");
  const plain = new Updater({ root, current: "20261012T105244-consumer", connect: async () => source });
  assert.equal((await plain.check()).apply, "relaunch", "without a comparison it relaunches as before");
});
