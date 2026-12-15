import { useState } from "react";
import type { QueuedMessage } from "@apollo/protocol";
import { Icon } from "./common";
import { agentLabel, agentPreview, agentEntry } from "./agentEntry";
import "./queue.css";
import "./desk/depth2.css";

/** Sending the text of a queued message again steers that message instead of queueing a copy. */
export function queuedMatch(queue: readonly QueuedMessage[], text: string): QueuedMessage | undefined {
  const t = text.trim();
  return t ? queue.find((q) => q.text.trim() === t) : undefined;
}

/**
 * Messages waiting for the run to end, oldest first: Send now steers one into the run, the text takes it back to edit,
 * and × removes it. Agent
 * messages show who sent them and wait for the next step on their own.
 */
export function QueueChips({ queue, onSteer, onEdit, onRemove }: {
  queue: readonly QueuedMessage[];
  onSteer: (q: QueuedMessage) => void;
  onEdit: (q: QueuedMessage) => void;
  onRemove: (q: QueuedMessage) => void;
}) {
  if (!queue.length) return null;
  return (
    <ul className="queue-chips" aria-label="Queued messages">
      {queue.map((q) => {
        const files = q.attachmentIds?.length ?? 0;
        if (q.source === "chat_send") {
          // An agent's message: the core delivers it at the run's next model request without interrupting it, so it
          // has no Steer or Edit. The owner can still drop it.
          const e = agentEntry({ kind: "user_message", text: q.text, id: q.id, threadId: "", turnId: "", createdAt: q.createdAt, source: q.source });
          const label = agentLabel(e);
          return (
            <li key={q.id} className="queue-chip agent">
              <span className="queue-chip-text" title={`${label}: delivered automatically at the agent's next step`}>
                <span className="queue-chip-agent">{label}</span> · {agentPreview(e, 120) || "waiting"}
              </span>
              <span className="queue-chip-wait">Next step</span>
              <button type="button" className="icon-button queue-chip-remove" aria-label={`Remove: ${label}`} title="Remove from the queue" onClick={() => onRemove(q)}>
                <Icon name="close" />
              </button>
            </li>
          );
        }
        if (q.command_v1) return <QueuedCommand key={q.id} q={q} files={files} onSteer={onSteer} onEdit={onEdit} onRemove={onRemove} />;
        return (
          <li key={q.id} className="queue-chip">
            <button type="button" className="queue-chip-text" title="Edit: put this back in the box" onClick={() => onEdit(q)}>
              {q.text}
              {files > 0 && <span className="queue-chip-files">{` · ${files} file${files === 1 ? "" : "s"}`}</span>}
            </button>
            <button type="button" className="queue-chip-steer" aria-label={`Send now: ${q.text}`} title="Send this into the running turn now" onClick={() => onSteer(q)}>Send now</button>
            <button type="button" className="icon-button queue-chip-remove" aria-label={`Remove: ${q.text}`} title="Remove from the queue" onClick={() => onRemove(q)}>
              <Icon name="close" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A queued command: "/name arguments" (Edit puts that back in the box), and the prompt it sends one click away. */
function QueuedCommand({ q, files, onSteer, onEdit, onRemove }: { q: QueuedMessage; files: number; onSteer: (q: QueuedMessage) => void; onEdit: (q: QueuedMessage) => void; onRemove: (q: QueuedMessage) => void }) {
  const [open, setOpen] = useState(false);
  const c = q.command_v1!;
  const label = `/${c.name}${c.arguments ? ` ${c.arguments}` : ""}`;
  return (
    <li className="queue-chip command">
      <button type="button" className="queue-chip-text" title="Edit: put this command back in the box" onClick={() => onEdit(q)}>
        <span className="dk2-cmd-name">{label}</span>
        {files > 0 && <span className="queue-chip-files">{` · ${files} file${files === 1 ? "" : "s"}`}</span>}
      </button>
      <button type="button" className="icon-button queue-chip-expand" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} the message ${label} sends`} title={open ? "Hide the message" : "Show the message it sends"} onClick={() => setOpen(!open)}>
        <Icon name="chevron" />
      </button>
      <button type="button" className="queue-chip-steer" aria-label={`Send now: ${label}`} title="Send this into the running turn now" onClick={() => onSteer(q)}>Send now</button>
      <button type="button" className="icon-button queue-chip-remove" aria-label={`Remove: ${label}`} title="Remove from the queue" onClick={() => onRemove(q)}>
        <Icon name="close" />
      </button>
      {open && <div className="dk2-cmd-text queue-chip-expanded">{q.text}</div>}
    </li>
  );
}
