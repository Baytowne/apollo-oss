import type { Runner, ToolContext, ToolResult } from "@apollo/plugin-sdk";
import { runnerPath, shown } from "./paths.js";
import { str, type Input } from "./util.js";

/** One declared task: the exact command to run with the bash tool from `cwd`, and what the project says it does. */
export interface ProjectTask {
  source: string;
  name: string;
  command: string;
  cwd: string;
  detail?: string;
}

const MAX_FILE = 512 * 1024;
const MAX_PACKAGES = 60;
const MAX_PER_SOURCE = 60;
const MAX_DETAIL = 160;

const read = async (runner: Runner, path: string): Promise<string | null> => {
  try {
    if ((await runner.stat(path))?.kind !== "file") return null;
    const { text, truncated } = await runner.readFile(path, { maxBytes: MAX_FILE });
    return truncated ? null : text;
  } catch {
    return null;
  }
};
const json = (text: string | null): Record<string, unknown> | null => {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const exists = async (runner: Runner, path: string) => (await runner.stat(path).catch(() => null)) !== null;
const clip = (s: string) => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s);
/** A name that can go on a command line unquoted, as package scripts and make targets almost always are. */
const plain = (name: string) => /^[\w:.@/+-]+$/.test(name);

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

async function packageManager(runner: Runner, dir: string, pkg: Record<string, unknown>): Promise<{ pm: PackageManager; lock: string | null }> {
  const declared = typeof pkg.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] : undefined;
  const locks: [string, PackageManager][] = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]];
  for (const [file, pm] of locks) if (await exists(runner, runnerPath(file, dir))) return { pm: (declared as PackageManager | undefined) ?? pm, lock: file };
  return { pm: (declared as PackageManager | undefined) ?? "npm", lock: null };
}

/** Workspace package directories (relative), from package.json `workspaces` or pnpm-workspace.yaml; `dir/*` patterns expand one level. */
async function workspaceDirs(runner: Runner, root: string, pkg: Record<string, unknown>): Promise<string[]> {
  const w = pkg.workspaces;
  let patterns: string[] = Array.isArray(w) ? w : w && typeof w === "object" && Array.isArray((w as { packages?: unknown }).packages) ? (w as { packages: unknown[] }).packages as string[] : [];
  if (!patterns.length) {
    const yaml = await read(runner, runnerPath("pnpm-workspace.yaml", root));
    if (yaml) patterns = [...yaml.matchAll(/^[ \t]*-[ \t]*['"]?([^'"\n#]+?)['"]?[ \t\r]*$/gm)].map((m) => m[1]);
  }
  const dirs: string[] = [];
  for (const p of patterns.filter((p): p is string => typeof p === "string" && !p.startsWith("!"))) {
    const star = /^(.*?)\/\*\*?$/.exec(p);
    if (!star) {
      dirs.push(p.replace(/\/+$/, ""));
      continue;
    }
    try {
      for (const e of await runner.listDir(runnerPath(star[1], root))) if (e.kind === "dir" && !e.name.startsWith(".")) dirs.push(`${star[1]}/${e.name}`);
    } catch {
      // A pattern naming nothing declares nothing.
    }
    if (dirs.length >= MAX_PACKAGES) break;
  }
  return dirs.slice(0, MAX_PACKAGES);
}

function scripts(pkg: Record<string, unknown>, source: string, cwd: string, pm: PackageManager): ProjectTask[] {
  const s = pkg.scripts;
  if (!s || typeof s !== "object") return [];
  return Object.entries(s as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === "string" && plain(e[0]))
    .slice(0, MAX_PER_SOURCE)
    .map(([name, body]) => ({ source, name, command: `${pm} run ${name}`, cwd, detail: clip(body) }));
}

function makeTargets(text: string, source: string, cwd: string): ProjectTask[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/^([A-Za-z0-9][\w./-]*)[ \t]*:(?![:=])/gm)) if (!m[1].includes("%")) names.add(m[1]);
  return [...names].slice(0, MAX_PER_SOURCE).map((name) => ({ source, name, command: `make ${name}`, cwd }));
}

function justRecipes(text: string, source: string, cwd: string): ProjectTask[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/^@?([A-Za-z0-9_][\w-]*)(?:[ \t][^:\n]*)?:(?!=)/gm)) if (!["set", "alias", "export", "import", "mod"].includes(m[1])) names.add(m[1]);
  return [...names].slice(0, MAX_PER_SOURCE).map((name) => ({ source, name, command: `just ${name}`, cwd }));
}

/**
 * Build/test tasks the project itself declares, read through the chat's connection: package.json scripts (and workspace
 * packages), Makefile, justfile, deno.json tasks, .vscode/tasks.json, plus the toolchain's own commands for Cargo.toml,
 * go.mod and a pytest section in pyproject.toml. Nothing is run here.
 */
export async function discoverTasks(runner: Runner, root: string): Promise<{ tasks: ProjectTask[]; notes: string[] }> {
  const tasks: ProjectTask[] = [];
  const notes: string[] = [];
  const at = (f: string) => runnerPath(f, root);

  const pkg = json(await read(runner, at("package.json")));
  if (pkg) {
    const { pm, lock } = await packageManager(runner, root, pkg);
    tasks.push(...scripts(pkg, "package.json", ".", pm));
    const installed = await exists(runner, at("node_modules"));
    notes.push(`Node dependencies: ${pm}${lock ? ` (${lock})` : " (no lockfile)"}, node_modules ${installed ? "present" : "missing"}.`);
    for (const dir of await workspaceDirs(runner, root, pkg)) {
      const sub = json(await read(runner, at(`${dir}/package.json`)));
      if (sub) tasks.push(...scripts(sub, `${dir}/package.json`, dir, pm));
    }
  }
  for (const f of ["Makefile", "makefile", "GNUmakefile"]) {
    const text = await read(runner, at(f));
    if (text) {
      tasks.push(...makeTargets(text, f, "."));
      break;
    }
  }
  for (const f of ["justfile", "Justfile", ".justfile"]) {
    const text = await read(runner, at(f));
    if (text) {
      tasks.push(...justRecipes(text, f, "."));
      break;
    }
  }
  const deno = json(await read(runner, at("deno.json")));
  if (deno?.tasks && typeof deno.tasks === "object")
    for (const [name, body] of Object.entries(deno.tasks as Record<string, unknown>).slice(0, MAX_PER_SOURCE))
      if (plain(name)) tasks.push({ source: "deno.json", name, command: `deno task ${name}`, cwd: ".", detail: typeof body === "string" ? clip(body) : undefined });
  const vscodeText = await read(runner, at(".vscode/tasks.json"));
  if (vscodeText !== null) {
    // tasks.json allows comments; whole-line ones are dropped, anything fancier is reported rather than guessed.
    const vscode = json(vscodeText.replace(/^\s*\/\/.*$/gm, ""));
    if (!vscode) notes.push(".vscode/tasks.json is not plain JSON (comments or trailing commas); read it directly.");
    else if (Array.isArray(vscode.tasks))
      for (const t of (vscode.tasks as Record<string, unknown>[]).slice(0, MAX_PER_SOURCE)) {
        if (typeof t?.label !== "string" || typeof t.command !== "string") continue;
        const args = Array.isArray(t.args) ? t.args.filter((a): a is string => typeof a === "string") : [];
        tasks.push({ source: ".vscode/tasks.json", name: t.label, command: [t.command, ...args].join(" "), cwd: typeof (t.options as { cwd?: unknown })?.cwd === "string" ? String((t.options as { cwd: string }).cwd) : "." });
      }
  }
  if (await exists(runner, at("Cargo.toml"))) {
    tasks.push({ source: "Cargo.toml", name: "build", command: "cargo build", cwd: "." }, { source: "Cargo.toml", name: "test", command: "cargo test", cwd: "." });
    notes.push(`Cargo build cache: target/ ${(await exists(runner, at("target"))) ? "present" : "missing"}.`);
  }
  if (await exists(runner, at("go.mod")))
    tasks.push({ source: "go.mod", name: "build", command: "go build ./...", cwd: "." }, { source: "go.mod", name: "test", command: "go test ./...", cwd: "." });
  const pyproject = await read(runner, at("pyproject.toml"));
  if (pyproject && /^\[tool\.pytest(\.ini_options)?\]/m.test(pyproject)) tasks.push({ source: "pyproject.toml", name: "test", command: "python -m pytest", cwd: "." });
  return { tasks, notes };
}

export async function projectTasks(input: Input, ctx: ToolContext): Promise<ToolResult> {
  const root = runnerPath(str(input, "path", true) ?? ".", ctx.projectRoot);
  if ((await ctx.runner.stat(root))?.kind !== "dir") throw new Error(`${root} is not a directory on this connection`);
  const { tasks, notes } = await discoverTasks(ctx.runner, root);
  const where = shown(root, ctx.projectRoot) === "." ? "the project root" : shown(root, ctx.projectRoot);
  if (!tasks.length) return { output: [`No declared build or test tasks found in ${where}.`, ...notes].join("\n") };
  const out = [`Declared tasks in ${where} (read from project files; nothing was run):`];
  let source = "";
  for (const t of tasks) {
    if (t.source !== source) {
      source = t.source;
      out.push(`${source}${t.cwd !== "." ? ` (cwd ${t.cwd})` : ""}:`);
    }
    out.push(`  ${t.name}: ${t.command}${t.detail ? `  # ${t.detail}` : ""}`);
  }
  out.push(...notes);
  out.push("Run a task with the bash tool from its cwd under the project root; normal approval applies. Prefer the narrowest task that covers the change; keep full builds for final checks.");
  return { output: out.join("\n") };
}
