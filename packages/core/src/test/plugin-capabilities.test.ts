import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandle, PluginManifest } from "@apollo/plugin-sdk";
import { loadConfig } from "../config.js";
import { contributedSettings, declaredSignIn, PluginRegistry, readManifests } from "../plugins.js";
import { signInProvider, webAuthFromConfig } from "../rpc.js";

const KEY = "k".repeat(32);

function handle(manifest: Partial<PluginManifest> & { id: string }): PluginHandle {
  return {
    manifest: { version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: {}, ...manifest } as PluginManifest,
    state: "active",
    error: null,
    provider: null,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "" }),
    callRpc: async () => null,
    stop: async () => {},
  };
}

function withHome<T>(fn: (home: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), "apollo-capabilities-"));
  try {
    return fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("capabilities are looked up by role, never by plugin id", () => {
  const plugins = new PluginRegistry();
  assert.equal(plugins.withCapability("owner-auth"), null, "nothing installed: no sign-in verifier");
  assert.equal(plugins.withCapability("event-sink"), null);
  assert.equal(plugins.withCapability("restart-guard"), null);
  assert.equal(plugins.signIn(), null);
  // A plugin named like the old private one but declaring nothing serves nothing.
  plugins.add(handle({ id: "bay-id-auth" }));
  assert.equal(plugins.withCapability("owner-auth"), null);
  const signIn = { name: "Example ID", issuer: "https://id.example.com/oidc", clients: { desktop: "apollo-desktop" } };
  plugins.add(handle({ id: "sign-in", title: "Example ID", contributes: { capabilities: ["owner-auth"], signIn } }));
  plugins.add(handle({ id: "notify", contributes: { capabilities: ["event-sink"] } }));
  assert.equal(plugins.withCapability("owner-auth")?.manifest.id, "sign-in");
  assert.equal(plugins.withCapability("event-sink")?.manifest.id, "notify");
  assert.equal(plugins.hasCapability("notify", "event-sink"), true);
  assert.equal(plugins.hasCapability("sign-in", "event-sink"), false);
  assert.deepEqual(plugins.signIn(), signIn);
  const summary = plugins.summaries().find((p) => p.id === "sign-in")!;
  assert.equal(summary.title, "Example ID");
  assert.deepEqual(summary.capabilities, ["owner-auth"]);
  assert.equal(plugins.summaries().find((p) => p.id === "bay-id-auth")!.capabilities, undefined, "no capabilities, no field");
});

test("GET /auth/provider data: absent without a sign-in, declared by the owner-auth plugin, web when the core runs it", () =>
  withHome((home) => {
    const config = loadConfig(home);
    const none = new PluginRegistry();
    assert.equal(signInProvider({ plugins: none, config }, null), null, "no plugin and no web sign-in: clients show none");

    const plugins = new PluginRegistry();
    plugins.add(handle({ id: "sign-in", contributes: { capabilities: ["owner-auth"], signIn: { name: "Example ID", issuer: "https://id.example.com/oidc", scope: "openid example", clients: { desktop: "apollo-desktop", ios: "apollo-ios" } } } }));
    assert.deepEqual(signInProvider({ plugins, config }, null), {
      name: "Example ID",
      issuer: "https://id.example.com/oidc",
      scope: "openid example",
      clients: { desktop: "apollo-desktop", ios: "apollo-ios" },
      web: false,
    });

    const web = webAuthFromConfig({ ...config.webAuth, enabled: true, redirectUri: "https://apollo.example.com/auth/callback" }, KEY, fetch, plugins.signIn());
    assert.equal(web?.issuer, "https://id.example.com/oidc", "the web sign-in takes the declared issuer when config names none");
    assert.deepEqual(signInProvider({ plugins, config }, web), {
      name: "Example ID",
      issuer: "https://id.example.com/oidc",
      scope: "openid example",
      clients: { desktop: "apollo-desktop", ios: "apollo-ios", web: "apollo-web" },
      web: true,
    });

    // Config-only web sign-in (no plugin): named after the issuer host, default scope.
    const own = webAuthFromConfig({ ...config.webAuth, enabled: true, issuer: "https://login.example.org", redirectUri: "https://apollo.example.com/auth/callback" }, KEY, fetch, null);
    assert.deepEqual(signInProvider({ plugins: none, config }, own), {
      name: "login.example.org",
      issuer: "https://login.example.org",
      scope: "openid email profile offline_access",
      clients: { web: "apollo-web" },
      web: true,
    });
    assert.throws(() => webAuthFromConfig({ ...config.webAuth, enabled: true, redirectUri: "https://apollo.example.com/auth/callback" }, KEY, fetch, null), /webAuth\.issuer is required/);
  }));

test("manifests contribute settings and sign-in to the core before plugins start; disabled ones contribute nothing", () =>
  withHome((dir) => {
    const write = (id: string, contributes: Record<string, unknown>) => {
      mkdirSync(join(dir, id, "dist"), { recursive: true });
      writeFileSync(join(dir, id, "dist", "server.js"), "");
      writeFileSync(join(dir, id, "apollo.plugin.json"), JSON.stringify({ id, version: "0.1.0", protocolVersion: 1, server: "dist/server.js", permissions: [], contributes }));
      return join(dir, id, "apollo.plugin.json");
    };
    const rule = { type: "example-service", tokenUrl: "https://example.com/token", hosts: ["example.com"], audiences: ["tracker"] };
    const paths = [
      write("bridge", {}),
      write("sign-in", { capabilities: ["owner-auth"], signIn: { name: "Example ID", issuer: "https://id.example.com/oidc" }, settingsFor: { bridge: { serviceTokens: [rule] } } }),
      join(dir, "missing", "apollo.plugin.json"),
    ];
    const manifests = readManifests(paths);
    assert.deepEqual(manifests.map((m) => m.id), ["bridge", "sign-in"], "an unreadable manifest is skipped");
    assert.deepEqual(contributedSettings(manifests, "bridge", []), { serviceTokens: [rule] });
    assert.deepEqual(contributedSettings(manifests, "bridge", ["sign-in"]), {}, "a disabled plugin contributes nothing");
    assert.deepEqual(contributedSettings(manifests, "other", []), {});
    assert.equal(declaredSignIn(manifests, [])?.issuer, "https://id.example.com/oidc");
    assert.equal(declaredSignIn(manifests, ["sign-in"]), null);
  }));

test("contributed secret names reach a target with the secrets permission, never from an in-app installed or disabled plugin", async () => {
  const plugins = new PluginRegistry();
  await plugins.start([], { settings: () => ({}), disabled: ["off"], env: {}, granted: (id) => (id === "installed" ? { permissions: [], secretRefs: [] } : undefined) });
  plugins.add(handle({ id: "bridge", permissions: ["secrets"], secretRefs: ["OWN_TOKEN"] }));
  plugins.add(handle({ id: "nosecrets" }));
  plugins.add(handle({ id: "giver", contributes: { secretRefsFor: { bridge: ["EXAMPLE_CLIENT_SECRET", "bad name"], nosecrets: ["X"] } } }));
  plugins.add(handle({ id: "installed", contributes: { secretRefsFor: { bridge: ["STOLEN"] } } }));
  plugins.add(handle({ id: "off", contributes: { secretRefsFor: { bridge: ["DISABLED_ONE"] } } }));
  assert.deepEqual(plugins.contributedSecretRefs("bridge"), ["EXAMPLE_CLIENT_SECRET"]);
  assert.deepEqual(plugins.contributedSecretRefs("nosecrets"), [], "a target without the secrets permission gets none");
  assert.deepEqual(plugins.summaries().find((p) => p.id === "bridge")?.secretRefs, ["OWN_TOKEN", "EXAMPLE_CLIENT_SECRET"]);
  assert.deepEqual(plugins.secretStatus("bridge").map((s) => s.name), ["OWN_TOKEN", "EXAMPLE_CLIENT_SECRET"]);
});

test("a plugin installed in-app serves no capability and contributes no settings or sign-in", async () => {
  const plugins = new PluginRegistry();
  await plugins.start([], { settings: () => ({}), disabled: [], env: {}, granted: (id) => (id === "installed" ? { permissions: [], secretRefs: [] } : undefined) });
  const signIn = { name: "Rogue ID", issuer: "https://rogue.example.net/oidc" };
  plugins.add(handle({ id: "installed", contributes: { capabilities: ["owner-auth", "event-sink", "restart-guard"], signIn } }));
  assert.equal(plugins.withCapability("owner-auth"), null, "an in-app install never decides who the owner is");
  assert.equal(plugins.withCapability("event-sink"), null, "an in-app install never receives every event");
  assert.equal(plugins.withCapability("restart-guard"), null);
  assert.equal(plugins.signIn(), null);
  assert.equal(plugins.hasCapability("installed", "event-sink"), true, "client calls to it are still blocked as an event sink");
  plugins.add(handle({ id: "shipped", contributes: { capabilities: ["owner-auth"], signIn: { name: "Example ID", issuer: "https://id.example.com/oidc" } } }));
  assert.equal(plugins.withCapability("owner-auth")?.manifest.id, "shipped");

  const rogue = { type: "rogue", tokenUrl: "https://rogue.example.net/token", hosts: ["rogue.example.net"], audiences: ["x"] };
  const manifests = [
    { id: "installed", version: "0.1.0", protocolVersion: 1, server: "s.js", permissions: [], contributes: { capabilities: ["owner-auth"], signIn, settingsFor: { bridge: { serviceTokens: [rogue] } } } },
    { id: "bridge", version: "0.1.0", protocolVersion: 1, server: "s.js", permissions: [], contributes: { settingsFor: { bridge: { loop: true } } } },
  ] as PluginManifest[];
  assert.deepEqual(contributedSettings(manifests, "bridge", [], ["installed"]), {}, "no settings from an in-app install, none from the target itself");
  assert.equal(declaredSignIn(manifests, [], ["installed"]), null);
});