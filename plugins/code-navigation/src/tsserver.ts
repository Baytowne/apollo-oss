import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { randomBytes } from "node:crypto";
import { FrameReader } from "./framing.js";
import { OpenDocs, readDoc, ServerProcess, type Diagnostic, type Location, type Position, type Session, type SessionOptions } from "./session.js";

/** Extensions tsserver handles. */
export const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * The project's own TypeScript server: the nearest `node_modules/typescript/lib/tsserver.js` from `dir` upward. Never
 * installs anything; null when the project has no TypeScript installed.
 */
export function findTsserver(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    const candidate = join(d, "node_modules", "typescript", "lib", "tsserver.js");
    if (existsSync(candidate)) return candidate;
    if (dirname(d) === d) return null;
  }
}

function typescriptVersion(tsserverPath: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(tsserverPath), "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

interface TsPos {
  line: number;
  offset: number;
}
interface TsSpan {
  file: string;
  start: TsPos;
}
interface TsResponse {
  type: "response";
  request_seq: number;
  success: boolean;
  message?: string;
  body?: unknown;
}

const SEVERITY: Record<string, Diagnostic["severity"]> = { error: "error", warning: "warning", suggestion: "hint", message: "info" };

/**
 * tsserver (TypeScript's own language service protocol) for one workspace root. Runs with the Node that runs this
 * plugin, automatic type acquisition off (it would otherwise download @types packages), and per-request cancellation:
 * a cancelled call creates `<prefix><seq>`, which tsserver checks while it works.
 */
export class TsserverSession implements Session {
  readonly label: string;
  private proc: ServerProcess;
  private seq = 0;
  private docs = new OpenDocs();
  private readonly cancelPrefix = join(tmpdir(), `apollo-tscancel-${process.pid}-${randomBytes(4).toString("hex")}-`);
  private cancelFiles = new Set<string>();

  constructor(readonly tsserverPath: string, readonly root: string, private readonly opts: SessionOptions) {
    this.label = `tsserver ${typescriptVersion(tsserverPath)}`;
    const reader = new FrameReader((msg) => this.onMessage(msg));
    this.proc = new ServerProcess(
      process.execPath,
      [tsserverPath, "--disableAutomaticTypingAcquisition", "--suppressDiagnosticEvents", "--locale", "en", "--cancellationPipeName", `${this.cancelPrefix}*`],
      root,
      // The desktop runs plugins on its Electron binary; the child must run as plain Node too.
      { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      (chunk) => reader.push(chunk),
    );
  }

  get exited(): boolean {
    return this.proc.exited;
  }

  private onMessage(msg: unknown): void {
    const m = msg as Partial<TsResponse>;
    if (m.type !== "response" || typeof m.request_seq !== "number") return;
    this.clearCancel(m.request_seq);
    this.proc.settle(m.request_seq, m.success ? null : new Error(m.message ?? "tsserver request failed"), m.body);
  }

  private clearCancel(seq: number): void {
    const f = this.cancelPrefix + seq;
    if (this.cancelFiles.delete(f)) rmSync(f, { force: true });
  }

  /** Sends a command tsserver does not answer (open, close, exit). */
  private notify(command: string, args?: unknown): void {
    this.proc.write(`${JSON.stringify({ seq: ++this.seq, type: "request", command, arguments: args })}\n`);
  }

  private request(command: string, args: unknown, signal: AbortSignal): Promise<unknown> {
    const seq = ++this.seq;
    const reply = this.proc.wait(seq, this.opts.requestTimeoutMs, signal, () => {
      const f = this.cancelPrefix + seq;
      try {
        writeFileSync(f, "");
        this.cancelFiles.add(f);
      } catch {
        // Cancellation is best effort; the reply is dropped either way.
      }
    });
    this.proc.write(`${JSON.stringify({ seq, type: "request", command, arguments: args })}\n`);
    return reply;
  }

  /**
   * Brings every open document up to its disk content, then opens `file`. Content always travels as `fileContent`:
   * tsserver keeps an open (or reopened) file's previous text unless the client supplies new text (ScriptInfo.open only
   * reloads from `newText`), and its file watcher is too late for the request that follows. `open` with `fileContent`
   * on an already open file replaces its text.
   */
  private sync(file: string): void {
    for (const { file: f, doc } of this.docs.changed()) {
      if (doc === null) {
        this.notify("close", { file: f });
        this.docs.forget(f);
        continue;
      }
      this.notify("open", { file: f, fileContent: doc.text, projectRootPath: this.root });
      this.docs.touch(f, doc.digest);
    }
    if (this.docs.has(file)) return;
    const doc = readDoc(file);
    if (doc === null) throw new Error(`${file} does not exist on the core host`);
    this.notify("open", { file, fileContent: doc.text, projectRootPath: this.root });
    for (const old of this.docs.touch(file, doc.digest)) this.notify("close", { file: old });
  }

  private static loc(s: TsSpan): Location {
    // tsserver writes forward slashes on every platform.
    return { file: normalize(s.file), line: s.start.line, column: s.start.offset };
  }

  async definition(file: string, at: Position, signal: AbortSignal): Promise<Location[]> {
    this.sync(file);
    const body = (await this.request("definition", { file, line: at.line, offset: at.column }, signal)) as TsSpan[] | undefined;
    return (body ?? []).map(TsserverSession.loc);
  }

  async references(file: string, at: Position, includeDeclaration: boolean, signal: AbortSignal): Promise<Location[]> {
    this.sync(file);
    const body = (await this.request("references", { file, line: at.line, offset: at.column }, signal)) as { refs?: (TsSpan & { isDefinition?: boolean })[] } | undefined;
    return (body?.refs ?? []).filter((r) => includeDeclaration || !r.isDefinition).map(TsserverSession.loc);
  }

  async diagnostics(file: string, signal: AbortSignal): Promise<Diagnostic[]> {
    this.sync(file);
    type TsDiag = { start: TsPos; text: string; code?: number; category?: string };
    const all: Diagnostic[] = [];
    for (const command of ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"]) {
      const body = (await this.request(command, { file }, signal)) as TsDiag[] | undefined;
      for (const d of body ?? [])
        all.push({ file, line: d.start.line, column: d.start.offset, severity: SEVERITY[d.category ?? "error"] ?? "error", code: d.code === undefined ? undefined : `TS${d.code}`, message: d.text });
    }
    return all;
  }

  async close(): Promise<void> {
    this.notify("exit");
    this.proc.child.stdin.end();
    await this.proc.stop();
    for (const f of this.cancelFiles) rmSync(f, { force: true });
    this.cancelFiles.clear();
  }
}
