// Apollo-wide automatic-memory policy: one local file the core reads on every write (`<home>/memory/privacy_v1.json`).
// The only channel is `app` (finished exchanges in the owner's chats). Files written by earlier cores also carry
// `imessage` and `call` (the texts and calls channels of the removed assistant plugin): they still load, are ignored,
// and are written back as false so a rolled-back core can still read the file. Forgetting no longer switches automatic
// saving off: only the owner's choice decides. `blockedAfterForget` stays in the file and the status for older clients,
// but an old `true` (written by earlier cores on every forget) is read as false and no longer blocks; the file is left as
// it is until the owner next saves a setting, which writes false.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export type RetentionChannel = "app";
/** Legacy channels: always false, kept in the file and the status so older clients and cores still read them. */
const LEGACY_OFF = { imessage: false, call: false } as const;
export interface PrivacyState {
  version: 1;
  automatic: Record<RetentionChannel, boolean> & typeof LEGACY_OFF;
  blockedAfterForget: boolean;
}
export interface PrivacyStatus extends PrivacyState {
  available: boolean;
  scope: string;
}

const CHANNELS = ["app"] as const;
/** A new install: Apollo chats are saved automatically, as the core always did. */
export const CORE_DEFAULTS: PrivacyState = { version: 1, automatic: { app: true, ...LEGACY_OFF }, blockedAfterForget: false };
export const PRIVACY_SCOPE =
  "Controls new automatic memory writes Apollo-wide: finished exchanges in app chats (every project and plain chats). Explicit remember and correction are separate. Chat transcripts, provider logs, Hindsight archives and already submitted indexing jobs are not erased. Recall remains available. Forgetting or correcting a note removes only that note; automatic saving stays as set here.";

export const privacyPath = (home: string) => join(home, "memory", "privacy_v1.json");
/**
 * Temp file, fsync, rename, then fsync the directory where the platform allows it: a crash leaves the old policy or
 * the new one, never a torn file, and a confirmed write survives power loss.
 */
export function writeDurable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Windows cannot fsync a directory; the rename itself is still atomic there.
  }
}

function valid(p: unknown): p is PrivacyState {
  const s = p as PrivacyState | null;
  return !!s && s.version === 1 && typeof s.blockedAfterForget === "boolean" && !!s.automatic && typeof s.automatic === "object" &&
    CHANNELS.every((c) => typeof s.automatic[c] === "boolean");
}

/** Corrupt or unreadable policy fails closed (nothing automatic), never to opt-in. Without a home the policy lives in memory. */
export class MemoryPrivacy {
  private chain: Promise<unknown> = Promise.resolve();
  private mem: PrivacyState | null = null;

  constructor(private readonly path: string | null) {
    if (!path) {
      this.mem = structuredClone(CORE_DEFAULTS);
      return;
    }
    if (!existsSync(path)) this.write(JSON.stringify(CORE_DEFAULTS, null, 2));
  }

  private write(text: string): void {
    if (!this.path) {
      this.mem = JSON.parse(text);
      return;
    }
    writeDurable(this.path, text);
  }

  /** The app channel exactly as saved; legacy channels read as false and a legacy `blockedAfterForget: true` as false (see the header). */
  private read(): PrivacyState {
    const p: unknown = this.path ? JSON.parse(readFileSync(this.path, "utf8")) : this.mem;
    if (!valid(p)) throw new Error("privacy policy is invalid; automatic retention is blocked");
    return { version: 1, automatic: { app: p.automatic.app, ...LEGACY_OFF }, blockedAfterForget: false };
  }

  status(): PrivacyStatus {
    try {
      return { ...this.read(), available: true, scope: PRIVACY_SCOPE };
    } catch {
      return { ...structuredClone(CORE_DEFAULTS), automatic: { app: false, ...LEGACY_OFF }, available: false, scope: PRIVACY_SCOPE };
    }
  }

  allows(channel: RetentionChannel): boolean {
    const s = this.status();
    return s.available && s.automatic[channel];
  }

  /** Serializes forgetting and settings with automatic writes; a queued write rechecks the policy when it runs. */
  serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  save(raw: unknown): Promise<PrivacyStatus> {
    return this.serial(() => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("privacy patch must be an object");
      const p = raw as Record<string, unknown>;
      if (Object.keys(p).some((k) => k !== "automatic") || !p.automatic || typeof p.automatic !== "object" || Array.isArray(p.automatic))
        throw new Error("privacy patch requires automatic: { app? }");
      const a = p.automatic as Record<string, unknown>;
      if (Object.entries(a).some(([k, v]) => !CHANNELS.includes(k as RetentionChannel) || typeof v !== "boolean"))
        throw new Error("automatic accepts only the app boolean");
      // Always the owner's to switch on again: there is no forget block any more. Writes blockedAfterForget false.
      const current = this.read();
      this.write(JSON.stringify({ ...current, automatic: { ...current.automatic, ...a } }, null, 2));
      return this.status();
    });
  }
}