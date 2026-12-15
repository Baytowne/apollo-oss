import { useMemo, useState } from "react";
import type { NoticeItem, UserMessageItem } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { MessageAttachments } from "./attachments";
import { CopyButton, Icon, Prose } from "./common";
import { AgentGlyph } from "./TaskCard";
import { agentEntry, agentLabel, agentPreview } from "./agentEntry";
import "./agent-message.css";

/**
 * A message an agent sent into this chat, or a finished agent's result: one collapsed tool-style line ("Message from
 * Builder", "Builder finished") with a preview, opening to the full text. Never an owner bubble. The routing header
 * (sender id, hop, reply instruction) stays out of the line and the body; it is kept under Routing when opened.
 */
export function AgentMessage({ item }: { item: UserMessageItem | NoticeItem }) {
  const { store, openThread } = useApp();
  const [open, setOpen] = useState(false);
  const entry = useMemo(() => agentEntry(item), [item]);
  const agent = useStore(store, (s) => (entry.threadId ? s.threads[entry.threadId]?.thread ?? null : null));
  const label = agentLabel(entry, agent?.title);
  const preview = agentPreview(entry);
  const failed = entry.kind === "result" && entry.status !== null && !["finished", "completed"].includes(entry.status);
  return (
    <div className={`tool-card agent-msg${failed ? " failed" : ""}`} data-agent-entry={entry.kind}>
      <button type="button" className="tool-line" aria-expanded={open} title={entry.kind === "result" ? "Agent result, not typed by you" : "Agent message, not typed by you"} onClick={() => setOpen(!open)}>
        <span className="agent-msg-mark"><AgentGlyph /></span>
        <span className="tool-title">{label}</span>
        <Icon name="chevron" />
      </button>
      {!open && preview && <div className="agent-msg-preview">{preview}</div>}
      {open && (
        <div className="tool-body agent-msg-body">
          {entry.body ? <Prose text={entry.body} /> : <p className="agent-msg-empty">No text.</p>}
          {item.kind === "user_message" && !!item.attachments?.length && <MessageAttachments list={item.attachments} />}
          <div className="agent-msg-actions">
            {agent && openThread && (
              <button type="button" className="text-button" onClick={() => openThread(agent.id)}>Open {agent.lineageKind === "subagent" ? "agent" : "chat"}</button>
            )}
            <CopyButton text={item.text} label="Copy full message" />
          </div>
          {entry.routing.length > 0 && (
            <details className="agent-msg-routing">
              <summary>Routing</summary>
              <pre>{entry.routing.join("\n")}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
