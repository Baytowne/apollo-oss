// Owner-entered API keys: one private file per key under <home>/secrets/<plugin>/ (a tree agent file tools never
// show), read at each use so a new key applies without a restart. No RPC ever returns a key or a fragment of one.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ProviderAuthState } from "@apollo/protocol";

const KEY_RE = /^[A-Za-z0-9._:-]{16,1024}$/;

/** The core passes its home as `homeDir` (`--home` may differ from APOLLO_HOME). */
export const homeOf = (settings: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string =>
  resolve(typeof settings.homeDir === "string" && settings.homeDir ? settings.homeDir : env.APOLLO_HOME || join(homedir(), ".apollo"));

/** A pasted key, trimmed; throws a user-facing message that never echoes the input. */
export function checkKey(v: unknown): string {
  const key = typeof v === "string" ? v.trim() : "";
  if (!KEY_RE.test(key)) throw new Error("That doesn't look like an API key. Paste the whole key: 16–1024 letters, digits, dots, colons, underscores or hyphens.");
  return key;
}

/** A base URL keys may be sent to: https, or http only to this computer. No credentials, query or fragment. */
export function endpointUrl(raw: string, what: string): string {
  const u = URL.canParse(raw) ? new URL(raw) : null;
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) throw new Error(`${what} must be an http(s) URL`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`${what} must not contain credentials, a query or a fragment`);
  if (u.protocol === "http:" && !(u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname)))
    throw new Error(`${what} must use https (plain http only for localhost)`);
  return u.href.replace(/\/+$/, "");
}

export class KeyStore {
  /** The key the provider last refused with HTTP 401; a different key clears it. */
  private refused: string | null = null;

  constructor(
    readonly path: string,
    private readonly envKey: string | undefined,
    /** User-facing provider name for status messages. */
    private readonly name: string,
  ) {}

  private saved(): string | null {
    try {
      return readFileSync(this.path, "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  /** The key in use: the one saved in the app, else the core environment's. */
  key(): string | null {
    return this.saved() ?? (this.envKey || null);
  }

  save(key: string): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${key}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.refused = null;
  }

  clear(): void {
    rmSync(this.path, { force: true });
  }

  /** Records that the provider refused `key`. */
  refuse(key: string): void {
    this.refused = key;
  }

  state(): ProviderAuthState {
    const saved = this.saved();
    const key = saved ?? (this.envKey || null);
    const base = { account: null, flow: null };
    if (!key) return { phase: "signed_out", ...base, message: null };
    if (key === this.refused) return { phase: "needs_reauth", ...base, message: `${this.name} refused this key. Enter a new one.` };
    return { phase: "connected", ...base, message: saved ? null : "Using the key from the server's environment." };
  }
}
