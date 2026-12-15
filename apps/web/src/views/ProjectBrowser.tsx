import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ConnectionId } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Icon, errorText } from "./common";
import { Picker } from "./Picker";

export interface ProjectChoice { path: string; label: string; connectionId: ConnectionId }

function parent(p: string): string {
  const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
  const trimmed = p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p;
  const i = trimmed.lastIndexOf(sep);
  return i < 0 ? p : (trimmed.slice(0, i) || sep);
}

/**
 * Folder browser over `connections/listDir`: pick a computer, walk its folders and use the current one. `onChoose`
 * may reject (the core refused the folder); the browser then stays open with the reason. `null` means no project.
 */
export function ProjectBrowser({ connectionId, start = null, title = "Choose a project", note, allowNone = false, onChoose, onClose }: {
  connectionId: ConnectionId;
  start?: string | null;
  title?: string;
  note?: ReactNode;
  allowNone?: boolean;
  onChoose: (project: ProjectChoice | null) => Promise<unknown> | void;
  onClose: () => void;
}) {
  const { call, store } = useApp();
  const connections = useStore(store, (s) => s.connections);
  const [conn, setConn] = useState(connectionId);
  const [path, setPath] = useState<string | null>(start);
  const [listing, setListing] = useState<{ path: string; entries: { name: string; kind: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  // Focus starts inside the dialog so Escape and Tab work before anything is clicked.
  useEffect(() => dialog.current?.focus(), []);

  useEffect(() => {
    if (!conn) return;
    let live = true;
    call("connections/listDir", { connectionId: conn, path }).then(
      (r) => { if (live) setListing(r); },
      (e: unknown) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [conn, path, call]);
  const go = (next: string | null) => { setError(null); setListing(null); setPath(next); };
  const pick = async (project: ProjectChoice | null) => {
    setBusy(true);
    setError(null);
    try {
      await onChoose(project);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  const sep = listing && listing.path.includes("\\") && !listing.path.includes("/") ? "\\" : "/";

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <section ref={dialog} tabIndex={-1} className="modal project-browser" role="dialog" aria-modal="true" aria-label={title} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
        <header>
          <h2>{title}</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
        </header>
        {note && <p className="muted browser-note">{note}</p>}
        {connections.length > 1 && <label>Computer <Picker label="Computer" value={conn} options={connections.map((c) => ({ value: c.id, label: c.name }))} onChange={(id) => { setConn(id); go(null); }} /></label>}
        {listing && <>
          <div className="browser-path">
            <button className="icon-button" aria-label="Parent folder" onClick={() => go(parent(listing.path))}><Icon name="arrow-up" /></button>
            <span title={listing.path}>{listing.path}</span>
          </div>
          <div className="browser-list">
            {listing.entries.filter((e) => e.kind === "dir").map((d) => (
              <button key={d.name} onClick={() => go(listing.path.replace(/[\\/]$/, "") + sep + d.name)}>
                <Icon name="folder" />
                {d.name}
              </button>
            ))}
          </div>
        </>}
        {!listing && !error && <p className="muted">Loading folders…</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <footer>
          {allowNone && <button disabled={busy} onClick={() => void pick(null)}>No project</button>}
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!listing || busy} onClick={() => listing && void pick({ path: listing.path, label: listing.path.split(/[\\/]/).filter(Boolean).pop() ?? listing.path, connectionId: conn })}>
            Use this folder
          </button>
        </footer>
      </section>
    </div>
  );
}
