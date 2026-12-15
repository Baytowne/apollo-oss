import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BAD, GOOD, REQUIRED, VERIFIED, planLaunch } from "../bundles.js";
import { Updater, type UpdateSource, type UpdateState } from "../updater.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-updater-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(tmp, `root-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function archive(tag: string): Buffer {
  const src = join(tmp, `src-${n++}`);
  for (const f of REQUIRED) {
    mkdirSync(dirname(join(src, f)), { recursive: true });
    writeFileSync(join(src, f), `// ${tag} ${f}\n${"x".repeat(3000)}${Math.random()}`);
  }
  return execFileSync("tar", ["-czf", "-", "-C", src, "apps", "node_modules"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}

/** A core serving `bytes` as `version`, with chunk sizes it picks itself (like the real one caps them). */
function fakeCore(version: string, bytes: Buffer, opts: { sha256?: string; maxChunk?: number; tamper?: boolean } = {}) {
  const calls: string[] = [];
  let closed = 0;
  const sha256 = opts.sha256 ?? createHash("sha256").update(bytes).digest("hex");
  const source: UpdateSource = {
    async manifest() {
      calls.push("manifest");
      return { version, sha256, size: bytes.length };
    },
    async chunk(v, offset, limit) {
      calls.push(`chunk ${offset}`);
      const end = Math.min(bytes.length, offset + Math.min(limit, opts.maxChunk ?? limit));
      let data = bytes.subarray(offset, end);
      if (opts.tamper && offset === 0) data = Buffer.from(data.map((b, i) => (i === 10 ? b ^ 1 : b)));
      return { version: v, offset, size: bytes.length, dataBase64: data.toString("base64"), done: end === bytes.length };
    },
    close: () => void closed++,
  };
  return { source, calls, closed: () => closed };
}

function updater(root: string | null, current: string, core: { source: UpdateSource }) {
  const seen: UpdateState[] = [];
  const u = new Updater({ root, current, connect: async () => core.source, onChange: (s) => seen.push(s), now: () => 1234 });
  return { u, seen };
}

test("a newer release is downloaded in chunks, verified, installed and reported ready; no restart", async () => {
  const root = fresh();
  const bytes = archive("new");
  const core = fakeCore("20261012T174321-consumer", bytes, { maxChunk: 1000 });
  const { u, seen } = updater(root, "20261012T105244-consumer", core);
  const state = await u.check();
  assert.equal(state.status, "ready");
  assert.equal(state.available, "20261012T174321-consumer");
  assert.equal(state.lastCheckedAt, 1234);
  assert.ok(core.calls.filter((c) => c.startsWith("chunk")).length > 1, "downloaded in more than one chunk");
  assert.equal(core.closed(), 1);
  assert.ok(seen.some((s) => s.status === "downloading" && s.progress !== null && s.progress > 0 && s.progress < 1));
  const dir = join(root, "20261012T174321-consumer");
  assert.equal(readFileSync(join(dir, VERIFIED), "utf8"), createHash("sha256").update(bytes).digest("hex"));
  assert.equal(planLaunch(root, "/b").version, "20261012T174321-consumer", "the next launch uses it");

  // A second check finds it installed without downloading again.
  core.calls.length = 0;
  assert.equal((await u.check()).status, "ready");
  assert.deepEqual(core.calls, ["manifest"]);
});

test("the same or an older release is up to date and downloads nothing", async () => {
  const root = fresh();
  for (const served of ["20261012T105244-consumer", "20261011T000000-consumer"]) {
    const core = fakeCore(served, archive("x"));
    const { u } = updater(root, "20261012T105244-consumer", core);
    const s = await u.check();
    assert.equal(s.status, "up-to-date");
    assert.deepEqual(core.calls, ["manifest"]);
  }
  assert.deepEqual(readdirSync(root), []);
});

test("a hash mismatch or a tampered chunk fails the check and leaves nothing installed", async () => {
  const root = fresh();
  const bytes = archive("bad");
  for (const core of [fakeCore("v2", bytes, { sha256: "0".repeat(64) }), fakeCore("v2", bytes, { tamper: true })]) {
    const { u } = updater(root, "bundled", core);
    const s = await u.check();
    assert.equal(s.status, "error");
    assert.match(s.error ?? "", /sha256 mismatch/);
    assert.equal(core.closed(), 1);
  }
  assert.deepEqual(readdirSync(root), []);
  assert.equal(planLaunch(root, "/b").version, "bundled");
});

test("a release that failed to start before is not downloaded again", async () => {
  const root = fresh();
  mkdirSync(join(root, "v9"));
  writeFileSync(join(root, "v9", BAD), "crashed");
  const core = fakeCore("v9", archive("v9"));
  const { u } = updater(root, "bundled", core);
  const s = await u.check();
  assert.equal(s.status, "error");
  assert.match(s.error ?? "", /failed to start before/);
  assert.deepEqual(core.calls, ["manifest"]);
});

test("an invalid manifest or an unreachable core is an error, not a crash", async () => {
  const root = fresh();
  const evil = fakeCore("../../evil", archive("e"));
  assert.match((await updater(root, "bundled", evil).u.check()).error ?? "", /invalid update manifest/);
  const down = new Updater({ root, current: "bundled", connect: async () => { throw new Error("could not reach wss://core"); } });
  const s = await down.check();
  assert.equal(s.status, "error");
  assert.equal(s.error, "could not reach wss://core");
});

test("a failed later check keeps an installed update ready", async () => {
  const root = fresh();
  let fail = false;
  const core = fakeCore("v2", archive("v2"));
  const u = new Updater({ root, current: "bundled", connect: async () => { if (fail) throw new Error("offline"); return core.source; } });
  assert.equal((await u.check()).status, "ready");
  fail = true;
  const s = await u.check();
  assert.equal(s.status, "ready");
  assert.equal(s.available, "v2");
  assert.equal(s.error, "offline");
});

test("concurrent checks share one download", async () => {
  const root = fresh();
  const core = fakeCore("v2", archive("v2"), { maxChunk: 4096 });
  const { u } = updater(root, "bundled", core);
  const [a, b] = await Promise.all([u.check(), u.check()]);
  assert.deepEqual(a, b);
  assert.equal(core.calls.filter((c) => c === "manifest").length, 1);
});

test("installing a new release prunes to the two newest plus the running one", async () => {
  const root = fresh();
  for (const [v, t] of [["v1", 1], ["v2", 2], ["v3", 3]] as const) {
    const b = archive(v);
    await new Updater({ root, current: "bundled", connect: async () => fakeCore(v, b).source }).check();
    writeFileSync(join(root, v, GOOD), "ok");
    await new Promise((r) => setTimeout(r, 15 * t));
  }
  assert.deepEqual(readdirSync(root).sort(), ["v2", "v3"]);
  const b4 = archive("v4");
  await new Updater({ root, current: "v2", connect: async () => fakeCore("v4", b4).source }).check();
  assert.deepEqual(readdirSync(root).sort(), ["v2", "v3", "v4"], "the running v2 is kept");
});

test("without an updates root (dev or a pre-loader install) updates are off and never connect", async () => {
  let connected = false;
  const u = new Updater({ root: null, current: "bundled", disabledReason: "reinstall once", connect: async () => { connected = true; throw new Error("no"); } });
  u.start(10);
  const s = await u.check();
  u.stop();
  assert.equal(s.status, "disabled");
  assert.equal(s.error, "reinstall once");
  assert.equal(connected, false);
  assert.ok(!existsSync(join(tmp, "nothing")));
});
