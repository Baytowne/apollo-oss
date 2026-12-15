import { FallbackEditor, confirmFallbacks, type FallbackEntry } from "./FallbackEditor";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { CHAT_DEFAULT_AUTONOMY, type Autonomy, type ConnectionId, type Thread, type ThinkingLevel, type ThreadMode, type ThreadSurface } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { newWorkTarget, reportsMachine, type NewWorkTarget } from "../settings";
import { Icon, errorText } from "./common";
import { ComposerFrame, ModeSelect, NEW_THREAD_ACCESS, NEW_THREAD_MODE, RunSettings, isModeCycle } from "./Composer";
import { EffortChip, FastChip, PermissionChip } from "./desk/Chin";
import { nextPermissionMode, permissionModeOf, permissionPatch, type PermissionMode } from "./desk/modes";
import { useComposerDictation } from "./desk/useComposerDictation";
import { Picker } from "./Picker";
import { ProjectBrowser } from "./ProjectBrowser";
import { useSlash } from "./SlashMenu";
import { useAttachments, type Attachment } from "./attachments";
import "./desk/depth2.css";

type Project = { path: string; label: string; connectionId: ConnectionId };
/** The thread created by an earlier send attempt, with the settings it currently has, so a retry never creates a second one. */
type Created = {
  id: string; model: string; thinking: ThinkingLevel; autonomy: Autonomy; mode: ThreadMode; fallbackChain_v1?: FallbackEntry[];
  /** Where it was created. Kept here, not in `picked`/`chosenConnection`, so a default never turns into an owner choice when the thread goes. */
  where?: { project: Project | null; connectionId: ConnectionId };
};

/**
 * The unsent new chat. The store holds it rather than this view, so leaving for another chat and coming back
 * keeps it; it goes once sent, or with `Store.clear()` when the core or its owner changes. Discarding it drops its
 * text, files and created thread but keeps the chosen project, computer and settings.
 */
export interface NewChatDraft {
  text: string;
  /** `undefined` until the user picks: a new chat starts on no project, on the app's computer (or the first one). */
  picked: Project | null | undefined;
  chosenConnection: ConnectionId;
  /** Empty until the user picks, so the server default applies. */
  model: string;
  thinking: ThinkingLevel;
  fallbackChain_v1?: FallbackEntry[];
  /** `null` until the user picks, so the core's default access applies. */
  access: Autonomy | null;
  /** `null` until the user picks, so the core's default mode applies. */
  mode: ThreadMode | null;
  attachments: Attachment[];
  created: Created | null;
  error: string | null;
  /** A send is in flight; it finishes, and lands here, even if this view unmounts meanwhile. */
  busy: boolean;
  /** Desk: start the session in its own Git worktree (`thread/create { worktree_v1: true }`). Omitted: off. */
  worktree?: boolean;
}

export const BLANK: NewChatDraft = { text: "", picked: undefined, chosenConnection: "", model: "", thinking: "auto", access: null, mode: null, attachments: [], created: null, error: null, busy: false };
const SIGN_IN = "Connect a subscription or API provider to start chatting.";
const CHOOSE_COMPUTER = "Choose a computer";

/**
 * The new-thread screen. `surface` is shown and changed in the project menu ("Chat" or a project), so the kind of
 * thread a send creates is always on screen; the shell defaults it to the side of the thread opened last.
 */
export function NewChat({ onOpen, surface = "work", onSurface }: { onOpen: (threadId: string) => void; surface?: ThreadSurface; onSurface?: (s: ThreadSurface) => void }) {
  const isChat = surface === "chat";
  const { call, store, openSettings, newChat, openPalette, openThread } = useApp();
  const connections = useStore(store, (s) => s.connections);
  const models = useStore(store, (s) => s.models);
  const modelsLoaded = useStore(store, (s) => s.modelsLoaded);
  const defaultModel = useStore(store, (s) => s.defaultModel);
  const threads = useStore(store, (s) => s.threads);
  const connState = useStore(store, (s) => s.connState);
  const draft = useStore(store, (s) => s.newChat) ?? BLANK;
  const gen = useStore(store, (s) => s.newChatGen);
  const projects = useMemo(() => {
    const seen = new Set<string>();
    return Object.values(threads)
      .map((v) => v.thread)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      // A session in its own worktree offers the checkout it came from, never its worktree folder.
      .map((t) => ({ t, root: t.worktree_v1?.checkoutRoot ?? t.projectRoot }))
      .filter((x): x is { t: Thread; root: string } => !!x.root)
      .filter(({ t, root }) => {
        const key = `${t.connectionId}:${root}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(({ t, root }): Project => ({ path: root, label: t.projectLabel ?? root.split(/[\\/]/).pop() ?? root, connectionId: t.connectionId }));
  }, [threads]);
  const { picked, text, thinking, created, error, busy } = draft;
  // The desktop app's machine, matched by the core to one configured connection, is where new work starts unless the
  // owner picks a project or computer. A browser or the iPhone app reports no machine and keeps the existing defaults.
  const desktop = reportsMachine();
  const [newWork, setNewWork] = useState<NewWorkTarget | "checking" | null>(() => (desktop && !isChat ? "checking" : null));
  const connectionKey = connections.map((c) => c.id).join("\n");
  useEffect(() => {
    if (isChat || !desktop || connState !== "open") return;
    let live = true;
    setNewWork("checking");
    // An older core without client/newWork leaves the existing defaults.
    newWorkTarget(call).then((t) => { if (live) setNewWork(t); }, () => { if (live) setNewWork(null); });
    return () => { live = false; };
  }, [isChat, desktop, connState, call, connectionKey]);
  // Only the owner's own pick of a project or computer is explicit; the app's computer stays a default.
  const explicit = !isChat && (picked !== undefined || !!draft.chosenConnection);
  const target = !isChat && typeof newWork === "object" ? newWork : null;
  const here = !isChat && !explicit && target?.status === "matched" && connections.some((c) => c.id === target.connectionId) ? target.connectionId : null;
  // The desktop app's computer is ambiguous or not connected: no computer is assumed, so the owner must choose one.
  const needsChoice = !isChat && !explicit && !created && (target?.status === "ambiguous" || target?.status === "unmatched");
  const where = isChat ? undefined : created?.where;
  // No project until the owner picks one: a remembered folder can be gone (an unmounted drive), and a chat should not
  // start somewhere the owner didn't choose.
  const project = isChat ? null : where ? where.project : picked !== undefined ? picked : null;
  const connectionId = isChat ? "" : where ? where.connectionId : project?.connectionId ?? (draft.chosenConnection || here || (needsChoice ? "" : connections[0]?.id) || "");
  const connection = isChat ? undefined : connections.find((c) => c.id === connectionId);
  // Until the core says which computer this app is on, a default send could land on the wrong machine.
  const checking = !isChat && !explicit && newWork === "checking" && connState === "open";
  // An unset draft shows the core's default only while a provider offers it, else falls back to a subscription model,
  // never to the separately billed Claude API.
  const model = draft.model || models.find((m) => m.id === defaultModel)?.id || models.find((m) => m.provider !== "anthropic")?.id || "";
  // Connected, and no provider offers a model: signing in is the way to start.
  const noProvider = connState === "open" && modelsLoaded && !models.length;
  const [defaults, setDefaults] = useState<Pick<Thread, "autonomy" | "mode"> | null>(null);
  // A Chat thread starts on the Chat default unless the owner picks a mode for it.
  const access = draft.access ?? (isChat ? CHAT_DEFAULT_AUTONOMY : defaults?.autonomy ?? NEW_THREAD_ACCESS);
  const mode = draft.mode ?? defaults?.mode ?? NEW_THREAD_MODE;
  // A worktree needs a Git project: asked of the folder once it is picked (the Source control overview).
  const [gitProject, setGitProject] = useState<{ key: string; repo: boolean | null; error?: string } | null>(null);
  const projectKey = !isChat && project ? `${connectionId}:${project.path}` : null;
  useEffect(() => {
    if (!projectKey || !project || connState !== "open") { setGitProject(null); return; }
    let live = true;
    setGitProject({ key: projectKey, repo: null });
    call("plugin/git-workspaces/source/overview", { connectionId, projectRoot: project.path }).then(
      (raw) => { if (live) setGitProject({ key: projectKey, repo: !!(raw && typeof raw === "object" && (raw as { repo?: boolean }).repo) }); },
      (e: unknown) => { if (live) setGitProject({ key: projectKey, repo: null, error: errorText(e) }); },
    );
    return () => { live = false; };
  }, [call, projectKey, connState]);
  const gitHere = gitProject?.key === projectKey ? gitProject : null;
  const wantWorktree = !!draft.worktree && gitHere?.repo === true;
  const [openProjects, setOpenProjects] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const projectMenu = useRef<HTMLDivElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  /** Changes the draft this render shows; ignored once that draft was sent or cleared, so a late result never lands on a newer one. */
  const update = (change: (d: NewChatDraft) => Partial<NewChatDraft>) => {
    const { newChat, newChatGen } = store.getState();
    if (newChatGen !== gen) return;
    const d = newChat ?? BLANK;
    store.patch({ newChat: { ...d, ...change(d) } });
  };
  const set = (patch: Partial<NewChatDraft>) => update(() => patch);
  // A file still being read when the draft is sent or cleared is never uploaded: after `clear` it would reach another owner's session.
  const upload: Call = (method, params) => (store.getState().newChatGen === gen ? call(method, params) : Promise.reject(new Error("draft discarded")));
  const attachments = useAttachments(upload, (message) => set({ error: message }), textRef, [draft.attachments, (change) => update((d) => ({ attachments: change(d.attachments) }))]);

  useEffect(() => {
    if (!openProjects) return;
    projectMenu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => { if (!projectMenu.current?.contains(e.target as Node)) setOpenProjects(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [openProjects]);
  // The core's defaults for a new thread, so Access and Mode show what this chat would start with.
  useEffect(() => {
    if (connState !== "open") return;
    let live = true;
    call("settings/get", {}).then(
      (r) => { if (live && r.settings) setDefaults({ autonomy: r.settings.defaultAutonomy, mode: r.settings.defaultMode }); },
      // Unknown defaults are harmless: the fallbacks show, and send applies exactly what shows.
      () => {},
    );
    return () => { live = false; };
  }, [connState, call]);

  /** Sends the draft, or with `command` creates the session and runs that command in it (`thread/command/run`). */
  const send = async (override?: string, directive?: "guided-goal" | "guided-plan", command?: { name: string; args: string }) => {
    const prompt = command ? `/${command.name}${command.args ? ` ${command.args}` : ""}` : (override ?? text).trim();
    const attachmentIds = attachments.ids;
    if (!isChat && (prompt || attachmentIds.length) && needsChoice && !busy) { set({ error: "Choose the computer or project for this chat first." }); return; }
    if ((!prompt && !attachmentIds.length) || busy || (!isChat && !connectionId) || attachments.pending || (checking && !created)) return;
    if (!model) { set({ error: noProvider ? SIGN_IN : isChat ? "Choose a model to start this chat." : "Choose a model to start this task." }); return; }
    set({ busy: true, error: null });
    // Cleared meanwhile (another core or owner): stop rather than carry on for a draft that is gone.
    const gone = () => store.getState().newChatGen !== gen;
    try {
      let thread = created;
      if (!thread) {
        const res = await call("thread/create", {
          ...(isChat ? { surface_v1: "chat" as const, projectRoot: null } : { connectionId, projectRoot: project?.path ?? null }),
          ...(model ? { model } : {}),
          ...(thinking !== "auto" ? { thinking } : {}),
          title: prompt ? prompt.replace(/\s+/g, " ").slice(0, 64) : "Attachment chat",
          autoTitle: true,
          ...(draft.fallbackChain_v1?.length ? { fallbackChain_v1: draft.fallbackChain_v1 } : {}),
          // The core makes no thread when the worktree can't be made, so a failure leaves nothing behind.
          ...(!isChat && wantWorktree ? { worktree_v1: true } : {}),
        });
        if (gone()) return;
        thread = { id: res.thread.id, model, thinking, autonomy: res.thread.autonomy, mode: res.thread.mode, fallbackChain_v1: res.thread.fallbackChain_v1 };
        // The thread's workspace is fixed with it, so a later answer from the core never shows it elsewhere.
        if (!isChat) thread = { ...thread, where: { project, connectionId } };
        set({ created: thread });
      }
      // Whatever differs from the thread (changed since creation, or other than the core's defaults) applies before the first prompt runs.
      // Chat threads start on CHAT_DEFAULT_AUTONOMY and never inherit or override access from Work defaults.
      const wantMode = !isChat || draft.mode !== null ? mode : undefined;
      const patch = {
        ...(JSON.stringify(draft.fallbackChain_v1 ?? []) !== JSON.stringify(thread.fallbackChain_v1 ?? []) ? { fallbackChain_v1: draft.fallbackChain_v1 ?? [] } : {}),
        ...(model && model !== thread.model ? { model } : {}),
        ...(thinking !== thread.thinking ? { thinking } : {}),
        ...((!isChat || draft.access !== null) && access !== thread.autonomy ? { autonomy: access } : {}),
        ...(wantMode && wantMode !== thread.mode ? { mode: wantMode } : {}),
      };
      if (Object.keys(patch).length) {
        const saved = await call("thread/update", { threadId: thread.id, ...patch });
        if (gone()) return;
        const next: Created = { ...thread, model, thinking, autonomy: isChat && draft.access === null ? thread.autonomy : access, mode: wantMode ?? thread.mode, fallbackChain_v1: saved.thread?.fallbackChain_v1 };
        thread = next;
        // Only while it is still the draft's thread: one deleted meanwhile stays forgotten.
        update((d) => (d.created?.id === next.id ? { created: next } : {}));
      }
      confirmFallbacks(thread.fallbackChain_v1, draft.fallbackChain_v1 ?? []);
      if (command) await call("thread/command/run", { threadId: thread.id, name: command.name, ...(command.args ? { arguments: command.args } : {}), ...(attachmentIds.length ? { attachmentIds } : {}) });
      else await call("thread/prompt", { threadId: thread.id, text: prompt, ...(attachmentIds.length ? { attachmentIds } : {}), ...(directive ? { directive } : {}) });
      if (gone()) return;
      // Sent: the next new chat starts blank, and whatever still runs for this draft is ignored.
      store.patch({ newChat: null, newChatGen: gen + 1 });
      onOpen(thread.id);
    } catch (e) {
      // A command's text went with the slash menu: it comes back in the box with the reason.
      set({ error: errorText(e), busy: false, ...(command ? { text: prompt } : {}) });
    }
  };
  const openBrowser = () => {
    if (needsChoice) { set({ error: "Choose a computer before browsing for a folder." }); return; }
    if (isChat) onSurface?.("work");
    setBrowsing(true);
    setOpenProjects(false);
  };
  /** A project menu choice: Chat, or Work in a project (or none) — switching the kind of thread when it differs. */
  const chooseWhere = (next: ThreadSurface, picked?: Project | null) => {
    if (next !== surface) onSurface?.(next);
    if (picked !== undefined) set({ picked });
    closeProjects();
  };
  const closeProjects = () => { setOpenProjects(false); projectTrigger.current?.focus(); };
  // Arrow keys walk the menu items; Escape closes it back onto its button.
  const projectKeys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); return closeProjects(); }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  // Once a thread exists its project and computer are fixed; model, thinking, access and mode can still change.
  const locked = created !== null;
  const chooseModel = (next: string, level?: ThinkingLevel) => update((d) => ({
    model: next,
    // thread/create refuses a level the model doesn't offer, so an unsupported choice falls back to Automatic.
    thinking: level ?? (models.find((m) => m.id === next)?.thinkingLevels?.some((l) => l === d.thinking) ? d.thinking : "auto"),
  }));
  const composer = useRef<HTMLDivElement>(null);
  // The slash menu lists the picked folder's project commands before the session exists (commands/list by folder).
  const commandWhere = useMemo(() => (!isChat && connectionId ? { connectionId, projectRoot: project?.path ?? null } : null), [isChat, connectionId, project?.path]);
  const slash = useSlash({
    call, store, thread: null, where: commandWhere, model, mode, models, openSettings, newChat, openPalette, openThread,
    send: (next, directive) => void send(next, directive),
    runCommand: (name, args) => send(undefined, undefined, { name, args }),
    setModel: chooseModel,
    setThinking: (next) => set({ thinking: next }),
    setMode: (next) => set({ mode: next }),
    openModelPicker: () => composer.current?.querySelector<HTMLButtonElement>(".run-chip")?.click(),
  }, text, (next) => set({ text: next }));

  const permission = permissionModeOf({ mode, autonomy: access });
  const setPermission = (next: PermissionMode) => {
    const patch = permissionPatch(next, { mode });
    set({ mode: patch.mode, ...(patch.autonomy ? { access: patch.autonomy } : {}) });
  };
  const dictated = useComposerDictation((change) => update((d) => ({ text: change(d.text) })));
  const canSend = (!!text.trim() || !!attachments.ids.length) && (isChat || !!connectionId) && !busy && !attachments.pending && !(checking && !created) && !dictated.listening;

  const envRow = (
    <div className="new-task-context dk-env-row">
      <div className="project-select" ref={projectMenu}>
        <button ref={projectTrigger} type="button" className="project-trigger dk-chip dk-env" aria-haspopup="menu" aria-expanded={openProjects} disabled={locked}
          title={isChat ? "Everyday chat, no project" : project?.path ?? "Work without a project folder"} onClick={() => setOpenProjects(!openProjects)}>
          <Icon name={isChat ? "apollo" : "folder"} />
          <span>{isChat ? "Chat" : project?.label ?? "No folder"}</span>
          <Icon name="chevron-down" />
        </button>
        {openProjects && (
          <div className="project-menu" role="menu" onKeyDown={projectKeys}>
            {onSurface && (
              <button role="menuitem" aria-current={isChat || undefined} onClick={() => chooseWhere("chat")}>
                Chat <small>Everyday chat, no project</small>
              </button>
            )}
            {projects.map((p) => (
              <button role="menuitem" key={`${p.connectionId}:${p.path}`} onClick={() => chooseWhere("work", p)}>
                {p.label}
                <small>{[p.path, connections.length > 1 && connections.find((c) => c.id === p.connectionId)?.name].filter(Boolean).join(" · ")}</small>
              </button>
            ))}
            <button role="menuitem" onClick={() => chooseWhere("work", null)}>
              No project <small>{onSurface ? "Work on a computer without a folder" : "Just chat"}</small>
            </button>
            <button role="menuitem" disabled={needsChoice} title={needsChoice ? "Choose a computer before browsing for a folder" : undefined} onClick={openBrowser}>Browse for a folder…</button>
          </div>
        )}
      </div>
      {isChat ? null : (connections.length > 1 || needsChoice) && !locked
        // A project's paths belong to its own computer, so choosing another computer starts without a project.
        // With no computer assumed, the value is a prompt that matches no option, so the picker shows it.
        ? <Picker className="connection-select" icon="laptop" label="Computer" value={connectionId || CHOOSE_COMPUTER} options={connections.map((c) => ({ value: c.id, label: c.name }))} onChange={(next) => set({ chosenConnection: next, picked: next === connectionId ? project : null })} />
        : connection && <span className="connection-name dk-chip dk-env" title="Computer"><Icon name="laptop" />{connection.name}</span>}
      {!isChat && project && (gitHere?.repo === true || gitHere?.error) && (
        <button type="button" role="switch" className="dk2-toggle" aria-checked={wantWorktree} disabled={locked || !!gitHere.error}
          title={gitHere.error ? `Couldn't check whether this folder is a Git repository: ${gitHere.error}` : locked ? "Fixed once the session exists" : "Work on a new branch in its own Git worktree, starting from your checkout's current state. Your checkout stays as it is until you apply."}
          onClick={() => set({ worktree: !draft.worktree })}>
          <Icon name="branch" />Use a worktree<span className="dk2-switch" aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return (
    <section className="new-chat" aria-label="New chat">
      <div className="new-chat-inner">
        <header className="new-task-head dk-hello">
          <span className="dk-hello-mark" aria-hidden="true"><Icon name="apollo" /></span>
          <h1>What's on your mind?</h1>
        </header>
        <div ref={composer} className="composer new-chat-composer">
          {slash.panel}
          <ComposerFrame
            textRef={textRef}
            value={text}
            onChange={(next) => set({ text: next })}
            onSubmit={() => slash.submit() || void send()}
            onKeyDown={(e) => {
              if (isModeCycle(e)) { e.preventDefault(); setPermission(nextPermissionMode(permission)); return; }
              slash.onKeyDown(e);
            }}
            onCommands={() => { set({ text: text.startsWith("/") ? text : `/${text}` }); textRef.current?.focus(); }}
            onManageCommands={() => openSettings("commands")}
            label="Ask Apollo"
            placeholder="Message Apollo"
            hint="Enter starts the session, Shift+Enter for a new line, Shift+Tab cycles the permission mode, hold Ctrl+Space to dictate"
            autoFocus
            attachments={attachments}
            error={error}
            listening={dictated.listening}
            partial={dictated.partial}
            right={<>
              {(text.trim() || attachments.items.length > 0) && (
                <button type="button" className="dk-cbtn send-button" aria-label="Start chat" disabled={!canSend} title={attachments.pending ? "Waiting for attachments to upload" : checking && !created ? "Checking which computer this app is on" : needsChoice ? "Choose a computer for this chat first" : "Start the session (Enter)"} onClick={() => slash.submit() || void send()}>
                  <Icon name="return" />
                </button>
              )}
              {dictated.mic}
            </>}
            chinLeft={dictated.wave ?? (dictated.notice ? <span className="dk-dict-note">{dictated.notice}</span> : <span className="dk-tags"><ModeSelect value={mode} onChange={(next) => set({ mode: next })} /></span>)}
            chin={<>
              <RunSettings
                model={model}
                thinking={thinking}
                chat={isChat}
                showEffort={false}
                onModel={(next) => chooseModel(next)}
                onThinking={(next) => set({ thinking: next })}
                // Before the first send the chain lives in the draft; thread/create and the first update carry it.
                fallbacks={isChat ? undefined : { count: draft.fallbackChain_v1?.length ?? 0, editor: <FallbackEditor startOpen primary={model} value={draft.fallbackChain_v1 ?? []} save={async (fallbackChain_v1) => { set({ fallbackChain_v1 }); }} /> }}
              />
              <FastChip models={models} model={model} onModel={(next) => chooseModel(next)} />
              <EffortChip model={models.find((m) => m.id === model)} value={thinking} onChange={(next) => set({ thinking: next })} />
              <PermissionChip value={permission} onChange={setPermission} />
            </>}
          />
        </div>
        {(!isChat || onSurface) && envRow}
        {!isChat && gitHere?.error && <p className="muted new-chat-note" role="status">Couldn't check whether {project?.label ?? "this folder"} is a Git repository, so it can't start in a worktree: {gitHere.error}</p>}
        {!isChat && !locked && !explicit && <WhereNote target={newWork === "checking" && !checking ? null : newWork} />}
        {noProvider ? (
          <p className="muted new-chat-note">
            {SIGN_IN}
            <button type="button" className="primary" onClick={() => openSettings("providers")}>Connect a provider</button>
          </p>
        ) : !isChat && !connections.length && <p className="muted new-chat-note">Connect to Apollo to start a chat.</p>}
      </div>
      {!isChat && browsing && (
        <ProjectBrowser
          connectionId={connectionId || connections[0]?.id || ""}
          onChoose={(p) => { set({ picked: p }); setBrowsing(false); }}
          onClose={() => setBrowsing(false)}
        />
      )}
    </section>
  );
}

/**
 * Why new work starts where it does, when the owner has not chosen: the desktop app's own computer, or the plain reason
 * Apollo could not tell, so it never quietly runs on the core's machine instead. Nothing for a browser or the iPhone app.
 */
function WhereNote({ target }: { target: NewWorkTarget | "checking" | null }) {
  if (!target || (target !== "checking" && target.status === "unknown")) return null;
  const names = (list: { name: string }[]) => list.map((c) => c.name).join(", ");
  const text =
    target === "checking"
      ? "Checking which computer this app is on…"
      : target.status === "matched"
        ? `Runs on ${target.connectionName}, the computer this app is on (${target.hostname}).`
        : target.status === "ambiguous"
          ? `This app is on ${target.hostname}, which more than one computer reaches: ${names(target.connections)}. Choose the computer or project for this chat.`
          : `This app is on ${target.hostname}, and no computer connected to Apollo is verified as ${target.hostname}${target.unverified.length ? ` (${names(target.unverified)} could not be checked)` : ""}. Choose the computer or project for this chat, or connect this one with Connect a computer in the command palette.`;
  return <p className="muted new-chat-note new-chat-where" role="status">{text}</p>;
}
