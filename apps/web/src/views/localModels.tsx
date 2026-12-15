// Local models (Ollama on this computer): the model sheet's stats rows, from the model-ollama plugin's
// `local/models` report. Without the report the rows fall back to the ordinary list.
import { useEffect, useState } from "react";
import type { ModelInfo } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore } from "../client/store";
import { ctxLabel, Icon } from "./common";
import type { PickerOption } from "./Picker";

/** Providers that run on the owner's own hardware; the picker lists them under "Local". */
export const LOCAL_PROVIDERS: Record<string, { plugin: string }> = { ollama: { plugin: "model-ollama" } };
export const isLocalProvider = (provider: string) => Object.hasOwn(LOCAL_PROVIDERS, provider);

/** A model running on this computer, not an Ollama cloud tag. */
export const isLocalModelId = (model: string) => isLocalProvider(model.split("/")[0]!) && !/[:-]cloud$/.test(model);

export interface LocalFit {
  state: "fits" | "fits_unloads" | "too_big";
  needBytes: number;
  budgetBytes: number;
  measured: boolean;
  unloads: string[];
}
export interface LocalModel {
  id: string;
  host: string;
  name: string;
  family: string | null;
  parameterSize: string | null;
  quantization: string | null;
  sizeBytes: number;
  contextLength: number | null;
  maxContextLength?: number | null;
  capabilities: string[];
  loaded: { sizeBytes: number; vramBytes: number; contextLength: number | null; expiresAt: string | null } | null;
  speed: { last: number; avg: number; samples: number } | null;
  fit: LocalFit | null;
}
export interface LocalHost {
  id: string;
  name: string;
  reachable: boolean;
  error: string | null;
  budgetBytes: number | null;
  budgetSource: string | null;
  totalRamBytes: number | null;
  loadedBytes: number;
}
export interface LocalReport { host: LocalHost; hosts: LocalHost[]; models: LocalModel[] }

function readReport(raw: unknown): LocalReport {
  const r = raw as Partial<LocalReport> | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.models) || !r.host || typeof r.host !== "object") throw new Error("The local model report could not be read.");
  return { host: r.host, hosts: Array.isArray(r.hosts) ? r.hosts : [r.host], models: r.models.filter((m) => m && typeof m.id === "string") };
}

export type LocalState = { report: LocalReport | null; error: string | null; loading: boolean };

/**
 * The Fully local button: one setting for every chat on a local model, so a new chat is covered before its first message
 * (a per-chat switch could only be pressed after the title request had already gone out).
 */
export function FullyLocalButton({ model }: { model: string }) {
  const { call } = useApp();
  const local = isLocalModelId(model);
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!local) return;
    let live = true;
    call("settings/get", {}).then((r) => { if (live) setOn(r?.settings?.localOnly_v1 === true); }, () => undefined);
    return () => { live = false; };
  }, [call, local]);
  if (!local || on === null) return null;
  const flip = () => {
    const next = !on;
    setOn(next);
    call("settings/update", { patch: { localOnly_v1: next } }).catch(() => setOn(!next));
  };
  return (
    <button type="button" className="chip fully-local" aria-label="Fully local" aria-pressed={on} onClick={flip}
      title={on ? "Fully local is on: local chats use no cloud service. Summaries run on this model, chats keep their first-message name, and memory saving and phone alerts are off. Tools still run on the chat's own connection." : "Fully local is off: titles and summaries use your cloud helper. Click to keep local chats off every cloud service."}>
      <Icon name="shield" />
      <span className="chip-value">{on ? "Fully local" : "Local + helper"}</span>
    </button>
  );
}

/** Reads the provider's local report each time the sheet opens on it. */
export function useLocalModels(provider: string, enabled: boolean): LocalState | null {
  const { call, store } = useApp();
  const connection = useStore(store, (s) => s.connState);
  const local = isLocalProvider(provider) ? LOCAL_PROVIDERS[provider]! : null;
  const [state, setState] = useState<LocalState & { provider: string }>({ provider: "", report: null, error: null, loading: false });
  useEffect(() => {
    if (!enabled || !local || connection !== "open") return;
    let live = true;
    setState((s) => ({ ...s, provider, loading: true, error: null }));
    call(`plugin/${local.plugin}/local/models`, {}).then(
      (raw) => { if (live) setState({ provider, report: readReport(raw), error: null, loading: false }); },
      (e: unknown) => { if (live) setState((s) => ({ provider, report: s.provider === provider ? s.report : null, error: e instanceof Error ? e.message : "Could not read local models.", loading: false })); },
    );
    return () => { live = false; };
  }, [call, connection, enabled, provider]);
  return enabled && local && state.provider === provider ? state : null;
}

/** Decimal gigabytes, as Ollama lists sizes. */
export const gb = (bytes: number) => `${bytes >= 10e9 ? (bytes / 1e9).toFixed(1) : (bytes / 1e9).toFixed(2).replace(/0$/, "")} GB`;
export { ctxLabel };
/** The model part of an Ollama name: `huihui_ai/qwen3:8b` → `qwen3:8b`. */
const shortName = (name: string) => name.split("/").at(-1)!.replace(/:latest$/, "");

export function fitLabel(fit: LocalFit): string {
  const base = fit.state === "fits" ? "Fits" : fit.state === "too_big" ? "Too big" : `Fits, unloads ${shortName(fit.unloads[0] ?? "")}${fit.unloads.length > 1 ? ` +${fit.unloads.length - 1}` : ""}`;
  return fit.measured ? base : `${base} · est.`;
}
export function fitTitle(fit: LocalFit): string {
  const need = `Needs ${gb(fit.needBytes)} of the ${gb(fit.budgetBytes)} GPU budget`;
  const how = fit.measured ? "measured by Ollama" : "estimated from the weights and KV cache";
  const unloads = fit.unloads.length ? `; Ollama unloads ${fit.unloads.join(", ")} first` : "";
  return `${need} (${how})${unloads}.`;
}

const BADGES = ["tools", "thinking", "vision"] as const;

/** The stats line under a local model: size · quant · context, badges, speed, loaded, fit. */
export function LocalStats({ m, isDefault }: { m: LocalModel; isDefault: boolean }) {
  const facts = [
    isDefault ? "Default" : "",
    gb(m.sizeBytes),
    m.quantization ?? "",
    m.contextLength ? `${ctxLabel(m.contextLength)} context` : "",
    m.speed ? `${Math.round(m.speed.avg)} tok/s` : "",
  ].filter(Boolean).join(" · ");
  return (
    <span className="local-stats">
      <small className="local-facts">{facts}</small>
      <span className="local-chips">
        {m.fit && <span className={`fit-chip fit-${m.fit.state}${m.fit.measured ? "" : " fit-est"}`} title={fitTitle(m.fit)}>{fitLabel(m.fit)}</span>}
        {m.loaded && <span className="local-badge local-loaded" title={`In memory: ${gb(m.loaded.sizeBytes)}${m.loaded.contextLength ? ` at ${ctxLabel(m.loaded.contextLength)} context` : ""}`}>loaded</span>}
        {BADGES.filter((b) => m.capabilities.includes(b)).map((b) => <span key={b} className="local-badge">{b}</span>)}
      </span>
    </span>
  );
}

/** Rows for a local provider: the plugin's report joined to the offered models, by name; unreported ones stay plain. */
export function localOptions(models: ModelInfo[], report: LocalReport, fallback: PickerOption[], defaultModel: string | null): PickerOption[] {
  const byId = new Map(report.models.map((m) => [m.id, m]));
  return fallback.map((o) => {
    const m = byId.get(o.value);
    if (!m || !models.some((x) => x.id === o.value)) return o;
    const detail = [gb(m.sizeBytes), m.quantization, m.contextLength ? `${ctxLabel(m.contextLength)} context` : "", ...m.capabilities.filter((c) => (BADGES as readonly string[]).includes(c)), m.loaded ? "loaded" : "", m.fit ? fitLabel(m.fit) : ""].filter(Boolean).join(" · ");
    return { ...o, detail, meta: <LocalStats m={m} isDefault={o.value === defaultModel} /> };
  });
}

/** One line about the host's memory, so the fit chips have their yardstick. */
export function localHostNote(state: LocalState | null): string | null {
  if (!state) return null;
  const h = state.report?.host;
  if (state.error && !h) return `Couldn't read local model stats: ${state.error}`;
  if (!h) return state.loading ? "Reading local model stats…" : null;
  if (!h.reachable) return h.error ?? "Ollama is not reachable.";
  const budget = h.budgetBytes ? `GPU budget ${gb(h.budgetBytes)}${h.budgetSource ? ` (${h.budgetSource})` : ""}` : "";
  return [budget, h.loadedBytes ? `${gb(h.loadedBytes)} loaded` : "nothing loaded"].filter(Boolean).join(" · ");
}
