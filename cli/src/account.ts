// The account sign-in a release build carries: `account.json` at the top of the install (scripts/package-cli.mjs writes it,
// as scripts/package-desktop.mjs does for the public desktop), naming the issuer and this client's id. It is what
// `apollo login` uses when no `--core` is given, what downloads updates, and what hands models shared with the account
// to a core this CLI started (apps/desktop/src/token-push.ts, `bayid/token/set`), so it works without a core that offers
// a sign-in. From source there is none, and local mode asks the core as before.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BayIdSignIn, credentialStore, DEFAULT_SCOPE, type SessionStore } from "./auth.ts";

export interface AccountConfig {
  required: boolean;
  name: string;
  issuer: string;
  clientId: string;
}

/** The release folder this executable runs from (`<top>/bin/apollo(.exe)`), whatever path it was started by. */
export function installTop(execPath = process.execPath): string {
  return dirname(dirname(execPath));
}

/** `<top>/account.json`, or null (a build from source, or an unreadable file). */
export function readAccount(top = installTop()): AccountConfig | null {
  const file = join(top, "account.json");
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof v.issuer !== "string" || !URL.canParse(v.issuer) || new URL(v.issuer).protocol !== "https:") return null;
    if (typeof v.clientId !== "string" || !/^[\w.-]{1,64}$/.test(v.clientId)) return null;
    return { required: v.required === true, name: typeof v.name === "string" && v.name ? v.name : "Bay ID", issuer: v.issuer.replace(/\/+$/, ""), clientId: v.clientId };
  } catch {
    return null;
  }
}

export function accountSignIn(config: AccountConfig, store: SessionStore = credentialStore(), log?: (line: string) => void): BayIdSignIn {
  return new BayIdSignIn({ config: { name: config.name, issuer: config.issuer, clientId: config.clientId, scope: DEFAULT_SCOPE }, store, ...(log && { log }) });
}
