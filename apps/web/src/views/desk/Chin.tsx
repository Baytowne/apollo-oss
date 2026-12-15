import { useEffect, useRef, useState } from "react";
import type { Item, ModelInfo, Thread, ThinkingLevel } from "@apollo/protocol";
import { THINKING, effortLevels } from "../effort";
import { Icon, ctxLabel, modelVariant } from "../common";
import { DeskMenu, MenuItem } from "./Menu";
import { PERMISSION_MODES, permissionInfo, type PermissionMode } from "./modes";

/** The permission mode chip and its menu (SPEC: one picker for access and plan). */
export function PermissionChip({ value, onChange, disabled }: { value: PermissionMode; onChange: (m: PermissionMode) => void; disabled?: boolean }) {
  const current = permissionInfo(value);
  return (
    <DeskMenu label="Permission mode" triggerClass={`dk-chip dk-mode mode-${value}`} triggerLabel={`Permission mode: ${current.label}`}
      triggerTitle={`${current.label}: ${current.detail} (Shift+Tab cycles)`} trigger={<>{(value === "full" || value === "plan") && <span className="dk-mode-dot" aria-hidden="true" />}{current.short}</>} width={320} disabled={disabled}>
      {(close) => <>
        {PERMISSION_MODES.map((m) => (
          <MenuItem key={m.id} role="menuitemradio" checked={m.id === value} title={m.more}
            label={<span className={`mode-${m.id}`}>{m.label}</span>}
            detail={m.more ? `${m.detail} ${m.more}` : m.detail}
            onSelect={() => { close(); if (m.id !== value) onChange(m.id); }} />
        ))}
        <div className="dk-mhint">Shift+Tab in the composer cycles modes</div>
      </>}
    </DeskMenu>
  );
}

/** The thinking effort chip: only the levels the provider reports for the model; Auto lets the model decide. */
export function EffortChip({ model, value, onChange, locked = false }: { model: ModelInfo | undefined; value: ThinkingLevel; onChange: (l: ThinkingLevel) => void; locked?: boolean }) {
  const levels = effortLevels(model);
  if (!levels.length) return null;
  const offered = value === "auto" || levels.includes(value);
  return (
    <DeskMenu label="Thinking effort" triggerClass="dk-chip" triggerLabel={`Effort: ${THINKING[value]}`} width={220} disabled={locked}
      triggerTitle={offered ? `Thinking effort: ${THINKING[value]}` : `${THINKING[value]} is not offered by this model`} trigger={THINKING[value]}>
      {(close) => <>
        <div className="dk-mlabel">Thinking effort</div>
        {levels.map((l) => (
          <MenuItem key={l} role="menuitemradio" checked={l === value} label={THINKING[l]}
            detail={l === "auto" ? "The model decides where it can; otherwise Apollo picks per message, never above high." : undefined}
            onSelect={() => { close(); if (l !== value) onChange(l); }} />
        ))}
      </>}
    </DeskMenu>
  );
}

const hasFast = (id: string) => modelVariant(id).notes.includes("Fast");

/**
 * The same model's fast and regular variants (e.g. `…[fast=true]`), when the catalog offers both. `null` when the model
 * has no fast variant, so the chip is left out.
 */
export function fastPair(models: readonly ModelInfo[], current: string): { on: boolean; other: string } | null {
  if (!current) return null;
  const key = modelVariant(current).key;
  const on = hasFast(current);
  const siblings = models.filter((m) => m.id !== current && modelVariant(m.id).key === key && hasFast(m.id) !== on);
  if (!siblings.length) return null;
  // The plainest counterpart: fewest other route notes.
  const other = siblings.sort((a, b) => modelVariant(a.id).notes.length - modelVariant(b.id).notes.length || a.id.length - b.id.length)[0]!;
  return { on, other: other.id };
}

export function FastChip({ models, model, onModel, locked = false }: { models: readonly ModelInfo[]; model: string; onModel: (id: string) => void; locked?: boolean }) {
  const pair = fastPair(models, model);
  if (!pair) return null;
  return (
    <button type="button" className={`dk-chip${pair.on ? " on" : " dim"}`} aria-pressed={pair.on} disabled={locked}
      title={pair.on ? `Fast variant on (${model}); click for the regular one` : `Use this model's fast variant (${pair.other})`}
      onClick={() => onModel(pair.other)}>
      Fast
    </button>
  );
}

/** Context used by the latest request, as a percent of the window; null when no provider reported it yet. */
export function contextUse(thread: Thread, items: readonly Item[], models: readonly ModelInfo[]): { pct: number | null; estimate: boolean; capacity: number | null; input: number | null } {
  const busy = thread.status === "running" || thread.status === "waiting_approval";
  const request = items.findLast((i) => i.kind === "model_request");
  const r = request?.kind === "model_request" ? request : null;
  const model = r?.model ?? (busy ? null : thread.model);
  const u = thread.usage?.modelId === model ? thread.usage : null;
  const capacity = r?.contextWindow ?? u?.contextWindow ?? models.find((m) => m.id === model)?.contextWindow ?? null;
  const input = r?.inputTokens ?? u?.inputTokens ?? null;
  if (input !== null && capacity) return { pct: Math.min(100, (input / capacity) * 100), estimate: false, capacity, input };
  const guess = r?.estimatedInputTokens ?? null;
  if (guess !== null && capacity) return { pct: Math.min(100, (guess / capacity) * 100), estimate: true, capacity, input: guess };
  return { pct: null, estimate: false, capacity, input };
}

export function contextText(c: ReturnType<typeof contextUse>): string {
  if (c.pct === null) return c.capacity ? `Context not reported yet · ${ctxLabel(c.capacity)} window` : "Context not reported yet";
  return `${c.estimate ? "~" : ""}${Math.round(c.pct)}% of ${c.capacity ? ctxLabel(c.capacity) : "the"} context used`;
}

export function Ring({ pct }: { pct: number | null }) {
  const r = 6.5;
  const len = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, pct ?? 0));
  return (
    <svg className="dk-ringsvg" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r={r} className="trk" />
      <circle cx="8" cy="8" r={r} className={`val${p >= 90 ? " hot" : p >= 70 ? " warm" : ""}`} strokeDasharray={`${(len * p) / 100} ${len}`} />
    </svg>
  );
}

/** The context ring: percent used; opens the activity panel. */
export function ContextRing({ use, onClick, pressed }: { use: ReturnType<typeof contextUse>; onClick?: () => void; pressed?: boolean }) {
  const text = contextText(use);
  if (!onClick) return <span className="dk-ring" role="img" aria-label={text} title={text}><Ring pct={use.pct} /></span>;
  return (
    <button type="button" className="dk-ring" aria-label={`${text}. Show or hide the activity panel`} aria-pressed={pressed} title={text} onClick={onClick}>
      <Ring pct={use.pct} />
    </button>
  );
}

/** The dictation waveform: the recent input levels as bars, newest on the right. */
export function Waveform({ level, bars = 24 }: { level: number; bars?: number }) {
  const [history, setHistory] = useState<number[]>(() => Array<number>(bars).fill(0));
  const last = useRef(-1);
  useEffect(() => {
    if (level === last.current) return;
    last.current = level;
    setHistory((h) => [...h.slice(1 - bars), Math.max(0, Math.min(1, level))]);
  }, [level, bars]);
  return (
    <div className="dk-wave" role="img" aria-label="Listening">
      {history.map((h, i) => <i key={i} style={{ height: `${3 + h * 13}px` }} />)}
    </div>
  );
}

/** The + on the left of the box: add files or images, or open the slash commands. */
export function PlusMenu({ onFiles, onCommands, onManageCommands, disabled }: { onFiles: () => void; onCommands?: () => void; /** Opens the Commands screen. */ onManageCommands?: () => void; disabled?: boolean }) {
  return (
    <DeskMenu label="Add" triggerClass="dk-cbtn" triggerLabel="Add files or commands" triggerTitle="Add files or images, or run a command" placement="up" align="start" width={240} disabled={disabled}
      trigger={<Icon name="plus" />}>
      {(close) => <>
        <MenuItem icon={<Icon name="file" />} label="Add files or images" onSelect={() => { close(); onFiles(); }} />
        {onCommands && <MenuItem icon={<Icon name="info" />} label="Run a command" detail="Type / at the start of the box" onSelect={() => { close(); onCommands(); }} />}
        {onManageCommands && <MenuItem icon={<Icon name="edit" />} label="Commands…" detail="Write and edit your own /commands" onSelect={() => { close(); onManageCommands(); }} />}
      </>}
    </DeskMenu>
  );
}
