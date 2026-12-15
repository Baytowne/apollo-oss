import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ImportReport } from "@apollo/protocol";
import { isRecord } from "./guards.js";

/**
 * One-time OMP profile import. Reads an OMP agent directory (never writes to it) and produces
 * Apollo-owned copies under `<home>/import/`: skills, user AGENTS.md/RULES.md, and a credential-free
 * mcp.json. Nothing here loads or talks to OMP at runtime.
 */

export const FILE_CAP = 2 << 20;
export const TOTAL_CAP = 64 << 20;
const MAX_DEPTH = 8;

/**
 * An imported MCP server that moves from a literal bearer to client-credentials service auth: a server named `server`
 * at `url` gets `auth` (an mcp-bridge `serviceTokens` rule's type, tokenUrl and the entry's client fields) instead.
 * Supplied by the mcp-bridge settings (`serviceTokens[].import`), never built in.
 */
export interface ServiceImport { server: string; url: string; auth: Record<string, string> }

export interface ImportOptions { dryRun?: boolean; agentsSkills?: string; serviceImports?: ServiceImport[] }

/** `serviceTokens` rules with an `import` block as ServiceImports; anything malformed is skipped. */
export function serviceImports(rules: unknown): ServiceImport[] {
  if (!Array.isArray(rules)) return [];
  const str = (v: unknown): v is string => typeof v === "string" && v !== "";
  return rules.flatMap((r) => {
    const i: unknown = isRecord(r) ? r.import : undefined;
    if (!isRecord(r) || !isRecord(i) || !str(r.type) || !str(r.tokenUrl) || !str(i.server) || !str(i.url) || !str(i.clientId) || !str(i.audience) || !str(i.secretRef)) return [];
    return [{ server: i.server, url: i.url.replace(/\/+$/, ""), auth: { type: r.type, clientId: i.clientId, audience: i.audience, secretRef: i.secretRef, tokenUrl: r.tokenUrl } }];
  });
}

export interface ManifestFile { path: string; sha256: string; size: number }
export interface ManifestSkill {
  name: string;
  /** Relative to `<home>/import`, always `skills/<name>`. */
  dir: string;
  description: string;
  provider: string;
  priority: number;
  sourcePath: string;
  sha256: string;
  frontmatter: Record<string, string>;
  files: ManifestFile[];
}
export interface ManifestContext { name: "AGENTS" | "RULES"; path: string; sourcePath: string; sha256: string }
export interface ImportedMcpServer { name: string; transport: "stdio" | "http" | "sse"; enabled: boolean; needsSecret: string[] }
export interface Manifest {
  version: 1;
  source: string;
  skills: ManifestSkill[];
  context: ManifestContext[];
  mcp: { sourcePath: string; sha256: string; servers: ImportedMcpServer[] } | null;
  counts: { skills: number; rules: number; mcpServers: number };
  unsupported: string[];
  /** sha256 of the manifest minus `digest`/`importedAt`; equal digest means nothing to do. */
  digest: string;
  importedAt: string;
}

export interface ImportedSkill { name: string; description: string; source: string; provider: string; path: string }
export interface ImportedRule { name: "AGENTS" | "RULES"; source: string; sticky: boolean; path: string }
export interface Profile {
  source: string;
  importedAt: string;
  root: string;
  skills: ImportedSkill[];
  rules: ImportedRule[];
  mcpServers: ImportedMcpServer[];
  unsupported: string[];
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const exists = (p: string) => lstat(p).then(() => true, () => false);
const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r));
};

const SAFE_NAME = /^[A-Za-z0-9][\w.-]{0,127}$/;
const SKIP_DIRS: Record<string, true> = { ".git": true, "node_modules": true, "__pycache__": true, ".DS_Store": true };
const SECRET_NAME = /^(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.\w+)?|secrets?(\.\w+)?)$|\.(pem|key|p12|pfx|jks|keystore|kdbx|token)$/i;
const JWT = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/;
const SECRET_VALUE = new RegExp(
  `${JWT.source}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_\\w{30,}|xox[abprs]-[\\w-]{10,}|AKIA[0-9A-Z]{16})\\b`,
);
const utf8 = new TextDecoder("utf-8", { fatal: true });

class Plan {
  files = new Map<string, Buffer>();
  total = 0;
  unsupported: string[] = [];

  skip(label: string, why: string): null {
    this.unsupported.push(`${label}: ${why}`);
    return null;
  }

  /** Reads one regular file if it is small, textual, and free of secret-looking values. */
  async take(abs: string, label: string): Promise<Buffer | null> {
    if ([abs, label].some((p) => SECRET_NAME.test(p.split(/[\\/:]/).pop()!))) return this.skip(label, "secret file");
    const { size } = await stat(abs);
    if (size > FILE_CAP) return this.skip(label, "over 2 MiB");
    if (this.total + size > TOTAL_CAP) return this.skip(label, "over 64 MiB total");
    const buf = await readFile(abs);
    if (buf.length > FILE_CAP) return this.skip(label, "over 2 MiB");
    let text: string;
    try {
      if (buf.includes(0)) throw new Error();
      text = utf8.decode(buf);
    } catch {
      return this.skip(label, "binary");
    }
    if (SECRET_VALUE.test(text)) return this.skip(label, "contains secret-like value");
    this.total += buf.length;
    return buf;
  }
}

// ---------- skills ----------

interface Root { provider: string; priority: number; dir: string; allow: string }
interface Candidate { name: string; provider: string; priority: number; sourcePath: string; files: Map<string, Buffer>; hash: string }

async function walk(plan: Plan, dir: string, rel: string, allow: string, out: Map<string, Buffer>, label: string, ancestors: Set<string>): Promise<void> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    if (SKIP_DIRS[e.name]) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    const lab = `${label}/${r}`;
    // realpath every entry: catches symlinks and Windows junctions alike.
    const real = await realpath(join(dir, e.name)).catch(() => null);
    if (!real || !inside(allow, real)) { plan.skip(lab, "symlink escapes source root"); continue; }
    const st = await stat(real);
    if (st.isDirectory()) {
      if (SECRET_NAME.test(e.name)) { plan.skip(lab, "secret directory"); continue; }
      if (ancestors.has(real) || ancestors.size >= MAX_DEPTH) { plan.skip(lab, "cyclic or too deep"); continue; }
      ancestors.add(real);
      await walk(plan, real, r, allow, out, label, ancestors);
      ancestors.delete(real);
    } else if (st.isFile()) {
      const buf = await plan.take(real, lab);
      if (buf) out.set(r, buf);
    } else plan.skip(lab, "not a regular file");
  }
}

async function scanRoot(plan: Plan, root: Root): Promise<Candidate[]> {
  const realDir = await realpath(root.dir).catch(() => null);
  if (!realDir) return [];
  if (!inside(root.allow, realDir)) {
    plan.skip(`${root.provider}:${root.dir}`, "skill root escapes source root");
    return [];
  }
  const out: Candidate[] = [];
  const entries = (await readdir(realDir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    const label = `${root.provider}:${e.name}`;
    const abs = join(realDir, e.name);
    const real = await realpath(abs).catch(() => null);
    if (!real) continue;
    if (!inside(root.allow, real)) { plan.skip(label, "symlink escapes source root"); continue; }
    if (!(await stat(real)).isDirectory() || !(await exists(join(real, "SKILL.md")))) continue;
    if (!SAFE_NAME.test(e.name)) { plan.skip(label, "unsafe skill name"); continue; }
    const files = new Map<string, Buffer>();
    await walk(plan, real, "", root.allow, files, label, new Set([real]));
    if (!files.has("SKILL.md")) {
      for (const b of files.values()) plan.total -= b.length;
      plan.skip(label, "SKILL.md rejected, skill skipped");
      continue;
    }
    const hash = sha([...files].map(([p, b]) => `${p}\0${sha(b)}\n`).join(""));
    out.push({ name: e.name, provider: root.provider, priority: root.priority, sourcePath: join(root.dir, e.name), files, hash });
  }
  return out;
}

async function pluginRoots(plan: Plan, source: string): Promise<Root[]> {
  const pluginsDir = resolve(source, "..", "plugins");
  let raw: string;
  try {
    raw = await readFile(join(pluginsDir, "installed_plugins.json"), "utf8");
  } catch {
    return [];
  }
  let installed: unknown;
  try {
    installed = JSON.parse(raw);
  } catch {
    plan.skip("omp-plugins:installed_plugins.json", "invalid JSON");
    return [];
  }
  const allow = await realpath(pluginsDir);
  const roots: Root[] = [];
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
  for (const installs of Object.values(plugins)) {
    for (const inst of Array.isArray(installs) ? installs : []) {
      if (isRecord(inst) && typeof inst.installPath === "string") {
        roots.push({ provider: "omp-plugins", priority: 90, dir: resolve(pluginsDir, inst.installPath, "skills"), allow });
      }
    }
  }
  return roots;
}

/** Highest priority keeps the bare name; identical copies dedupe; differing ones get `<name>@<provider>`. */
function admitSkills(plan: Plan, cands: Candidate[]): ManifestSkill[] {
  cands.sort((a, b) => b.priority - a.priority);
  const taken = new Set<string>();
  const kept: { base: string; hash: string }[] = [];
  const skills: ManifestSkill[] = [];
  for (const c of cands) {
    const prior = kept.filter((k) => k.base === c.name);
    if (prior.some((k) => k.hash === c.hash)) {
      for (const b of c.files.values()) plan.total -= b.length;
      continue;
    }
    let name = prior.length ? `${c.name}@${c.provider}` : c.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${c.name}@${c.provider}~${n}`;
    taken.add(name.toLowerCase());
    kept.push({ base: c.name, hash: c.hash });
    const files: ManifestFile[] = [];
    for (const [p, b] of c.files) {
      plan.files.set(`skills/${name}/${p}`, b);
      files.push({ path: p, sha256: sha(b), size: b.length });
    }
    const fm = frontmatter(c.files.get("SKILL.md")!.toString("utf8"));
    skills.push({
      name, dir: `skills/${name}`, description: fm.description ?? "", provider: c.provider, priority: c.priority,
      sourcePath: c.sourcePath, sha256: c.hash, frontmatter: fm, files,
    });
  }
  return skills;
}

/** Top-level scalar keys of a YAML frontmatter block; nested maps and lists are omitted. */
export function frontmatter(text: string): Record<string, string> {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  const indented = (i: number) => i < lines.length && (lines[i] === "" || /^\s/.test(lines[i]));
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w.-]*):(?:\s+(.*))?$/.exec(lines[i]);
    if (!kv) continue;
    const v = (kv[2] ?? "").trim();
    const block: string[] = [];
    while (indented(i + 1)) block.push(lines[++i].trim());
    if (/^[>|][+-]?$/.test(v)) out[kv[1]] = block.join(v[0] === ">" ? " " : "\n").trim();
    else if (v !== "") out[kv[1]] = [v.replace(/^(["'])(.*)\1$/, "$2"), ...block].join(" ").trim();
  }
  return out;
}

// ---------- MCP ----------

const SECRET_KEY = /authorization|token|secret|password|passwd|api[-_]?key|apikey|cookie|credential|private[-_]?key|access[-_]?key/i;
const NOT_SECRET_KEY = /(url|uri|endpoint|id|type|name)$/i;
const isSecretKey = (k: string) => SECRET_KEY.test(k) && !NOT_SECRET_KEY.test(k);
const REF_G = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SCHEME = /^(Bearer|Basic|Token|Bot)\s+/i;
const envPart = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");

interface Ctx { prefix: string; needs: Set<string>; scope: string }

function secretVar(ctx: Ctx, key: string, v: string): string {
  const name = /^(authorization|bearer|(access[-_]?)?token)$/i.test(key.replace(/^-+/, "")) || JWT.test(v) || !key
    ? `${ctx.prefix}_TOKEN`
    : `${ctx.prefix}_${envPart(key) || "SECRET"}`;
  ctx.needs.add(name);
  return name;
}

function redactString(v: string, key: string, ctx: Ctx): string {
  const secretKey = isSecretKey(key);
  if (secretKey && ENV_NAME.test(v)) { ctx.needs.add(v); return `\${${v}}`; } // OMP bare env-name form
  const scheme = SCHEME.exec(v)?.[0] ?? "";
  const literal = SECRET_VALUE.test(v)
    || (secretKey && v.slice(scheme.length).replace(REF_G, "").trim() !== "")
    || (v.startsWith("!") && (secretKey || ctx.scope === "env" || ctx.scope === "headers")); // OMP `!command` form
  if (literal) return `${scheme}\${${secretVar(ctx, key, v)}}`;
  let out = secretKey ? v.replace(REF_G, (_m, n: string) => `\${${n}}`) : v; // drop defaults on secret refs
  if (/^[a-z][\w+.-]*:\/\//i.test(out)) {
    out = out.replace(/^([a-z][\w+.-]*:\/\/[^/:@\s]+:)([^@/\s]+)@/i, (m, pre: string, pw: string) =>
      /^\$\{\w+\}$/.test(pw) ? m : `${pre}\${${secretVar(ctx, "password", "")}}@`);
    out = out.replace(/([?&]([^=&#]*(?:token|key|secret|password|auth|sig)[^=&#]*)=)([^&#]*)/gi, (m, pre: string, k: string, val: string) =>
      val === "" || /^\$\{\w+\}$/.test(val) ? m : `${pre}\${${secretVar(ctx, k, val)}}`);
  }
  for (const r of out.matchAll(REF_G)) ctx.needs.add(r[1]);
  return out;
}

function redact(v: unknown, key: string, ctx: Ctx): unknown {
  if (typeof v === "string") return redactString(v, key, ctx);
  if (Array.isArray(v)) {
    let flag = "";
    return v.map((x) => {
      if (typeof x !== "string") return redact(x, key, ctx);
      const eq = /^(--?[\w-]+)=([\s\S]*)$/.exec(x);
      const r = eq && isSecretKey(eq[1]) ? `${eq[1]}=${redactString(eq[2], eq[1], ctx)}` : redactString(x, flag || key, ctx);
      flag = /^--?[\w-]+$/.test(x) && isSecretKey(x) ? x : "";
      return r;
    });
  }
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k, ctx)]));
  return v;
}

/** Normalized `{ servers }` with every credential replaced by `${VAR}`; servers needing any are disabled. */
function sanitizeMcp(plan: Plan, raw: unknown, imports: ServiceImport[] = []): { doc: { servers: Record<string, unknown> }; servers: ImportedMcpServer[] } {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  const defs = root.mcpServers ?? root.servers;
  const disabled = new Set(Array.isArray(root.disabledServers) ? root.disabledServers : []);
  const doc: Record<string, unknown> = {};
  const servers: ImportedMcpServer[] = [];
  if (!isRecord(defs)) { plan.skip("mcp.json", "no mcpServers object"); return { doc: { servers: doc }, servers }; }
  for (const [name, d] of Object.entries(defs)) {
    const label = `mcp:${name}`;
    if (!isRecord(d)) { plan.skip(label, "invalid definition"); continue; }
    const t = d.type ?? (typeof d.url === "string" ? "http" : typeof d.command === "string" ? "stdio" : undefined);
    const transport = t === "stdio" || t === "http" || t === "sse" ? t : null;
    if (!transport) { plan.skip(label, "unsupported transport"); continue; }
    const ctx: Ctx = { prefix: `APOLLO_MCP_${envPart(name) || "SERVER"}`, needs: new Set(), scope: "" };
    const service = typeof d.url === "string" ? imports.find((s) => s.server === name && s.url === (d.url as string).replace(/\/+$/, "")) : undefined;
    const clean: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(d)) {
      if (k === "enabled" || k === "disabled") continue;
      // Service auth replaces the legacy literal bearer and any OMP-managed auth outright.
      if (service && (k === "auth" || k === "oauth")) continue;
      const v = service && k === "headers" && isRecord(x) ? Object.fromEntries(Object.entries(x).filter(([h]) => h.toLowerCase() !== "authorization")) : x;
      if (service && k === "headers" && isRecord(v) && Object.keys(v).length === 0) continue;
      ctx.scope = k;
      clean[k] = redact(v, k, ctx);
    }
    clean.type = transport;
    const headers = isRecord(clean.headers) ? clean.headers : {};
    if (service) clean.auth = { ...service.auth };
    else if ((d.auth || d.oauth) && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) {
      const v = secretVar(ctx, "authorization", "");
      clean.headers = { ...headers, Authorization: `Bearer \${${v}}` };
      plan.skip(label, `managed OAuth is not imported; supply ${v}`);
    }
    const needsSecret = [...ctx.needs].sort();
    const enabled = needsSecret.length === 0 && d.enabled !== false && d.disabled !== true && !disabled.has(name);
    clean.enabled = enabled;
    if (needsSecret.length) clean.needsSecret = needsSecret;
    doc[name] = clean;
    servers.push({ name, transport, enabled, needsSecret });
  }
  return { doc: { servers: doc }, servers };
}

// ---------- import ----------

async function readManifest(importDir: string): Promise<Manifest | null> {
  try {
    const m = JSON.parse(await readFile(join(importDir, "manifest.json"), "utf8")) as Manifest;
    return m?.version === 1 && Array.isArray(m.skills) && Array.isArray(m.context) ? m : null;
  } catch {
    return null;
  }
}

/** Undo a swap interrupted between its two renames and drop leftover stage/old trees. */
async function recover(home: string, importDir: string): Promise<void> {
  // ponytail: assumes one importer per home at a time (owner-only, one-time op); add a lock file if that changes.
  const leftovers = (await readdir(home)).filter((n) => n.startsWith(".import-stage-") || n.startsWith(".import-old-")).sort();
  const old = leftovers.filter((n) => n.startsWith(".import-old-")).pop();
  if (old && !(await exists(importDir))) await rename(join(home, old), importDir);
  for (const n of leftovers) await rm(join(home, n), { recursive: true, force: true }); // a restored `old` is already gone
}

export async function importProfile(source: string, home: string, opts: ImportOptions = {}): Promise<ImportReport> {
  source = resolve(source);
  home = resolve(home);
  if (!(await stat(source).catch(() => null))?.isDirectory()) throw new Error(`source is not a directory: ${source}`);
  const realSource = await realpath(source);
  if (inside(realSource, home) || inside(source, home)) throw new Error("home must not be inside the source directory");

  const plan = new Plan();
  const roots: Root[] = [
    { provider: "native", priority: 100, dir: join(source, "skills"), allow: "" },
    ...(await pluginRoots(plan, source)),
    ...(opts.agentsSkills ? [{ provider: "agents", priority: 70, dir: resolve(opts.agentsSkills), allow: "" }] : []),
    { provider: "omp-managed", priority: 5, dir: join(source, "managed-skills"), allow: "" },
  ];
  const cands: Candidate[] = [];
  for (const r of roots) {
    if (!r.allow) r.allow = (await realpath(r.dir).catch(() => null)) ?? r.dir;
    cands.push(...(await scanRoot(plan, r)));
  }
  const skills = admitSkills(plan, cands);

  const context: ManifestContext[] = [];
  for (const name of ["AGENTS", "RULES"] as const) {
    const abs = join(source, `${name}.md`);
    if (!(await exists(abs))) continue;
    const real = await realpath(abs).catch(() => null);
    if (!real || !inside(realSource, real)) { plan.skip(`context:${name}.md`, "symlink escapes source root"); continue; }
    const buf = await plan.take(real, `context:${name}.md`);
    if (!buf) continue;
    plan.files.set(`context/${name}.md`, buf);
    context.push({ name, path: `context/${name}.md`, sourcePath: abs, sha256: sha(buf) });
  }

  let mcp: Manifest["mcp"] = null;
  const mcpPath = join(source, "mcp.json");
  if (await exists(mcpPath)) {
    const real = await realpath(mcpPath).catch(() => null);
    if (!real || !inside(realSource, real)) plan.skip("mcp.json", "symlink escapes source root");
    else if ((await stat(real)).size > FILE_CAP) plan.skip("mcp.json", "over 2 MiB");
    else {
      const raw = await readFile(real);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        plan.skip("mcp.json", "invalid JSON"); // never echo the parser message: it can quote secret text
      }
      if (parsed !== undefined) {
        const { doc, servers } = sanitizeMcp(plan, parsed, opts.serviceImports);
        plan.files.set("mcp.json", Buffer.from(JSON.stringify(doc, null, 2) + "\n"));
        mcp = { sourcePath: mcpPath, sha256: sha(raw), servers };
      }
    }
  }

  const body = {
    version: 1 as const,
    source,
    skills,
    context,
    mcp,
    counts: { skills: skills.length, rules: context.length, mcpServers: mcp?.servers.length ?? 0 },
    unsupported: plan.unsupported,
  };
  const digest = sha(JSON.stringify(body));
  const importDir = join(home, "import");
  const changed = (await readManifest(importDir))?.digest !== digest;
  const report: ImportReport = { ...body.counts, unsupported: plan.unsupported, changed };
  if (opts.dryRun || !changed) return report;

  await mkdir(home, { recursive: true });
  await recover(home, importDir);
  const tag = randomBytes(6).toString("hex");
  const stage = join(home, `.import-stage-${tag}`);
  const old = join(home, `.import-old-${tag}`);
  try {
    for (const [rel, buf] of plan.files) {
      const dest = join(stage, ...rel.split("/"));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, buf, { flag: "wx" });
    }
    const manifest: Manifest = { ...body, digest, importedAt: new Date().toISOString() };
    await writeFile(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    if (await exists(importDir)) await rename(importDir, old);
    await rename(stage, importDir);
  } catch (e) {
    if (!(await exists(importDir)) && (await exists(old))) await rename(old, importDir);
    await rm(stage, { recursive: true, force: true });
    throw e;
  }
  await rm(old, { recursive: true, force: true });
  return report;
}

export async function readProfile(home: string): Promise<Profile | null> {
  const root = join(resolve(home), "import");
  const m = await readManifest(root);
  if (!m) return null;
  const within = <T extends { path: string }>(x: T) => inside(root, x.path) && x.path !== root;
  return {
    source: m.source,
    importedAt: m.importedAt,
    root,
    skills: m.skills
      .map((s) => ({ name: s.name, description: s.description, source: s.sourcePath, provider: s.provider, path: join(root, s.dir) }))
      .filter(within),
    rules: m.context
      .map((c) => ({ name: c.name, source: c.sourcePath, sticky: c.name === "RULES", path: join(root, c.path) }))
      .filter(within),
    mcpServers: m.mcp?.servers ?? [],
    unsupported: m.unsupported ?? [],
  };
}
