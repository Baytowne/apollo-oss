import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { FILE_CAP, importProfile, readProfile, serviceImports as serviceImportsOf, type Manifest } from "../profile-import.js";

// Fake credentials are assembled at runtime so no secret-shaped literal lives in the repo.
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const JWT = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "owner", aud: "tracker" })}.${Buffer.from("fixture-signature").toString("base64url")}`;
const API_KEY = `sk-${"t".repeat(24)}`;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** Regular files under `dir` (links not followed) → sha256. */
async function snapshot(dir: string, rel = "", out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await snapshot(dir, r, out);
    else if (e.isFile()) out.set(r, sha(await readFile(join(dir, r))));
  }
  return out;
}

async function allText(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const rel of (await snapshot(dir)).keys()) parts.push(rel, await readFile(join(dir, rel), "utf8"));
  return parts.join("\n");
}

/** OMP-shaped tree: `<root>/.omp/agent` source, `<root>/.omp/plugins` install, plus an outside dir. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "apollo-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, ".omp", "agent");
  const home = join(root, "apollo-home");
  await put(join(source, "skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: >\n  Alpha skill\n  folded.\nmetadata:\n  author: me\n---\n# Alpha\n");
  await put(join(source, "skills/alpha/references/notes.md"), "notes\n");
  await put(join(source, "skills/alpha/logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  await put(join(source, "skills/alpha/.env"), "TOKEN=abc\n");
  await put(join(source, "skills/alpha/creds.md"), `token: ${JWT}\n`);
  await put(join(source, "managed-skills/alpha/SKILL.md"), "---\ndescription: Managed alpha\n---\nOther\n");
  await put(join(source, "managed-skills/beta/SKILL.md"), '---\ndescription: "Beta skill"\n---\nBeta\n');
  await put(join(source, "managed-skills/notes.txt"), "not a skill\n");
  const install = join(root, ".omp", "plugins", "cache", "plugins", "p___p___1.0.0");
  await put(join(install, "skills/gamma/SKILL.md"), "---\ndescription: Gamma\n---\n");
  await put(join(root, ".omp/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "p@p": [{ scope: "user", installPath: install }] } }));
  await put(join(source, "AGENTS.md"), "# Agents\nBe lazy.\n");
  await put(join(source, "RULES.md"), "Always render images.\n");
  await put(join(source, "mcp.json"), JSON.stringify({
    $schema: "https://example.test/schema.json",
    mcpServers: {
      "team-tracker": { type: "http", url: "https://example.test/api/mcp", headers: { Authorization: `Bearer ${JWT}` } },
      design: { type: "http", url: "https://example.test/design", auth: { type: "oauth", credentialId: "mcp_oauth:profile:default:x", tokenUrl: "https://example.test/token", clientId: "public" } },
      tools: { type: "stdio", command: "tool.exe", args: ["serve", "--api-key", API_KEY], env: { MODE: "fast", GITHUB_TOKEN: "GITHUB_TOKEN" } },
      local: { command: "uvx", args: ["blender-mcp"], env: { BLENDER_PATH: "C:/Blender" } },
    },
  }, null, 2));
  await put(join(root, "outside/stolen.md"), "stolen\n");
  await symlink(join(root, "outside"), join(source, "skills/alpha/escape"), "junction");
  await put(join(root, "agents-skills/delta/SKILL.md"), "---\ndescription: Delta\n---\n");
  return { root, source, home };
}

const manifestOf = async (home: string): Promise<Manifest> => JSON.parse(await readFile(join(home, "import/manifest.json"), "utf8"));

test("imports skills with provenance, user rules, and leaves the source untouched", async (t) => {
  const { source, home } = await fixture(t);
  const before = await snapshot(source);
  const report = await importProfile(source, home);
  assert.equal(report.changed, true);
  assert.deepEqual([report.skills, report.rules, report.mcpServers], [4, 2, 4]);
  assert.deepEqual(await snapshot(source), before);

  const m = await manifestOf(home);
  assert.deepEqual(m.skills.map((s) => [s.name, s.provider]), [["alpha", "native"], ["gamma", "omp-plugins"], ["alpha@omp-managed", "omp-managed"], ["beta", "omp-managed"]]);
  const alpha = m.skills[0];
  assert.equal(alpha.sourcePath, join(source, "skills", "alpha"));
  assert.equal(alpha.description, "Alpha skill folded.");
  assert.equal(alpha.frontmatter.metadata, undefined);
  assert.deepEqual(alpha.files.map((f) => f.path), ["SKILL.md", "references/notes.md"]);
  assert.equal(alpha.files[0].sha256, sha(await readFile(join(source, "skills/alpha/SKILL.md"))));
  assert.equal(m.skills[3].description, "Beta skill");
  assert.deepEqual(await readFile(join(home, "import/skills/alpha/references/notes.md"), "utf8"), "notes\n");
  assert.equal(await readFile(join(home, "import/skills/alpha@omp-managed/SKILL.md"), "utf8"), "---\ndescription: Managed alpha\n---\nOther\n");
  for (const skipped of ["logo.png", ".env", "creds.md", "escape"]) assert.equal(existsSync(join(home, "import/skills/alpha", skipped)), false, skipped);
  assert.ok(report.unsupported.includes("native:alpha/logo.png: binary"));
  assert.ok(report.unsupported.includes("native:alpha/.env: secret file"));
  assert.ok(report.unsupported.includes("native:alpha/creds.md: contains secret-like value"));

  for (const name of ["AGENTS", "RULES"]) {
    assert.deepEqual(await readFile(join(home, `import/context/${name}.md`)), await readFile(join(source, `${name}.md`)));
  }
  assert.deepEqual(m.context.map((c) => [c.name, c.sourcePath]), [["AGENTS", join(source, "AGENTS.md")], ["RULES", join(source, "RULES.md")]]);

  const profile = await readProfile(home);
  assert.ok(profile);
  assert.equal(profile.source, source);
  assert.equal(profile.importedAt, m.importedAt);
  assert.deepEqual(profile.rules.map((r) => [r.name, r.sticky]), [["AGENTS", false], ["RULES", true]]);
  assert.equal(profile.skills[0].path, join(home, "import", "skills", "alpha"));
});

test("re-import is a no-op until the source changes, and leaves no stage dirs", async (t) => {
  const { source, home } = await fixture(t);
  await importProfile(source, home);
  const first = await readFile(join(home, "import/manifest.json"), "utf8");
  const again = await importProfile(source, home);
  assert.equal(again.changed, false);
  assert.equal(await readFile(join(home, "import/manifest.json"), "utf8"), first);

  await writeFile(join(source, "RULES.md"), "Changed rule.\n");
  assert.equal((await importProfile(source, home)).changed, true);
  assert.equal(await readFile(join(home, "import/context/RULES.md"), "utf8"), "Changed rule.\n");
  assert.deepEqual((await readdir(home)).filter((n) => n.startsWith(".import-")), []);
});

test("mcp.json credentials become ${VAR} references and never reach disk", async (t) => {
  const { source, home } = await fixture(t);
  const report = await importProfile(source, home);
  const { servers } = JSON.parse(await readFile(join(home, "import/mcp.json"), "utf8"));

  assert.deepEqual(servers["team-tracker"].headers, { Authorization: "Bearer ${APOLLO_MCP_TEAM_TRACKER_TOKEN}" });
  assert.equal(servers["team-tracker"].enabled, false);
  assert.deepEqual(servers["team-tracker"].needsSecret, ["APOLLO_MCP_TEAM_TRACKER_TOKEN"]);

  assert.deepEqual(servers.design.headers, { Authorization: "Bearer ${APOLLO_MCP_DESIGN_TOKEN}" });
  assert.equal(servers.design.auth.credentialId, "mcp_oauth:profile:default:x");
  assert.equal(servers.design.enabled, false);

  assert.deepEqual(servers.tools.args, ["serve", "--api-key", "${APOLLO_MCP_TOOLS_API_KEY}"]);
  assert.deepEqual(servers.tools.env, { MODE: "fast", GITHUB_TOKEN: "${GITHUB_TOKEN}" });
  assert.deepEqual(servers.tools.needsSecret, ["APOLLO_MCP_TOOLS_API_KEY", "GITHUB_TOKEN"]);

  assert.deepEqual(servers.local, { command: "uvx", args: ["blender-mcp"], env: { BLENDER_PATH: "C:/Blender" }, type: "stdio", enabled: true });

  const everything = (await allText(home)) + JSON.stringify(report);
  for (const secret of [JWT, JWT.split(".")[2], API_KEY]) assert.equal(everything.includes(secret), false);
  assert.deepEqual((await manifestOf(home)).mcp?.servers.map((s) => [s.name, s.enabled]), [["team-tracker", false], ["design", false], ["tools", false], ["local", true]]);
});

test("a server the mcp-bridge settings map to service auth imports with it, without the legacy bearer", async (t) => {
  const { source, home } = await fixture(t);
  const mcpPath = join(source, "mcp.json");
  const mcp = JSON.parse(await readFile(mcpPath, "utf8"));
  mcp.mcpServers["acme-tracker"] = {
    type: "http",
    url: "https://dashboard.example.com/api/mcp/",
    headers: { Authorization: `Bearer ${JWT}`, "X-Client": "omp" },
  };
  await writeFile(mcpPath, JSON.stringify(mcp));

  const serviceImports = serviceImportsOf([
    { type: "example-service", tokenUrl: "https://example.com/oidc/service-token", hosts: ["example.com"], audiences: ["tracker"],
      import: { server: "acme-tracker", url: "https://dashboard.example.com/api/mcp", clientId: "apollo-core", audience: "tracker", secretRef: "APOLLO_EXAMPLE_CLIENT_SECRET" } },
    { type: "no-import", tokenUrl: "https://example.com/t", hosts: ["example.com"], audiences: ["x"] },
    { type: "broken", import: { server: "acme-tracker" } },
  ]);
  assert.equal(serviceImports.length, 1, "only a complete import block counts");
  const report = await importProfile(source, home, { serviceImports });
  const { servers } = JSON.parse(await readFile(join(home, "import/mcp.json"), "utf8"));
  assert.deepEqual(servers["acme-tracker"], {
    type: "http",
    url: "https://dashboard.example.com/api/mcp/",
    headers: { "X-Client": "omp" },
    auth: {
      type: "example-service",
      clientId: "apollo-core",
      audience: "tracker",
      secretRef: "APOLLO_EXAMPLE_CLIENT_SECRET",
      tokenUrl: "https://example.com/oidc/service-token",
    },
    enabled: true,
  });
  const entry = (await manifestOf(home)).mcp?.servers.find((s) => s.name === "acme-tracker");
  assert.deepEqual(entry, { name: "acme-tracker", transport: "http", enabled: true, needsSecret: [] });
  // Other servers keep their generic redaction.
  assert.deepEqual(servers["team-tracker"].needsSecret, ["APOLLO_MCP_TEAM_TRACKER_TOKEN"]);

  const everything = (await allText(home)) + JSON.stringify(report);
  for (const leaked of [JWT, JWT.split(".")[2], "APOLLO_MCP_ACME_TRACKER_TOKEN"]) assert.equal(everything.includes(leaked), false, leaked);
  assert.equal((await importProfile(source, home, { serviceImports })).changed, false);
  // Without the mapping (no plugin supplies it) the same server imports with the generic redaction.
  await importProfile(source, home);
  const plain = JSON.parse(await readFile(join(home, "import/mcp.json"), "utf8")).servers["acme-tracker"];
  assert.equal(plain.auth, undefined);
  assert.deepEqual(plain.needsSecret, ["APOLLO_MCP_ACME_TRACKER_TOKEN"]);
});

test("symlinks escaping the source root are not followed", async (t) => {
  const { source, home } = await fixture(t);
  const report = await importProfile(source, home);
  assert.ok(report.unsupported.includes("native:alpha/escape: symlink escapes source root"));
  assert.equal([...(await snapshot(home)).keys()].some((p) => p.includes("stolen")), false);
});

test("text files up to 2 MiB are copied; larger ones are refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "apollo-import-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "agent");
  const home = join(root, "home");
  assert.equal(FILE_CAP, 2 * 1024 * 1024);
  await put(join(source, "skills/big/SKILL.md"), "---\ndescription: Big\n---\n");
  await put(join(source, "skills/big/data/exact.json"), "a".repeat(FILE_CAP));
  await put(join(source, "skills/big/data/over.json"), "a".repeat(FILE_CAP + 1));
  const report = await importProfile(source, home);
  assert.equal((await readFile(join(home, "import/skills/big/data/exact.json"))).length, FILE_CAP);
  assert.equal(existsSync(join(home, "import/skills/big/data/over.json")), false);
  assert.ok(report.unsupported.includes("native:big/data/over.json: over 2 MiB"));
});

test("dryRun reports the same plan and writes nothing", async (t) => {
  const { source, home } = await fixture(t);
  const dry = await importProfile(source, home, { dryRun: true });
  assert.equal(existsSync(home), false);
  assert.equal(await readProfile(home), null);
  const real = await importProfile(source, home);
  assert.deepEqual(dry, real);

  const manifest = await readFile(join(home, "import/manifest.json"), "utf8");
  await writeFile(join(source, "AGENTS.md"), "# Changed\n");
  assert.equal((await importProfile(source, home, { dryRun: true })).changed, true);
  assert.equal(await readFile(join(home, "import/manifest.json"), "utf8"), manifest);
  assert.equal(await readFile(join(home, "import/context/AGENTS.md"), "utf8"), "# Agents\nBe lazy.\n");
});

test("~/.agents skills only import when passed explicitly; home inside source is refused", async (t) => {
  const { root, source, home } = await fixture(t);
  await importProfile(source, home);
  assert.equal((await readProfile(home))?.skills.some((s) => s.name === "delta"), false);
  await importProfile(source, home, { agentsSkills: join(root, "agents-skills") });
  assert.deepEqual((await readProfile(home))?.skills.filter((s) => s.name === "delta").map((s) => s.provider), ["agents"]);
  await assert.rejects(importProfile(source, join(source, "apollo")), /inside the source/);
});
