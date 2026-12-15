import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ThinkingLevel } from "@apollo/protocol";
import { refreshModelsCatalog } from "../client/models";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Icon, errorText, modelLabel } from "./common";
import { modelOptions } from "./Composer";
import { OptionList } from "./Picker";
import { THINKING, effortLevels } from "./effort";

export type FallbackEntry = { model: string; thinking?: ThinkingLevel };

/** Older cores may ignore unknown fields; a successful RPC alone is not a saved chain. */
export function confirmFallbacks(saved: readonly FallbackEntry[] | undefined, expected: readonly FallbackEntry[]): void {
  const actual = saved ?? [];
  if (actual.length !== expected.length || actual.some((v, i) => v.model !== expected[i]!.model || (v.thinking ?? "auto") !== (expected[i]!.thinking ?? "auto"))) {
    throw new Error("The server did not confirm these fallbacks. Your draft is still here; update the server or change the fallbacks before sending.");
  }
}

interface DraftRow {
  key: number;
  entry: FallbackEntry;
}

/** Local edits are a draft; per-row model buttons edit in place and only a resolved save closes the editor. */
export function FallbackEditor({ value, save, busy = false, primary, startOpen = false }: {
  value: readonly FallbackEntry[];
  /** Opens with the draft already showing, for a place that exists only to edit the chain (the model picker's page). */
  startOpen?: boolean;
  save: (chain: FallbackEntry[]) => Promise<unknown>;
  busy?: boolean;
  primary?: string;
}) {
  const { call, store } = useApp();
  const models = useStore(store, (s) => s.models);
  const nextKey = useRef(1);
  const toRows = (entries: readonly FallbackEntry[]): DraftRow[] => entries.map((entry) => ({ key: nextKey.current++, entry: { ...entry } }));

  const [draftRows, setDraftRows] = useState<DraftRow[] | null>(() => (startOpen ? toRows(value) : null));
  const [editingKey, setEditingKey] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const rowTriggerRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const rowPickerRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const addPickerRef = useRef<HTMLDivElement>(null);
  const open = draftRows !== null;

  useEffect(() => {
    if (editingKey === null) return;
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rowTriggerRefs.current.get(editingKey)?.contains(target) || rowPickerRefs.current.get(editingKey)?.contains(target)) return;
      setEditingKey(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [editingKey]);

  useEffect(() => {
    if (!adding) return;
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (addTriggerRef.current?.contains(target) || addPickerRef.current?.contains(target)) return;
      setAdding(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [adding]);

  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const draft = useMemo(() => (draftRows ? draftRows.map((r) => r.entry) : []), [draftRows]);

  const hasMoreModels = useMemo(() => {
    if (!draftRows || draftRows.length >= 5) return false;
    const taken = new Set([primary, ...draftRows.map((r) => r.entry.model)].filter(Boolean));
    return models.some((m) => !taken.has(m.id));
  }, [draftRows, models, primary]);

  const available = useMemo(() => {
    if (!draftRows || !adding) return [];
    const taken = new Set([primary, ...draftRows.map((r) => r.entry.model)].filter(Boolean));
    return modelOptions(models.filter((m) => !taken.has(m.id)), "");
  }, [draftRows, adding, models, primary]);

  const editingOptions = useMemo(() => {
    if (!draftRows || editingKey === null) return [];
    const row = draftRows.find((r) => r.key === editingKey);
    if (!row) return [];
    const taken = new Set([primary, ...draftRows.filter((r) => r.key !== editingKey).map((r) => r.entry.model)].filter(Boolean));
    const current = row.entry.model === primary ? "" : row.entry.model;
    return modelOptions(models.filter((m) => !taken.has(m.id)), current);
  }, [draftRows, editingKey, models, primary]);

  const close = () => {
    setDraftRows(null);
    setEditingKey(null);
    setAdding(false);
    setError(null);
    trigger.current?.focus();
  };

  const persist = async () => {
    if (!draftRows) return;
    setSaving(true);
    setError(null);
    try {
      await save(draft);
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refreshModelsCatalog(call, store);
    } catch (e) {
      setRefreshError(errorText(e));
    } finally {
      setRefreshing(false);
    }
  };

  const move = (at: number, direction: number) => setDraftRows((rows) => {
    if (!rows) return rows;
    const next = [...rows];
    [next[at], next[at + direction]] = [next[at + direction]!, next[at]!];
    return next;
  });

  return (
    <div className="fallback-control">
      <button
        ref={trigger}
        type="button"
        className="text-button fallback-trigger"
        aria-expanded={open}
        aria-controls={id}
        disabled={saving}
        onClick={() => {
          if (open) close();
          else {
            setDraftRows(toRows(value));
            setEditingKey(null);
            setAdding(false);
            setError(null);
            setRefreshError(null);
          }
        }}
      >
        {value.length ? `Fallback models · ${value.length}` : "Configure fallback models"}
      </button>
      {draftRows !== null && (
        <section
          className="fallback-editor"
          id={id}
          aria-label="Fallback models"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !saving && editingKey === null && !adding) {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        >
          <div className="fallback-head">
            <strong>Fallback models</strong>
            <div className="fallback-head-actions">
              <button type="button" className="text-button" disabled={refreshing} onClick={() => void refresh()}>
                {refreshing ? "Refreshing…" : "Refresh models"}
              </button>
              <span>{draftRows.length}/5</span>
            </div>
          </div>
          <p className="muted">
            Tried in this order if the primary model cannot continue.{" "}
            {busy ? "Changes apply to the next turn." : "Each route may use a different account or billing."}
          </p>
          {refreshError && <p className="error" role="alert">{refreshError}</p>}
          {!draftRows.length && <p className="fallback-empty">No fallback models. A failed request stops here.</p>}
          <ol className="fallback-list">
            {draftRows.map((row, i) => {
              const entry = row.entry;
              const info = modelById.get(entry.model);
              const supported = effortLevels(info);
              const editingThis = editingKey === row.key;
              const displayName = info?.displayName ?? modelLabel(entry.model);
              return (
                <li key={row.key}>
                  <button
                    ref={(el) => {
                      if (el) rowTriggerRefs.current.set(row.key, el);
                      else rowTriggerRefs.current.delete(row.key);
                    }}
                    type="button"
                    className="fallback-model fallback-model-trigger"
                    aria-label={`Fallback ${i + 1} model: ${displayName}`}
                    aria-haspopup="listbox"
                    aria-expanded={editingThis}
                    title={entry.model}
                    onClick={() => {
                      setAdding(false);
                      setEditingKey((cur) => (cur === row.key ? null : row.key));
                    }}
                  >
                    <span className="fallback-model-trigger-text">
                      <span>{displayName}</span>
                      <small>{entry.model}</small>
                    </span>
                    <Icon name="chevron-down" />
                  </button>
                  {editingThis && (
                    <div
                      ref={(el) => {
                        if (el) rowPickerRefs.current.set(row.key, el);
                        else rowPickerRefs.current.delete(row.key);
                      }}
                      className="fallback-row-picker"
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingKey(null);
                          rowTriggerRefs.current.get(row.key)?.focus();
                        }
                      }}
                    >
                      <OptionList
                        label={`Fallback ${i + 1} model`}
                        value={entry.model}
                        searchable
                        autoFocus
                        options={editingOptions}
                        onEscape={() => {
                          setEditingKey(null);
                          rowTriggerRefs.current.get(row.key)?.focus();
                        }}
                        onChange={(nextModel) => {
                          const nextInfo = modelById.get(nextModel);
                          const prev = entry.thinking ?? "auto";
                          const keep = prev !== "auto" && !!nextInfo?.thinkingLevels?.includes(prev);
                          const nextEntry: FallbackEntry = keep ? { model: nextModel, thinking: entry.thinking } : { model: nextModel };
                          setDraftRows((rows) => (rows ? rows.map((r) => (r.key === row.key ? { ...r, entry: nextEntry } : r)) : rows));
                          setEditingKey(null);
                          rowTriggerRefs.current.get(row.key)?.focus();
                        }}
                      />
                    </div>
                  )}
                  <label className="fallback-effort">
                    <span className="sr-only">Effort for fallback {i + 1}</span>
                    <select
                      aria-label={`Effort for fallback ${i + 1}`}
                      value={entry.thinking ?? "auto"}
                      disabled={!supported.length && (entry.thinking ?? "auto") === "auto"}
                      onChange={(e) => {
                        const thinking = e.target.value as ThinkingLevel;
                        setDraftRows((rows) => (rows ? rows.map((r) => (
                          r.key === row.key
                            ? { ...r, entry: thinking === "auto" ? { model: r.entry.model } : { model: r.entry.model, thinking } }
                            : r
                        )) : rows));
                      }}
                    >
                      {!supported.length && (entry.thinking ?? "auto") === "auto" && <option value="auto">Default</option>}
                      {(supported.length > 0 || (entry.thinking ?? "auto") !== "auto") && !supported.includes(entry.thinking ?? "auto") && <option disabled value={entry.thinking}>{THINKING[entry.thinking!]} (unavailable)</option>}
                      {supported.map((level) => <option key={level} value={level}>{THINKING[level]}</option>)}
                    </select>
                  </label>
                  <div className="fallback-order">
                    <button type="button" aria-label={`Move fallback ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>Up</button>
                    <button type="button" aria-label={`Move fallback ${i + 1} down`} disabled={i === draftRows.length - 1} onClick={() => move(i, 1)}>Down</button>
                    <button
                      type="button"
                      aria-label={`Remove fallback ${i + 1}`}
                      onClick={() => {
                        if (editingKey === row.key) setEditingKey(null);
                        setDraftRows((rows) => (rows ? rows.filter((r) => r.key !== row.key) : rows));
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
          {adding && draftRows.length < 5 && (
            <div
              ref={addPickerRef}
              className="fallback-row-picker"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setAdding(false);
                  addTriggerRef.current?.focus();
                }
              }}
            >
              <OptionList
                label="Fallback model"
                value=""
                searchable
                autoFocus
                options={available}
                onEscape={() => {
                  setAdding(false);
                  addTriggerRef.current?.focus();
                }}
                onChange={(model) => {
                  setDraftRows((rows) => (rows ? [...rows, { key: nextKey.current++, entry: { model } }] : rows));
                  setAdding(false);
                  addTriggerRef.current?.focus();
                }}
              />
            </div>
          )}
          {error && <p className="error" role="alert">Fallbacks were not saved: {error}</p>}
          <div className="actions">
            <button
              ref={addTriggerRef}
              type="button"
              aria-expanded={adding}
              disabled={draftRows.length >= 5 || (!adding && !hasMoreModels)}
              onClick={() => {
                setEditingKey(null);
                setAdding((a) => !a);
              }}
            >
              {adding ? "Hide model catalog" : "Add fallback"}
            </button>
            <button type="button" onClick={close}>Cancel</button>
            <button type="button" className="primary" disabled={saving} onClick={() => void persist()}>
              {saving ? "Saving…" : "Save fallbacks"}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
