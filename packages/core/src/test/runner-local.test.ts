import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CREDENTIAL_ENV, createLocalRunner, homeGuard } from "../runner-local.js";

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";
const REFUSED = /credential file; tools cannot (read|write)|home, which only \S+ itself writes/;

/** `dir` under a second name that realpath keeps but the OS resolves to the same directory: a macOS firmlink or a Windows loopback share. */
function systemAlias(dir: string): string | null {
  const real = realpathSync.native(dir);
  const alias =
    process.platform === "darwin" ? `/System/Volumes/Data${real}` : process.platform === "win32" && /^[A-Za-z]:\\/.test(real) ? `\\\\localhost\\${real[0]}$${real.slice(2)}` : null;
  return alias && existsSync(alias) ? alias : null;
}

/** A Apollo home with credentials and an imported skill, and a project beside it holding other names for them. */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "apollo-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const proj = join(root, "proj");
  mkdirSync(join(home, "secrets", "window-view"), { recursive: true });
  mkdirSync(join(home, "import", "skills", "demo"), { recursive: true });
  mkdirSync(proj);
  writeFileSync(join(home, ".env"), "APOLLO_LITELLM_KEY=sk-canary-env\n");
  writeFileSync(join(home, "config.json"), '{"token":"canary-dev-token"}\n');
  writeFileSync(join(home, "secrets", "window-view", "local.token"), "canary-window-token\n");
  writeFileSync(join(home, "import", "skills", "demo", "SKILL.md"), "Do the demo.\n");
  writeFileSync(join(proj, "notes.md"), "project notes\n");
  // A secret kept outside the home and linked into its secrets tree is a credential under its own path too.
  mkdirSync(join(root, "vault"));
  writeFileSync(join(root, "vault", "api.key"), "canary-vault-key\n");
  symlinkSync(join(root, "vault"), join(home, "secrets", "vault"), "junction");
  linkSync(join(home, ".env"), join(proj, "env-copy.txt"));
  symlinkSync(home, join(proj, "home-link"), "junction");
  symlinkSync(join(home, "secrets"), join(proj, "secrets-link"), "junction");
  // File links need a privilege on Windows without developer mode.
  let fileLinks = true;
  try {
    symlinkSync(join(home, "config.json"), join(proj, "config-link.json"), "file");
    symlinkSync(join(home, "secrets", "future.token"), join(proj, "dangling"), "file");
  } catch {
    fileLinks = false;
  }
  return { root, home, proj, fileLinks, runner: createLocalRunner(proj, { guard: homeGuard(home) }) };
}

test("literal program arguments preserve quotes, whitespace and shell metacharacters", async (t) => {
  const { runner } = fixture(t);
  const args = ["two words", "a\"b", "it's", "%PATH%", "$HOME", "& echo injected", "line1\nline2", ""];
  const result = await runner.exec(process.execPath, { args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args] });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test("tool reads never reach Apollo credentials, by any name; the rest of the home stays readable", async (t) => {
  const { root, home, proj, fileLinks, runner } = fixture(t);
  const refused = [
    join(home, ".env"),
    join(home, "config.json"),
    join(home, "secrets", "window-view", "local.token"),
    join("..", "home", "config.json"),
    join("home-link", ".env"),
    join("home-link", "secrets", "window-view", "local.token"),
    join("secrets-link", "window-view", "local.token"),
    // A hard link outside the home is the env file itself.
    "env-copy.txt",
    join(root, "vault", "api.key"),
  ];
  if (fileLinks) refused.push("config-link.json");
  if (FOLDS_CASE) refused.push(join(home, ".ENV"), join(home.toUpperCase(), "CONFIG.JSON"), join(home, "Secrets", "window-view", "local.token"));
  if (process.platform === "win32") refused.push(`${join(home, "config.json")}::$DATA`);
  const alias = systemAlias(home);
  if (alias) refused.push(join(alias, ".env"), join(alias, "secrets", "window-view", "local.token"));
  // Without the guard every one of these names reads a canary: they are real aliases.
  const bare = createLocalRunner(proj);
  for (const path of refused) assert.match((await bare.readFile(path)).text, /canary/, path);
  for (const path of refused) await assert.rejects(runner.readFile(path), REFUSED, path);

  assert.equal((await runner.readFile(join(home, "import", "skills", "demo", "SKILL.md"))).text, "Do the demo.\n", "imported skills stay readable");
  assert.equal((await runner.readFile(join("home-link", "import", "skills", "demo", "SKILL.md"))).text, "Do the demo.\n");
  assert.equal((await runner.readFile("notes.md")).text, "project notes\n");
  // A runner rooted at the home itself, as a chat with the home as its project would be.
  const inHome = createLocalRunner(home, { guard: homeGuard(home) });
  await assert.rejects(inHome.readFile(".env"), REFUSED);
  assert.equal((await inHome.readFile(join("import", "skills", "demo", "SKILL.md"))).text, "Do the demo.\n");
});

test("tool writes never land in the Apollo home, through links or hard links, and a refused write changes nothing", async (t) => {
  const { home, proj, fileLinks, runner } = fixture(t);
  const before = readFileSync(join(home, ".env"), "utf8");
  const refused = [
    join(home, ".env"),
    join(home, "config.json"),
    join(home, "secrets", "new.token"),
    join(home, "import", "context", "AGENTS.md"),
    join(home, "apollo.db"),
    join(home, "brand-new", "file.txt"),
    join("home-link", "import", "mcp.json"),
    join("secrets-link", "window-view", "local.token"),
    "env-copy.txt",
  ];
  if (fileLinks) refused.push("config-link.json", "dangling");
  if (FOLDS_CASE) refused.push(join(home, "CONFIG.JSON"), join(home.toUpperCase(), "IMPORT", "x.md"));
  if (process.platform === "win32") refused.push(`${join(home, "config.json")}:stream`, `${join(home, "config.json")}::$DATA`);
  const alias = systemAlias(home);
  if (alias) refused.push(join(alias, ".env"), join(alias, "import", "mcp.json"), join(alias, "secrets", "alias.token"), join(alias, "fresh", "note.md"));
  for (const path of refused) await assert.rejects(runner.writeFile(path, "pwned\n"), REFUSED, path);

  assert.equal(readFileSync(join(home, ".env"), "utf8"), before, "the hard-linked env file is untouched");
  assert.equal(readFileSync(join(home, "config.json"), "utf8"), '{"token":"canary-dev-token"}\n');
  for (const made of [join(home, "secrets", "new.token"), join(home, "secrets", "future.token"), join(home, "secrets", "alias.token"), join(home, "import", "context"), join(home, "import", "mcp.json"), join(home, "apollo.db"), join(home, "brand-new"), join(home, "fresh")])
    assert.equal(existsSync(made), false, made);

  // Ordinary project writes behave as before: new files and directories, a shorter rewrite truncates.
  await runner.writeFile(join("src", "deep", "a.ts"), "export const a = 1;\n");
  assert.equal(readFileSync(join(proj, "src", "deep", "a.ts"), "utf8"), "export const a = 1;\n");
  await runner.writeFile("notes.md", "short\n");
  assert.equal(readFileSync(join(proj, "notes.md"), "utf8"), "short\n");
  if (fileLinks) {
    symlinkSync(join(proj, "out", "target.txt"), join(proj, "to-target"), "file");
    await runner.writeFile("to-target", "through a link\n");
    assert.equal(readFileSync(join(proj, "out", "target.txt"), "utf8"), "through a link\n", "a dangling link outside the home still creates its target");
  }
});

test("credential env names never reach a command, whoever set them, and cannot be passed in", async () => {
  const saved = Object.fromEntries([...CREDENTIAL_ENV, "FROM_DOTENV", "KEEP_ME"].map((k) => [k, process.env[k]]));
  try {
    // Set in the launch environment, not by `.env`: still scrubbed.
    for (const k of CREDENTIAL_ENV) process.env[k] = `launch-${k}`;
    process.env.FROM_DOTENV = "dotenv-secret";
    process.env.KEEP_ME = "visible";
    const runner = createLocalRunner(null, { hiddenEnv: ["FROM_DOTENV"] });
    const names = [...CREDENTIAL_ENV, "FROM_DOTENV", "KEEP_ME", "GIT_OPTIONAL_LOCKS"];
    const probe = `"${process.execPath}" -p "JSON.stringify([${names.map((n) => `process.env.${n} ?? null`).join(", ")}])"`;
    const res = await runner.exec(probe, { env: { GIT_OPTIONAL_LOCKS: "0" } });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), [...CREDENTIAL_ENV.map(() => null), null, "visible", "0"]);
    for (const name of [...CREDENTIAL_ENV, "FROM_DOTENV", "apollo_anthropic_api_key"])
      await assert.rejects(runner.exec(probe, { env: { [name]: "resurrected" } }), new RegExp(`${name} is an? \\S+ credential; commands cannot set it`));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("an aborted signal kills a running command at once and marks it interrupted", { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-runner-stop-"));
  try {
    const runner = createLocalRunner(dir);
    const stop = new AbortController();
    const started = Date.now();
    const sleep = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30";
    const res = runner.exec(sleep, { signal: stop.signal, timeoutMs: 60000 });
    setTimeout(() => stop.abort(), 300);
    const r = await res;
    assert.equal(r.interrupted, true);
    assert.equal(r.timedOut, false);
    assert.equal(r.exitCode, null);
    assert.ok(Date.now() - started < 10000, "the command did not run to its end");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
