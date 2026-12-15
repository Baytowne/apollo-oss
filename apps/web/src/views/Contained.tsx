import { useId, useRef, useState } from "react";
import type { Thread } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore } from "../client/store";
import { errorText } from "./common";
import { RETENTION_DAYS, looksLikeOwnMachine, retentionLockText } from "./retention";
import "./contained.css";

export { RETENTION_DAYS, looksLikeOwnMachine, retentionLockText };

export const SCOPE_MAX = 4000;

type Contained = NonNullable<Thread["contained_v1"]>;

/** The composer's badge while containment is on. */
export function ContainedTag({ thread }: { thread: Thread }) {
  const { store } = useApp();
  const conn = useStore(store, (s) => s.connections.find((c) => c.id === thread.connectionId));
  if (!thread.contained_v1?.on) return null;
  const where = conn?.name ?? "its connection";
  return (
    <span className="mode-tag contained-tag" title={`Contained: tools run only on ${where}, from a fixed allowlist.${thread.contained_v1.approvals === "mutating" ? " Every change asks you first." : ""} Its history is kept for ${RETENTION_DAYS} days after containment ends.`}>
      Contained
    </span>
  );
}

/** Chat options' Contained control, in the composer's Status details beside fallback models. Edits are a draft until saved. */
export function ContainedEditor({ thread, busy = false }: { thread: Thread; busy?: boolean }) {
  const { call, store } = useApp();
  const conn = useStore(store, (s) => s.connections.find((c) => c.id === thread.connectionId));
  const saved = thread.contained_v1 ?? null;
  const [draft, setDraft] = useState<{ on: boolean; approvals: Contained["approvals"]; scope: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => { setDraft(null); setError(null); trigger.current?.focus(); };
  const open = () => { setDraft({ on: saved?.on ?? false, approvals: saved?.approvals ?? "mutating", scope: saved?.scope ?? "" }); setError(null); };
  const persist = async () => {
    if (!draft) return;
    if (draft.scope.length > SCOPE_MAX) return setError(`The scope is ${draft.scope.length} characters; keep it to ${SCOPE_MAX}.`);
    setSaving(true); setError(null);
    try {
      // Turning it off keeps the approvals and scope for next time; a chat that was never contained has nothing to save.
      const patch = draft.on || saved ? { contained: draft.on, ...(draft.on ? { containedApprovals: draft.approvals, containedScope: draft.scope.trim() ? draft.scope : null } : {}) } : null;
      if (patch) {
        const result = await call("thread/update", { threadId: thread.id, ...patch });
        // An older core ignores unknown fields: only its echo shows containment really changed.
        if ((result.thread?.contained_v1?.on ?? false) !== draft.on) throw new Error("The server did not confirm containment. Update Apollo before relying on it.");
      }
      close();
    } catch (e) { setError(errorText(e)); }
    finally { setSaving(false); }
  };
  const lock = saved && !saved.on ? retentionLockText(thread) : null;
  const where = conn?.name ?? thread.connectionId;
  return <div className="fallback-control contained-control">
    <button ref={trigger} type="button" className="text-button fallback-trigger" aria-expanded={draft !== null} aria-controls={id} disabled={saving} onClick={() => (draft ? close() : open())}>
      {saved?.on ? `Contained · ${where}` : "Contain this chat…"}
    </button>
    {draft !== null && <section className="fallback-editor contained-editor" id={id} aria-label="Contained" onKeyDown={(e) => { if (e.key === "Escape" && !saving) { e.stopPropagation(); close(); } }}>
      <label className="contained-toggle">
        <input type="checkbox" checked={draft.on} disabled={saving} onChange={(e) => setDraft({ ...draft, on: e.target.checked })} />
        <strong>Contained</strong>
      </label>
      <p className="muted">
        For security work in a sandbox. The chat's tools run only on its own connection from a fixed allowlist: files, shell, search, command jobs and Git there, plus questions, checklist and agents. No browser, web search, MCP, memory, other chats, media, phone, skills or other connections, and no provider's own web or code tools. Its agents are contained the same way. Its history can't be deleted or cleared while contained, nor for {RETENTION_DAYS} days after you turn it off.
      </p>
      <p className="contained-where">{draft.on ? "Locked to" : "Would lock to"} <strong>{where}</strong>{draft.on ? "; the connection and project can't change while contained." : "."}</p>
      {draft.on && !saved?.on && looksLikeOwnMachine(conn) && (
        <p className="contained-warning" role="note">“{where}” looks like one of your own machines, not a sandbox. Containment limits Apollo's tools; it does not isolate the machine itself.</p>
      )}
      <fieldset className="contained-approvals" disabled={saving || !draft.on}>
        <legend>Approvals</legend>
        <label><input type="radio" name={`${id}-approvals`} checked={draft.approvals === "mutating"} onChange={() => setDraft({ ...draft, approvals: "mutating" })} />Ask before changes<small>Every tool that isn't read-only asks you first, in agent threads too.</small></label>
        <label><input type="radio" name={`${id}-approvals`} checked={draft.approvals === "off"} onChange={() => setDraft({ ...draft, approvals: "off" })} />Don't ask<small>Your normal tool policy applies.</small></label>
      </fieldset>
      <label className="contained-scope">
        <span>Engagement scope <small>(optional, given to the agent word for word)</small></span>
        <textarea rows={4} maxLength={SCOPE_MAX} disabled={saving || !draft.on} value={draft.scope} placeholder="What is in scope, what is not, and anything it must never touch." onChange={(e) => setDraft({ ...draft, scope: e.target.value })} />
      </label>
      {lock && <p className="muted" role="note">{lock}</p>}
      {busy && <p className="muted">Changes apply from the next request.</p>}
      {error && <p className="error" role="alert">Containment was not saved: {error}</p>}
      <div className="actions">
        <button type="button" disabled={saving} onClick={close}>Cancel</button>
        <button type="button" className="primary" disabled={saving} onClick={() => void persist()}>{saving ? "Saving…" : "Save"}</button>
      </div>
    </section>}
  </div>;
}
