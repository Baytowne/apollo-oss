import { useEffect, useRef } from "react";
import type { ProviderAuthState } from "@apollo/protocol";
import { RpcError } from "../client/rpc";
import { useNow } from "../ticker";
import { CopyButton, errorText } from "./common";
import type { ProviderSpec } from "./providerAuth";

/** Sign-in pieces every account card shares: Settings' provider cards and the Claude Design & artifacts row. */
type AuthFlow = NonNullable<ProviderAuthState["flow"]>;
/** What a sign-in panel needs to know about whose sign-in it is. */
export type FlowSpec = Pick<ProviderSpec, "id" | "name" | "site" | "hosts">;
export const POLL_MS = 3000;

/** One readable line of a provider or plugin message: never a stack trace or a JSON body. */
export function readable(message: string | null | undefined): string | null {
  const line = (message ?? "").split("\n", 1)[0]!.replace(/\{.*$/, "").replace(/[\s:]+$/, "").trim();
  return !line ? null : line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

export function failure(e: unknown): string {
  if (e instanceof RpcError && e.rpcCode === "unauthorized") return "Apollo refused this app's credentials. Sign in again under Account.";
  if (e instanceof RpcError && e.message === "disconnected") return "Lost the connection to Apollo before it answered.";
  return readable(errorText(e)) ?? "The request failed without a readable reason.";
}

/** The only link a sign-in may open: https on one of the provider's exact hosts, without credentials or a port. */
export function officialUrl(raw: string, hosts: string[]): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && hosts.includes(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The provider confirmed a signed-in account, including one Apollo cannot use (phase error with an account, e.g. a ChatGPT workspace plan). */
export const signedIn = (s: ProviderAuthState | null) => s?.phase === "connected" || (s?.phase === "error" && s.account !== null);

/** A pending sign-in: the provider's own page, the code to type there or a field for the code it shows, and the time left. */
export function FlowPanel({ p, flow, busy, code, focus, onCode, onSubmit, onCancel, onRestart }: {
  p: FlowSpec;
  flow: AuthFlow;
  busy: string | null;
  code: string;
  /** Started from this screen: focus moves to the link. A sign-in restored on open leaves focus where it is. */
  focus: boolean;
  onCode: (code: string) => void;
  onSubmit: (id: string) => void;
  onCancel: (id: string) => void;
  onRestart: (id: string) => void;
}) {
  const now = useNow();
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (focus) link.current?.focus();
  }, []);
  const url = officialUrl(flow.url, p.hosts);
  const left = flow.expiresAt - now;
  const group = `${p.name} sign-in`;
  const restart = <button type="button" className="primary" disabled={!!busy} onClick={() => onRestart(flow.id)}>{busy === "start" ? "Starting…" : "Start again"}</button>;
  const cancel = <button type="button" disabled={!!busy} onClick={() => onCancel(flow.id)}>{busy === "cancel" ? "Cancelling…" : "Cancel"}</button>;
  if (left <= 0)
    return (
      <div className="provider-flow" role="group" aria-label={group}>
        <p className="provider-note">This sign-in expired before it finished.</p>
        <div className="provider-actions">{restart}</div>
      </div>
    );
  if (!url)
    return (
      <div className="provider-flow" role="group" aria-label={group}>
        <p className="provider-note">Apollo received a sign-in link that is not an https page on {p.hosts.join(" or ")}, so it will not open it.</p>
        <div className="provider-actions">{restart}{cancel}</div>
      </div>
    );
  return (
    <div className="provider-flow" role="group" aria-label={group}>
      <p className="provider-note">
        {p.id === "antigravity" ? "Sign in with Google. On another device, copy the full localhost address your browser ends on and paste it here—even if that page could not open." : flow.mode === "code" ? `Approve the sign-in on the ${p.site} page, then paste the code it shows you here.` : flow.userCode ? `Open the ${p.site} page and enter this code:` : `Open the ${p.site} page to finish signing in.`}
      </p>
      {flow.mode === "device" && flow.userCode && (
        <div className="provider-code">
          <code>{flow.userCode}</code>
          <CopyButton text={flow.userCode} label="Copy code" />
        </div>
      )}
      <a ref={link} className="provider-continue" href={url} target="_blank" rel="noreferrer noopener">
        Continue to {p.site}
      </a>
      {flow.mode === "code" && (
        <form className="provider-code-form" onSubmit={(e) => { e.preventDefault(); onSubmit(flow.id); }}>
          <input aria-label={`${p.name} authorization code`} value={code} placeholder={p.id === "antigravity" ? "Paste the full callback URL" : "Paste the code"} autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(e) => onCode(e.target.value)} />
          <button type="submit" disabled={!!busy || !code.trim()}>{busy === "code" ? "Finishing…" : p.id === "antigravity" ? "Finish sign-in" : "Submit code"}</button>
        </form>
      )}
      <p className="provider-expiry">{flow.mode === "code" || !flow.userCode ? `Link expires in ${countdown(left)}.` : `Code expires in ${countdown(left)}.`} Apollo notices when you finish.</p>
      <div className="provider-actions">{cancel}</div>
    </div>
  );
}
