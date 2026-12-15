#!/usr/bin/env node
// Apollo repository invariants: the mechanically checkable rules from AGENTS.md and docs/BUILD.md,
// enforced as code so the prose can go. Zero dependencies (Node >= 22 stdlib only), read-only.
//
//   node check-repo-invariants.mjs <repoRoot> [--json] [--only <check,...>]
//
// Exit 0 when no check has an error, 1 otherwise, 2 for a usage error. Warnings never fail the run.
// Tracked files come from `git ls-files`; outside a Git repository the tree is walked instead
// (node_modules, dist, .git and build output skipped). Build output checks (stale dist) read the disk.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|ps1|psm1|sh|bash|py|cmd|bat|swift)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", "build", ".vite", "coverage", "DerivedData"]);

/* ---------- allowlists (each entry carries its reason; printed in the report) ---------- */

/** Files that may launch or locate a browser. Tests of the browser plugin are NOT covered: they need a win32 guard. */
export const BROWSER_ALLOW = [
  { match: /^plugins\/browser-tools\/src\/(?!test\/)/, reason: "the browser plugin itself (owner-invoked browser_* tools)" },
  { match: /^apps\/desktop\/scripts\/smoke-packaged\.mjs$/, reason: "launches the packaged Apollo Electron app with its own profile, not Edge/Chrome (opt-in release smoke)" },
  { match: /^release\/probe-signin\.mjs$/, reason: "launches the packaged Apollo Electron app with its own profile, not Edge/Chrome (opt-in release probe)" },
];

/** Where the removed assistant (Juno/Daybook) may still be named. */
export const ASSISTANT_ALLOW = [
  { match: /(^|\/)(test|tests|__tests__)\/|\.test\.[cm]?[jt]sx?$|Tests?\.swift$/, reason: "regression tests that pin the removal" },
  { match: /^packages\/core\/src\/legacy-assistant\.ts$/, reason: "legacy migration of former assistant chats" },
  { match: /^concepts\/apollo-juno-v1\//, reason: "archived concept art (asset folder name)" },
  { match: /^(docs|gates)\/|\.md$/, reason: "prose/history (audited by the Prompt Philosophy inventory, not here)" },
];

/** Workspace packages allowed a non-ESM "type". BUILD.md says "every package"; this one never was. */
export const MODULE_TYPE_EXEMPT = new Map([
  ["apps/desktop", "Electron main/preload load as CommonJS (main: dist/loader.js), unchanged since the base commit"],
]);

/** Runtime tools that need no harness-context coverage. Keep empty unless a tool is self-describing. */
export const HARNESS_EXEMPT = new Map([]);

/** Numbers that tool descriptions and the harness guide restate from code constants. */
export const RESTATED_CONSTANTS = [
  {
    constant: "CHAT_SEND_PER_TURN",
    file: "packages/core/src/agent.ts",
    claims: [
      { file: "packages/core/src/agent.ts", re: /at most (\d+) sends per turn/g, what: "chat_send tool description" },
      { file: "packages/core/src/harness-context.ts", re: /a turn sends at most (\d+) messages/g, what: "harness guide (chat_send)" },
    ],
  },
  {
    constant: "CHAT_SEND_MAX_HOPS",
    file: "packages/core/src/agent.ts",
    claims: [
      { file: "packages/core/src/agent.ts", re: /Chains stop after (\d+) hops/g, what: "chat_send tool description" },
      { file: "packages/core/src/harness-context.ts", re: /stops after (\d+) hops/g, what: "harness guide (chat_send)" },
    ],
  },
];

/* ---------- file listing ---------- */

export function listTracked(root) {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\0").filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name)); }
        else if (e.isFile()) files.push(relative(root, join(dir, e.name)).split(sep).join("/"));
      }
    };
    walk(root);
    return files;
  }
}

const read = (root, rel) => readFileSync(join(root, rel), "utf8");
const isTestPath = (rel) => /(^|\/)(test|tests|__tests__|e2e)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
const allowedBy = (list, rel) => list.find((a) => a.match.test(rel));

/* ---------- check 1: no browser launches from scripts/tests ---------- */

const BROWSER_PATTERNS = [
  { re: /(?:from\s+|require\(\s*|import\(\s*)["'](puppeteer(?:-core)?|playwright(?:-core)?|@playwright\/test|selenium-webdriver)["']/, what: "browser automation library" },
  { re: /\b(?:chromium|firefox|webkit|puppeteer)\.launch(?:PersistentContext)?\s*\(/, what: "browser launch API" },
  { re: /--headless\b/, what: "--headless flag" },
  { re: /--remote-debugging-(?:port|pipe)\b/, what: "remote debugging flag" },
  { re: /(?:\b(?:spawn|spawnSync|execFile|execFileSync|execSync|exec)\s*\(|\bStart-Process\b|["'`]start\s)[^\n]{0,80}\b(?:[Mm]sedge|[Cc]hrome|[Cc]hromium|[Bb]rave)(?:\.exe)?\b/, what: "spawns a browser executable" },
];
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#(?!!)|<!--)/;
/** A real browser launch inside the browser plugin's own tests (new Browser(...) against an installed exe). */
const PLUGIN_TEST_LAUNCH = /\bnew Browser\s*\(/;
const WIN_GUARD = /win32|APOLLO_ALLOW_BROWSER_TESTS/;

export function checkNoBrowserLaunch(root, files) {
  const errors = [], allowed = [];
  for (const rel of files) {
    if (!CODE_EXT.test(rel)) continue;
    const allow = allowedBy(BROWSER_ALLOW, rel);
    let text;
    try { text = read(root, rel); } catch { continue; }
    const lines = text.split(/\r?\n/);
    const hits = [];
    lines.forEach((line, i) => {
      if (COMMENT_LINE.test(line)) return;
      for (const p of BROWSER_PATTERNS) if (p.re.test(line)) hits.push({ line: i + 1, what: p.what, text: line.trim().slice(0, 160) });
    });
    if (/^plugins\/browser-tools\//.test(rel) && isTestPath(rel)) {
      lines.forEach((line, i) => {
        if (!PLUGIN_TEST_LAUNCH.test(line)) return;
        // The enclosing test( declaration (or the file's exe lookup) must skip Windows or require an opt-in env var.
        let decl = "";
        for (let j = i; j >= 0; j--) if (/^\s*(?:test|it)\s*\(/.test(lines[j])) { decl = lines[j]; break; }
        const exeLine = lines.find((l) => /const\s+exe\s*=/.test(l)) ?? "";
        if (!WIN_GUARD.test(decl) && !WIN_GUARD.test(exeLine))
          hits.push({ line: i + 1, what: "real browser launch in a test without a win32 skip or opt-in env", text: line.trim().slice(0, 160) });
      });
    }
    if (!hits.length) continue;
    if (allow) allowed.push({ file: rel, reason: allow.reason, hits: hits.length });
    else for (const h of hits) errors.push({ file: rel, ...h });
  }
  return { id: "no-browser-launch", title: "No headless browser launches from scripts/tests (AGENTS.md)", errors, warnings: [], info: allowed.map((a) => `allowed ${a.file} (${a.hits} hit${a.hits > 1 ? "s" : ""}): ${a.reason}`) };
}

/* ---------- check 2: workspace package shape ---------- */

function expandWorkspaces(root, globs) {
  const dirs = [];
  for (const g of globs) {
    if (!g.endsWith("/*")) { if (existsSync(join(root, g))) dirs.push(g); continue; }
    const base = g.slice(0, -2);
    if (!existsSync(join(root, base))) continue;
    for (const e of readdirSync(join(root, base), { withFileTypes: true })) if (e.isDirectory()) dirs.push(`${base}/${e.name}`);
  }
  return dirs.sort();
}

const stripJsonComments = (t) => t.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s ?? "").replace(/,(\s*[}\]])/g, "$1");

export function checkWorkspaces(root, files) {
  const errors = [], warnings = [], info = [];
  const tracked = new Set(files);
  const rootPkg = JSON.parse(read(root, "package.json"));
  const globs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages ?? [];
  const baseTs = resolve(root, "tsconfig.base.json");
  const pkgs = [];
  for (const dir of expandWorkspaces(root, globs)) {
    const pj = `${dir}/package.json`;
    if (!tracked.has(pj)) {
      const trackedInside = files.some((f) => f.startsWith(`${dir}/`));
      if (trackedInside) info.push(`${dir}: no package.json (not an npm workspace; skipped)`);
      continue; // untracked leftovers are reported by the stale-dist check
    }
    pkgs.push({ dir, pkg: JSON.parse(read(root, pj)) });
  }
  const names = new Set(pkgs.map((p) => p.pkg.name));
  for (const { dir, pkg } of pkgs) {
    if (pkg.type !== "module" && MODULE_TYPE_EXEMPT.has(dir)) info.push(`${dir}: "type" ${JSON.stringify(pkg.type ?? null)} exempt (${MODULE_TYPE_EXEMPT.get(dir)})`);
    else if (pkg.type !== "module") errors.push({ file: `${dir}/package.json`, what: `"type" is ${JSON.stringify(pkg.type ?? null)}, expected "module" (docs/BUILD.md Stack)` });
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(pkg[field] ?? {})) {
        if (!name.startsWith("@apollo/")) continue;
        if (version !== "0.1.0") errors.push({ file: `${dir}/package.json`, what: `${field}.${name} is ${JSON.stringify(version)}, expected exact "0.1.0"` });
        if (!names.has(name)) errors.push({ file: `${dir}/package.json`, what: `${field}.${name} is not a workspace package` });
      }
    }
    const tsRel = `${dir}/tsconfig.json`;
    if (!tracked.has(tsRel)) { errors.push({ file: tsRel, what: "missing tsconfig.json" }); continue; }
    let ts;
    try { ts = JSON.parse(stripJsonComments(read(root, tsRel))); } catch (e) { errors.push({ file: tsRel, what: `unparseable: ${e.message}` }); continue; }
    const ext = [ts.extends].flat().filter(Boolean);
    if (!ext.some((x) => resolve(root, dir, x) === baseTs)) errors.push({ file: tsRel, what: `extends ${JSON.stringify(ts.extends ?? null)}, expected the root tsconfig.base.json` });
  }
  info.unshift(`${pkgs.length} workspace packages checked`);
  return { id: "workspace-shape", title: 'Workspace packages: "type":"module", exact "0.1.0" @apollo/* deps, tsconfig extends tsconfig.base.json (docs/BUILD.md)', errors, warnings, info };
}

/* ---------- check 3: removed assistant references ---------- */

export function checkRemovedAssistant(root, files) {
  const errors = [], counts = new Map();
  const re = /\b(juno|daybook)\b/i;
  for (const rel of files) {
    if (!/\.(ts|tsx|js|mjs|cjs|jsx|swift|json|py|sh|ps1|html|css|yml|yaml|plist)$/i.test(rel) || rel.endsWith("package-lock.json")) continue;
    let text;
    try { text = read(root, rel); } catch { continue; }
    if (/^\s*(\/\/|#)\s*Generated by\b/m.test(text.split(/\r?\n/, 3).join("\n"))) continue; // generated third-party catalogs
    const lines = text.split(/\r?\n/);
    const hits = [];
    lines.forEach((line, i) => { if (re.test(line.replaceAll("apollo-juno-v1", ""))) hits.push(i + 1); });
    if (!hits.length) continue;
    const allow = allowedBy(ASSISTANT_ALLOW, rel);
    if (allow) counts.set(allow.reason, (counts.get(allow.reason) ?? 0) + 1);
    else errors.push({ file: rel, line: hits[0], what: `names the removed assistant (${hits.length} line${hits.length > 1 ? "s" : ""})` });
  }
  return { id: "removed-assistant", title: "No Juno/Daybook references outside regression tests or legacy migration (harness guide: Assistant plugin removed)", errors, warnings: [], info: [...counts].map(([r, n]) => `${n} file(s) allowed: ${r}`) };
}

/* ---------- check 4: runtime tools vs harness-context ---------- */

export function runtimeToolNames(root) {
  const src = "packages/core/src";
  const agent = read(root, `${src}/agent.ts`);
  const names = [];
  const start = agent.indexOf("export const RUNTIME_TOOLS");
  if (start < 0) throw new Error("RUNTIME_TOOLS not found in agent.ts");
  // Walk the array literal, collecting top-level `name: "x"` of each object (depth 2 = inside one tool object).
  let i = agent.indexOf("[", agent.indexOf("=", start)), depth = 0;
  for (; i < agent.length; i++) {
    const c = agent[i];
    if (c === '"' || c === "'" || c === "`") { const q = c; for (i++; i < agent.length && agent[i] !== q; i++) if (agent[i] === "\\") i++; continue; }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") { depth--; if (depth === 0) break; }
    else if (depth === 2 && agent.startsWith("name:", i)) { const m = /^name:\s*"([^"]+)"/.exec(agent.slice(i)); if (m) names.push(m[1]); }
  }
  for (const m of agent.matchAll(/RUNTIME_TOOLS\.push\(\s*\{\s*name:\s*"([^"]+)"/g)) names.push(m[1]);
  const idents = [...agent.matchAll(/RUNTIME_TOOLS\.push\(\s*([A-Z_][A-Z0-9_]*)\s*\)/g)].map((m) => m[1]);
  if (idents.length) {
    const sources = readdirSync(join(root, src)).filter((f) => f.endsWith(".ts")).map((f) => read(root, `${src}/${f}`));
    for (const id of idents) {
      const re = new RegExp(`export const ${id}\\s*:\\s*ToolDefinition\\s*=\\s*\\{\\s*name:\\s*"([^"]+)"`);
      const hit = sources.map((s) => re.exec(s)).find(Boolean);
      if (!hit) throw new Error(`cannot resolve RUNTIME_TOOLS.push(${id})`);
      names.push(hit[1]);
    }
  }
  return [...new Set(names)];
}

export function checkHarnessCoverage(root) {
  const errors = [], warnings = [], info = [];
  const guidePath = "packages/core/src/harness-context.ts";
  const testPath = "packages/core/src/test/harness-context.test.ts";
  const tools = runtimeToolNames(root);
  const guide = read(root, guidePath);
  const gated = new Set([...guide.matchAll(/has\(\s*"([a-z_]+)"\s*\)/g)].map((m) => m[1]));
  let gatedN = 0, mentionedN = 0;
  for (const t of tools) {
    if (HARNESS_EXEMPT.has(t)) { info.push(`${t}: exempt (${HARNESS_EXEMPT.get(t)})`); continue; }
    if (gated.has(t)) { gatedN++; continue; }
    if (new RegExp(`\\b${t}\\b`).test(guide)) { mentionedN++; warnings.push({ file: guidePath, what: `${t} is mentioned but never gated with has("${t}"), so the guide can describe it when it is not offered` }); continue; }
    errors.push({ file: guidePath, what: `runtime tool ${t} is neither covered by the harness guide nor listed in HARNESS_EXEMPT` });
  }
  if (!existsSync(join(root, testPath))) errors.push({ file: testPath, what: "missing harness-context test" });
  else {
    const test = read(root, testPath);
    const gatingTests = (test.match(/assert\.doesNotMatch\(/g) ?? []).length;
    if (!/harnessContext\(\s*\[/.test(test) || gatingTests === 0) errors.push({ file: testPath, what: "no tool-gating test (harnessContext([...]) with a doesNotMatch absence assertion)" });
    else info.push(`harness-context.test.ts: ${gatingTests} absence assertions`);
    const untested = [...gated].filter((t) => !new RegExp(`["'\`]${t}["'\`]`).test(test));
    if (untested.length) warnings.push({ file: testPath, what: `gated tools never named in the test: ${untested.join(", ")}` });
  }
  info.unshift(`${tools.length} runtime tools: ${gatedN} gated, ${mentionedN} mentioned only`);
  return { id: "harness-coverage", title: "Every RUNTIME_TOOLS entry is covered by harness-context.ts, and its test covers tool gating (AGENTS.md)", errors, warnings, info };
}

/* ---------- check 5: restated constants ---------- */

export function checkRestatedConstants(root) {
  const errors = [], info = [];
  for (const c of RESTATED_CONSTANTS) {
    if (!existsSync(join(root, c.file))) continue;
    const m = new RegExp(`const ${c.constant}\\s*=\\s*(\\d+)`).exec(read(root, c.file));
    if (!m) { errors.push({ file: c.file, what: `constant ${c.constant} not found` }); continue; }
    const value = Number(m[1]);
    for (const claim of c.claims) {
      if (!existsSync(join(root, claim.file))) continue;
      for (const hit of read(root, claim.file).matchAll(claim.re)) {
        if (Number(hit[1]) !== value) errors.push({ file: claim.file, what: `${claim.what} says ${hit[1]} but ${c.constant} = ${value}` });
        else info.push(`${c.constant}=${value} matches ${claim.what}`);
      }
    }
  }
  return { id: "restated-constants", title: "Numbers restated in tool descriptions and the harness guide match their code constants", errors, warnings: [], info };
}

/* ---------- check 6: stale compiled tests ---------- */

function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out);
    else out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}

export function checkStaleDist(root, files) {
  const errors = [], warnings = [], info = [];
  const rootPkg = JSON.parse(read(root, "package.json"));
  const globs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages ?? [];
  let scanned = 0;
  for (const dir of expandWorkspaces(root, globs)) {
    const abs = join(root, dir);
    if (!existsSync(join(abs, "dist"))) continue;
    scanned++;
    const trackedInside = files.some((f) => f.startsWith(`${dir}/`));
    if (!trackedInside) { warnings.push({ file: `${dir}/`, what: "untracked leftover with build output (no tracked source); delete the folder" }); continue; }
    const dist = walkFiles(join(abs, "dist"));
    const srcFor = (rel) => ["ts", "tsx", "mts"].map((x) => join(abs, "src", rel.replace(/\.js$/, `.${x}`))).find(existsSync);
    for (const rel of dist) {
      if (!/\.js$/.test(rel) || /\.d\.ts$|\.map$/.test(rel)) continue;
      if (/^test\/.*\.test\.js$/.test(rel)) {
        if (!srcFor(rel)) errors.push({ file: `${dir}/dist/${rel}`, what: `stale compiled test: src/${rel.replace(/\.js$/, ".ts")} no longer exists, yet node --test dist/test/ still runs it` });
      } else if (!/^(assets|public)\//.test(rel) && existsSync(join(abs, "src")) && !srcFor(rel) && !existsSync(join(abs, "src", rel))) {
        warnings.push({ file: `${dir}/dist/${rel}`, what: "compiled output with no source" });
      }
    }
  }
  info.push(`${scanned} workspace folders with dist/ scanned (disk, not git)`);
  return { id: "stale-dist", title: "No compiled dist/test/*.test.js without its src/test/*.test.ts (docs/BUILD.md: node --test dist/test/)", errors, warnings, info };
}

/* ---------- runner ---------- */

export const CHECKS = {
  "no-browser-launch": (root, files) => checkNoBrowserLaunch(root, files),
  "workspace-shape": (root, files) => checkWorkspaces(root, files),
  "removed-assistant": (root, files) => checkRemovedAssistant(root, files),
  "harness-coverage": (root) => checkHarnessCoverage(root),
  "restated-constants": (root) => checkRestatedConstants(root),
  "stale-dist": (root, files) => checkStaleDist(root, files),
};

export function runChecks(root, only) {
  const files = listTracked(root);
  const results = [];
  for (const [id, fn] of Object.entries(CHECKS)) {
    if (only && !only.includes(id)) continue;
    try { results.push(fn(root, files)); }
    catch (e) { results.push({ id, title: id, errors: [{ file: "-", what: `check crashed: ${e.message}` }], warnings: [], info: [] }); }
  }
  return results;
}

function format(results) {
  const out = [];
  for (const r of results) {
    const status = r.errors.length ? "FAIL" : r.warnings.length ? "WARN" : "PASS";
    out.push(`${status}  ${r.id}: ${r.title}`);
    for (const e of r.errors) out.push(`   x ${e.file}${e.line ? `:${e.line}` : ""}  ${e.what}${e.text ? `  | ${e.text}` : ""}`);
    for (const w of r.warnings.slice(0, 25)) out.push(`   ! ${w.file}  ${w.what}`);
    if (r.warnings.length > 25) out.push(`   ! ... ${r.warnings.length - 25} more warnings`);
    for (const i of r.info) out.push(`   - ${i}`);
  }
  const errs = results.reduce((n, r) => n + r.errors.length, 0), warns = results.reduce((n, r) => n + r.warnings.length, 0);
  out.push(`\n${errs ? "INVARIANTS: FAIL" : "INVARIANTS: PASS"} (${results.filter((r) => !r.errors.length).length}/${results.length} checks pass; ${errs} errors, ${warns} warnings)`);
  return out.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const onlyIdx = args.indexOf("--only");
  const only = onlyIdx >= 0 ? args[onlyIdx + 1]?.split(",") : undefined;
  const root = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--only");
  if (!root || !existsSync(join(root, "package.json")) || !statSync(root).isDirectory()) {
    console.error("usage: node check-repo-invariants.mjs <repoRoot> [--json] [--only check1,check2]");
    process.exit(2);
  }
  const results = runChecks(resolve(root), only);
  console.log(json ? JSON.stringify(results, null, 2) : format(results));
  process.exit(results.some((r) => r.errors.length) ? 1 : 0);
}
