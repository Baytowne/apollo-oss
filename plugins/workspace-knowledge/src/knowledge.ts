// User-level skills and rules from the Apollo-owned import copy (<home>/import). Never touches an OMP directory.
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolResult } from "@apollo/plugin-sdk";
import type { RuleInfo, SkillInfo } from "@apollo/protocol";

export const MAX_RULE_CHARS = 32_000;
export const MAX_SKILL_FILE_CHARS = 256_000;
export const MAX_SKILL_MD_BYTES = 1024 * 1024;
export const MAX_SUMMARY_SKILLS = 200;
export const MAX_DESCRIPTION_CHARS = 300;
export const MAX_LISTED_FILES = 200;

export interface KnowledgeSettings {
  homeDir: string;
  disabledSkills: string[];
  disabledRules: string[];
}

export interface Skill {
  name: string;
  description: string;
  /** Real path of the skill directory under <home>/import/skills. */
  dir: string;
  /** Original source path recorded by the importer, else the Apollo copy. */
  source: string;
  provider: string | null;
  sha256: string | null;
  /** Frontmatter keys other than name/description. */
  metadata: Record<string, unknown>;
  enabled: boolean;
}

export type RuleName = "AGENTS" | "RULES";

export interface Rule {
  name: RuleName;
  path: string;
  source: string;
  sha256: string | null;
  sticky: boolean;
  enabled: boolean;
}

export interface Profile {
  importRoot: string;
  imported: boolean;
  source: string | null;
  importedAt: string | null;
  skills: Skill[];
  rules: Rule[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** The plain-object part of an IPC/JSON value; anything else reads as empty. */
const fields = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

interface ManifestSkill {
  name: string | null;
  provider: string | null;
  sourcePath: string | null;
  sha256: string | null;
  frontmatter: Record<string, string>;
}

/** The parts of the importer's manifest.json this plugin consumes. */
interface Manifest {
  imported: boolean;
  source: string | null;
  importedAt: string | null;
  /** Keyed by directory name under skills/, in importer (priority) order. */
  skills: Map<string, ManifestSkill>;
  context: Partial<Record<RuleName, { sourcePath: string | null; sha256: string | null }>>;
}

function parseManifest(raw: unknown): Manifest {
  const m = fields(raw);
  const skills = new Map<string, ManifestSkill>();
  for (const e of Array.isArray(m.skills) ? m.skills.map(fields) : []) {
    const dir = /^skills\/([^/\\]+)$/.exec(str(e.dir) ?? "")?.[1];
    if (!dir || dir === "." || dir === ".." || skills.has(dir)) continue;
    const frontmatter = Object.fromEntries(Object.entries(fields(e.frontmatter)).filter((kv): kv is [string, string] => typeof kv[1] === "string"));
    skills.set(dir, { name: str(e.name), provider: str(e.provider), sourcePath: str(e.sourcePath), sha256: str(e.sha256), frontmatter });
  }
  const context: Manifest["context"] = {};
  for (const c of Array.isArray(m.context) ? m.context.map(fields) : []) {
    if ((c.name === "AGENTS" || c.name === "RULES") && !context[c.name]) context[c.name] = { sourcePath: str(c.sourcePath), sha256: str(c.sha256) };
  }
  return { imported: raw !== null, source: str(m.source), importedAt: str(m.importedAt), skills, context };
}

export function parseSettings(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): KnowledgeSettings {
  return {
    homeDir: resolve(str(raw.homeDir) ?? str(env.APOLLO_HOME) ?? join(homedir(), ".apollo")),
    disabledSkills: strings(raw.disabledSkills),
    disabledRules: strings(raw.disabledRules),
  };
}

/** Replace the toggle lists present in `params`; used by rpc `configure`. */
export function configure(settings: KnowledgeSettings, params: unknown): KnowledgeSettings {
  const p = fields(params);
  return {
    ...settings,
    disabledSkills: p.disabledSkills === undefined ? settings.disabledSkills : strings(p.disabledSkills),
    disabledRules: p.disabledRules === undefined ? settings.disabledRules : strings(p.disabledRules),
  };
}

// ponytail: YAML subset (top-level scalars, quoted strings, `|`/`>` block scalars, flow lists); nested maps are skipped.
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const lines = m[1].split(/\r?\n/);
  const data: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, value] = kv;
    const block: string[] = [];
    while (i + 1 < lines.length && (lines[i + 1].trim() === "" || /^[ \t]/.test(lines[i + 1]))) block.push(lines[++i]);
    const style = /^([|>])[-+]?$/.exec(value)?.[1];
    if (style) {
      const indent = Math.min(...block.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
      const body = block.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join("\n").trimEnd();
      data[key] = style === "|" ? body : body.replace(/([^\n])\n(?=[^\n])/g, "$1 ").replace(/\n\n/g, "\n");
    } else if (value !== "") {
      data[key] = scalar(value);
    }
  }
  return { data, body: text.slice(m[0].length) };
}

function scalar(raw: string): unknown {
  const v = raw.trim();
  if (/^".*"$/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(",").map((s) => scalar(s)).filter((s) => s !== "");
  if (v === "true" || v === "false") return v === "true";
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  return v.replace(/\s+#.*$/, "");
}

const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`import manifest ${path} is not valid JSON; re-run the profile import`);
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/** Load the imported profile fresh on every call; re-imports are picked up without a restart. */
export async function loadProfile(settings: KnowledgeSettings): Promise<Profile> {
  const importRoot = join(settings.homeDir, "import");
  const manifest = parseManifest(await readJson(join(importRoot, "manifest.json")));

  const rules: Rule[] = [];
  for (const name of ["AGENTS", "RULES"] as const) {
    const path = join(importRoot, "context", `${name}.md`);
    if (!(await isRegularFile(path))) continue;
    const entry = manifest.context[name];
    rules.push({
      name,
      path,
      source: entry?.sourcePath ?? path,
      sha256: entry?.sha256 ?? null,
      sticky: name === "RULES",
      enabled: !settings.disabledRules.includes(name),
    });
  }

  return {
    importRoot,
    imported: manifest.imported,
    source: manifest.source,
    importedAt: manifest.importedAt,
    skills: await loadSkills(join(importRoot, "skills"), manifest, settings),
    rules,
  };
}

async function loadSkills(skillsRoot: string, manifest: Manifest, settings: KnowledgeSettings): Promise<Skill[]> {
  let root: string;
  let dirNames: string[];
  try {
    root = await realpath(skillsRoot);
    // Dirent.isDirectory() is false for symlinks and junctions, so linked skill dirs never load.
    dirNames = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }

  const entries = manifest.skills;
  // Importer order carries its priority resolution; unlisted dirs follow alphabetically.
  const ordered = [...[...entries.keys()].filter((d) => dirNames.includes(d)), ...dirNames.filter((d) => !entries.has(d))];

  const taken = new Set<string>();
  const skills: Skill[] = [];
  for (const dirName of ordered) {
    const dir = join(root, dirName);
    const real = await realpath(dir).catch(() => null);
    if (!real || !inside(root, real) || real === root) continue;
    const md = join(real, "SKILL.md");
    const info = await lstat(md).catch(() => null);
    if (!info?.isFile() || info.size > MAX_SKILL_MD_BYTES) continue;
    const { data } = parseFrontmatter(await readFile(md, "utf8"));
    const entry = entries.get(dirName);
    // The copied SKILL.md is authoritative and typed; the manifest's string-only frontmatter fills gaps.
    const front: Record<string, unknown> = { ...entry?.frontmatter, ...data };

    const base = str(front.name) ?? dirName;
    let name = entry?.name ?? base;
    if (taken.has(name)) {
      const ns = `${base}@${entry?.provider ?? dirName}`;
      name = ns;
      for (let n = 2; taken.has(name); n++) name = `${ns}~${n}`;
    }
    taken.add(name);

    const { name: _n, description, ...metadata } = front;
    skills.push({
      name,
      description: typeof description === "string" ? description : "",
      dir: real,
      source: entry?.sourcePath ?? real,
      provider: entry?.provider ?? null,
      sha256: entry?.sha256 ?? null,
      metadata,
      enabled: front.enabled !== false && !settings.disabledSkills.includes(name),
    });
  }
  return skills;
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const capText = (text: string, max: number) =>
  text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };

export const skillInfos = (p: Profile): (SkillInfo & { metadata: Record<string, unknown> })[] =>
  p.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, enabled: s.enabled, metadata: s.metadata }));

export const ruleInfos = (p: Profile): RuleInfo[] =>
  p.rules.map((r) => ({ name: r.name, source: r.source, sticky: r.sticky, enabled: r.enabled }));

export interface ContextResult {
  imported: boolean;
  importRoot: string;
  source: string | null;
  importedAt: string | null;
  rules: { name: RuleName; source: string; path: string; sha256: string | null; sticky: boolean; text: string; truncated: boolean }[];
  skills: { name: string; description: string; source: string; sha256: string | null }[];
  /** Enabled skills left out of `skills` by MAX_SUMMARY_SKILLS. */
  omittedSkills: number;
  /** Ready-to-inject system prompt section; empty when nothing is enabled. */
  prompt: string;
}

/** User-level context only; project AGENTS.md/RULES.md come from the thread runner in core. */
export async function buildContext(p: Profile): Promise<ContextResult> {
  const rules: ContextResult["rules"] = [];
  for (const r of p.rules.filter((r) => r.enabled)) {
    const { text, truncated } = capText(await readFile(r.path, "utf8"), MAX_RULE_CHARS);
    if (text.trim()) rules.push({ name: r.name, source: r.source, path: r.path, sha256: r.sha256, sticky: r.sticky, text, truncated });
  }
  const enabled = p.skills.filter((s) => s.enabled);
  const skills = enabled.slice(0, MAX_SUMMARY_SKILLS).map((s) => ({
    name: s.name,
    description: oneLine(s.description, MAX_DESCRIPTION_CHARS),
    source: s.source,
    sha256: s.sha256,
  }));
  const omittedSkills = enabled.length - skills.length;

  const parts = rules.map(
    (r) => `<user_${r.name === "RULES" ? "rules" : "agents_md"} source="${r.source}">\n${r.text}${r.truncated ? "\n[truncated]" : ""}\n</user_${r.name === "RULES" ? "rules" : "agents_md"}>`,
  );
  if (skills.length) {
    const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
    if (omittedSkills) lines.push(`- (${omittedSkills} more; call list_skills)`);
    parts.push(`<skills>\nA matching skill MUST be read with read_skill(name) before acting.\n${lines.join("\n")}\n</skills>`);
  }
  return { imported: p.imported, importRoot: p.importRoot, source: p.source, importedAt: p.importedAt, rules, skills, omittedSkills, prompt: parts.join("\n\n") };
}

export async function listSkillsTool(settings: KnowledgeSettings): Promise<ToolResult> {
  try {
    const skills = (await loadProfile(settings)).skills.filter((s) => s.enabled);
    if (!skills.length) return { output: "No imported skills are enabled." };
    return { output: skills.map((s) => `${s.name}: ${oneLine(s.description, MAX_DESCRIPTION_CHARS)}`).join("\n") };
  } catch (e) {
    return { output: `Error: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}

export async function readSkillTool(settings: KnowledgeSettings, input: unknown): Promise<ToolResult> {
  try {
    const { name, path } = fields(input);
    if (typeof name !== "string") throw new Error("name must be a string");
    if (path !== undefined && typeof path !== "string") throw new Error("path must be a string");
    const skill = (await loadProfile(settings)).skills.find((s) => s.name === name && s.enabled);
    if (!skill) throw new Error(`unknown skill: ${name}`);
    const rel = path ?? "SKILL.md";
    if (rel === "" || rel.includes("\0") || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes("..")) {
      throw new Error(`path must stay inside the skill directory: ${rel}`);
    }
    const real = await realpath(resolve(skill.dir, rel)).catch(() => null);
    if (!real) throw new Error(`not found in skill ${skill.name}: ${rel}`);
    if (!inside(skill.dir, real)) throw new Error(`path must stay inside the skill directory: ${rel}`);

    if ((await stat(real)).isDirectory()) {
      const files = await listFiles(real);
      return { output: files.length ? files.join("\n") : "(empty directory)" };
    }
    const { text, truncated } = capText(await readFile(real, "utf8"), MAX_SKILL_FILE_CHARS);
    let output = truncated ? `${text}\n[truncated at ${MAX_SKILL_FILE_CHARS} chars]` : text;
    if (path === undefined) {
      const attached = (await listFiles(skill.dir)).filter((f) => f !== "SKILL.md");
      if (attached.length) output += `\n\n[attached files; read with read_skill(name, path)]\n${attached.join("\n")}`;
    }
    return { output };
  } catch (e) {
    return { output: `Error: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}

/** Relative `/`-separated paths under `dir`, symlinks skipped, at most MAX_LISTED_FILES. */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, prefix: string) => {
    for (const ent of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_LISTED_FILES) return;
      if (ent.isDirectory()) {
        out.push(`${prefix}${ent.name}/`);
        await walk(join(d, ent.name), `${prefix}${ent.name}/`);
      } else if (ent.isFile()) out.push(`${prefix}${ent.name}`);
    }
  };
  await walk(dir, "");
  return out;
}
