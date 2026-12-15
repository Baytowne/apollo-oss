import { useState } from "react";
import type { ApprovalDecision, ApprovalRequestItem, ToolTier } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore } from "../client/store";
import { useNow } from "../ticker";
import { ContentView, Icon, errorText } from "./common";
import "./chat-column.css";

const DECISION_LABEL: Record<ApprovalDecision, string> = {
  allow_once: "Allowed once",
  allow_session: "Allowed for this chat",
  deny: "Denied",
};
const ASK: Record<ToolTier, string> = { read: "Allow this read?", write: "Allow this change?", exec: "Allow this command?" };

/** Open approvals pinned above the composer, so one asked earlier in a long turn never scrolls out of reach. */
export function PendingApprovals({ requests }: { requests: readonly ApprovalRequestItem[] }) {
  if (!requests.length) return null;
  return (
    <div className="pending-approvals" aria-label="Pending approvals">
      {requests.map((r) => <ApprovalCard key={r.requestId} request={r} pinned />)}
    </div>
  );
}

/** `inline`: its place in the chat; while it is open the pinned copy above the composer holds the controls. */
export function ApprovalCard({ request, inline = false, pinned = false }: { request: ApprovalRequestItem; inline?: boolean; pinned?: boolean }) {
  const { call, store } = useApp();
  const now = useNow();
  const open = useStore(store, (s) => Boolean(s.threads[request.threadId]?.pendingApprovals.some((a) => a.requestId === request.requestId)));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!request.decision && !open) return <div className="request resolved"><Icon name="alert" /><span><span className="mono">{request.toolName}</span> {request.title} — Expired</span></div>;
  if (request.decision) {
    return (
      <div className={`request resolved ${request.decision}`}>
        <Icon name={request.decision === "deny" ? "alert" : "check"} />
        <span><span className="mono">{request.toolName}</span> {request.title} — {DECISION_LABEL[request.decision]}</span>
      </div>
    );
  }

  if (inline) return <div className="request resolved waiting"><Icon name="shield" /><span><span className="mono">{request.toolName}</span> {request.title} — Waiting for your approval below</span></div>;

  const content = request.content ?? [];
  const left = Math.max(0, Math.round((Date.parse(request.expiresAt) - now) / 1000));
  const resolve = async (decision: ApprovalDecision) => {
    setBusy(true);
    setError(null);
    try {
      const r = reason.trim();
      await call("approval/resolve", {
        threadId: request.threadId,
        requestId: request.requestId,
        decision,
        ...(decision === "deny" && r ? { reason: r } : {}),
      });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const allowOnce = (
    <button key="once" className="primary" disabled={busy} onClick={() => void resolve("allow_once")}>
      Allow once
    </button>
  );
  const allowChat = (
    <button key="chat" disabled={busy} title="Skip approval for the rest of this chat for the same action: for commands the same program (and action word, such as git status), for chained, interpreter or risky commands only this exact command, for MCP only this server tool" onClick={() => void resolve("allow_session")}>
      Allow for this chat
    </button>
  );
  const deny = (
    <span key="deny" className="request-deny">
      <input placeholder="Why not? (optional, sent to Apollo)" aria-label="Deny reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      <button className="danger" disabled={busy} onClick={() => void resolve("deny")}>
        Deny
      </button>
    </span>
  );

  return (
    <section className={`request approval${pinned ? " pinned" : ""}`} role="group" aria-label={`Approval: ${request.title}`}>
      <header className="request-head">
        {pinned ? <span className="request-dot" aria-hidden="true" /> : <Icon name="shield" />}
        {pinned && <span className="request-kind">Approval</span>}
        <strong>{request.reason ? "Okay to go ahead?" : ASK[request.tier]}</strong>
        <span className="request-timer" title="Time left before the request expires and is denied">
          {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
        </span>
      </header>
      {/* With a reason (a protected delete, one of the owner's gates) the card says it in plain words and keeps
          the exact command one click away; otherwise the command or diff itself names the action. */}
      {request.reason ? (
        <>
          <p className="request-reason">{request.reason}</p>
          {content.length > 0 && (
            <details className="request-command">
              <summary>Show command</summary>
              {content.map((c, i) => (
                <ContentView key={i} content={c} />
              ))}
            </details>
          )}
        </>
      ) : (
        <>
          <p className="request-title">
            <span className="mono">{request.toolName}</span>
            {!content.length && ` ${request.title}`}
          </p>
          {content.map((c, i) => (
            <ContentView key={i} content={c} />
          ))}
        </>
      )}
      {/* Docked (2a): the deny reason leads and the primary action ends the row, like the question's Submit. */}
      <div className="request-actions">{pinned ? [deny, allowChat, allowOnce] : [allowOnce, allowChat, deny]}</div>
      {error && <div className="error" role="alert">{error}</div>}
    </section>
  );
}
