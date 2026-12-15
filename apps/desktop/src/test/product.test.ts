// Apollo Canary must share nothing with stable Apollo: own profile, core home, port, notification id and no apollo:// handler.
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { coreHome } from "../core.js";
import { coreUrlOn, productFrom, profileDir } from "../product.js";
import { DEFAULT_CORE_URL, SettingsStore, type SecretCodec } from "../settings.js";

const plain: SecretCodec = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };

test("productFrom: only a Canary name or APOLLO_PRODUCT selects Canary", () => {
  assert.equal(productFrom("Apollo", {}).id, "stable");
  assert.equal(productFrom("@apollo/desktop", {}).id, "stable");
  assert.equal(productFrom("Apollo Canary", {}).id, "canary");
  assert.equal(productFrom("@apollo/desktop", { APOLLO_PRODUCT: "canary" }).id, "canary");
  assert.equal(productFrom("Apollo Canary", { APOLLO_PRODUCT: "stable" }).id, "stable", "the env var wins, so a Canary install can be run as stable for a test");
});

test("the two products share no folder, port or notification identity", () => {
  const stable = productFrom("Apollo", {});
  const canary = productFrom("Apollo Canary", {});
  assert.deepEqual([stable.port, canary.port], [7345, 7346]);
  assert.deepEqual([stable.homeDir, canary.homeDir], [".apollo", ".apollo-canary"]);
  // join() keeps the platform's separators; the folders must simply differ on every platform.
  assert.equal(profileDir(join("/home", "alex"), stable), join("/home", "alex", "@apollo", "desktop"));
  assert.equal(profileDir(join("/home", "alex"), canary), join("/home", "alex", "@apollo", "canary"));
  assert.notEqual(stable.aumid, canary.aumid);
  assert.equal(stable.protocol, true);
  assert.equal(canary.protocol, false, "Canary must not take the machine's apollo:// links");
  assert.equal(coreUrlOn(stable.port), DEFAULT_CORE_URL, "stable keeps today's default URL");
  assert.equal(coreUrlOn(canary.port), "ws://127.0.0.1:7346/rpc");
});

test("coreHome: APOLLO_HOME wins for both products, else the product's own folder", () => {
  const stable = productFrom("Apollo", {});
  const canary = productFrom("Apollo Canary", {});
  assert.equal(coreHome({}, stable.homeDir), resolve(join(homedir(), ".apollo")));
  assert.equal(coreHome({}, canary.homeDir), resolve(join(homedir(), ".apollo-canary")));
  assert.equal(coreHome({ APOLLO_HOME: join(homedir(), "a") }, canary.homeDir), resolve(join(homedir(), "a")));
});

test("a Canary profile reads its own default core URL, so it never dials stable's port", async () => {
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "apollo-canary-")), "settings.json");
  const store = new SettingsStore(file, plain, coreUrlOn(7346));
  assert.equal(store.getSettings().coreUrl, "ws://127.0.0.1:7346/rpc");
  store.setSettings({ coreUrl: "wss://core.example.net/rpc" });
  assert.match(readFileSync(file, "utf8"), /wss:\/\/core\.example\.net\/rpc/);
  const stable = new SettingsStore(join(mkdtempSync(join(tmpdir(), "apollo-stable-")), "settings.json"), plain);
  assert.equal(stable.getSettings().coreUrl, DEFAULT_CORE_URL);
});
