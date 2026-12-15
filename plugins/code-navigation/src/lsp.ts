import { basename, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { frame, FrameReader } from "./framing.js";
import { Cancelled, OpenDocs, readDoc, ServerProcess, type Diagnostic, type Location, type Position, type Session, type SessionOptions } from "./session.js";

/** An owner-configured standard language server (settings `servers.<name>`). Apollo never installs it. */
export interface LspServerConfig {
  /** Program and arguments, e.g. ["typescript-language-server", "--stdio"]. */
  command: string[];
  /** File extensions it serves, e.g. [".ts", ".tsx"]. */
  extensions: string[];
  languageId?: string;
  initializationOptions?: unknown;
}

export interface LspOptions extends SessionOptions {
  /** How long to wait for a push-model server to publish diagnostics after a document is opened or changed. */
  diagnosticsWaitMs: number;
}

const LANGUAGE_IDS: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
};

interface LspPos { line: number; character: number }
interface LspRange { start: LspPos }
interface LspLocation { uri: string; range: LspRange }
interface LspLink { targetUri: string; targetSelectionRange?: LspRange; targetRange: LspRange }
interface LspDiag { range: LspRange; severity?: number; code?: string | number; message: string }
interface Published { version?: number; items: LspDiag[]; count: number }

const SEVERITY: Diagnostic["severity"][] = ["error", "error", "warning", "info", "hint"];
const SHUTDOWN_WAIT_MS = 2000;

const uri = (file: string) => pathToFileURL(file).href;
const fromUri = (u: string): string | null => {
  try {
    return u.startsWith("file:") ? fileURLToPath(u) : null;
  } catch {
    return null;
  }
};

/** A standard Language Server Protocol server over stdio for one workspace root. */
export class LspSession implements Session {
  label: string;
  private proc: ServerProcess;
  private nextId = 0;
  private caps: Record<string, unknown> = {};
  private docs = new OpenDocs();
  private versions = new Map<string, number>();
  private published = new Map<string, Published>();
  /** Publish count per document when we last sent it, to tell a fresh publish from an old one. */
  private sentAt = new Map<string, number>();
  private publishWaiters = new Map<string, Set<() => void>>();

  private constructor(name: string, private readonly config: LspServerConfig, readonly root: string, private readonly opts: LspOptions) {
    this.label = name;
    const reader = new FrameReader((msg) => this.onMessage(msg as Record<string, unknown>));
    const [command, ...args] = config.command;
    this.proc = new ServerProcess(command, args, root, process.env, (chunk) => reader.push(chunk));
  }

  /** Starts the server and completes the initialize handshake. */
  static async start(name: string, config: LspServerConfig, root: string, opts: LspOptions, signal: AbortSignal): Promise<LspSession> {
    if (!config.command.length || !config.command[0]) throw new Error(`servers.${name}.command is empty`);
    const s = new LspSession(name, config, root, opts);
    try {
      const init = (await s.request(
        "initialize",
        {
          processId: process.pid,
          clientInfo: { name: "apollo-code-navigation" },
          rootUri: uri(root),
          rootPath: root,
          workspaceFolders: [{ uri: uri(root), name: basename(root) }],
          capabilities: {
            textDocument: { synchronization: { didSave: false }, definition: { linkSupport: true }, references: {}, publishDiagnostics: { versionSupport: true }, diagnostic: {} },
            workspace: { workspaceFolders: true, configuration: true },
          },
          initializationOptions: config.initializationOptions,
        },
        signal,
      )) as { capabilities?: Record<string, unknown>; serverInfo?: { name?: string; version?: string } } | null;
      s.caps = init?.capabilities ?? {};
      if (init?.serverInfo?.name) s.label = `${init.serverInfo.name}${init.serverInfo.version ? ` ${init.serverInfo.version}` : ""}`;
      s.notify("initialized", {});
      return s;
    } catch (e) {
      s.proc.child.kill();
      throw e;
    }
  }

  get exited(): boolean {
    return this.proc.exited;
  }

  private onMessage(m: Record<string, unknown>): void {
    const id = m.id;
    if (typeof m.method === "string") {
      if (id !== undefined) this.answerServer(id, m.method, m.params);
      else if (m.method === "textDocument/publishDiagnostics") this.onPublish(m.params as { uri: string; version?: number; diagnostics: LspDiag[] });
      return;
    }
    if (typeof id !== "number") return;
    const err = m.error as { message?: string } | undefined;
    this.proc.settle(id, err ? new Error(err.message ?? "language server request failed") : null, m.result);
  }

  /** Requests from the server: answered minimally so it never blocks waiting for a client feature we lack. */
  private answerServer(id: unknown, method: string, params: unknown): void {
    let result: unknown = null;
    if (method === "workspace/configuration") result = ((params as { items?: unknown[] })?.items ?? []).map(() => null);
    else if (method === "workspace/workspaceFolders") result = [{ uri: uri(this.root), name: basename(this.root) }];
    this.proc.write(frame({ jsonrpc: "2.0", id, result }));
  }

  private onPublish(p: { uri: string; version?: number; diagnostics: LspDiag[] }): void {
    const prev = this.published.get(p.uri);
    this.published.set(p.uri, { version: p.version, items: p.diagnostics ?? [], count: (prev?.count ?? 0) + 1 });
    for (const wake of this.publishWaiters.get(p.uri) ?? []) wake();
  }

  private notify(method: string, params: unknown): void {
    this.proc.write(frame({ jsonrpc: "2.0", method, params }));
  }

  private request(method: string, params: unknown, signal: AbortSignal, timeoutMs = this.opts.requestTimeoutMs): Promise<unknown> {
    const id = ++this.nextId;
    const reply = this.proc.wait(id, timeoutMs, signal, () => this.notify("$/cancelRequest", { id }));
    this.proc.write(frame({ jsonrpc: "2.0", id, method, params }));
    return reply;
  }

  private send(file: string, text: string, kind: "open" | "change"): void {
    const u = uri(file);
    const version = (this.versions.get(u) ?? 0) + 1;
    this.versions.set(u, version);
    this.sentAt.set(u, this.published.get(u)?.count ?? 0);
    if (kind === "open") {
      const languageId = this.config.languageId ?? LANGUAGE_IDS[extname(file).toLowerCase()] ?? "plaintext";
      this.notify("textDocument/didOpen", { textDocument: { uri: u, languageId, version, text } });
    } else this.notify("textDocument/didChange", { textDocument: { uri: u, version }, contentChanges: [{ text }] });
  }

  /** Brings every open document up to its disk content (full-text didChange), then opens `file`. */
  private sync(file: string): void {
    for (const { file: f, doc } of this.docs.changed()) {
      if (doc === null) {
        this.notify("textDocument/didClose", { textDocument: { uri: uri(f) } });
        this.docs.forget(f);
        continue;
      }
      this.send(f, doc.text, "change");
      this.docs.touch(f, doc.digest);
    }
    if (this.docs.has(file)) return;
    const doc = readDoc(file);
    if (doc === null) throw new Error(`${file} does not exist on the core host`);
    this.send(file, doc.text, "open");
    for (const old of this.docs.touch(file, doc.digest)) this.notify("textDocument/didClose", { textDocument: { uri: uri(old) } });
  }

  private static pos(at: Position): LspPos {
    return { line: at.line - 1, character: at.column - 1 };
  }

  private static locations(result: unknown): Location[] {
    const list = (Array.isArray(result) ? result : result ? [result] : []) as (LspLocation | LspLink)[];
    return list.flatMap((l): Location[] => {
      const target = "targetUri" in l ? { u: l.targetUri, r: l.targetSelectionRange ?? l.targetRange } : { u: l.uri, r: l.range };
      const file = fromUri(target.u);
      return file ? [{ file, line: target.r.start.line + 1, column: target.r.start.character + 1 }] : [];
    });
  }

  async definition(file: string, at: Position, signal: AbortSignal): Promise<Location[]> {
    if (!this.caps.definitionProvider) throw new Error(`${this.label} does not provide definitions`);
    this.sync(file);
    return LspSession.locations(await this.request("textDocument/definition", { textDocument: { uri: uri(file) }, position: LspSession.pos(at) }, signal));
  }

  async references(file: string, at: Position, includeDeclaration: boolean, signal: AbortSignal): Promise<Location[]> {
    if (!this.caps.referencesProvider) throw new Error(`${this.label} does not provide references`);
    this.sync(file);
    return LspSession.locations(
      await this.request("textDocument/references", { textDocument: { uri: uri(file) }, position: LspSession.pos(at), context: { includeDeclaration } }, signal),
    );
  }

  async diagnostics(file: string, signal: AbortSignal): Promise<Diagnostic[]> {
    this.sync(file);
    const u = uri(file);
    let items: LspDiag[];
    if (this.caps.diagnosticProvider) {
      // Pull model (LSP 3.17): the answer is current by construction.
      const r = (await this.request("textDocument/diagnostic", { textDocument: { uri: u } }, signal)) as { items?: LspDiag[] } | null;
      items = r?.items ?? [];
    } else items = await this.awaitPublish(u, signal);
    return items.map((d) => ({
      file,
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      severity: SEVERITY[d.severity ?? 1] ?? "error",
      code: d.code,
      message: d.message,
    }));
  }

  /** Push model: waits for a publish newer than the document version we last sent; never reports "clean" without one. */
  private awaitPublish(u: string, signal: AbortSignal): Promise<LspDiag[]> {
    const fresh = () => {
      const p = this.published.get(u);
      if (!p) return null;
      const version = this.versions.get(u) ?? 0;
      return (p.version !== undefined ? p.version >= version : p.count > (this.sentAt.get(u) ?? 0)) ? p.items : null;
    };
    const now = fresh();
    if (now) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      const waiters = this.publishWaiters.get(u) ?? new Set<() => void>();
      this.publishWaiters.set(u, waiters);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        waiters.delete(wake);
        fn();
      };
      const wake = () => {
        const items = fresh();
        if (items) finish(() => resolve(items));
      };
      const onAbort = () => finish(() => reject(new Cancelled()));
      const timer = setTimeout(
        () => finish(() => reject(new Error(`${this.label} published no diagnostics within ${Math.round(this.opts.diagnosticsWaitMs / 1000)} s; result unknown, not clean`))),
        this.opts.diagnosticsWaitMs,
      );
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(wake);
    });
  }

  async close(): Promise<void> {
    if (!this.proc.exited) {
      await this.request("shutdown", null, AbortSignal.timeout(SHUTDOWN_WAIT_MS), SHUTDOWN_WAIT_MS).catch(() => {});
      this.notify("exit", null);
      this.proc.child.stdin.end();
    }
    await this.proc.stop();
  }
}
