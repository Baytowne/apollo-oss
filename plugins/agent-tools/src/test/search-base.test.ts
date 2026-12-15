import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DirEntry, ExecOptions, ExecResult, Runner, ToolContext } from "@apollo/plugin-sdk";
import { glob, grep, protectHome } from "../tools/search.js";

type Exec = (command: string, opts?: ExecOptions) => Partial<ExecResult>;

class FakeRunner implements Runner {
  calls: { command: string; opts?: ExecOptions }[] = [];
  constructor(private onExec: Exec) {}
  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ command, opts });
    return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, ...this.onExec(command, opts) };
  }
  async readFile(): Promise<{ text: string; truncated: boolean }> { throw new Error("unused"); }
  async writeFile(): Promise<void> { throw new Error("unused"); }
  async stat(): Promise<{ kind: "dir" | "file" | "other"; size: number } | null> { return null; }
  async listDir(): Promise<DirEntry[]> { return []; }
  async home(): Promise<string> { return "/home/u"; }
}

const makeCtx = (runner: Runner, projectRoot: string | null, connection?: ToolContext["connection"]): ToolContext => ({
  threadId: "t1",
  toolCallId: "tc1",
  projectRoot,
  ...(connection ? { connection } : {}),
  runner,
  signal: new AbortController().signal,
  progress: () => {},
});

const nul = (...items: string[]) => (items.length ? `${items.join("\0")}\0` : "");
const hit = (file: string, body: string) => `${file}\0${body}`;

test("search in a project-less context resolves relative hits and relative paths against the searched runner base", async () => {
  const tmp = mkdtempSync(join(homedir(), ".apollo-search-base-"));
  try {
    const home = join(tmp, "home");
    const scratch = join(home, "chat-files", "t1");
    mkdirSync(join(home, "secrets", "wv"), { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(home, ".env"), "APOLLO_KEY=canary\n");
    writeFileSync(join(home, "secrets", "wv", "local.token"), "token\n");
    writeFileSync(join(scratch, "note.txt"), "token in scratch\n");
    linkSync(join(home, ".env"), join(scratch, "env-copy.txt"));
    symlinkSync(join(home, "secrets"), join(scratch, "secrets-link"), "junction");
    protectHome(home);

    const posixConn: ToolContext["connection"] = { id: "c-sh", kind: "local", revision: "1", shell: "sh" };
    const rGlob = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      if (cmd === "pwd") return { stdout: `${scratch}\n` };
      return { stdout: nul("./note.txt", "./env-copy.txt", "./secrets-link/wv/local.token") };
    });
    const globRes = await glob({ pattern: "*" }, makeCtx(rGlob, null, posixConn));
    assert.equal(globRes.output, "note.txt");
    assert.equal(rGlob.calls.filter((c) => c.command === "pwd").length, 1, "cwd probed once for refusal and search");

    const rGrep = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      if (cmd === "pwd") return { stdout: `${scratch}\n` };
      return {
        stdout: [
          hit("./note.txt", "1:token in scratch"),
          hit("./env-copy.txt", "1:APOLLO_KEY=canary"),
          hit("./secrets-link/wv/local.token", "1:token"),
        ].join("\n"),
      };
    });
    const grepRes = await grep({ pattern: "token" }, makeCtx(rGrep, null, posixConn));
    assert.equal(grepRes.output, "note.txt:1:token in scratch");

    // Relative path traversing out of scratch into `<home>/secrets` is refused using scratch as base.
    const rRelCred = new FakeRunner((cmd) => (cmd === "pwd" ? { stdout: `${scratch}\n` } : { stdout: "should not run" }));
    const relCredRes = await glob({ pattern: "*", path: join("..", "..", "secrets") }, makeCtx(rRelCred, null, posixConn));
    assert.equal(relCredRes.isError, true);
    assert.match(relCredRes.output, /credential location; searches cannot look inside it/);
    assert.equal(rRelCred.calls.filter((c) => c.command !== "pwd").length, 0);

    // Absolute credential path refuses immediately with zero runner calls even when projectRoot is null.
    const rAbsCred = new FakeRunner(() => ({ stdout: "should not run" }));
    const absCredRes = await grep({ pattern: "token", path: join(home, "secrets") }, makeCtx(rAbsCred, null, posixConn));
    assert.equal(absCredRes.isError, true);
    assert.equal(rAbsCred.calls.length, 0);

    // Windows cmd and PowerShell runners probe `cd` and `(Get-Location).Path` respectively. Their backslash paths only resolve on Windows.
    if (process.platform === "win32") {
    const cmdConn: ToolContext["connection"] = { id: "c-cmd", kind: "local", revision: "1", shell: "cmd" };
    const rCmd = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      if (cmd === "cd") return { stdout: `${scratch}\r\n` };
      return { stdout: nul(".\\note.txt", ".\\env-copy.txt") };
    });
    assert.equal((await glob({ pattern: "*" }, makeCtx(rCmd, null, cmdConn))).output, "note.txt");

    const psConn: ToolContext["connection"] = { id: "c-ps", kind: "local", revision: "1", shell: "powershell" };
    const rPs = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      if (cmd === "(Get-Location).Path") return { stdout: `${scratch}\r\n` };
      return { stdout: nul(".\\note.txt", ".\\secrets-link\\wv\\local.token") };
    });
    assert.equal((await glob({ pattern: "*" }, makeCtx(rPs, null, psConn))).output, "note.txt");
    }

    // Non-local project-less SSH runner keeps homedir() base without probing cwd.
    const sshConn: ToolContext["connection"] = { id: "c-ssh", kind: "ssh", revision: "1", shell: "sh" };
    const rSsh = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      return { stdout: nul("./remote.txt") };
    });
    assert.equal((await glob({ pattern: "*" }, makeCtx(rSsh, null, sshConn))).output, "remote.txt");
    assert.equal(rSsh.calls.some((c) => c.command === "pwd"), false);

    // Work chat with projectRoot never probes cwd.
    const rWork = new FakeRunner((cmd) => {
      if (cmd === "rg --version") return { stdout: "ripgrep 14\n" };
      return { stdout: nul("./a.ts") };
    });
    assert.equal((await glob({ pattern: "*" }, makeCtx(rWork, "/proj", posixConn))).output, "a.ts");
    assert.equal(rWork.calls.some((c) => c.command === "pwd"), false);
  } finally {
    protectHome(process.env.APOLLO_HOME || join(homedir(), ".apollo"));
    rmSync(tmp, { recursive: true, force: true });
  }
});
