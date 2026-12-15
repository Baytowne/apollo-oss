// The account sign-in's access token the desktop app hands its own local core (`bayid/token/set`), for the grantee provider. Kept in
// memory only: never written to disk, logged or returned to any client. The desktop pushes it again after each refresh
// and after the core restarts; until then the provider lists nothing.

/** A token this close to its expiry is treated as gone; the desktop refreshes earlier than this. */
const EXPIRY_SKEW_MS = 30_000;

export type GranteeTokenState = "none" | "ok" | "rejected";

export class GranteeToken {
  private token: string | null = null;
  private expiresAt: number | null = null;
  /** The relay answered 401 to this exact token: it is not offered again until a different one arrives. */
  private refused = false;

  constructor(private readonly now: () => number = Date.now) {}

  /** Replaces the token (null clears it). True when the usable token changed. */
  set(token: string | null, expiresAt?: number): boolean {
    const next = token || null;
    const changed = next !== this.token;
    this.token = next;
    this.expiresAt = next === null ? null : (expiresAt ?? null);
    if (changed) this.refused = false;
    return changed;
  }

  /** The token to send, or null when there is none, it expired, or the relay refused it. */
  current(): string | null {
    if (this.token === null || this.refused) return null;
    if (this.expiresAt !== null && this.now() >= this.expiresAt - EXPIRY_SKEW_MS) return null;
    return this.token;
  }

  /** The relay refused `token` (401); a stale request's refusal of an older token changes nothing. */
  reject(token: string): void {
    if (token === this.token) this.refused = true;
  }

  state(): GranteeTokenState {
    if (this.token === null) return "none";
    return this.current() === null ? "rejected" : "ok";
  }
}

/** The core's own token holder, shared by the `bayid/token/set` RPC and the built-in grantee provider. */
export const GRANTEE_TOKEN = new GranteeToken();
