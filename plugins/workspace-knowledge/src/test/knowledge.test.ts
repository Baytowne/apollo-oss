import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MAX_RULE_CHARS,
  buildContext,
  configure,
  listSkillsTool,
  loadProfile,
  parseFrontmatter,
  parseSettings,
  readSkillTool,
  ruleInfos,
  skillInfos,
} from "../knowledge.js";

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Temp Apollo home with a realistic imported profile. */
function profile(): string {
  const home = mkdtempSync(join(tmpdir(), "apollo-knowledge-"));
  const imp = join(home, "import");
  put(join(imp, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: >-\n  Alpha does\n  things\nlicense: MIT\n---\n# Alpha\nUse alpha.\n");
  put(join(imp, "skills", "alpha", "refs", "a.md"), "attached A\n");
  put(join(imp, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: 'Beta skill'\n---\nbeta body\n");
  put(join(imp, "skills", "off", "SKILL.md"), "---\nname: off\ndescription: never shown\nenabled: false\n---\n");
  put(join(imp, "skills", "one", "SKILL.md"), "---\nname: shared\ndescription: first shared\n---\n");
  put(join(imp, "skills", "two", "SKILL.md"), "---\nname: shared\ndescription: second shared\n---\n");
  put(join(imp, "skills", "cap@omp-plugins", "SKILL.md"), "---\nname: cap\ndescription: plugin cap\n---\n");
  put(join(imp, "skills", "cap", "SKILL.md"), "---\nname: cap\ndescription: native cap\n---\n");
  put(join(imp, "skills", "nomd", "README.md"), "no SKILL.md here\n");
  put(join(imp, "context", "AGENTS.md"), "Be terse.\n");
  put(join(imp, "context", "RULES.md"), "Never print base64.\n");
  put(join(home, "outside", "secret.txt"), "TOP SECRET\n");
  put(
    join(imp, "manifest.json"),
    JSON.stringify({
      version: 1,
      source: "C:/Users/u/.omp/agent",
      importedAt: "2026-10-10T00:00:00.000Z",
      skills: [
        { name: "cap", dir: "skills/cap", description: "native cap", provider: "native", sourcePath: "C:/omp/skills/cap", sha256: "aa", frontmatter: { name: "cap" } },
        { name: "cap@omp-plugins", dir: "skills/cap@omp-plugins", provider: "omp-plugins", sourcePath: "C:/omp/plugins/cap", sha256: "bb", frontmatter: { name: "cap" } },
        { name: "alpha", dir: "skills/alpha", provider: "native", sourcePath: "C:/omp/skills/alpha", sha256: "cc", frontmatter: { name: "alpha", license: "MIT", custom: "kept" } },
        { name: "evil", dir: "../evil" },
      ],
      context: [
        { name: "AGENTS", path: "context/AGENTS.md", sourcePath: "C:/omp/AGENTS.md", sha256: "dd" },
        { name: "RULES", path: "context/RULES.md", sourcePath: "C:/omp/RULES.md", sha256: "ee" },
      ],
      mcp: { servers: 5 },
    }),
  );
  return home;
}

const settingsFor = (home: string, extra: Record<string, unknown> = {}) => parseSettings({ homeDir: home, ...extra }, {});

test("parseSettings defaults homeDir to APOLLO_HOME and drops non-string toggles", () => {
  const s = parseSettings({ disabledSkills: ["a", 3], disabledRules: "RULES" }, { APOLLO_HOME: join(tmpdir(), "th") });
  assert.equal(s.homeDir, join(tmpdir(), "th"));
  assert.deepEqual(s.disabledSkills, ["a"]);
  assert.deepEqual(s.disabledRules, []);
});

test("parseFrontmatter handles scalars, quotes, block scalars and flow lists; skips nested maps", () => {
  const { data, body } = parseFrontmatter(
    "---\r\nname: \"x y\"\r\ndescription: |\r\n  line1\r\n  line2\r\nhide: true\r\ntags: [a, 'b']\r\nmetadata:\r\n  author: z\r\nn: 3\r\n---\r\nbody\r\n",
  );
  assert.deepEqual(data, { name: "x y", description: "line1\nline2", hide: true, tags: ["a", "b"], n: 3 });
  assert.equal(body, "body\r\n");
  assert.deepEqual(parseFrontmatter("no frontmatter").data, {});
});

test("valid skill: listed with folded description, read with attachments, provenance and unknown metadata kept", async () => {
  const s = settingsFor(profile());
  const list = await listSkillsTool(s);
  assert.equal(list.isError, undefined);
  assert.match(list.output, /^alpha: Alpha does things$/m);
  assert.doesNotMatch(list.output, /nomd/);

  const md = await readSkillTool(s, { name: "alpha" });
  assert.equal(md.isError, undefined);
  assert.match(md.output, /# Alpha\nUse alpha\./);
  assert.match(md.output, /\[attached files[^\n]*\]\nrefs\/\nrefs\/a\.md$/);

  assert.equal((await readSkillTool(s, { name: "alpha", path: "refs/a.md" })).output, "attached A\n");
  assert.equal((await readSkillTool(s, { name: "alpha", path: "refs" })).output, "a.md");

  const alpha = skillInfos(await loadProfile(s)).find((x) => x.name === "alpha")!;
  assert.equal(alpha.source, "C:/omp/skills/alpha");
  assert.equal(alpha.enabled, true);
  assert.deepEqual(alpha.metadata, { license: "MIT", custom: "kept" });
});

test("traversal, absolute paths and symlink escapes are rejected", async () => {
  const home = profile();
  const s = settingsFor(home);
  for (const path of ["../beta/SKILL.md", "refs/../../beta/SKILL.md", join(home, "outside", "secret.txt"), "C:secret", "/etc/passwd", ""]) {
    const r = await readSkillTool(s, { name: "alpha", path });
    assert.equal(r.isError, true, path);
    assert.doesNotMatch(r.output, /TOP SECRET|beta body/);
  }
  assert.equal((await readSkillTool(s, { name: "alpha", path: "missing.md" })).isError, true);
  assert.equal((await readSkillTool(s, { name: "../outside" })).isError, true);
  assert.equal((await readSkillTool(s, {})).isError, true);

  // Junctions need no privilege on Windows; dir symlinks elsewhere.
  symlinkSync(join(home, "outside"), join(home, "import", "skills", "alpha", "link"), "junction");
  const viaLink = await readSkillTool(s, { name: "alpha", path: "link/secret.txt" });
  assert.equal(viaLink.isError, true);
  assert.match(viaLink.output, /inside the skill directory/);
  assert.doesNotMatch((await readSkillTool(s, { name: "alpha" })).output, /link/);

  put(join(home, "outside", "linked", "SKILL.md"), "---\nname: linked\ndescription: escaped\n---\n");
  symlinkSync(join(home, "outside", "linked"), join(home, "import", "skills", "linked"), "junction");
  assert.equal((await loadProfile(s)).skills.some((x) => x.name === "linked"), false);
});

test("disabled skills are hidden from listing and reads; configure toggles live", async () => {
  const home = profile();
  let s = settingsFor(home, { disabledSkills: ["beta"] });
  const list = (await listSkillsTool(s)).output;
  assert.doesNotMatch(list, /^beta:/m);
  assert.doesNotMatch(list, /never shown/);
  assert.equal((await readSkillTool(s, { name: "beta" })).isError, true);
  assert.equal((await readSkillTool(s, { name: "off" })).isError, true);
  const infos = skillInfos(await loadProfile(s));
  assert.equal(infos.find((x) => x.name === "beta")!.enabled, false);
  assert.equal(infos.find((x) => x.name === "off")!.enabled, false);
  assert.equal((await buildContext(await loadProfile(s))).skills.some((x) => x.name === "beta"), false);

  s = configure(s, { disabledSkills: [] });
  assert.match((await readSkillTool(s, { name: "beta" })).output, /beta body/);
  s = configure(s, { disabledRules: ["RULES"] });
  assert.deepEqual(s.disabledSkills, []);
  assert.deepEqual(s.disabledRules, ["RULES"]);
});

test("same-name collisions keep both skills under namespaced names", async () => {
  const s = settingsFor(profile());
  const skills = (await loadProfile(s)).skills;
  const byName = new Map(skills.map((x) => [x.name, x]));
  assert.equal(byName.get("shared")!.description, "first shared");
  assert.equal(byName.get("shared@two")!.description, "second shared");
  assert.equal(byName.get("cap")!.description, "native cap");
  assert.equal(byName.get("cap@omp-plugins")!.description, "plugin cap");
  assert.equal(new Set(skills.map((x) => x.name)).size, skills.length);
  // Importer priority order first, then remaining dirs alphabetically.
  assert.deepEqual(skills.map((x) => x.name), ["cap", "cap@omp-plugins", "alpha", "beta", "off", "shared", "shared@two"]);
  assert.match((await readSkillTool(s, { name: "shared@two" })).output, /second shared/);
});

test("context returns user AGENTS/RULES, skills summary and provenance; rules toggle and bound", async () => {
  const home = profile();
  const s = settingsFor(home);
  const p = await loadProfile(s);
  assert.deepEqual(ruleInfos(p), [
    { name: "AGENTS", source: "C:/omp/AGENTS.md", sticky: false, enabled: true },
    { name: "RULES", source: "C:/omp/RULES.md", sticky: true, enabled: true },
  ]);

  const ctx = await buildContext(p);
  assert.equal(ctx.imported, true);
  assert.equal(ctx.source, "C:/Users/u/.omp/agent");
  assert.equal(ctx.importedAt, "2026-10-10T00:00:00.000Z");
  assert.deepEqual(ctx.rules.map((r) => [r.name, r.text, r.sha256, r.truncated]), [
    ["AGENTS", "Be terse.\n", "dd", false],
    ["RULES", "Never print base64.\n", "ee", false],
  ]);
  assert.match(ctx.prompt, /<user_agents_md source="C:\/omp\/AGENTS\.md">\nBe terse\./);
  assert.match(ctx.prompt, /<user_rules source="C:\/omp\/RULES\.md">\nNever print base64\./);
  assert.match(ctx.prompt, /<skills>[\s\S]*- alpha: Alpha does things[\s\S]*<\/skills>/);
  assert.doesNotMatch(ctx.prompt, /never shown/);
  assert.equal(ctx.skills.find((x) => x.name === "cap")!.source, "C:/omp/skills/cap");
  assert.equal(ctx.omittedSkills, 0);

  put(join(home, "import", "context", "AGENTS.md"), "x".repeat(MAX_RULE_CHARS + 10));
  const off = await buildContext(await loadProfile(configure(s, { disabledRules: ["RULES"] })));
  assert.deepEqual(off.rules.map((r) => r.name), ["AGENTS"]);
  assert.equal(off.rules[0].text.length, MAX_RULE_CHARS);
  assert.equal(off.rules[0].truncated, true);
  assert.doesNotMatch(off.prompt, /user_rules/);
});

test("missing import yields an empty profile; corrupt manifest is a clear error", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-knowledge-empty-"));
  const s = settingsFor(home);
  const ctx = await buildContext(await loadProfile(s));
  assert.deepEqual([ctx.imported, ctx.rules, ctx.skills, ctx.prompt], [false, [], [], ""]);
  assert.equal((await listSkillsTool(s)).output, "No imported skills are enabled.");

  put(join(home, "import", "manifest.json"), "{oops");
  await assert.rejects(loadProfile(s), /not valid JSON/);
  assert.equal((await listSkillsTool(s)).isError, true);
});
