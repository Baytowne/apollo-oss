import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** 1-based line and column (UTF-16 code units, as JavaScript strings index). */
export interface Position {
  line: number;
  column: number;
}

/** A file position on the core host (local path), 1-based. */
export interface Location extends Position {
  file: string;
}

export interface Diagnostic extends Location {
  severity: "error" | "warning" | "info" | "hint";
  code?: string | number;
  message: string;
}

/** One running language server for one workspace root. */
export interface Session {
  /** e.g. "tsserver 5.9.2" or "typescript-language-server 4.3.3". */
  readonly label: string;
  readonly root: string;
  readonly exited: boolean;
  definition(file: string, at: Position, signal: AbortSignal): Promise<Location[]>;
  references(file: string, at: Position, includeDeclaration: boolean, signal: AbortSignal): Promise<Location[]>;
  diagnostics(file: string, signal: AbortSignal): Promise<Diagnostic[]>;
  /** Asks the server to exit, then kills it after a grace period. */
  close(): Promise<void>;
}

export interface SessionOptions {
  requestTimeoutMs: number;
}

const STDERR_TAIL = 4096;
const EXIT_GRACE_MS = 2000;
/** Open documents a session keeps synchronised; the least recently used beyond this is closed. */
export const MAX_OPEN = 40;

/** Every language server process this plugin started; killed if the plugin process exits. */
const live = new Set<ChildProcessWithoutNullStreams>();
process.on("exit", () => {
  for (const child of live) child.kill();
});

export class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

interface Waiter {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
  done(): void;
}

/**
 * A child process speaking framed JSON on stdio, with request bookkeeping: each request is bounded by a timeout, can be
 * cancelled by its tool call's signal, and fails at once if the server exits.
 */
export class ServerProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private stderr = "";
  private waiters = new Map<number, Waiter>();
  exited = false;
  /** Set when the process failed to start or exited, for error messages. */
  failure: string | null = null;
  private ended!: () => void;
  /** Settles once the process has exited or failed to start. */
  readonly gone = new Promise<void>((resolve) => (this.ended = resolve));

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onStdout: (chunk: Buffer) => void) {
    this.child = spawn(command, args, { cwd, env, windowsHide: true });
    live.add(this.child);
    this.child.stdout.on("data", onStdout);
    this.child.stderr.on("data", (c: Buffer) => {
      this.stderr = (this.stderr + c.toString("utf8")).slice(-STDERR_TAIL);
    });
    // A closed pipe (server gone) surfaces through "exit"/"error", not as an uncaught EPIPE.
    this.child.stdin.on("error", () => {});
    this.child.on("error", (e: NodeJS.ErrnoException) => {
      this.end(e.code === "ENOENT" ? `language server command not found: ${command}` : `language server failed to start: ${e.message}`);
    });
    this.child.on("exit", (code, signal) => {
      this.end(`language server exited (${signal ?? `code ${code}`})${this.stderr.trim() ? `: ${this.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`);
    });
  }

  private end(why: string): void {
    if (this.exited) return;
    this.exited = true;
    this.failure = why;
    live.delete(this.child);
    this.ended();
    for (const w of this.waiters.values()) {
      w.done();
      w.reject(new Error(why));
    }
    this.waiters.clear();
  }

  write(text: string): void {
    if (!this.exited) this.child.stdin.write(text);
  }

  /** Waits for the reply to request `id`; `onCancel` tells the server the caller stopped waiting. */
  wait(id: number, timeoutMs: number, signal: AbortSignal, onCancel: () => void): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error(this.failure ?? "language server exited"));
    if (signal.aborted) {
      onCancel();
      return Promise.reject(new Cancelled());
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiters.get(id)?.done();
        this.waiters.delete(id);
        onCancel();
        reject(new Cancelled());
      };
      const timer = setTimeout(() => {
        this.waiters.get(id)?.done();
        this.waiters.delete(id);
        onCancel();
        reject(new Error(`language server did not answer within ${Math.round(timeoutMs / 1000)} s (a large project may still be loading; try again)`));
      }, timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.set(id, { resolve, reject, timer, done: () => (clearTimeout(timer), signal.removeEventListener("abort", onAbort)) });
    });
  }

  settle(id: number, error: Error | null, value?: unknown): void {
    const w = this.waiters.get(id);
    if (!w) return; // Already cancelled or timed out: a late reply is dropped.
    this.waiters.delete(id);
    w.done();
    if (error) w.reject(error);
    else w.resolve(value);
  }

  /** Kills the process if it has not exited after the grace period. */
  async stop(): Promise<void> {
    if (this.exited) return;
    const timer = setTimeout(() => this.child.kill("SIGKILL"), EXIT_GRACE_MS);
    await this.gone;
    clearTimeout(timer);
  }
}

/** A file's current disk content and its SHA-256: the digest changes with any edit, even one that keeps size and mtime. */
export interface DiskDoc {
  text: string;
  digest: string;
}

export function readDoc(file: string): DiskDoc | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return null;
  }
  return { text: bytes.toString("utf8"), digest: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * Open documents with the digest of the content last sent to the server, most recently used last. Every call re-reads
 * all of them, so a file this session opened never answers from content older than the disk.
 */
export class OpenDocs {
  private docs = new Map<string, string>();

  /** Files whose disk content differs from what was last sent (deleted ones included, doc null). */
  changed(): { file: string; doc: DiskDoc | null }[] {
    return [...this.docs].flatMap(([file, digest]): { file: string; doc: DiskDoc | null }[] => {
      const doc = readDoc(file);
      return doc?.digest === digest ? [] : [{ file, doc }];
    });
  }

  has(file: string): boolean {
    return this.docs.has(file);
  }

  /** Records `file` as open with content `digest`, most recently used; returns the documents to close to stay within MAX_OPEN. */
  touch(file: string, digest: string): string[] {
    this.docs.delete(file);
    this.docs.set(file, digest);
    const evict: string[] = [];
    for (const f of this.docs.keys()) {
      if (this.docs.size - evict.length <= MAX_OPEN) break;
      if (f !== file) evict.push(f);
    }
    for (const f of evict) this.docs.delete(f);
    return evict;
  }

  forget(file: string): void {
    this.docs.delete(file);
  }
}
