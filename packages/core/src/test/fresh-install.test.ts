// What a brand-new install with no config.json gets: loopback only, no browser sign-in, no remote token, a random
// owner-only token written on first start (never logged), Ask before risky commands, offByDefault plugins off.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_AUTONOMY } from "@apollo/protocol";
import { loadConfig, prepareHome } from "../config.js";
import { BUILTIN_PLUGINS } from "../builtins.js";
import { discoverManifests, offByDefaultIds, readManifests } from "../plugins.js";

const fresh = () => mkdtempSync(join(tmpdir(), "apollo-fresh-"));
const read = (home: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;

/** Everything written to the console while `fn` runs. */
function captured(fn: () => void): string {
  const out: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(saved) as (keyof typeof saved)[]) console[k] = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  try {
    fn();
  } finally {
    Object.assign(console, saved);
  }
  return out.join("\n");
}

test("a home with no config.json loads loopback-only, sign-in-off, remote-token-off defaults", () => {
  const home = fresh();
  try {
    const c = loadConfig(home);
    assert.equal(c.host, "127.0.0.1");
    assert.equal(c.port, 7345);
    assert.equal(c.token, null);
    assert.equal(c.remoteToken, false);
    assert.deepEqual(c.webAuth, { enabled: false, issuer: null, scope: null, clientId: "apollo-web", redirectUri: null });
    assert.equal(c.localOnly, false);
    assert.deepEqual(c.plugins.paths, []);
    assert.deepEqual(c.plugins.granted, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("new Work chats default to Ask before risky commands, never Full access; a saved choice wins", () => {
  const home = fresh();
  try {
    assert.equal(DEFAULT_AUTONOMY, "medium");
    assert.equal(loadConfig(home).defaultAutonomy, "medium");
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaultAutonomy: "bogus" }));
    assert.equal(loadConfig(home).defaultAutonomy, "medium", "an invalid value falls back to the default");
    for (const saved of ["off", "low", "high"] as const) {
      writeFileSync(join(home, "config.json"), JSON.stringify({ defaultAutonomy: saved }));
      assert.equal(loadConfig(home).defaultAutonomy, saved);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("first start writes a random owner-only token and the offByDefault plugins off, and never logs the token", () => {
  const a = fresh();
  const b = fresh();
  try {
    let result: ReturnType<typeof prepareHome> = null;
    const out = captured(() => {
      result = prepareHome(a, () => ["needs-server", "phone"]);
      loadConfig(a);
    });
    assert.equal(result, "created");
    const saved = read(a);
    assert.match(String(saved.token), /^[A-Za-z0-9_-]{43}$/, "32 random bytes, base64url");
    assert.deepEqual(saved.plugins, { disabled: ["needs-server", "phone"] });
    assert.equal(loadConfig(a).token, saved.token);
    assert.deepEqual(loadConfig(a).plugins.disabled, ["needs-server", "phone"]);
    assert.ok(!out.includes(String(saved.token)), "token not logged");
    // POSIX: owner read/write only. Windows has no mode bits; the file takes the home folder's ACL.
    if (process.platform !== "win32") assert.equal(statSync(join(a, "config.json")).mode & 0o777, 0o600);
    prepareHome(b, () => []);
    assert.notEqual(read(b).token, saved.token, "a token per home");
    // A second start changes nothing.
    assert.equal(prepareHome(a, () => ["other"]), null);
    assert.deepEqual(read(a), saved);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("an existing config without a token key gets one with every other key kept; an explicit null token, a non-object or malformed file is left alone", () => {
  const home = fresh();
  const file = join(home, "config.json");
  try {
    writeFileSync(file, JSON.stringify({ port: 7400, defaultAutonomy: "high", plugins: { disabled: [] }, custom: { keep: true } }));
    assert.equal(prepareHome(home, () => ["never-applied"]), "token-added");
    const saved = read(home);
    assert.match(String(saved.token), /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual({ ...saved, token: "t" }, { port: 7400, defaultAutonomy: "high", plugins: { disabled: [] }, custom: { keep: true }, token: "t" }, "plugins.disabled untouched");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

    for (const text of [JSON.stringify({ token: null, port: 1 }), JSON.stringify({ token: "", port: 1 }), "[1,2]", "{not json"]) {
      writeFileSync(file, text);
      assert.equal(prepareHome(home, () => []), null, text);
      assert.equal(readFileSync(file, "utf8"), text, text);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the bundled and built-in plugins a fresh home turns off: services to set up first and screen capture; the core tools stay on", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const builtins = BUILTIN_PLUGINS.map((b) => b.manifest);
  const manifests = [...readManifests(discoverManifests(repoRoot, [])), ...builtins];
  // Exactly what bin.ts hands prepareHome: model-litellm is built in now, so only its built-in manifest can turn it off.
  const off = offByDefaultIds(readManifests(discoverManifests(repoRoot, [])), builtins);
  const home = fresh();
  try {
    assert.equal(prepareHome(home, () => off), "created");
    assert.deepEqual((read(home).plugins as { disabled: string[] }).disabled, off);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  // model-relay is private (absent from the public snapshot); where it ships it needs its relay secret first.
  const relay = existsSync(join(repoRoot, "plugins", "model-relay")) ? ["model-relay"] : [];
  for (const id of ["hindsight-memory", "model-litellm", "window-view", ...relay]) assert.ok(off.includes(id), `${id} is offByDefault`);
  for (const id of ["agent-tools", "workspace-knowledge", "claude-agent", "codex-agent"]) {
    if (manifests.some((m) => m.id === id)) assert.ok(!off.includes(id), `${id} is on by default`);
  }
});