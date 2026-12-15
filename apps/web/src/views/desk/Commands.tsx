import { useEffect, useId, useState } from "react";
import type { CommandInfo_v1, CommandSource_v1, RpcMethods, SentCommand_v1, Thread } from "@apollo/protocol";
import type { Call } from "../../client/rpc";
import { useApp } from "../../context";
import { Icon, errorText } from "../common";
import { deskProjectName } from "./Worktree";
import { COMMANDS } from "../slash";
import "./depth2.css";

export type CommandList = RpcMethods["commands/list"]["result"];
/** Where commands are read before a session exists: the new-session screen's computer and picked folder. */
export type CommandWhere = { connectionId: string; projectRoot: string | null };
/** `commands/list` and `commands/get` scope: the session, else the picked computer and folder, else personal only. */
export const commandScope = (threadId: string | null | undefined, where?: CommandWhere | null) =>
  threadId ? { threadId } : where?.connectionId ? { connectionId: where.connectionId, ...(where.projectRoot ? { projectRoot: where.projectRoot } : {}) } : {};

export const SOURCE_LABEL: Record<CommandSource_v1, string> = {
  project: "Project",
  personal: "Personal",
  "claude-project": "Claude Code",
  "claude-personal": "Claude Code",
};
const SOURCE_DETAIL: Record<CommandSource_v1, string> = {
  project: "This project's .apollo/commands",
  personal: "Your personal commands on the Apollo core",
  "claude-project": "This project's .claude/commands, read for compatibility",
  "claude-personal": "Your ~/.claude/commands, read for compatibility",
};

/** Window event: open one command (a shadowed one included) in the Commands screen; `openCommand` sets what to open. */
export const OPEN_COMMAND_EVENT = "apollo:open-command";
let pendingOpen: { command: CommandInfo_v1; where?: CommandWhere | null; at: number } | null = null;
/**
 * Opens `command` in the Commands screen when it shows within a moment (or now, if it is showing). Call right before
 * opening Settings → Commands; a request nobody took soon after is dropped, so it never opens a stale command later.
 */
export function openCommand(command: CommandInfo_v1, where?: CommandWhere | null): void {
  pendingOpen = { command, where, at: Date.now() };
  window.dispatchEvent(new Event(OPEN_COMMAND_EVENT));
}
const takeOpen = (): Editing | null => {
  const p = pendingOpen;
  pendingOpen = null;
  return p && Date.now() - p.at < 2000 ? { mode: "edit", command: p.command, ...(p.where ? { where: p.where } : {}) } : null;
};

/** Window event after a command is saved or deleted, so open slash menus read the list again. */
export const COMMANDS_CHANGED = "apollo:commands-changed";
const changed = () => window.dispatchEvent(new Event(COMMANDS_CHANGED));

/** A frontmatter key or feature Apollo doesn't apply, said plainly. */
export function unsupportedText(key: string): string {
  const k = key.toLowerCase();
  if (k === "model") return "model: is ignored: Apollo can't switch the model for one message.";
  if (k === "effort" || k === "thinking") return `${key}: is ignored: Apollo can't change the effort for one message.`;
  if (k === "allowed-tools" || k === "allowed_tools") return `${key}: is ignored: every message uses the session's permission mode.`;
  if (k.startsWith("shell lines")) return "Shell lines (!`…`) are sent as written: Apollo doesn't run them before the message.";
  if (k.startsWith("file references")) return "File references (@path) are sent as written: Apollo doesn't attach the files.";
  return `${key}: is ignored: Apollo doesn't use this setting.`;
}

/** commands/list for a session (or personal only), read again when its folder or computer changes or a command is saved. */
export function useCommands(call: Call, thread: Pick<Thread, "id" | "projectRoot" | "connectionId"> | null, enabled = true, where?: CommandWhere | null): { list: CommandList | null; error: string | null } {
  const [list, setList] = useState<CommandList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener(COMMANDS_CHANGED, again);
    return () => window.removeEventListener(COMMANDS_CHANGED, again);
  }, []);
  const id = thread?.id ?? null;
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setError(null);
    call("commands/list", commandScope(id, where)).then(
      (r) => { if (live) { if (r && Array.isArray(r.commands)) setList({ commands: r.commands, shadowed: r.shadowed ?? [], errors: r.errors ?? [] }); else { setList(null); setError("This Apollo core doesn't list commands yet."); } } },
      (e: unknown) => { if (live) { setList(null); setError(errorText(e)); } },
    );
    return () => { live = false; };
  }, [call, id, thread?.projectRoot, thread?.connectionId, where?.connectionId, where?.projectRoot, enabled, tick]);
  return { list, error };
}

/** "/name arguments" on a message sent with a command; the expanded text is one click away. */
export function CommandChip({ command, text, className = "" }: { command: SentCommand_v1; text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = `/${command.name}${command.arguments ? ` ${command.arguments}` : ""}`;
  return (
    <div className={`dk2-cmd ${className}`}>
      <button type="button" className="dk2-cmd-chip" aria-expanded={open} aria-controls={id} title={`${SOURCE_LABEL[command.source]} command. ${open ? "Hide" : "Show"} the message it sent`} onClick={() => setOpen(!open)}>
        <span className="dk2-cmd-name">{label}</span>
        <Icon name="chevron" />
      </button>
      {open && <div id={id} className="dk2-cmd-text">{text}</div>}
    </div>
  );
}

/** `where`: opened from the new-session screen's slash menu, read from that computer and folder (no session yet). */
type Editing = { mode: "new" } | { mode: "edit"; command: CommandInfo_v1; where?: CommandWhere };

/** A command file's own frontmatter values (`description`, `argument-hint`), not the first-line fallback the list shows. */
export function frontmatter(raw: string): Record<string, string> {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) { try { v = JSON.parse(v) as string; } catch { v = v.slice(1, -1); } }
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    out[kv[1]!.toLowerCase()] = v;
  }
  return out;
}

/**
 * The Commands screen (DEPTH2 §3): the open session's commands grouped by where they live, with files that could not be
 * read and names another command shadows; New; an editor for Apollo's own; Claude Code's read only, with Copy to Apollo.
 */
export function CommandsScreen({ thread }: { thread: Thread | null }) {
  const { call } = useApp();
  const projectThread = thread?.projectRoot ? thread : null;
  const { list, error } = useCommands(call, thread);
  const [editing, setEditing] = useState<Editing | null>(takeOpen);
  useEffect(() => {
    const open = () => { const next = takeOpen(); if (next) setEditing(next); };
    window.addEventListener(OPEN_COMMAND_EVENT, open);
    return () => window.removeEventListener(OPEN_COMMAND_EVENT, open);
  }, []);
  if (editing) return <CommandEditor thread={thread} projectThread={projectThread} editing={editing} taken={[...(list?.commands ?? []), ...(list?.shadowed ?? [])]} onDone={() => setEditing(null)} />;

  const groups: { key: string; title: string; detail: string; sources: CommandSource_v1[] }[] = [
    { key: "project", title: "Project", detail: projectThread ? `${deskProjectName(projectThread)} · .apollo/commands` : "", sources: ["project"] },
    { key: "personal", title: "Personal", detail: "On every project, kept on the Apollo core", sources: ["personal"] },
    { key: "claude", title: "Claude Code", detail: "Read only, for compatibility. Apollo's own command of the same name wins.", sources: ["claude-project", "claude-personal"] },
  ];
  const all = list ? [...list.commands.map((c) => ({ c, shadowed: false })), ...list.shadowed.map((c) => ({ c, shadowed: true }))] : [];
  const winner = (name: string) => list?.commands.find((c) => c.name === name) ?? null;
  return (
    <div className="dk2-cmds">
      <p className="dk2-lead">
        Reusable prompts you run with <kbd>/name</kbd> in the composer. {projectThread
          ? <>Showing commands for <strong>{deskProjectName(projectThread)}</strong>, the open session's project.</>
          : thread ? "The open session has no project folder, so only personal and Claude Code commands show." : "Open a session with a project folder to see and add its project commands."}
      </p>
      <div className="dk2-row-actions">
        <button type="button" className="dk2-btn primary" onClick={() => setEditing({ mode: "new" })}><Icon name="plus" />New command</button>
      </div>
      {error && <p className="error" role="alert">Couldn't read the commands: {error}</p>}
      {!list && !error && <p className="muted" role="status">Loading commands…</p>}
      {list?.errors.map((e) => <p key={e.path} className="dk2-warn" role="alert">Couldn't read {e.path}: {e.error}</p>)}
      {list && groups.map((g) => {
        const rows = all.filter(({ c }) => g.sources.includes(c.source));
        if (g.key === "project" && !projectThread) return null;
        return (
          <section key={g.key} className="dk2-group" aria-label={`${g.title} commands`}>
            <header><h4>{g.title}</h4>{g.detail && <span className="dk2-note">{g.detail}</span>}</header>
            {rows.length === 0 && <p className="dk2-note">{g.key === "claude" ? "No Claude Code commands here." : "None yet."}</p>}
            <ul className="dk2-cmd-list">
              {rows.map(({ c, shadowed }) => {
                const win = shadowed ? winner(c.name) : null;
                const body = <>
                  <span className="dk2-cmd-row-name">/{c.name}{c.argumentHint && <span className="dk2-hint"> {c.argumentHint}</span>}</span>
                  <span className="dk2-cmd-row-desc">{c.description ?? "No description"}</span>
                  <span className="dk2-cmd-row-meta">
                    {c.source !== "project" && c.source !== "personal" && <span className="dk2-badge">{c.source === "claude-project" ? "Project" : "Personal"}</span>}
                    {shadowed && <span className="dk2-badge warn">Not used: {win ? `the ${SOURCE_LABEL[win.source].toLowerCase()} /${win.name} wins` : "another command wins"}</span>}
                    {!shadowed && COMMANDS.some((b) => b.name === c.name) && <span className="dk2-badge warn" title="Typing this name runs Apollo's built-in command; rename this one to run it">Built-in /{c.name} wins</span>}
                    {c.unsupported.length > 0 && <span className="dk2-badge warn" title={c.unsupported.map(unsupportedText).join("\n")}>{c.unsupported.length} ignored</span>}
                    {!c.editable && <span className="dk2-badge">Read only</span>}
                  </span>
                </>;
                return (
                  <li key={`${c.source}:${c.name}`}>
                    {/* A shadowed command opens too (fetched by its source): Claude Code's read only, with Copy to Apollo. */}
                    <button type="button" className={`dk2-cmd-row${shadowed ? " shadowed" : ""}`} title={c.path} onClick={() => setEditing({ mode: "edit", command: c })}>{body}</button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** Editor for one command: Apollo's own are saved (and renamed, moved, deleted); Claude Code's are read only. */
function CommandEditor({ thread, projectThread, editing, taken, onDone }: { thread: Thread | null; projectThread: Thread | null; editing: Editing; taken: readonly CommandInfo_v1[]; onDone: () => void }) {
  const { call } = useApp();
  const existing = editing.mode === "edit" ? editing.command : null;
  const readOnly = !!existing && !existing.editable;
  const [loaded, setLoaded] = useState(editing.mode === "new");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState(existing?.name ?? "");
  const [scope, setScope] = useState<"project" | "personal">(existing?.source === "personal" || !projectThread ? "personal" : "project");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [hint, setHint] = useState(existing?.argumentHint ?? "");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [info, setInfo] = useState<CommandInfo_v1 | null>(existing);
  const ids = { name: useId(), desc: useId(), hint: useId(), body: useId(), help: useId() };
  const threadParam = thread ? { threadId: thread.id } : {};
  const getParam = commandScope(thread?.id, editing.mode === "edit" ? editing.where : null);

  useEffect(() => {
    if (!existing) return;
    let live = true;
    // By source: the row's own file, also when another command of the same name wins.
    call("commands/get", { ...getParam, name: existing.name, source: existing.source }).then(
      (r) => {
        if (!live) return;
        setInfo(r.command);
        setBody(r.body.replace(/^\n+/, ""));
        // The list falls back to the prompt's first line for a description; only the file's own values are fields here.
        const meta = frontmatter(r.raw);
        setDescription(meta.description ?? "");
        setHint(meta["argument-hint"] ?? meta.argument_hint ?? meta.argumenthint ?? "");
        setLoaded(true);
      },
      (e: unknown) => { if (live) setLoadError(errorText(e)); },
    );
    return () => { live = false; };
  }, [call, existing?.name, existing?.source, thread?.id]);

  const oldScope = existing?.source === "project" || existing?.source === "personal" ? existing.source : null;
  const save = async () => {
    const next = name.trim();
    // Saving over another command of the same name and place would replace it without a word.
    if ((!existing || existing.name !== next || oldScope !== scope) && taken.some((c) => c.name === next && c.source === scope)) {
      setError(`Not saved: a ${scope} command named /${next} already exists. Pick another name or edit that one.`);
      return;
    }
    setBusy("save");
    setError(null);
    setNote(null);
    try {
      const params = { ...threadParam, scope, name: name.trim(), body, description: description.trim(), argumentHint: hint.trim() };
      if (existing && oldScope && oldScope !== scope) {
        // Moving between Project and Personal: save in the new place, then remove the old file.
        await call("commands/save", params);
        await call("commands/delete", { ...threadParam, scope: oldScope, name: existing.name });
      } else {
        await call("commands/save", { ...params, ...(existing && existing.name !== name.trim() ? { previousName: existing.name } : {}) });
      }
      changed();
      onDone();
    } catch (e) {
      setError(`Not saved: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    if (!existing || !oldScope) return;
    setBusy("delete");
    setError(null);
    try {
      await call("commands/delete", { ...threadParam, scope: oldScope, name: existing.name });
      changed();
      onDone();
    } catch (e) {
      setError(`Not deleted: ${errorText(e)}`);
      setConfirmDelete(false);
    } finally {
      setBusy(null);
    }
  };
  const copyScope: "project" | "personal" = projectThread ? "project" : "personal";
  const copy = async () => {
    if (!existing) return;
    const as = name.trim();
    // Copying over an Apollo command of the same name and place would replace the owner's own without a word.
    if (taken.some((c) => c.name === as && c.source === copyScope)) {
      setError(`Not copied: a ${copyScope} command named /${as} already exists. Change the name to copy it under another one.`);
      return;
    }
    setBusy("copy");
    setError(null);
    try {
      const r = await call("commands/save", { ...threadParam, scope: copyScope, name: as, body, ...(description.trim() ? { description: description.trim() } : {}), ...(hint.trim() ? { argumentHint: hint.trim() } : {}) });
      changed();
      setNote(as === existing.name ? `Copied to ${r.command.path}. Apollo's copy now wins over the Claude Code one; edit it from the list.` : `Copied as /${as} to ${r.command.path}; edit it from the list.`);
    } catch (e) {
      setError(`Not copied: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const title = existing ? `/${existing.name}` : "New command";
  const unsupported = info?.unsupported ?? [];
  return (
    <div className="dk2-cmds dk2-editor" aria-label={readOnly ? `${title} (read only)` : title} role="form">
      <div className="dk2-editor-head">
        <button type="button" className="dk2-btn quiet" onClick={onDone}><Icon name="arrow-left" />All commands</button>
        <h4>{title}</h4>
        {info && <span className="dk2-badge">{SOURCE_LABEL[info.source]}</span>}
        {readOnly && <span className="dk2-badge">Read only</span>}
      </div>
      {info && <p className="dk2-note" title={info.path}>{SOURCE_DETAIL[info.source]}: {info.path}</p>}
      {loadError && <p className="error" role="alert">Couldn't open this command: {loadError}</p>}
      {unsupported.length > 0 && (
        <ul className="dk2-unsupported" aria-label="Ignored by Apollo">
          {unsupported.map((k) => <li key={k} className="dk2-warn"><Icon name="alert" />{unsupportedText(k)}</li>)}
        </ul>
      )}
      {readOnly && <p className="dk2-note">Claude Code's commands are read here, not edited. Copy it to Apollo to change it: Apollo's copy then wins.</p>}
      {(loaded || readOnly) && !loadError && <>
        <label className="dk2-field" htmlFor={ids.name}>
          <span>Name</span>
          {/* Read only, the name is still editable: it is the name Copy to Apollo saves under. */}
          <input id={ids.name} value={name} spellCheck={false} placeholder="review or frontend:component" aria-describedby={`${ids.name}-h`} onChange={(e) => setName(e.target.value)} />
          <small id={`${ids.name}-h`}>{readOnly ? `Copy to Apollo saves it as /${name.trim() || "name"}.` : `Run it as /${name.trim() || "name"}. Use : for folders, e.g. frontend:component.`}</small>
        </label>
        {!readOnly && (
          <fieldset className="dk2-field dk2-scope">
            <legend>Where it lives</legend>
            <label><input type="radio" name="scope" checked={scope === "project"} disabled={!projectThread} onChange={() => setScope("project")} />Project{projectThread ? ` (${deskProjectName(projectThread)})` : ""}</label>
            <label><input type="radio" name="scope" checked={scope === "personal"} onChange={() => setScope("personal")} />Personal (every project)</label>
            {!projectThread && <small>Project commands need an open session with a project folder.</small>}
          </fieldset>
        )}
        <label className="dk2-field" htmlFor={ids.desc}>
          <span>Description</span>
          <input id={ids.desc} className="prose" value={description} readOnly={readOnly} placeholder="What it does, shown in the slash menu" onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="dk2-field" htmlFor={ids.hint}>
          <span>Argument hint</span>
          <input id={ids.hint} value={hint} readOnly={readOnly} spellCheck={false} placeholder="<file> [focus]" onChange={(e) => setHint(e.target.value)} />
        </label>
        <label className="dk2-field" htmlFor={ids.body}>
          <span>Prompt</span>
          <textarea id={ids.body} value={body} readOnly={readOnly} rows={10} spellCheck={false} aria-describedby={ids.help} onChange={(e) => setBody(e.target.value)} />
          <small id={ids.help}>$ARGUMENTS is everything typed after the name; $1 to $9 are its words (quotes group words). With neither, what you type is added at the end.</small>
        </label>
      </>}
      {error && <p className="error" role="alert">{error}</p>}
      {note && <p className="dk2-note dk2-done" role="status">{note}</p>}
      <div className="dk2-row-actions">
        {readOnly ? (
          <button type="button" className="dk2-btn primary" disabled={!!busy || !loaded || !body.trim() || !name.trim()} title={`Save as a ${copyScope} Apollo command`} onClick={() => void copy()}>
            {busy === "copy" ? "Copying…" : `Copy to Apollo${copyScope === "personal" ? " (personal)" : ""}`}
          </button>
        ) : <>
          <button type="button" className="dk2-btn primary" disabled={!!busy || !loaded || !name.trim() || !body.trim()} title={!name.trim() ? "Give it a name" : !body.trim() ? "Write its prompt" : undefined} onClick={() => void save()}>
            {busy === "save" ? "Saving…" : "Save"}
          </button>
          <button type="button" className="dk2-btn quiet" onClick={onDone}>Cancel</button>
          {existing && (confirmDelete ? (
            <span className="dk2-inline-confirm" role="group" aria-label="Delete command">
              <span>Delete /{existing.name}? Its file is removed.</span>
              <button type="button" className="dk2-btn danger" disabled={!!busy} onClick={() => void remove()}>{busy === "delete" ? "Deleting…" : "Delete"}</button>
              <button type="button" className="dk2-btn quiet" onClick={() => setConfirmDelete(false)}>Keep</button>
            </span>
          ) : (
            <button type="button" className="dk2-btn quiet danger push" disabled={!!busy} onClick={() => setConfirmDelete(true)}>Delete…</button>
          ))}
        </>}
      </div>
    </div>
  );
}
