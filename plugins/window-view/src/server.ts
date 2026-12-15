import { lstat, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { definePlugin } from "@apollo/plugin-sdk";
import { bounded } from "./body.js";

const WINDOW_LIMIT = 100;
const IMAGE_LIMIT = 1024 * 1024;
const JSON_LIMIT = 64 * 1024;
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid window request");
  return value as Record<string, unknown>;
};
const string = (p: Record<string, unknown>, key: string, max = 256): string => {
  const value = p[key];
  if (typeof value !== "string" || !value || value.length > max) throw new Error(`invalid ${key}`);
  return value;
};
const tailnet = (hostname: string): boolean => {
  const parts = hostname.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127 &&
    parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
};

async function hosts(settings: Record<string, unknown>): Promise<Map<string, { url: URL; token: string }>> {
  if (settings.hosts === undefined) return new Map();
  if (!Array.isArray(settings.hosts) || settings.hosts.length > 32) throw new Error("invalid window host list");
  const found = new Map<string, { url: URL; token: string }>();
  for (const entry of settings.hosts) {
    const h = record(entry);
    const connectionId = string(h, "connectionId", 80);
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(connectionId) || found.has(connectionId)) throw new Error("invalid window connection id");
    const rawUrl = string(h, "url", 500);
    if (!URL.canParse(rawUrl)) throw new Error("invalid window helper URL");
    const url = new URL(rawUrl);
    if (!/^(http:|https:)$/.test(url.protocol) || !url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
        !(["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || tailnet(url.hostname)))
      throw new Error("window helper must bind loopback or a Tailscale IPv4 address with an explicit port");
    const tokenFile = string(h, "tokenFile", 1024);
    if (!isAbsolute(tokenFile)) throw new Error("window helper token file must be absolute");
    const info = await lstat(tokenFile);
    if (!info.isFile() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (process.platform !== "win32" && (info.mode & 0o077)))
      throw new Error("window helper token file must be private and owner-owned");
    const token = (await readFile(tokenFile, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error("invalid window helper token");
    found.set(connectionId, { url, token });
  }
  return found;
}

class WindowView {
  constructor(private readonly configured: Map<string, { url: URL; token: string }>) {}
  private async request(connectionId: string, path: string, body?: object, image = false): Promise<Buffer> {
    const host = this.configured.get(connectionId);
    if (!host) throw new Error("No window capture helper configured for this connection");
    const url = new URL(path, host.url);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 6_000);
    try {
      const res = await fetch(url, {
        method: body ? "POST" : "GET", redirect: "error", signal: abort.signal, cache: "no-store",
        headers: { Authorization: `Bearer ${host.token}`, Connection: "close", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    if (!res.ok) {
      const error = await bounded(res, 4096).then((bytes) => JSON.parse(bytes.toString("utf8")) as unknown, () => null).catch(() => null);
      const code = error && typeof error === "object" && !Array.isArray(error) && typeof (error as Record<string, unknown>).error === "string"
        ? (error as Record<string, string>).error.slice(0, 80) : "unavailable";
      throw new Error(`window helper ${res.status}: ${code}`);
    }
    if (image && !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("image/jpeg")) throw new Error("window helper did not return JPEG");
    if (!image && !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw new Error("window helper did not return JSON");
      return await bounded(res, image ? IMAGE_LIMIT : JSON_LIMIT);
    } finally { clearTimeout(timer); }
  }
  private async json(connectionId: string, path: string, body?: object): Promise<Record<string, unknown>> {
    return record(JSON.parse((await this.request(connectionId, path, body)).toString("utf8")));
  }
  health(p: Record<string, unknown>) { return this.json(string(p, "connectionId"), "/health"); }
  async windows(p: Record<string, unknown>) {
    const response = await this.json(string(p, "connectionId"), "/windows");
    if (!Array.isArray(response.windows)) throw new Error("invalid window list");
    return { windows: response.windows.slice(0, WINDOW_LIMIT).flatMap((raw) => {
      try {
        const w = record(raw);
        const id = string(w, "id", 120);
        const app = string(w, "app", 65_536), title = string(w, "title", 65_536);
        const width = w.width, height = w.height;
        if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > 16384 ||
            typeof height !== "number" || !Number.isInteger(height) || height < 1 || height > 16384) return [];
        return [{ id, app: Array.from(app).slice(0, 150).join(""), title: Array.from(title).slice(0, 300).join(""), width, height }];
      } catch { return []; }
    }) };
  }
  async snapshot(p: Record<string, unknown>) {
    const id = string(p, "windowId", 120);
    const width = p.maxWidth === undefined ? 1280 : p.maxWidth;
    if (typeof width !== "number" || !Number.isInteger(width) || width < 64 || width > 3840) throw new Error("invalid capture width");
    const image = await this.request(string(p, "connectionId"), `/snapshot?window=${encodeURIComponent(id)}&maxWidth=${width}`, undefined, true);
    return { mimeType: "image/jpeg", dataBase64: image.toString("base64") };
  }
  async controlOpen(p: Record<string, unknown>) {
    const result = await this.json(string(p, "connectionId"), "/control/open", { window: string(p, "windowId", 120) });
    if (typeof result.token !== "string" || !/^[a-f0-9]{64}$/.test(result.token) || typeof result.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(result.expiresAt))) throw new Error("invalid window control lease");
    return { token: result.token, expiresAt: result.expiresAt };
  }
  async controlInput(p: Record<string, unknown>) {
    const seq = p.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new Error("invalid window control sequence");
    const event = record(p.event);
    if (!["click", "scroll", "key", "text"].includes(String(event.type))) throw new Error("invalid window input event");
    const input = { token: string(p, "token", 64), seq, event };
    if (Buffer.byteLength(JSON.stringify(input)) > 16 * 1024) throw new Error("window input too large");
    return this.json(string(p, "connectionId"), "/control/input", input);
  }
  controlClose(p: Record<string, unknown>) { return this.json(string(p, "connectionId"), "/control/close", { token: string(p, "token", 64) }); }
}

let view: WindowView;
definePlugin({
  activate: async (ctx) => { view = new WindowView(await hosts(ctx.settings)); },
  rpc: {
    health: async (p) => view.health(record(p)),
    windows: async (p) => view.windows(record(p)),
    snapshot: async (p) => view.snapshot(record(p)),
    "control/open": async (p) => view.controlOpen(record(p)),
    "control/input": async (p) => view.controlInput(record(p)),
    "control/close": async (p) => view.controlClose(record(p)),
  },
});
