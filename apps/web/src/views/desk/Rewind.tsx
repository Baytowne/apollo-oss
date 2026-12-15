import { useEffect, useState } from "react";
import type { AttachmentInfo, RewindMode_v1, RewindPreview_v1, RewindSummary_v1, Thread, ThreadId, UserMessageItem } from "@apollo/protocol";
import { useApp } from "../../context";
import { Icon, Modal, errorText } from "../common";
import { editInComposer } from "../Composer";
import { drafts } from "../drafts";
import "./depth2.css";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const busyThread = (t: Thread) => t.status === "running" || t.status === "waiting_approval";
export const REWIND_RUNNING = "Apollo is still replying. Rewind works once the reply ends; stop it or wait.";

/** The first words of a message, for a banner or a row. */
export function messageStart(text: string, max = 60): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one || "an attachment";
}

/** Why "Rewind to here" is not offered on a message, or null when it is. */
export function rewindBlocked(item: UserMessageItem, openers: ReadonlySet<string>): string | null {
  if (item.steered || !openers.has(item.id)) return "This message was sent into a running reply, so there is no point just before it to go back to. Rewind to the message that started that reply.";
  return null;
}

/** What a rewind put in each session's composer, so an undo can take it out again while it is untouched. */
const putBack = new Map<ThreadId, string>();

/** The rewound message back in the composer to edit (never sent), ahead of anything already typed there. */
export function putBackInComposer(threadId: ThreadId, text: string, attachments: AttachmentInfo[]): void {
  const current = drafts.get(threadId) ?? "";
  const next = current.trim() && current.trim() !== text.trim() ? `${text}\n\n${current}` : text;
  putBack.set(threadId, next);
  editInComposer(threadId, next, attachments);
}

/** After an undo the message is back in the conversation: the copy in the composer goes, unless it was edited since. */
export function takeBackFromComposer(threadId: ThreadId): void {
  const was = putBack.get(threadId);
  putBack.delete(threadId);
  if (was !== undefined && drafts.get(threadId) === was) editInComposer(threadId, "");
}

/** What each choice does, with the preview's numbers. */
export function choiceText(p: RewindPreview_v1, mode: RewindMode_v1): string {
  const conv = `Removes ${plural(p.turnsRemoved, "turn")} and ${plural(p.itemsRemoved, "item")} from the conversation`;
  const files = p.code.available ? (p.code.files.length ? `restores ${plural(p.code.files.length, "file")}` : "the files already match") : "";
  if (mode === "conversation") return `${conv}. Files stay as they are.`;
  if (mode === "both") return p.code.available ? `${conv}, and ${files}.` : `${conv}, and puts the files back.`;
  return p.code.available ? `${files[0]!.toUpperCase()}${files.slice(1)} to before this message. The conversation stays.` : "Puts the files back to before this message. The conversation stays.";
}

const CHOICES: { mode: RewindMode_v1; label: string }[] = [
  { mode: "both", label: "Code and conversation" },
  { mode: "conversation", label: "Conversation only" },
  { mode: "code", label: "Code only" },
];

const FILE_STATUS = { added: "A", modified: "M", deleted: "D" } as const;

/**
 * "Rewind to here" (DEPTH2 §2): `thread/rewind/preview` first, then three choices with what each does. A code choice is
 * disabled with the preview's reason when the files cannot be restored. After a rewind the message's text and files go
 * back in the composer, unsent.
 */
export function RewindSheet({ thread, item, onClose }: { thread: Thread; item: UserMessageItem; onClose: () => void }) {
  const { call, store } = useApp();
  const [preview, setPreview] = useState<RewindPreview_v1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<RewindMode_v1 | null>(null);
  const running = busyThread(thread);
  useEffect(() => {
    let live = true;
    call("thread/rewind/preview", { threadId: thread.id, itemId: item.id }).then(
      (p) => { if (live) setPreview(p); },
      (e: unknown) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [call, thread.id, item.id]);

  const go = async (mode: RewindMode_v1) => {
    setBusy(mode);
    setError(null);
    // The conversation is re-sent (thread/deleted, then thread/created): the session stays open across it.
    const done = mode === "code" ? () => {} : store.expectReset(thread.id);
    try {
      const r = await call("thread/rewind", { threadId: thread.id, itemId: item.id, mode });
      if (mode !== "code") putBackInComposer(thread.id, r.text, r.attachments);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      done();
      setBusy(null);
    }
  };

  return (
    <Modal title="Rewind to here" onClose={onClose}>
      <div className="dk2-sheet">
        <blockquote className="dk2-quote">{messageStart(item.text, 160)}</blockquote>
        {!preview && !error && <p className="muted" role="status">Checking what a rewind would change…</p>}
        {running && <p className="dk2-warn" role="status">{REWIND_RUNNING}</p>}
        {preview && (
          <div className="dk2-choices" role="group" aria-label="Rewind">
            {CHOICES.map(({ mode, label }) => {
              const codeOff = mode !== "conversation" && !preview.code.available;
              const disabled = !!busy || running || codeOff;
              return (
                <button key={mode} type="button" className="dk2-choice" disabled={disabled} aria-describedby={codeOff ? "dk2-code-why" : undefined} onClick={() => void go(mode)}>
                  <span className="dk2-choice-l">{busy === mode ? "Rewinding…" : label}</span>
                  <span className="dk2-choice-d">{choiceText(preview, mode)}</span>
                </button>
              );
            })}
            {!preview.code.available && <p id="dk2-code-why" className="dk2-note">Code can't be rewound: {preview.code.reason}</p>}
            {preview.code.available && preview.code.files.length > 0 && (
              <details className="dk2-details">
                <summary>{plural(preview.code.files.length, "file")} a code rewind restores</summary>
                <ul className="dk2-files">
                  {preview.code.files.map((f) => (
                    <li key={f.path}><span className="dk2-file"><span className={`dk2-fstat ${f.status}`} aria-label={f.status}>{FILE_STATUS[f.status]}</span><span className="dk2-fpath">{f.path}</span></span></li>
                  ))}
                </ul>
              </details>
            )}
            <p className="dk2-note">Either way your message goes back in the box to edit, and Undo puts everything back until you send another message.</p>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="dk2-sheet-foot">
          <button type="button" className="dk2-btn quiet" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

const MODE_LABEL: Record<RewindMode_v1, string> = { both: "Code and conversation", conversation: "Conversation", code: "Code" };

/** The quiet line at the end of the chat while `thread.lastRewind_v1` is set: "Rewound to … · Undo". */
export function RewindBanner({ thread }: { thread: Thread }) {
  const { call, store } = useApp();
  const last = thread.lastRewind_v1;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [last?.id]);
  if (!last || last.undoneAt) return null;
  const running = busyThread(thread);
  const undo = async () => {
    setBusy(true);
    setError(null);
    const done = last.mode === "code" ? () => {} : store.expectReset(thread.id);
    try {
      await call("thread/rewind/undo", { threadId: thread.id });
      if (last.mode !== "code") takeBackFromComposer(thread.id);
    } catch (e) {
      setError(`Undo failed: ${errorText(e)}`);
    } finally {
      done();
      setBusy(false);
    }
  };
  return (
    <div className="dk2-banner" role="status">
      <Icon name="revert" />
      <span className="dk2-banner-t" title={last.preview}>Rewound{last.mode === "both" ? "" : ` (${MODE_LABEL[last.mode].toLowerCase()} only)`} to “{messageStart(last.preview)}”</span>
      <span aria-hidden="true">·</span>
      <button type="button" className="text-button" disabled={busy || running} title={running ? "Available when the run ends" : "Put the conversation and files back as they were"} onClick={() => void undo()}>
        {busy ? "Undoing…" : "Undo"}
      </button>
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}

/** The session menu's Rewinds: every rewind, newest first, with Undo (the newest, in place) and Restore as a new session. */
export function RewindsDialog({ thread, onClose, onOpen }: { thread: Thread; onClose: () => void; onOpen: (id: ThreadId) => void }) {
  const { call, store } = useApp();
  const [list, setList] = useState<RewindSummary_v1[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const running = busyThread(thread);
  useEffect(() => {
    let live = true;
    call("thread/rewind/list", { threadId: thread.id }).then(
      (r) => { if (live) setList(r.rewinds); },
      (e: unknown) => { if (live) setError(`Couldn't read this session's rewinds: ${errorText(e)}`); },
    );
    return () => { live = false; };
  }, [call, thread.id, tick]);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try { await fn(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); setTick((n) => n + 1); }
  };
  const undo = (r: RewindSummary_v1) => run(`u:${r.id}`, async () => {
    const done = r.mode === "code" ? () => {} : store.expectReset(thread.id);
    try {
      await call("thread/rewind/undo", { threadId: thread.id, rewindId: r.id });
      if (r.mode !== "code") takeBackFromComposer(thread.id);
    } finally { done(); }
  });
  const fork = (r: RewindSummary_v1) => run(`f:${r.id}`, async () => {
    const res = await call("thread/rewind/undo", { threadId: thread.id, rewindId: r.id, asFork: true });
    onClose();
    onOpen(res.thread.id);
  });
  const threads = store.getState().threads;
  return (
    <Modal title="Rewinds" onClose={onClose}>
      <div className="dk2-sheet">
        {!list && !error && <p className="muted" role="status">Loading…</p>}
        {list?.length === 0 && <p className="muted">No rewinds in this session yet. Hover one of your messages and choose Rewind to here.</p>}
        {list && list.length > 0 && (
          <ul className="dk2-rewinds">
            {list.map((r) => {
              const newest = thread.lastRewind_v1?.id === r.id && !r.undoneAt;
              const forkWhy = r.mode === "code" ? "That rewind only moved files; there is no conversation to open." : null;
              const recovered = r.recoveredAs ? threads[r.recoveredAs]?.thread : null;
              return (
                <li key={r.id} className="dk2-rewind">
                  <div className="dk2-rewind-l">
                    <span className="dk2-rewind-t">“{messageStart(r.preview, 90)}”</span>
                    <span className="dk2-note">
                      {new Date(r.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} · {MODE_LABEL[r.mode]}
                      {r.mode !== "code" && ` · ${plural(r.turnsRemoved, "turn")} removed`}
                      {r.undoneAt && ` · undone ${new Date(r.undoneAt).toLocaleTimeString(undefined, { timeStyle: "short" })}`}
                    </span>
                    {forkWhy && <span className="dk2-note">Only files moved, so there is no conversation to restore as a session.</span>}
                    {r.recoveredAs && (
                      <span className="dk2-note">Restored as {recovered
                        ? <button type="button" className="text-button" onClick={() => { onClose(); onOpen(r.recoveredAs!); }}>{recovered.title || "a new session"}</button>
                        : "a new session (since deleted)"}</span>
                    )}
                  </div>
                  <div className="dk2-rewind-a">
                    {newest && (
                      <button type="button" className="dk2-btn" disabled={!!busy || running} title={running ? "Available when the run ends" : "Put this session back as it was before the rewind"} onClick={() => void undo(r)}>
                        {busy === `u:${r.id}` ? "Undoing…" : "Undo"}
                      </button>
                    )}
                    <button type="button" className="dk2-btn" disabled={!!busy || !!forkWhy} title={forkWhy ?? "Open the conversation from before this rewind as a new session; this one stays as it is"} onClick={() => void fork(r)}>
                      {busy === `f:${r.id}` ? "Restoring…" : "Restore as a new session"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
