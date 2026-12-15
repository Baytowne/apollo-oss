// The live-browser helper. Apollo copies this one file to the target computer and runs it with that computer's Node
// (22+, for the global WebSocket). It imports only node: builtins, so it needs nothing installed beside Node.
//
//   node helper-<v>.mjs call <base64 JSON>   one request: prints one JSON line and exits (starts the daemon if needed)
//   node helper-<v>.mjs serve                the daemon, on 127.0.0.1:47318: the owner's browser connects to it
//
// The browser is reached the way Claude in Chrome and Playwright's extension reach it: the Apollo Browser extension
// (../extension, loaded once) dials the daemon and runs DevTools commands in tabs through chrome.debugger. No browser
// switch is turned on. A browser already open for remote debugging (DevToolsActivePort) is used too, never asked for.
// Nothing here launches a browser or changes browser-wide state.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/* ---------------------------------------------------------------- shared ---------------------------------------- */

export interface Candidate { browser: string; scheme: string; dir: string; installed: boolean; port?: number; path?: string }
export interface Request {
  op: "tabs" | "snapshot" | "act" | "screenshot" | "secrets";
  /** secrets: the one site whose cookies are wanted (a host name; a URL is reduced to its host). */
  site?: string;
  /** secrets: only these cookie names. */
  names?: string[];
  /** secrets: minutes before the written files are deleted (also deleted when the helper lets go of the browser). */
  ttlMinutes?: number;
  thread?: string;
  tab?: string;
  mode?: "interactive" | "text";
  selector?: string;
  maxChars?: number;
  steps?: Step[];
  snapshot?: "interactive" | "text" | "none";
  allowRisky?: boolean;
  /** Work out of the owner's sight (only when they ask): tabs stay behind. Default: in front of them. */
  background?: boolean;
  /** Browser profile (its name in the tab list) a new tab opens in; default the profile of this chat's current tab. */
  profile?: string;
  full?: boolean;
  browser?: string;
  idleMinutes?: number;
  candidates?: Candidate[];
}
export type Step = Record<string, unknown>;
export interface Reply { ok: boolean; text: string; image?: string; error?: string }

/** The browsers whose profile folders are searched for DevToolsActivePort, in the default order of preference. */
export function browserCandidates(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): Candidate[] {
  const list: [string, string, string][] =
    platform === "win32"
      ? [["Brave", "brave", "BraveSoftware/Brave-Browser/User Data"], ["Chrome", "chrome", "Google/Chrome/User Data"], ["Edge", "edge", "Microsoft/Edge/User Data"], ["Chromium", "chrome", "Chromium/User Data"]]
      : platform === "darwin"
        ? [["Brave", "brave", "BraveSoftware/Brave-Browser"], ["Chrome", "chrome", "Google/Chrome"], ["Edge", "edge", "Microsoft Edge"], ["Chromium", "chrome", "Chromium"]]
        : [["Brave", "brave", "BraveSoftware/Brave-Browser"], ["Chrome", "chrome", "google-chrome"], ["Edge", "edge", "microsoft-edge"], ["Chromium", "chrome", "chromium"]];
  const base = platform === "win32" ? env.LOCALAPPDATA ?? join(home, "AppData", "Local") : platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME ?? join(home, ".config");
  // Tests (and unusual installs) name profile folders directly: "Name=dir;Name=dir".
  const override = env.APOLLO_LIVE_BROWSER_DIRS;
  const entries: [string, string, string][] = override
    ? override.split(";").filter(Boolean).map((p) => { const at = p.indexOf("="); return [p.slice(0, at), "chrome", p.slice(at + 1)]; })
    : list.map(([b, s, d]) => [b, s, join(base, ...d.split("/"))]);
  return entries.map(([browser, scheme, dir]) => {
    const c: Candidate = { browser, scheme, dir, installed: existsSync(dir) };
    const port = parseActivePort(readText(join(dir, "DevToolsActivePort")));
    if (port) Object.assign(c, port);
    return c;
  });
}

/** DevToolsActivePort: the port on line 1, the browser endpoint path on line 2. */
export function parseActivePort(text: string | null): { port: number; path: string } | null {
  if (!text) return null;
  const [p, path] = text.split(/\r?\n/);
  const port = Number(p);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !path?.trim().startsWith("/devtools/browser/")) return null;
  return { port, path: path.trim() };
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

/**
 * Whether a step would submit, buy, send, post or delete: those run only through live_browser_submit, which the owner
 * approves. Links never count (they navigate); buttons count by their name, or as a form's submit button when the form
 * posts and is not a search; Enter counts in a posting form, and in a textarea or editable box, where it often sends.
 */
export const RISKY_WORDS = /\b(buy|purchase|pay|checkout|check out|place (?:your |my )?order|order now|send|post|publish|tweet|reply|repost|retweet|share|submit|delete|remove|discard|erase|transfer|withdraw|confirm|subscribe|unsubscribe|donate|book|reserve|sign up|register|apply|approve|accept|decline|reject|archive|block|report|follow|unfollow|like|upvote|downvote|vote|install|uninstall|cancel (?:subscription|order|plan|membership)|close account|deactivate|save|update|upload)\b/i;
export interface TargetInfo { role?: string; name?: string; tag?: string; href?: string; submit?: boolean; formPost?: boolean; search?: boolean; editable?: boolean; textarea?: boolean }
const PRESSABLE = new Set(["button", "clickable", "menuitem", "menuitemcheckbox", "menuitemradio", "switch"]);
/** A link whose address does the action (Hacker News's /vote?id=…, a /delete/123 link): judged by its path, not its name. */
export const RISKY_HREF = /(?:^|[/?&=.])(vote|upvote|downvote|delete|remove|destroy|like|unlike|follow|unfollow|subscribe|unsubscribe|block|report|flag|fave|favorite|hide|logout|signout|sign_out|unsub)([/?&=.#_-]|$)/i;
export function riskOf(kind: "click" | "enter", t: TargetInfo): string | null {
  if (kind === "click") {
    if (t.role === "link") return t.href && RISKY_HREF.test(t.href) ? `the link to ${t.href.slice(0, 80)}` : null;
    if (!t.role || !PRESSABLE.has(t.role)) return null;
    if (t.name && RISKY_WORDS.test(t.name)) return `the ${t.role} "${t.name}"`;
    if (t.submit && t.formPost && !t.search) return "a submit button in a form that posts";
    return null;
  }
  if (t.formPost && !t.search) return "Enter in a form that posts";
  if (t.textarea || t.editable) return "Enter in a text box, where it often sends";
  return null;
}

const KEYS: Record<string, [string, string, number, string?]> = {
  enter: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9], escape: ["Escape", "Escape", 27], esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8], delete: ["Delete", "Delete", 46], space: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38], arrowdown: ["ArrowDown", "ArrowDown", 40], arrowleft: ["ArrowLeft", "ArrowLeft", 37], arrowright: ["ArrowRight", "ArrowRight", 39],
  up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40], left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36], end: ["End", "End", 35], pageup: ["PageUp", "PageUp", 33], pagedown: ["PageDown", "PageDown", 34],
};

/** "Ctrl+Shift+K" → the CDP key event fields; null for a name it does not know. */
export function keyOf(spec: string): { key: string; code: string; keyCode: number; text?: string; modifiers: number } | null {
  const parts = spec.split("+").map((s) => s.trim());
  const last = parts.pop();
  if (!last) return null;
  let modifiers = 0;
  for (const m of parts) {
    const l = m.toLowerCase();
    if (l === "alt" || l === "option") modifiers |= 1;
    else if (l === "ctrl" || l === "control") modifiers |= 2;
    else if (l === "meta" || l === "cmd" || l === "command") modifiers |= 4;
    else if (l === "shift") modifiers |= 8;
    else return null;
  }
  const plain = (modifiers & ~8) === 0;
  const named = KEYS[last.toLowerCase()];
  if (named) return { key: named[0], code: named[1], keyCode: named[2], ...(named[3] && plain ? { text: named[3] } : {}), modifiers };
  if ([...last].length === 1) {
    const up = last.toUpperCase();
    const code = /[A-Z]/.test(up) ? `Key${up}` : /[0-9]/.test(last) ? `Digit${last}` : "";
    return { key: last, code, keyCode: up.charCodeAt(0), ...(plain ? { text: last } : {}), modifiers };
  }
  return null;
}

/* ---------------------------------------------------------------- client ---------------------------------------- */

const HERE = fileURLToPath(import.meta.url);
const DIR = dirname(HERE);
const STATE = join(DIR, "state.json");
const LOCK = join(DIR, "starting.lock");
const VERSION = /helper-([0-9a-f]+)\.mjs$/.exec(HERE)?.[1] ?? "dev";

interface State { port: number; token: string; pid: number; version: string }

function readState(): State | null {
  try {
    const s = JSON.parse(readFileSync(STATE, "utf8")) as State;
    return typeof s.port === "number" && typeof s.token === "string" ? s : null;
  } catch {
    return null;
  }
}

function post(state: State, body: unknown, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = httpRequest({ host: "127.0.0.1", port: state.port, method: "POST", path: "/", headers: { "content-type": "application/json", "x-apollo-token": state.token, "content-length": Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Reply); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("the live-browser helper did not answer in time")));
    req.on("error", reject);
    req.end(data);
  });
}

/** Starts the daemon so it outlives this command. On Windows through WMI: an SSH session's job ends everything else it started. */
function startDaemon(): void {
  if (process.platform === "win32") {
    const q = (s: string) => s.replaceAll("'", "''");
    const cmd = `"${process.execPath}" "${HERE}" serve`;
    const ps = `$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${q(cmd)}';CurrentDirectory='${q(DIR)}'};exit [int]$r.ReturnValue`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 30_000 });
    if (r.status !== 0) throw new Error(`could not start the live-browser helper (WMI: ${r.status ?? r.error?.message})`);
    return;
  }
  spawn(process.execPath, [HERE, "serve"], { detached: true, stdio: "ignore", cwd: DIR }).unref();
}

async function ensureDaemon(): Promise<State> {
  const alive = async (s: State | null) => {
    if (!s || s.version !== VERSION) return false;
    try { return (await post(s, { op: "ping" }, 2000)).ok; } catch { return false; }
  };
  let s = readState();
  if (await alive(s)) return s!;
  // An older helper still holding the browser: ask it to leave, so one connection controls the browser.
  if (s && s.version !== VERSION) await post(s, { op: "quit" }, 1500).catch(() => {});
  let mine = false;
  try {
    const st = statSync(LOCK, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 30_000) rmSync(LOCK, { force: true });
    closeSync(openSync(LOCK, "wx"));
    mine = true;
  } catch { /* another call is starting it */ }
  try {
    if (mine) startDaemon();
    for (let i = 0; i < 150; i++) {
      await sleep(100);
      s = readState();
      if (await alive(s)) return s!;
    }
  } finally {
    if (mine) rmSync(LOCK, { force: true });
  }
  throw new Error("the live-browser helper did not start within 15 s");
}

async function client(b64: string): Promise<void> {
  let reply: Reply;
  try {
    const req = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Request;
    if (typeof WebSocket === "undefined") throw new Error(`Node ${process.version} on this computer has no WebSocket; the live browser needs Node 22 or newer here`);
    req.candidates = browserCandidates();
    reply = await post(await ensureDaemon(), req, 150_000);
  } catch (e) {
    reply = { ok: false, text: "", error: e instanceof Error ? e.message : String(e) };
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- CDP --------------------------------------------- */

/** One DevTools connection, whichever way it reaches the browser (the Apollo Browser extension, or a debugging port). */
interface Cdp {
  closed: boolean;
  on(l: (m: any) => void): void;
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>;
  close(): void;
}

/** The Apollo Browser extension's id, fixed by the `key` in extension/manifest.json; only it may connect. */
export const EXTENSION_ID = "nfjgfpgcggflmecbgfabkchnphobnfdo";
/** The one local port the extension dials (extension/background.js); the helper's own calls use it too. */
export const EXTENSION_PORT = 47318;

/** A minimal server side of one WebSocket (RFC 6455): text frames, ping/pong, close. Enough for the extension. */
export class WsPeer {
  private buf = Buffer.alloc(0);
  private frags: Buffer[] = [];
  onText: (s: string) => void = () => {};
  onClose: () => void = () => {};
  closed = false;
  constructor(private sock: Duplex) {
    sock.on("data", (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.parse();
    });
    sock.on("close", () => this.gone());
    sock.on("error", () => sock.destroy());
  }
  static acceptKey(key: string): string {
    return createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  }
  private gone() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }
  private parse() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      let len = b1 & 127;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const masked = (b1 & 128) !== 0;
      const mask = masked ? Buffer.from(this.buf.subarray(off, off + 4)) : null;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!;
      const op = b0 & 15;
      if (op === 8) return this.close();
      if (op === 9) { this.frame(10, payload); continue; }
      if (op !== 0 && op !== 1) continue;
      this.frags.push(payload);
      if (b0 & 128) {
        const text = Buffer.concat(this.frags).toString("utf8");
        this.frags = [];
        this.onText(text);
      }
    }
  }
  private frame(op: number, data: Buffer) {
    const n = data.length;
    let head: Buffer;
    if (n < 126) head = Buffer.from([0x80 | op, n]);
    else if (n < 65536) head = Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
    else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | op;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(n), 2);
    }
    this.sock.write(Buffer.concat([head, data]));
  }
  send(text: string) {
    if (!this.closed) this.frame(1, Buffer.from(text, "utf8"));
  }
  close() {
    if (this.closed) return;
    try { this.frame(8, Buffer.alloc(0)); } catch { /* gone */ }
    this.sock.end();
    this.gone();
  }
}

/**
 * DevTools through the Apollo Browser extension: page commands go to `chrome.debugger` in that tab (the tab id is the
 * session id), and the few browser-level Target calls the daemon makes become the extension's tab operations.
 */
export class ExtensionCdp implements Cdp {
  private id = 0;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  private listeners = new Set<(m: any) => void>();
  closed = false;
  brave = false;
  /** The extension's own id for its browser profile (chrome.storage.local), stable across reconnects. */
  instance: string | null = null;
  /** The profile's name as the owner sees it (Brave's profile menu), or "profile N" when it cannot be told. */
  profile = "";
  onHello: (() => void) | null = null;
  constructor(private peer: { send(text: string): void; close(): void; onText: (s: string) => void; onClose: () => void }) {
    peer.onText = (text) => {
      let m: any;
      try { m = JSON.parse(text); } catch { return; }
      if (m.hello) {
        this.brave = m.brave === true;
        this.instance = typeof m.instance === "string" && /^[0-9a-f-]{8,64}$/i.test(m.instance) ? m.instance : null;
        this.onHello?.();
        return;
      }
      if (m.event === "detached") {
        for (const l of this.listeners) l({ method: "Target.detachedFromTarget", params: { sessionId: String(m.tabId) } });
        return;
      }
      if (typeof m.id !== "number") return;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (typeof m.error === "string") p.reject(new Error(m.error));
      else p.resolve(m.result);
    };
    peer.onClose = () => {
      this.closed = true;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("the Apollo Browser extension disconnected")); }
      this.pending.clear();
    };
  }
  on(l: (m: any) => void): void { this.listeners.add(l); }
  private call(op: string, args: Record<string, unknown>, timeoutMs: number, label = op): Promise<any> {
    if (this.closed) return Promise.reject(new Error("the Apollo Browser extension disconnected"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${label} timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.peer.send(JSON.stringify({ id, op, ...args }));
    });
  }
  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    const tabId = Number(params.targetId);
    switch (method) {
      case "Target.getTargets": {
        const tabs = (await this.call("tabs", {}, timeoutMs)) as { id: number; title: string; url: string }[];
        return { targetInfos: tabs.map((t) => ({ targetId: String(t.id), type: "page", title: t.title, url: t.url })) };
      }
      case "Target.createTarget": {
        const active = params.background === false;
        const { id } = (await this.call("create", { url: params.url, active }, timeoutMs)) as { id: number };
        // In front of the owner: the tab's window comes forward too (the extension's create only selects the tab).
        if (active) await this.call("activate", { tabId: id }, timeoutMs).catch(() => {});
        return { targetId: String(id) };
      }
      case "Target.attachToTarget":
        await this.call("attach", { tabId }, timeoutMs);
        return { sessionId: String(tabId) };
      case "Target.activateTarget":
        return this.call("activate", { tabId }, timeoutMs);
      case "Target.closeTarget":
        return this.call("close", { tabId }, timeoutMs);
    }
    if (!sessionId) throw new Error(`${method} needs a tab`);
    return this.call("cdp", { tabId: Number(sessionId), method, params }, timeoutMs, method);
  }
  close(): void { this.peer.close(); }
}

/**
 * Brave's profile name for an extension instance: the instance id the extension saved with chrome.storage.local is in
 * that profile's own extension storage (`<profile>/Local Extension Settings/<extension id>/`), and `Local State` names
 * the profile. Null when no profile folder holds it (storage not written to disk yet, or an unusual install).
 */
export function profileNameOf(instance: string, userDataDirs: string[]): string | null {
  const needle = Buffer.from(instance, "utf8");
  for (const root of userDataDirs) {
    let names: Record<string, { name?: unknown }> = {};
    try { names = JSON.parse(readFileSync(join(root, "Local State"), "utf8"))?.profile?.info_cache ?? {}; } catch { /* no Local State */ }
    let dirs: string[] = [];
    try { dirs = readdirSync(root).filter((d) => d === "Default" || /^Profile \d+$/.test(d)); } catch { continue; }
    for (const dir of dirs) {
      const store = join(root, dir, "Local Extension Settings", EXTENSION_ID);
      let files: string[] = [];
      try { files = readdirSync(store).filter((f) => /\.(log|ldb)$/.test(f)); } catch { continue; }
      for (const f of files) {
        try {
          if (!readFileSync(join(store, f)).includes(needle)) continue;
        } catch { continue; }
        const name = names[dir]?.name;
        return typeof name === "string" && name.trim() ? name.trim() : dir;
      }
    }
  }
  return null;
}

/**
 * Every browser profile with the Apollo Browser extension, connected at once. Each extension sees only its own
 * profile's tabs; tab ids are unique across the profiles of one browser, so a tab call goes to the profile that owns it.
 * (One connection at a time made two profiles knock each other off every few seconds.)
 */
export class ExtensionHub implements Cdp {
  private conns: ExtensionCdp[] = [];
  private owner = new Map<string, ExtensionCdp>();
  private listeners = new Set<(m: any) => void>();
  constructor(private userDataDirs: () => string[] = () => []) {}

  get closed(): boolean { return !this.live().length; }
  live(): ExtensionCdp[] { return (this.conns = this.conns.filter((c) => !c.closed)); }

  add(c: ExtensionCdp): void {
    for (const l of this.listeners) c.on(l);
    this.conns.push(c);
    this.label(c);
    c.onHello = () => {
      // The same profile reconnecting (its worker woke up again): the new link replaces its old one, never another profile's.
      for (const o of this.conns) if (o !== c && o.instance && o.instance === c.instance) o.close();
      this.label(c);
    };
  }

  private label(c: ExtensionCdp): void {
    const named = c.instance ? profileNameOf(c.instance, this.userDataDirs()) : null;
    c.profile = named ?? `profile ${this.live().indexOf(c) + 1}`;
  }

  profiles(): string[] { return this.live().map((c) => c.profile); }
  profileOf(targetId: string): string | null { return this.owner.get(targetId)?.profile ?? null; }

  private pick(profile: unknown, near: unknown): ExtensionCdp {
    const live = this.live();
    if (typeof profile === "string" && profile.trim()) {
      const want = profile.trim().toLowerCase();
      const hit = live.find((c) => c.profile.toLowerCase() === want) ?? live.find((c) => c.profile.toLowerCase().includes(want));
      if (!hit) throw new Error(`no connected browser profile is "${profile}". Connected: ${live.map((c) => c.profile).join(", ") || "none"}. A profile connects once the Apollo Browser extension is loaded in it.`);
      return hit;
    }
    const by = typeof near === "string" ? this.owner.get(near) : undefined;
    return by && !by.closed ? by : live[0]!;
  }

  private async ownerOf(tabId: string, timeoutMs: number): Promise<ExtensionCdp> {
    const have = this.owner.get(tabId);
    if (have && !have.closed) return have;
    await this.send("Target.getTargets", {}, undefined, timeoutMs);
    const found = this.owner.get(tabId);
    if (!found || found.closed) throw new Error(`tab ${tabId} is gone (closed, or its browser profile disconnected); list tabs again`);
    return found;
  }

  on(l: (m: any) => void): void {
    this.listeners.add(l);
    for (const c of this.live()) c.on(l);
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    if (!this.live().length) throw new Error("the Apollo Browser extension disconnected");
    switch (method) {
      case "Target.getTargets": {
        const lists = await Promise.all(this.live().map(async (c) => {
          try { return { c, list: ((await c.send(method, params, undefined, timeoutMs)).targetInfos as any[]) }; }
          catch { return { c, list: [] as any[] }; }
        }));
        this.owner.clear();
        const targetInfos = lists.flatMap(({ c, list }) => list.map((t) => { this.owner.set(String(t.targetId), c); return { ...t, profile: c.profile }; }));
        return { targetInfos };
      }
      case "Target.createTarget": {
        const c = this.pick(params.profile, params.near);
        const r = await c.send(method, params, undefined, timeoutMs);
        this.owner.set(String(r.targetId), c);
        return r;
      }
      case "Target.attachToTarget":
      case "Target.activateTarget":
      case "Target.closeTarget":
        return (await this.ownerOf(String(params.targetId), timeoutMs)).send(method, params, sessionId, timeoutMs);
    }
    if (!sessionId) throw new Error(`${method} needs a tab`);
    return (await this.ownerOf(sessionId, timeoutMs)).send(method, params, sessionId, timeoutMs);
  }

  close(): void { for (const c of this.conns) c.close(); }
}

/** The one-time step that connects a browser: load the Apollo Browser extension. */
export function extensionSetup(name: string, dir: string): string {
  const scheme = name === "Brave" ? "brave" : name === "Edge" ? "edge" : "chrome";
  return `SETUP: ${name} needs Apollo's browser extension, once. Owner's step: open ${scheme}://extensions, switch on Developer mode (top right), click "Load unpacked" and choose the folder ${dir}. It connects by itself after that; nothing else to turn on.`;
}

class PortCdp implements Cdp {
  private id = 0;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  private listeners = new Set<(m: any) => void>();
  closed = false;
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (typeof m.id === "number") {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(m.error.message ?? "CDP error"));
        else p.resolve(m.result);
      } else for (const l of this.listeners) l(m);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("the browser connection closed")); }
      this.pending.clear();
    });
  }
  on(l: (m: any) => void): void { this.listeners.add(l); }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("the browser connection closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close(): void { try { this.ws.close(); } catch { /* gone */ } }
}

/* ---------------------------------------------------------------- page scripts (run inside the page) ------------- */

/** Lists the page: headings, text (text mode) and every visible control with a stable ref like [e12]. */
export function pageSnapshot(o: { mode: string; root?: string; max: number }) {
  const W: any = globalThis;
  const D: any = W.document;
  const R = W.__apolloRefs || (W.__apolloRefs = { n: 0, map: new Map(), ids: new WeakMap() });
  const ref = (el: any) => { let id = R.ids.get(el); if (!id) { id = "e" + ++R.n; R.ids.set(el, id); } R.map.set(id, new W.WeakRef(el)); return id; };
  const ROLES = new Set(["button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "listbox"]);
  const out: string[] = [];
  let size = 0;
  let cut = false;
  const text = o.mode === "text";
  const push = (s: string) => { if (cut) return; if (size + s.length > o.max) { cut = true; return; } out.push(s); size += s.length + 1; };
  const clean = (s: any, n = 100) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const visible = (el: any) => {
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || W.getComputedStyle(el).display === "contents";
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  const roleOf = (el: any): string | null => {
    const ar = (el.getAttribute("role") || "").split(" ")[0];
    if (ar && ROLES.has(ar)) return ar;
    switch (el.tagName) {
      case "A": return el.hasAttribute("href") ? "link" : null;
      case "BUTTON": case "SUMMARY": return "button";
      case "SELECT": return "select";
      case "TEXTAREA": return "textbox";
      case "INPUT": {
        const t = String(el.type || "text").toLowerCase();
        if (t === "hidden") return null;
        if (["button", "submit", "reset", "image"].includes(t)) return "button";
        if (t === "checkbox" || t === "radio") return t;
        if (t === "range") return "slider";
        if (t === "file") return "file";
        if (t === "search") return "searchbox";
        return "textbox";
      }
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "textbox";
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0 && clean(el.innerText, 2))) return "clickable";
    return null;
  };
  const nameOf = (el: any) => {
    let n = el.getAttribute("aria-label");
    if (!n && el.getAttribute("aria-labelledby")) n = el.getAttribute("aria-labelledby").split(" ").map((id: string) => D.getElementById(id)?.innerText || "").join(" ");
    if (!n && el.labels && el.labels.length) n = el.labels[0].innerText;
    if (!n && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) n = el.placeholder || el.title || (["submit", "button", "reset"].includes(el.type) ? el.value : "") || el.name;
    if (!n && !el.isContentEditable) n = el.innerText;
    if (!n) n = el.title || el.querySelector?.("img[alt]")?.alt || el.querySelector?.("[aria-label]")?.getAttribute("aria-label") || el.getAttribute("data-placeholder");
    return clean(n, 80);
  };
  const line = (el: any, role: string) => {
    let s = `[${ref(el)}] ${role}`;
    const n = nameOf(el);
    if (n) s += ` "${n.replaceAll('"', "'")}"`;
    if ((role === "textbox" || role === "searchbox" || role === "combobox") && typeof el.value === "string" && el.value) s += el.type === "password" ? " value=•••" : ` value="${clean(el.value, 60)}"`;
    if (role === "textbox" && el.isContentEditable && clean(el.innerText, 1)) s += ` value="${clean(el.innerText, 60)}"`;
    if (el.checked === true || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true") s += " checked";
    if (role === "select" && el.selectedOptions?.length) s += ` = "${clean(el.selectedOptions[0].text, 50)}"`;
    const ex = el.getAttribute("aria-expanded");
    if (ex) s += ex === "true" ? " expanded" : " collapsed";
    if (el.disabled || el.getAttribute("aria-disabled") === "true") s += " disabled";
    if (role === "link") {
      try {
        const u = new W.URL(el.href, W.location.href);
        s += " → " + clean(u.origin === W.location.origin ? u.pathname + u.search : u.host + u.pathname, 70);
      } catch { /* not a URL */ }
    }
    return s;
  };
  const BLOCK = /^(P|DIV|LI|UL|OL|SECTION|ARTICLE|HEADER|FOOTER|NAV|MAIN|ASIDE|TR|TABLE|FORM|FIELDSET|BLOCKQUOTE|PRE|FIGURE|DL|DT|DD|BR|HR|TD|TH|LABEL)$/;
  let buf = "";
  const flush = () => { const t = clean(buf, 800); if (t && text) push(t); buf = ""; };
  const walk = (node: any) => {
    if (cut) return;
    if (node.nodeType === 3) { if (text) buf += node.nodeValue + " "; return; }
    if (node.nodeType === 11) { for (const c of node.childNodes) walk(c); return; }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "HEAD") return;
    if (!visible(el)) return;
    const role = roleOf(el);
    if (role) {
      flush();
      push(line(el, role));
      if (role !== "clickable") return;
    }
    const ar = el.getAttribute("role");
    if (ar === "dialog" || ar === "alertdialog" || tag === "DIALOG") { flush(); push(`--- dialog ${clean(el.getAttribute("aria-label") || "", 60)}`.trim()); }
    if (/^H[1-6]$/.test(tag)) { flush(); const t = clean(el.innerText, 200); if (t) push("#".repeat(Number(tag[1])) + " " + t); return; }
    if (tag === "IFRAME") {
      flush();
      try { const d = el.contentDocument; if (d && d.body) walk(d.body); else push(`[frame ${clean(el.src, 80)}]`); } catch { push(`[frame ${clean(el.src, 80)}]`); }
      return;
    }
    if (tag === "IMG") { const a = clean(el.alt, 80); if (a && text) buf += `[image: ${a}] `; return; }
    if (el.namespaceURI === "http://www.w3.org/2000/svg") return;
    const block = BLOCK.test(tag);
    if (block) flush();
    if (el.shadowRoot) walk(el.shadowRoot);
    for (const c of el.childNodes) walk(c);
    if (block) flush();
  };
  let root = D.body;
  if (o.root) {
    const w = /^e\d+$/.test(o.root) ? R.map.get(o.root) : null;
    root = (w && w.deref()) || (w ? null : D.querySelector(o.root));
    if (!root) return { error: `nothing matches ${o.root}` };
  }
  if (root) walk(root);
  flush();
  const se = D.scrollingElement || D.documentElement;
  return { url: W.location.href, title: D.title, text: out.join("\n"), cut, y: Math.round(se.scrollTop), h: Math.round(se.scrollHeight), vh: W.innerHeight };
}

/** Finds a ref'd element, scrolls it into view, and says where to click it and what it is; optionally focuses and clears it. */
function pageTarget(o: { ref: string; focus?: boolean; clear?: boolean }) {
  const W: any = globalThis;
  const el = W.__apolloRefs?.map.get(o.ref)?.deref();
  if (!el || !el.isConnected) return { error: `[${o.ref}] is gone from the page; take a new snapshot` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  let x = r.left + r.width / 2;
  let y = r.top + r.height / 2;
  let win = el.ownerDocument.defaultView;
  while (win && win !== W && win.frameElement) {
    const fr = win.frameElement.getBoundingClientRect();
    x += fr.left;
    y += fr.top;
    win = win.parent;
  }
  const top = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const covered = !(top && (top === el || el.contains(top) || top.contains(el)));
  // A tab behind others gets no real input events (Chrome holds them): the daemon acts through the page instead.
  const hidden = W.document.visibilityState !== "visible";
  const form = el.form || el.closest?.("form");
  const tag = el.tagName;
  const type = String(el.type || "").toLowerCase();
  const role = el.getAttribute("role") || (tag === "BUTTON" || tag === "SUMMARY" || (tag === "INPUT" && ["submit", "button", "image", "reset"].includes(type)) ? "button" : tag === "A" ? "link" : el.hasAttribute("onclick") || el.hasAttribute("tabindex") ? "clickable" : tag.toLowerCase());
  const name = String(el.getAttribute("aria-label") || el.innerText || (["submit", "button"].includes(type) ? el.value : "") || el.title || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const submit = !!form && ((tag === "BUTTON" && (!el.getAttribute("type") || type === "submit")) || (tag === "INPUT" && (type === "submit" || type === "image")));
  const formPost = !!form && String(form.method || "get").toLowerCase() === "post";
  const search = !!form && (form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]"));
  if (o.focus) {
    el.focus();
    if (o.clear) {
      if (el.isContentEditable) { const s = W.getSelection(); s.selectAllChildren(el); s.deleteFromDocument(); }
      else if (typeof el.value === "string" && el.value) {
        const proto = tag === "TEXTAREA" ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, "");
        el.dispatchEvent(new W.Event("input", { bubbles: true }));
      }
    }
  }
  return { x, y, covered, hidden, info: { role, name, tag, href: tag === "A" ? String(el.getAttribute("href") ?? "") : undefined, submit, formPost, search, editable: !!el.isContentEditable, textarea: tag === "TEXTAREA" } };
}

/** What has keyboard focus, for the Enter check. */
function pageFocused() {
  const W: any = globalThis;
  let el = W.document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return {};
  const form = el.form || el.closest?.("form");
  return {
    tag: el.tagName,
    formPost: !!form && String(form.method || "get").toLowerCase() === "post",
    search: (!!form && (form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]"))) || String(el.type || "").toLowerCase() === "search",
    editable: !!el.isContentEditable,
    textarea: el.tagName === "TEXTAREA",
  };
}

function pageAct(o: { ref: string; kind: string; value?: string }) {
  const W: any = globalThis;
  const el = W.__apolloRefs?.map.get(o.ref)?.deref();
  if (!el || !el.isConnected) return { error: `[${o.ref}] is gone from the page; take a new snapshot` };
  if (o.kind === "click") { el.click(); return { ok: true }; }
  if (o.kind === "select") {
    const opts: any[] = [...(el.options || [])];
    const want = String(o.value ?? "").toLowerCase();
    const opt = opts.find((x) => x.value.toLowerCase() === want) || opts.find((x) => x.text.trim().toLowerCase() === want) || opts.find((x) => x.text.toLowerCase().includes(want));
    if (!opt) return { error: `no option "${o.value}" in [${o.ref}]; options: ${opts.slice(0, 20).map((x) => x.text.trim()).join(", ")}` };
    el.value = opt.value;
    el.dispatchEvent(new W.Event("input", { bubbles: true }));
    el.dispatchEvent(new W.Event("change", { bubbles: true }));
    return { ok: true, chose: opt.text.trim() };
  }
  if (o.kind === "type") {
    // Text typed into a tab behind others: through the page, as a site's own input handlers expect it.
    const text = String(o.value ?? "");
    el.focus();
    if (el.isContentEditable) W.document.execCommand("insertText", false, text);
    else {
      const proto = el.tagName === "TEXTAREA" ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, String(el.value ?? "") + text);
      el.dispatchEvent(new W.InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      el.dispatchEvent(new W.Event("change", { bubbles: true }));
    }
    return { ok: true };
  }
  if (o.kind === "hover") {
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) el.dispatchEvent(new W.MouseEvent(type, { bubbles: true }));
    return { ok: true };
  }
  return { error: "unknown action" };
}

/** A key pressed in a tab behind others: synthetic key events on the focused element; Enter submits its form. */
function pageKey(o: { key: string; code: string; keyCode: number; text?: string }) {
  const W: any = globalThis;
  let el = W.document.activeElement || W.document.body;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  const init = { key: o.key, code: o.code, keyCode: o.keyCode, which: o.keyCode, bubbles: true, cancelable: true };
  const go = el.dispatchEvent(new W.KeyboardEvent("keydown", init));
  if (o.text) el.dispatchEvent(new W.KeyboardEvent("keypress", init));
  el.dispatchEvent(new W.KeyboardEvent("keyup", init));
  if (go && o.key === "Enter" && el.form && el.tagName !== "TEXTAREA") el.form.requestSubmit?.();
  return { ok: true };
}

/** Scrolls whatever scrolls under the middle of the page (a web app's inner panel, or the page itself). */
function pageScroll(o: { dir: string }) {
  const W: any = globalThis;
  const D: any = W.document;
  let el = D.elementFromPoint(W.innerWidth / 2, W.innerHeight / 2);
  while (el && !(el.scrollHeight > el.clientHeight + 4 && /(auto|scroll|overlay)/.test(W.getComputedStyle(el).overflowY))) el = el.parentElement;
  const box = el || D.scrollingElement || D.documentElement;
  const page = !el;
  const dy = (o.dir === "up" ? -1 : 1) * Math.round((page ? W.innerHeight : box.clientHeight) * 0.8);
  box.scrollBy({ top: dy, behavior: "instant" });
  return { ok: true };
}

/** Installs the DOM-change counter once and reads it with the load state; polled from the daemon (see settle). */
const SETTLE_PROBE = "(()=>{const W=globalThis;if(!W.__apolloMut){W.__apolloMut={n:0};new MutationObserver(()=>W.__apolloMut.n++).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});}return {ready:document.readyState,n:W.__apolloMut.n}})()";

/* ---------------------------------------------------------------- daemon ---------------------------------------- */

/** How long one real input event may take before the step falls back to acting through the page. */
const INPUT_MS = 5_000;
/** DevTools target ids are long hex (8 characters is plenty); the extension's tab ids are short numbers, kept whole. */
const shortId = (targetId: string) => (/^\d+$/.test(targetId) ? targetId : targetId.slice(0, 8).toLowerCase());
const okUrl = (u: string) => /^https?:\/\//i.test(u) || u === "about:blank";

/* ---------------------------------------------------------------- secrets ---------------------------------------- */

/**
 * Approved browser secrets (live_browser_secrets, which the owner approves on every call): the browser itself hands
 * over one site's cookies, already decrypted, through the DevTools link the extension holds. Nothing reads or copies
 * the profile's encrypted files. Values go only to private files under `secrets/`, never into the reply, and the files
 * are deleted after their time or when the helper lets go of the browser.
 */
export const SECRETS_DIR = join(DIR, "secrets");

/** "https://www.Roblox.com/x" → "www.roblox.com"; null for anything that is not one host name. */
export function siteOf(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\.+/, "");
  return s === "localhost" || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null;
}

/** Whether a cookie for `domain` belongs to `site`: set on the site or a subdomain of it, or on a parent the site gets. */
export function cookieMatches(domain: string, site: string): boolean {
  const d = domain.replace(/^\./, "").toLowerCase();
  return d === site || d.endsWith(`.${site}`) || (d.includes(".") && site.endsWith(`.${d}`));
}

export interface BrowserCookie { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; session?: boolean; sameSite?: string }

/** The Netscape cookies.txt format that curl (-b), wget and Python's http.cookiejar.MozillaCookieJar read. */
export function netscapeJar(cookies: BrowserCookie[]): string {
  const lines = cookies.map((c) => {
    const expiry = c.session || !(c.expires > 0) ? 0 : Math.floor(c.expires);
    return [`${c.httpOnly ? "#HttpOnly_" : ""}${c.domain}`, c.domain.startsWith(".") ? "TRUE" : "FALSE", c.path || "/", c.secure ? "TRUE" : "FALSE", String(expiry), c.name, c.value].join("\t");
  });
  return `# Netscape HTTP Cookie File\n# Written by Apollo with the owner's approval. Delete when done; never print or share it.\n${lines.join("\n")}\n`;
}

/** Deletes secret files whose time is up (all of them with `all`): the expiry time leads each file name. */
export function sweepSecrets(all = false, now = Date.now()): number {
  let removed = 0;
  try {
    for (const name of readdirSync(SECRETS_DIR)) {
      const until = Number(/^(\d+)-/.exec(name)?.[1] ?? 0);
      if (all || !(until > now)) {
        rmSync(join(SECRETS_DIR, name), { force: true });
        removed++;
      }
    }
  } catch { /* no secrets folder */ }
  return removed;
}
const clampMax = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.min(60_000, Math.max(1000, Math.round(n))) : 12_000);
/** The extension retries every 3 s; a fresh helper waits this long after the first profile so the others are counted. */
const PROFILES_JOIN_MS = 4_000;
const STEP_NAMES = "open, navigate, click, type, press, select, hover, scroll, wait, waitFor, fetch, back, forward, activate or close";
/** Methods a {"fetch"} step runs without the owner; any other method changes something and goes through live_browser_submit. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** One request from inside the page, as the page itself would make it: the tab's logged-in cookies, its origin's CORS rules. */
function pageFetch(o: { url: string; method: string; headers?: Record<string, string>; body?: string; max: number }) {
  return (async () => {
    const W: any = globalThis;
    const started = Date.now();
    try {
      const r = await W.fetch(o.url, { method: o.method, headers: o.headers, body: o.body, credentials: "include", redirect: "follow" });
      const text = o.method === "HEAD" ? "" : await r.text();
      return { status: r.status, url: r.url, type: r.headers.get("content-type") || "", ms: Date.now() - started, text: text.slice(0, o.max), cut: text.length > o.max, length: text.length };
    } catch (e: any) {
      return { error: String(e?.message || e) };
    }
  })();
}

export class Daemon {
  cdp: Cdp | null = null;
  endpoint = "";
  connecting: Promise<Cdp> | null = null;
  sessions = new Map<string, string>();
  current = new Map<string, string>();
  opened = new Set<string>();
  browserName = "";
  idleMs = 60 * 60_000;
  last = Date.now();

  /** Every browser profile's Apollo Browser extension, as they dial in (all at once; see ExtensionHub). */
  hub = new ExtensionHub(() => [...new Set((this.lastCandidates ?? browserCandidates()).filter((c) => c.installed).map((c) => c.dir))]);
  private lastCandidates: Candidate[] | null = null;
  private extWaiters: (() => void)[] = [];
  private hubWatched = false;

  /** When the first profile connected to a fresh helper; the others reconnect within a few seconds (their retry timer). */
  private firstExtAt = 0;

  attachExtension(e: ExtensionCdp): void {
    if (this.hub.closed) this.firstExtAt = Date.now();
    this.hub.add(e);
    try { writeFileSync(join(DIR, "extension-seen"), new Date().toISOString()); } catch { /* best effort */ }
    for (const w of this.extWaiters.splice(0)) w();
  }

  private useExtension(): Cdp {
    if (this.cdp !== this.hub) {
      if (this.cdp) this.cdp.close();
      this.cdp = this.hub;
      this.sessions.clear();
      this.endpoint = "extension";
    }
    if (!this.hubWatched) {
      this.hubWatched = true;
      this.hub.on((m) => { if (m.method === "Target.detachedFromTarget") for (const [t, s] of this.sessions) if (s === m.params?.sessionId) this.sessions.delete(t); });
    }
    this.browserName = this.hub.live().some((c) => c.brave) ? "Brave" : "Chrome";
    return this.hub;
  }

  async pickEndpoint(cands: Candidate[], preferred?: string): Promise<Candidate | null> {
    const want = preferred && preferred !== "auto" ? preferred.toLowerCase() : null;
    for (const c of cands) {
      if (want && c.browser.toLowerCase() !== want) continue;
      if (c.port && (await portOpen(c.port))) return c;
    }
    return null;
  }

  async browser(req: Request): Promise<Cdp> {
    if (req.candidates) this.lastCandidates = req.candidates;
    if (!this.hub.closed) {
      // A fresh helper: give every profile's extension time to dial in, so the first answer is not one profile only.
      const settle = this.firstExtAt + PROFILES_JOIN_MS - Date.now();
      if (settle > 0) await sleep(settle);
      return this.useExtension();
    }
    const target = await this.pickEndpoint(req.candidates ?? [], req.browser);
    if (!target) {
      // An installed extension reconnects within about 30 s of the helper starting (its wake-up alarm): wait for it.
      const seen = existsSync(join(DIR, "extension-seen"));
      const got = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), seen ? 40_000 : 6_000);
        this.extWaiters.push(() => { clearTimeout(timer); resolve(true); });
      });
      if (got && !this.hub.closed) {
        const settle = this.firstExtAt + PROFILES_JOIN_MS - Date.now();
        if (settle > 0) await sleep(settle);
        return this.useExtension();
      }
      const cands = req.candidates ?? [];
      const name = cands.find((c) => req.browser && req.browser !== "auto" && c.browser.toLowerCase() === req.browser.toLowerCase())?.browser ?? cands.find((c) => c.installed)?.browser ?? "Chrome";
      throw new Error(seen ? `${name} did not connect: make sure ${name} is open and the Apollo Browser extension is on (${name.toLowerCase()}://extensions), then try again.` : extensionSetup(name, join(DIR, "extension")));
    }
    const key = `${target.port}${target.path}`;
    if (this.cdp && !this.cdp.closed && this.endpoint === key) return this.cdp;
    if (this.connecting && this.endpoint === key) return this.waitConnect(target.browser);
    this.cdp?.close();
    this.cdp = null;
    this.sessions.clear();
    this.endpoint = key;
    this.browserName = target.browser;
    const connecting = new Promise<Cdp>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${target.port}${target.path}`);
      ws.addEventListener("open", () => {
        const c = new PortCdp(ws);
        c.on((m) => { if (m.method === "Target.detachedFromTarget") for (const [t, s] of this.sessions) if (s === m.params?.sessionId) this.sessions.delete(t); });
        ws.addEventListener("close", () => { if (this.cdp === c) { this.cdp = null; this.sessions.clear(); } });
        this.cdp = c;
        resolve(c);
      });
      ws.addEventListener("error", () => reject(new Error(`${target.browser} refused the connection (Allow was declined, or remote debugging was turned off)`)));
      ws.addEventListener("close", () => reject(new Error(`${target.browser} closed the connection before it was allowed`)));
    });
    this.connecting = connecting;
    connecting.then(() => { if (this.connecting === connecting) this.connecting = null; }, () => { if (this.connecting === connecting) this.connecting = null; });
    return this.waitConnect(target.browser);
  }

  waitConnect(name: string): Promise<Cdp> {
    const p = this.connecting!;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`ALLOW: waiting for the owner to click Allow in ${name}; it asks once when Apollo connects. Try again after allowing.`)), 45_000);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  async pages(cdp: Cdp): Promise<{ targetId: string; title: string; url: string; profile?: string }[]> {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return (targetInfos as any[]).filter((t) => t.type === "page" && !String(t.url).startsWith("devtools://"));
  }

  async session(cdp: Cdp, targetId: string): Promise<string> {
    const have = this.sessions.get(targetId);
    if (have) return have;
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    this.sessions.set(targetId, sessionId);
    return sessionId;
  }

  async tabList(cdp: Cdp, thread: string): Promise<string> {
    const pages = await this.pages(cdp);
    const cur = this.current.get(thread);
    if (!pages.length) return "No tabs are open.";
    const line = (p: (typeof pages)[number]) => `tab ${shortId(p.targetId)}  ${p.title || "(untitled)"} — ${p.url}${p.targetId === cur ? "  [current]" : ""}${this.opened.has(p.targetId) ? "  [opened by Apollo]" : ""}`;
    const profiles = [...new Set(pages.map((p) => p.profile ?? ""))];
    if (profiles.length < 2) return pages.map(line).join("\n");
    // Each browser profile is its own logged-in identity: tabs are listed under it, and {"open", "profile"} picks one.
    return profiles.map((name) => [`Profile "${name}":`, ...pages.filter((p) => (p.profile ?? "") === name).map((p) => `  ${line(p)}`)].join("\n")).join("\n");
  }

  async resolveTab(cdp: Cdp, req: Request, thread: string): Promise<string> {
    const pages = await this.pages(cdp);
    if (req.tab) {
      const want = req.tab.toLowerCase().replace(/^tab\s+/, "").trim();
      const hit = pages.filter((p) => p.targetId.toLowerCase().startsWith(want));
      if (hit.length !== 1) throw new Error(`${hit.length ? "more than one tab starts with" : "no open tab is"} "${req.tab}". Open tabs:\n${await this.tabList(cdp, thread)}`);
      this.current.set(thread, hit[0]!.targetId);
      return hit[0]!.targetId;
    }
    const cur = this.current.get(thread);
    if (cur && pages.some((p) => p.targetId === cur)) return cur;
    throw new Error(`No tab chosen yet. Pass tab (from this list) or open one with an {"open": url} step.\n${await this.tabList(cdp, thread)}`);
  }

  async evaluate(cdp: Cdp, sid: string, fn: Function | string, arg?: unknown, timeoutMs = 20_000): Promise<any> {
    const expression = typeof fn === "string" ? fn : `(${fn.toString()})(${JSON.stringify(arg ?? {})})`;
    const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sid, timeoutMs);
    if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value;
  }

  /**
   * Waits for the page to load and its DOM to stay still for 400 ms (giving up on stillness after `max`), polling from
   * here rather than with page timers, which a background tab throttles.
   */
  async settle(cdp: Cdp, sid: string, max = 4000): Promise<void> {
    const start = Date.now();
    let lastN = -1;
    let stillSince = Date.now();
    while (Date.now() - start < 15_000) {
      let s: { ready: string; n: number } | undefined;
      try { s = await this.evaluate(cdp, sid, SETTLE_PROBE, undefined, 3000); } catch { s = undefined; } // navigating
      if (s && s.ready !== "loading") {
        if (s.n !== lastN) { lastN = s.n; stillSince = Date.now(); }
        else if (Date.now() - stillSince >= 400) return;
        if (Date.now() - start >= max && s.ready === "complete") return;
      }
      await sleep(120);
    }
  }

  /** Real mouse input; a tab behind others may hold it, so each event gives up after a few seconds (callers fall back). */
  async mouse(cdp: Cdp, sid: string, x: number, y: number, click = true): Promise<void> {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid, INPUT_MS);
    if (!click) return;
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, sid, INPUT_MS);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, sid, INPUT_MS);
  }

  async hidden(cdp: Cdp, sid: string): Promise<boolean> {
    return (await this.evaluate(cdp, sid, "document.visibilityState", undefined, 3000).catch(() => "visible")) !== "visible";
  }

  async key(cdp: Cdp, sid: string, spec: string): Promise<void> {
    const k = keyOf(spec);
    if (!k) throw new Error(`unknown key "${spec}" (use names like Enter, Tab, Escape, ArrowDown, Ctrl+A, or one character)`);
    const synthetic = () => this.evaluate(cdp, sid, pageKey, { key: k.key, code: k.code, keyCode: k.keyCode, text: k.text });
    if (await this.hidden(cdp, sid)) return void (await synthetic());
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
    try {
      await cdp.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) }, sid, INPUT_MS);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid, INPUT_MS);
    } catch {
      await synthetic();
    }
  }

  async snapshotText(cdp: Cdp, sid: string, mode: string, max: number, selector?: string): Promise<string> {
    const s = await this.evaluate(cdp, sid, pageSnapshot, { mode, root: selector, max });
    if (s?.error) throw new Error(s.error);
    const where = s.h > s.vh ? `  (scrolled ${s.y} of ${Math.max(0, s.h - s.vh)} px)` : "";
    return `Page: ${s.title || "(untitled)"} — ${s.url}${where}\n${s.text || "(nothing visible)"}${s.cut ? `\n… cut at ${max} characters: narrow it with selector, or scroll and look again` : ""}`;
  }

  stopped(done: string[], i: number, what: string, rest: Step[]): Reply {
    return {
      ok: true,
      text: [...done, `■ Stopped before step ${i + 1}: ${what} looks like it submits, buys, sends, posts or deletes, so the owner approves it first. Run these steps with live_browser_submit and a one-line summary: ${JSON.stringify(rest)}`].join("\n"),
    };
  }

  async act(cdp: Cdp, req: Request, thread: string): Promise<Reply> {
    const steps = req.steps ?? [];
    if (!steps.length) return { ok: false, text: "", error: "no steps" };
    const done: string[] = [];
    let targetId: string | null = null;
    // The owner watches the work: the tab acted on comes to the front once per call, unless they asked for background.
    let shown = req.background === true;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      const label = JSON.stringify(s).slice(0, 120);
      try {
        if (typeof s.open === "string") {
          if (!okUrl(s.open)) throw new Error("only http(s) URLs can be opened");
          const profile = typeof s.profile === "string" ? s.profile : req.profile;
          const r = await cdp.send("Target.createTarget", { url: s.open, background: req.background === true && s.activate !== true, profile, near: targetId ?? this.current.get(thread) });
          targetId = r.targetId as string;
          shown = true;
          this.opened.add(targetId);
          this.current.set(thread, targetId);
          await this.settle(cdp, await this.session(cdp, targetId));
          const where = cdp instanceof ExtensionHub && cdp.profiles().length > 1 ? ` (profile "${cdp.profileOf(targetId)}")` : "";
          done.push(`✓ opened ${s.open} in new tab ${shortId(targetId)}${where}`);
          continue;
        }
        if (typeof s.fetch === "string") {
          // Reads (GET, HEAD) run here; a request that changes something stops for the owner, like a risky click.
          const method = (typeof s.method === "string" ? s.method : "GET").toUpperCase();
          if (!READ_METHODS.has(method) && !req.allowRisky) return this.stopped(done, i, `a ${method} request to ${s.fetch.slice(0, 100)}`, steps.slice(i));
          const tid: string = targetId ?? (targetId = await this.resolveTab(cdp, req, thread));
          const headers = s.headers && typeof s.headers === "object" && !Array.isArray(s.headers) ? Object.fromEntries(Object.entries(s.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;
          const body = typeof s.body === "string" ? s.body : s.body !== undefined ? JSON.stringify(s.body) : undefined;
          const max = clampMax(typeof s.maxChars === "number" ? s.maxChars : 8000);
          const r = await this.evaluate(cdp, await this.session(cdp, tid), pageFetch, { url: s.fetch, method, headers, body, max }, 60_000);
          if (r?.error) throw new Error(`the page could not make the request: ${r.error} (a request to another site is limited by that site's CORS rules; open a tab on its own site first)`);
          done.push(`✓ ${method} ${r.url} → ${r.status}${r.type ? ` (${r.type})` : ""}, ${r.length} characters in ${r.ms} ms`, r.text + (r.cut ? `\n… cut at ${max} characters (maxChars on the step raises it)` : ""));
          continue;
        }
        const tid: string = targetId ?? (targetId = await this.resolveTab(cdp, req, thread));
        if (!shown) {
          shown = true;
          await cdp.send("Target.activateTarget", { targetId: tid }).catch(() => {});
        }
        const sid = await this.session(cdp, tid);
        if (typeof s.navigate === "string") {
          if (!okUrl(s.navigate)) throw new Error("only http(s) URLs can be opened");
          await cdp.send("Page.navigate", { url: s.navigate }, sid);
          await this.settle(cdp, sid);
          done.push(`✓ went to ${s.navigate}`);
        } else if (typeof s.click === "string") {
          const t = await this.evaluate(cdp, sid, pageTarget, { ref: s.click });
          if (t.error) throw new Error(t.error);
          const risk = req.allowRisky ? null : riskOf("click", t.info);
          if (risk) return this.stopped(done, i, `clicking ${risk}`, steps.slice(i));
          const domClick = () => this.evaluate(cdp, sid, pageAct, { ref: s.click, kind: "click" });
          if (t.covered || t.hidden) await domClick();
          else await this.mouse(cdp, sid, t.x, t.y).catch(domClick);
          await this.settle(cdp, sid);
          done.push(`✓ clicked [${s.click}] ${t.info.role} "${t.info.name}"`);
        } else if (typeof s.type === "string") {
          const text = String(s.text ?? "");
          const t = await this.evaluate(cdp, sid, pageTarget, { ref: s.type, focus: true, clear: s.clear !== false });
          if (t.error) throw new Error(t.error);
          const viaPage = () => this.evaluate(cdp, sid, pageAct, { ref: s.type, kind: "type", value: text });
          if (text && t.hidden) await viaPage();
          else if (text) await cdp.send("Input.insertText", { text }, sid, INPUT_MS).catch(viaPage);
          done.push(`✓ typed ${text.length} characters into [${s.type}] "${t.info.name}"`);
          if (s.submit === true) {
            const risk = req.allowRisky ? null : riskOf("enter", await this.evaluate(cdp, sid, pageFocused));
            if (risk) return this.stopped(done, i, `pressing ${risk}`, [{ press: "Enter" }, ...steps.slice(i + 1)]);
            await this.key(cdp, sid, "Enter");
            await this.settle(cdp, sid);
            done.push("✓ pressed Enter");
          }
        } else if (typeof s.press === "string") {
          if (/(^|\+)enter$/i.test(s.press) && !/shift\+/i.test(s.press) && !req.allowRisky) {
            const risk = riskOf("enter", await this.evaluate(cdp, sid, pageFocused));
            if (risk) return this.stopped(done, i, `pressing ${risk}`, steps.slice(i));
          }
          await this.key(cdp, sid, s.press);
          await this.settle(cdp, sid, 2000);
          done.push(`✓ pressed ${s.press}`);
        } else if (typeof s.select === "string") {
          const r = await this.evaluate(cdp, sid, pageAct, { ref: s.select, kind: "select", value: String(s.value ?? "") });
          if (r.error) throw new Error(r.error);
          await this.settle(cdp, sid, 2000);
          done.push(`✓ chose "${r.chose}" in [${s.select}]`);
        } else if (typeof s.hover === "string") {
          const t = await this.evaluate(cdp, sid, pageTarget, { ref: s.hover });
          if (t.error) throw new Error(t.error);
          const viaPage = () => this.evaluate(cdp, sid, pageAct, { ref: s.hover, kind: "hover" });
          if (t.hidden) await viaPage();
          else await this.mouse(cdp, sid, t.x, t.y, false).catch(viaPage);
          await this.settle(cdp, sid, 1500);
          done.push(`✓ hovered [${s.hover}]`);
        } else if (s.scroll !== undefined) {
          const v = String(s.scroll);
          if (/^e\d+$/.test(v)) {
            const t = await this.evaluate(cdp, sid, pageTarget, { ref: v });
            if (t.error) throw new Error(t.error);
          } else if (v === "top" || v === "bottom") {
            await this.evaluate(cdp, sid, `(()=>{const e=document.scrollingElement||document.documentElement;e.scrollTo(0,${v === "top" ? "0" : "e.scrollHeight"})})()`);
          } else {
            // Through the page, so it works in a tab behind others; it scrolls a web app's inner panel when one is in the middle.
            await this.evaluate(cdp, sid, pageScroll, { dir: v });
          }
          await this.settle(cdp, sid, 1500);
          done.push(`✓ scrolled ${v}`);
        } else if (s.wait !== undefined) {
          const ms = Math.min(15_000, Math.max(0, Number(s.wait) || 0));
          await sleep(ms);
          done.push(`✓ waited ${ms} ms`);
        } else if (typeof s.waitFor === "string") {
          const until = Date.now() + 15_000;
          let found = false;
          while (!found && Date.now() < until) {
            found = await this.evaluate(cdp, sid, `(document.body&&document.body.innerText||"").includes(${JSON.stringify(s.waitFor)})`, undefined, 3000).catch(() => false);
            if (!found) await sleep(200);
          }
          if (!found) throw new Error(`"${s.waitFor}" did not appear within 15 s`);
          done.push(`✓ "${s.waitFor}" appeared`);
        } else if (s.back === true || s.forward === true) {
          await this.evaluate(cdp, sid, s.back ? "history.back()" : "history.forward()");
          await sleep(150);
          await this.settle(cdp, sid);
          done.push(`✓ went ${s.back ? "back" : "forward"}`);
        } else if (s.activate === true) {
          await cdp.send("Target.activateTarget", { targetId: tid });
          done.push(`✓ brought tab ${shortId(tid)} to the front`);
        } else if (s.close === true) {
          if (!this.opened.has(tid)) throw new Error("only tabs Apollo opened can be closed; the owner's own tabs stay open");
          await cdp.send("Target.closeTarget", { targetId: tid });
          this.opened.delete(tid);
          this.current.delete(thread);
          this.sessions.delete(tid);
          targetId = null;
          done.push(`✓ closed tab ${shortId(tid)}`);
        } else throw new Error(`unknown step; use ${STEP_NAMES}`);
      } catch (e) {
        return { ok: false, text: done.join("\n"), error: `step ${i + 1} ${label} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const mode = req.snapshot ?? "interactive";
    const cur = targetId ?? this.current.get(thread);
    if (mode !== "none" && cur) done.push("", await this.snapshotText(cdp, await this.session(cdp, cur), mode, clampMax(req.maxChars)));
    return { ok: true, text: done.join("\n") };
  }

  async handle(req: Request): Promise<Reply> {
    this.last = Date.now();
    if (typeof req.idleMinutes === "number" && req.idleMinutes > 0) this.idleMs = req.idleMinutes * 60_000;
    const thread = req.thread ?? "default";
    const cdp = await this.browser(req);
    switch (req.op) {
      case "tabs":
        return { ok: true, text: `Connected to ${this.browserName}.\n${await this.tabList(cdp, thread)}` };
      case "snapshot": {
        const sid = await this.session(cdp, await this.resolveTab(cdp, req, thread));
        return { ok: true, text: await this.snapshotText(cdp, sid, req.mode ?? "interactive", clampMax(req.maxChars), req.selector) };
      }
      case "act":
        return this.act(cdp, req, thread);
      case "screenshot": {
        const tid = await this.resolveTab(cdp, req, thread);
        if (req.background !== true) await cdp.send("Target.activateTarget", { targetId: tid }).catch(() => {});
        const sid = await this.session(cdp, tid);
        let shot: { data: string };
        try {
          shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 70, captureBeyondViewport: req.full === true }, sid, 8000);
        } catch (e) {
          throw new Error(`${e instanceof Error ? e.message : e}. A tab behind others may not draw: bring it to the front with an {"activate": true} step first.`);
        }
        const file = join(DIR, "shots", `${Date.now()}.jpg`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, Buffer.from(shot.data, "base64"));
        return { ok: true, text: `Screenshot of tab ${shortId(tid)}`, image: file };
      }
      case "secrets":
        return this.secrets(cdp, req);
      default:
        return { ok: false, text: "", error: `unknown op ${String(req.op)}` };
    }
  }

  /** One site's cookies from the browser itself, into private files; the reply names them but never shows a value. */
  async secrets(cdp: Cdp, req: Request): Promise<Reply> {
    const site = siteOf(req.site ?? "");
    if (!site) return { ok: false, text: "", error: "site must be one host name, such as roblox.com (a URL is fine too)" };
    const pages = await this.pages(cdp);
    const want = req.profile?.trim().toLowerCase();
    const inProfile = want ? pages.filter((p) => (p.profile ?? "").toLowerCase() === want || (p.profile ?? "").toLowerCase().includes(want)) : pages;
    if (want && !inProfile.length) throw new Error(`no connected browser profile is "${req.profile}". Profiles: ${[...new Set(pages.map((p) => p.profile ?? ""))].join(", ")}`);
    const host = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
    // A tab already on the site, else any web tab of that profile, else a blank one opened (behind) and closed again.
    let tab = inProfile.find((p) => cookieMatches(host(p.url), site)) ?? inProfile.find((p) => /^https?:/i.test(p.url));
    let openedHere: string | null = null;
    if (!tab) {
      const r = await cdp.send("Target.createTarget", { url: "about:blank", background: true, profile: req.profile });
      openedHere = String(r.targetId);
      tab = { targetId: openedHere, title: "", url: "about:blank" };
    }
    const profile = cdp instanceof ExtensionHub ? cdp.profileOf(tab.targetId) : null;
    let all: BrowserCookie[] | null = null;
    try {
      const sid = await this.session(cdp, tab.targetId);
      const tries: [string, Record<string, unknown>][] = [["Storage.getCookies", {}], ["Network.getAllCookies", {}], ["Network.getCookies", { urls: [`https://${site}/`, `http://${site}/`] }]];
      for (const [method, params] of tries) {
        try {
          const r = await cdp.send(method, params, sid, 15_000);
          if (Array.isArray(r?.cookies)) { all = r.cookies as BrowserCookie[]; break; }
        } catch { /* next way */ }
      }
    } finally {
      if (openedHere) await cdp.send("Target.closeTarget", { targetId: openedHere }).catch(() => {});
    }
    if (!all) throw new Error("the browser would not hand over its cookies for this tab");
    const names = req.names?.length ? new Set(req.names) : null;
    const picked = all.filter((c) => cookieMatches(c.domain, site) && (!names || names.has(c.name)));
    const account = profile ? ` in profile "${profile}"` : "";
    if (!picked.length) return { ok: true, text: `No cookies for ${site}${account}${names ? ` named ${[...names].join(", ")}` : ""}: nothing was written. Is that profile logged in to the site?` };

    const ttl = Math.min(1440, Math.max(1, Math.round(req.ttlMinutes ?? 60)));
    const until = Date.now() + ttl * 60_000;
    mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
    const base = join(SECRETS_DIR, `${until}-${site}-${randomBytes(4).toString("hex")}`);
    writeFileSync(`${base}.json`, JSON.stringify(picked, null, 2), { mode: 0o600 });
    writeFileSync(`${base}.cookies.txt`, netscapeJar(picked), { mode: 0o600 });
    const when = (c: BrowserCookie) => (c.session || !(c.expires > 0) ? "session" : new Date(c.expires * 1000).toISOString().slice(0, 10));
    return {
      ok: true,
      text: [
        `${picked.length} cookie${picked.length === 1 ? "" : "s"} for ${site}${account}, written to private files (values are not shown here):`,
        ...picked.map((c) => `  ${c.name}  ${c.domain}${c.path}  ${[c.httpOnly && "httpOnly", c.secure && "secure", c.sameSite].filter(Boolean).join(" ")}  expires ${when(c)}`),
        `JSON (for requests and scripts): ${base}.json`,
        `cookies.txt (curl -b, Python http.cookiejar.MozillaCookieJar): ${base}.cookies.txt`,
        `Both are deleted in ${ttl} min, or sooner when the helper lets go of the browser. Use them from a script; never print, log or paste a value.`,
      ].join("\n"),
    };
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = netConnect({ host: "127.0.0.1", port });
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.setTimeout(800, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

function serve(): void {
  mkdirSync(DIR, { recursive: true });
  const token = randomBytes(24).toString("hex");
  const d = new Daemon();
  const server = createServer((req, res) => {
    const reply = (r: Reply) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(r)); };
    if (req.method !== "POST" || req.headers["x-apollo-token"] !== token) { res.writeHead(403).end(); return; }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: Request;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { reply({ ok: false, text: "", error: "bad request" }); return; }
      const op: string = body.op;
      if (op === "ping") { reply({ ok: true, text: "pong" }); return; }
      if (op === "quit") { reply({ ok: true, text: "bye" }); setTimeout(() => process.exit(0), 50); return; }
      d.handle(body).then(reply, (e) => reply({ ok: false, text: "", error: e instanceof Error ? e.message : String(e) }));
    });
  });
  // The Apollo Browser extension dials in here. Only its own origin is let in: a web page cannot fake the Origin header.
  server.on("upgrade", (req, sock) => {
    const key = req.headers["sec-websocket-key"];
    if (req.url !== "/extension" || req.headers.origin !== `chrome-extension://${EXTENSION_ID}` || typeof key !== "string") {
      sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${WsPeer.acceptKey(key)}\r\n\r\n`);
    d.attachExtension(new ExtensionCdp(new WsPeer(sock)));
  });
  let tries = 0;
  server.on("error", (e: NodeJS.ErrnoException) => {
    // An older helper may still be letting go of the port: try again for a few seconds.
    if (e.code === "EADDRINUSE" && ++tries < 20) setTimeout(() => server.listen(EXTENSION_PORT, "127.0.0.1"), 300);
    else process.exit(1);
  });
  server.on("listening", () => {
    const tmp = `${STATE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ port: EXTENSION_PORT, token, pid: process.pid, version: VERSION } satisfies State), { mode: 0o600 });
    renameSync(tmp, STATE);
  });
  server.listen(EXTENSION_PORT, "127.0.0.1");
  // Leaves after the idle time, so the browser stops being controlled; the next call starts a fresh helper.
  setInterval(() => {
    // Orphaned (its state file gone or naming another helper): no client can reach it, and it would hold the port the
    // extension dials so no new helper could start. Leave, and the next call starts a fresh one.
    const orphaned = readState()?.pid !== process.pid;
    if (!orphaned && Date.now() - d.last <= d.idleMs) return;
    d.cdp?.close();
    d.hub.close();
    sweepSecrets(true);
    if (readState()?.pid === process.pid) rmSync(STATE, { force: true });
    process.exit(0);
  }, 30_000);
  // Approved secrets live only as long as asked: expired files go every minute, and any left by a crash at start.
  sweepSecrets();
  setInterval(() => sweepSecrets(), 60_000).unref();
  // Screenshots are handed to Apollo at once; anything older than an hour goes.
  setInterval(() => {
    const dir = join(DIR, "shots");
    try {
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const p = join(dir, name);
        if (Date.now() - statSync(p).mtimeMs > 3_600_000) rmSync(p, { force: true });
      }
    } catch { /* best effort */ }
  }, 600_000).unref();
}

/* ---------------------------------------------------------------- entry ----------------------------------------- */

const [, script, mode, arg] = process.argv;
if (/helper(-[0-9a-f]+)?\.m?js$/.test(script ?? "")) {
  if (mode === "serve") serve();
  else if (mode === "call" && arg) void client(arg);
  else { process.stderr.write("usage: helper.mjs call <base64 json> | serve\n"); process.exitCode = 2; }
}
