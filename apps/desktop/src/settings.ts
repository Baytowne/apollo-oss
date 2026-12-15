import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_CORE_URL = "ws://127.0.0.1:7345/rpc";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_URL_LENGTH = 2048;
const MAX_TOKEN_LENGTH = 4096;
const MAX_DIMENSION = 100_000;

export interface DesktopSettings {
  coreUrl: string;
  token: string | null;
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

/** Sign-in tokens for the signed-in desktop session; `expiresAt` is epoch ms. */
export interface AuthSession {
  idToken: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  /** The issuer that minted it; absent in sessions saved before the core named its sign-in. */
  issuer?: string;
}

/** The slice of Electron's `safeStorage` this module needs; tests pass a fake. */
export interface SecretCodec {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface SettingsFile {
  coreUrl?: unknown;
  token?: unknown;
  tokenEncrypted?: unknown;
  bounds?: unknown;
  authEncrypted?: unknown;
  downloadFolders?: unknown;
}

const MAX_PATH_LENGTH = 1024;
/** A folder path this machine can use as a Save dialog's starting place: absolute, bounded, no control characters. */
export function validFolder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > MAX_PATH_LENGTH || /[\x00-\x1f\x7f]/.test(v)) return null;
  return /^[a-z]:[\\/]/i.test(v) || v.startsWith("/") ? v : null;
}

function parseAuthSession(value: unknown): AuthSession | null {
  if (value === null || typeof value !== "object") return null;
  const { idToken, accessToken, refreshToken, expiresAt, issuer } = value as Record<string, unknown>;
  if (typeof idToken !== "string" || typeof accessToken !== "string" || typeof expiresAt !== "number") return null;
  if (refreshToken !== null && typeof refreshToken !== "string") return null;
  return { idToken, accessToken, refreshToken, expiresAt, ...(typeof issuer === "string" && { issuer }) };
}

function validCoreUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (url.length === 0 || url.length > MAX_URL_LENGTH) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "ws:" || parsed.protocol === "wss:" ? url : null;
  } catch {
    return null;
  }
}

function isDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DIMENSION;
}

/**
 * `settings.json` under Electron's userData dir: core URL, token (encrypted with the codec when it is
 * available, plaintext otherwise), the sign-in session (only ever encrypted), and the last window bounds.
 * Unreadable or oversized files read as defaults.
 */
export class SettingsStore {
  /** `defaultCoreUrl` is the core this product runs until the profile names another (Apollo Canary uses its own port). */
  constructor(
    private readonly file: string,
    private readonly codec: SecretCodec,
    private readonly defaultCoreUrl: string = DEFAULT_CORE_URL,
  ) {}

  private load(): SettingsFile {
    try {
      const raw = readFileSync(this.file);
      if (raw.length > MAX_FILE_BYTES) return {};
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as SettingsFile) : {};
    } catch {
      return {};
    }
  }

  private save(data: SettingsFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private readToken(data: SettingsFile): string | null {
    if (typeof data.tokenEncrypted === "string") {
      // Fail closed: a token we cannot decrypt is treated as absent, never surfaced as ciphertext.
      if (!this.codec.isEncryptionAvailable()) return null;
      try {
        return this.codec.decryptString(Buffer.from(data.tokenEncrypted, "base64"));
      } catch {
        return null;
      }
    }
    return typeof data.token === "string" && data.token.length > 0 ? data.token : null;
  }

  getSettings(): DesktopSettings {
    const data = this.load();
    return { coreUrl: validCoreUrl(data.coreUrl) ?? this.defaultCoreUrl, token: this.readToken(data) };
  }

  /** Applies an untrusted partial update `{coreUrl?, token?}`; throws without writing on invalid input. */
  setSettings(patch: unknown): DesktopSettings {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError("settings must be an object");
    const { coreUrl, token } = patch as { coreUrl?: unknown; token?: unknown };
    const data = this.load();
    const next = this.getSettings();

    if (coreUrl !== undefined) {
      const url = validCoreUrl(coreUrl);
      if (url === null) throw new TypeError("coreUrl must be a ws:// or wss:// URL");
      data.coreUrl = url;
      next.coreUrl = url;
    }

    if (token !== undefined) {
      if (token !== null && typeof token !== "string") throw new TypeError("token must be a string or null");
      if (typeof token === "string" && token.length > MAX_TOKEN_LENGTH) throw new TypeError("token is too long");
      const value = typeof token === "string" && token.trim().length > 0 ? token.trim() : null;
      delete data.token;
      delete data.tokenEncrypted;
      if (value !== null) {
        if (this.codec.isEncryptionAvailable()) data.tokenEncrypted = this.codec.encryptString(value).toString("base64");
        else data.token = value;
      }
      next.token = value;
    }

    this.save(data);
    return next;
  }

  getBounds(): WindowBounds | null {
    const raw = this.load().bounds;
    if (raw === null || typeof raw !== "object") return null;
    const { x, y, width, height, maximized } = raw as Record<string, unknown>;
    if (!isDimension(width) || !isDimension(height) || width <= 0 || height <= 0) return null;
    const bounds: WindowBounds = { width: Math.round(width), height: Math.round(height), maximized: maximized === true };
    if (isDimension(x) && isDimension(y)) {
      bounds.x = Math.round(x);
      bounds.y = Math.round(y);
    }
    return bounds;
  }

  /** The stored sign-in session, or null when absent, undecryptable or malformed. */
  getAuth(): AuthSession | null {
    const blob = this.load().authEncrypted;
    if (typeof blob !== "string" || !this.codec.isEncryptionAvailable()) return null;
    try {
      return parseAuthSession(JSON.parse(this.codec.decryptString(Buffer.from(blob, "base64"))));
    } catch {
      return null;
    }
  }

  /** Sign-in tokens are never written in plaintext: without OS encryption this throws and writes nothing. */
  setAuth(session: AuthSession | null): void {
    const data = this.load();
    if (session === null) {
      if (data.authEncrypted === undefined) return;
      delete data.authEncrypted;
    } else {
      if (!this.codec.isEncryptionAvailable()) throw new Error("secure storage is unavailable, so sign-in tokens cannot be saved");
      data.authEncrypted = this.codec.encryptString(JSON.stringify(session)).toString("base64");
    }
    this.save(data);
  }

  /** Default download folder per project (keyed by the chat's projectRoot), on this machine only. */
  getDownloadFolders(): Record<string, string> {
    const raw = this.load().downloadFolders;
    const out: Record<string, string> = {};
    if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) { const f = validFolder(v); if (k && k.length <= MAX_PATH_LENGTH && f) out[k] = f; }
    return out;
  }

  setDownloadFolder(project: string, folder: string | null): Record<string, string> {
    if (!project || project.length > MAX_PATH_LENGTH) throw new Error("invalid project");
    const data = this.load();
    const next = this.getDownloadFolders();
    if (folder === null) delete next[project];
    else { const f = validFolder(folder); if (!f) throw new Error("invalid folder"); next[project] = f; }
    data.downloadFolders = next;
    this.save(data);
    return next;
  }

  setBounds(bounds: WindowBounds): void {
    const data = this.load();
    data.bounds = bounds;
    this.save(data);
  }
}
