import "./settings.css";
import { WindowControls } from "./WindowControls";
import { COMBINED, PROVIDERS, PHASE, authState, useCatalogProviders, type ProviderSpec } from "./providerAuth";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_ASK_RULES, type AskRule } from "@apollo/protocol";
import type { HarnessSettings, ImportReport, ModelInfo, PluginSummary, ProviderAuthState, RpcMethods, Thread, ThreadMode } from "@apollo/protocol";
import { CommandsScreen } from "./desk/Commands";
import { loadModelsCatalog, refreshModelsCatalog } from "../client/models";
import { RpcError, type ConnState } from "../client/rpc";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { ownerSignIn, ownerSignOut, saveSettings, servedByCore, signInLabel, signInOffer, signInStatus, type CoreSettings, type SignInOffer, type SignInState } from "../settings";
import { AnalyticsSection } from "./Analytics";
import { UsageSection } from "./Usage";
import { ACCESS, POPULAR_PROVIDERS, modelOptions } from "./Composer";
import { Icon, Modal, StatusDot, errorText, modelLabel } from "./common";
import { PlanLimitNotice, WindowRow, blocking, existingCredits } from "./UsagePanel";
import { useProviderUsage } from "./useProviderUsage";
import { ProviderMark, loadLogos, logoOf, setLogo, useLogos } from "./providerMarks";
import { matchScore, parseQuery } from "./modelSearch";
import { Picker } from "./Picker";
import { UpdatesSection, useUpdateFlow } from "./Updates";
import { ClaudeDesignCard, CLAUDE_DESIGN_SEARCH } from "./ClaudeDesignCard";
import { LocalProviderCard, LOCAL_SEARCH } from "./LocalProviderCard";
import { ModelRoles, type SettingsUpdate } from "./ModelRoles";
import { FlowPanel, POLL_MS, failure, readable, signedIn } from "./providerFlow";
import { RAIL_DEFAULT, RAIL_MAX, RAIL_MIN, RAIL_WIDTH_KEY, clampRail } from "./SessionRail";
import { TAB_BAR_KEY, TAB_BAR_LABELS, TAB_BAR_MODES, isTabBarMode, type TabBarMode } from "./Tabs";
import { CHAT_WIDTHS, CHAT_WIDTH_DEFAULT, CHAT_WIDTH_KEY, CHAT_WIDTH_LABELS, type ChatWidth } from "./chatWidth";

type Snapshot = RpcMethods["settings/get"]["result"];
type SettingsApplied = Pick<Snapshot, "settings" | "plugins">;
type Update = SettingsUpdate;
interface Ctx { settings: HarnessSettings | null; busy: boolean; update: Update }

const SECTIONS = [
  ["providers", "Providers & Models"],
  ["usage", "Usage"],
  ["analytics", "Analytics"],
  ["chats", "Chat defaults"],
  ["appearance", "Appearance & keyboard"],
  ["account", "Account"],
  ["permissions", "Permissions"],
  ["memory", "Memory"],
  ["plugins", "Plugins"],
  ["skills", "Skills"],
  ["commands", "Commands"],
  ["rules", "Rules"],
  ["tools", "Tools & MCP"],
  ["updates", "Updates"],
] as const;
export type SettingsSection = (typeof SECTIONS)[number][0];

/** OMP-style compaction controls (Chat defaults): the trigger as a share of the window, and how much stays unsummarized. */
const COMPACTION_THRESHOLDS = [20, 30, 40, 50, 60, 70, 80, 90].map((n) => ({
  value: String(n),
  label: `${n}%`,
  detail: n <= 40 ? "Smallest requests, most history summarized" : n <= 60 ? "Balanced" : "Keeps more history word for word; larger requests",
}));
const KEEP_RECENT = [0, 10_000, 20_000, 40_000, 80_000].map((n) => ({
  value: String(n),
  label: n === 0 ? "None" : `${n / 1000}K tokens`,
  detail: n === 0 ? "Everything past the trigger can be summarized" : n >= 40_000 ? "Keeps a long tail of recent work" : "The newest work stays whole",
}));
/** Sidebar groups, in order. Every destination stays visible; nothing hides behind a disclosure. */
const NAV_GROUPS: [string, SettingsSection[]][] = [
  ["General", ["appearance", "account", "updates"]],
  ["AI & chats", ["providers", "usage", "analytics", "chats", "memory"]],
  ["Advanced", ["permissions", "plugins", "skills", "commands", "rules", "tools"]],
];
/** 24px line glyphs in the shell's icon style, one per destination. */
const NAV_ICON: Record<SettingsSection, ReactNode> = {
  appearance: <><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9 4.5v15" /></>,
  account: <><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5c1.2-3.2 3.8-5 7-5s5.8 1.8 7 5" /></>,
  updates: <><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M5 19.5h14" /></>,
  providers: <><path d="M8 4.5v4M16 4.5v4" /><path d="M6 8.5h12v3a6 6 0 0 1-12 0z" /><path d="M12 17.5v2.5" /></>,
  usage: <><path d="M4.5 16.5V8" /><path d="M10 16.5V5.5" /><path d="M15.5 16.5V10" /><path d="M21 16.5v-3" /></>,
  analytics: <><path d="M4 19.5h16" /><path d="M7 16.5l3.2-4 2.4 2.2L17.5 8" /><path d="M14.5 8H18v3.5" /></>,
  chats: <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16A2.5 2.5 0 0 1 5 13.5z" />,
  memory: <><path d="M9 4.5a3 3 0 0 0-3 3 3 3 0 0 0-1.5 5.5A3 3 0 0 0 9 19.5h.5V4.5z" /><path d="M15 4.5a3 3 0 0 1 3 3 3 3 0 0 1 1.5 5.5 3 3 0 0 1-4.5 6.5h-.5V4.5z" /></>,
  permissions: <path d="M12 3.8 5.5 6.2v5.2c0 4 2.8 7.4 6.5 8.8 3.7-1.4 6.5-4.8 6.5-8.8V6.2z" />,
  plugins: <path d="M9.5 4.5h5v3a1.5 1.5 0 0 0 3 0h2v5h-2a1.5 1.5 0 0 0 0 3h2v4h-15v-4h2a1.5 1.5 0 0 0 0-3h-2v-5h2a1.5 1.5 0 0 0 3 0z" />,
  skills: <><path d="M5.5 5h9a3 3 0 0 1 3 3v11.5h-9a3 3 0 0 1-3-3z" /><path d="M9 9h5M9 12.5h5" /></>,
  rules: <path d="M9 6.5h10M9 12h10M9 17.5h10M5 6.5h.01M5 12h.01M5 17.5h.01" />,
  commands: <><path d="M14.5 4.5 9.5 19.5" /><rect x="3.5" y="3.5" width="17" height="17" rx="3" /></>,
  tools: <path d="M14.5 5.5a4 4 0 0 0-5 5L4.5 15.5l4 4 5-5a4 4 0 0 0 5-5l-2.5 2.5-2-2z" />,
};
function NavIcon({ id }: { id: SettingsSection }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{NAV_ICON[id]}</svg>;
}

/** A titled set of rows in one rounded container: the pattern every settings page uses. */
function Group({ title, note, action, className, children }: { title?: string; note?: ReactNode; action?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`settings-group${className ? ` ${className}` : ""}`} aria-label={title}>
      {(title || action) && <header className="settings-group-head">{title && <h4>{title}</h4>}{action}</header>}
      <div className="settings-group-body">{children}</div>
      {note && <p className="settings-group-note">{note}</p>}
    </section>
  );
}

const MODES: { value: ThreadMode; label: string }[] = [
  { value: "plan", label: "Plan" },
  { value: "normal", label: "Normal" },
  { value: "orchestrate", label: "Orchestrate" },
];
const POLICY = [
  { value: "", label: "Follow access level" },
  { value: "allow", label: "Always allow" },
  { value: "ask", label: "Always ask" },
  { value: "deny", label: "Never run" },
];
const CONN_LABEL = { connecting: "Connecting…", open: "Connected", closed: "Disconnected", unauthorized: "Token rejected" };
const SHORTCUTS = [
  ["Ctrl+K", "Command palette"],
  ["Ctrl+B", "Show or hide the sidebar"],
  ["Ctrl+J", "Toggle bottom terminal drawer"],
  ["Ctrl+O", "Cycle transcript view: Normal, Thinking, Verbose"],
  ["Ctrl+F", "Find in the open chat"],
  ["Ctrl+Tab", "Next tab"],
  ["Ctrl+W", "Close tab"],
  ["Ctrl+Shift+T", "Reopen closed tab"],
  ["← / →", "Resize the focused sidebar divider by 16px"],
  ["Esc", "Close dialogs and menus"],
];
const RAIL_HIDDEN_KEY = "apollo.railHidden";
const MEMORY_PLUGIN = "hindsight-memory";

type Phase = ProviderAuthState["phase"];
type AuthMethod = "status" | "start" | "cancel" | "code" | "key" | "logout";

/** Loads on mount (and on `reload`); a failure keeps the last good data. */
function useLoad<T>(load: () => Promise<T>) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    load().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (e) => live && setState((s) => ({ ...s, error: errorText(e), loading: false })),
    );
    return () => { live = false; };
  }, [nonce]);
  return {
    ...state,
    reload: () => setNonce((n) => n + 1),
    /** Applies a change the server confirmed to the loaded data, until the next load replaces it. */
    patch: (change: (data: T) => T) => setState((s) => (s.data === null ? s : { ...s, data: change(s.data) })),
  };
}

function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
/** The shell's usePersisted listens for `storage`, so the change applies live. */
function writeLocal(key: string, value: unknown) {
  const newValue = JSON.stringify(value);
  localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}

const without = (list: string[], name: string, enabled: boolean) =>
  enabled ? list.filter((n) => n !== name) : [...new Set([...list, name])];


function Row({ label, detail, children }: { label: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="settings-row">
      <div>
        <span>{label}</span>
        {detail && <small>{detail}</small>}
      </div>
      {children}
    </div>
  );
}

/** Controlled by server state: it only flips once settings/update returns. */
function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  return <input type="checkbox" role="switch" className="settings-toggle" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />;
}

function LoadState({ what, error, loading, reload }: { what: string; error: string | null; loading: boolean; reload: () => void }) {
  if (error) return <div className="notice error" role="alert">Could not load {what}: {error} <button type="button" onClick={reload}>Retry</button></div>;
  return loading ? <div className="muted">Loading {what}…</div> : null;
}

export function Settings({ current, onSaved, onClose, initialSection = "providers", thread = null }: { current: CoreSettings; onSaved: (s: CoreSettings) => void; onClose: () => void; initialSection?: SettingsSection; /** The open session: Commands shows its project's commands. */ thread?: Thread | null }) {
  const { call, store } = useApp();
  const connState = useStore(store, (s) => s.connState);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [section]);
  const snap = useLoad(() => call("settings/get", {}));
  const [pendingCount, setPendingCount] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const settings = snap.data?.settings ?? null;
  // A reconnect may follow a core restart, so plugin states and settings are read again while the screen keeps what it
  // shows. A load still queued for the connection already reads after it.
  const wasOpen = useRef(connState === "open");
  useEffect(() => {
    if (connState === "open" && !wasOpen.current && !snap.loading) snap.reload();
    wasOpen.current = connState === "open";
  }, [connState]);

  // Writes stay non-blocking across the panel; callers with inline error display pass `onError` so errors appear once.
  const update: Update = async (patch, opts) => {
    setPendingCount((c) => c + 1);
    if (!opts?.onError) setSaveError(null);
    try {
      const r = await call("settings/update", { patch });
      snap.patch((d) => ({ ...d, settings: r.settings, plugins: r.plugins, ...(r.memory_v1 && { memory_v1: r.memory_v1 }) }));
      return true;
    } catch (e) {
      const msg = errorText(e);
      if (opts?.onError) opts.onError(msg);
      else setSaveError(msg);
      return false;
    } finally {
      setPendingCount((c) => Math.max(0, c - 1));
    }
  };
  const pending = pendingCount > 0;
  const ctx: Ctx = { settings, busy: snap.loading || !settings, update };
  const keySaved = (next: SettingsApplied) => { snap.patch((d) => ({ ...d, ...next })); snap.reload(); };
  const title = SECTIONS.find(([id]) => id === section)![1];
  const needsSnap = section !== "account" && section !== "appearance" && section !== "updates" && section !== "commands";
  const [, updateSnap] = useUpdateFlow();

  const visibleSections = SECTIONS.filter(([id]) => id !== "updates" || window.apollo?.updates || updateSnap.core);
  const sectionButton = ([id, label]: (typeof SECTIONS)[number]) => (
    <button key={id} type="button" aria-current={id === section ? "page" : undefined} onClick={() => setSection(id)}><NavIcon id={id} /><span>{label}</span></button>
  );

  return (
    <Modal title="Settings" onClose={onClose}>
      {window.apollo && (
        // Settings covers the whole window, title bar included: the desktop app keeps its drag strip and window
        // controls here, so nothing clickable sits under the window's draggable band.
        <div className="settings-titlebar"><span>Settings</span><WindowControls /></div>
      )}
      <div className="settings-shell">
        <nav className="settings-nav" aria-label="Settings sections">
          <button type="button" className="settings-back" onClick={onClose}><Icon name="chevron" /><span>Back to app</span></button>
          {NAV_GROUPS.map(([group, ids]) => {
            const shown = visibleSections.filter(([id]) => ids.includes(id));
            return shown.length > 0 && <div key={group} className="settings-nav-group" aria-label={group}><h4>{group}</h4>{shown.map(sectionButton)}</div>;
          })}
        </nav>
        <div className="settings-mobile-nav">
          <button type="button" className="settings-mobile-back" aria-label="Back to app" onClick={onClose}><Icon name="chevron" /></button>
          <select aria-label="Settings section" value={section} onChange={(e) => setSection(e.target.value as SettingsSection)}>
            {visibleSections.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
        <section ref={panel} className="settings-panel" aria-label={title}>
          <div className="settings-page">
          <header className="settings-section-heading"><h3>{title}</h3></header>
          {needsSnap && !settings && <LoadState what="settings" error={snap.error} loading={snap.loading} reload={snap.reload} />}
          {needsSnap && settings && snap.error && <LoadState what="latest settings" error={snap.error} loading={false} reload={snap.reload} />}
          {saveError && <div className="notice error" role="alert">Not saved: {saveError}</div>}
          {pending && <div className="muted" role="status">Saving…</div>}
          {section === "providers" && <ProvidersSection {...ctx} plugins={snap.data?.plugins ?? null} onKeySaved={keySaved} onAccount={() => setSection("account")} />}
          {section === "usage" && <UsageSection onNavigate={setSection} />}
          {section === "analytics" && <AnalyticsSection />}
          {section === "account" && <AccountSection current={current} onSaved={onSaved} />}
          {section === "chats" && <ChatDefaultsSection {...ctx} />}
          {section === "permissions" && <PermissionsSection {...ctx} snap={snap.data} />}
          {section === "plugins" && <PluginsSection {...ctx} snap={snap.data} onKeySaved={keySaved} onPlugins={(plugins) => snap.patch((d) => ({ ...d, plugins }))} />}
          {section === "memory" && <MemorySection {...ctx} snap={snap.data} />}
          {section === "skills" && <SkillsSection {...ctx} />}
          {section === "commands" && <CommandsScreen thread={thread} />}
          {section === "rules" && <RulesSection {...ctx} />}
          {section === "tools" && <ToolsSection />}
          {section === "appearance" && <AppearanceSection />}
          {section === "updates" && <Group title="Updates"><UpdatesSection /></Group>}
          </div>
        </section>
      </div>
    </Modal>
  );
}

/** The owner sign-in the core offers (if any) and this app's link to the core; provider accounts live under Providers & Models. */
function AccountSection({ current, onSaved }: { current: CoreSettings; onSaved: (s: CoreSettings) => void }) {
  const { store } = useApp();
  const connState = useStore(store, (s) => s.connState);
  const [coreUrl, setCoreUrl] = useState(current.coreUrl);
  const [token, setToken] = useState(current.token ?? "");
  const [error, setError] = useState<string | null>(null);
  const hosted = servedByCore();
  // The sign-in the core offers: undefined while asking, null when there is none (then no sign-in row shows).
  const [offer, setOffer] = useState<SignInOffer | null | undefined>(undefined);
  const signIn = !!offer;
  // undefined until the first status arrives; only a reported owner ever renders as signed in.
  const [auth, setAuth] = useState<SignInState | undefined>(undefined);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void signInOffer(current.coreUrl).then((o) => {
      if (!live) return;
      setOffer(o);
      if (o) signInStatus().then(
        (s) => live && setAuth(s),
        (e) => live && setAuthError(errorText(e)),
      );
    });
    return () => { live = false; };
  }, []);
  // While a desktop sign-in session supplies `hello`, current.token is its ID token: never put it in the DOM or save it back.
  const manualToken = !hosted && offer !== undefined && (!signIn || auth?.owner === null);
  const save = async () => {
    setError(null);
    try {
      onSaved(await saveSettings({ coreUrl: coreUrl.trim(), token: manualToken ? token : undefined }));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const runAuth = async (action: () => Promise<CoreSettings>) => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      onSaved(await action());
    } catch (e) {
      setAuthError(errorText(e));
      setAuth(await signInStatus().catch(() => undefined));
    } finally {
      setAuthBusy(false);
    }
  };
  const waiting = authBusy || !!auth?.pending;
  let host: string | null = null;
  try {
    host = new URL(current.coreUrl).host;
  } catch {
    // Unparseable: the row shows no host, and the Advanced form still edits the URL.
  }
  return (
    <>
      <Group title="Sign-in">
      {signIn && (
        <Row label={offer.name || "Account"} detail={auth?.owner ? `Signed in as ${auth.owner}` : auth || authError ? "Not signed in" : "Checking…"}>
          {auth?.owner ? (
            <button type="button" disabled={authBusy} onClick={() => void runAuth(ownerSignOut)}>Sign out</button>
          ) : (
            <button type="button" className="primary" disabled={waiting || (!auth && !authError)} onClick={() => void runAuth(ownerSignIn)}>
              {waiting ? `Waiting for ${offer.name || "sign-in"}…` : signInLabel(offer)}
            </button>
          )}
        </Row>
      )}
      {hosted && offer === null && <div className="notice">This core has no browser sign-in set up.</div>}
      {authError && <div className="notice error" role="alert">{offer?.name || "Sign-in"}: {authError}</div>}
      <Row label="Apollo connection" detail={hosted ? "This browser" : host ? `Core on ${host}` : undefined}>
        <span className="settings-status"><StatusDot status={connState} /> {hosted && connState === "unauthorized" ? "Sign in needed" : CONN_LABEL[connState]}</span>
      </Row>
      </Group>
      {!hosted && (
        // Developer settings: they open by themselves only when a rejected manual token is the problem.
        <details className="settings-advanced" open={connState === "unauthorized" && manualToken ? true : undefined}>
          <summary>Core address and token</summary>
          <form className="form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <Row label="Core URL" detail="WebSocket endpoint of the Apollo core (ws:// or wss://).">
              <input className="mono" aria-label="Core URL" value={coreUrl} onChange={(e) => setCoreUrl(e.target.value)} />
            </Row>
            {manualToken && (
              <Row label="Token" detail={`${current.token ? "A token is saved" : "No token saved"}; it is never shown. ${window.apollo ? "Stored by the desktop app." : "Stored in this browser."}`}>
                <input className="mono" type="password" aria-label="Token" value={token} placeholder="none" autoComplete="off" onChange={(e) => setToken(e.target.value)} />
              </Row>
            )}
            {error && <div className="notice error" role="alert">{error}</div>}
            <div className="actions">
              <button type="submit" className="primary">Save &amp; reconnect</button>
            </div>
          </form>
        </details>
      )}
    </>
  );
}

/** Claude and ChatGPT accounts first, then the models the core offers; the separately billed Claude API key stays folded below. */
function ProvidersSection({ settings, busy, update, plugins, onKeySaved, onAccount }: Ctx & { plugins: PluginSummary[] | null; onKeySaved: (next: SettingsApplied) => void; onAccount: () => void }) {
  const { call, store } = useApp();
  const connState = useStore(store, (s) => s.connState);
  const models = useStore(store, (s) => s.models);
  const defaultModel = useStore(store, (s) => s.defaultModel);
  const [catalog, setCatalog] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [refreshCatalogError, setRefreshCatalogError] = useState<string | null>(null);
  const [defaultModelDraft, setDefaultModelDraft] = useState<string | null | undefined>(undefined);
  const [savingDefault, setSavingDefault] = useState(false);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  const defaultSeq = useRef(0);
  useEffect(() => { setDefaultModelDraft(undefined); }, [settings?.defaultModel]);
  const latest = useRef(0);
  // models/list is the roster's cached source, and new chats start on its default: read on open, on reconnect,
  // whenever a sign-in here starts or ends, and after the default model changes.
  const refreshModels = async () => {
    const mine = ++latest.current;
    setCatalog({ loading: true, error: null });
    try {
      const r = await loadModelsCatalog(call, store);
      if (mine !== latest.current || !r) return;
      setCatalog({ loading: false, error: null });
    } catch (e) {
      if (mine === latest.current) setCatalog({ loading: false, error: failure(e) });
    }
  };
  const forceRefreshModels = async () => {
    const mine = ++latest.current;
    setRefreshingCatalog(true);
    setRefreshCatalogError(null);
    try {
      const r = await refreshModelsCatalog(call, store);
      if (mine === latest.current && r) setCatalog({ loading: false, error: null });
    } catch (e) {
      if (mine === latest.current) setRefreshCatalogError(errorText(e));
    } finally {
      if (mine === latest.current) setRefreshingCatalog(false);
    }
  };
  useEffect(() => {
    if (connState === "open") void refreshModels();
  }, [connState, plugins]);
  const currentDefault = defaultModelDraft !== undefined ? defaultModelDraft : (settings?.defaultModel ?? null);
  // models/list names what Automatic picks only while no model is chosen and its answer is current.
  const picks = settings && !currentDefault && !catalog.loading && !catalog.error ? defaultModel : null;
  const options = useMemo(
    () => (settings
      ? [{ value: "", label: picks ? `Automatic (${modelLabel(picks)})` : "Automatic", detail: "Apollo uses this unless you pick a model" }, ...modelOptions(models, currentDefault ?? "")]
      : []),
    [settings, picks, models, currentDefault],
  );
  const changeDefaultModel = async (v: string) => {
    const next = v || null;
    const seq = ++defaultSeq.current;
    setDefaultModelDraft(next);
    setSavingDefault(true);
    setDefaultError(null);
    let err: string | null = null;
    const ok = await update({ defaultModel: next }, { onError: (msg) => { err = msg; } });
    if (seq !== defaultSeq.current) return;
    setSavingDefault(false);
    if (ok) {
      void refreshModels();
    } else {
      setDefaultModelDraft(undefined);
      setDefaultError(err ?? "Could not save default model.");
    }
  };
  const [query, setQuery] = useState("");
  const catalogProviders = useCatalogProviders();
  const listed = [...PROVIDERS, ...catalogProviders].filter((p) => !p.sharedWith && !COMBINED.has(p.id));
  const providerCard = (p: ProviderSpec) => <ProviderCard key={p.id} p={p} plugin={plugins?.find((x) => x.id === p.plugin) ?? null} models={models.filter((m) => m.provider === p.id).length} modelIds={models.filter((m) => m.provider === p.id).map((m) => m.id)} connState={connState} enabled={!!settings && !settings.disabledPlugins.includes(p.plugin)} offParts={(p.combined ?? []).map((c) => c.plugin).filter((id) => settings?.disabledPlugins.includes(id))} onEnable={settings && !busy ? () => update({ disabledPlugins: settings.disabledPlugins.filter((id) => id !== p.plugin) }) : null} onAuthChanged={() => void refreshModels()} />;
  const q = query.trim().toLowerCase();
  const matching = (list: ProviderSpec[]) => list.filter(p => providerMatches(p.id, `${p.name} ${p.account}`, models, query));
  const subscriptions = matching(listed.filter(p => !p.apiKey || p.subscription));
  const subscriptionCards = subscriptions.map(providerCard);
  // Claude Design & artifacts uses the Claude account, so it follows the Claude card (or leads when a search hides Claude).
  if (CLAUDE_DESIGN_SEARCH.toLowerCase().includes(q))
    subscriptionCards.splice(subscriptions.findIndex(p => p.id === "claude") + 1, 0, <ClaudeDesignCard key="claude-design" plugins={plugins} connState={connState} />);
  // The core's catalog of API-key providers is long: one with models (a saved key) stays in view, the rest fold below
  // the built-in ones and open by themselves while a search is typed.
  const catalogIds = new Set(catalogProviders.map((p) => p.id));
  const live = new Set(models.map((m) => m.provider));
  const keyed = matching(ordered(listed.filter(p => p.apiKey && !p.subscription), models));
  const keyedShown = keyed.filter(p => !catalogIds.has(p.id) || live.has(p.id));
  const keyedMore = keyed.filter(p => catalogIds.has(p.id) && !live.has(p.id));
  const local = LOCAL_SEARCH.toLowerCase().includes(q);
  return (
    <div className="providers-page">
      {connState === "unauthorized" && (
        <div className="notice warning" role="status">
          Apollo refused this app's credentials, so these accounts can't be checked.{" "}
          <button type="button" className="text-button" onClick={onAccount}>Open Account</button>
        </div>
      )}
      <p className="providers-lead">Accounts Apollo can run models on. Saved keys never come back to this app.</p>
      <label className="provider-search"><Icon name="search" /><span className="sr-only">Search providers</span>
        <input type="search" placeholder="Search providers" value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      {settings && (
        <Group
          title="Active setup"
          className="providers-setup"
          action={<button type="button" className="text-button" disabled={refreshingCatalog} onClick={() => void forceRefreshModels()}>{refreshingCatalog ? "Refreshing…" : "Refresh models"}</button>}
        >
          {refreshCatalogError && <div className="notice error" role="alert">{refreshCatalogError}</div>}
          <div className="setup-row setup-default">
            <div>
              <span>Default model</span>
              <small>New chats start here unless you pick a model. An agent uses its role&apos;s model when one is set.</small>
              {savingDefault && <small className="muted" role="status">Saving…</small>}
            </div>
            <Picker label="Default model" className="model-select" searchable value={currentDefault ?? ""} options={options} suggested={["", currentDefault ?? ""]} moreLabel="All models" disabled={busy} onChange={(v) => void changeDefaultModel(v)} />
          </div>
          {defaultError && <div className="notice error" role="alert">{defaultError}</div>}
          <RolesSummary settings={settings} models={models} busy={busy} update={update} />
        </Group>
      )}
      <div className="providers-layout">
        <div className="providers-column">
          {subscriptionCards.length > 0 && <Group title="Subscriptions" action={<span className="providers-group-note">Your plans, no per-use billing</span>}><div className="provider-grid">{subscriptionCards}</div></Group>}
          {/* Models on the owner's own hardware: no account or key, so their card says whether the server answers. */}
          {local && <Group title="Local" action={<span className="providers-group-note">Runs on your own computers</span>}><div className="provider-grid">
            <LocalProviderCard plugin={plugins?.find((x) => x.id === "model-ollama") ?? null} models={models.filter((m) => m.provider === "ollama").length} connState={connState}
              enabled={!!settings && !settings.disabledPlugins.includes("model-ollama")}
              onEnable={settings && !busy ? () => update({ disabledPlugins: settings.disabledPlugins.filter((id) => id !== "model-ollama") }) : null} onChanged={() => void refreshModels()} />
          </div></Group>}
        </div>
        <div className="providers-column">
          {keyed.length > 0 && (
            <Group title="API keys" action={<span className="providers-group-note">Billed per use by the provider</span>}>
              {keyedShown.length > 0 && <div className="provider-grid">{keyedShown.map(providerCard)}</div>}
              {keyedMore.length > 0 && (
                <details className="provider-more" open={q ? true : undefined}>
                  <summary><span>{keyedMore.length} more API-key {keyedMore.length === 1 ? "provider" : "providers"}</span><small>Models list once a key is saved.</small></summary>
                  <div className="provider-grid">{keyedMore.map(providerCard)}</div>
                </details>
              )}
            </Group>
          )}
          <CompatibleProvider settings={settings} busy={busy} update={update} plugins={plugins} query={query} onAuthChanged={() => void refreshModels()} />
          <Group title="Anthropic API"><details className="settings-advanced">
            <summary>Claude API key (billed separately from your subscription)</summary>
            <KeyConnection kind="claude" onSaved={onKeySaved} />
          </details></Group>
        </div>
      </div>
    </div>
  );
}

/**
 * A provider card matches a search by its name and account line, or by any of its models: name, id or a tag such as
 * "vision", "reasoning", "free" or "1M".
 */
function providerMatches(id: string, text: string, models: ModelInfo[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const parsed = parseQuery(q);
  if (!parsed.tags.length && parsed.minContext === null && text.toLowerCase().includes(q)) return true;
  if (parsed.text && !parsed.tags.length && parsed.minContext === null && !models.some((m) => m.provider === id)) return false;
  return models.some((m) => m.provider === id && matchScore(m, m.displayName ?? modelLabel(m.id), "", text, parsed) > 0);
}

/** API-key providers: those with models (a saved key) first, then the popular ones, then the rest by name. */
function ordered(list: ProviderSpec[], models: ModelInfo[]): ProviderSpec[] {
  const live = new Set(models.map((m) => m.provider));
  const rank = (p: ProviderSpec) => { const i = POPULAR_PROVIDERS.indexOf(p.id); return [live.has(p.id) ? 0 : 1, i < 0 ? 99 : i] as const; };
  return [...list].sort((a, b) => { const [x, y] = [rank(a), rank(b)]; return x[0] - y[0] || x[1] - y[1] || a.name.localeCompare(b.name); });
}

const LOGO_SOURCE: Record<string, string> = { custom: "Your image", "models.dev": "From the models.dev catalog", favicon: "The API site's icon", apollo: "Apollo's mark" };
const LOGO_TYPES = "image/png,image/jpeg,image/gif,image/webp,image/x-icon,image/svg+xml,.ico,.svg";

/** The custom API edit form's logo row: what it shows now, a new image, or back to automatic. */
function CustomApiLogo({ id, name, disabled, onError }: { id: string; name: string; disabled: boolean; onError: (text: string | null) => void }) {
  const { call } = useApp();
  useLogos();
  const [busy, setBusy] = useState(false);
  const logo = logoOf(id);
  const upload = async (file: File | undefined) => {
    if (!file) return;
    onError(null);
    if (file.size > 256 * 1024) return onError("Logos can be at most 256 KB.");
    setBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("The image could not be read."));
        reader.readAsDataURL(file);
      });
      const r = await call("providers/logo/set", { provider: id, mimeType: file.type || "application/octet-stream", dataBase64: dataUrl.slice(dataUrl.indexOf(",") + 1) });
      setLogo(id, r.logo);
    } catch (e) { onError(failure(e)); }
    finally { setBusy(false); }
  };
  const reset = async () => {
    onError(null);
    setBusy(true);
    try { setLogo(id, (await call("providers/logo/reset", { provider: id })).logo); }
    catch (e) { onError(failure(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className="custom-api-logo">
      <ProviderMark provider={id} name={name || "Custom API"} className="provider-logo" />
      <div><span>Logo</span><small>{logo ? LOGO_SOURCE[logo.source] : "Letter mark: no logo found for this API"}</small></div>
      <label className={`button${disabled || busy ? " is-disabled" : ""}`}>
        {busy ? "Saving…" : "Change logo"}
        <input type="file" className="sr-only" accept={LOGO_TYPES} disabled={disabled || busy} onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
      </label>
      {logo?.source === "custom" && <button type="button" disabled={disabled || busy} onClick={() => void reset()}>Use automatic logo</button>}
    </div>
  );
}

type ApiConnection = {
  id: string; name: string; baseUrl: string; modelIds: string[]; hasKey: boolean;
  format: "openai-chat-completions"; modelPrefix: string;
};
type ApiDraft = { id?: string; name: string; baseUrl: string; apiKey: string; modelIds: string; hasKey: boolean; replaceKey: boolean };
const emptyApi = (): ApiDraft => ({ name: "", baseUrl: "", apiKey: "", modelIds: "", hasKey: false, replaceKey: false });

function CompatibleProvider({ settings, busy, update, plugins, query = "", onAuthChanged }: Ctx & { plugins: PluginSummary[] | null; query?: string; onAuthChanged: () => void }) {
  const { call, store } = useApp();
  const connState = useStore(store, (s) => s.connState);
  const models = useStore(store, (s) => s.models);
  const [connections, setConnections] = useState<ApiConnection[]>([]);
  const [draft, setDraft] = useState<ApiDraft | null>(null);
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const latest = useRef(0);
  const plugin = plugins?.find(p => p.id === "model-litellm");
  const enabled = !!settings && !settings.disabledPlugins.includes("model-litellm");
  const available = enabled && plugin?.state === "active";
  const disabled = busy || working || connState !== "open";
  const rpc = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => await call(`plugin/model-litellm/connections/${method}`, params) as T;
  const load = async () => {
    const mine = ++latest.current;
    setLoading(true);
    try {
      const result = await rpc<{ connections: ApiConnection[] }>("list");
      if (mine === latest.current) { setConnections(result.connections); setError(null); }
    } catch (e) { if (mine === latest.current) setError(failure(e)); }
    finally { if (mine === latest.current) setLoading(false); }
  };
  useEffect(() => {
    if (available && connState === "open") void load();
    else setLoading(false);
    return () => { latest.current++; };
  }, [available, connState]);
  // A custom API with no models yet still shows its mark.
  useEffect(() => { if (connections.length) void loadLogos(call, connections.map((c) => c.id)); }, [connections]);
  const action = async (work: () => Promise<void>) => {
    setWorking(true); setError(null); setNotice(null);
    try { await work(); } catch (e) { setError(failure(e)); }
    finally { setWorking(false); }
  };
  const save = () => {
    if (!draft) return;
    const value = draft;
    void action(async () => {
      const saved = await rpc<ApiConnection>("save", {
        ...(value.id ? { id: value.id } : {}), name: value.name.trim(), baseUrl: value.baseUrl.trim(),
        modelIds: [...new Set(value.modelIds.split(/[,\n]/).map(v => v.trim()).filter(Boolean))],
        ...(!value.id || value.replaceKey ? { apiKey: value.apiKey.trim() } : {}),
      });
      setConnections(rows => value.id ? rows.map(c => c.id === value.id ? saved : c) : [...rows, saved]);
      setDraft(null); setNotice("API connection saved."); onAuthChanged();
    });
  };
  const edit = (c: ApiConnection) => {
    setError(null); setNotice(null); setRemoving(null);
    setDraft({ id: c.id, name: c.name, baseUrl: c.baseUrl, apiKey: "", modelIds: c.modelIds.join("\n"), hasKey: c.hasKey, replaceKey: false });
  };
  return <Group title="Custom APIs" className="custom-apis" action={<button type="button" disabled={disabled || !available || !!draft} onClick={() => { setDraft(emptyApi()); setError(null); setNotice(null); }}>Add custom API</button>}>
    {!available && <p className="muted" role="status">{!enabled ? <>Custom APIs are disabled. <button type="button" disabled={disabled || !settings} onClick={() => settings && void update({ disabledPlugins: settings.disabledPlugins.filter(id => id !== "model-litellm") })}>Enable custom APIs</button></> : "Custom APIs are unavailable. Check the model-litellm plugin in Advanced → Plugins."}</p>}
    {available && loading && <p className="muted" role="status">Loading API connections…</p>}
    {available && !loading && !connections.length && !draft && <p className="settings-empty">OpenAI-compatible servers such as LM Studio, Ollama or vLLM.</p>}
    {error && <div className="notice error" role="alert">{error} {!draft && <button type="button" disabled={disabled} onClick={() => void load()}>Retry</button>}</div>}
    {notice && <p className="notice" role="status">{notice}</p>}
    {connections.filter(c => providerMatches(c.id, `${c.name} ${c.baseUrl}`, models, query)).map(c => <div className="custom-api-row" key={c.id}>
      <ProviderMark provider={c.id} name={c.name} className="provider-logo" />
      <div className="custom-api-summary"><strong>{c.name}</strong><span>{c.baseUrl}</span><small>{c.hasKey ? "Key saved" : "No API key"}{c.modelIds.length ? ` · ${c.modelIds.length} manual ${c.modelIds.length === 1 ? "model" : "models"}` : ""}</small></div>
      <div className="custom-api-actions">
        <button type="button" disabled={disabled || !!draft} onClick={() => edit(c)}>Edit<span className="sr-only"> {c.name}</span></button>
        <button type="button" disabled={disabled || !!draft} onClick={() => void action(async () => { const r = await rpc<{ message: string }>("test", { id: c.id }); setNotice(`${c.name}: ${r.message}`); })}>Test connection<span className="sr-only"> {c.name}</span></button>
        <button type="button" disabled={disabled || !!draft} onClick={() => void action(async () => { const r = await rpc<{ models: ModelInfo[] }>("discover", { id: c.id }); setNotice(`${c.name}: ${r.models.length} ${r.models.length === 1 ? "model" : "models"} found. Available in the model picker.`); onAuthChanged(); })}>Refresh models<span className="sr-only"> {c.name}</span></button>
        <button type="button" disabled={disabled || !!draft} onClick={() => setRemoving(c.id)}>Remove<span className="sr-only"> {c.name}</span></button>
      </div>
      {removing === c.id && <div className="custom-api-remove" role="group" aria-label={`Remove ${c.name}`}><p>Remove {c.name}? Chats using this connection will need another model.</p><button type="button" disabled={disabled} onClick={() => void action(async () => { await rpc("delete", { id: c.id }); setConnections(rows => rows.filter(row => row.id !== c.id)); setRemoving(null); setNotice("API connection removed."); onAuthChanged(); })}>Remove connection</button><button type="button" disabled={disabled} onClick={() => setRemoving(null)}>Cancel</button></div>}
    </div>)}
    {draft && <form className="custom-api-form" aria-label={draft.id ? "Edit custom API" : "Add custom API"} onSubmit={e => { e.preventDefault(); save(); }}>
      <h4>{draft.id ? "Edit custom API" : "Add custom API"}</h4>
      <label>Connection name<input autoFocus required maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} disabled={disabled} autoComplete="off" /></label>
      {draft.id && <CustomApiLogo id={draft.id} name={draft.name} disabled={disabled} onError={setError} />}
      <label>Base URL<input type="url" required placeholder="http://localhost:1234/v1" value={draft.baseUrl} onChange={e => setDraft({ ...draft, baseUrl: e.target.value })} disabled={disabled} autoComplete="off" /></label>
      <p className="muted">Include the API path, such as /v1.</p>
      <label>Protocol<input value="OpenAI Chat Completions" readOnly /></label>
      <label>API key (optional)<input type="password" placeholder={draft.hasKey && !draft.replaceKey ? "Saved key — leave blank to keep" : "Enter API key"} value={draft.apiKey} onChange={e => setDraft({ ...draft, apiKey: e.target.value, replaceKey: true })} disabled={disabled} autoComplete="new-password" /></label>
      {draft.hasKey && <label className="custom-api-clear"><input type="checkbox" checked={draft.replaceKey && !draft.apiKey} onChange={e => setDraft({ ...draft, apiKey: "", replaceKey: e.target.checked })} disabled={disabled} />Remove saved key</label>}
      <label>Model IDs (optional)<textarea rows={3} placeholder="One exact model ID per line" value={draft.modelIds} onChange={e => setDraft({ ...draft, modelIds: e.target.value })} disabled={disabled} /></label>
      <p className="muted">Use exact IDs when the server does not list models. Test connection checks the model-list endpoint; it does not send a model request.</p>
      <div className="custom-api-actions"><button type="submit" disabled={disabled || !draft.name.trim() || !draft.baseUrl.trim()}>{working ? "Saving…" : "Save connection"}</button><button type="button" disabled={disabled} onClick={() => { setDraft(null); setError(null); }}>Cancel</button></div>
    </form>}
  </Group>;
}


/** One provider account, from its plugin's auth RPC alone: a model list never makes it look signed in. */
function ProviderCard({ p, plugin, models, modelIds, connState, enabled, onEnable, onAuthChanged, offParts = [] }: {
  p: ProviderSpec;
  /** Plugins of folded-in sign-ins (`p.combined`) the owner switched off: shown as off, never polled. */
  offParts?: readonly string[];
  plugin: PluginSummary | null;
  /** How many of its models models/list offers, and their ids for the best-model line. */
  models: number;
  modelIds: string[];
  connState: ConnState;
  /** Current settings keep its plugin on; state follows the confirmed live apply. */
  enabled: boolean;
  /** Turns the provider's disabled plugin back on; null while settings cannot be written. */
  onEnable: (() => Promise<boolean>) | null;
  onAuthChanged: () => void;
}) {
  const { call } = useApp();
  const [auth, setAuth] = useState<ProviderAuthState | null>(null);
  /** The plugin cannot answer: not active on the host, or too old to have sign-in. */
  const [missing, setMissing] = useState<"inactive" | "outdated" | null>(null);
  const [busy, setBusy] = useState<AuthMethod | "enable" | null>(null);
  const [failed, setFailed] = useState<{ text: string; retry: (() => void) | null } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [code, setCode] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [started, setStarted] = useState(false);
  const [enteringKey, setEnteringKey] = useState(false);
  // Every request takes a number and only the latest one's answer counts; unmounting outdates them all.
  const latest = useRef(0);
  const seen = useRef<Phase | null>(null);
  useEffect(() => () => {
    latest.current++;
  }, []);

  // Sign-ins folded into this card (the X Subscription's Cursor): each answers through its own plugin.
  const [parts, setParts] = useState<Record<string, ProviderAuthState | null>>({});
  const part = async (c: NonNullable<ProviderSpec["combined"]>[number]): Promise<ProviderAuthState | null> => {
    try {
      const next = authState(await call(`plugin/${c.plugin}/auth/status`, {}));
      setParts((was) => ({ ...was, [c.id]: next }));
      return next;
    } catch {
      setParts((was) => ({ ...was, [c.id]: null }));
      return null;
    }
  };
  const partStart = async (c: NonNullable<ProviderSpec["combined"]>[number]) => {
    if (busy) return;
    setBusy("start");
    try {
      const next = authState(await call(`plugin/${c.plugin}/auth/start`, {}));
      setParts((was) => ({ ...was, [c.id]: next }));
      if (next.phase !== "pending") onAuthChanged();
    } catch (e) { setFailed({ text: failure(e), retry: () => void partStart(c) }); }
    finally { setBusy(null); }
  };
  useEffect(() => {
    if (connState !== "open" || !p.combined) return;
    let live = true;
    for (const c of p.combined) if (!offParts.includes(c.plugin)) void part(c).then((next) => { if (live && next?.phase === "pending") setBusy(null); });
    return () => { live = false; };
  }, [connState, plugin?.state, offParts.join()]);

  const request = async (method: AuthMethod, params: Record<string, string>, shown: boolean, retry: (() => void) | null): Promise<ProviderAuthState | null> => {
    const mine = ++latest.current;
    if (shown) setBusy(method);
    try {
      const next = authState(await call(`plugin/${p.plugin}/auth/${method}`, { ...p.params, ...params }));
      if (mine !== latest.current) return null;
      const was = seen.current;
      seen.current = next.phase;
      setAuth(next);
      setMissing(null);
      setFailed(null);
      if (next.phase !== "pending") setCode("");
      if (!signedIn(next)) setConfirming(false);
      if (was !== null && (was === "connected") !== (next.phase === "connected")) onAuthChanged();
      return next;
    } catch (e) {
      if (mine !== latest.current) return null;
      const outdated = errorText(e).startsWith("unknown rpc: auth/");
      if (outdated || (e instanceof RpcError && e.rpcCode === "plugin_unavailable")) {
        seen.current = null;
        setAuth(null);
        setMissing(outdated ? "outdated" : "inactive");
        setFailed(null);
        setConfirming(false);
      } else setFailed({ text: failure(e), retry });
      return null;
    } finally {
      if (mine === latest.current) setBusy(null);
    }
  };
  const check = () => void request("status", {}, true, check);
  // Background reads show no busy state.
  const poll = () => void request("status", {}, false, check);
  const start = () => {
    setStarted(true);
    void request("start", {}, true, start);
  };
  const cancel = (id: string) => void request("cancel", { id }, true, () => cancel(id));
  // The old flow is cancelled first, so start makes a new one instead of reusing it.
  const restart = async (id: string) => {
    const next = await request("cancel", { id }, true, null);
    if (next && next.phase !== "pending") start();
  };
  const submit = (id: string) => {
    const value = code.trim();
    setCode("");
    if (value) void request("code", { id, code: value }, true, check);
  };
  const connectKey = async () => {
    const key = apiKey.trim();
    setApiKey("");
    if (key) await request("key", { key }, true, null);
  };
  // A failure keeps the warning open, so its sign-out button is the retry; an answer closes it, even one that refused and says why.
  const logout = async () => {
    if (await request("logout", {}, true, null)) setConfirming(false);
  };
  const enable = async () => {
    if (!onEnable) return;
    setBusy("enable");
    const ok = await onEnable();
    setBusy(null);
    if (ok) check();
  };

  // On open and after every reconnect: a pending sign-in lives on the server, so it survives both.
  useEffect(() => {
    if (connState === "open") poll();
  }, [connState, plugin?.state]);

  // Only a pending sign-in on screen is polled: one request at a time, never while the page is hidden or after it expires.
  useEffect(() => {
    if (auth?.phase !== "pending" || busy || failed || (auth.flow && Date.now() >= auth.flow.expiresAt)) return;
    let timer: number | undefined;
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = document.hidden ? undefined : window.setTimeout(poll, ms);
    };
    // Coming back from the sign-in page reads the result at once.
    const onVisibility = () => schedule(0);
    schedule(POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [auth, busy, failed]);

  // The card carries what the account gives you: its limits, how many models it serves, and a failure in plain sight.
  const usage = useProviderUsage(p.id, connState === "open");
  const best = modelIds[0] ?? null;
  const now = Date.now();
  const windows = usage && !usage.error ? (usage.windows ?? []).slice(0, 2) : [];
  const limit = usage ? blocking(usage) : null;
  const phase = auth?.phase ?? null;
  const flow = phase === "pending" ? (auth?.flow ?? null) : null;
  const message = readable(auth?.message);
  const plan = auth?.account?.plan?.replaceAll("_", " ");
  const account = [auth?.account?.label, plan && plan.charAt(0).toUpperCase() + plan.slice(1)].filter(Boolean).join(" · ");
  const isSignedIn = signedIn(auth);
  const unusable = isSignedIn && phase === "error";
  const stopped = missing === "inactive" && plugin?.state === "disabled";
  const phaseLabel = phase ? p.apiKey && phase === "signed_out" ? (p.id === "openai-compatible" ? "No key (optional)" : "No key saved") : p.apiKey && phase === "needs_reauth" ? "Key rejected" : PHASE[phase].label : "";
  const [state, label, dot] = stopped && enabled
    ? ["waiting", "Starting…", "pending"]
    : missing
      ? ["missing", "Unavailable", "unknown"]
      : unusable
        ? ["error", "Can't use this account", "pending"]
        : phase
          ? [phase, phaseLabel, PHASE[phase].dot]
          : failed
            ? ["failed", "Not checked", "error"]
            : connState === "open"
              ? ["checking", "Checking…", "connecting"]
              : ["waiting", connState === "unauthorized" ? "Not checked" : "Waiting for Apollo…", "unknown"];
  const checkButton = <button type="button" disabled={!!busy} onClick={check}>{busy === "status" ? "Checking…" : "Check again"}</button>;
  let note: string | null = null;
  let action: ReactNode = null;
  if (missing) {
    const why = readable(plugin?.error);
    note =
      missing === "outdated" ? `The ${p.name} plugin on this Apollo host is too old to sign in from here. Update Apollo on that computer.`
      : stopped && enabled ? `${p.name} is starting. Check again in a moment.`
      : stopped ? `${p.name} is turned off on this Apollo host.`
      : plugin?.state === "error" ? `${p.name} did not start on this Apollo host${why ? `: ${why}` : "."}`
      : plugin ? `${p.name} is not running on this Apollo host right now.`
      : `${p.name} is not installed on this Apollo host. Update Apollo on that computer to add it.`;
    action =
      stopped && !enabled ? (
        <button type="button" className="primary" disabled={!onEnable || !!busy} onClick={() => void enable()}>{busy === "enable" ? "Turning on…" : `Turn on ${p.name}`}</button>
      ) : (
        checkButton
      );
  } else if (unusable) {
    // The provider's message says why (e.g. a workspace plan); without one, say what the status means.
    if (!message) note = `Apollo can't use this ${p.name} account.`;
    if (!confirming)
      action = (
        <>
          <button type="button" className="primary" disabled={!!busy} onClick={start}>{busy === "start" ? "Starting…" : "Use another account"}</button>
          <button type="button" disabled={!!busy} onClick={() => setConfirming(true)}>Sign out</button>
        </>
      );
  } else if (phase === "signed_out" || phase === "needs_reauth" || phase === "error") {
    note = p.id === "openai-compatible" ? `${models} models listed. Add a key only if your server requires one.` : p.apiKey ? ""
      : phase === "signed_out" ? ""
      : phase === "needs_reauth" ? `${p.name} no longer accepts this sign-in. Sign in again to keep using its models.`
      : `${p.name} sign-in did not finish.`;
    action = p.apiKey ? (!enteringKey ? <button type="button" disabled={!!busy} onClick={() => setEnteringKey(true)}>Connect</button> : null) : <button type="button" disabled={!!busy} onClick={start}>{busy === "start" ? "Starting…" : phase === "signed_out" ? "Sign in" : "Reconnect"}</button>;
  } else if (phase === "unavailable") {
    note = `${p.name} sign-in isn't available on this Apollo host.`;
    action = checkButton;
  } else if (phase === "connected") {
    note = "";
    if (!confirming) action = <button type="button" disabled={!!busy} onClick={() => setConfirming(true)}>{p.apiKey ? "Remove key" : "Sign out"}</button>;
  } else if (phase === "pending" && !flow) {
    note = "Starting sign-in…";
  }
  const id = `provider-${p.id}`;
  return (
    <section className="provider-card" data-phase={state} aria-labelledby={id} aria-busy={state === "checking" || !!busy}>
      <header className="provider-head">
        <div className="provider-title">
          <ProviderMark provider={p.id} name={p.name} className="provider-logo" />
          <div className="provider-name"><h4 id={id}>{p.name}</h4><small>{account && (isSignedIn || phase === "needs_reauth") ? account : p.account}</small></div>
        </div>
        <span className="provider-state" role="status">
          <StatusDot status={dot} /> {label}
        </span>
      </header>
      {(isSignedIn || phase === "needs_reauth" || p.id === "openai-compatible") && (windows.length > 0 || limit || modelIds.length > 0 || usage?.error) && (
        <div className="provider-facts">
          {windows.map((w) => <WindowRow key={w.id} w={w} now={now} />)}
          {limit && <PlanLimitNotice window={limit} credits={existingCredits(usage!)} now={now} />}
          {modelIds.length > 0 && (
            <p className="provider-models">{modelIds.length} model{modelIds.length === 1 ? "" : "s"}{best ? ` · best ${modelLabel(best)}` : ""}</p>
          )}
          {/* A provider that answers with a problem says so here, where a neutral status would hide it. */}
          {usage?.error && <p className="provider-failure" role="status">{usage.error}</p>}
        </div>
      )}
      {note && <p className="provider-note">{note}</p>}
      {message && <p className="provider-message" role="status">{message}</p>}
      
      {p.apiKey && !missing && (enteringKey || phase === "needs_reauth" || phase === "error") && phase !== "connected" && (
        <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void connectKey(); }}>
          <input type="password" aria-label={`${p.name} API key`} autoComplete="new-password" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={p.keyUrl ? `API key (${p.site})` : "Paste API key"} disabled={!!busy} />
          <button type="submit" disabled={!!busy || !apiKey.trim()}>{busy === "key" ? "Saving…" : "Save key"}</button>
          {enteringKey && <button type="button" disabled={!!busy} onClick={() => { setEnteringKey(false); setApiKey(""); }}>Cancel</button>}
        </form>
      )}
      {flow && <FlowPanel key={flow.id} p={p} flow={flow} busy={busy} code={code} focus={started} onCode={setCode} onSubmit={submit} onCancel={cancel} onRestart={(flowId) => void restart(flowId)} />}
      {confirming && isSignedIn && (
        <div className="notice warning provider-confirm" role="group" aria-labelledby={`${id}-sign-out`}>
          <strong id={`${id}-sign-out`}>{p.signOut.title}</strong>
          <p>{p.signOut.body}</p>
          <div className="provider-actions">
            <button type="button" className="danger" disabled={!!busy} onClick={() => void logout()}>{busy === "logout" ? "Disconnecting…" : p.apiKey ? `Remove ${p.name} key` : `Sign out of ${p.name}`}</button>
            <button type="button" disabled={!!busy} autoFocus onClick={() => setConfirming(false)}>{p.apiKey ? "Keep connected" : "Keep signed in"}</button>
          </div>
        </div>
      )}
      {p.combined?.map((c) => {
        if (offParts.includes(c.plugin)) {
          return (
            <div className="provider-part" key={c.id}>
              <div><strong>{c.name}</strong><small>Switched off. Turn its plugin back on in Settings → Plugins to use it here.</small></div>
              <span className="provider-state" role="status">Off</span>
            </div>
          );
        }
        const st = parts[c.id];
        const signedInPart = !!st && (st.phase === "connected" || st.phase === "pending");
        return (
          <div className="provider-part" key={c.id}>
            <div><strong>{c.name}</strong><small>{c.note}</small></div>
            <span className="provider-state" role="status">{!st ? "Checking…" : st.phase === "connected" ? `Signed in${st.account?.label ? ` · ${st.account.label}` : ""}` : st.phase === "pending" ? "Finishing sign-in…" : st.phase === "unavailable" ? "Not installed" : "Not signed in"}</span>
            {st?.phase !== "pending" && <button type="button" disabled={!!busy || st?.phase === "unavailable"} onClick={() => void partStart(c)}>{signedInPart ? "Sign in again" : "Sign in"}</button>}
            {st?.flow?.url && <a href={st.flow.url} target="_blank" rel="noreferrer">Open the {c.name} sign-in page</a>}
          </div>
        );
      })}
      {action && <div className="provider-actions">{action}</div>}
      {failed && (
        <div className="notice error" role="alert">
          {failed.text}{" "}
          {failed.retry && <button type="button" disabled={!!busy} onClick={failed.retry}>Retry</button>}
        </div>
      )}
    </section>
  );
}


function ChatDefaultsSection({ settings, busy, update }: Ctx) {
  if (!settings) return null;
  return (
    <>
      <Group title="New chats">
      <Row label="Default mode" detail="Plan first, start a normal chat, or coordinate parallel tasks.">
        <Picker label="Default mode" value={settings.defaultMode} options={MODES} disabled={busy} onChange={(v) => void update({ defaultMode: v as ThreadMode })} />
      </Row>
      <Row label="Default access" detail={ACCESS.find((a) => a.id === settings.defaultAutonomy)?.detail}>
        <Picker label="Default access" value={settings.defaultAutonomy} options={ACCESS.map((a) => ({ value: a.id, label: a.label, detail: a.detail }))} disabled={busy} onChange={(v) => void update({ defaultAutonomy: v as HarnessSettings["defaultAutonomy"] })} />
      </Row>
      </Group>
      <Group title="Context" note="How a long chat is summarized so later requests stay small and cheap.">
      <Row label="Summarize at" detail={`When context reaches ${Math.round((settings.compactionThreshold_v1 ?? 0.5) * 100)}% of the model's window. Lower means smaller, cheaper requests; higher keeps more history word for word.`}>
        <Picker label="Summarize at" value={String(Math.round((settings.compactionThreshold_v1 ?? 0.5) * 100))} options={COMPACTION_THRESHOLDS} disabled={busy} onChange={(v) => void update({ compactionThreshold_v1: Number(v) / 100 })} />
      </Row>
      <Row label="Keep recent context" detail="Newest messages left out of the summary, so it never swallows what you just said.">
        <Picker label="Keep recent context" value={String(settings.compactionKeepRecent_v1 ?? 20_000)} options={KEEP_RECENT} disabled={busy} onChange={(v) => void update({ compactionKeepRecent_v1: Number(v) })} />
      </Row>
      <Row label="Summarize while idle" detail="After a turn, tidy long chats nobody is using so the next message starts small.">
        <Toggle label="Summarize while idle" checked={settings.compactionIdle_v1 !== false} disabled={busy} onChange={(on) => void update({ compactionIdle_v1: on })} />
      </Row>
      </Group>
      <Group title="Notifications">
      <Row label="Notifications" detail="When a chat needs input or finishes while Apollo is in the background.">
        <Toggle label="Notifications" checked={settings.notificationsEnabled} disabled={busy} onChange={(on) => void update({ notificationsEnabled: on })} />
      </Row>
      </Group>
    </>
  );
}

/**
 * The rail's view of the agent roles: one line each, with the model that answers. The full editor (effort levels,
 * fallbacks, adding and removing roles) opens over the page instead of pushing the accounts down, so the page a person
 * lands on is the one showing their accounts.
 */
function RolesSummary({ settings, models, busy, update }: { settings: HarnessSettings; models: ModelInfo[]; busy: boolean; update: Update }) {
  const [open, setOpen] = useState(false);
  const roles = settings.modelRoles_v1 ?? [];
  const set = roles.filter((r) => r.model).length;
  const fallbacks = roles.reduce((n, r) => n + (r.fallbacks?.length ?? 0), 0);
  return (
    <div className="setup-roles">
      <div className="setup-row"><span>Agent roles</span><button type="button" className="text-button" onClick={() => setOpen(true)}>{`${set} of ${roles.length} set${fallbacks ? ` · ${fallbacks} fallback${fallbacks === 1 ? "" : "s"}` : ""} ▸`}</button></div>
      <ul className="setup-role-list">
        {roles.map((r) => (
          <li key={r.name}><span className="mono">{r.name}</span><span>{r.model ? modelLabel(r.model) : "Not set"}</span></li>
        ))}
      </ul>
      {open && (
        <Modal title="Model roles" onClose={() => setOpen(false)}>
          <div className="modal-roles"><ModelRoles settings={settings} models={models} busy={busy} update={update} /></div>
        </Modal>
      )}
    </div>
  );
}

function PermissionsSection({ settings, busy, update, snap }: Ctx & { snap: Snapshot | null }) {
  if (!settings || !snap) return null;
  const policy = settings.toolPolicy;
  const known = new Set(snap.tools.map((t) => t.name));
  const stale = Object.keys(policy).filter((name) => !known.has(name));
  const set = (name: string, v: string) => {
    const next = { ...policy };
    if (v) next[name] = v as "allow" | "ask" | "deny";
    else delete next[name];
    void update({ toolPolicy: next });
  };
  const row = (name: string, detail: string) => (
    <Row key={name} label={<span className="mono">{name}</span>} detail={detail}>
      <Picker label={`Policy for ${name}`} value={policy[name] ?? ""} options={POLICY} disabled={busy} onChange={(v) => set(name, v)} />
    </Row>
  );
  return (
    <>
      {settings.askBefore_v1 && <AskBeforeGroup rules={settings.askBefore_v1} busy={busy} update={update} />}
      <Group title="Tool approvals" note="Overrides the chat's access level for one tool. Unknown tools never run.">
      {snap.tools.length === 0 && <p className="settings-empty">The core reported no tools.</p>}
      {snap.tools.map((t) => row(t.name, `${t.tier} · ${t.pluginId}`))}
      {stale.map((name) => row(name, "Not provided by any loaded plugin"))}
      </Group>
    </>
  );
}

const sameRules = (a: readonly AskRule[], b: readonly AskRule[]) => a.length === b.length && a.every((r, i) => r.match === b[i].match && r.say === b[i].say);

/**
 * The owner's gates (`askBefore_v1`): commands Apollo asks about at every access level, Full access included, saying
 * the sentence on the approval card. Deleting a drive, a system folder or the home folder always asks besides these.
 */
function AskBeforeGroup({ rules, busy, update }: { rules: AskRule[]; busy: boolean; update: Update }) {
  const [match, setMatch] = useState("");
  const [say, setSay] = useState("");
  const save = (next: AskRule[]) => void update({ askBefore_v1: next });
  const add = () => {
    const m = match.trim(), s = say.trim();
    if (!m || !s) return;
    save([...rules, { match: m, say: s }]);
    setMatch(""); setSay("");
  };
  return (
    <Group
      title="Always ask before"
      action={!sameRules(rules, DEFAULT_ASK_RULES) ? <button type="button" className="text-button" disabled={busy} onClick={() => save(DEFAULT_ASK_RULES.map((r) => ({ ...r })))}>Restore defaults</button> : undefined}
      note="Apollo asks before these at every access level, Full access included, and the approval card shows your sentence. A rule matches when a command has its words in that order; a|b means either word. Deleting a drive, a system folder or your home folder always asks."
    >
      {rules.length === 0 && <p className="settings-empty">No rules: Full access runs commits, force pushes and publishing without asking.</p>}
      {rules.map((r, i) => (
        <Row key={`${i}:${r.match}`} label={r.say} detail={<span className="mono">{r.match}</span>}>
          <button type="button" disabled={busy} aria-label={`Remove ${r.say}`} onClick={() => save(rules.filter((_, j) => j !== i))}>Remove</button>
        </Row>
      ))}
      <form className="settings-inline ask-before-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input aria-label="Command words" className="mono" placeholder="Command words, e.g. release.sh publish" value={match} onChange={(e) => setMatch(e.target.value)} disabled={busy} maxLength={200} />
        <input aria-label="What the card says" placeholder="What the card says, e.g. Publish an Apollo release" value={say} onChange={(e) => setSay(e.target.value)} disabled={busy} maxLength={200} />
        <button type="submit" disabled={busy || !match.trim() || !say.trim()}>Add</button>
      </form>
    </Group>
  );
}

function PluginInstall({ disabled, onInstalled }: { disabled: boolean; onInstalled: (next: SettingsApplied) => void }) {
  const { call } = useApp();
  const [path, setPath] = useState("");
  const [info, setInfo] = useState<RpcMethods["plugins/inspect"]["result"] | null>(null);
  const [trusted, setTrusted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<string | null>(null);
  const changePath = (value: string) => { setPath(value); setInfo(null); setTrusted(false); setError(null); setInstalled(null); };
  const inspect = async () => {
    setBusy(true); setError(null); setInfo(null); setTrusted(false);
    try { setInfo(await call("plugins/inspect", { path: path.trim() })); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const install = async () => {
    if (!info || !trusted) return;
    setBusy(true); setError(null);
    try {
      const result = await call("plugins/install", { path: info.path, permissions: info.permissions, secretRefs: info.secretRefs });
      onInstalled(result); setInstalled(pluginTitle(info.id)); setInfo(null); setTrusted(false);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="settings-item" aria-label="Add a plugin">
      <p className="settings-item-note">An unpacked Apollo plugin folder on the computer running Apollo. You review its access before it runs.</p>
      <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void inspect(); }}>
        <input aria-label="Plugin folder" value={path} onChange={(e) => changePath(e.target.value)} placeholder="Path to the plugin folder" disabled={disabled || busy} />
        {window.apollo?.choosePluginFolder && <button type="button" disabled={disabled || busy} onClick={() => void window.apollo!.choosePluginFolder!().then((value) => { if (value) changePath(value); }).catch((e) => setError(errorText(e)))}>Browse…</button>}
        <button type="submit" disabled={disabled || busy || !path.trim()}>{busy ? "Working…" : "Review plugin"}</button>
      </form>
      {info && <div className="provider-confirm">
        <h4>{pluginTitle(info.id)} <small>v{info.version}</small></h4>
        <p>Requested access: {info.permissions.join(", ") || "No additional permissions"}.</p>
        {info.secretRefs.length > 0 && <p>Can read these configured secrets: {info.secretRefs.join(", ")}.</p>}
        <p className="muted">Plugins run code on this computer. Only install plugins from an author you trust; these permissions are not a security sandbox.</p>
        <label><input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} disabled={busy} /> I trust this plugin and allow the access listed above</label>
        <div className="actions"><button type="button" className="primary" disabled={disabled || busy || !trusted} onClick={() => void install()}>Install plugin</button><button type="button" disabled={busy} onClick={() => { setInfo(null); setTrusted(false); }}>Cancel</button></div>
      </div>}
      {installed && <p role="status">{installed} is installed. Its current status is listed below.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
  );
}

type SecretInfo = RpcMethods["plugins/secrets/status"]["result"]["secrets"][number];
/** The manifest's title when the core sent one, else the id. */
const pluginTitle = (id: string, title?: string) => title || id;

function PluginSecrets({ id, disabled, onPlugins }: { id: string; disabled: boolean; onPlugins: (plugins: PluginSummary[]) => void }) {
  const { call } = useApp();
  const status = useLoad(() => call("plugins/secrets/status", { pluginId: id }));
  const save = async (name: string, value?: string) => {
    const result = value === undefined ? await call("plugins/secret/clear", { pluginId: id, name }) : await call("plugins/secret/set", { pluginId: id, name, value });
    status.patch(() => ({ secrets: result.secrets }));
    onPlugins(result.plugins);
  };
  return <details className="settings-advanced">
    <summary>Keys &amp; tokens</summary>
    <p className="muted">Stored privately for this plugin, never shown again. An enabled plugin picks it up right away, or after a chat finishes its current call on it.</p>
    <LoadState what="credential status" error={status.error} loading={status.loading} reload={status.reload} />
    {status.data?.secrets.map((secret) => <PluginSecretField key={secret.name} pluginId={id} secret={secret} disabled={disabled} save={save} />)}
  </details>;
}

function PluginSecretField({ pluginId, secret, disabled, save }: { pluginId: string; secret: SecretInfo; disabled: boolean; save: (name: string, value?: string) => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const label = secret.name.replace(/^APOLLO_/, "").replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
  const state = !secret.configured ? "Not set" : secret.source === "app" ? "Saved in Apollo" : secret.source === "env" ? "Set on this server" : "Configured";
  const run = async (remove: boolean) => {
    const entered = remove ? undefined : value.trim();
    setValue(""); setBusy(true); setError(null);
    try { await save(secret.name, entered); setConfirming(false); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const dedicated = secret.name === "APOLLO_ANTHROPIC_API_KEY" ? "Use Providers & Models → Claude API key." : secret.name === "APOLLO_IMAGE_API_KEY" ? "Use the Image provider key field above." : null;
  return <div className="settings-key">
    <Row label={<span title={secret.name}>{label}</span>} detail={state} />
    {dedicated ? <p className="muted">{dedicated}</p> : <>
      <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void run(false); }}>
        <input type="password" aria-label={`${label} for ${pluginId}`} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" spellCheck={false} placeholder={secret.configured ? "Paste a replacement" : "Paste a key or token"} disabled={disabled || busy} />
        <button type="submit" disabled={disabled || busy || !value.trim()}>{busy ? "Saving…" : "Save"}</button>
        {secret.source === "app" && !confirming && <button type="button" disabled={disabled || busy} onClick={() => setConfirming(true)}>Remove saved value</button>}
      </form>
      {confirming && <div className="notice warning" role="group" aria-label={`Remove ${label}`}>
        <p>Remove this plugin’s saved value? If the server also supplies one, that value will apply again.</p>
        <div className="actions"><button type="button" className="danger" disabled={disabled || busy} onClick={() => void run(true)}>Remove from Apollo</button><button type="button" disabled={busy} onClick={() => setConfirming(false)}>Keep it</button></div>
      </div>}
    </>}
    {error && <p className="notice error" role="alert">{error}</p>}
  </div>;
}

function PluginsSection({ settings, busy, update, snap, onKeySaved, onPlugins }: Ctx & { snap: Snapshot | null; onKeySaved: (next: SettingsApplied) => void; onPlugins: (plugins: PluginSummary[]) => void }) {
  if (!settings || !snap) return null;
  return (
    <>
      <Group title="Installed" note="Changes apply right away. A plugin busy in a chat takes them as soon as that chat's current call finishes; other chats are not paused.">
      {snap.plugins.length === 0 && <p className="settings-empty">No plugins loaded.</p>}
      {snap.plugins.map((p) => {
        const enabled = !settings.disabledPlugins.includes(p.id);
        return (
          <div key={p.id} className="settings-item">
            <Row
              label={<><StatusDot status={p.state === "active" ? "ok" : p.state} /> <span>{pluginTitle(p.id, p.title)}</span></>}
              detail={`${p.builtin ? "Built in · " : ""}v${p.version} · ${p.state}${p.pendingChange ? " · new settings apply when its current call finishes" : ""}${p.error ? ` · ${p.error}` : ""}`}
            >
              <Toggle label={`Enable ${pluginTitle(p.id, p.title)}`} checked={enabled} disabled={busy} onChange={(on) => void update({ disabledPlugins: without(settings.disabledPlugins, p.id, on) })} />
            </Row>
            <PluginSettingsEditor id={p.id} title={p.title} schema={p.settingsSchema} value={settings.pluginSettings[p.id]} disabled={busy} onSave={(v, onError) => update({ pluginSettings: { ...settings.pluginSettings, [p.id]: v } }, { onError })} />
            {!!p.secretRefs?.length && <PluginSecrets id={p.id} disabled={busy} onPlugins={onPlugins} />}
          </div>
        );
      })}
      </Group>
      {snap.plugins.some((p) => p.id === "image-generate") && <Group title="Image generation"><KeyConnection kind="image" onSaved={onKeySaved} /></Group>}
      <Group title="Add a plugin"><PluginInstall disabled={busy} onInstalled={onKeySaved} /></Group>
    </>
  );
}

const KEYS = {
  image: {
    label: "Image provider key",
    detail: "ChatGPT subscription image generation is not available through its developer API; provider-key usage is billed separately.",
    input: "Image API key",
    placeholder: "OpenAI-compatible API key",
    note: null,
  },
  claude: {
    label: "Claude API",
    detail: "A separate Anthropic API allowance, billed apart from your Claude subscription. Apollo never moves a chat onto it by itself. API models appear only if Anthropic accepts the saved key.",
    input: "Claude API key",
    placeholder: "Anthropic API key",
    note: (
      <>
        Apollo cannot see that organization's billing. Max plans include monthly API credits for one linked Console organization (
        <a href="https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans" target="_blank" rel="noreferrer noopener">Anthropic: monthly API credits</a>
        ). To avoid paid overage, keep auto-reload off and buy no credits there; requests then stop when its credits run out.
      </>
    ),
  },
} satisfies Record<string, { label: string; detail: string; input: string; placeholder: string; note: ReactNode }>;

/** Write-only provider key entry: saved status does not claim the provider accepted the key. */
function KeyConnection({ kind, onSaved }: { kind: keyof typeof KEYS; onSaved: (next: SettingsApplied) => void }) {
  const { call } = useApp();
  const copy = KEYS[kind];
  const status = useLoad(() => call(`${kind}/key/status`, {}));
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await call(`${kind}/key/set`, { key });
      setKey("");
      onSaved(result);
      status.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-key">
      <Row label={copy.label} detail={copy.detail} />
      {copy.note && <p className="settings-key-note">{copy.note}</p>}
      <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <input type="password" autoComplete="new-password" aria-label={copy.input} value={key} onChange={(e) => setKey(e.target.value)} placeholder={copy.placeholder} />
        <button type="submit" disabled={busy || !key}>Connect key</button>
      </form>
      <p className="settings-key-status">{status.data?.configured ? "Key saved" : "No key saved"}</p>
      {status.error && <div className="notice error" role="alert">Could not check the {copy.input}: {status.error}</div>}
      {error && <div className="notice error" role="alert">{copy.input} not saved: {error}</div>}
    </div>
  );
}

function PluginSettingsEditor({ id, title, schema, value, disabled, onSave }: { id: string; title?: string; schema: Record<string, unknown> | null; value: Record<string, unknown> | undefined; disabled: boolean; onSave: (v: Record<string, unknown>, onError: (message: string) => void) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const text = draft ?? JSON.stringify(value ?? {}, null, 2);
  let fields: Record<string, unknown> | null = null;
  try { const parsed: unknown = JSON.parse(text); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>; } catch { /* The advanced editor shows the parse error on save. */ }
  const properties = schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties) ? Object.entries(schema.properties) : [];
  const setField = (key: string, next: unknown) => { const changed = { ...fields }; if (next === undefined) delete changed[key]; else changed[key] = next; setDraft(JSON.stringify(changed, null, 2)); };
  const save = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      setError(`Invalid JSON: ${errorText(e)}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Plugin settings must be a JSON object.");
      return;
    }
    setError(null);
    // A refusal shows here, beside Save, not only at the top of the page.
    if (await onSave(parsed as Record<string, unknown>, (message) => setError(`Not saved: ${message}`))) setDraft(null);
  };
  return (
    <details className="settings-advanced">
      <summary>Configure {pluginTitle(id, title)}</summary>
      {fields && properties.map(([key, raw]) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || key === "homeDir" || key === "stateDir") return null;
        const spec = raw as Record<string, unknown>;
        if (spec.readOnly || !["string", "number", "integer", "boolean"].includes(String(spec.type))) return null;
        const label = typeof spec.title === "string" ? spec.title : key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
        const current = fields![key] ?? spec.default;
        const options = Array.isArray(spec.enum) && spec.enum.every((v) => typeof v === "string") ? spec.enum as string[] : null;
        return <Row key={key} label={label} detail={typeof spec.description === "string" ? spec.description : undefined}>
          {spec.type === "boolean" ? <Toggle label={`${id}: ${label}`} checked={current === true} disabled={disabled} onChange={(v) => setField(key, v)} />
            : options ? <select aria-label={`${id}: ${label}`} disabled={disabled} value={typeof current === "string" ? current : ""} onChange={(e) => setField(key, e.target.value || undefined)}><option value="">Use default</option>{options.map((o) => <option key={o} value={o}>{o}</option>)}</select>
            : <input aria-label={`${id}: ${label}`} disabled={disabled} type={spec.type === "string" ? "text" : "number"} step={spec.type === "integer" ? 1 : "any"} min={typeof spec.minimum === "number" ? spec.minimum : undefined} max={typeof spec.maximum === "number" ? spec.maximum : undefined} value={typeof current === "string" || typeof current === "number" ? current : ""} onChange={(e) => setField(key, e.target.value === "" ? undefined : spec.type === "string" ? e.target.value : e.target.valueAsNumber)} />}
        </Row>;
      })}
      <details><summary>Advanced JSON settings</summary><textarea className="mono" aria-label={`Settings for ${id}`} rows={5} spellCheck={false} value={text} onChange={(e) => setDraft(e.target.value)} /></details>
      {error && <div className="error" role="alert">{error}</div>}
      <div className="actions">
        {draft !== null && <button type="button" onClick={() => { setDraft(null); setError(null); }}>Revert</button>}
        <button type="button" className="primary" disabled={disabled || draft === null} onClick={() => void save()}>Save settings</button>
      </div>
    </details>
  );
}

function MemorySection({ settings, busy, update, snap }: Ctx & { snap: Snapshot | null }) {
  const [bank, setBank] = useState<string | null>(null);
  if (!settings || !snap) return null;
  // The core names the backend in use (memory_v1); an older core does not, and only a plugin could serve memory there.
  const status = snap.memory_v1;
  const servedBy = status && (status.backend === "plugin" || status.backend === "unavailable") ? status.pluginId : null;
  const plugin = status
    ? (servedBy ? snap.plugins.find((p) => p.id === servedBy) : undefined)
    : snap.plugins.find((p) => p.panels.some((panel) => panel.kind === "memory")) ?? snap.plugins.find((p) => p.id === MEMORY_PLUGIN);
  const id = plugin?.id ?? servedBy ?? MEMORY_PLUGIN;
  const showBank = !status || servedBy !== null;
  const ps = settings.pluginSettings[id] ?? {};
  const savedBank = typeof ps.bankId === "string" ? ps.bankId : "";
  const saveBank = async () => {
    const next = { ...ps };
    if (bank!.trim()) next.bankId = bank!.trim();
    else delete next.bankId;
    if (await update({ pluginSettings: { ...settings.pluginSettings, [id]: next } })) setBank(null);
  };
  return (
    <>
      <Group>
      {status?.backend === "builtin" ? (
        <Row label="Status" detail="Built-in · this install. Saved in this Apollo's own database; there is no service to run.">
          <span><StatusDot status="ok" /> active</span>
        </Row>
      ) : status?.backend === "off" ? (
        <Row label="Status" detail={settings.memoryEnabled ? "This core has no memory backend." : "Memory is off."}>
          <span><StatusDot status="idle" /> off</span>
        </Row>
      ) : (
        <Row
          label="Status"
          detail={plugin
            ? `${plugin.id} v${plugin.version}${plugin.error ? ` · ${plugin.error}` : ""}${status?.backend === "unavailable" ? " · memory is unavailable until it runs" : ""}`
            : status ? `${id} is not loaded.` : "No memory plugin is loaded; enable one under Plugins."}
        >
          <span><StatusDot status={plugin?.state === "active" ? "ok" : plugin?.state ?? "unknown"} /> {plugin?.state ?? "absent"}</span>
        </Row>
      )}
      <Row label="Use memory" detail="Recall and save global and project memories in chats.">
        <Toggle label="Use memory" checked={settings.memoryEnabled} disabled={busy} onChange={(on) => void update({ memoryEnabled: on })} />
      </Row>
      {showBank && (
        <Row label="Memory bank" detail={savedBank ? `Current bank: ${savedBank}` : "Using the plugin's default bank."}>
          <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void saveBank(); }}>
            <input className="mono" aria-label="Memory bank" value={bank ?? savedBank} placeholder="apollo" onChange={(e) => setBank(e.target.value)} />
            <button type="submit" disabled={busy || bank === null}>Save</button>
          </form>
        </Row>
      )}
      </Group>
      <AutomaticMemory />
    </>
  );
}

/** Apollo's own memory policy (`memory/privacy/*`). The switch shows only what the core confirmed. */
function AutomaticMemory() {
  const { call } = useApp();
  const policy = useLoad(() => call("memory/privacy/get", {}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = policy.data;
  const save = async (on: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const next = await call("memory/privacy/save", { patch: { automatic: { app: on } } });
      policy.patch(() => next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <LoadState what="automatic memory" error={policy.error} loading={policy.loading && !p} reload={policy.reload} />
      {p && !p.available && <div className="notice error" role="alert">The memory policy can't be read, so automatic saving is blocked.</div>}
      {error && <div className="notice error" role="alert">Not saved: {error}</div>}
      <Group title="Automatic memory" note={p?.scope}>
        <Row label="App conversations" detail="Finished replies in every chat: plain chats and projects.">
          <Toggle label="Automatic memory: App conversations" checked={p?.automatic.app ?? false} disabled={saving || !p?.available} onChange={(on) => void save(on)} />
        </Row>
      </Group>
    </>
  );
}

function ProfileImport({ onImported }: { onImported: () => void }) {
  const { call } = useApp();
  const status = useLoad(() => call("profile/status", {}));
  const [dir, setDir] = useState("");
  const [preview, setPreview] = useState<{ dir: string; report: ImportReport } | null>(null);
  const [done, setDone] = useState<ImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sourceDir = dir.trim();
  const run = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const report = await call("profile/import", { sourceDir, dryRun });
      if (dryRun) setPreview({ dir: sourceDir, report });
      else {
        setPreview(null);
        setDone(report);
        status.reload();
        onImported();
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const s = status.data;
  return (
    <div className="settings-import">
      <Row
        label="Imported profile"
        detail={s ? (s.imported ? `From ${s.source ?? "unknown source"}${s.lastImportedAt ? ` · ${new Date(s.lastImportedAt).toLocaleString()}` : ""}` : "Nothing imported yet. Import copies skills, rules and MCP servers; credentials are never copied.") : undefined}
      >
        <span>{s ? (s.imported ? "Imported" : "Not imported") : status.loading ? "Checking…" : "Unknown"}</span>
      </Row>
      <LoadState what="import status" error={status.error} loading={false} reload={status.reload} />
      <form className="settings-inline" onSubmit={(e) => { e.preventDefault(); void run(true); }}>
        <input className="mono" aria-label="Import source directory" placeholder="Agent directory, e.g. C:\Users\me\.omp\agent" value={dir} onChange={(e) => setDir(e.target.value)} />
        <button type="submit" disabled={busy || !sourceDir}>Preview import</button>
      </form>
      {preview && (
        <div className="notice" role="status">
          <div>
            Preview of {preview.dir}: {preview.report.skills} skills, {preview.report.rules} rules, {preview.report.mcpServers} MCP servers
            {preview.report.changed ? "." : ". Nothing changed since the last import."}
          </div>
          {preview.report.unsupported.length > 0 && <div className="muted">Skipped: {preview.report.unsupported.join(", ")}</div>}
          <div className="actions">
            <button type="button" onClick={() => setPreview(null)}>Cancel</button>
            <button type="button" className="primary" disabled={busy || preview.dir !== sourceDir} onClick={() => void run(false)}>Import now</button>
          </div>
        </div>
      )}
      {done && <div className="notice" role="status">Imported {done.skills} skills, {done.rules} rules, {done.mcpServers} MCP servers.</div>}
      {error && <div className="notice error" role="alert">Import failed: {error}</div>}
    </div>
  );
}

function SkillsSection({ settings, busy, update }: Ctx) {
  const { call } = useApp();
  const list = useLoad(() => call("profile/skills", {}));
  return (
    <>
      <LoadState what="skills" error={list.error} loading={list.loading} reload={list.reload} />
      <Group title="Skills">
      {list.data?.skills.length === 0 && <p className="settings-empty">No skills imported.</p>}
      {list.data?.skills.map((s) => (
        <Row key={s.name} label={<span className="mono">{s.name}</span>} detail={s.description}>
          <Toggle label={`Enable skill ${s.name}`} checked={settings ? !settings.disabledSkills.includes(s.name) : s.enabled} disabled={busy} onChange={(on) => void update({ disabledSkills: without(settings!.disabledSkills, s.name, on) })} />
        </Row>
      ))}
      </Group>
      <Group title="Import from OMP"><ProfileImport onImported={list.reload} /></Group>
    </>
  );
}

function RulesSection({ settings, busy, update }: Ctx) {
  const { call } = useApp();
  const list = useLoad(() => call("profile/rules", {}));
  return (
    <>
      <LoadState what="rules" error={list.error} loading={list.loading} reload={list.reload} />
      <Group title="Rules">
      {list.data?.rules.length === 0 && <p className="settings-empty">No rules imported.</p>}
      {list.data?.rules.map((r) => (
        <Row key={r.name} label={<span className="mono">{r.name}</span>} detail={`${r.sticky ? "Always applied · " : ""}${r.source}`}>
          <Toggle label={`Enable rule ${r.name}`} checked={settings ? !settings.disabledRules.includes(r.name) : r.enabled} disabled={busy} onChange={(on) => void update({ disabledRules: without(settings!.disabledRules, r.name, on) })} />
        </Row>
      ))}
      </Group>
      <Group title="Import from OMP"><ProfileImport onImported={list.reload} /></Group>
    </>
  );
}

function ToolsSection() {
  const { call } = useApp();
  const list = useLoad(() => call("profile/tool-catalog", {}));
  const c = list.data;
  return (
    <>
      <LoadState what="tool catalog" error={list.error} loading={list.loading} reload={list.reload} />
      {c && (
        <>
          <Group title="MCP servers">
          {c.mcpServers.length === 0 && <p className="settings-empty">No MCP servers configured.</p>}
          {c.mcpServers.map((m) => (
            <Row key={m.name} label={<span className="mono">{m.name}</span>} detail={`${m.transport}${m.error ? ` · ${m.error}` : ""}`}>
              <span className="settings-status"><StatusDot status={m.state === "ready" ? "ok" : m.state} /> {m.state}</span>
            </Row>
          ))}
          </Group>
          <Group title="Tools">
          {c.tools.length === 0 && <p className="settings-empty">No tools available.</p>}
          {c.tools.map((t) => (
            <Row key={t.name} label={<span className="mono">{t.name}</span>} detail={`${t.tier} · ${t.pluginId}`}>
              <span className="settings-status"><StatusDot status={t.enabled ? "ok" : "unknown"} /> {t.enabled ? "Enabled" : "Disabled"}</span>
            </Row>
          ))}
          </Group>
        </>
      )}
      <Group title="Import from OMP"><ProfileImport onImported={list.reload} /></Group>
    </>
  );
}

function AppearanceSection() {
  const [width, setWidth] = useState(() => clampRail(Number(readLocal(RAIL_WIDTH_KEY, RAIL_DEFAULT))));
  const [hidden, setHidden] = useState(() => readLocal<boolean>(RAIL_HIDDEN_KEY, false) === true);
  const setRailWidth = (w: number) => { setWidth(w); writeLocal(RAIL_WIDTH_KEY, w); };
  const [chatWidth, setChatWidthState] = useState<ChatWidth>(() => { const v = readLocal<string>(CHAT_WIDTH_KEY, CHAT_WIDTH_DEFAULT); return (CHAT_WIDTHS as readonly string[]).includes(v) ? v as ChatWidth : CHAT_WIDTH_DEFAULT; });
  const setChatWidth = (w: ChatWidth) => { setChatWidthState(w); writeLocal(CHAT_WIDTH_KEY, w); };
  const [tabBar, setTabBarState] = useState<TabBarMode>(() => { const v = readLocal<string>(TAB_BAR_KEY, "auto"); return isTabBarMode(v) ? v : "auto"; });
  const setTabBar = (m: TabBarMode) => { setTabBarState(m); writeLocal(TAB_BAR_KEY, m); };
  return (
    <>
      <Group title="Layout" note="Stored on this device only.">
      <Row label="Chat width" detail="Messages, images and the composer. Images show larger in wider layouts.">
        <select aria-label="Chat width" value={chatWidth} onChange={(e) => setChatWidth(e.target.value as ChatWidth)}>
          {CHAT_WIDTHS.map((w) => <option key={w} value={w}>{CHAT_WIDTH_LABELS[w]}</option>)}
        </select>
      </Row>
      <Row label="Open-chat tab bar" detail="Hidden by default so chats live in the sidebar with a single unified header.">
        <select aria-label="Open-chat tab bar" value={tabBar} onChange={(e) => setTabBar(e.target.value as TabBarMode)}>
          {TAB_BAR_MODES.map((m) => <option key={m} value={m}>{TAB_BAR_LABELS[m]}</option>)}
        </select>
      </Row>
      <Row label="Project rail width" detail={`${width}px (${RAIL_MIN}–${RAIL_MAX})`}>
        <span className="settings-inline">
          <input type="range" aria-label="Project rail width" min={RAIL_MIN} max={RAIL_MAX} step={16} value={width} onChange={(e) => setRailWidth(Number(e.target.value))} />
          <button type="button" disabled={width === RAIL_DEFAULT} onClick={() => setRailWidth(RAIL_DEFAULT)}>Reset</button>
        </span>
      </Row>
      <Row label="Show project rail" detail="Ctrl+B toggles it anywhere.">
        <Toggle label="Show project rail" checked={!hidden} disabled={false} onChange={(on) => { setHidden(!on); writeLocal(RAIL_HIDDEN_KEY, !on); }} />
      </Row>
      </Group>
      <Group title="Keyboard shortcuts">
      {SHORTCUTS.map(([keys, what]) => (
        <Row key={keys} label={what}>
          <kbd>{keys}</kbd>
        </Row>
      ))}
      </Group>
    </>
  );
}
