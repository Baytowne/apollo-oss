import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { SkillInfo } from "@apollo/protocol";
import { Icon, Prose, errorText } from "./common";
import type { CommandInfo_v1 } from "@apollo/protocol";
import { COMMANDS, filterCommands, ownerCommands, parseSlash, shadowedCommands, skillCommands, type SlashCard, type SlashCommand, type SlashEnv } from "./slash";
import { openCommand, useCommands } from "./desk/Commands";
import "./slash.css";

export type SlashHost = Omit<SlashEnv, "show" | "confirm">;

interface Confirming {
  question: string;
  action: string;
  run: () => Promise<unknown>;
}

/**
 * Slash commands for a composer: "/" at the start opens a filterable menu above the box, Enter or the send button runs
 * a known `/command args`, and anything else (a path like "/Users/x") is left to send as a message. `onKeyDown` runs
 * before the composer's own keys; `submit` returns false when the text is not a command.
 */
export function useSlash(host: SlashHost, text: string, setText: (text: string) => void): {
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  submit: () => boolean;
  panel: ReactNode;
} {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [card, setCard] = useState<SlashCard | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const listId = useId();
  const slashing = text.startsWith("/");
  const { call } = host;

  // Skills load the first time "/" is typed, so a chat that never uses the menu never asks.
  useEffect(() => {
    if (!slashing || skills) return;
    let live = true;
    call("profile/skills", {}).then((r) => { if (live) setSkills(r.skills); }, () => { if (live) setSkills([]); });
    return () => { live = false; };
  }, [slashing, skills, call]);

  // The owner's commands load with the skills, the first time "/" is typed, and again when the session's folder or
  // computer changes or a command is saved.
  const [wanted, setWanted] = useState(false);
  useEffect(() => { if (slashing) setWanted(true); }, [slashing]);
  const owned = useCommands(call, host.thread, wanted, host.thread ? null : host.where);
  // `commands` resolves a typed name: built-ins first, so a built-in wins a name it shares with a command. The menu
  // lists the owner's own commands first, where "/" shows them, and a row a built-in shadows after that built-in.
  // Shadowed rows open the command in Settings → Commands; they are listed, never run by typing their name.
  const { commands, listed } = useMemo(() => {
    const show = (c: CommandInfo_v1, env: SlashEnv) => { openCommand(c, env.thread ? null : env.where); env.openSettings("commands"); };
    const mine = ownerCommands(owned.list?.commands ?? [], COMMANDS, show);
    const skillRows = skillCommands(skills ?? [], [...COMMANDS, ...mine]);
    const shadowed = mine.filter((c) => c.blocked);
    const losers = shadowedCommands(owned.list?.shadowed ?? [], owned.list?.commands ?? [], show);
    return {
      commands: [...COMMANDS, ...mine, ...skillRows],
      listed: [...mine.filter((c) => !c.blocked), ...COMMANDS, ...shadowed, ...losers, ...skillRows],
    };
  }, [skills, owned.list]);
  const query = /^\/[\w.:-]*$/.test(text) ? text.slice(1) : null;
  const matches = useMemo(() => (query === null ? [] : filterCommands(listed, query)), [listed, query]);
  const open = query !== null && text !== dismissed && matches.length > 0;
  const at = Math.min(active, Math.max(0, matches.length - 1));
  useEffect(() => setActive(0), [query]);

  const env: SlashEnv = {
    ...host,
    show: setCard,
    confirm: (question, action, run) => setConfirming({ question, action, run }),
  };
  const execute = (command: SlashCommand, args: string) => {
    const reason = command.blocked?.(env) ?? null;
    if (reason) {
      setError(`/${command.name}: ${reason}.`);
      return;
    }
    setText("");
    setError(null);
    setCard(null);
    setConfirming(null);
    setRunning(true);
    Promise.resolve()
      .then(() => command.run(env, args))
      .catch((e: unknown) => setError(`/${command.name}: ${errorText(e)}`))
      .finally(() => setRunning(false));
  };
  /** Tab completes the name; Enter runs a command whose arguments are optional and completes one that needs them. */
  const pick = (command: SlashCommand, how: "complete" | "run") => {
    if (command.open && (how === "run" || command.blocked)) {
      setText("");
      setError(null);
      command.open(env);
      return;
    }
    if (how === "complete" || command.args?.startsWith("<") || command.takesArgs) setText(`/${command.name} `);
    else execute(command, "");
  };
  const submit = () => {
    const parsed = parseSlash(commands, text.trim());
    if (!parsed) return false;
    execute(parsed.command, parsed.args);
    return true;
  };
  const settle = (ok: boolean) => {
    const c = confirming;
    setConfirming(null);
    if (!ok || !c) return;
    setRunning(true);
    c.run().catch((e: unknown) => setError(errorText(e))).finally(() => setRunning(false));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((at + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
      } else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        pick(matches[at]!, e.key === "Tab" ? "complete" : "run");
      } else if (e.key === "Escape") {
        // Window Escape stops the run; closing the menu must not.
        e.preventDefault();
        setDismissed(text);
      }
      return;
    }
    if (e.key === "Escape" && (confirming || card || error)) {
      e.preventDefault();
      setConfirming(null);
      setCard(null);
      setError(null);
    }
  };

  const panel = (
    <>
      {open && (
        <div className="slash-menu" role="listbox" id={listId} aria-label="Commands">
          {matches.map((c, i) => {
            const reason = c.blocked?.(env) ?? null;
            return (
              <div
                key={c.key ?? c.name}
                role="option"
                aria-selected={i === at}
                aria-disabled={reason && !c.open ? true : undefined}
                className={`slash-item${i === at ? " active" : ""}${reason && !c.open ? " disabled" : ""}${c.open ? " opens" : ""}`}
                title={reason ?? undefined}
                onPointerDown={(e) => e.preventDefault()}
                onPointerEnter={() => setActive(i)}
                onClick={() => pick(c, "run")}
              >
                <span className="slash-name">/{c.name}</span>
                {c.args && <span className="slash-args">{c.args}</span>}
                <span className="slash-desc">{reason ?? c.description}</span>
                {c.source && <span className="dk2-slash-src">{c.source}</span>}
              </div>
            );
          })}
          {owned.error && <div className="slash-item disabled" role="note">Your commands couldn't be read: {owned.error}</div>}
        </div>
      )}
      {confirming && (
        <div className="composer-confirm" role="group" aria-label={confirming.action} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); settle(false); } }}>
          <span>{confirming.question}</span>
          <div className="composer-confirm-actions">
            <button type="button" className={confirming.action === "Delete" ? "danger" : undefined} onClick={() => settle(true)}>{confirming.action}</button>
            <button type="button" autoFocus onClick={() => settle(false)}>Cancel</button>
          </div>
        </div>
      )}
      {error && (
        <div className="composer-error slash-error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setError(null)}><Icon name="close" /></button>
        </div>
      )}
      {card && card.text !== "" && (
        <section className="slash-card" aria-label={card.title} aria-busy={card.text === null}>
          <header>
            <h2>{card.title}</h2>
            <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setCard(null)}><Icon name="close" /></button>
          </header>
          {card.text === null ? <p className="muted">Thinking…</p> : <Prose text={card.text} />}
        </section>
      )}
      {running && !card && <span className="sr-only" role="status">Running command…</span>}
    </>
  );
  return { onKeyDown, submit, panel };
}
