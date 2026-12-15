import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import * as pty from "node-pty";

const HOST = /^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/;
const USER = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const LIMIT = 1024 * 1024;
const IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 8;

interface Connection {
  id: string;
  kind: string;
  name: string;
  settings: Record<string, unknown>;
}
interface Session {
  pty: pty.IPty;
  connectionId: string;
  cursor: number;
  bytes: number;
  events: { cursor: number; data: string }[];
  touched: number;
  exited: boolean;
  exitCode: number | null;
}

function dimension(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`dimension must be ${min}–${max}`);
  return value;
}
function cleanCwd(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error("invalid terminal cwd");
  return value;
}

export function connectionCommand(c: Connection, cwd: string | null = null): { file: string; args: string[] } {
  if (c.kind === "local") return process.platform === "win32"
    ? { file: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe", args: [] }
    : { file: process.env.SHELL || "/bin/zsh", args: ["-l"] };
  if (c.kind !== "ssh") throw new Error("unsupported terminal connection");
  const { host, user, port, identityFile, shell } = c.settings;
  if (typeof host !== "string" || host.length > 253 || !HOST.test(host) || typeof user !== "string" || user.length > 64 || !USER.test(user))
    throw new Error("invalid SSH connection");
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-tt"];
  if (port !== undefined && port !== null && port !== "") {
    const n = typeof port === "string" && /^\d+$/.test(port) ? Number(port) : port;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 65535) throw new Error("invalid SSH port");
    args.push("-p", String(n));
  }
  if (identityFile !== undefined && identityFile !== null && identityFile !== "") {
    if (typeof identityFile !== "string" || !isAbsolute(identityFile)) throw new Error("invalid identity file");
    args.push("-i", identityFile);
  }
  if (shell !== undefined && shell !== "sh" && shell !== "powershell") throw new Error("invalid remote shell");
  args.push(`${user}@${host}`);
  if (shell === "powershell") {
    args.push(cwd ? `powershell -NoLogo -NoExit -Command "Set-Location -LiteralPath '${cwd.replace(/'/g, "''")}'"` : "powershell -NoLogo");
  } else if (cwd) {
    args.push(`cd -- '${cwd.replace(/'/g, "'\\''")}' 2>/dev/null; exec "\${SHELL:-/bin/sh}" -l`);
  }
  return { file: "ssh", args };
}

export class TerminalSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly timer = setInterval(() => this.sweep(), 60_000).unref();

  open(connection: Connection, cols: unknown, rows: unknown, rawCwd?: unknown) {
    this.sweep();
    if (this.sessions.size >= MAX_SESSIONS) throw new Error("too many terminal sessions");
    const width = dimension(cols, 20, 400), height = dimension(rows, 5, 200);
    const cwd = cleanCwd(rawCwd);
    const { file, args } = connectionCommand(connection, cwd);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
      value !== undefined && ["HOME", "USER", "PATH", "LANG", "LC_ALL", "SSH_AUTH_SOCK", "SYSTEMROOT", "COMSPEC"].includes(name))) as Record<string, string>;
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    const localCwd = connection.kind === "local" && cwd && isAbsolute(cwd) && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : homedir();
    const child = pty.spawn(file, args, { name: "xterm-256color", cols: width, rows: height, cwd: localCwd, env });
    const token = randomBytes(32).toString("hex");
    const state: Session = { pty: child, connectionId: connection.id, cursor: 0, bytes: 0, events: [], touched: Date.now(), exited: false, exitCode: null };
    const push = (text: string) => {
      const data = Buffer.byteLength(text) > LIMIT ? Buffer.from(text).subarray(-LIMIT).toString("utf8") : text;
      state.events.push({ cursor: ++state.cursor, data });
      state.bytes += Buffer.byteLength(data);
      while (state.bytes > LIMIT && state.events.length > 1) state.bytes -= Buffer.byteLength(state.events.shift()!.data);
    };
    child.onData(push);
    child.onExit(({ exitCode }) => { state.exited = true; state.exitCode = exitCode; push(`\r\n[terminal exited with code ${exitCode}]\r\n`); });
    this.sessions.set(token, state);
    return { token, connectionId: connection.id, cols: width, rows: height };
  }

  private get(token: unknown): Session {
    const state = typeof token === "string" ? this.sessions.get(token) : undefined;
    if (!state) throw new Error("terminal session expired");
    state.touched = Date.now();
    return state;
  }

  read(token: unknown, after: unknown) {
    const state = this.get(token);
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new Error("invalid terminal cursor");
    const reset = after < (state.events[0]?.cursor ?? state.cursor + 1) - 1;
    const events = state.events.filter((event) => reset || event.cursor > after);
    return { events, cursor: state.cursor, reset, exited: state.exited, exitCode: state.exitCode };
  }

  input(token: unknown, data: unknown) {
    const state = this.get(token);
    if (state.exited) throw new Error("terminal process exited");
    if (typeof data !== "string" || !data || Buffer.byteLength(data) > 16 * 1024) throw new Error("invalid terminal input");
    state.pty.write(data);
    return { ok: true };
  }

  resize(token: unknown, cols: unknown, rows: unknown) {
    const state = this.get(token);
    if (!state.exited) state.pty.resize(dimension(cols, 20, 400), dimension(rows, 5, 200));
    return { ok: true };
  }

  close(token: unknown) {
    const state = this.get(token);
    this.sessions.delete(token as string);
    try { state.pty.kill(); } catch { /* Process may already have exited. */ }
    return { ok: true };
  }

  private sweep() {
    const cutoff = Date.now() - IDLE_MS;
    for (const [token, state] of this.sessions) if (state.touched < cutoff) this.close(token);
  }

  dispose() {
    clearInterval(this.timer);
    for (const state of this.sessions.values()) { try { state.pty.kill(); } catch { /* Already exited. */ } }
    this.sessions.clear();
  }
}
