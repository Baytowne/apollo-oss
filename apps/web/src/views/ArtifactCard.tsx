import { useState } from "react";
import { ARTIFACT_TOOL, providerArtifact, type Item, type ProviderArtifact, type ToolCallItem } from "@apollo/protocol";
import { BoundedText, CopyButton } from "./common";
import "./artifact.css";

/**
 * Claude Code's built-in `Artifact` calls in Claude chats, which Claude Code ran itself: the card a finished call
 * becomes. The core records `artifact` when it carries the provider's parsed fields; older cards derive the same from
 * their recorded input and output. Only claude.ai links ever reach here (`artifactLink`).
 */
export function artifactOf(item: ToolCallItem): ProviderArtifact | null {
  if (item.name !== ARTIFACT_TOOL) return null;
  return item.artifact ?? providerArtifact(item);
}

/** A publish (done, refused or failed) is the turn's deliverable: it stays in the open transcript, never folded into work. */
export function isArtifactDeliverable(entry: Item | { kind: string }): boolean {
  if (entry.kind !== "tool_call") return false;
  const a = artifactOf(entry as ToolCallItem);
  return !!a && (a.action === "publish" || a.refused);
}

const ACTION_WORD: Record<string, string> = {
  read: "Read",
  list: "Listed artifacts",
  list_types: "Listed artifact types",
  upload_asset: "Uploaded assets",
  list_assets: "Listed assets",
  read_asset: "Saved an asset",
  delete_asset: "Deleted an asset",
  pin: "Pinned",
  unpin: "Unpinned",
  watch: "Watch",
  unwatch: "Unwatch",
  status: "Watch status",
};

/** What happened, in words, from the recorded status and the parsed artifact; a refused publish never reads as done. */
export function artifactHeadline(item: ToolCallItem, a: ProviderArtifact): string {
  const publish = a.action === "publish";
  if (a.refused) return publish ? "Publish refused" : `${ACTION_WORD[a.action] ?? a.action} refused`;
  if (item.status === "failed" || item.status === "denied") return publish ? "Publish failed" : `${ACTION_WORD[a.action] ?? a.action} failed`;
  if (item.status === "pending" || item.status === "in_progress") return publish ? "Publishing" : (ACTION_WORD[a.action] ?? a.action);
  if (publish) return a.url ? (a.updated ? "Updated" : "Published") : "Publish returned no link";
  return ACTION_WORD[a.action] ?? a.action;
}

function fileName(input: unknown): string | null {
  const path = input && typeof input === "object" ? (input as Record<string, unknown>).file_path : null;
  if (typeof path !== "string" || !path.trim()) return null;
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
}

/**
 * The artifact card: its title and label, and the claude.ai link, opened outside Apollo. There is no inline preview:
 * claude.ai sends frame-ancestors for itself only, so a frame here would stay blank whatever Apollo's own policy says.
 */
export function ArtifactCard({ item, expanded = false }: { item: ToolCallItem; expanded?: boolean }) {
  const a = artifactOf(item);
  const [details, setDetails] = useState<boolean | null>(null);
  if (!a) return null;
  const open = details ?? expanded;
  const title = a.title ?? fileName(item.input) ?? (a.action === "publish" ? "Untitled artifact" : null);
  const headline = artifactHeadline(item, a);
  const bad = a.refused || item.status === "failed" || item.status === "denied";
  return (
    <div className={`tool-card artifact-card status-${item.status}${a.refused ? " refused" : ""}`} data-artifact-action={a.action} role="group" aria-label={`Claude artifact: ${headline}${title ? `, ${title}` : ""}`}>
      <div className="artifact-head">
        <span className={`artifact-state${bad ? " bad" : ""}`}>Claude artifact · {headline}</span>
        <button type="button" className="text-button artifact-details-toggle" aria-expanded={open} onClick={() => setDetails(!open)}>
          {open ? "Hide details" : "Details"}
        </button>
      </div>
      {(title || a.label) && (
        <div className="artifact-main">
          {title && <strong className="artifact-title">{title}</strong>}
          {a.label && <span className="artifact-label">{a.label}</span>}
        </div>
      )}
      {a.url && (
        <div className="artifact-actions">
          <a className="artifact-open" href={a.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            Open in Claude
          </a>
          <span className="artifact-url" title={a.url}>{a.url.replace(/^https:\/\//, "")}</span>
          <CopyButton text={a.url} label="Copy artifact link" />
        </div>
      )}
      {item.error && <div className="tool-error">{item.error}</div>}
      {open && (
        <div className="tool-body">
          <div className="label">Input · {item.name}</div>
          <BoundedText text={JSON.stringify(item.input, null, 2) ?? ""} />
          {item.output !== null && (
            <>
              <div className="label">
                Output <CopyButton text={item.output} label="Copy output" />
              </div>
              <BoundedText text={item.output} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
