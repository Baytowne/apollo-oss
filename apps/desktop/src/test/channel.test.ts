import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { OwnerSignIn } from "../auth.js";
import { VERIFIED } from "../bundles.js";
import { ARTIFACT, acceptManifest, channelBase, chooseUpdates, cliArtifact, cliArtifactName, compareSemver, DEFAULT_UPDATE_BASE, INSTALLER_EXT, isAccountBuild, PLATFORMS, scheduleChecks, SeqStore, SignedChannelSource, type ChannelManifest } from "../channel.js";
import { MAC_REQUIREMENT, prepareInstall, type RunLike } from "../channel-apply.js";
import { Updater, type UpdateState } from "../updater.js";

const tmp = mkdtempSync(join(tmpdir(), "apollo-channel-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name = "d") => {
  const dir = join(tmp, `${name}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// A throwaway plain ed25519 key: the channel takes the pinned key as a test-only option; production pins RELEASE_KEY.
const keyFile = join(tmp, "test-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "apollo-channel-test", "-f", keyFile]);
const TEST_KEY = readFileSync(`${keyFile}.pub`, "utf8");

function sign(bytes: Buffer, namespace = "apollo-release"): Buffer {
  const file = join(tmp, `m-${n++}.json`);
  writeFileSync(file, bytes);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyFile, "-n", namespace, file], { stdio: "pipe" });
  return readFileSync(`${file}.sig`);
}

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 17);
const installer = randomBytes(300_000);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const EXE = "Apollo-Setup-1.1.0-win32-x64.exe";

function manifest(over: Partial<ChannelManifest> & Record<string, unknown> = {}): Buffer {
  const m = {
    schema: 1,
    product: "apollo",
    platform: "win32-x64",
    version: "1.1.0",
    seq: 5,
    releasedAt: new Date(NOW - DAY).toISOString(),
    expiresAt: new Date(NOW + 90 * DAY).toISOString(),
    artifacts: [{ name: EXE, size: installer.length, sha256: sha(installer) }],
    ...over,
  };
  return Buffer.from(`${JSON.stringify(m, null, 2)}\n`);
}

const ctx = (store = new SeqStore(join(fresh("seq"), "update-channel.json")), over: { current?: string; platform?: "win32-x64" | "darwin-arm64"; now?: number } = {}) => ({
  platform: over.platform ?? ("win32-x64" as const),
  current: over.current ?? "1.0.0",
  seen: store,
  now: over.now ?? NOW,
  pinned: TEST_KEY,
});

// ---------- Manifest rules ----------

test("a public build is recognised by the account.json beside its app, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-account-"));
  try {
    assert.equal(isAccountBuild(dir), false, "an owner build carries no account.json");
    writeFileSync(join(dir, "account.json"), '{"required":true}\n');
    assert.equal(isAccountBuild(dir), true, "the public build does");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a signed manifest for a newer version is accepted and raises the stored seq", () => {
  const c = ctx();
  const bytes = manifest();
  const v = acceptManifest(bytes, sign(bytes), c);
  assert.equal(v.kind, "update");
  assert.equal(v.kind === "update" && v.artifact.name, EXE);
  assert.deepEqual(c.seen.get(), { seq: 5, digest: sha(bytes) });
  // The same manifest served again (every check until the next release) is fine.
  assert.equal(acceptManifest(bytes, sign(bytes), c).kind, "update");
});

test("the terminal client's archive in the same manifest leaves the installer choice alone, on both platforms", () => {
  for (const platform of PLATFORMS) {
    const setup = platform === "win32-x64" ? EXE : "Apollo-1.1.0-darwin-arm64.zip";
    const cli = cliArtifactName("1.1.0", platform);
    assert.ok(!cli.toLowerCase().endsWith(INSTALLER_EXT[platform]), `${cli} must not look like the ${platform} installer`);
    const extra = platform === "darwin-arm64" ? [{ name: "Apollo-1.1.0-darwin-arm64.dmg", size: 1, sha256: sha(installer) }] : [];
    const bytes = manifest({ platform, artifacts: [{ name: setup, size: installer.length, sha256: sha(installer) }, ...extra, { name: cli, size: 7, sha256: sha(installer) }] });
    const v = acceptManifest(bytes, sign(bytes), ctx(undefined, { platform }));
    assert.equal(v.kind === "update" && v.artifact.name, setup);
    assert.equal(cliArtifact(v.manifest).name, cli);
  }
});

test("the signature is over the exact bytes: reformatting or editing the JSON fails", () => {
  const bytes = manifest();
  const sig = sign(bytes);
  assert.throws(() => acceptManifest(Buffer.from(JSON.stringify(JSON.parse(bytes.toString()))), sig, ctx()), /signature is invalid/);
  assert.throws(() => acceptManifest(Buffer.from(bytes.toString().replace('"1.1.0"', '"9.9.9"')), sig, ctx()), /signature is invalid/);
});

test("the production pin refuses anything not signed by the release key", () => {
  const bytes = manifest();
  const { pinned: _test, ...production } = ctx();
  assert.throws(() => acceptManifest(bytes, sign(bytes), production), /another key/);
});

test("a wrong namespace is refused", () => {
  const bytes = manifest();
  assert.throws(() => acceptManifest(bytes, sign(bytes, "file"), ctx()), /namespace/);
});

test("seq: lower is a rollback, equal with other contents is refused", () => {
  const c = ctx();
  const first = manifest({ seq: 7 });
  acceptManifest(first, sign(first), c);
  const lower = manifest({ seq: 6, version: "1.2.0" });
  assert.throws(() => acceptManifest(lower, sign(lower), c), /older than one already seen \(seq 6 < 7\)/);
  const same = manifest({ seq: 7, version: "1.2.0" });
  assert.throws(() => acceptManifest(same, sign(same), c), /changed without a new seq/);
  const next = manifest({ seq: 8, version: "1.2.0" });
  assert.equal(acceptManifest(next, sign(next), c).kind, "update");
  assert.equal(c.seen.get()?.seq, 8);
});

test("version: equal is current, older or under minVersion is refused", () => {
  const same = manifest({ version: "1.0.0" });
  assert.equal(acceptManifest(same, sign(same), ctx()).kind, "current");
  const older = manifest({ version: "0.9.9" });
  assert.throws(() => acceptManifest(older, sign(older), ctx()), /older than this Apollo/);
  const needs = manifest({ minVersion: "1.0.5" });
  assert.throws(() => acceptManifest(needs, sign(needs), ctx()), /needs Apollo 1\.0\.5 or newer/);
  const fine = manifest({ minVersion: "1.0.0" });
  assert.equal(acceptManifest(fine, sign(fine), ctx()).kind, "update");
  assert.ok(compareSemver("1.10.0", "1.9.9") > 0 && compareSemver("2.0.0", "10.0.0") < 0);
});

test("platform, product, schema and artifacts are checked", () => {
  const mac = manifest({ platform: "darwin-arm64" });
  assert.throws(() => acceptManifest(mac, sign(mac), ctx()), /for darwin-arm64, not win32-x64/);
  for (const [over, why] of [
    [{ product: "other" }, /product/],
    [{ schema: 2 }, /schema/],
    [{ version: "1.1" }, /version/],
    [{ seq: 0 }, /seq/],
    [{ artifacts: [] }, /artifacts/],
    [{ artifacts: [{ name: "../evil.exe", size: 1, sha256: "0".repeat(64) }] }, /artifact name/],
    [{ artifacts: [{ name: "a.dmg", size: 1, sha256: "0".repeat(64) }] }, /exactly one \.exe/],
  ] as const) {
    const bytes = manifest(over as Record<string, unknown>);
    assert.throws(() => acceptManifest(bytes, sign(bytes), ctx()), why);
  }
});

test("past expiresAt the channel is stale: nothing is offered and the seq is not raised", () => {
  const c = ctx();
  const bytes = manifest({ expiresAt: new Date(NOW - 1).toISOString() });
  assert.equal(acceptManifest(bytes, sign(bytes), c).kind, "stale");
  assert.equal(c.seen.get(), null);
});

// ---------- A local channel server ----------

interface Served {
  base: string;
  requests: { url: string; auth: string | undefined; range: string | undefined }[];
  close(): Promise<void>;
}

async function serve(files: Record<string, Buffer>, opts: { ignoreRange?: boolean } = {}): Promise<Served> {
  const requests: Served["requests"] = [];
  const server = createServer((req: IncomingMessage, res) => {
    requests.push({ url: req.url ?? "", auth: req.headers.authorization, range: req.headers.range });
    if (req.headers.authorization !== "Bearer good-token") return void res.writeHead(401).end();
    const body = files[(req.url ?? "").replace(/^\/api\/apollo\/release\//, "")];
    if (!body) return void res.writeHead(404).end();
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    if (range && !opts.ignoreRange) {
      const from = Number(range[1]);
      if (from >= body.length) return void res.writeHead(416).end();
      res.writeHead(206, { "content-range": `bytes ${from}-${body.length - 1}/${body.length}`, "content-length": body.length - from });
      return void res.end(body.subarray(from));
    }
    res.writeHead(200, { "content-length": body.length }).end(body);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}/api/apollo/release`, requests, close: () => new Promise((ok) => server.close(() => ok())) };
}

function channelFiles(bytes = manifest(), artifact = installer, name = EXE, version = "1.1.0", platform = "win32-x64") {
  return {
    [`${platform}/latest/manifest.json`]: bytes,
    [`${platform}/latest/manifest.json.sig`]: sign(bytes),
    [`${platform}/${version}/${name}`]: artifact,
  };
}

function channelUpdater(base: string, root: string, over: { token?: string | null; fetch?: typeof fetch; platform?: "win32-x64" | "darwin-arm64" } = {}) {
  const seen: UpdateState[] = [];
  const u = new Updater({
    root,
    source: "channel",
    current: "1.0.0",
    applyMode: () => "install",
    connect: async () =>
      new SignedChannelSource({
        base,
        platform: over.platform ?? "win32-x64",
        current: "1.0.0",
        accessToken: async () => (over.token === undefined ? "good-token" : over.token),
        seen: new SeqStore(join(root, "..", "update-channel.json")),
        now: () => NOW,
        pinned: TEST_KEY,
        ...(over.fetch && { fetch: over.fetch }),
      }),
    onChange: (s) => seen.push(s),
  });
  return { u, seen };
}

test("end to end: a local server's signed manifest and installer become a ready update, then install hands off to the helper", async () => {
  const server = await serve(channelFiles());
  try {
    const root = join(fresh("e2e"), "channel-updates");
    const { u, seen } = channelUpdater(server.base, root);
    const s = await u.check();
    assert.equal(s.status, "ready", s.error ?? "");
    assert.equal(s.source, "channel");
    assert.equal(s.available, "1.1.0");
    assert.equal(s.apply, "install");
    assert.ok(seen.some((x) => x.status === "downloading"));
    assert.deepEqual(server.requests.map((r) => r.url.replace(/^.*release\//, "")), ["win32-x64/latest/manifest.json", "win32-x64/latest/manifest.json.sig", `win32-x64/1.1.0/${EXE}`]);
    assert.ok(server.requests.every((r) => r.auth === "Bearer good-token"));
    const dir = join(root, "1.1.0");
    assert.deepEqual(readFileSync(join(dir, EXE)), installer);
    assert.equal(readFileSync(join(dir, VERIFIED), "utf8"), sha(installer));
    assert.equal(readFileSync(join(dir, ARTIFACT), "utf8"), EXE);
    assert.deepEqual(readdirSync(dir).sort(), [ARTIFACT, EXE, VERIFIED].sort());

    // The next check finds it downloaded: only the manifest and its signature are fetched.
    server.requests.length = 0;
    assert.equal((await u.check()).status, "ready");
    assert.equal(server.requests.length, 2);

    // The click: the installer is re-checked and handed to a detached helper; nothing runs here.
    const spawned: { command: string; args: string[]; detached: boolean; verbatim?: boolean; argv0?: string }[] = [];
    const exe = "C:\\Users\\Owner Name\\AppData\\Local\\Programs\\Apollo\\Apollo.exe";
    const plan = await prepareInstall(dir, {
      platform: "win32",
      execPath: exe,
      pid: 4242,
      env: { SystemRoot: "C:\\Windows" },
      spawn: (command, args, o) => (spawned.push({ command, args, detached: o.detached, verbatim: o.windowsVerbatimArguments, argv0: o.argv0 }), { unref() {} }),
      run: async () => assert.fail("nothing to run on Windows"),
    });
    assert.equal(spawned.length, 0, "nothing starts before launch()");
    plan.launch();
    assert.equal(spawned.length, 1);
    // The setup itself, never PowerShell: started detached, PowerShell has no console and exits without running.
    assert.equal(spawned[0]!.command, join(dir, EXE));
    assert.ok(spawned[0]!.detached);
    // /D= last and unquoted although the folder has a space, so the line goes out as written.
    assert.deepEqual(spawned[0]!.args, ["/S", "/UPDATE", "/D=C:\\Users\\Owner Name\\AppData\\Local\\Programs\\Apollo"]);
    assert.equal(spawned[0]!.verbatim, true);
    assert.equal(spawned[0]!.argv0, `"${join(dir, EXE)}"`);
  } finally {
    await server.close();
  }
});

test("not signed in: no request at all, and the state says to sign in", async () => {
  let calls = 0;
  const counting = (async () => {
    calls++;
    throw new Error("no request expected");
  }) as unknown as typeof fetch;
  const { u } = channelUpdater("https://updates.invalid/api/apollo/release", join(fresh("signedout"), "channel-updates"), { token: null, fetch: counting });
  const s = await u.check();
  assert.equal(calls, 0);
  assert.equal(s.status, "idle");
  assert.equal(s.notice, "sign in to get updates");
  assert.equal(s.error, null);
  // And signed out means no token: OwnerSignIn asks nobody.
  const auth = new OwnerSignIn({ store: { getAuth: () => null, setAuth: () => {} }, openExternal: async () => {}, fetch: counting, issuer: "https://bayuniverse.com/oidc" });
  assert.equal(await auth.accessToken(), null);
  assert.equal(calls, 0);
});

test("a sha256 mismatch fails the check and leaves nothing to install", async () => {
  const evil = Buffer.from(installer);
  evil[1000] ^= 0xff;
  const server = await serve(channelFiles(manifest(), evil));
  try {
    const root = join(fresh("mismatch"), "channel-updates");
    const s = await channelUpdater(server.base, root).u.check();
    assert.equal(s.status, "error");
    assert.match(s.error ?? "", /sha256 mismatch/);
    const dir = join(root, "1.1.0");
    assert.ok(!existsSync(join(dir, VERIFIED)));
    assert.ok(!existsSync(join(dir, EXE)));
    assert.ok(!existsSync(join(dir, `${EXE}.part`)));
  } finally {
    await server.close();
  }
});

test("a partial download resumes with a Range request", async () => {
  const server = await serve(channelFiles());
  try {
    const root = join(fresh("resume"), "channel-updates");
    const dir = join(root, "1.1.0");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${EXE}.part`), installer.subarray(0, 123_456));
    writeFileSync(join(dir, `${EXE}.part.sha256`), sha(installer));
    const s = await channelUpdater(server.base, root).u.check();
    assert.equal(s.status, "ready", s.error ?? "");
    assert.equal(server.requests.at(-1)!.range, "bytes=123456-");
    assert.deepEqual(readFileSync(join(dir, EXE)), installer);
  } finally {
    await server.close();
  }
});

test("a server that ignores Range sends it whole, and a partial of another build is discarded", async () => {
  const server = await serve(channelFiles(), { ignoreRange: true });
  try {
    const root = join(fresh("norange"), "channel-updates");
    const dir = join(root, "1.1.0");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${EXE}.part`), installer.subarray(0, 5000));
    writeFileSync(join(dir, `${EXE}.part.sha256`), sha(installer));
    assert.equal((await channelUpdater(server.base, root).u.check()).status, "ready");
    assert.deepEqual(readFileSync(join(dir, EXE)), installer);

    const other = join(fresh("otherbuild"), "channel-updates");
    mkdirSync(join(other, "1.1.0"), { recursive: true });
    writeFileSync(join(other, "1.1.0", `${EXE}.part`), Buffer.alloc(5000, 7));
    writeFileSync(join(other, "1.1.0", `${EXE}.part.sha256`), "f".repeat(64));
    assert.equal((await channelUpdater(server.base, other).u.check()).status, "ready");
    assert.equal(server.requests.at(-1)!.range, undefined, "started over without a Range");
  } finally {
    await server.close();
  }
});

test("Bay ID refusing the token is an error; a stale channel is a notice and the app carries on", async () => {
  const stale = manifest({ expiresAt: new Date(NOW - DAY).toISOString() });
  const server = await serve(channelFiles(stale));
  try {
    const refused = await channelUpdater(server.base, join(fresh("refused"), "channel-updates"), { token: "expired" }).u.check();
    assert.equal(refused.status, "error");
    assert.match(refused.error ?? "", /HTTP 401/);
    const s = await channelUpdater(server.base, join(fresh("stale"), "channel-updates")).u.check();
    assert.equal(s.status, "idle");
    assert.match(s.notice ?? "", /^updates stale: the release channel expired on 2026-11-16/);
    assert.equal(server.requests.filter((r) => r.url.endsWith(EXE)).length, 0, "nothing downloaded");
  } finally {
    await server.close();
  }
});

// ---------- macOS apply ----------

test("macOS: the zipped app must pass codesign and be Team ABCDE00000 before the helper swaps it", async () => {
  const base = fresh("mac");
  const exec = join(base, "Applications", "Apollo.app", "Contents", "MacOS", "Apollo");
  mkdirSync(join(exec, ".."), { recursive: true });
  const dir = join(base, "channel-updates", "1.1.0");
  mkdirSync(dir, { recursive: true });
  const zip = Buffer.from("zip bytes");
  writeFileSync(join(dir, "Apollo-1.1.0-darwin-arm64.zip"), zip);
  writeFileSync(join(dir, ARTIFACT), "Apollo-1.1.0-darwin-arm64.zip");
  writeFileSync(join(dir, VERIFIED), sha(zip));
  const runs: string[][] = [];
  const fake = (team: string, verifyCode = 0): RunLike => async (command, args) => {
    runs.push([command, ...args]);
    if (command === "/usr/bin/ditto") mkdirSync(join(args[3]!, "Apollo.app"), { recursive: true });
    if (args[0] === "--verify") return { code: verifyCode, stdout: "", stderr: verifyCode ? "a sealed resource is missing or invalid" : "" };
    if (args[0] === "-dv") return { code: 0, stdout: "", stderr: `Executable=x\nIdentifier=com.example.apollo.desktop\nTeamIdentifier=${team}\n` };
    return { code: 0, stdout: "", stderr: "" };
  };
  const spawned: string[][] = [];
  const deps = (run: RunLike) => ({ platform: "darwin" as const, execPath: exec, pid: 777, env: {}, spawn: (c: string, a: string[]) => (spawned.push([c, ...a]), { unref() {} }), run });

  const plan = await prepareInstall(dir, deps(fake("ABCDE00000")));
  assert.deepEqual(runs[0], ["/usr/bin/ditto", "-x", "-k", join(dir, "Apollo-1.1.0-darwin-arm64.zip"), join(dir, "staged")]);
  assert.deepEqual(runs[1], ["/usr/bin/codesign", "--verify", "--deep", "--strict", `-R=${MAC_REQUIREMENT}`, join(dir, "staged", "Apollo.app")]);
  plan.launch();
  assert.deepEqual(spawned[0]!.slice(0, 2), ["/bin/sh", "-c"]);
  assert.deepEqual(spawned[0]!.slice(3), ["apollo-update", "777", join(dir, "staged", "Apollo.app"), join(base, "Applications", "Apollo.app"), MAC_REQUIREMENT]);

  await assert.rejects(prepareInstall(dir, deps(fake("ABCDE12345"))), /team ABCDE12345, not ABCDE00000/);
  await assert.rejects(prepareInstall(dir, deps(fake("ABCDE00000", 3))), /not signed by Apollo's developer/);
  // A file changed after it was verified is refused, and downloads again.
  writeFileSync(join(dir, "Apollo-1.1.0-darwin-arm64.zip"), "other bytes");
  await assert.rejects(prepareInstall(dir, deps(fake("ABCDE00000"))), /changed on disk/);
  assert.ok(!existsSync(join(dir, VERIFIED)));
  assert.equal(spawned.length, 1);
});

// ---------- Which updates a launch takes ----------

test("which updates: stable with its own core takes the channel; Canary and dev take none; a remote core keeps the core path", () => {
  const base = { product: "stable" as const, packaged: true, dev: false, localCore: true, loaderRoot: "/u", platform: "win32", arch: "x64", env: {} };
  assert.deepEqual(chooseUpdates(base), { kind: "channel", platform: "win32-x64", base: DEFAULT_UPDATE_BASE });
  assert.deepEqual(chooseUpdates({ ...base, platform: "darwin", arch: "arm64" }), { kind: "channel", platform: "darwin-arm64", base: DEFAULT_UPDATE_BASE });
  assert.equal(chooseUpdates({ ...base, product: "canary" }).kind, "off");
  assert.equal(chooseUpdates({ ...base, dev: true }).kind, "off");
  assert.equal(chooseUpdates({ ...base, packaged: false }).kind, "off");
  assert.equal(chooseUpdates({ ...base, platform: "linux" }).kind, "off");
  assert.deepEqual(chooseUpdates({ ...base, localCore: false }), { kind: "core", root: "/u" });
  assert.deepEqual(chooseUpdates({ ...base, product: "canary", localCore: false }), { kind: "core", root: "/u" });
  assert.equal(chooseUpdates({ ...base, localCore: false, loaderRoot: null }).kind, "off");
  // HTTPS only, except a loopback test server.
  assert.equal(chooseUpdates({ ...base, env: { APOLLO_UPDATE_BASE: "http://127.0.0.1:9/r" } }).kind, "channel");
  assert.deepEqual(chooseUpdates({ ...base, env: { APOLLO_UPDATE_BASE: "http://bayuniverse.com/api" } }), { kind: "off", reason: "the update address is not https" });
  assert.equal(channelBase("https://bayuniverse.com/api/apollo/release/"), "https://bayuniverse.com/api/apollo/release");
  assert.equal(channelBase("https://user:pw@bayuniverse.com/x"), null);
  assert.throws(() => new SignedChannelSource({ base: "http://example.com", platform: "win32-x64", current: "1.0.0", accessToken: async () => "t", seen: new SeqStore(join(tmp, "x.json")) }), /not https/);
});

// ---------- When it checks ----------

test("checks: ~30 s after launch, then ~6 h, with jittered doubling backoff after failures", async () => {
  const delays: number[] = [];
  let fire: (() => void) | null = null;
  const results: UpdateState["status"][] = ["error", "error", "error", "up-to-date", "error"];
  const state = (status: UpdateState["status"]) => ({ status, error: status === "error" ? "offline" : null }) as UpdateState;
  const stop = scheduleChecks(async () => state(results.shift() ?? "up-to-date"), {
    random: () => 0.5,
    setTimer: (fn, ms) => {
      delays.push(ms);
      fire = fn;
      return {};
    },
  });
  for (let i = 0; i < 5; i++) {
    fire!();
    await new Promise((r) => setImmediate(r));
  }
  stop();
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 240_000, 6 * 3600_000, 60_000]);
});
