import { test } from "node:test";
import assert from "node:assert/strict";
import { PathGuard, type DirEntry, type ExecOptions, type ExecResult, type Runner, type ToolContext } from "@apollo/plugin-sdk";
import { discoverTasks, projectTasks } from "../project-tasks.js";
import { repoMap } from "../repo-map.js";

/** In-memory connection: files, directories and a scripted exec. */
class FakeRunner implements Runner {
  files = new Map<string, string>();
  dirs = new Map<string, DirEntry[]>();
  calls: { command: string; opts?: ExecOptions }[] = [];
  constructor(private onExec: (command: string, opts?: ExecOptions) => Partial<ExecResult> | Error = () => ({})) {}
  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ command, opts });
    const r = this.onExec(command, opts);
    if (r instanceof Error) throw r;
    return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, ...r };
  }
  async readFile(path: string) {
    const text = this.files.get(path);
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    return { text, truncated: false };
  }
  async writeFile(): Promise<void> {
    throw new Error("project_tasks and repo_map never write");
  }
  async stat(path: string) {
    if (this.dirs.has(path)) return { kind: "dir" as const, size: 0 };
    const text = this.files.get(path);
    return text === undefined ? null : { kind: "file" as const, size: text.length };
  }
  async listDir(path: string) {
    const entries = this.dirs.get(path);
    if (!entries) throw new Error(`ENOENT: ${path}`);
    return [...entries];
  }
  async home() {
    return "/home/u";
  }
}

const ctxFor = (runner: Runner, projectRoot: string | null = "/proj"): ToolContext => ({
  threadId: "t",
  toolCallId: "c",
  projectRoot,
  runner,
  signal: new AbortController().signal,
  progress: () => {},
});
const dir = (name: string): DirEntry => ({ name, kind: "dir", size: null });
const hit = (file: string, rest: string) => `${file}\u0000${rest}`;

test("project_tasks lists declared scripts, workspace packages and make targets with exact commands, running nothing", async () => {
  const r = new FakeRunner(() => new Error("project_tasks must not run commands"));
  r.dirs.set("/proj", []);
  r.dirs.set("/proj/node_modules", []);
  r.dirs.set("/proj/plugins", [dir("agent-tools"), dir(".hidden"), { name: "README.md", kind: "file", size: 1 }]);
  r.files.set("/proj/package.json", JSON.stringify({ workspaces: ["plugins/*", "apps/web"], scripts: { build: "tsc -b", test: "npm test --workspaces", "bad name; rm -rf /": "x" } }));
  r.files.set("/proj/package-lock.json", "{}");
  r.files.set("/proj/plugins/agent-tools/package.json", JSON.stringify({ scripts: { test: "node --test dist/test/*.test.js" } }));
  r.files.set("/proj/apps/web/package.json", JSON.stringify({ scripts: { dev: "vite" } }));
  r.files.set("/proj/Makefile", ".PHONY: all\nCC := cc\nall: build\nbuild:\n\t$(CC) x.c\n%.o: %.c\n\tcc -c $<\ntest: build\n");
  const res = await projectTasks({}, ctxFor(r));
  assert.equal(res.isError, undefined, res.output);
  assert.equal(
    res.output,
    [
      "Declared tasks in the project root (read from project files; nothing was run):",
      "package.json:",
      "  build: npm run build  # tsc -b",
      "  test: npm run test  # npm test --workspaces",
      "plugins/agent-tools/package.json (cwd plugins/agent-tools):",
      "  test: npm run test  # node --test dist/test/*.test.js",
      "apps/web/package.json (cwd apps/web):",
      "  dev: npm run dev  # vite",
      "Makefile:",
      "  all: make all",
      "  build: make build",
      "  test: make test",
      "Node dependencies: npm (package-lock.json), node_modules present.",
      "Run a task with the bash tool from its cwd under the project root; normal approval applies. Prefer the narrowest task that covers the change; keep full builds for final checks.",
    ].join("\n"),
  );
  assert.equal(r.calls.length, 0);
});

test("project_tasks reads pnpm workspaces, packageManager, justfile, deno, vscode, cargo, go and pytest declarations", async () => {
  const r = new FakeRunner();
  r.dirs.set("C:\\proj", []);
  r.files.set("C:\\proj\\package.json", JSON.stringify({ packageManager: "pnpm@9.1.0", scripts: { lint: "eslint ." } }));
  r.files.set("C:\\proj\\pnpm-workspace.yaml", "packages:\n  - 'pkgs/*'\n");
  r.dirs.set("C:\\proj\\pkgs", [dir("a")]);
  r.files.set("C:\\proj\\pkgs\\a\\package.json", JSON.stringify({ scripts: { test: "vitest" } }));
  r.files.set("C:\\proj\\justfile", "set shell := [\"bash\", \"-c\"]\nalias b := build\nbuild target='x':\n  echo {{target}}\n@check:\n  cargo check\n");
  r.files.set("C:\\proj\\deno.json", JSON.stringify({ tasks: { start: "deno run main.ts" } }));
  r.files.set("C:\\proj\\.vscode\\tasks.json", '{\n  // build task\n  "tasks": [{ "label": "Build all", "type": "shell", "command": "npm", "args": ["run", "build"] }]\n}');
  r.files.set("C:\\proj\\Cargo.toml", "[package]\nname = \"x\"\n");
  r.files.set("C:\\proj\\go.mod", "module x\n");
  r.files.set("C:\\proj\\pyproject.toml", "[tool.pytest.ini_options]\naddopts = \"-q\"\n");
  const { tasks, notes } = await discoverTasks(r, "C:\\proj");
  assert.deepEqual(
    tasks.map((t) => `${t.source}|${t.cwd}|${t.command}`),
    [
      "package.json|.|pnpm run lint",
      "pkgs/a/package.json|pkgs/a|pnpm run test",
      "justfile|.|just build",
      "justfile|.|just check",
      "deno.json|.|deno task start",
      ".vscode/tasks.json|.|npm run build",
      "Cargo.toml|.|cargo build",
      "Cargo.toml|.|cargo test",
      "go.mod|.|go build ./...",
      "go.mod|.|go test ./...",
      "pyproject.toml|.|python -m pytest",
    ],
  );
  assert.deepEqual(notes, ["Node dependencies: pnpm (no lockfile), node_modules missing.", "Cargo build cache: target/ missing."]);
});

test("project_tasks reports an unparseable tasks.json and an empty project plainly", async () => {
  const r = new FakeRunner();
  r.dirs.set("/proj", []);
  r.files.set("/proj/.vscode/tasks.json", '{ "tasks": [ /* inline */ ], }');
  const res = await projectTasks({}, ctxFor(r));
  assert.equal(res.output, "No declared build or test tasks found in the project root.\n.vscode/tasks.json is not plain JSON (comments or trailing commas); read it directly.");
  await assert.rejects(projectTasks({ path: "missing" }, ctxFor(r)), /not a directory on this connection/);
});

test("repo_map runs rg with literal arguments on the connection and keeps only real declarations, within budget", async () => {
  const out = [
    hit("./src/a.ts", "1:export function add(a: number) {"),
    hit("./src/a.ts", "5:const helper = 1;"),
    hit("./src/a.ts", "9:export const VERSION = 2;"),
    hit("./src/a.ts", "12:export default class App {"),
    hit("./src/a.ts", "20:export interface Props {"),
    hit("./src/a.ts", "30:type Local = string;"),
    hit("./src/game.luau", "3:local function spawn(player)"),
    hit("./src/game.luau", "8:function Module.Start()"),
    hit("./src/game.luau", "10:export type State = {}"),
    hit("./src/game.luau", "12:local Config = {"),
    // A file type outside the map is ignored even if a pattern matched.
    hit("./src/notes.txt", "1:function notCode()"),
    hit("./src/tool.py", "1:def main():"),
    hit("./src/tool.py", "4:class Runner:"),
    hit("./src/srv.go", "3:func (s *Server) Start() error {"),
    hit("./src/srv.go", "9:type Server struct {"),
    hit("./src/lib.rs", "1:pub fn run() {"),
    // A Python-looking line in a TypeScript file is not a TypeScript declaration.
    hit("./src/a.ts", "40:def notTs"),
    "",
  ].join("\n");
  const r = new FakeRunner(() => ({ stdout: out }));
  const res = await repoMap({}, ctxFor(r), new PathGuard([]));
  assert.equal(
    res.output,
    [
      "14 declarations in 5 files (pattern-matched top-level declarations; line numbers after ':')",
      "src/a.ts: fn add:1, const VERSION:9, class App:12, iface Props:20, type Local:30",
      "src/game.luau: fn spawn:3, fn Module.Start:8, type State:10, table Config:12",
      "src/tool.py: fn main:1, class Runner:4",
      "src/srv.go: fn Server.Start:3, type Server:9",
      "src/lib.rs: fn run:1",
    ].join("\n"),
  );
  const call = r.calls[0];
  assert.equal(call.command, "rg");
  assert.equal(call.opts?.cwd, "/proj");
  const args = call.opts?.args ?? [];
  assert.deepEqual(args.slice(-2), ["--", "."]);
  assert.ok(args.includes("--no-config") && args.includes("--null") && args.includes("*.py") && args.includes("*.luau") && args.includes("*.lua"));

  const tight = await repoMap({ maxChars: 200 }, ctxFor(new FakeRunner(() => ({ stdout: out }))), new PathGuard([]));
  assert.match(tight.output, /\[\d+ more files over the 200-character budget; narrow path or glob, or raise maxChars\]$/);

  const scoped = new FakeRunner(() => ({ exitCode: 1 }));
  assert.equal((await repoMap({ path: "-odd", glob: "src/**/*.ts" }, ctxFor(scoped), new PathGuard([]))).output, "No declarations found.");
  const sargs = scoped.calls[0].opts?.args ?? [];
  assert.deepEqual(sargs.slice(-2), ["--", "./-odd"]);
  assert.ok(sargs.includes("src/**/*.ts") && !sargs.includes("*.py") && !sargs.includes("*.luau"), "a glob replaces the language globs");
});

test("repo_map says plainly when ripgrep is missing, locally or remotely", async () => {
  const spawnFail = new FakeRunner(() => Object.assign(new Error("spawn rg ENOENT"), { code: "ENOENT" }));
  assert.match((await repoMap({}, ctxFor(spawnFail), new PathGuard([]))).output, /repo_map needs ripgrep \(rg\) on this connection/);
  const shell = new FakeRunner(() => ({ exitCode: 127, stderr: "sh: rg: command not found" }));
  assert.match((await repoMap({}, ctxFor(shell), new PathGuard([]))).output, /repo_map needs ripgrep/);
});
