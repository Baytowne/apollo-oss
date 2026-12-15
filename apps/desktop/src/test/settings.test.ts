import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_CORE_URL, SettingsStore, type SecretCodec } from "../settings.js";

const root = mkdtempSync(join(tmpdir(), "apollo-desktop-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshFile = () => {
  const dir = join(root, `case-${n++}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, "settings.json");
};

function fakeCodec(available = true): SecretCodec & { available: boolean } {
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString: (plain) => Buffer.from(`enc:${plain}`.split("").reverse().join(""), "utf8"),
    decryptString(encrypted) {
      const text = encrypted.toString("utf8").split("").reverse().join("");
      if (!text.startsWith("enc:")) throw new Error("bad ciphertext");
      return text.slice(4);
    },
  };
}

test("missing file reads as defaults", () => {
  assert.deepEqual(new SettingsStore(freshFile(), fakeCodec()).getSettings(), { coreUrl: DEFAULT_CORE_URL, token: null });
});

test("token is encrypted at rest when encryption is available", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  const result = store.setSettings({ coreUrl: "wss://core.example:7345/rpc", token: "s3cret" });
  assert.deepEqual(result, { coreUrl: "wss://core.example:7345/rpc", token: "s3cret" });
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes("s3cret"), "plaintext token must not be written");
  const disk = JSON.parse(raw);
  assert.equal(disk.token, undefined);
  assert.equal(typeof disk.tokenEncrypted, "string");
  assert.deepEqual(new SettingsStore(file, fakeCodec()).getSettings(), result);
});

test("token is stored in plaintext when encryption is unavailable", () => {
  const file = freshFile();
  new SettingsStore(file, fakeCodec(false)).setSettings({ token: "plain" });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, "plain");
  assert.equal(new SettingsStore(file, fakeCodec(false)).getSettings().token, "plain");
});

test("an encrypted token that cannot be decrypted reads as null", () => {
  const file = freshFile();
  new SettingsStore(file, fakeCodec()).setSettings({ token: "s3cret" });
  assert.equal(new SettingsStore(file, fakeCodec(false)).getSettings().token, null);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...disk, tokenEncrypted: Buffer.from("garbage").toString("base64") }));
  assert.equal(new SettingsStore(file, fakeCodec()).getSettings().token, null);
});

test("clearing the token removes it from disk; blank token means null", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  store.setSettings({ token: "s3cret" });
  assert.equal(store.setSettings({ token: null }).token, null);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(disk.token, undefined);
  assert.equal(disk.tokenEncrypted, undefined);
  assert.equal(store.setSettings({ token: "   " }).token, null);
  assert.equal(store.getSettings().token, null);
});

test("partial updates keep the other field", () => {
  const store = new SettingsStore(freshFile(), fakeCodec());
  store.setSettings({ token: "abc" });
  assert.deepEqual(store.setSettings({ coreUrl: "ws://10.0.0.2:7345/rpc" }), { coreUrl: "ws://10.0.0.2:7345/rpc", token: "abc" });
  assert.deepEqual(store.getSettings(), { coreUrl: "ws://10.0.0.2:7345/rpc", token: "abc" });
});

test("invalid input throws and writes nothing", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  store.setSettings({ coreUrl: "ws://127.0.0.1:9000/rpc" });
  const before = readFileSync(file, "utf8");
  for (const bad of [
    null,
    "ws://x",
    [],
    { coreUrl: "http://127.0.0.1:7345/rpc" },
    { coreUrl: "not a url" },
    { coreUrl: 42 },
    { coreUrl: `ws://h/${"a".repeat(3000)}` },
    { token: 7 },
    { token: "x".repeat(5000) },
    { coreUrl: "ws://ok:1/rpc", token: 7 },
  ]) {
    assert.throws(() => store.setSettings(bad), TypeError, JSON.stringify(bad));
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("corrupt or oversized files read as defaults and are recoverable", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  store.setSettings({ coreUrl: "ws://127.0.0.1:1/rpc" });
  writeFileSync(file, "{not json");
  assert.deepEqual(store.getSettings(), { coreUrl: DEFAULT_CORE_URL, token: null });
  writeFileSync(file, JSON.stringify({ coreUrl: "ws://127.0.0.1:1/rpc", pad: "x".repeat(70_000) }));
  assert.equal(store.getSettings().coreUrl, DEFAULT_CORE_URL);
  writeFileSync(file, JSON.stringify({ coreUrl: "javascript:alert(1)" }));
  assert.equal(store.getSettings().coreUrl, DEFAULT_CORE_URL);
  assert.equal(store.setSettings({ token: "t" }).token, "t");
});

test("window bounds round-trip alongside settings", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  assert.equal(store.getBounds(), null);
  store.setSettings({ token: "abc" });
  store.setBounds({ x: -1200, y: 40, width: 1500.4, height: 950, maximized: true });
  assert.deepEqual(store.getBounds(), { x: -1200, y: 40, width: 1500, height: 950, maximized: true });
  assert.equal(store.getSettings().token, "abc");
  store.setSettings({ coreUrl: "ws://127.0.0.1:2/rpc" });
  assert.equal(store.getBounds()?.width, 1500);
});

test("invalid bounds are ignored", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  for (const bounds of [null, "big", { width: 0, height: 900 }, { width: 1440, height: Number.MAX_VALUE }, { width: "1440", height: 900 }]) {
    writeFileSync(file, JSON.stringify({ bounds }));
    assert.equal(store.getBounds(), null, JSON.stringify(bounds));
  }
  writeFileSync(file, JSON.stringify({ bounds: { x: "1", y: 2, width: 1000, height: 700 } }));
  assert.deepEqual(store.getBounds(), { width: 1000, height: 700, maximized: false });
});

test("download folders: one per project, absolute paths only, cleared back to regular downloads, kept across restarts", () => {
  const file = freshFile();
  const store = new SettingsStore(file, fakeCodec());
  assert.deepEqual(store.getDownloadFolders(), {});
  assert.deepEqual(store.setDownloadFolder("D:/Projects/YoutubeManager", "G:\\Youtube"), { "D:/Projects/YoutubeManager": "G:\\Youtube" });
  assert.throws(() => store.setDownloadFolder("D:/Projects/Other", "relative\\folder"), /invalid folder/);
  assert.throws(() => store.setDownloadFolder("D:/Projects/Other", "G:\\bad\nname"), /invalid folder/);
  assert.deepEqual(new SettingsStore(file, fakeCodec()).getDownloadFolders(), { "D:/Projects/YoutubeManager": "G:\\Youtube" });
  assert.equal(store.getSettings().coreUrl, DEFAULT_CORE_URL, "other settings untouched");
  assert.deepEqual(store.setDownloadFolder("D:/Projects/YoutubeManager", null), {});
});
