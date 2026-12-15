// Which device the owner is using, which machine this chat's tools run on, and which machine runs the core:
// three separate facts, each from its own evidence, never guessed from a browser's user agent.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, win32 } from "node:path";
import type { PathGuard, Runner, ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { ClientApp_v1, ClientInfo_v1, ClientOs_v1, Connection, ConnectedClient_v1, NewWorkTarget, Thread, ThreadId } from "@apollo/protocol";
import { isChatThread } from "./chat-surface.js";
import { isRecord } from "./guards.js";

/** Same cap as file downloads: one deliverable, not a folder or a disk image. */
// A copy on one machine, so the cap only stops a mistaken call from filling the disk: a 4K master is a normal deliverable.
export const MAX_SAVE_BYTES = 16 * 1024 ** 3;
const TOO_LARGE = "the file is larger than 16 GiB";
/** Long enough for the cap on a slow disk (about 20 MB/s). */
const SAVE_TIMEOUT_MS = 15 * 60_000;
const PROBE_TTL_MS = 10 * 60_000;
const PROBE_RETRY_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;
/** How long a turn waits for a first check; the system prompt has a 5 s budget. Later turns use the last good result. */
const CONTEXT_WAIT_MS = 3_500;
const KEEP_CLOSED = 50;
const APPS: readonly ClientApp_v1[] = ["desktop", "web", "ios", "cli"];
/** Native processes that read their own machine's OS and hostname: the desktop app and the terminal client. */
const NATIVE: readonly ClientApp_v1[] = ["desktop", "cli"];
const isNative = (app: ClientApp_v1 | undefined): boolean => !!app && NATIVE.includes(app);
const APP_LABEL: Partial<Record<ClientApp_v1, string>> = { desktop: "the desktop app", cli: "the terminal client" };
const OSES: readonly ClientOs_v1[] = ["windows", "macos", "linux", "ios"];

const coreOs = (): ClientOs_v1 | null => (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : null);
const OS_LABEL: Record<ClientOs_v1, string> = { windows: "Windows", macos: "macOS", linux: "Linux", ios: "iOS" };
/** Hostnames compare by their first label, case-insensitively: Windows reports WORKPC where DNS may say workpc.local. */
/** FOLDERID_Downloads: Shell Folders holds its expanded path, including a Downloads folder the owner moved. */
const DOWNLOADS_GUID = "{374DE290-123F-4565-9164-39C4925E467B}";
const SHELL_FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders";
/** The Downloads path in `reg query <Shell Folders> /v <guid>` output, or null. */
export function regDownloads(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).find((l) => l.includes(DOWNLOADS_GUID));
  const m = line?.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/);
  return m?.[1] && win32.isAbsolute(m[1]) ? m[1] : null;
}
export const sameHost = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.split(".")[0]!.toLowerCase() === b.split(".")[0]!.toLowerCase();

/** What a client says about itself at hello, kept only when well-formed. A client sending app "web" keeps only that: its OS or hostname claims are dropped. Any owner session may still claim to be the desktop app or the terminal client (an owner can already run commands), which is why the prompt says "reported by the app". */
export function clientInfo(raw: unknown): ClientInfo_v1 | null {
  if (!isRecord(raw) || !APPS.includes(raw.app as ClientApp_v1)) return null;
  const app = raw.app as ClientApp_v1;
  const info: ClientInfo_v1 = { app };
  if (isNative(app) && OSES.includes(raw.os as ClientOs_v1) && raw.os !== "ios") info.os = raw.os as ClientOs_v1;
  if (app === "ios") info.os = "ios";
  // Only a native process (the desktop app's main process, the terminal client) can read the machine's hostname; a page or a phone cannot.
  if (isNative(app) && typeof raw.hostname === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(raw.hostname)) info.hostname = raw.hostname;
  if (typeof raw.version === "string" && raw.version.length <= 64) info.version = raw.version;
  if (validTimeZone(raw.timeZone)) info.timeZone = raw.timeZone;
  return info;
}

/** An IANA zone the runtime knows; anything else is dropped rather than trusted into the prompt. */
export function validTimeZone(z: unknown): z is string {
  if (typeof z !== "string" || z.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(z)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; }
}

/**
 * The owner's local time for one new message, in the zone their client reported, else the core host's zone. It rides
 * on that message (stored, replayed unchanged), never in the system prompt, so it costs no cache prefix.
 */
export function ownerClock(at: Date, zone: string | null | undefined, from: string): string {
  const tz = validTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const src = validTimeZone(zone) ? from : "the core host's zone; the client reported none";
  const local = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
  return `Owner's local time when this message was sent: ${local} (${tz}, ${src}). Give times and dates in this zone; convert UTC timestamps from logs and tools.`;
}

/** Where new work defaults for one client session (`client/newWork`); the shape lives in the protocol. */
export type { NewWorkTarget };

export interface ClientRecord {
  id: string;
  info: ClientInfo_v1 | null;
  /** Direct loopback socket with no proxy headers: the client runs on the core host. */
  loopback: boolean;
  connectedAt: string;
  lastActiveAt: string | null;
  lastThreadId: ThreadId | null;
  connected: boolean;
}

/** One entry per WebSocket session, plus the session that last sent each thread a message. Process memory only. */
export class ClientRegistry {
  private sessions = new Map<string, ClientRecord>();
  private senders = new Map<ThreadId, string>();
  /** Set by the `DeviceContext` built on this registry, which holds the connections' probed identities. */
  private resolveNewWork: ((info: ClientInfo_v1 | null) => Promise<NewWorkTarget>) | null = null;
  constructor(private now: () => Date = () => new Date()) {}

  /** Called once by `DeviceContext`; rpc reaches it through the registry it already has. */
  useNewWork(resolve: (info: ClientInfo_v1 | null) => Promise<NewWorkTarget>): void {
    this.resolveNewWork = resolve;
  }

  /** The default connection for new work started from this session, from what it said at hello and nothing else. */
  async newWork(id: string): Promise<NewWorkTarget> {
    const info = this.sessions.get(id)?.info ?? null;
    if (!this.resolveNewWork) return { status: "unknown", app: info?.app ?? "unknown" };
    return this.resolveNewWork(info);
  }

  open(loopback: boolean): string {
    const id = randomUUID();
    this.sessions.set(id, { id, info: null, loopback, connectedAt: this.now().toISOString(), lastActiveAt: null, lastThreadId: null, connected: true });
    return id;
  }

  hello(id: string, raw: unknown): void {
    const s = this.sessions.get(id);
    if (s) s.info = clientInfo(raw);
  }

  /** Told of every owner interaction with a thread (alerts.ts arms the chat's completion alert for that device). */
  onInteraction: ((threadId: ThreadId, app: ClientApp_v1 | undefined) => void) | null = null;

  /** The owner answered a question or approval in `threadId` from this session; the device context is unchanged. */
  interacted(id: string, threadId: ThreadId): void {
    const s = this.sessions.get(id);
    if (s) this.onInteraction?.(threadId, s.info?.app);
  }

  /** The owner sent `threadId` a message (prompt, steer or queued) from this session. */
  activity(id: string, threadId: ThreadId): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.onInteraction?.(threadId, s.info?.app);
    s.lastActiveAt = this.now().toISOString();
    s.lastThreadId = threadId;
    this.senders.set(threadId, id);
  }

  close(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.connected = false;
    // A closed session stays only while it is some thread's last sender, and only the newest few of those.
    const referenced = new Set(this.senders.values());
    for (const r of [...this.sessions.values()]) if (!r.connected && !referenced.has(r.id)) this.sessions.delete(r.id);
    const kept = [...this.sessions.values()].filter((r) => !r.connected).sort((a, b) => (a.lastActiveAt ?? "").localeCompare(b.lastActiveAt ?? ""));
    for (const r of kept.slice(0, Math.max(0, kept.length - KEEP_CLOSED))) this.drop(r.id);
  }

  private drop(id: string): void {
    this.sessions.delete(id);
    for (const [t, s] of this.senders) if (s === id) this.senders.delete(t);
  }

  /** The session that last sent this thread a message, if Apollo still knows it. */
  senderOf(threadId: ThreadId): ClientRecord | null {
    const id = this.senders.get(threadId);
    const sender = id ? (this.sessions.get(id) ?? null) : null;
    // A desktop app (or terminal client) whose socket dropped and came back is the same client on the same machine:
    // without this, any reconnect during a long turn made the owner's device "unconfirmed" until their next message.
    const app = sender?.info?.app;
    const host = sender && !sender.connected && isNative(app) ? sender.info!.hostname : null;
    if (!host) return sender;
    return [...this.sessions.values()].findLast((r) => r.connected && r.loopback === sender!.loopback && r.info?.app === app && !!r.info?.hostname && sameHost(r.info.hostname, host)) ?? sender;
  }

  /** A plugin messaged this thread: no client sent it, so the last client one no longer confirms the viewer. */
  forget(threadId: ThreadId): void {
    this.senders.delete(threadId);
  }

  list(self?: string): ConnectedClient_v1[] {
    return [...this.sessions.values()].map((r) => ({
      sessionId: r.id,
      app: r.info?.app ?? "unknown",
      os: r.info?.os ?? null,
      hostname: r.info?.hostname ?? null,
      version: r.info?.version ?? null,
      loopback: r.loopback,
      connected: r.connected,
      connectedAt: r.connectedAt,
      lastActiveAt: r.lastActiveAt,
      lastThreadId: r.lastThreadId,
      ...(self === r.id ? { self: true } : {}),
    }));
  }

}

/** What Apollo learnt by running a command through a connection: its hostname, OS and Downloads folder. */
export interface HostFacts {
  hostname: string | null;
  os: ClientOs_v1 | null;
  downloads: string | null;
  /** Probe failure; the connection's identity is then unverified. */
  error: string | null;
  at: number;
}

export interface DeviceDeps {
  clients: ClientRegistry;
  connection(id: string): Connection | null;
  connections(): Connection[];
  runner(c: Connection): Runner;
  getThread(id: ThreadId): Thread | null;
  /** Vets local copies: Apollo's own credentials are never a deliverable. */
  guard?: PathGuard;
  /** Core host facts; defaults to this process's machine. Tests pass a fake. */
  coreHost?: { hostname: string; os: ClientOs_v1 | null; downloads: string };
  now?: () => number;
  /** How long a turn waits for a first probe; default CONTEXT_WAIT_MS. */
  contextWaitMs?: number;
}

/** What a turn uses from start to finish: the `<device_context>` block and whether save_to_device is offered. */
export interface DeviceTurn {
  prompt: string;
  saveOffered: boolean;
}

/** Where save_to_device writes for this thread: the execution machine's Downloads, when the owner's client is on it. */
export interface SaveTarget {
  connection: Connection;
  downloads: string;
  /** Why Apollo believes the owner's device is this machine. */
  evidence: string;
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const isPowerShell = (c: Connection) => c.kind === "ssh" && c.settings.shell === "powershell";

/** A file name to save as: no folders, nothing Windows refuses or silently rewrites. Null when unusable. */
export function safeFileName(name: string): string | null {
  const n = name.normalize("NFC").trim();
  if (!n || n.length > 200 || n === "." || n === "..") return null;
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(n) || /[. ]$/.test(n)) return null;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) return null;
  return n;
}

/** `name`, then `stem (1).ext` … `stem (99).ext`. */
export function candidateName(name: string, i: number): string {
  if (i === 0) return name;
  const ext = extname(name);
  return `${ext ? name.slice(0, -ext.length) : name} (${i})${ext}`;
}

export const SAVE_TO_DEVICE_TOOL: ToolDefinition = {
  name: "save_to_device",
  description:
    "Save one finished file the owner asked for into the Downloads folder of the device they are using right now. Offered only when Apollo has checked that their current client runs on this conversation's execution connection. Copies a file that already exists on this connection; never overwrites (an existing name gets \" (1)\", \" (2)\" …) and never writes anywhere but that Downloads folder. Use it for an intended deliverable, not for staging, backups or bulk copies.",
  tier: "write",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, description: "The file on this connection, absolute or relative to the project root." },
      name: { type: "string", minLength: 1, maxLength: 200, description: "File name to save as, without folders. Default: the source file's name." },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export class DeviceContext {
  private hosts = new Map<string, HostFacts>();
  private probing = new Map<string, Promise<HostFacts>>();
  private now: () => number;
  private core: { hostname: string; os: ClientOs_v1 | null; downloads: string };
  /** On Windows, the core's own Downloads from the registry (a moved folder), read once. */
  private coreReady: Promise<void>;

  constructor(private deps: DeviceDeps) {
    this.now = deps.now ?? Date.now;
    this.core = deps.coreHost ?? { hostname: hostname(), os: coreOs(), downloads: join(homedir(), "Downloads") };
    this.coreReady =
      deps.coreHost || process.platform !== "win32"
        ? Promise.resolve()
        : new Promise((done) =>
            execFile("reg", ["query", SHELL_FOLDERS, "/v", DOWNLOADS_GUID], { timeout: 3_000, windowsHide: true }, (_e, stdout) => {
              const d = regDownloads(String(stdout ?? ""));
              if (d) this.core.downloads = d;
              done();
            }),
          );
    deps.clients.useNewWork((info) => this.newWork(info));
  }

  /**
   * The connection new work from this client should default to. Only the desktop app and the terminal client report a hostname; it is matched
   * against each configured connection's hostname as a command run through it returned (the core's own for local),
   * first label, case-insensitive, and a known OS must agree too. Exactly one match is a default; none or several is
   * reported as such, never silently replaced by the core's machine. Probes are the same cached checks a turn uses.
   */
  async newWork(info: ClientInfo_v1 | null): Promise<NewWorkTarget> {
    if (!isNative(info?.app) || !info?.hostname) return { status: "unknown", app: info?.app ?? "unknown" };
    const hostname = info.hostname;
    const conns = this.deps.connections();
    const wait = new Promise<null>((r) => setTimeout(r, PROBE_TIMEOUT_MS + 2_000, null).unref?.());
    const facts = await Promise.all(
      conns.map((c) =>
        Promise.race([this.probe(c), wait]).then(
          (f): Pick<HostFacts, "hostname" | "os" | "error"> => f ?? { hostname: null, os: null, error: "the check is still running" },
          (e: Error) => ({ hostname: null, os: null, error: e.message.slice(0, 200) }),
        ),
      ),
    );
    const matches = conns.filter((c, i) => {
      const f = facts[i]!;
      return !f.error && sameHost(f.hostname, hostname) && !(info.os && f.os && info.os !== f.os);
    });
    if (matches.length === 1) return { status: "matched", hostname, connectionId: matches[0]!.id, connectionName: matches[0]!.name };
    if (matches.length > 1) return { status: "ambiguous", hostname, connections: matches.map((c) => ({ id: c.id, name: c.name })) };
    return {
      status: "unmatched",
      hostname,
      unverified: conns.flatMap((c, i) => (facts[i]!.error ? [{ id: c.id, name: c.name, error: facts[i]!.error! }] : [])),
    };
  }

  /**
   * Who the owner is, for this thread: the client that last messaged it or, walking up through subagent and vibe-worker
   * links only, the nearest ancestor such a client messaged. A fork is its own owner chat (its parent is only where it
   * was copied from), so the walk stops there. Null when no client has messaged that lineage: unconfirmed.
   */
  private viewer(thread: Thread): ClientRecord | null {
    let t: Thread | null = thread;
    for (let i = 0; t && i < 32; i++) {
      const sender = this.deps.clients.senderOf(t.id);
      if (sender) return sender;
      if (!t.parentThreadId || !(t.lineageKind === "subagent" || t.vibeWorker)) return null;
      t = this.deps.getThread(t.parentThreadId);
    }
    return null;
  }

  /**
   * Hostname, OS and Downloads of a connection, learnt by running a command through it (local: this process).
   * Expired good facts are returned at once while a refresh runs in the background, so a slow check never
   * turns a known machine into "unverified" for a turn.
   */
  async probe(c: Connection): Promise<HostFacts> {
    if (c.kind === "local") {
      await this.coreReady;
      return { hostname: this.core.hostname, os: this.core.os, downloads: this.core.downloads, error: null, at: this.now() };
    }
    const cached = this.hosts.get(c.id);
    if (cached && this.now() - cached.at < (cached.error ? PROBE_RETRY_MS : PROBE_TTL_MS)) return cached;
    let job = this.probing.get(c.id);
    if (!job) {
      job = this.runProbe(c).finally(() => this.probing.delete(c.id));
      this.probing.set(c.id, job);
    }
    return cached && !cached.error ? cached : job;
  }

  private async runProbe(c: Connection): Promise<HostFacts> {
    const at = this.now();
    let facts: HostFacts;
    try {
      // Shell Folders holds the expanded path of a moved Downloads folder (FOLDERID_Downloads).
      const command = isPowerShell(c)
        ? "$d = (Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -ErrorAction SilentlyContinue).'{374DE290-123F-4565-9164-39C4925E467B}'; if (-not $d) { $d = Join-Path $HOME 'Downloads' }; [Console]::Out.Write([System.Net.Dns]::GetHostName() + \"`n\" + $d + \"`nwindows\")"
        : `printf '%s\\n%s\\n%s' "$(hostname 2>/dev/null || uname -n)" "\${XDG_DOWNLOAD_DIR:-$HOME/Downloads}" "$(uname -s)"`;
      const r = await this.deps.runner(c).exec(command, { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 8192 });
      const [host, downloads, kernel] = r.stdout.replace(/\r/g, "").split("\n").map((s) => s.trim());
      if (r.exitCode !== 0 || !host) throw new Error(r.timedOut ? "timed out" : errorLine(r.stderr) || `exit ${r.exitCode}`);
      const os: ClientOs_v1 | null = kernel === "windows" ? "windows" : kernel === "Darwin" ? "macos" : kernel === "Linux" ? "linux" : null;
      facts = { hostname: host, os, downloads: downloads || null, error: null, at };
    } catch (e) {
      // A failed refresh keeps the last good facts (checked again after the retry interval, not the full TTL).
      const last = this.hosts.get(c.id);
      facts = last && !last.error ? { ...last, at: at - PROBE_TTL_MS + PROBE_RETRY_MS } : { hostname: null, os: null, downloads: null, error: (e as Error).message.slice(0, 200), at };
    }
    this.hosts.set(c.id, facts);
    return facts;
  }

  /**
   * Is the owner's current client on this thread's execution machine? Uses only facts already probed (`turn` probes
   * first). A turn decides this once (`turn`); `save` asks again at call time, so a client that left meanwhile is refused.
   */
  saveTarget(thread: Thread): SaveTarget | null {
    const c = this.deps.connection(thread.connectionId);
    if (!c) return null;
    const facts = c.kind === "local" ? { hostname: this.core.hostname, downloads: this.core.downloads, error: null } : this.hosts.get(c.id);
    if (!facts || facts.error || !facts.downloads) return null;
    const client = this.viewer(thread);
    if (!client?.connected) return null;
    const app = client.info?.app;
    if (isNative(app) && client.info?.hostname)
      // The app's own hostname decides, including over a loopback socket (an ssh tunnel from another machine).
      return sameHost(client.info.hostname, facts.hostname)
        ? { connection: c, downloads: facts.downloads, evidence: `${APP_LABEL[app!]} reports host ${client.info.hostname}, and ${c.kind === "local" ? "the core runs on" : "a command run through this connection returned"} ${facts.hostname}` }
        : null;
    // A direct loopback socket comes from the core's own machine; a local connection is that machine too.
    if (c.kind === "local" && client.loopback && app !== "ios")
      return { connection: c, downloads: facts.downloads, evidence: "the client is on a direct loopback socket to the core, and this connection is the core's own machine" };
    return null;
  }

  /** The owner's local-time line for a new message in this thread (see `ownerClock`). */
  clock(thread: Thread): string {
    const r = this.viewer(thread);
    const from = r?.info?.app === "ios" ? "from the iPhone app" : r?.info?.app === "desktop" ? "from the desktop app" : r?.info?.app === "cli" ? "from the terminal client" : "from the web app";
    return ownerClock(new Date(this.now()), r?.info?.timeZone, from);
  }

  /** The `<device_context>` block for this thread's system prompt. */
  async context(thread: Thread): Promise<string> {
    return (await this.turn(thread)).prompt;
  }

  /**
   * What one turn uses throughout: the `<device_context>` block and whether save_to_device is offered. Probes the
   * execution connection first. The block holds only facts that stay put from turn to turn (no times, no list of
   * other connected clients, no connection state), because it is part of the cached system prompt.
   */
  async turn(thread: Thread): Promise<DeviceTurn> {
    const c = this.deps.connection(thread.connectionId);
    // A slow first check does not hold up the turn: it keeps running and the next turn uses its result.
    const facts = c ? ((await Promise.race([this.probe(c), new Promise<null>((r) => setTimeout(r, this.deps.contextWaitMs ?? CONTEXT_WAIT_MS, null).unref?.())])) ?? (c.kind === "local" ? null : (this.hosts.get(c.id) ?? null))) : null;
    const client = this.viewer(thread);
    const confirmed = !!client;
    const lines: string[] = ["<device_context>"];

    lines.push(`Viewing device (the owner's client): ${describeClient(client)}`);

    const identity = !c
      ? ""
      : facts?.hostname
        ? `; host ${facts.hostname}${facts.os ? `, ${OS_LABEL[facts.os]}` : ""}, ${c.kind === "local" ? "the core's own machine" : "returned by a command run through it"}`
        : `; identity unverified: ${facts?.error ?? "the check is still running"}`;
    const kind = c ? (c.kind === "local" ? "local" : `${c.kind}${isPowerShell(c) ? ", PowerShell" : ""}`) : "";
    const contained = thread.contained_v1?.on === true;
    const chat = isChatThread(thread);
    lines.push(
      `Execution connection (where this conversation's shell, file and search tools run, for you and every agent you start): ${c ? `"${c.name}" (${kind}${identity})` : "unknown (the connection was deleted)"}. ${chat ? "No project (Chat mode)." : `Project root: ${thread.projectRoot ?? "none"}.`}`,
    );
    lines.push(`Core host (runs Apollo core; local Markdown links, file downloads and images are read from here): ${this.core.hostname}${this.core.os ? ` (${OS_LABEL[this.core.os]})` : ""}.`);

    // A contained chat is told about no other connection and no way to move: it stays on its own (contained.ts).
    // A Chat-mode chat runs on the core's own computer in its chat folder and is not offered `workspace`, though non-contained ones can still use other connections per call.
    // A task child hears only of the connections its brief named (task_v1.connections), the ones its tools offer.
    const elsewhere = contained ? [] : this.deps.connections().filter((o) => o.id !== c?.id && (!thread.task_v1 || (thread.task_v1.connections ?? []).includes(o.name))).map((o) => `"${o.name}" (${o.kind === "local" ? "local" : `${o.kind}${isPowerShell(o) ? ", PowerShell" : ""}`})`);
    lines.push(
      contained
        ? "Running commands: this chat is contained, so your tools execute only on the execution connection; no call can name another connection and the chat cannot move."
        : chat
          ? elsewhere.length
            ? `Running commands: this Chat-mode chat runs on the core's own computer in its chat folder, and cannot move to another connection or project. Other connections (${elsewhere.join(", ")}) can still be used per call: pass that connection's name as \`connection\` to read_file, write_file, edit_file, list_dir, glob, grep, view_image, bash, command_start or command_artifact, and that one call runs there with that machine's paths and shell (no project root applies, so give absolute paths). Prefer this to ssh.`
            : "Running commands: this Chat-mode chat runs on the core's own computer in its chat folder, and cannot move to another connection or project."
          : elsewhere.length
            ? `Running commands: your tools execute on the execution connection by default. When work is on another of the owner's connections (${elsewhere.join(", ")}), do it there yourself: pass that connection's name as \`connection\` to read_file, write_file, edit_file, list_dir, glob, grep, view_image, bash, command_start or command_artifact, and that one call runs there with that machine's paths and shell (no project root applies, so give absolute paths). Prefer this to ssh. To move this chat itself (its execution connection and project root) because most of the work lives elsewhere, call \`workspace\` with the connection name and project folder: it applies to your later tool calls, every later turn and new subagents, and you say so in your reply. The chat's connection is a working choice, not a rule: use whichever is the better place to work.`
            : "Running commands: your tools execute on the execution connection, so run commands there directly. To move this chat itself (its execution connection and project root) because most of the work lives elsewhere, call `workspace` with the connection name and project folder: it applies to your later tool calls, every later turn and new subagents, and you say so in your reply. The chat's connection is a working choice, not a rule: use whichever is the better place to work.",
    );

    const target = this.saveTarget(thread);
    // Only a known contrary device is a mismatch: a browser or an older client may well be on this machine.
    const where = !confirmed || target || !facts?.hostname ? null : client.info?.app === "ios" ? "the iPhone app" : isNative(client.info?.app) && client.info!.hostname && !sameHost(client.info!.hostname, facts.hostname) ? `${APP_LABEL[client.info!.app]} on ${client.info!.hostname}` : null;
    if (where) lines.push(`Device mismatch: the owner is using ${where}, but this conversation's tools run on ${facts!.hostname}. Tell the owner when it affects where a result ends up; do not move their chat or paths.`);

    if (target) {
      lines.push(
        `Deliverables: the owner's device is this execution machine (${target.evidence}). When the task asks for a file on their device, finish it, then call save_to_device: it copies it into ${target.downloads}, never overwriting. Do not write into Downloads with other tools.`,
      );
    } else if (c?.kind === "local") {
      lines.push(
        "Deliverables: save_to_device is not offered, because Apollo has not confirmed that the owner's current client runs on this machine. Write the file here and link it by absolute path in your reply; the owner's client downloads it from the core through its own authenticated download (desktop and browser through their Save dialog or downloads, iPhone through its share sheet). Never claim it is already on their device.",
      );
    } else {
      lines.push(
        `Deliverables: files you write stay on "${c?.name ?? "the execution connection"}", not on the core host, so a local link in your reply cannot download them; save_to_device is not offered because Apollo has not confirmed that the owner's current client runs on this machine. Give the path on that machine. If the owner needs the file elsewhere, say so; do not copy private files between machines unless they ask for that file.`,
      );
    }
    lines.push("A browser's user agent is not evidence of its machine or of filesystem access: a browser can only download files it is offered.");
    lines.push("</device_context>");
    return { prompt: lines.join("\n"), saveOffered: !!target };
  }

  /** save_to_device: one existing file on the execution connection into its Downloads, never overwriting. */
  async save(thread: Thread, input: unknown): Promise<ToolResult> {
    if (!isRecord(input) || Object.keys(input).some((k) => k !== "path" && k !== "name")) return fail("input must be {path, name?}");
    if (typeof input.path !== "string" || !input.path.trim() || input.path.includes("\0")) return fail("path must be a non-empty string");
    if (input.name !== undefined && typeof input.name !== "string") return fail("name must be a string");
    const target = this.saveTarget(thread);
    if (!target) return fail("save_to_device is unavailable: Apollo has not confirmed that the owner's current client runs on this conversation's execution machine. Link the file or give its path instead.");
    const name = safeFileName((input.name as string | undefined) ?? input.path.split(/[\\/]/).pop() ?? "");
    if (!name) return fail("name must be a plain file name without folders or characters Windows refuses (\\ / : * ? \" < > |); pass name explicitly");
    const c = target.connection;
    try {
      const saved = c.kind === "local" ? await this.saveLocal(thread, input.path, target.downloads, name) : await this.saveRemote(c, thread, input.path, target.downloads, name);
      return { output: `Saved ${saved.path} (${saved.size} bytes) on ${c.name}. The source is unchanged.`, locations: [saved.path] };
    } catch (e) {
      return fail(`Not saved: ${(e as Error).message}`);
    }
  }

  private async saveLocal(thread: Thread, path: string, downloads: string, name: string): Promise<{ path: string; size: number }> {
    const src = isAbsolute(path) ? path : resolve(thread.projectRoot ?? homedir(), path);
    await this.deps.guard?.checkRead(src);
    // Vet and copy the file actually opened, so a path swapped for a link to a credential after the check is refused.
    const from = await open(src, "r");
    try {
      await this.deps.guard?.checkOpened(from, src);
      const info = await from.stat();
      if (!info.isFile()) throw new Error(`${src} is not a file`);
      if (info.size > MAX_SAVE_BYTES) throw new Error(TOO_LARGE);
      const dir = resolve(downloads);
      await mkdir(dir, { recursive: true });
      for (let i = 0; i < 100; i++) {
        const leaf = candidateName(name, i);
        const dest = join(dir, leaf);
        if (dirname(dest) !== dir || basename(dest) !== leaf) throw new Error("refused a name outside Downloads");
        let to: FileHandle;
        try {
          // "wx" creates exclusively: an existing file or link of that name is never opened, let alone replaced.
          to = await open(dest, "wx");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw e;
        }
        try {
          return { path: dest, size: await copyHandle(from, to) };
        } catch (e) {
          await to.close().catch(() => undefined);
          await unlink(dest).catch(() => undefined);
          throw e;
        } finally {
          await to.close().catch(() => undefined);
        }
      }
      throw new Error(`${name} and 99 numbered copies already exist in ${dir}`);
    } finally {
      await from.close().catch(() => undefined);
    }
  }

  private async saveRemote(c: Connection, thread: Thread, path: string, downloads: string, name: string): Promise<{ path: string; size: number }> {
    const command = isPowerShell(c)
      ? [
          `$ErrorActionPreference = 'Stop'; $item = Get-Item -LiteralPath ${psq(path)} -Force; $dir = ${psq(downloads)}; $name = ${psq(name)}`,
          "if ($item.PSIsContainer) { throw \"$($item.FullName) is not a file\" }",
          `if ($item.Length -gt ${MAX_SAVE_BYTES}) { throw '${TOO_LARGE}' }`,
          "[void][IO.Directory]::CreateDirectory($dir); $stem = [IO.Path]::GetFileNameWithoutExtension($name); $ext = [IO.Path]::GetExtension($name); $done = $null",
          // File.Copy(..., overwrite: false) fails when the destination exists, so a file that appears meanwhile is never replaced.
          // Only "already exists" (ERROR_FILE_EXISTS 80, ERROR_ALREADY_EXISTS 183) moves on to the next name; any other failure removes what it wrote and stops.
          "for ($i = 0; $i -lt 100 -and -not $done; $i++) { $n = if ($i -eq 0) { $name } else { \"$stem ($i)$ext\" }; $dst = [IO.Path]::Combine($dir, $n); if ([IO.File]::Exists($dst) -or [IO.Directory]::Exists($dst)) { continue }; try { [IO.File]::Copy($item.FullName, $dst, $false); $done = $dst } catch [IO.IOException] { $h = $_.Exception.HResult -band 0xFFFF; if ($h -ne 80 -and $h -ne 183) { Remove-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue; throw } } }",
          "if (-not $done) { throw \"$name and 99 numbered copies already exist in $dir\" }; [Console]::Out.Write(\"$done`n$($item.Length)\")",
        ].join("; ")
      : [
          `src=${shq(path)}; dir=${shq(downloads)}; name=${shq(name)}`,
          '[ -f "$src" ] || { echo "$src is not a file" >&2; exit 2; }',
          '[ -r "$src" ] || { echo "$src is not readable" >&2; exit 2; }',
          `size=$(wc -c < "$src" | tr -d ' '); [ "$size" -le ${MAX_SAVE_BYTES} ] || { echo "${TOO_LARGE}" >&2; exit 2; }`,
          'mkdir -p -- "$dir" || exit 3',
          'case "$name" in ?*.*) stem="${name%.*}"; ext=".${name##*.}";; *) stem="$name"; ext="";; esac',
          // noclobber: the empty file is created with O_EXCL, so an existing file is never replaced. A copy that fails
          // after that removes its partial file and stops, rather than moving on to the next name.
          'i=0; while [ $i -lt 100 ]; do if [ $i -eq 0 ]; then n="$name"; else n="$stem ($i)$ext"; fi; dst="$dir/$n"; if ( set -C; : > "$dst" ) 2>/dev/null; then if cat -- "$src" >> "$dst"; then printf "%s\\n%s" "$dst" "$size"; exit 0; fi; rm -f -- "$dst"; echo "could not copy $src to $dst" >&2; exit 3; fi; [ -e "$dst" ] || [ -L "$dst" ] || { echo "cannot write $dst" >&2; exit 3; }; i=$((i+1)); done',
          'echo "$name and 99 numbered copies already exist in $dir" >&2; exit 4',
        ].join("\n");
    const r = await this.deps.runner(c).exec(command, { cwd: thread.projectRoot ?? undefined, timeoutMs: SAVE_TIMEOUT_MS, maxOutputBytes: 16_384 });
    const [dest, size] = r.stdout.replace(/\r/g, "").trim().split("\n");
    if (r.exitCode !== 0 || !dest) throw new Error(errorLine(r.stderr) || (r.timedOut ? "timed out" : `exit ${r.exitCode}`));
    return { path: dest.trim(), size: Number(size) || 0 };
  }
}

const fail = (output: string): ToolResult => ({ output, isError: true });

/** The last meaningful stderr line; PowerShell over ssh wraps errors and progress in CLIXML. */
export function errorLine(stderr: string): string {
  const clixml = [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1]!.replace(/_x000D__x000A_/g, " ").trim()).filter(Boolean);
  if (clixml.length) return clixml.join(" ").slice(0, 400);
  const plain = stderr.replace(/<Objs[\s\S]*?<\/Objs>/g, "").replace(/#< CLIXML/g, "").replace(/\r/g, "");
  return plain.split("\n").map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 400) ?? "";
}

/** The viewing client in stable terms: what it is and where, never when or whether it is connected right now. */
function describeClient(r: ClientRecord | null): string {
  if (!r)
    return "unconfirmed: no client has sent this conversation a message since the core started (its latest message may have come from a plugin). Do not assume which device or filesystem the owner has.";
  const app = r.info?.app;
  const what =
    app === "desktop"
      ? `Apollo desktop app${r.info?.os ? ` on ${OS_LABEL[r.info.os]}` : ""}${r.info?.hostname ? `, host ${r.info.hostname} (reported by the app)` : ""}`
      : app === "cli"
        ? `Apollo terminal client${r.info?.os ? ` on ${OS_LABEL[r.info.os]}` : ""}${r.info?.hostname ? `, host ${r.info.hostname} (reported by the client)` : ""}`
      : app === "ios"
        ? "native iPhone app (no filesystem your tools can reach)"
        : app === "web"
          ? "web app in a browser (machine unknown)"
          : "a client that did not say what it is (machine unknown)";
  return `${what}${r.loopback ? ", on a direct loopback socket to the core" : ""}. It sent this conversation's latest owner message.`;
}

/** Copies all of `from` into `to`, up to the save cap; returns the bytes written. */
async function copyHandle(from: FileHandle, to: FileHandle): Promise<number> {
  const buf = Buffer.allocUnsafe(1 << 20);
  let pos = 0;
  for (;;) {
    const { bytesRead } = await from.read(buf, 0, buf.length, pos);
    if (!bytesRead) return pos;
    pos += bytesRead;
    if (pos > MAX_SAVE_BYTES) throw new Error(TOO_LARGE);
    await to.write(buf, 0, bytesRead);
  }
}
