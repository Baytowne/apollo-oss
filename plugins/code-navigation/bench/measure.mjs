#!/usr/bin/env node
// Representative navigation measurements for the parent's verification run. Not run by the implementing agent.
// Build first (npm run build -w plugins/code-navigation), then:
//   node plugins/code-navigation/bench/measure.mjs                     # bundled TypeScript fixture
//   node plugins/code-navigation/bench/measure.mjs --root <dir> --file <rel> --line <n> --symbol <name> [--repeat 5]
// An external --root is only read: the bad-edit step always runs on a temporary copy of the bundled fixture.
// Prints one JSON object. Timings are wall-clock samples on this machine, not a speedup claim.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PathGuard } from "@apollo/plugin-sdk";
import { navigate } from "../dist/navigate.js";
import { Registry } from "../dist/servers.js";
import { readConfig } from "../dist/settings.js";
import { findTsserver } from "../dist/tsserver.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "..", "fixtures", "ts-basic");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const root = arg("root", fixture);
const file = arg("file", "src/main.ts");
const line = Number(arg("line", "2"));
const symbol = arg("symbol", "add");
const repeat = Number(arg("repeat", "5"));

const statRunner = {
  async exec() {
    throw new Error("not used");
  },
  async readFile(p) {
    return { text: readFileSync(p, "utf8"), truncated: false };
  },
  async writeFile() {
    throw new Error("read-only");
  },
  async stat() {
    return null;
  },
  async listDir() {
    return [];
  },
  async home() {
    return tmpdir();
  },
};
const ctx = (projectRoot) => ({ threadId: "bench", toolCallId: "bench", projectRoot, runner: statRunner, signal: new AbortController().signal, progress() {}, connection: { id: "local", kind: "local" } });
const ms = (t0) => Math.round(performance.now() - t0);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const guard = new PathGuard([]);

async function timed(fn) {
  const t0 = performance.now();
  const r = await fn();
  return { ms: ms(t0), r };
}

const tsserverPath = findTsserver(root) ?? findTsserver(here);
if (!tsserverPath) throw new Error("no node_modules/typescript found for the project or this repository; install dependencies first");
const cfg = { ...readConfig({}), tsserverPath };
const result = { node: process.version, platform: process.platform, tsserverPath, root, file, line, symbol, repeat };

// 1. Text-search baseline: the lines a grep-only agent would have to read through to find the definition and uses.
const rg = spawnSync("rg", ["--no-config", "-n", "-w", "--no-heading", "-g", "*.{ts,tsx,js,jsx,mts,cts}", "--", symbol, "."], { cwd: root, encoding: "utf8" });
if (rg.error) result.textSearch = { error: `rg unavailable: ${rg.error.message}` };
else {
  const hits = rg.stdout.split("\n").filter(Boolean);
  result.textSearch = { hits: hits.length, files: new Set(hits.map((h) => h.split(":")[0])).size, note: "word matches including comments/strings; each needs reading to classify" };
}

// 2. Semantic navigation through the tool entry point.
const registry = new Registry({ idleMs: 60_000, maxServers: 2 });
try {
  const c = ctx(root);
  const cold = await timed(() => navigate({ op: "definition", path: file, line, symbol }, c, cfg, registry, guard));
  const warm = [];
  for (let i = 0; i < repeat; i++) warm.push((await timed(() => navigate({ op: "definition", path: file, line, symbol }, c, cfg, registry, guard))).ms);
  const refs = await timed(() => navigate({ op: "references", path: file, line, symbol, maxResults: 500 }, c, cfg, registry, guard));
  const diag = [];
  for (let i = 0; i < repeat; i++) diag.push((await timed(() => navigate({ op: "diagnostics", path: file }, c, cfg, registry, guard))).ms);
  result.lsp = {
    coldDefinitionMs: cold.ms,
    coldOutputHead: cold.r.output.split("\n").slice(0, 2),
    warmDefinitionMs: { median: median(warm), samples: warm },
    referencesMs: refs.ms,
    referenceCount: Number(/^(\d+) reference/.exec(refs.r.output)?.[1] ?? 0),
    diagnosticsMs: { median: median(diag), samples: diag },
    toolCallsForDefinition: 1,
  };
} finally {
  await registry.closeAll();
}

// 3. Time to detect a bad edit: warm diagnostics vs. a full `tsc --noEmit -p` with the same TypeScript.
const copy = mkdtempSync(join(tmpdir(), "codenav-bench-"));
const r2 = new Registry({ idleMs: 60_000, maxServers: 1 });
try {
  cpSync(fixture, copy, { recursive: true });
  const c = ctx(copy);
  const main = join(copy, "src", "main.ts");
  await navigate({ op: "diagnostics", path: "src/main.ts" }, c, cfg, r2, guard); // warm the server
  const good = readFileSync(main, "utf8");
  const samples = [];
  for (let i = 0; i < repeat; i++) {
    writeFileSync(main, good.replace("const total: number = add(1, 2);", `const total: number = "bad${i}";`));
    const t = await timed(() => navigate({ op: "diagnostics", path: "src/main.ts" }, c, cfg, r2, guard));
    samples.push({ ms: t.ms, detected: /TS2322/.test(t.r.output) });
    writeFileSync(main, good);
  }
  writeFileSync(main, good.replace("const total: number = add(1, 2);", 'const total: number = "bad";'));
  const tsc = join(dirname(tsserverPath), "..", "bin", "tsc");
  const t0 = performance.now();
  const full = spawnSync(process.execPath, [tsc, "--noEmit", "-p", copy], { encoding: "utf8" });
  result.badEdit = {
    lspDiagnosticsMs: { median: median(samples.map((s) => s.ms)), samples },
    fullTscNoEmitMs: ms(t0),
    fullTscDetected: /TS2322/.test(full.stdout),
    note: "fixture is tiny; repeat with --root on a large project for the semantic timings, and time that project's own typecheck task separately",
  };
} finally {
  await r2.closeAll();
  rmSync(copy, { recursive: true, force: true });
}

// 4. Idle shutdown: the server process must be gone after the idle period without another call.
const r3 = new Registry({ idleMs: 500, maxServers: 1 });
const { TsserverSession } = await import("../dist/tsserver.js");
const used = await r3.use(`idle|${fixture}`, async () => new TsserverSession(tsserverPath, fixture, { requestTimeoutMs: 60_000 }), (s) => s.diagnostics(join(fixture, "src", "main.ts"), new AbortController().signal), new AbortController().signal);
await new Promise((r) => setTimeout(r, 3000));
result.idleShutdown = { idleMs: 500, registryEmpty: r3.size === 0, processExited: used.session.exited };
await r3.closeAll();

console.log(JSON.stringify(result, null, 2));
