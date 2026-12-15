import { useEffect, useState } from "react";
import type { CheckpointDiffFile, ThreadId, Turn } from "@apollo/protocol";
import type { ThreadView } from "../client/store";
import { useApp } from "../context";
import { Icon, Modal, errorText } from "./common";

const STATUS_BADGE: Record<CheckpointDiffFile["status"], { code: string; label: string }> = {
  added: { code: "A", label: "Added since checkpoint (will be removed)" },
  modified: { code: "M", label: "Modified since checkpoint (will be restored)" },
  deleted: { code: "D", label: "Deleted since checkpoint (will be restored)" },
};

/** Modal that previews changed files since a turn checkpoint and restores in one click (with undo). */
export function CheckpointRestoreModal({
  threadId,
  turn,
  busy = false,
  onClose,
  onRestored,
}: {
  threadId: ThreadId;
  turn: Turn;
  busy?: boolean;
  onClose: () => void;
  onRestored?: () => void;
}) {
  const { call } = useApp();
  const [files, setFiles] = useState<CheckpointDiffFile[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ restored: number; removed: number; backupTree: string; undone?: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    call("thread/checkpoint/preview", { threadId, turnId: turn.id })
      .then((res) => { if (live) setFiles(res.files); })
      .catch((e: unknown) => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [call, threadId, turn.id]);

  const restore = async () => {
    setWorking(true);
    setError(null);
    try {
      const res = await call("thread/checkpoint/restore", { threadId, turnId: turn.id });
      setDone({ restored: res.restored.length, removed: res.removed.length, backupTree: res.backupTree });
      onRestored?.();
    } catch (e: unknown) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const undo = async () => {
    if (!done) return;
    setWorking(true);
    setError(null);
    try {
      await call("thread/checkpoint/restore", { threadId, tree: done.backupTree });
      setDone((prev) => (prev ? { ...prev, undone: true } : prev));
      onRestored?.();
    } catch (e: unknown) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const ckpt = turn.checkpoint;
  return (
    <Modal title={`Checkpoint · Before Turn ${turn.index + 1}`} onClose={onClose}>
      <div className="checkpoint-modal">
        {ckpt && (
          <p className="muted checkpoint-meta">
            Captured {new Date(ckpt.capturedAt).toLocaleTimeString(undefined, { timeStyle: "short" })}
            {ckpt.branch ? ` on ${ckpt.branch}` : ""} · snapshot <code className="mono">{ckpt.tree.slice(0, 7)}</code>.
            Restoring updates working-tree files only and saves an undo snapshot first.
          </p>
        )}
        {loading && <p className="muted">Comparing working tree…</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {done ? (
          <div className="checkpoint-done" role="status">
            <p>
              {done.undone
                ? "Restore undone — your working tree is back to where it was before reverting."
                : `Restored ${done.restored} ${done.restored === 1 ? "file" : "files"} and removed ${done.removed} ${done.removed === 1 ? "file" : "files"}.`}
            </p>
            <div className="checkpoint-actions">
              {!done.undone && (
                <button type="button" disabled={working} onClick={() => void undo()}>
                  {working ? "Undoing…" : "Undo restore"}
                </button>
              )}
              <button type="button" className="primary" onClick={onClose}>Done</button>
            </div>
          </div>
        ) : (
          !loading && files && (
            <>
              {files.length === 0 ? (
                <p className="muted">Working tree already matches this checkpoint.</p>
              ) : (
                <ul className="checkpoint-files" aria-label="Files changed since checkpoint">
                  {files.map((f) => {
                    const badge = STATUS_BADGE[f.status];
                    return (
                      <li key={f.path} className={`checkpoint-file is-${f.status}`}>
                        <span className="fstat" title={badge.label}>{badge.code}</span>
                        <span className="mono checkpoint-file-path">{f.path}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="checkpoint-actions">
                <button type="button" onClick={onClose}>Cancel</button>
                <button type="button" className="primary" disabled={working || busy || files.length === 0} onClick={() => void restore()}>
                  {working ? "Restoring…" : busy ? "Wait for turn to finish" : "Restore files"}
                </button>
              </div>
            </>
          )
        )}
      </div>
    </Modal>
  );
}

/** Compact list of per-turn Git checkpoints for the Changes pane. */
export function CheckpointsSection({ view, onRestored }: { view: ThreadView; onRestored?: () => void }) {
  const [selected, setSelected] = useState<Turn | null>(null);
  const turns = view.turns.filter((t) => !!t.checkpoint).slice().reverse();
  if (turns.length === 0) return null;
  const busy = view.thread.status === "running" || view.thread.status === "waiting_approval";
  const promptFor = (turnId: string) => {
    const msg = view.items.find((i) => i.kind === "user_message" && i.turnId === turnId);
    const text = msg?.kind === "user_message" ? msg.text.trim().replace(/\s+/g, " ") : "";
    return text.length > 56 ? `${text.slice(0, 55)}…` : text;
  };

  return (
    <details className="work-checkpoints">
      <summary className="work-checkpoints-head">
        <Icon name="revert" />
        <span>Checkpoints</span>
        <span className="work-change-n">{turns.length}</span>
      </summary>
      <ul className="work-checkpoint-list">
        {turns.map((turn) => {
          const snippet = promptFor(turn.id);
          return (
            <li key={turn.id} className="work-checkpoint-row">
              <div className="work-checkpoint-info">
                <span className="work-checkpoint-turn">Turn {turn.index + 1}</span>
                {snippet && <span className="work-checkpoint-prompt" title={snippet}>{snippet}</span>}
              </div>
              <button type="button" className="text-button" disabled={busy} onClick={() => setSelected(turn)}>
                Revert…
              </button>
            </li>
          );
        })}
      </ul>
      {selected && (
        <CheckpointRestoreModal
          threadId={view.thread.id}
          turn={selected}
          busy={busy}
          onClose={() => setSelected(null)}
          onRestored={onRestored}
        />
      )}
    </details>
  );
}
