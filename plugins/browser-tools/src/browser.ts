// Headless Edge/Chromium driven over the Chrome DevTools Protocol on a private pipe
// (--remote-debugging-pipe): no debugging port, no npm browser driver, and a throwaway
// profile so the user's own browser windows, tabs and cookies are never touched.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ToolContext, ToolHandler, ToolResult } from "@apollo/plugin-sdk";

type Json = Record<string, any>;
type Input = Record<string, unknown>;

const LAUNCH_TIMEOUT_MS = 15_000;
const CLICK_SETTLE_MS = 500;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_EXTRACT_CHARS = 100_000;
const MAX_LINKS = 200;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // matches the core attachment ingress cap
const MAX_FULLPAGE_PX = 16_384;
const VIEWPORT = { width: 1280, height: 800 };
export const PROFILE_ROOT = join(tmpdir(), "apollo-browser");

export interface BrowserOptions {
  executablePath: string;
  maxPages: number;
  timeoutMs: number;
  maxExtractChars: number;
  /** Directory screenshots are written to. */
  outputDir: string;
  /** Close the browser after this long without a tool call. */
  idleMs: number;
}

/** Windows env names are case-insensitive only on the live `process.env`; copied env objects keep the original casing. */
const winEnv = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.entries(env).find(([k, v]) => k.toLowerCase() === name.toLowerCase() && v)?.[1];

export const browserCandidates = (env: NodeJS.ProcessEnv): string[] => {
  if (process.platform === "win32") {
    // Env-derived roots first, then the standard install roots for hosts that pass a trimmed env.
    const drive = winEnv(env, "SystemDrive") ?? "C:";
    const roots = [
      winEnv(env, "ProgramFiles(x86)"),
      winEnv(env, "ProgramFiles"),
      winEnv(env, "LocalAppData"),
      `${drive}\\Program Files (x86)`,
      `${drive}\\Program Files`,
    ].filter((r): r is string => !!r);
    return [...new Set(roots)].flatMap((r) => [
      join(r, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(r, "Google", "Chrome", "Application", "chrome.exe"),
      join(r, "Chromium", "Application", "chrome.exe"),
      join(r, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ]);
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
  }
  return ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser"].map((n) => `/usr/bin/${n}`);
};

/** The configured browser executable, else the first installed Edge/Chrome/Chromium; null if none. */
export function findBrowser(explicit = "", env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`browser executablePath does not exist: ${explicit}`);
    return explicit;
  }
  return browserCandidates(env).find((p) => existsSync(p)) ?? null;
}

const clampInt = (v: unknown, def: number, min: number, max: number) =>
  typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : def;

/** Plugin settings + env ⇒ options. Throws a configuration error when no browser is available. */
export function browserOptions(settings: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): BrowserOptions {
  const executablePath = findBrowser(typeof settings.executablePath === "string" ? settings.executablePath : "", env);
  if (!executablePath) {
    throw new Error("Browsing needs Chrome, Edge, Brave or Chromium. Install one, or choose its executable in Settings → Plugins → browser-tools.");
  }
  const home = env.APOLLO_HOME || join(homedir(), ".apollo");
  return {
    executablePath,
    maxPages: clampInt(settings.maxPages, 8, 1, 16),
    timeoutMs: clampInt(settings.timeoutMs, 30_000, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxExtractChars: clampInt(settings.maxExtractChars, 20_000, 1_000, MAX_EXTRACT_CHARS),
    outputDir: typeof settings.outputDir === "string" && settings.outputDir ? settings.outputDir : join(home, "blobs", "browser-tools"),
    idleMs: clampInt(settings.idleMs, 300_000, 10_000, 3_600_000),
  };
}

/** Only http(s) pages may be opened or remain open; file:, data:, javascript:, chrome: etc. are refused. */
export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`URL scheme ${url.protocol} is not allowed; use http or https`);
  return url;
}

// ---------- CDP over pipe ----------

class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve(v: Json): void; reject(e: Error): void }>();
  private listeners = new Set<(m: Json) => void>();
  private buf = "";
  closed = false;

  constructor(private out: Writable, inp: Readable) {
    inp.setEncoding("utf8");
    inp.on("data", (chunk: string) => {
      this.buf += chunk;
      for (let i = this.buf.indexOf("\0"); i >= 0; i = this.buf.indexOf("\0")) {
        const msg = JSON.parse(this.buf.slice(0, i)) as Json;
        this.buf = this.buf.slice(i + 1);
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p?.reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ""}`));
          else p?.resolve(msg.result ?? {});
        } else {
          for (const l of this.listeners) l(msg);
        }
      }
    });
    out.on("error", () => this.fail());
    inp.on("error", () => this.fail());
    inp.on("close", () => this.fail());
  }

  private fail() {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error("browser connection closed"));
    this.pending.clear();
  }

  send(method: string, params: Json = {}, sessionId?: string, timeoutMs = MAX_TIMEOUT_MS): Promise<Json> {
    if (this.closed) return Promise.reject(new Error("browser connection closed"));
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`${method} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (v) => (clearTimeout(timer), resolve(v)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    return promise;
  }

  /** Resolves with the next `method` event for `sessionId`; rejects when `signal` aborts. */
  waitFor(method: string, sessionId: string, signal: AbortSignal): Promise<Json> {
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    if (signal.aborted) {
      reject(signal.reason);
      return promise;
    }
    const done = () => {
      this.listeners.delete(listener);
      signal.removeEventListener("abort", onAbort);
    };
    const listener = (m: Json) => {
      if (m.method === method && m.sessionId === sessionId) (done(), resolve(m.params ?? {}));
    };
    const onAbort = () => (done(), reject(signal.reason));
    this.listeners.add(listener);
    signal.addEventListener("abort", onAbort, { once: true });
    return promise;
  }
}

// ---------- Browser + pages ----------

interface Page {
  targetId: string;
  sessionId: string;
  /** The chat (or agent thread) that opened it: each owner has its own pages and page limit. */
  owner: string;
  /** Calls running on it; a busy page is not closed to make room. */
  busy: number;
}

/** All chats together never hold more pages than this, whatever the per-chat limit. */
const MAX_TOTAL_PAGES = 64;

interface Running {
  child: ChildProcess;
  cdp: Cdp;
  profile: string;
  onExit: () => void;
}

const removeProfile = (dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Edge helpers can hold files briefly after a kill; sweepProfiles retries on the next launch.
  }
};

/** Temporary profiles are `<PROFILE_ROOT>/<plugin pid>-<random>`; this removes those whose owning plugin process is gone. */
export function sweepProfiles(): void {
  for (const name of readdirSync(PROFILE_ROOT)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") removeProfile(join(PROFILE_ROOT, name));
    }
  }
}

export class Browser {
  private running: Running | null = null;
  private launching: Promise<Running> | null = null;
  private pages = new Map<string, Page>();
  private nextPage = 1;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(readonly opts: BrowserOptions) {}

  get pageIds(): string[] {
    return [...this.pages.keys()];
  }

  /** The pages one chat holds, least recently used first. */
  pageIdsOf(owner: string): string[] {
    return [...this.pages].filter(([, p]) => p.owner === owner).map(([id]) => id);
  }

  private async ensure(): Promise<Running> {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.close(), this.opts.idleMs);
    this.idleTimer.unref();
    if (this.running && !this.running.cdp.closed) return this.running;
    this.launching ??= this.launch().finally(() => (this.launching = null));
    return this.launching;
  }

  private async launch(): Promise<Running> {
    mkdirSync(PROFILE_ROOT, { recursive: true, mode: 0o700 });
    sweepProfiles();
    const profile = mkdtempSync(join(PROFILE_ROOT, `${process.pid}-`));
    const child = spawn(
      this.opts.executablePath,
      [
        `--user-data-dir=${profile}`,
        "--headless=new",
        "--remote-debugging-pipe",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-features=Translate,msEdgeSidebarV2,msUndersideButton",
        "--mute-audio",
        "--hide-scrollbars",
        `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
    );
    // Host shutdown calls process.exit: kill synchronously, then retry the profile removal while Edge's helpers exit.
    const onExit = () => {
      child.kill();
      removeProfile(profile);
    };
    process.once("exit", onExit);
    const cdp = new Cdp(child.stdio[3] as Writable, child.stdio[4] as Readable);
    const run: Running = { child, cdp, profile, onExit };
    child.once("exit", () => {
      process.removeListener("exit", onExit);
      if (this.running === run) {
        this.running = null;
        this.pages.clear();
      }
      removeProfile(profile);
    });
    try {
      const started = Promise.withResolvers<void>();
      child.on("error", started.reject);
      child.once("exit", (code) => started.reject(new Error(`browser exited during startup (code ${code})`)));
      cdp.send("Browser.getVersion", {}, undefined, LAUNCH_TIMEOUT_MS).then(() => started.resolve(), started.reject);
      await started.promise;
    } catch (e) {
      child.kill();
      throw new Error(`could not start ${this.opts.executablePath}: ${(e as Error).message}`);
    }
    this.running = run;
    return run;
  }

  /** Close every page and the browser process; removes the temporary profile. */
  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const run = this.running;
    this.running = null;
    this.pages.clear();
    if (!run) return;
    const exited = Promise.withResolvers<void>();
    if (run.child.exitCode !== null || run.child.signalCode !== null) exited.resolve();
    else run.child.once("exit", () => exited.resolve());
    await run.cdp.send("Browser.close", {}, undefined, 2_000).catch(() => run.child.kill());
    const timer = setTimeout(() => run.child.kill(), 3_000);
    await exited.promise;
    clearTimeout(timer);
  }

  /** A page this owner holds, marked used: Map order is least recently used first. Another chat's page is unknown here. */
  private page(pageId: string, owner: string): Page {
    const p = this.pages.get(pageId);
    if (!p || p.owner !== owner) throw new Error(`unknown pageId ${pageId}; your open pages: ${this.pageIdsOf(owner).join(", ") || "none"}`);
    this.pages.delete(pageId);
    this.pages.set(pageId, p);
    return p;
  }

  /** Runs `fn` with the page held busy, so a parallel open in the same chat cannot close it underneath. */
  private async using<T>(pageId: string, owner: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const page = this.page(pageId, owner);
    page.busy++;
    try {
      return await fn(page);
    } finally {
      page.busy--;
    }
  }

  /** The least recently used idle page among `ids`. */
  private idle(ids: string[]): string | undefined {
    return ids.find((id) => this.pages.get(id)!.busy === 0);
  }

  private async newPage(run: Running, owner: string): Promise<{ id: string; evicted: string | null }> {
    // One chat's pages never close another chat's: each owner gets maxPages, and only the shared ceiling reaches across.
    // A chat whose pages are all mid-call goes over its limit for a moment rather than killing a load in flight.
    const own = this.pageIdsOf(owner);
    const evict = this.pages.size >= MAX_TOTAL_PAGES ? (this.idle(this.pageIds) ?? this.pageIds[0])
      : own.length >= this.opts.maxPages ? this.idle(own) : undefined;
    if (evict) {
      const old = this.pages.get(evict)!;
      this.pages.delete(evict);
      await run.cdp.send("Target.closeTarget", { targetId: old.targetId }).catch(() => {});
    }
    const { targetId } = await run.cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await run.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await run.cdp.send("Page.enable", {}, sessionId);
    await run.cdp.send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, sessionId);
    const id = `p${this.nextPage++}`;
    this.pages.set(id, { targetId, sessionId, owner, busy: 0 });
    return { id, evicted: evict ?? null };
  }

  private async evaluate<T>(run: Running, page: Page, expression: string, timeoutMs: number): Promise<T> {
    const r = await run.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page.sessionId, timeoutMs);
    if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value as T;
  }

  private async info(run: Running, page: Page, timeoutMs: number): Promise<{ url: string; title: string }> {
    const info = await this.evaluate<{ url: string; title: string }>(run, page, "({ url: location.href, title: document.title })", timeoutMs);
    if (!/^https?:/.test(info.url) && info.url !== "about:blank") {
      await run.cdp.send("Page.navigate", { url: "about:blank" }, page.sessionId).catch(() => {});
      throw new Error(`page left http(s) for ${info.url}; navigation reset to about:blank`);
    }
    return info;
  }

  async open(url: string, pageId: string | undefined, owner: string, timeoutMs: number, signal: AbortSignal) {
    const target = checkUrl(url);
    const run = await this.ensure();
    let id = pageId;
    let evicted: string | null = null;
    if (id === undefined) ({ id, evicted } = await this.newPage(run, owner));
    const pid = id;
    return this.using(pid, owner, async (page) => ({ evicted, ...(await this.navigate(run, page, pid, target, timeoutMs, signal)) }));
  }

  private async navigate(run: Running, page: Page, id: string, target: URL, timeoutMs: number, signal: AbortSignal) {
    const ac = new AbortController();
    const loaded = run.cdp
      .waitFor("Page.loadEventFired", page.sessionId, AbortSignal.any([ac.signal, signal, AbortSignal.timeout(timeoutMs)]))
      .then(() => true, () => false);
    try {
      const nav = await run.cdp.send("Page.navigate", { url: target.href }, page.sessionId, timeoutMs);
      if (nav.errorText) throw new Error(`navigation to ${target.href} failed: ${nav.errorText}`);
      const complete = nav.loaderId ? await loaded : true;
      signal.throwIfAborted();
      return { id, complete, ...(await this.info(run, page, timeoutMs)) };
    } finally {
      ac.abort();
    }
  }

  async extract(pageId: string, owner: string, selector: string | undefined, format: "text" | "html" | "links", maxChars: number, timeoutMs: number, offset = 0) {
    const run = await this.ensure();
    return this.using(pageId, owner, (page) => this.read(run, page, selector, format, maxChars, timeoutMs, offset));
  }

  private async read(run: Running, page: Page, selector: string | undefined, format: "text" | "html" | "links", maxChars: number, timeoutMs: number, offset = 0) {
    const info = await this.info(run, page, timeoutMs);
    const script = `((sel, fmt, maxLinks) => {
      const el = sel ? document.querySelector(sel) : (document.body ?? document.documentElement);
      if (!el) return null;
      if (fmt === "html") return el.outerHTML;
      if (fmt === "links") return Array.from(el.querySelectorAll("a[href]")).slice(0, maxLinks)
        .map((a) => (a.innerText || a.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 120) + " -> " + a.href).join("\\n");
      return el.innerText ?? el.textContent ?? "";
    })(${JSON.stringify(selector ?? null)}, ${JSON.stringify(format)}, ${MAX_LINKS})`;
    const text = await this.evaluate<string | null>(run, page, script, timeoutMs);
    if (text === null) throw new Error(`no element matches selector ${selector}`);
    if (offset > text.length && text.length > 0) throw new Error(`offset ${offset} is past the end of extracted text (${text.length} chars)`);
    return { ...info, total: text.length, offset, text: text.slice(offset, offset + maxChars) };
  }

  async click(pageId: string, owner: string, selector: string, timeoutMs: number, signal: AbortSignal) {
    const run = await this.ensure();
    return this.using(pageId, owner, (page) => this.press(run, page, selector, timeoutMs, signal));
  }

  private async press(run: Running, page: Page, selector: string, timeoutMs: number, signal: AbortSignal) {
    const box = await this.evaluate<{ x: number; y: number; w: number; h: number; tag: string } | null>(
      run,
      page,
      `((sel) => { const el = document.querySelector(sel); if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, tag: el.tagName.toLowerCase() }; })(${JSON.stringify(selector)})`,
      timeoutMs,
    );
    if (!box) throw new Error(`no element matches selector ${selector}`);
    if (box.w === 0 || box.h === 0) throw new Error(`element ${selector} is not visible`);
    const ac = new AbortController();
    const sig = AbortSignal.any([ac.signal, signal, AbortSignal.timeout(timeoutMs)]);
    const started = run.cdp
      .waitFor("Page.frameStartedLoading", page.sessionId, AbortSignal.any([sig, AbortSignal.timeout(CLICK_SETTLE_MS)]))
      .then(() => true, () => false);
    const loaded = run.cdp.waitFor("Page.loadEventFired", page.sessionId, sig).then(() => true, () => false);
    try {
      const mouse = { x: box.x, y: box.y, button: "left", clickCount: 1 };
      await run.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y }, page.sessionId, timeoutMs);
      await run.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse }, page.sessionId, timeoutMs);
      await run.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse }, page.sessionId, timeoutMs);
      const navigated = await started;
      const complete = navigated ? await loaded : true;
      signal.throwIfAborted();
      return { tag: box.tag, navigated, complete, ...(await this.info(run, page, timeoutMs)) };
    } finally {
      ac.abort();
    }
  }

  async screenshot(pageId: string, owner: string, fullPage: boolean, timeoutMs: number) {
    const run = await this.ensure();
    return this.using(pageId, owner, (page) => this.capture(run, page, fullPage, timeoutMs));
  }

  private async capture(run: Running, page: Page, fullPage: boolean, timeoutMs: number) {
    const info = await this.info(run, page, timeoutMs);
    const params: Json = { format: "png" };
    if (fullPage) {
      const m = await run.cdp.send("Page.getLayoutMetrics", {}, page.sessionId, timeoutMs);
      const size = m.cssContentSize ?? m.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.min(Math.ceil(size.width), MAX_FULLPAGE_PX), height: Math.min(Math.ceil(size.height), MAX_FULLPAGE_PX), scale: 1 };
    }
    const shot = await run.cdp.send("Page.captureScreenshot", params, page.sessionId, timeoutMs);
    const bytes = Buffer.from(shot.data as string, "base64");
    if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error(`screenshot is ${bytes.length} bytes, over the ${MAX_SCREENSHOT_BYTES} byte cap; retry without fullPage`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const path = saveBlob(this.opts.outputDir, `${sha256}.png`, bytes);
    return { ...info, path, mimeType: "image/png", bytes: bytes.length, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), sha256, dataBase64: shot.data as string };
  }
}

/** Content-addressed atomic write; returns the final path. */
export function saveBlob(dir: string, name: string, bytes: Buffer): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  if (!existsSync(path)) {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, path);
  }
  return path;
}

// ---------- Tool handlers ----------

const tool = (fn: (input: Input, ctx: ToolContext) => Promise<ToolResult>): ToolHandler => async (input, ctx) => {
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
    return await fn(input as Input, ctx);
  } catch (err) {
    return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
};

function str(input: Input, key: string, optional: true): string | undefined;
function str(input: Input, key: string): string;
function str(input: Input, key: string, optional = false): string | undefined {
  const v = input[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v === "") throw new Error(`${key} must be a non-empty string`);
  return v;
}

const int = (input: Input, key: string): number | undefined => {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${key} must be a positive integer`);
  return v;
};

export function createBrowserTools(browser: Browser): Record<string, ToolHandler> {
  const { opts } = browser;
  const timeout = (input: Input) => Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, int(input, "timeoutMs") ?? opts.timeoutMs));
  const header = (r: { id?: string; url: string; title: string }, pageId?: string) =>
    `pageId: ${r.id ?? pageId}\nurl: ${r.url}\ntitle: ${r.title}`;

  return {
    browser_open: tool(async (input, ctx) => {
      const r = await browser.open(str(input, "url"), str(input, "pageId", true), ctx.threadId, timeout(input), ctx.signal);
      const notes = [
        r.evicted ? `closed least recently used page ${r.evicted} (limit ${opts.maxPages} pages per chat)` : "",
        r.complete ? "" : "load event did not fire before the timeout; content may be partial",
      ].filter(Boolean);
      return { output: [header(r), ...notes].join("\n") };
    }),
    browser_extract: tool(async (input, ctx) => {
      const format = input.format ?? "text";
      if (format !== "text" && format !== "html" && format !== "links") throw new Error("format must be text, html or links");
      const maxChars = Math.min(int(input, "maxChars") ?? opts.maxExtractChars, MAX_EXTRACT_CHARS);
      const rawOffset = input.offset;
      const offset = rawOffset === undefined ? 0 : (typeof rawOffset === "number" && Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : (() => { throw new Error("offset must be an integer >= 0"); })());
      const pageId = str(input, "pageId");
      const r = await browser.extract(pageId, ctx.threadId, str(input, "selector", true), format, maxChars, timeout(input), offset);
      const end = r.offset + r.text.length;
      const cut = end < r.total
        ? (r.offset > 0 ? `\n[truncated: chars ${r.offset}–${end} of ${r.total}] (continue with offset=${end})` : `\n[truncated: ${r.text.length} of ${r.total} chars] (continue with offset=${end})`)
        : (r.offset > 0 ? `\n[chars ${r.offset}–${end} of ${r.total}]` : "");
      return { output: `${header(r, pageId)}\n\n${r.text}${cut}` };
    }),
    browser_click: tool(async (input, ctx) => {
      const pageId = str(input, "pageId");
      const selector = str(input, "selector");
      const r = await browser.click(pageId, ctx.threadId, selector, timeout(input), ctx.signal);
      const what = r.navigated ? (r.complete ? "navigated" : "navigation started; load event did not fire before the timeout") : "no navigation";
      return { output: `clicked <${r.tag}> ${selector} (${what})\n${header(r, pageId)}` };
    }),
    browser_screenshot: tool(async (input, ctx) => {
      const pageId = str(input, "pageId");
      const r = await browser.screenshot(pageId, ctx.threadId, input.fullPage === true, timeout(input));
      return {
        output: `${header(r, pageId)}\nscreenshot: ${r.path}\nmimeType: ${r.mimeType}\nbytes: ${r.bytes}\nsize: ${r.width}x${r.height}\nsha256: ${r.sha256}`,
        images: [{ name: `${r.sha256}.png`, mimeType: r.mimeType, dataBase64: r.dataBase64 }],
        locations: [r.path],
      };
    }),
  };
}
