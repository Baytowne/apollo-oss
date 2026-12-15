import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, createWriteStream, existsSync, mkdirSync, type WriteStream } from "node:fs";
import { access, mkdir, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boundOutput, checkExpectation, credentialPaths, PathGuard, sha256Hex, staleWriteError, StreamWindow, type DirEntry, type ExecOptions, type ExecResult, type Runner, type WriteFileOptions } from "@apollo/plugin-sdk";
import { CHAT_FILES_DIR } from "./chat-surface.js";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT = 1024 * 1024;
/** Owner-saved API keys: kept out of every child process, whether `.env` or the launch environment set them. */
export const CREDENTIAL_ENV: readonly string[] = ["APOLLO_IMAGE_API_KEY", "APOLLO_ANTHROPIC_API_KEY", "APOLLO_OPENROUTER_API_KEY", "APOLLO_OPENAI_COMPATIBLE_API_KEY", "APOLLO_FAL_KEY"];

/** Full logs of truncated `fullLog` runs: the user's state folder, never the Apollo home. */
export function commandLogRoot(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Apollo", "command-logs");
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "apollo", "command-logs");
}
/** Full logs are kept this long. */
export const COMMAND_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let prunedLogs = false;
/** Once per process, best effort: removes full logs older than the retention. */
function pruneLogs(root: string): void {
  if (prunedLogs) return;
  prunedLogs = true;
  void readdir(root).then((names) => Promise.all(names.map(async (n) => {
    const p = join(root, n);
    const s = await stat(p).catch(() => null);
    if (s && Date.now() - s.mtimeMs > COMMAND_LOG_RETENTION_MS) await rm(p, { recursive: true, force: true }).catch(() => {});
  })), () => {});
}

export interface LocalRunnerOptions {
  /** Further env names kept out of child processes: the keys of the core's `.env`. */
  hiddenEnv?: readonly string[];
  /** Vets file reads and writes; see `homeGuard`. */
  guard?: PathGuard;
}

/** Windows refuses a rename over a file another process holds open without delete sharing; retried, then written in place. */
async function replace(tmp: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(tmp, target);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw e;
      if (attempt >= 3) throw Object.assign(new Error(`could not replace ${target}: ${code}`), { fallback: true });
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

/** The original non-atomic write: opened without truncating, vetted, then truncated and written. */
async function writeInPlace(target: string, p: string, text: string, guard: PathGuard): Promise<void> {
  let fh: FileHandle;
  let created = false;
  try {
    fh = await open(target, "wx");
    created = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // Opened without truncating, so a refused write leaves the file as it was.
    fh = await open(target, constants.O_WRONLY);
  }
  try {
    await guard.checkOpened(fh, p);
  } catch (e) {
    await fh.close();
    if (created) await rm(target, { force: true });
    throw e;
  }
  try {
    await fh.truncate(0);
    await fh.writeFile(text, "utf8");
  } finally {
    await fh.close();
  }
}

/** Tools never read or write the home's credentials, and write nothing else in the home except Chat mode's scratch folder: core APIs own the rest. */
export function homeGuard(home: string): PathGuard {
  return new PathGuard(credentialPaths(home), [home], [join(home, CHAT_FILES_DIR)]);
}

/**
 * Runner for kind `local`: the platform shell, cwd defaulting to `projectRoot`.
 * Credential env names are removed from child environments and cannot be set through `opts.env`.
 * The guard covers `readFile` and `writeFile` only; a shell command can still read anything its user can.
 */
export function createLocalRunner(projectRoot: string | null, options: LocalRunnerOptions = {}): Runner {
  const base = projectRoot ?? homedir();
  const abs = (p: string) => {
    // On macOS/Linux "D:/x" would resolve to "<home>/D:/x" and fail with a confusing ENOENT.
    if (process.platform !== "win32" && /^[A-Za-z]:[\\/]/.test(p))
      throw new Error(`${p} is a Windows drive path, but this chat runs on ${process.platform === "darwin" ? "a Mac" : "Linux"}. Reach that machine over its own connection (for example ssh), or use a path on this one.`);
    return resolve(base, p);
  };
  const guard = options.guard ?? new PathGuard([]);
  // Upper-cased: Windows environment names ignore case.
  const hidden = new Set([...CREDENTIAL_ENV, ...(options.hiddenEnv ?? [])].map((k) => k.toUpperCase()));

  return {
    exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
      const reserved = Object.keys(opts.env ?? {}).find((k) => hidden.has(k.toUpperCase()));
      if (reserved !== undefined) return Promise.reject(new Error(`${reserved} is an Apollo credential; commands cannot set it`));
      const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
      // The core's own Node stays reachable as `node` in shell commands, even when the service PATH lacks it.
      const nodeDir = dirname(process.execPath);
      // The user's own bin folder (where per-user tools such as rg live) is on PATH even under launchd's minimal one.
      const userBin = process.platform === "win32" ? null : join(homedir(), ".local", "bin");
      // Windows keeps "Path" and a caller may pass "PATH": one key, the caller's value winning.
      const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
      const pathKey = pathKeys[0] ?? "PATH";
      const pathValue = Object.keys(opts.env ?? {}).find((k) => k.toUpperCase() === "PATH") ? opts.env![Object.keys(opts.env!).find((k) => k.toUpperCase() === "PATH")!] : env[pathKey];
      for (const k of pathKeys) delete env[k];
      const parts = (pathValue ?? "").split(delimiter).filter(Boolean);
      env[pathKey] = [...[nodeDir, userBin].filter((d): d is string => !!d && !parts.includes(d)), ...parts].join(delimiter);
      for (const k of Object.keys(env)) if (hidden.has(k.toUpperCase())) delete env[k];
      const win = process.platform === "win32";
      if (win && command === "bash" && opts.args !== undefined) {
        const candidates = [join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe"), join(process.env.LOCALAPPDATA ?? "", "Programs/Git/bin/bash.exe"), ...(process.env.PATH ?? "").split(delimiter).map((p) => join(p, "bash.exe"))];
        const bash = candidates.find((p) => !/[\\/]Windows[\\/](System32|SysWOW64)[\\/]/i.test(p) && existsSync(p));
        if (!bash) return Promise.reject(new Error("This task needs Bash. Install Git for Windows, then try again."));
        command = bash;
      }
      const child = opts.args !== undefined
        ? spawn(command, opts.args, { cwd: abs(opts.cwd ?? "."), env, windowsHide: true, detached: !win, stdio: ["ignore", "pipe", "pipe"] })
        : win ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
            cwd: abs(opts.cwd ?? "."),
            env,
            windowsVerbatimArguments: true,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn("/bin/sh", ["-c", command], { cwd: abs(opts.cwd ?? "."), env, detached: true, stdio: ["ignore", "pipe", "pipe"] });

      const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
      const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const totals = { stdout: 0, stderr: 0 };
      // head_tail keeps each stream's first and last `max` bytes and cuts at close (boundOutput).
      const windows = opts.keep === "head_tail" ? { stdout: new StreamWindow(max), stderr: new StreamWindow(max) } : null;
      let log: { dir: string; stdout: WriteStream; stderr: WriteStream } | null = null;
      if (opts.fullLog) {
        try {
          const root = commandLogRoot();
          const dir = join(root, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const s = { stdout: createWriteStream(join(dir, "stdout"), { mode: 0o600 }), stderr: createWriteStream(join(dir, "stderr"), { mode: 0o600 }) };
          for (const w of [s.stdout, s.stderr]) w.on("error", () => {});
          log = { dir, ...s };
          pruneLogs(root);
        } catch {
          log = null; // No full log; the bounded output still returns.
        }
      }
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      let kept = 0;
      let truncated = false;
      let timedOut = false;
      const take = (key: "stdout" | "stderr") => (chunk: Buffer) => {
        totals[key] += chunk.length;
        log?.[key].write(chunk);
        if (opts.onOutput) {
          try {
            const text = decoders[key].write(chunk);
            if (text) opts.onOutput(key, text);
          } catch {
            // A failing observer never affects the command.
          }
        }
        if (windows) {
          windows[key].push(chunk);
          return;
        }
        if (kept >= max) {
          truncated = true;
          return;
        }
        const part = chunk.length > max - kept ? chunk.subarray(0, max - kept) : chunk;
        if (part !== chunk) truncated = true;
        kept += part.length;
        out[key].push(part);
      };
      child.stdout.on("data", take("stdout"));
      child.stderr.on("data", take("stderr"));

      const killTree = () => {
        if (child.pid === undefined) return;
        try {
          // Kill the whole tree: cmd.exe / sh would otherwise leave grandchildren running.
          if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      let interrupted = false;
      const onStop = () => {
        interrupted = true;
        killTree();
      };
      if (opts.signal?.aborted) onStop();
      else opts.signal?.addEventListener("abort", onStop, { once: true });

      const { promise, resolve: done, reject: fail } = Promise.withResolvers<ExecResult>();
      /** Finishes the log files; keeps them only when the returned output was cut. */
      const closeLog = async (keep: boolean): Promise<ExecResult["logFiles"]> => {
        if (!log) return undefined;
        const l = log;
        await Promise.all([l.stdout, l.stderr].map((w) => new Promise<void>((r) => w.end(() => r()))));
        if (!keep || l.stdout.errored || l.stderr.errored) {
          await rm(l.dir, { recursive: true, force: true }).catch(() => {});
          return undefined;
        }
        return { stdout: join(l.dir, "stdout"), stderr: join(l.dir, "stderr") };
      };
      child.on("error", (e) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onStop);
        void closeLog(false).finally(() => fail(e));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onStop);
        if (opts.onOutput) {
          for (const key of ["stdout", "stderr"] as const) {
            const rest = decoders[key].end();
            try {
              if (rest) opts.onOutput(key, rest);
            } catch {
              // ignored, as above
            }
          }
        }
        const status = { exitCode: timedOut || interrupted ? null : code, timedOut, ...(interrupted ? { interrupted } : {}) };
        if (windows) {
          const b = boundOutput(windows.stdout, windows.stderr, max);
          void closeLog(b.truncated).then((logFiles) => done({ ...status, stdout: b.stdout, stderr: b.stderr, truncated: b.truncated, totalBytes: b.totalBytes, ...(logFiles && { logFiles }) }));
          return;
        }
        const marker = truncated ? `\n…[output truncated at ${max} bytes]` : "";
        void closeLog(truncated).then((logFiles) => done({
          ...status,
          stdout: Buffer.concat(out.stdout).toString("utf8") + (out.stderr.length === 0 ? marker : ""),
          stderr: Buffer.concat(out.stderr).toString("utf8") + (out.stderr.length > 0 ? marker : ""),
          truncated,
          totalBytes: { ...totals },
          ...(logFiles && { logFiles }),
        }));
      });
      return promise;
    },

    async readFile(path, opts = {}) {
      if (opts.encoding !== undefined && opts.encoding !== "utf8" && opts.encoding !== "base64") throw new Error("encoding must be utf8 or base64");
      const p = abs(path);
      await guard.checkRead(p);
      const fh = await open(p, "r");
      try {
        await guard.checkOpened(fh, p);
        const size = (await fh.stat()).size;
        const limit = opts.maxBytes ?? size;
        const buf = Buffer.alloc(Math.min(size, limit));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        return { text: buf.subarray(0, bytesRead).toString(opts.encoding ?? "utf8"), truncated: size > limit };
      } finally {
        await fh.close();
      }
    },

    /**
     * Atomic replace: the text goes to a temporary file beside the target (links followed, so a symbolic link keeps
     * pointing at its target), which takes the old file's mode and is then renamed over it. Readers see the old or the
     * new content, never a half-written file, and a failure leaves the old file and no temporary behind.
     * Exceptions, written in place as before (not atomic): a file with several hard links (all names keep sharing the
     * new content) and, on POSIX, a file owned by another user (its owner is kept). `expectSha256` is checked before
     * writing and again just before the rename.
     */
    async writeFile(path, text, opts: WriteFileOptions = {}) {
      const expect = checkExpectation(opts.expectSha256);
      const p = abs(path);
      // Where a link at `p` leads, dangling or not; `checkOpened` then vets every file actually opened.
      const target = await guard.checkWrite(p);
      await mkdir(dirname(target), { recursive: true });
      const verify = async () => {
        if (expect === undefined) return;
        const fh = await open(target, "r").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
        if (!fh && expect === null) return;
        try {
          if (fh) await guard.checkOpened(fh, p);
          if (!fh || sha256Hex(await fh.readFile()) !== expect) throw staleWriteError(path, expect);
        } finally {
          await fh?.close();
        }
      };
      await verify();
      const existing = await stat(target).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
      if (existing && !existing.isFile()) throw new Error(`${path} is not a regular file`);
      // A read-only file stays refused, as with the in-place write; a rename would otherwise bypass its mode.
      if (existing) await access(target, constants.W_OK);
      if (existing) {
        // The file being replaced must not be a credential under another name either. An unreadable (write-only) file
        // is vetted by the in-place path's own open instead.
        const old = await open(target, "r").catch((e: NodeJS.ErrnoException) => (e.code === "EACCES" || e.code === "EPERM" ? null : Promise.reject(e)));
        if (!old) return writeInPlace(target, p, text, guard);
        try {
          await guard.checkOpened(old, p);
        } finally {
          await old.close();
        }
      }
      const foreignOwner = existing !== null && typeof process.getuid === "function" && existing.uid !== process.getuid();
      if (existing && (existing.nlink > 1 || foreignOwner)) return writeInPlace(target, p, text, guard);
      const tmp = join(dirname(target), `.${basename(target)}.apollo-${randomBytes(6).toString("hex")}.tmp`);
      const fh = await open(tmp, "wx", existing ? existing.mode & 0o7777 : 0o666);
      try {
        try {
          await guard.checkOpened(fh, p);
          await fh.writeFile(text, "utf8");
          // open() applied the umask; the replacement keeps the old file's exact mode.
          if (existing && process.platform !== "win32") await fh.chmod(existing.mode & 0o7777);
          await fh.datasync();
        } finally {
          await fh.close();
        }
        await verify();
        await replace(tmp, target);
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => {});
        if ((e as { fallback?: boolean }).fallback) return writeInPlace(target, p, text, guard);
        throw e;
      }
    },

    async stat(path) {
      try {
        const s = await stat(abs(path));
        return { kind: s.isDirectory() ? "dir" : s.isFile() ? "file" : "other", size: s.size };
      } catch {
        return null;
      }
    },

    async listDir(path): Promise<DirEntry[]> {
      const p = abs(path);
      const entries = await readdir(p, { withFileTypes: true });
      return Promise.all(
        entries.map(async (e): Promise<DirEntry> => {
          const kind = e.isDirectory() ? "dir" : e.isFile() ? "file" : "other";
          const size = kind === "file" ? await stat(resolve(p, e.name)).then((s) => s.size, () => null) : null;
          return { name: e.name, kind, size };
        }),
      );
    },

    async home() {
      return homedir();
    },
  };
}
