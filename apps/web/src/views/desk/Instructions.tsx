import { useEffect, useId, useState } from "react";
import type { InstructionFile_v1, RpcMethods, Thread } from "@apollo/protocol";
import { useApp } from "../../context";
import { Icon, Modal, errorText } from "../common";
import "./depth2.css";

export type InstructionList = RpcMethods["instructions/list"]["result"];

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n));
const SCOPE: Record<InstructionFile_v1["scope"], string> = { project: "Project", ancestor: "Parent folder", import: "Imported", user: "Your user rules" };

/** A path relative to the project where it can be: "AGENTS.md", ".claude/CLAUDE.md", "../AGENTS.md". */
export function relativePath(path: string, projectRoot: string | null): string {
  const p = norm(path);
  if (!projectRoot) return p;
  const root = norm(projectRoot);
  if (p.startsWith(`${root}/`)) return p.slice(root.length + 1);
  const up = root.split("/");
  for (let n = 1; n < up.length - 1; n++) {
    const parent = up.slice(0, -n).join("/");
    if (p.startsWith(`${parent}/`)) return `${"../".repeat(n)}${p.slice(parent.length + 1)}`;
  }
  return p;
}

export function sizeText(bytes: number | null, chars: number): string {
  if (bytes === null) return `${k(chars)} chars`;
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB` : `${bytes} B`;
}

/** Loaded, truncated, a duplicate, or why it was left out. */
export function loadText(f: InstructionFile_v1, projectRoot: string | null): { text: string; warn: boolean } {
  if (f.loaded) return f.truncated ? { text: "Loaded, cut short to fit", warn: true } : { text: "Loaded", warn: false };
  switch (f.reason) {
    case "duplicate": return { text: `Same as ${f.duplicateOf ? relativePath(f.duplicateOf, projectRoot) : "another file"}`, warn: false };
    case "empty": return { text: "Not loaded: empty", warn: false };
    case "budget": return { text: "Not loaded: over the size budget", warn: true };
    case "error": return { text: "Not loaded: couldn't be read", warn: true };
    default: return { text: "Not loaded", warn: true };
  }
}

/** instructions/list for a session, read again when `refresh` changes (the section opening, a turn ending). */
export function useInstructions(thread: Thread, enabled: boolean, refresh: string | number): { list: InstructionList | null; error: string | null; reload: () => void } {
  const { call } = useApp();
  const [list, setList] = useState<InstructionList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setError(null);
    call("instructions/list", { threadId: thread.id }).then(
      // An older core without instruction files answers something else: nothing to show, not a crash.
      (r) => { if (live) { if (r && Array.isArray(r.files)) setList(r); else setError("This Apollo core doesn't list instruction files yet."); } },
      (e: unknown) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [call, thread.id, thread.projectRoot, thread.connectionId, enabled, refresh, tick]);
  return { list, error, reload: () => setTick((n) => n + 1) };
}

export function instructionsValue(list: InstructionList | null, error: string | null): string {
  if (error) return "Unavailable";
  if (!list) return "…";
  const loaded = list.files.filter((f) => f.loaded).length;
  return `${loaded} loaded`;
}

/**
 * The Instructions section's body (DEPTH2 §4): every instruction file the next turn reads, in prompt order, with its
 * path, scope, size and whether it loads, the budget used, and a Create AGENTS.md row when the project has none.
 */
export function InstructionsBody({ thread, list, error, reload }: { thread: Thread; list: InstructionList | null; error: string | null; reload: () => void }) {
  const [open, setOpen] = useState<{ path: string | null; file: InstructionFile_v1 | null } | null>(null);
  const root = thread.projectRoot;
  const agents = root ? `${norm(root)}/AGENTS.md` : null;
  const hasAgents = !!agents && !!list?.files.some((f) => norm(f.path) === agents);
  return (
    <>
      {error && <p className="error dk2-note" role="alert">Couldn't read the instruction files: {error} <button type="button" className="text-button" onClick={reload}>Retry</button></p>}
      {!list && !error && <p className="dk2-note" role="status">Reading instruction files…</p>}
      {list && list.files.length === 0 && <p className="dk-empty">{root ? "No instruction files yet." : "This session has no project folder, so it has no project instruction files."}</p>}
      {list?.files.map((f) => {
        const state = loadText(f, root);
        const rel = relativePath(f.path, f.location === "thread" ? root : null);
        return (
          <button key={f.path} type="button" className="dk2-ins" title={f.path} aria-label={`${rel}, ${SCOPE[f.scope]}, ${state.text}${f.editable ? "" : ", read only"}. Open`} onClick={() => setOpen({ path: f.path, file: f })}>
            <Icon name="file" />
            <span className="dk2-ins-main">
              <span className="dk2-ins-path">{rel}</span>
              <span className="dk2-ins-meta">
                {SCOPE[f.scope]}{f.kind === "claude" ? " · Claude Code" : ""} · {sizeText(f.size, f.chars)}
                <span className={state.warn ? "warn" : ""}> · {state.text}</span>
                {!f.editable && " · read only"}
              </span>
            </span>
          </button>
        );
      })}
      {list && root && !hasAgents && (
        <button type="button" className="dk2-ins create" onClick={() => setOpen({ path: null, file: null })}>
          <Icon name="plus" /><span className="dk2-ins-main"><span className="dk2-ins-path">Create AGENTS.md</span><span className="dk2-ins-meta">Instructions Apollo reads at the start of every turn in this project</span></span>
        </button>
      )}
      {list && list.budgetChars > 0 && (
        <div className="dk2-budget" title={`${list.usedChars} of ${list.budgetChars} characters`}>
          <span>{k(list.usedChars)} of {k(list.budgetChars)} characters</span>
          <span className="dk-meter" aria-hidden="true"><i style={{ width: `${Math.min(100, Math.round((list.usedChars / list.budgetChars) * 100))}%` }} /></span>
        </div>
      )}
      {open && <InstructionEditor thread={thread} path={open.path} file={open.file} onClose={() => setOpen(null)} onSaved={reload} />}
    </>
  );
}

/** One instruction file: read, edited and saved (`instructions/read` → `instructions/save`), or read only. */
export function InstructionEditor({ thread, path, file, onClose, onSaved }: { thread: Thread; path: string | null; file: InstructionFile_v1 | null; onClose: () => void; onSaved: () => void }) {
  const { call } = useApp();
  const [text, setText] = useState<string | null>(null);
  const [initial, setInitial] = useState("");
  const [meta, setMeta] = useState<{ path: string; exists: boolean; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const id = useId();
  const readOnly = !!file && !file.editable;
  useEffect(() => {
    let live = true;
    call("instructions/read", { threadId: thread.id, ...(path ? { path } : {}) }).then(
      (r) => { if (!live) return; setText(r.text); setInitial(r.text); setMeta({ path: r.path, exists: r.exists, truncated: r.truncated }); },
      (e: unknown) => { if (live) setError(`Couldn't open it: ${errorText(e)}`); },
    );
    return () => { live = false; };
  }, [call, thread.id, path]);
  const save = async () => {
    if (text === null) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await call("instructions/save", { threadId: thread.id, ...(meta?.exists && meta.path ? { path: meta.path } : path ? { path } : {}), text });
      setInitial(text);
      setMeta((m) => (m ? { ...m, path: r.path, exists: true } : m));
      setNote(r.note);
      onSaved();
    } catch (e) {
      setError(`Not saved: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const name = meta?.path ?? path ?? "AGENTS.md";
  const creating = !!meta && !meta.exists;
  return (
    <Modal title={creating ? "Create AGENTS.md" : relativePath(name, thread.projectRoot)} onClose={onClose}>
      <div className="dk2-sheet dk2-ins-editor">
        <p className="dk2-note" title={name}>{creating ? `New file: ${name}. Apollo reads it at the start of every turn in this project.` : name}{readOnly && " · read only"}</p>
        {readOnly && <p className="dk2-note">{readOnlyText(file)}</p>}
        {meta?.truncated && <p className="dk2-warn">This file is larger than Apollo reads here; only the start is shown{readOnly ? "" : ", and saving would cut it short"}.</p>}
        {text === null && !error && <p className="muted" role="status">Loading…</p>}
        {text !== null && (
          <label className="dk2-field" htmlFor={id}>
            <span className="sr-only">Contents</span>
            <textarea id={id} value={text} readOnly={readOnly} rows={16} spellCheck={false} placeholder={creating ? "# How to work in this project\n\n- Build: …\n- Tests: …" : undefined} onChange={(e) => { setText(e.target.value); setNote(null); }} />
          </label>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {note && <p className="dk2-note dk2-done" role="status">{note}</p>}
        <div className="dk2-sheet-foot">
          {!readOnly && text !== null && (
            <button type="button" className="dk2-btn primary" disabled={busy || (!!meta?.exists && text === initial) || !!meta?.truncated} title={meta?.truncated ? "Too large to save safely here" : undefined} onClick={() => void save()}>
              {busy ? "Saving…" : creating ? "Create" : "Save"}
            </button>
          )}
          <button type="button" className="dk2-btn quiet" onClick={onClose}>{readOnly || note ? "Close" : "Cancel"}</button>
        </div>
      </div>
    </Modal>
  );
}

/** Why a file opens read-only: the core's own reason, or a fallback for an older core. */
export function readOnlyText(file: InstructionFile_v1 | null | undefined): string {
  if (file?.readOnlyReason_v1) return file.readOnlyReason_v1;
  if (file?.scope === "user") return "This is a copy Apollo imports from your profile; edit the original and import again.";
  if (file?.kind === "claude") return "This is Claude Code's file. Apollo reads it for compatibility but never edits it.";
  return "Apollo can't edit this file here.";
}
