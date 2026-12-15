import { createContext, use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { pillState, releaseLabel, type UpdateFlow, type UpdateSnapshot } from "../client/updates";
import { AppContext } from "../context";
import type { AuthStatus, UpdateState } from "../settings";
import { errorText } from "./common";
import "./updates.css";

/** The page's update flow (App creates one per core connection); absent in tests and views without one. */
export const UpdateFlowContext = createContext<UpdateFlow | null>(null);

const NONE: UpdateSnapshot = { core: null, desktop: null, stale: false, working: false, error: null, justUpdated: null };
const noSubscribe = () => () => {};

export function useUpdateFlow(): [UpdateFlow | null, UpdateSnapshot] {
  const flow = use(UpdateFlowContext);
  const snap = useSyncExternalStore(flow?.subscribe ?? noSubscribe, flow?.get ?? (() => NONE));
  return [flow, snap];
}

/** The desktop app's update state, live; null outside the desktop app (or in one from before updates). */
export function useDesktopUpdates(): UpdateState | null {
  const bridge = window.apollo?.updates;
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const off = bridge.onChange((s) => live && setState(s));
    void bridge.state().then((s) => live && setState((cur) => cur ?? s), () => undefined);
    return () => {
      live = false;
      off();
    };
  }, [bridge]);
  return state;
}

/**
 * Titlebar pill (in a browser, the chat header): one for the core's staged release and the app's ready update. It
 * restarts the core first; the app's matching update follows on its own (in this window when only its web app changed).
 */
export function UpdatePill() {
  const [flow, snap] = useUpdateFlow();
  const desktop = useDesktopUpdates();
  const app = use(AppContext);
  const [error, setError] = useState<string | null>(null);
  // Without a flow (an older shell), only the app's own update.
  const s = flow ? snap : { ...NONE, desktop, error };
  const pill = pillState(s, !!window.apollo?.updates);
  const click = () => {
    if (pill?.action === "settings") return app?.openSettings("updates");
    setError(null);
    if (flow) return void flow.click();
    void window.apollo?.updates?.restart().catch((e: unknown) => setError(errorText(e)));
  };
  // Clickable only for an action; a failure with nowhere to go still shows its error in the tooltip.
  const inert = !pill?.action || (pill.action === "settings" && !app);
  // Screen readers hear the install, its result and a failure; the region stays mounted so the change is announced.
  const spoken = pill && (pill.kind === "installing" || pill.kind === "updated" || pill.kind === "failed") ? pill.label : "";
  return (
    <>
      {pill && (
        <button
          type="button"
          className={`update-pill ${pill.kind}`}
          disabled={inert}
          aria-busy={pill.busy || undefined}
          title={pill.title}
          onClick={click}
        >
          {pill.kind === "installing" && <span className="update-pill-spin" aria-hidden="true" />}
          {pill.label}
        </button>
      )}
      {flow && <span className="sr-only" role="status" aria-live="polite">{spoken}</span>}
    </>
  );
}

function Row({ label, detail, children }: { label: string; detail: ReactNode; children?: ReactNode }) {
  return (
    <div className="settings-row">
      <div>
        <span>{label}</span>
        <small>{detail}</small>
      </div>
      {children}
    </div>
  );
}

/** "Running Nov 17, 7:29 PM build · 20261118T012907-consumer": the readable name, then the exact id it came from. */
function Running({ id }: { id: string }) {
  const label = releaseLabel(id);
  return <>Running {label}{label !== id && <span className="muted"> · {id}</span>}</>;
}

function when(ms: number | null): string {
  return ms === null ? "Not checked yet" : new Date(ms).toLocaleString();
}

function statusText(s: UpdateState): string {
  switch (s.status) {
    case "disabled": return `Off: ${s.error ?? "updates are off"}`;
    case "idle": return s.notice ? s.notice.charAt(0).toUpperCase() + s.notice.slice(1) : "Not checked yet";
    case "checking": return "Checking…";
    case "downloading": return `Downloading ${s.available ? releaseLabel(s.available) : "update"}${s.progress === null ? "" : ` (${Math.round(s.progress * 100)}%)`}`;
    case "up-to-date": return "Up to date";
    case "ready": {
      const how = s.apply === "reload" ? "loads into this window without restarting the app" : s.apply === "install" ? "click Update to install it and reopen Apollo" : "restart to use it";
      return `${s.available ? releaseLabel(s.available) : "An update"} is ready; ${how}${s.error ? ` (last check failed: ${s.error})` : s.notice ? ` (${s.notice})` : ""}`;
    }
    case "error": return `Check failed: ${s.error ?? "unknown error"}`;
  }
}

function coreText(s: UpdateSnapshot): string {
  const c = s.core!;
  if (c.applying) return `Installing ${c.staged ? releaseLabel(c.staged) : "the update"}…`;
  const failed = c.error ? ` Last try failed: ${c.error}` : "";
  if (c.staged) {
    const wait = c.blockedBy.length ? `; it installs by itself once nothing blocks it (waiting on: ${c.blockedBy.join("; ")})` : "; it installs by itself while every chat is idle";
    return `${releaseLabel(c.staged)} (${c.staged}) is staged${wait}.${failed}`;
  }
  if (c.error) return `Last update failed: ${c.error}`;
  if (s.stale) return "Updated; this page reloads into it when nothing is unsent";
  return "Up to date";
}

/**
 * The release channel's Bay ID sign-in. A build on its own core has no account sign-in (Settings → Account shows none),
 * so the sign-in that gates its updates lives here; the main process checks again after signing in or out.
 */
function ChannelSignIn() {
  const bridge = window.apollo;
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void bridge?.authStatus().then((s) => live && setStatus(s), (e: unknown) => live && setError(errorText(e)));
    return () => { live = false; };
  }, [bridge]);
  if (!bridge) return null;
  const run = async (action: () => Promise<AuthStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await action());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const waiting = busy || !!status?.pending;
  return (
    <>
      <Row label="Bay ID" detail={status?.signedIn ? `Signed in as ${status.name ?? "you"}` : status || error ? "Sign in to get updates" : "Checking…"}>
        {status?.signedIn ? (
          <button type="button" disabled={busy} onClick={() => void run(() => bridge.signOut())}>Sign out</button>
        ) : (
          <button type="button" className="primary" disabled={waiting || (!status && !error)} onClick={() => void run(() => bridge.signIn())}>
            {waiting ? "Waiting for Bay ID…" : "Sign in with Bay ID"}
          </button>
        )}
      </Row>
      {error && <div className="notice error" role="alert">Bay ID: {error}</div>}
    </>
  );
}

/** Settings → Updates: the core's and the app's versions, what is pending, and a manual check. */
export function UpdatesSection() {
  const [flow, snap] = useUpdateFlow();
  const state = useDesktopUpdates();
  const [error, setError] = useState<string | null>(null);
  const bridge = window.apollo?.updates;
  const apply = () => {
    setError(null);
    if (flow) return void flow.click();
    void bridge?.restart().catch((e: unknown) => setError(errorText(e)));
  };
  const core = snap.core && (
    <>
      <Row label="Core version" detail={<Running id={snap.core.current} />} />
      <Row label="Core update" detail={<span role="status">{coreText(snap)}</span>}>
        {(snap.core.staged || (snap.stale && !bridge)) && (
          <button type="button" disabled={snap.core.applying || snap.working} onClick={apply}>{snap.core.applying || snap.working ? "Installing…" : "Restart to update"}</button>
        )}
      </Row>
    </>
  );
  if (!bridge) return core ? <>{core}{snap.error && <div className="notice error" role="alert">{snap.error}</div>}</> : <p className="muted">Updates are managed by the desktop app.</p>;
  if (!state) return <p className="muted">Loading…</p>;
  const busy = state.status === "checking" || state.status === "downloading";
  const check = () => {
    setError(null);
    void bridge.check().catch((e: unknown) => setError(errorText(e)));
  };
  const shown = error ?? snap.error;
  return (
    <>
      {state.source === "channel" ? (
        <p className="muted">
          While you are signed in with Bay ID, the app checks for a signed release shortly after launch and every 6 hours and downloads it in the
          background. Nothing installs until you click Update; Apollo then quits, installs it and reopens.
        </p>
      ) : (
        <p className="muted">
          The core updates itself when every chat is idle. The app checks the core for a matching build when the core changes, on launch and every 30
          minutes; one that only changes its web app loads into this window, anything else waits for a restart.
        </p>
      )}
      {core}
      {state.source === "channel" && <ChannelSignIn />}
      <Row label="App version" detail={state.current === "bundled" ? "The installed copy" : <Running id={state.current} />} />
      <Row label="App update" detail={<span role="status">{statusText(state)}</span>}>
        {state.status === "ready" && !snap.core?.staged && (
          <button type="button" disabled={snap.working} onClick={apply}>{state.apply === "reload" ? "Update now" : state.apply === "install" ? "Update" : "Restart to update"}</button>
        )}
      </Row>
      <Row label="Last check" detail={when(state.lastCheckedAt)}>
        <button type="button" disabled={busy || state.status === "disabled"} onClick={check}>{busy ? "Checking…" : "Check for updates"}</button>
      </Row>
      {shown && <div className="notice error" role="alert">{shown}</div>}
    </>
  );
}
