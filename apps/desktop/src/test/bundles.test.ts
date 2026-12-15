import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  BAD, BUNDLED, GOOD, TRIAL, VERIFIED, installBundle, isNewer, listInstalled, planLaunch, prune, selectBundle, startTrial, updatesRoot, validVersion,
} from "../bundles.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-bundles-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(tmp, `root-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const APP_FILES = ["apps/desktop/dist/main.js", "apps/desktop/dist/preload.js", "apps/web/dist/index.html", "node_modules/jose/package.json"];

/** An installed bundle directory as installBundle leaves it; `age` orders installs (larger is older). */
function fakeInstalled(root: string, version: string, opts: { age?: number; good?: boolean; bad?: boolean; trialPid?: number; files?: string[] } = {}) {
  const dir = join(root, version);
  for (const f of opts.files ?? APP_FILES) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "x");
  }
  writeFileSync(join(dir, VERIFIED), "a".repeat(64));
  const t = (Date.now() - (opts.age ?? 0) * 1000) / 1000;
  utimesSync(join(dir, VERIFIED), t, t);
  if (opts.good) writeFileSync(join(dir, GOOD), "now");
  if (opts.bad) writeFileSync(join(dir, BAD), "broken");
  if (opts.trialPid !== undefined) writeFileSync(join(dir, TRIAL), String(opts.trialPid));
  return dir;
}

/** A pid that is certainly not running. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

function tarGz(files: Record<string, string>): Buffer {
  const src = join(tmp, `src-${n++}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(src, rel)), { recursive: true });
    writeFileSync(join(src, rel), body);
  }
  return execFileSync("tar", ["-czf", "-", "-C", src, ...Object.keys(files)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}
const manifestFor = (version: string, bytes: Buffer) => ({ version, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
const appArchive = () => tarGz(Object.fromEntries(APP_FILES.map((f) => [f, `// ${f}`])));

test("versions compare by their release stamp; other differing ids count as newer", () => {
  assert.equal(isNewer("20261012T174321-consumer", "20261012T105244-consumer"), true);
  assert.equal(isNewer("20261012T105244-consumer", "20261012T174321-consumer"), false, "a rolled-back core never downgrades");
  assert.equal(isNewer("20261012T105244-consumer", "20261012T105244-consumer"), false);
  assert.equal(isNewer("20261012T105244-b", "20261012T105244-a"), true);
  assert.equal(isNewer("20261012T105244-consumer", BUNDLED), true);
  assert.equal(isNewer("dev-abc123", "dev-def456"), true);
  assert.equal(validVersion("20261012T105244-consumer"), true);
  for (const bad of ["", "..", "../x", "a/b", "a\\b", BUNDLED, ".hidden", "x".repeat(200)]) assert.equal(validVersion(bad), false, bad);
});

test("updates live under %LOCALAPPDATA%\\Apollo\\app-updates on Windows", () => {
  assert.equal(updatesRoot({ LOCALAPPDATA: "C:\\L" }, "win32", "C:\\R"), join("C:\\L", "Apollo", "app-updates"));
  assert.equal(updatesRoot({ APOLLO_UPDATES_DIR: "/u" }, "win32", "/a"), "/u");
  assert.equal(updatesRoot({}, "darwin", "/a"), join("/a", "@apollo", "desktop", "app-updates"));
});

test("selection picks the newest verified bundle and skips bad, half-installed and foreign ones", () => {
  const root = fresh();
  assert.equal(selectBundle(root), null);
  assert.deepEqual(planLaunch(root, "/bundled"), { version: BUNDLED, dir: "/bundled", trial: false });
  fakeInstalled(root, "20261010T000000-a", { age: 30, good: true });
  fakeInstalled(root, "20261011T000000-b", { age: 20, good: true });
  fakeInstalled(root, "20261012T000000-c", { age: 10, bad: true });
  mkdirSync(join(root, "20261013T000000-d")); // no VERIFIED: an install that died
  mkdirSync(join(root, ".tmp-x"));
  assert.equal(selectBundle(root)?.version, "20261011T000000-b");
  const plan = planLaunch(root, "/bundled");
  assert.equal(plan.version, "20261011T000000-b");
  assert.equal(plan.trial, false, "a good bundle is not on trial");
  assert.deepEqual(listInstalled(root).map((b) => b.version), ["20261012T000000-c", "20261011T000000-b", "20261010T000000-a"]);
});

test("a bundle missing files is marked bad and skipped", () => {
  const root = fresh();
  fakeInstalled(root, "v1", { age: 20, good: true });
  const dir = fakeInstalled(root, "v2", { age: 10, files: ["apps/desktop/dist/main.js"] });
  const noJose = fakeInstalled(root, "v3", { age: 5, files: APP_FILES.filter((f) => !f.startsWith("node_modules/")) });
  assert.equal(selectBundle(root)?.version, "v1");
  assert.ok(existsSync(join(dir, BAD)));
  assert.ok(existsSync(join(noJose, BAD)));
});

test("a first start that never finished (TRIAL from a dead process) falls back and marks it bad", () => {
  const root = fresh();
  fakeInstalled(root, "v1", { age: 20, good: true });
  const v2 = fakeInstalled(root, "v2", { age: 10, trialPid: deadPid() });
  assert.equal(planLaunch(root, "/b").version, "v1");
  assert.match(readFileSync(join(v2, BAD), "utf8"), /did not finish/);
});

test("a bundle on trial in another live process is neither judged nor re-trialled", () => {
  const root = fresh();
  const other = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"]);
  try {
    const dir = fakeInstalled(root, "v2", { trialPid: other.pid! });
    const plan = planLaunch(root, "/b");
    assert.equal(plan.version, "v2");
    assert.equal(plan.trial, false);
    assert.ok(!existsSync(join(dir, BAD)));
  } finally {
    other.kill();
  }
});

test("a new bundle starts on trial: loading marks it good, a timeout marks it bad and falls back", async () => {
  const root = fresh();
  fakeInstalled(root, "v1", { age: 20, good: true });
  const v2 = fakeInstalled(root, "v2", { age: 10 });
  const plan = planLaunch(root, "/b");
  assert.deepEqual([plan.version, plan.trial], ["v2", true]);
  const ok = startTrial(plan, () => assert.fail("must not fall back"), 1000);
  assert.equal(readFileSync(join(v2, TRIAL), "utf8"), String(process.pid));
  assert.equal(ok.loaded(), true);
  assert.ok(existsSync(join(v2, GOOD)));
  assert.ok(!existsSync(join(v2, TRIAL)));
  assert.equal(ok.loaded(), false, "settles once");

  const v3 = fakeInstalled(root, "v3", { age: 5 });
  const plan3 = planLaunch(root, "/b");
  assert.equal(plan3.version, "v3");
  const reasons: string[] = [];
  startTrial(plan3, (r) => reasons.push(r), 20);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reasons.length, 1);
  assert.match(reasons[0]!, /did not finish loading/);
  assert.ok(existsSync(join(v3, BAD)));
  assert.equal(planLaunch(root, "/b").version, "v2", "the relaunch picks the previous good bundle");

  const v4 = fakeInstalled(root, "v4", { age: 1 });
  const failed: string[] = [];
  const t4 = startTrial(planLaunch(root, "/b"), (r) => failed.push(r), 10_000);
  t4.failed("the window's renderer exited (crashed)");
  t4.failed("again");
  assert.deepEqual(failed, ["the window's renderer exited (crashed)"]);
  assert.ok(existsSync(join(v4, BAD)));
  assert.equal(t4.loaded(), false);
});

test("pruning keeps the two newest usable bundles plus the running one; bad ones keep only their marker", () => {
  const root = fresh();
  fakeInstalled(root, "v1", { age: 50, good: true });
  fakeInstalled(root, "v2", { age: 40, good: true });
  fakeInstalled(root, "v3", { age: 30, good: true });
  fakeInstalled(root, "v4", { age: 20, bad: true });
  fakeInstalled(root, "v5", { age: 10 });
  mkdirSync(join(root, "v6")); // unfinished
  const staleTmp = join(root, ".tmp-v7-old");
  mkdirSync(staleTmp);
  const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
  utimesSync(staleTmp, old, old);
  mkdirSync(join(root, ".tmp-v8-new"));
  const removed = prune(root, ["v1"]);
  assert.deepEqual(removed.sort(), [".tmp-v7-old", "v2", "v6"]);
  assert.deepEqual(readdirSync(root).sort(), [".tmp-v8-new", "v1", "v3", "v4", "v5"]);
  assert.deepEqual(readdirSync(join(root, "v4")), [BAD]);
  assert.equal(selectBundle(root)?.version, "v5");
});

test("install verifies, unpacks, renames into place and only then writes VERIFIED", async () => {
  const root = fresh();
  const bytes = appArchive();
  const m = manifestFor("20261012T174321-consumer", bytes);
  const dir = await installBundle(root, m, bytes);
  assert.equal(dir, join(root, m.version));
  assert.equal(readFileSync(join(dir, VERIFIED), "utf8"), m.sha256);
  for (const f of APP_FILES) assert.ok(existsSync(join(dir, f)), f);
  assert.deepEqual(readdirSync(root), [m.version], "no temp files left");
  assert.equal(selectBundle(root)?.version, m.version);
  assert.equal(await installBundle(root, m, bytes), dir, "installing the same bundle again is a no-op");
});

test("a failed verify or unpack leaves nothing installed", async () => {
  const root = fresh();
  const bytes = appArchive();
  const m = manifestFor("v1", bytes);
  await assert.rejects(installBundle(root, { ...m, sha256: "0".repeat(64) }, bytes), /sha256 mismatch/);
  await assert.rejects(installBundle(root, { ...m, size: m.size + 1 }, bytes), /size mismatch/);
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 20] ^= 0xff;
  await assert.rejects(installBundle(root, m, corrupt), /sha256 mismatch/);
  const garbage = Buffer.from("not a tarball at all");
  await assert.rejects(installBundle(root, manifestFor("v2", garbage), garbage), /unpack failed/);
  const partial = tarGz({ "apps/web/dist/index.html": "x" });
  await assert.rejects(installBundle(root, manifestFor("v3", partial), partial), /missing apps\/desktop\/dist\/main.js/);
  const noJose = tarGz(Object.fromEntries(APP_FILES.filter((f) => !f.startsWith("node_modules/")).map((f) => [f, "x"])));
  await assert.rejects(installBundle(root, manifestFor("v4", noJose), noJose), /missing node_modules\/jose\/package.json/);
  await assert.rejects(installBundle(root, manifestFor("../evil", bytes), bytes), /invalid version/);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(selectBundle(root), null);
});

test("install refuses a version marked bad or one installed with different contents", async () => {
  const root = fresh();
  fakeInstalled(root, "v1", { bad: true });
  const bytes = appArchive();
  await assert.rejects(installBundle(root, manifestFor("v1", bytes), bytes), /marked bad/);
  fakeInstalled(root, "v2");
  await assert.rejects(installBundle(root, manifestFor("v2", bytes), bytes), /different contents/);
  assert.deepEqual(readdirSync(root).sort(), ["v1", "v2"]);
});
