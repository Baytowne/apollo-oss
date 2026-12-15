import { useEffect, useState } from "react";
import type { ConnState, RpcClient } from "../client/rpc";
import { UNRESPONSIVE_AFTER_MS, rescueUrlFor, silentFor } from "../client/rescue";
import { useNow } from "../ticker";
import { StatusDot } from "./common";

/**
 * Since when the core has not answered, once that lasted UNRESPONSIVE_AFTER_MS: not connected since `downSince`, or
 * an open socket gone quiet since `stalledSince`. Never for a refused credential: that core is answering.
 */
export function unresponsiveSince(connState: ConnState, downSince: number | null, stalledSince: number | null, now: number): number | null {
  if (connState === "unauthorized") return null;
  const since = connState === "open" ? stalledSince : downSince;
  return since !== null && now - since >= UNRESPONSIVE_AFTER_MS ? since : null;
}

/**
 * The connection banner. While the core answers it is the plain state line ("Connecting to Apollo…"); after 10 s
 * without an answer it says the core isn't responding, for how long, with Retry and a link to the rescue page (a
 * separate service on the core's Mac that stays up when the core is frozen). This page ships inside the desktop app's
 * bundle, so it shows even when the core cannot serve anything.
 */
export function ConnBanner({ connState, connText, text, coreUrl, client, onAccount }: {
  connState: ConnState;
  connText: string;
  /** The ordinary banner for this state, or null for none. */
  text: string | null | undefined;
  coreUrl: string | null | undefined;
  client: () => RpcClient | null;
  onAccount: () => void;
}) {
  // App start counts as "not answered yet": a core frozen before the first connect shows the message too.
  const [downSince, setDownSince] = useState<number | null>(() => (connState === "open" ? null : Date.now()));
  useEffect(() => {
    if (connState === "open" || connState === "unauthorized") setDownSince(null);
    else setDownSince((d) => d ?? Date.now());
  }, [connState]);
  const now = useNow();
  const since = unresponsiveSince(connState, connState === "open" ? null : downSince, client()?.stalledSince(now, UNRESPONSIVE_AFTER_MS) ?? null, now);

  if (since !== null) {
    const rescue = rescueUrlFor(coreUrl);
    return (
      <div className="conn-banner conn-closed conn-unresponsive" role="status">
        <StatusDot status="closed" title="Not responding" />
        <span>
          <strong>Apollo's core isn't responding</strong>
          <span aria-hidden="true"> · no answer for {silentFor(now - since)}</span>
        </span>
        <button type="button" className="text-button" onClick={() => client()?.retryNow()}>Retry</button>
        {rescue && <a className="text-button" href={rescue} target="_blank" rel="noreferrer">Open rescue page</a>}
      </div>
    );
  }
  if (!text) return null;
  return (
    <div className={`conn-banner conn-${connState}`} role="status">
      <StatusDot status={connState} title={connText} />
      <span>{text}</span>
      {connState === "unauthorized" && <button type="button" className="text-button" onClick={onAccount}>Open account settings</button>}
    </div>
  );
}
