import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PluginSummary, ProviderAuthState } from "@apollo/protocol";
import { RpcError, type ConnState } from "../client/rpc";
import { useApp } from "../context";
import { StatusDot, errorText } from "./common";
import { PHASE, authState } from "./providerAuth";
import { PROVIDER_LOGOS } from "./providerLogos";
import { FlowPanel, POLL_MS, failure, readable, signedIn, type FlowSpec } from "./providerFlow";

type Method = "status" | "start" | "code" | "cancel";
/** The only hosts a Claude Design sign-in link may open. */
const HOSTS = ["claude.ai", "claude.com", "platform.claude.com"];
const DESIGN_REVOKE_URL = "https://claude.ai/design/settings";
const CLAUDE_SETTINGS_URL = "https://claude.ai/settings";
/** The standalone Claude Design site and its MCP connection close on December 14, 2026; its notice shows through that day, local time. */
const STANDALONE_ENDS = new Date(2026, 11, 15).getTime();
export const standaloneOpen = (now = Date.now()) => now < STANDALONE_ENDS;
/** What the provider search matches this card against. */
export const CLAUDE_DESIGN_SEARCH = "Claude Design & artifacts · Claude subscription · design tool";

const SPEC: FlowSpec = { id: "claude-design-chats", name: "Claude Design for Claude chats", site: "Claude", hosts: HOSTS };
const PLUGIN = "claude-agent";

/** One card for Claude Design and artifacts: Claude chats use Claude Code's own design sign-in; other models need none. */
export function ClaudeDesignCard({ plugins, connState }: { plugins: PluginSummary[] | null; connState: ConnState }) {
  return (
    <section className="provider-card claude-design" aria-labelledby="provider-claude-design">
      <header className="provider-head">
        <div className="provider-title">
          <span className="provider-logo" aria-hidden="true" dangerouslySetInnerHTML={{ __html: PROVIDER_LOGOS.claude! }} />
          <div className="provider-name"><h4 id="provider-claude-design">Claude Design &amp; artifacts</h4><small>Claude subscription</small></div>
        </div>
      </header>
      <p className="provider-note">Claude chats use Claude Code’s own Claude Design and artifacts sign-in. Other models reach artifacts through Apollo’s artifact tool, not this sign-in.</p>
      <div className="design-rows">
        <DesignRow loaded={plugins !== null} plugin={plugins?.find((p) => p.id === PLUGIN) ?? null} connState={connState} />
      </div>
      {standaloneOpen() && <p className="provider-note design-closing">The standalone Claude Design site and its connection close on December 14, 2026.</p>}
    </section>
  );
}

/** The Claude chats sign-in's state from its own RPC alone, with the same sign-in steps as the provider cards. */
function DesignRow({ loaded, plugin, connState }: {
  /** The core's plugin list has arrived, so `plugin` says whether it runs. */
  loaded: boolean;
  plugin: PluginSummary | null;
  connState: ConnState;
}) {
  const { call } = useApp();
  const [auth, setAuth] = useState<ProviderAuthState | null>(null);
  const [missing, setMissing] = useState<"inactive" | "outdated" | null>(null);
  const [busy, setBusy] = useState<Method | null>(null);
  const [failed, setFailed] = useState<{ text: string; retry: (() => void) | null } | null>(null);
  const [code, setCode] = useState("");
  const [started, setStarted] = useState(false);
  // Only the latest request's answer counts; unmounting outdates them all.
  const latest = useRef(0);
  useEffect(() => () => { latest.current++; }, []);

  const request = async (method: Method, params: Record<string, string>, shown: boolean, retry: (() => void) | null): Promise<ProviderAuthState | null> => {
    const mine = ++latest.current;
    if (shown) setBusy(method);
    try {
      const next = authState(await call(`plugin/${PLUGIN}/design/${method}`, params));
      if (mine !== latest.current) return null;
      setAuth(next);
      setMissing(null);
      setFailed(null);
      if (next.phase !== "pending") setCode("");
      return next;
    } catch (e) {
      if (mine !== latest.current) return null;
      const outdated = errorText(e).startsWith("unknown rpc: design/");
      if (outdated || (e instanceof RpcError && e.rpcCode === "plugin_unavailable")) {
        setAuth(null);
        setMissing(outdated ? "outdated" : "inactive");
        setFailed(null);
      } else setFailed({ text: failure(e), retry });
      return null;
    } finally {
      if (mine === latest.current) setBusy(null);
    }
  };
  const check = () => void request("status", {}, true, check);
  const poll = () => void request("status", {}, false, check);
  const start = () => { setStarted(true); void request("start", {}, true, start); };
  const cancel = (id: string) => void request("cancel", { id }, true, () => cancel(id));
  const restart = async (id: string) => {
    const next = await request("cancel", { id }, true, null);
    if (next && next.phase !== "pending") start();
  };
  // The field empties at once: the code never stays on screen after it is sent.
  const submit = (id: string) => {
    const value = code.trim();
    setCode("");
    if (value) void request("code", { id, code: value }, true, check);
  };

  // Read on open, on reconnect and whenever its plugin changes state; a plugin the core reports missing or stopped is not asked.
  const active = plugin?.state === "active";
  useEffect(() => {
    if (loaded && !active) {
      latest.current++;
      setAuth(null);
      setMissing("inactive");
      setFailed(null);
      setBusy(null);
    } else if (loaded && connState === "open") poll();
  }, [connState, plugin?.state, loaded]);
  // A pending sign-in on screen is polled one request at a time, never while hidden or after it expires.
  useEffect(() => {
    if (auth?.phase !== "pending" || busy || failed || (auth.flow && Date.now() >= auth.flow.expiresAt)) return;
    let timer: number | undefined;
    const schedule = (ms: number) => { window.clearTimeout(timer); timer = document.hidden ? undefined : window.setTimeout(poll, ms); };
    const onVisibility = () => schedule(0);
    schedule(POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisibility); };
  }, [auth, busy, failed]);

  const phase = auth?.phase ?? null;
  const flow = phase === "pending" ? (auth?.flow ?? null) : null;
  const message = readable(auth?.message);
  const isSignedIn = signedIn(auth);
  const unusable = isSignedIn && phase === "error";
  const accountLabel = isSignedIn ? auth?.account?.label : null;
  const [state, label, dot] = missing
    ? ["missing", "Unavailable", "unknown"]
    : unusable ? ["error", "Can't use this sign-in", "pending"]
    : phase ? [phase, PHASE[phase].label, PHASE[phase].dot]
    : failed ? ["failed", "Not checked", "error"]
    : connState === "open" ? ["checking", "Checking…", "connecting"]
    : ["waiting", connState === "unauthorized" ? "Not checked" : "Waiting for Apollo…", "unknown"];
  const checkButton = <button type="button" disabled={!!busy} onClick={check}>{busy === "status" ? "Checking…" : "Check again"}</button>;
  const signInButton = (text: string) => <button type="button" disabled={!!busy} onClick={start}>{busy === "start" ? "Starting…" : text}</button>;
  const link = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer noopener">{text}</a>;
  let note: ReactNode = null;
  let action: ReactNode = null;
  if (missing) {
    const why = readable(plugin?.error);
    note = missing === "outdated" ? "The Claude plugin on this Apollo host is too old for Claude Design. Update Apollo on that computer."
      : plugin?.state === "disabled" ? "The Claude plugin is turned off on this Apollo host. Turn it on under Advanced → Plugins."
      : plugin?.state === "error" ? `The Claude plugin did not start on this Apollo host${why ? `: ${why}` : "."}`
      : plugin ? "The Claude plugin is not running on this Apollo host right now."
      : "The Claude plugin is not installed on this Apollo host. Update Apollo on that computer to add it.";
    action = checkButton;
  } else if (unusable) {
    if (!message) note = "Apollo can't use this Claude Design sign-in.";
    action = signInButton("Sign in again");
  } else if (phase === "signed_out" || phase === "needs_reauth" || phase === "error") {
    note = phase === "needs_reauth" ? "Claude Design no longer accepts this sign-in. Sign in again to keep using it."
      : phase === "error" ? "Claude Design sign-in did not finish." : null;
    action = signInButton(phase === "signed_out" ? "Sign in" : "Reconnect");
  } else if (phase === "unavailable") {
    note = "Claude Design sign-in isn't available on this Apollo host.";
    action = checkButton;
  } else if (phase === "connected") {
    note = standaloneOpen()
      ? <>To revoke this access, use {link(DESIGN_REVOKE_URL, "claude.ai/design/settings")} until December 14, 2026, then {link(CLAUDE_SETTINGS_URL, "Claude’s settings")}.</>
      : <>To revoke this access, use {link(CLAUDE_SETTINGS_URL, "Claude’s settings")}.</>;
  } else if (phase === "pending" && !flow) {
    note = "Starting sign-in…";
  }
  const id = `${SPEC.id}-title`;
  return (
    <div className="design-row" role="group" data-phase={state} aria-labelledby={id} aria-busy={state === "checking" || !!busy}>
      <div className="design-row-head">
        <div className="design-row-name">
          <strong id={id}>Claude chats</strong>
          <small role="status"><StatusDot status={dot} /> {label}{accountLabel ? ` · ${accountLabel}` : ""}</small>
        </div>
        {action && <div className="provider-actions">{action}</div>}
      </div>
      {note && <p className="provider-note">{note}</p>}
      {message && <p className="provider-message" role="status">{message}</p>}
      {flow && <FlowPanel key={flow.id} p={SPEC} flow={flow} busy={busy} code={code} focus={started} onCode={setCode} onSubmit={submit} onCancel={cancel} onRestart={(flowId) => void restart(flowId)} />}
      {failed && (
        <div className="notice error" role="alert">
          {failed.text}{" "}
          {failed.retry && <button type="button" disabled={!!busy} onClick={failed.retry}>Retry</button>}
        </div>
      )}
    </div>
  );
}
