import { THINKING, effortLevels } from "./effort";
import { ContainedTag, retentionLockText } from "./Contained";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { AttachmentInfo, Autonomy, ModelInfo, QueuedMessage, Thread, ThreadId, ThinkingLevel, ThreadMode, ToolCallItem } from "@apollo/protocol";
import { refreshModelsCatalog } from "../client/models";
import { useStore, type ThreadView } from "../client/store";
import { useApp } from "../context";
import { RpcError } from "../client/rpc";
import { Icon, errorText, modelLabel, modelVariant, tokenCount } from "./common";
import { OptionList, useAnchoredPopover, type OptionGroup, type PickerOption } from "./Picker";
import { ProviderMark } from "./providerMarks";
import { matchScore, modelFacts, parseQuery, priceLabel, setPlanCheck } from "./modelSearch";
import { QueueChips } from "./QueueChips";
import { useSlash } from "./SlashMenu";
import { RunPanels } from "./RunPanels";
import { ExperimentPanel } from "./ExperimentPanel";
import { useAttachments, type Attachments } from "./attachments";
import { KeywordMirror } from "./keywords";
import { drafts } from "./drafts";
import { UsageGlance } from "./UsagePanel";
import { useProviderUsage } from "./useProviderUsage";
import { FullyLocalButton, isLocalProvider, localHostNote, localOptions, useLocalModels } from "./localModels";
import { ContextRing, EffortChip, FastChip, PermissionChip, PlusMenu, contextUse } from "./desk/Chin";
import { nextPermissionMode, permissionModeOf, permissionPatch, type PermissionMode } from "./desk/modes";
import { joinDictated, useComposerDictation } from "./desk/useComposerDictation";
import { useDesk } from "./desk/shell";

export const MODES: { id: ThreadMode; label: string; detail: string }[] = [
  { id: "plan", label: "Plan mode", detail: "Read-only: Apollo investigates, asks what it can't find out, then proposes a step-by-step plan you approve, refine or keep working on." },
  { id: "normal", label: "Normal mode", detail: "Every tool your access level allows." },
  { id: "orchestrate", label: "Orchestrate mode", detail: "Every tool your access level allows; Apollo splits the work across subagents, checks each step and keeps going until it's done." },
];
/** Shown for a new chat until the core reports its configured default mode. */
export const NEW_THREAD_MODE: ThreadMode = "normal";

/** What each autonomy level actually lets the agent do (mirrors core `decide`); reads always run. */
export const ACCESS: { id: Autonomy; label: string; short: string; detail: string }[] = [
  { id: "off", label: "Ask before edits", short: "Ask for edits", detail: "File edits and commands need your approval." },
  { id: "low", label: "Ask before commands", short: "Ask for commands", detail: "File edits run; every command needs your approval." },
  { id: "medium", label: "Ask before risky commands", short: "Auto", detail: "Edits and ordinary commands run; risky commands need your approval." },
  { id: "high", label: "Full access", short: "Full access", detail: "Everything runs without asking. Apollo still asks before deleting a drive, a system folder or your home folder, and before the steps you set in Settings → Permissions (commits, force pushes, publishing). Hard-blocked commands never run." },
];
/** Shown for a new chat until the core reports its configured default access. */
export const NEW_THREAD_ACCESS: Autonomy = "low";

/** "High effort" reads "High" on the chip, as Codex labels its effort dropdown; the full words stay for screen readers. */
function effortShort(effort: string): string {
  return effort.endsWith(" effort") ? effort.slice(0, -" effort".length) : effort;
}

/** Orchestrate is set with /orchestrate; a tag says so and × goes back to Normal. Plan lives on the permission mode chip. */
export function ModeSelect({ value, onChange }: { value: ThreadMode; onChange: (m: ThreadMode) => void }) {
  const mode = MODES.find((m) => m.id === value);
  // Plan shows on the permission mode chip; only Orchestrate keeps a tag.
  if (!mode || value === "normal" || value === "plan") return null;
  return (
    <span className={`mode-tag mode-${value}`} title={mode.detail}>
      {mode.label}
      <button type="button" aria-label={`Leave ${mode.label.toLowerCase()}`} title="Back to Normal mode" onClick={() => onChange("normal")}>
        <Icon name="close" />
      </button>
    </span>
  );
}

/** Vibe mode's tag beside the mode tag; × leaves vibe mode, which stops its workers. */
export function VibeTag({ on, onOff }: { on: boolean; onOff: () => void }) {
  if (!on) return null;
  return (
    <span className="mode-tag mode-vibe" title="Vibe mode: Apollo directs fast and good worker chats and only reads files itself.">
      Vibe
      <button type="button" aria-label="Leave vibe mode" title="Leave vibe mode (stops its workers)" onClick={onOff}>
        <Icon name="close" />
      </button>
    </span>
  );
}

/** The core no longer has this queued message: it already started or was steered in. */
const gone = (e: unknown) => e instanceof RpcError && e.rpcCode === "not_found";

/** Model roster headings by `ModelInfo.provider`: subscriptions, then local models, then keys and servers; any other provider follows under its own id. */
export const MODEL_GROUPS: Record<string, string> = { codex: "ChatGPT subscription", claude: "Claude subscription", cursor: "X Subscription", grok: "X Subscription", antigravity: "Antigravity subscription", anthropic: "Claude API (billed separately)", openrouter: "OpenRouter", opencode: "OpenCode", "opencode-go": "OpenCode Go", litellm: "LiteLLM", "openai-compatible": "Your model server", ollama: "This Mac (Ollama)" };
const SUBSCRIPTIONS: Record<string, true> = { codex: true, claude: true, cursor: true, grok: true, antigravity: true, "opencode-go": true };
setPlanCheck((provider) => Object.hasOwn(SUBSCRIPTIONS, provider));

/** Catalog providers the core reports: their names head their models; a plan sorts with the subscriptions. */
export function registerProviderGroups(providers: { id: string; name: string; subscription?: boolean }[]): void {
  for (const p of providers) {
    if (!Object.hasOwn(MODEL_GROUPS, p.id)) MODEL_GROUPS[p.id] = p.name;
    if (p.subscription) SUBSCRIPTIONS[p.id] = true;
  }
}

/**
 * Providers one account serves list together in the picker: one OpenCode key brings both its pay-as-you-go and Go
 * catalogs, so they are one OpenCode list whose rows name which side each model comes from.
 */
export const PICKER_GROUP: Record<string, string> = { "opencode-go": "opencode", cursor: "grok" };
/** How a merged list names each row's side. */
const ROW_SOURCE: Record<string, string> = { opencode: "OpenCode pay-as-you-go", "opencode-go": "OpenCode Go plan", cursor: "X Subscription · Cursor" };
export const pickerGroup = (provider: string) => (Object.hasOwn(PICKER_GROUP, provider) ? PICKER_GROUP[provider]! : provider);

/** A provider's heading: a known group, else the name its models carry (a custom API's own name), else its id. */
export function providerLabel(provider: string, models: ModelInfo[]): string {
  if (Object.hasOwn(MODEL_GROUPS, provider)) return MODEL_GROUPS[provider]!;
  return models.find((m) => m.provider === provider && m.providerName)?.providerName ?? (provider.startsWith("custom-") ? "Custom API" : provider);
}

/**
 * A row's name without its provider's name in front: the heading or detail already says which provider it is. A custom
 * API's rows are named after the raw model id; the models.dev catalog's name reads better there when it knows the model.
 */
const rowLabel = (m: ModelInfo) => {
  const synthetic = !!m.displayName && !!m.providerName && m.displayName.startsWith(`${m.providerName} · `);
  if ((synthetic || !m.displayName) && m.provider.startsWith("custom-") && m.catalog_v1?.name) return m.catalog_v1.name;
  return (synthetic ? m.displayName!.slice(m.providerName!.length + 3) : m.displayName) ?? modelLabel(m.id);
};

/** Providers most people have keys for, listed right after plans and local models; everything else follows by name. */
export const POPULAR_PROVIDERS = ["anthropic", "openrouter", "opencode", "openai", "google", "xai", "deepseek", "mistral", "groq"];
const SUBSCRIPTION_ORDER = ["codex", "claude", "cursor", "grok", "antigravity", "opencode-go"];

/**
 * Plans first (in `MODEL_GROUPS` order, then any other plan), then local models, then the popular API providers, then
 * everything else alphabetically by the name it shows (a custom API by its own name).
 */
export function providerOrder(ids: Iterable<string>, models: ModelInfo[] = []): string[] {
  const rank = (p: string): [number, number, string] => {
    if (Object.hasOwn(SUBSCRIPTIONS, p)) { const i = SUBSCRIPTION_ORDER.indexOf(p); return [0, i < 0 ? 99 : i, providerLabel(p, models).toLowerCase()]; }
    if (isLocalProvider(p)) return [1, 0, p];
    const i = POPULAR_PROVIDERS.indexOf(p);
    return i >= 0 ? [2, i, p] : [3, 0, providerLabel(p, models).toLowerCase()];
  };
  return [...new Set(ids)].map((p) => [p, rank(p)] as const)
    .sort(([, a], [, b]) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2], undefined, { numeric: true }))
    .map(([p]) => p);
}

/** Reasoning and vision marks beside a row's stats; drawn without the `icon` class, which marks the chosen row. */
function Caps({ m }: { m: ModelInfo }) {
  const f = modelFacts(m);
  if (!f.reasoning && !f.vision) return null;
  return (
    <span className="model-caps">
      {f.reasoning && <svg className="cap" viewBox="0 0 16 16" role="img" aria-label="Reasoning"><title>Reasoning</title><path d="M6 13.5h4M6.5 11.5h3M8 2.5a4 4 0 0 0-2.4 7.2c.5.4.9 1 .9 1.8h3c0-.8.4-1.4.9-1.8A4 4 0 0 0 8 2.5z" /></svg>}
      {f.vision && <svg className="cap" viewBox="0 0 16 16" role="img" aria-label="Vision"><title>Sees images</title><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></svg>}
    </span>
  );
}

/**
 * Offered models by name, subscriptions first, with provider-reported context size; a model no longer offered stays
 * visible. A list spanning providers names each row's provider, so an API route never passes for a subscription.
 * Unless `all`, a model a route catalog (Cursor, API keys, servers) offers several ways (`modelVariant`) shows once: the
 * current choice, else its plainest id (fewest route parameters, then shortest name, then catalog order). Claude,
 * ChatGPT, Grok and Antigravity list each row as its own model, so theirs never fold. Every row keeps its raw id as the
 * tooltip.
 */
export function modelOptions(models: ModelInfo[], current: string, defaultModel: string | null = null, all = true): PickerOption[] {
  // Rows of one merged list keep `MODEL_GROUPS` order (OpenCode before OpenCode Go); headings use `providerOrder`.
  const known = Object.keys(MODEL_GROUPS);
  const order = [...new Set(models.map((m) => m.provider))].sort((a, b) => (known.includes(a) ? known.indexOf(a) : 1e4) - (known.includes(b) ? known.indexOf(b) : 1e4) || a.localeCompare(b));
  const shown = new Map<string, { m: ModelInfo; notes: string[]; weight: number }>();
  for (const m of models) {
    const { key: variantKey, notes } = modelVariant(m.id);
    // Grok and Antigravity list each model once; a Cursor route offers the same model several ways, so its variants fold.
    const key = all || (Object.hasOwn(SUBSCRIPTIONS, m.provider) && m.provider !== "cursor") ? m.id : variantKey;
    const weight = notes.length * 1000 + m.id.replace(/\[[^\]]*\]$/, "").length;
    const prev = shown.get(key);
    if (!prev || m.id === current || (prev.m.id !== current && weight < prev.weight)) shown.set(key, { m, notes, weight });
  }
  const options = [...shown.values()]
    .map(({ m, notes }) => ({
      rank: order.indexOf(m.provider),
      value: m.id,
      label: rowLabel(m),
      title: m.id,
      detail: [
        m.id === defaultModel ? "Default" : "",
        order.length > 1 ? (Object.hasOwn(ROW_SOURCE, m.provider) ? ROW_SOURCE[m.provider] : providerLabel(m.provider, models)) : "",
        m.id.split("/").slice(1, -1).join("/"),
        ...notes,
        // The provider's own context size, else the catalog's; then the catalog's price when it has one.
        (m.contextWindow ?? m.catalog_v1?.contextWindow) ? `${tokenCount((m.contextWindow ?? m.catalog_v1?.contextWindow)!)} context` : "",
        // Plans are not billed per token: modelFacts gives them no price.
        priceLabel(modelFacts(m)),
      ].filter(Boolean).join(" · ") || undefined,
      extra: <Caps m={m} />,
    }))
    .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label, undefined, { numeric: true }))
    .map(({ rank: _rank, ...option }): PickerOption => option);
  if (current && !models.some((m) => m.id === current)) options.push({ value: current, label: modelLabel(current), title: current, detail: "Not offered right now" });
  return options;
}


/**
 * Model and thinking effort behind one chip. The sheet lists one provider at a time, subscriptions first, starting on
 * the current model's; each model shows once, with every route variant one checkbox away. Picking a model closes the
 * sheet. Only the levels the provider reports for the model are offered; Auto sends no effort, so the model keeps its
 * own default. Providers & Models settings are one button away: the way in when no provider offers a model yet.
 */
export function RunSettings({ model, thinking, locked = false, onModel, onThinking, nextTurn = false, chat = false, showEffort = true, fallbacks }: {
  model: string;
  /**
   * The chain to try when this model fails: a Fallback models row in the sheet opens `editor` in its place. A new
   * session passes it, so the chain can be set before the first send; `count` is how many fallbacks are set.
   */
  fallbacks?: { count: number; editor: ReactNode };
  /** The chip names the effort too; the Desk chin has its own Effort chip, so it passes false. */
  showEffort?: boolean;
  thinking: ThinkingLevel;
  /** A run keeps the model and level it started with. */
  locked?: boolean;
  nextTurn?: boolean;
  /** Chat mode keeps only the compact model+effort control and hides provider/host diagnostics. */
  chat?: boolean;
  onModel: (model: string) => void;
  onThinking: (level: ThinkingLevel) => void;
}) {
  const { call, store, openSettings } = useApp();
  const models = useStore(store, (s) => s.models);
  const defaultModel = useStore(store, (s) => s.defaultModel);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const [variants, setVariants] = useState(false);
  // A typed search spans every provider, so the provider row and its usage step aside for the results.
  const [searching, setSearching] = useState(false);
  const [editingFallbacks, setEditingFallbacks] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const id = useId();
  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const info = modelById.get(model);
  const offered = info?.thinkingLevels ?? [];
  const levels = effortLevels(info);
  const home = pickerGroup(info?.provider ?? model.split("/")[0]!);
  const providers = useMemo(
    () => (open ? providerOrder([...models.map((m) => pickerGroup(m.provider)), ...(model ? [home] : [])], models) : []),
    [open, models, model, home],
  );
  const provider = providers.includes(picked) ? picked : providers.includes(home) ? home : providers[0] ?? "";
  const mine = useMemo(
    () => (open ? models.filter((m) => pickerGroup(m.provider) === provider) : []),
    [open, models, provider],
  );
  const here = provider === home ? model : "";
  const local = useLocalModels(provider, open && !chat);
  const localReport = local?.report ?? null;
  const plainEvery = useMemo(
    () => (open ? modelOptions(mine, here, defaultModel) : []),
    [open, mine, here, defaultModel],
  );
  const plainPrimary = useMemo(
    () => (open ? modelOptions(mine, here, defaultModel, false) : []),
    [open, mine, here, defaultModel],
  );
  // A local provider's rows carry size, speed and memory fit from its plugin; without that report they stay plain.
  const every = useMemo(
    () => (localReport ? localOptions(mine, localReport, plainEvery, defaultModel) : plainEvery),
    [mine, localReport, plainEvery, defaultModel],
  );
  const primary = useMemo(
    () => (localReport ? localOptions(mine, localReport, plainPrimary, defaultModel) : plainPrimary),
    [mine, localReport, plainPrimary, defaultModel],
  );
  const hostNote = localHostNote(local);
  const searchCatalog = useMemo(() => {
    if (!open) return [];
    return providers.flatMap((p) => {
      const name = providerLabel(p, models);
      const pModels = models.filter((m) => pickerGroup(m.provider) === p);
      const rows = modelOptions(pModels, p === home ? model : "", defaultModel, variants)
        .flatMap((o) => {
          const m = modelById.get(o.value);
          return m ? [{ o, m }] : [];
        });
      return rows.length ? [{ key: p, label: name, rows }] : [];
    });
  }, [open, providers, models, modelById, home, model, defaultModel, variants]);
  /** A typed search spans every provider: matches under each provider's heading, providers in sheet order. */
  const searchAll = useCallback((query: string): OptionGroup[] => {
    const q = parseQuery(query);
    return searchCatalog.flatMap((group) => {
      const rows = group.rows
        .map(({ o, m }) => ({ o, score: matchScore(m, o.label, o.detail ?? "", group.label, q) }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score);
      return rows.length ? [{ key: group.key, label: group.label, heading: <><ProviderMark provider={group.key} name={group.label} /><span>{group.label}</span><small>{rows.length}</small></>, options: rows.map((r) => r.o) }] : [];
    });
  }, [searchCatalog]);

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

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  // The sheet hangs from its chip: it flips to the side with room and stays inside the pane rather than scrolling it.
  useAnchoredPopover(open, sheet, 10);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  // Settings opens over the chat, which keeps its draft and model; the sheet does not stay open behind it.
  const manage = () => { close(); openSettings("providers"); };
  const empty = models.length === 0;
  // Nothing to choose from: ask the built-in shared-model provider why, so the note can say "sign in with Bay ID" or
  // "your account has no access" instead of pointing a Bay ID user at provider sign-ins they do not have.
  const [shared, setShared] = useState<{ phase?: string; message?: string | null } | null>(null);
  useEffect(() => {
    if (!open || !empty) return;
    let live = true;
    call("plugin/model-bayuniverse/auth/status", {}).then(
      (s) => { if (live) setShared(s as { phase?: string; message?: string | null }); },
      () => { if (live) setShared(null); },
    );
    return () => { live = false; };
  }, [open, empty, call]);
  const effort = !levels.length ? "" : thinking === "auto" ? "Auto effort" : thinking === "none" ? "Thinking off" : `${THINKING[thinking]} effort`;
  // On touch the search field would raise the keyboard over the sheet.
  const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
  // On touch the sheet itself takes focus so the keyboard stays down; the page behind stays where it was.
  useEffect(() => { if (open && touch) sheet.current?.focus({ preventScroll: true }); }, [open, touch]);
  const providerUsage = useProviderUsage(provider, open && !chat);

  return (
    <div ref={root} className="run-settings" onKeyDown={(e) => { if (e.key === "Escape" && open) { e.preventDefault(); close(); } }}>
      {!chat && <FullyLocalButton model={model} />}
      <button ref={trigger} type="button" className={`chip run-chip${showEffort ? "" : " dk-chip"}`} aria-label="Model" aria-describedby={`${id}-value`} aria-haspopup="dialog" aria-expanded={open} title={`${model ? info?.displayName ?? modelLabel(model) : "Choose a model"}${effort ? ` · ${effort}` : ""}${model ? ` (${model})` : ""}`} onClick={() => { setOpen(!open); setPicked(""); setVariants(false); setSearching(false); setEditingFallbacks(false); setRefreshError(null); }}>
        <span id={`${id}-value`} className="chip-value"><span className="chip-model">{model ? info?.displayName ?? modelLabel(model) : "Choose a model"}</span>{showEffort && effort && <span className="chip-model-caret" aria-hidden="true"><Icon name="chevron-down" /></span>}{showEffort && effort && <span className="chip-effort"><span className="chip-sep"> · </span>{effortShort(effort)}<span className="chip-effort-word">{effort.slice(effortShort(effort).length)}</span></span>}</span>
        {showEffort && <Icon name="chevron-down" />}
      </button>
      {open && <>
        <div className="sheet-scrim" aria-hidden="true" onClick={close} />
        <div className={`sheet${isLocalProvider(provider) ? " sheet-local" : ""}`} role="dialog" aria-label="Model and thinking effort" tabIndex={-1} ref={sheet}>
          {fallbacks && editingFallbacks ? <>
            <div className="sheet-head">
              <button type="button" className="icon-button sheet-back" aria-label="Back to models" onClick={() => setEditingFallbacks(false)}><Icon name="arrow-left" /></button>
              <h2>Fallback models</h2>
              <button type="button" className="icon-button" aria-label="Close" onClick={close}><Icon name="close" /></button>
            </div>
            <div className="sheet-fallbacks">{fallbacks.editor}</div>
          </> : <>
          <div className="sheet-head">
            <h2>{nextTurn ? "Model for next turn" : "Model"}</h2>
            <button type="button" className="icon-button" aria-label="Close" onClick={close}><Icon name="close" /></button>
          </div>
          {nextTurn && <p className="sheet-note">Changes apply to the next turn. The current turn keeps its model and effort.</p>}
          {locked && <p className="sheet-note">The model and thinking effort stay as they are until this run ends.</p>}
          {empty
            ? <p className="sheet-note">{shared?.phase === "signed_out"
                ? "No models yet. Sign in with Bay ID to use the models shared with you."
                : shared?.phase === "unavailable"
                  ? "Your Bay ID account has no Apollo access yet. Request an invite at bayuniverse.com/apollo."
                  : "No models are available yet. Sign in to a provider to use its models."}</p>
            : <>
              {/* Local models have no account, quota or bill to report. */}
              {!chat && !isLocalProvider(provider) && !searching && <UsageGlance report={providerUsage} now={Date.now()} />}
              <label className="sheet-field sheet-provider" hidden={searching}>
                <span>Provider</span>
                <ProviderMark provider={provider} name={providerLabel(provider, models)} />
                <select value={provider} onChange={(e) => { setPicked(e.target.value); setVariants(false); }}>
                  {([["Subscriptions", "subscription"], ["Local", "local"], ["API keys and servers", "key"]] as const).map(([label, kind]) => {
                    const ids = providers.filter((p) => (isLocalProvider(p) ? "local" : Object.hasOwn(SUBSCRIPTIONS, p) ? "subscription" : "key") === kind);
                    return ids.length > 0 && <optgroup key={label} label={label}>{ids.map((p) => <option key={p} value={p}>{providerLabel(p, models)}</option>)}</optgroup>;
                  })}
                </select>
              </label>
              {!chat && hostNote && !searching && <p className="sheet-note local-host" role="status">{hostNote}</p>}
              <OptionList label="Model" value={model} options={variants ? every : primary} searchable searchAll={searchAll} placeholder="Search models, providers, vision, free, 1M…" onSearching={setSearching} disabled={locked} autoFocus={!touch} onEscape={close} onChange={(next) => { onModel(next); close(); }} />
              {every.length > primary.length && (
                <label className="sheet-check">
                  <input type="checkbox" checked={variants} onChange={(e) => setVariants(e.target.checked)} />
                  Show every variant ({every.length - primary.length} more)
                </label>
              )}
            </>}
          {fallbacks && (
            <button type="button" className="sheet-row sheet-fallback-row" onClick={() => setEditingFallbacks(true)}>
              <span>Fallback models</span>
              <small>{fallbacks.count ? `${fallbacks.count} set` : "None"}</small>
              <Icon name="chevron" />
            </button>
          )}
          {refreshError && <p className="sheet-note error" role="alert">{refreshError}</p>}
          <div className="actions sheet-foot">
            {levels.length > 0 && (
              <label className="sheet-field">
                <span>Thinking effort</span>
                <select value={thinking} disabled={locked} onChange={(e) => onThinking(e.target.value as ThinkingLevel)}>
                  {levels.map((level) => <option key={level} value={level} title={level === "auto" ? "The model decides where it can (Claude adaptive thinking, capped at high); otherwise Apollo picks low, medium or high for each message. Auto never goes above high." : undefined}>{THINKING[level]}</option>)}
                </select>
              </label>
            )}
            <button type="button" className={empty ? "primary" : "text-button"} autoFocus={empty && !touch} onClick={manage}>{empty ? "Connect a provider" : "Manage providers"}</button>
            <button type="button" className="text-button" aria-label="Refresh models" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Refreshing…" : "Refresh"}</button>
          </div>
          {thinking !== "auto" && !offered.includes(thinking) && <p className="sheet-note">{THINKING[thinking]} is not offered by this model.</p>}
          </>}
        </div>
      </>}
    </div>
  );
}

/** Enter's modifiers: Ctrl/Cmd+Enter queues while a run is active. */
export interface SubmitHow { queue: boolean }

/** The box grows with its text up to nine lines, then scrolls. */
const MAX_LINES = 9;

/**
 * The docked surface both composers share (SPEC "Composer"): a box with + on the left, the text, and Send/Stop and the
 * mic on the right; the chin under it holds the waveform while listening and the model, effort, permission mode and
 * context ring. Drop and paste target; attachment chips above the text.
 */
export function ComposerFrame({ textRef, value, onChange, onSubmit, onKeyDown, label, placeholder, hint, autoFocus, attachments, error, onDismissError, onCommands, onManageCommands, right, chinLeft, chin, listening = false, partial = null, listeningPlaceholder = "Listening…", listeningKeys = null }: {
  textRef: RefObject<HTMLTextAreaElement | null>;
  /** Runs first (the slash menu, mode cycling); a prevented key goes no further. */
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  value: string;
  onChange: (text: string) => void;
  onSubmit: (how: SubmitHow) => void;
  label: string;
  placeholder: string;
  hint: string;
  autoFocus?: boolean;
  attachments: Attachments;
  error: string | null;
  onDismissError?: () => void;
  /** The + menu's Run a command: puts "/" in the box to open the slash menu. */
  onCommands?: () => void;
  /** The + menu's Commands…: the Commands screen. */
  onManageCommands?: () => void;
  /** Send or Stop, then the mic. */
  right: ReactNode;
  /** The chin's left side: the waveform while listening, else mode tags. */
  chinLeft?: ReactNode;
  /** The chin's right side: model, Fast, effort, permission mode, context ring. */
  chin: ReactNode;
  /** Dictation is listening: the heard words show in the box in italics and the box is read-only until it stops. */
  listening?: boolean;
  /** Words heard so far in this take, shown after the typed text. */
  partial?: string | null;
  /** The placeholder while listening, before any words arrive. */
  listeningPlaceholder?: string;
  /** The keys that end the take, shown in the chin while listening so the live words have the box to themselves. */
  listeningKeys?: string | null;
}) {
  const hintId = useId();
  const shown = partial ? (value.trim() ? `${value.replace(/\s+$/, "")} ${partial}` : partial) : value;
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    const line = parseFloat(getComputedStyle(el).lineHeight) || 22;
    const pad = (parseFloat(getComputedStyle(el).paddingTop) || 0) + (parseFloat(getComputedStyle(el).paddingBottom) || 0);
    const max = line * MAX_LINES + pad;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [shown, textRef]);
  return (
    <>
      {error && <div className="composer-error" role="alert"><Icon name="alert" /><span>{error}</span>{onDismissError && <button type="button" className="icon-button composer-error-close" aria-label="Dismiss" title="Dismiss" onClick={onDismissError}><Icon name="close" /></button>}</div>}
      <div className={`composer-surface dk-box${listening ? " rec" : ""}${attachments.dropping ? " dropping" : ""}`} {...attachments.surfaceProps}>
        {attachments.chips}
        <div className="dk-box-row">
          {attachments.fileInput}
          <PlusMenu onFiles={attachments.pick} onCommands={onCommands} onManageCommands={onManageCommands} />
          <div className={`kw-field${listening || partial ? " dictating" : ""}`}>
            {!partial && <KeywordMirror textRef={textRef} value={value} />}
            <textarea
              ref={textRef}
              rows={1}
              autoFocus={autoFocus}
              aria-label={label}
              aria-describedby={hintId}
              placeholder={listening ? listeningPlaceholder : placeholder}
              value={shown}
              readOnly={listening}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => {
                onKeyDown?.(e);
                if (e.defaultPrevented) return;
                // Touch keyboards keep Return for new lines; the send button sends.
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || window.matchMedia?.("(pointer: coarse)").matches) return;
                e.preventDefault();
                onSubmit({ queue: e.ctrlKey || e.metaKey });
              }}
            />
          </div>
          <div className="dk-right">{right}</div>
        </div>
        <span id={hintId} hidden>{hint}</span>
      </div>
      <div className="dk-chin">
        <div className="dk-chin-left">{chinLeft}{listening && listeningKeys && <span className="dk-dict-keys">{listeningKeys}</span>}</div>
        <div className="dk-chin-right">{chin}</div>
      </div>
    </>
  );
}

const editors = new Map<ThreadId, (text: string, attachments: AttachmentInfo[]) => void>();

/** Puts an earlier message back in its chat's composer to edit and send again; the history itself never changes. */
export function editInComposer(threadId: ThreadId, text: string, attachments: AttachmentInfo[] = []): void {
  drafts.set(threadId, text);
  editors.get(threadId)?.(text, attachments);
}

/** Appends a review note or snippet to the chat's current composer draft without erasing what the user already typed. */
export function appendToComposer(threadId: ThreadId, snippet: string): void {
  const existing = drafts.get(threadId)?.trimEnd() ?? "";
  const next = existing ? `${existing}\n\n${snippet}` : snippet;
  drafts.set(threadId, next);
  editors.get(threadId)?.(next, []);
}

const STATUS_LABEL: Partial<Record<Thread["status"], string>> = {
  running: "Working…",
  waiting_approval: "Needs input",
};

const base = (p: unknown) => (typeof p === "string" && p ? p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p : null);

/** What one running tool call is doing, in a few words: "Reading Composer.tsx", "Running subagent". */
export function toolDoing(tool: ToolCallItem): string {
  const input = tool.input && typeof tool.input === "object" ? tool.input as Record<string, unknown> : {};
  const name = tool.name.includes("__") ? tool.name.slice(tool.name.lastIndexOf("__") + 2) : tool.name;
  const file = base(input.path) ?? base(tool.locations[0]);
  switch (name) {
    case "task": case "vibe_spawn": return "Running subagent";
    case "wait_subagent": case "vibe_wait": return "Waiting for a subagent";
    case "bash": case "command_start": return "Running command";
    case "command_wait": case "command_read": return "Checking on a command";
    case "read_file": return file ? `Reading ${file}` : "Reading a file";
    case "edit_file": return file ? `Editing ${file}` : "Editing a file";
    case "write_file": return file ? `Writing ${file}` : "Writing a file";
    case "grep": case "glob": return "Searching the code";
    case "list_dir": return "Listing a folder";
    case "web_search": return "Searching the web";
    case "browser_open": case "browser_extract": return "Reading a page";
    default: return tool.title || tool.name;
  }
}

/** What the run is doing: what it waits on first, else the running turn's newest unfinished step. */
export function currentWork(thread: Thread, view: ThreadView | undefined): string {
  const approval = view?.pendingApprovals.at(-1);
  if (approval) return "Waiting for your approval";
  const question = view?.pendingQuestions.at(-1);
  if (question) return "Waiting for your answer";
  if (thread.status === "waiting_approval") return "Waiting for your input";
  const turn = view?.turns.findLast((t) => t.status === "running");
  const items = (turn ? view?.items.filter((i) => i.turnId === turn.id) : view?.items) ?? [];
  const tool = items.findLast((i): i is ToolCallItem => i.kind === "tool_call" && i.status === "in_progress");
  if (tool) return toolDoing(tool);
  if (thread.phase_v1) return thread.phase_v1;
  const last = items.at(-1);
  if (last?.kind === "reasoning" && !last.complete) return "Thinking";
  if (last?.kind === "assistant_message" && !last.complete) return "Writing a reply";
  return "Working";
}

export function Composer({ thread, chat = false }: { thread: Thread; chat?: boolean }) {
  const { call, store, openSettings, newChat, openPalette, openThread } = useApp();
  const models = useStore(store, (s) => s.models);
  const [text, setText] = useState(() => drafts.get(thread.id) ?? "");
  const [error, setError] = useState<string | null>(null);
  // An error belongs to the chat it happened in.
  useEffect(() => setError(null), [thread.id]);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const attachments = useAttachments(call, setError, textRef);
  const { adopt } = attachments;
  const busy = thread.status === "running" || thread.status === "waiting_approval";
  const uploading = attachments.pending;
  // Model and effort the composer shows: optimistic drafts while a change is on its way to the server, else saved settings.
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const modelSeq = useRef(0);
  const modelInFlight = useRef(0);
  const savedModel = useRef(thread.model);
  const prevThreadModel = useRef(thread.model);
  const currentModel = modelDraft ?? thread.model;
  savedModel.current = thread.model;
  const [effortDraft, setEffortDraft] = useState<ThinkingLevel | null>(null);
  const effort = effortDraft ?? thread.thinking ?? "auto";
  const effortSend = useRef<{ inFlight: boolean; latest: ThinkingLevel | null }>({ inFlight: false, latest: null });
  const effortPending = useRef<Promise<void> | null>(null);
  const effortTicketRef = useRef(0);
  const savedEffort = useRef<ThinkingLevel>(thread.thinking ?? "auto");
  savedEffort.current = thread.thinking ?? "auto";
  useEffect(() => {
    modelSeq.current++;
    modelInFlight.current = 0;
    setModelDraft(null);
    prevThreadModel.current = thread.model;
    setEffortDraft(null);
    effortSend.current = { inFlight: false, latest: null };
    effortTicketRef.current++;
  }, [thread.id]);
  useEffect(() => {
    const changedExternally = thread.model !== prevThreadModel.current;
    prevThreadModel.current = thread.model;
    if (modelDraft !== null && modelInFlight.current === 0 && (thread.model === modelDraft || changedExternally)) {
      setModelDraft(null);
    }
  }, [thread.model, modelDraft]);
  useEffect(() => {
    // The server echoed the last value: the draft has done its job.
    if (effortDraft !== null && !effortSend.current.inFlight && effortSend.current.latest === null && (thread.thinking ?? "auto") === effortDraft) setEffortDraft(null);
  }, [thread.thinking, effortDraft]);
  const flushEffort = (): Promise<void> => {
    const state = effortSend.current;
    if (state.inFlight) return effortPending.current ?? Promise.resolve();
    const level = state.latest;
    if (level === null) return Promise.resolve();
    state.inFlight = true;
    state.latest = null;
    setError(null);
    const pending: Promise<void> = call("thread/update", { threadId: thread.id, thinking: level }).then(
      () => {
        if (state !== effortSend.current) return;
        state.inFlight = false;
        if (state.latest !== null) return flushEffort();
        if (savedEffort.current === level) setEffortDraft(null);
      },
      (e: unknown) => {
        if (state === effortSend.current) {
          effortSend.current = { inFlight: false, latest: null };
          setEffortDraft(null);
          setError(errorText(e));
        }
        throw e;
      },
    ).finally(() => { if (effortPending.current === pending) effortPending.current = null; });
    effortPending.current = pending;
    return pending;
  };
  const setEffort = (level: ThinkingLevel) => {
    effortTicketRef.current++;
    setEffortDraft(level);
    effortSend.current.latest = level;
    void flushEffort().catch(() => {}); // Rejection is shown by flushEffort; a send awaiting it keeps its draft.
  };
  const chooseModel = (model: string) => {
    const activeEffort = effort;
    const nextInfo = models.find((m) => m.id === model);
    const resetEffort = activeEffort !== "auto" && !nextInfo?.thinkingLevels?.includes(activeEffort);
    const seq = ++modelSeq.current;
    const effortTicket = resetEffort ? ++effortTicketRef.current : null;
    modelInFlight.current += 1;
    setError(null);
    setModelDraft(model);
    if (resetEffort) {
      effortSend.current = { inFlight: false, latest: null };
      effortPending.current = null;
      setEffortDraft("auto");
    }
    const patch: { model: string; thinking?: ThinkingLevel } = resetEffort ? { model, thinking: "auto" } : { model };
    void call("thread/update", { threadId: thread.id, ...patch }).then(
      () => {
        modelInFlight.current = Math.max(0, modelInFlight.current - 1);
        if (seq !== modelSeq.current) return;
        if (savedModel.current === model) setModelDraft(null);
        if (resetEffort && savedEffort.current === "auto" && effortTicketRef.current === effortTicket) {
          setEffortDraft(null);
        }
      },
      (e: unknown) => {
        modelInFlight.current = Math.max(0, modelInFlight.current - 1);
        if (seq !== modelSeq.current) return;
        setModelDraft(null);
        if (resetEffort && effortTicketRef.current === effortTicket) setEffortDraft(null);
        setError(errorText(e));
      },
    );
  };
  const queue = thread.queue ?? [];
  // Enter while dictating sends through `send` once the take's final text arrives (see useComposerDictation).
  const typed = useRef(text);
  typed.current = text;
  const sendLatest = useRef<((override: string, directive: undefined, how: SubmitHow, dictatedSend: boolean) => void) | null>(null);
  const dictated = useComposerDictation(setText, {
    textRef,
    onSend: (heard, how) => sendLatest.current?.(joinDictated(typed.current, heard), undefined, how, true),
  });
  const listening = dictated.listening;

  useEffect(() => {
    if (text) drafts.set(thread.id, text);
    else drafts.delete(thread.id);
  }, [thread.id, text]);
  useEffect(() => {
    editors.set(thread.id, (next, files) => {
      setText(next);
      adopt(files);
      textRef.current?.focus();
    });
    return () => void editors.delete(thread.id);
  }, [thread.id]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    }
  };
  /**
   * Enter sends. While a run is active Enter steers it (`thread/steer`) and Ctrl/Cmd+Enter queues the message for after
   * it (`thread/queue/add`); a failed send puts the words and files back in the box. A dictated send comes as the take
   * ends, before the composer has seen it stop listening.
   */
  const send = (override?: string, directive?: "guided-goal" | "guided-plan", how: SubmitHow = { queue: false }, dictatedSend = false) => {
    const t = (override ?? text).trim();
    if ((!t && !attachments.ids.length) || uploading || (listening && !dictatedSend)) return;
    if (directive && busy) return setError("Guided interviews start when the run ends.");
    const sent = attachments.items;
    const attachmentIds = attachments.ids;
    const params = { threadId: thread.id, text: t, ...(attachmentIds.length ? { attachmentIds } : {}) };
    const steer = busy && !how.queue;
    const queueIt = busy && how.queue;
    setText("");
    attachments.clear();
    void run(() =>
      (async () => {
        if (effortPending.current) await effortPending.current;
        return steer ? call("thread/steer", params) : queueIt ? call("thread/queue/add", params) : call("thread/prompt", { ...params, ...(directive ? { directive } : {}) });
      })().catch((e: unknown) => {
        // Back ahead of anything typed since, so neither draft is lost.
        if (t) setText((current) => (current.trim() ? `${t}\n\n${current}` : t));
        attachments.restore(sent);
        throw steer || queueIt ? new Error(`${steer ? "Not sent into the run" : "Not queued"}: ${errorText(e).replace(/[.\s]+$/, "")}.${t ? " Your message is back in the composer." : ""}`) : e;
      }),
    );
  };
  sendLatest.current = send;
  /** Takes a queued message back into the box, files included, ahead of any draft. */
  const editQueued = (q: QueuedMessage) =>
    void run(async () => {
      const files = await Promise.all((q.attachmentIds ?? []).map(async (id) => {
        // Metadata only: a video is never fetched whole (attachment/get refuses it).
        return call("attachment/info", { id });
      }));
      await call("thread/queue/remove", { threadId: thread.id, queuedId: q.id });
      // A queued command comes back as its "/name arguments", so sending it runs the command again.
      const back = q.command_v1 ? `/${q.command_v1.name}${q.command_v1.arguments ? ` ${q.command_v1.arguments}` : ""}` : q.text;
      setText((current) => (current.trim() ? `${back}\n\n${current}` : back));
      adopt(files);
      textRef.current?.focus();
    });
  const update = (patch: { model?: string; thinking?: ThinkingLevel; mode?: ThreadMode; autonomy?: Autonomy }) =>
    void run(() => call("thread/update", { threadId: thread.id, ...patch }));
  const permission = permissionModeOf(thread);
  const setPermission = (next: PermissionMode) => update(permissionPatch(next, thread));
  const frame = useRef<HTMLDivElement>(null);
  const slash = useSlash({
    call, store, thread, model: currentModel, mode: thread.mode, models, openSettings, newChat, openPalette, openThread,
    send: (next, directive) => send(next, directive),
    resetChat: async () => {
      // A contained chat's history is kept: say until when instead of sending a reset the core refuses.
      const lock = retentionLockText(thread, "cleared");
      if (lock) throw new Error(lock);
      // The chat is re-sent (thread/deleted, then thread/created): the session stays open across it.
      const done = store.expectReset(thread.id);
      try { await call("thread/reset", { threadId: thread.id }); } finally { done(); }
      drafts.delete(thread.id); setText(""); attachments.clear();
    },
    runCommand: async (name, args) => {
      if (uploading) throw new Error("Wait for the attachments to finish uploading.");
      const sent = attachments.items;
      const attachmentIds = attachments.ids;
      attachments.clear();
      try {
        // The core expands it and starts a turn, or queues it behind the running one.
        await call("thread/command/run", { threadId: thread.id, name, ...(args ? { arguments: args } : {}), ...(attachmentIds.length ? { attachmentIds } : {}) });
      } catch (e) {
        const typed = `/${name}${args ? ` ${args}` : ""}`;
        setText((current) => (current.trim() ? `${typed}\n\n${current}` : typed));
        attachments.restore(sent);
        throw new Error(`${errorText(e).replace(/[.\s]+$/, "")}. The command is back in the box.`);
      }
    },
    setModel: (model, thinking) => call("thread/update", { threadId: thread.id, model, ...(thinking ? { thinking } : {}) }),
    setThinking: (thinking) => call("thread/update", { threadId: thread.id, thinking }),
    setMode: (mode) => call("thread/update", { threadId: thread.id, mode }),
    openModelPicker: () => frame.current?.querySelector<HTMLButtonElement>(".run-chip")?.click(),
  }, text, setText);
  const items = useStore(store, (s) => s.threads[thread.id]?.items);
  const context = contextUse(thread, items ?? [], models);
  const desk = useDesk();
  const hasText = !!text.trim() || attachments.items.length > 0;
  const agent = thread.lineageKind === "subagent";
  const stop = () => { const pressedAt = new Date().toISOString(); void run(() => call("thread/abort", { threadId: thread.id, pressedAt })); };

  return (
    <div ref={frame} className={`composer${busy ? " is-busy" : ""}`}>
      <div className="composer-dock-cap">
        <RunPanels thread={thread} />
        {!chat && <ExperimentPanel thread={thread} />}
        <QueueChips
          queue={queue}
          onSteer={(q) => void run(() => call("thread/queue/steer", { threadId: thread.id, queuedId: q.id }).catch((e: unknown) => { if (!gone(e)) throw e; }))}
          onEdit={editQueued}
          onRemove={(q) => void run(() => call("thread/queue/remove", { threadId: thread.id, queuedId: q.id }).catch((e: unknown) => { if (!gone(e)) throw e; }))}
        />
      </div>
      {slash.panel}
      <ComposerFrame
        textRef={textRef}
        value={text}
        onChange={setText}
        onSubmit={(how) => slash.submit() || send(undefined, undefined, how)}
        onKeyDown={(e) => {
          if (isModeCycle(e)) { e.preventDefault(); setPermission(nextPermissionMode(permission)); return; }
          slash.onKeyDown(e);
        }}
        onCommands={() => { setText((t) => (t.startsWith("/") ? t : `/${t}`)); textRef.current?.focus(); }}
        onManageCommands={() => openSettings("commands")}
        label="Message"
        placeholder={busy ? "Enter to steer · Ctrl+Enter to queue" : "Reply"}
        hint={`${busy ? "Enter sends this into the running turn, Ctrl+Enter queues it for after" : "Enter to send"}, Shift+Enter for a new line, Shift+Tab cycles the permission mode, Ctrl+Space dictates from anywhere (hold to talk, tap to start and stop); while dictating Enter ${busy ? "steers" : "sends"}, Shift+Enter keeps the words and Esc cancels`}
        attachments={attachments}
        error={error}
        onDismissError={() => setError(null)}
        listening={listening}
        partial={dictated.partial}
        listeningKeys={busy ? "Enter to steer · Ctrl+Enter to queue · Shift+Enter to keep · Esc to cancel" : "Enter to send · Shift+Enter to keep · Esc to cancel"}
        right={<>
          {/* While a run is active Stop stays beside Send, so typing never hides it (owner decision, 11 Dec 2026). */}
          {busy && (
            <button type="button" className="dk-cbtn stop-button" aria-label="Stop" title="Stop this run (Esc); the chat and its history stay" onClick={stop}>
              <Icon name="stop" />
            </button>
          )}
          {hasText && (
            <button type="button" className="dk-cbtn send-button" disabled={uploading || listening} onClick={() => slash.submit() || send()}
              aria-label={busy ? "Send into the running turn" : "Send"} title={uploading ? "Waiting for attachments to upload" : busy ? "Send into the running turn (Enter); Ctrl+Enter queues it" : "Send (Enter)"}>
              <Icon name="return" />
            </button>
          )}
          {dictated.mic}
        </>}
        chinLeft={dictated.wave ?? (dictated.notice ? <span className="dk-dict-note">{dictated.notice}</span> : (
          <span className="dk-tags">
            <ModeSelect value={thread.mode} onChange={(mode) => update({ mode })} />
            {agent && <span className="mode-tag agent-tag" title="This chat is an agent: what you send gives it more work, or steers it while it runs.">Agent</span>}
            {!chat && <VibeTag on={thread.vibe?.on === true} onOff={() => void run(() => call("thread/update", { threadId: thread.id, vibe: false }))} />}
            {!chat && <ContainedTag thread={thread} />}
          </span>
        ))}
        chin={<>
          <RunSettings model={currentModel} thinking={effort} nextTurn={busy} chat={chat} showEffort={false} onModel={chooseModel} onThinking={setEffort} />
          <FastChip models={models} model={currentModel} onModel={chooseModel} />
          <EffortChip model={models.find((m) => m.id === currentModel)} value={effort} onChange={setEffort} />
          <PermissionChip value={permission} onChange={setPermission} />
          <ContextRing use={context} onClick={desk?.toggleActivity} pressed={desk?.activityOpen} />
        </>}
      />
      <span className="composer-status sr-only" aria-live="polite">{STATUS_LABEL[thread.status] ?? ""}</span>
    </div>
  );
}

/** Shift+Tab, alone: cycle the permission mode. */
export function isModeCycle(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat && !e.nativeEvent.isComposing;
}
