import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExecResult, PathGuard, ToolContext, ToolResult } from "@apollo/plugin-sdk";
import { int, str, type Input } from "./util.js";

/**
 * Declaration lines per language. `rg` is the union of the search patterns (valid in both Rust and JavaScript regex);
 * `pick` is applied per extension, so a pattern from another language never yields a symbol.
 */
interface Language {
  extensions: string[];
  rg: string[];
  pick(line: string): { kind: string; name: string } | null;
}

const KIND: Record<string, string> = { function: "fn", "function*": "fn", interface: "iface", namespace: "ns" };

const LANGUAGES: Language[] = [
  {
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    rg: ["^(export\\s+(default\\s+)?)?(declare\\s+)?(abstract\\s+)?(async\\s+)?(function\\*?|class|interface|type|enum|namespace|const|let|var)\\s+[A-Za-z_$][\\w$]*"],
    pick(line) {
      const m = /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|namespace|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (!m) return null;
      // Unexported top-level variables are mostly constants and helpers; exported ones are the module's surface.
      if (!m[1] && /^(const|let|var)$/.test(m[2])) return null;
      return { kind: KIND[m[2]] ?? m[2], name: m[3] };
    },
  },
  {
    extensions: [".luau", ".lua"],
    rg: ["^(local\\s+)?function\\s+[\\w.:]+", "^(export\\s+)?type\\s+\\w+", "^local\\s+\\w+\\s*=\\s*\\{"],
    pick(line) {
      let m = /^(?:local\s+)?function\s+([\w.:]+)/.exec(line);
      if (m) return { kind: "fn", name: m[1] };
      m = /^(?:export\s+)?type\s+(\w+)/.exec(line);
      if (m) return { kind: "type", name: m[1] };
      m = /^local\s+(\w+)\s*=\s*\{/.exec(line);
      return m ? { kind: "table", name: m[1] } : null;
    },
  },
  {
    extensions: [".py"],
    rg: ["^(async\\s+)?def\\s+\\w+", "^class\\s+\\w+"],
    pick(line) {
      const m = /^(?:async\s+)?(def|class)\s+(\w+)/.exec(line);
      return m ? { kind: m[1] === "def" ? "fn" : "class", name: m[2] } : null;
    },
  },
  {
    extensions: [".go"],
    rg: ["^func\\s+(\\([^)]*\\)\\s*)?\\w+", "^type\\s+\\w+"],
    pick(line) {
      const f = /^func\s+(?:\(\s*\w*\s*\*?(\w+)[^)]*\)\s*)?(\w+)/.exec(line);
      if (f) return { kind: "fn", name: f[1] ? `${f[1]}.${f[2]}` : f[2] };
      const t = /^type\s+(\w+)/.exec(line);
      return t ? { kind: "type", name: t[1] } : null;
    },
  },
  {
    extensions: [".rs"],
    rg: ["^(pub(\\([^)]*\\))?\\s+)?(async\\s+)?(fn|struct|enum|trait|mod|type)\\s+\\w+"],
    pick(line) {
      const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod|type)\s+(\w+)/.exec(line);
      return m ? { kind: m[1], name: m[2] } : null;
    },
  },
];

const byExtension = new Map(LANGUAGES.flatMap((l) => l.extensions.map((e) => [e, l] as const)));
const DEFAULT_CHARS = 8000;
const MAX_CHARS = 30_000;

const extOf = (file: string) => {
  const m = /\.[^./\\]+$/.exec(file);
  return m ? m[0].toLowerCase() : "";
};

/**
 * Compact map of top-level declarations (functions, classes, types, exported variables) by file, found by ripgrep on the
 * chat's connection. Pattern-based and unranked: a cheap overview, not semantic analysis.
 */
export async function repoMap(input: Input, ctx: ToolContext, guard: PathGuard): Promise<ToolResult> {
  const path = str(input, "path", true) ?? ".";
  const fileGlob = str(input, "glob", true);
  const budget = Math.min(int(input, "maxChars") ?? DEFAULT_CHARS, MAX_CHARS);
  const located = (p: string) => resolve(ctx.projectRoot ?? homedir(), p);
  if ((await guard.protectedAmong([located(path)])).size) return { output: `Error: ${path} is an Apollo credential location; repo_map cannot look inside it.`, isError: true };

  const globs = fileGlob ? [fileGlob] : [...byExtension.keys()].map((e) => `*${e}`);
  const args = [
    "--no-config", "-n", "-H", "--null", "--no-heading", "--color", "never", "--sort", "path",
    "--max-count", "300", "--max-filesize", "1M", "--max-columns", "400",
    ...globs.flatMap((g) => ["--glob", g]),
    "--glob", "!*.min.js", "--glob", "!*.d.ts",
    ...LANGUAGES.flatMap((l) => l.rg.flatMap((p) => ["-e", p])),
    "--", path.startsWith("-") ? `./${path}` : path,
  ];
  let res: ExecResult;
  try {
    // Literal arguments: no shell quoting on any connection kind.
    res = await ctx.runner.exec("rg", { args, cwd: ctx.projectRoot ?? undefined, timeoutMs: 60_000, maxOutputBytes: 4 * 1024 * 1024 });
  } catch (e) {
    if (/ENOENT|not found|not recognized/i.test(String(e))) return { output: "Error: repo_map needs ripgrep (rg) on this connection; use glob and grep instead.", isError: true };
    throw e;
  }
  if (res.exitCode === 127 || res.exitCode === 9009 || /not recognized|command not found/i.test(res.stderr))
    return { output: "Error: repo_map needs ripgrep (rg) on this connection; use glob and grep instead.", isError: true };
  if (res.exitCode !== 0 && res.exitCode !== 1 && !res.stdout.trim()) return { output: `Error: ${res.stderr.trim() || `exit code ${res.exitCode}`}${res.timedOut ? " (timed out)" : ""}`, isError: true };

  const byFile = new Map<string, string[]>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const at = line.indexOf("\0");
    if (at <= 0) continue;
    const file = line.slice(0, at).replace(/^\.[\\/]/, "");
    const lang = byExtension.get(extOf(file));
    const m = /^(\d+)[:-](.*)$/.exec(line.slice(at + 1));
    if (!lang || !m) continue;
    const sym = lang.pick(m[2]);
    if (!sym) continue;
    const list = byFile.get(file) ?? [];
    list.push(`${sym.kind} ${sym.name}:${m[1]}`);
    byFile.set(file, list);
  }
  const hidden = await guard.protectedAmong([...byFile.keys()].map(located));
  const out: string[] = [];
  let used = 0;
  let files = 0;
  let symbols = 0;
  let omitted = 0;
  for (const [file, list] of byFile) {
    if (hidden.has(located(file))) continue;
    const entry = `${file}: ${list.join(", ")}`;
    if (used + entry.length > budget) {
      omitted++;
      continue;
    }
    out.push(entry);
    used += entry.length + 1;
    files++;
    symbols += list.length;
  }
  if (!out.length && !omitted) return { output: "No declarations found." };
  const head = `${symbols} declarations in ${files} files (pattern-matched top-level declarations; line numbers after ':')`;
  const tail = [
    ...(omitted ? [`[${omitted} more files over the ${budget}-character budget; narrow path or glob, or raise maxChars]`] : []),
    ...(res.truncated || res.timedOut ? ["[ripgrep output was cut off; narrow path or glob]"] : []),
  ];
  return { output: [head, ...out, ...tail].join("\n") };
}
