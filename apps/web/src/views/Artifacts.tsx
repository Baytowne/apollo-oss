// Apollo artifacts on desktop/web: the transcript card for a published page and the Artifacts viewer (Stage theater
// overlay or docked side pane), with a header switcher, version picker, and Fit / Desktop 1280 / Mobile 390 viewport
// scaling. The page runs in `<iframe sandbox="allow-scripts">` loading artifact-frame.html: an opaque origin with no
// access to Apollo's page, storage or sign-in, under a policy that allows its own inline code and nothing else (no
// network). Viewing is not saving: nothing is written to this device.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArtifactSummary, ArtifactVersion, ThreadId, ToolCallItem } from "@apollo/protocol";
import { useApp } from "../context";
import { useStore, type Store } from "../client/store";
import type { Call } from "../client/rpc";
import { fmtSize } from "./attachments";
import { Icon, errorText } from "./common";
import { openArtifact, type ArtifactRef } from "./artifactLinks";
import "./artifacts.css";

/** What a completed `artifact` publish call returned (its JSON output); null for any other call. */
export function publishedArtifact(item: ToolCallItem): { id: string; title: string; version: number; external: string[] } | null {
  if (item.name !== "artifact" || item.status !== "completed" || !item.output) return null;
  const input = item.input as { action?: unknown } | null;
  if (!input || input.action !== "publish") return null;
  try {
    const o = JSON.parse(item.output) as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.title !== "string" || typeof o.version !== "number" || !Number.isSafeInteger(o.version)) return null;
    const external = Array.isArray(o.external) ? o.external.filter((u): u is string => typeof u === "string") : [];
    return { id: o.id, title: o.title, version: o.version, external };
  } catch {
    return null;
  }
}

/** "Published <title> v2": opens the viewer on that version. */
export function ArtifactCard({ item }: { item: ToolCallItem }) {
  const a = publishedArtifact(item);
  if (!a) return null;
  return (
    <div className="artifact-card">
      <button type="button" className="artifact-card-open" onClick={() => openArtifact({ id: a.id, version: a.version })} title="Open artifact">
        <Icon name="file" />
        <span className="artifact-card-text">Published <strong>{a.title}</strong> v{a.version}</span>
        <span className="artifact-card-action">Open</span>
      </button>
      {a.external.length > 0 && <small className="artifact-card-warn">References {a.external.length} external URL{a.external.length === 1 ? "" : "s"} that will not load</small>}
    </div>
  );
}

/**
 * This chat's artifacts, read again whenever one is published here. Null: not read yet. A core without artifacts reads
 * as none. Takes `call` and `store` itself, since App (which provides AppContext) uses it.
 */
export function useArtifacts(call: Call, store: Store, threadId: ThreadId | null): ArtifactSummary[] | null {
  const published = useStore(store, (s) => (threadId ? s.artifacts[threadId] ?? 0 : 0));
  const conn = useStore(store, (s) => s.connState);
  const [read, setRead] = useState<{ threadId: ThreadId; list: ArtifactSummary[] } | null>(null);
  useEffect(() => {
    if (!threadId || conn !== "open") return;
    let live = true;
    call("artifact/list", { threadId }).then(
      (r) => { if (live) setRead({ threadId, list: r.artifacts ?? [] }); },
      // An older core answers `unknown rpc`: no artifacts, so no button.
      () => { if (live) setRead({ threadId, list: [] }); },
    );
    return () => { live = false; };
  }, [call, threadId, published, conn]);
  return read && read.threadId === threadId ? read.list : null;
}

const when = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** One page in its sandbox. A fresh frame per version, so nothing carries over between pages. */
export function ArtifactFrame({ html, title, onBlocked, onError }: { html: string; title: string; onBlocked?: (url: string) => void; onError?: (message: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // A layout effect, so the listener is there before the frame can say it is ready; the page is also sent on the
  // frame's load, which the host page ignores once it has one. Either way it arrives exactly once.
  useLayoutEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win || !e.data || typeof e.data !== "object") return;
      const d = e.data as Record<string, unknown>;
      if (d.artifactReady === true) win.postMessage({ artifact: html }, "*");
      else if (typeof d.artifactBlocked === "string") onBlocked?.(d.artifactBlocked.slice(0, 300));
      else if (typeof d.artifactError === "string") onError?.(d.artifactError.slice(0, 300));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html, onBlocked, onError]);
  return <iframe ref={frame} className="artifact-frame" title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" src={`${import.meta.env.BASE_URL}artifact-frame.html`}
    onLoad={() => frame.current?.contentWindow?.postMessage({ artifact: html }, "*")} />;
}

type Loaded = { artifact: ArtifactVersion; versions: ArtifactVersion[]; html: string };

export type ArtifactsLayout = "stage" | "dock";
export type ArtifactViewport = "fit" | "desktop" | "mobile";

export const ARTIFACTS_MIN = 360;
export const ARTIFACTS_MAX = 2400;
export const ARTIFACTS_DEFAULT = 640;
/** The docked Artifacts pane's width in localStorage. */
export const ARTIFACTS_WIDTH_KEY = "apollo.artifactsWidth";
/** Whether Artifacts opens as a wide Theater Stage overlay ("stage") or docked side pane ("dock"). */
export const ARTIFACTS_LAYOUT_KEY = "apollo.artifactsLayout";
const ARTIFACTS_STEP = 32;
const DESKTOP_W = 1280;
const MOBILE_W = 390;

export function clampArtifacts(w: number): number {
  return Number.isFinite(w) ? Math.round(Math.min(ARTIFACTS_MAX, Math.max(ARTIFACTS_MIN, w))) : ARTIFACTS_DEFAULT;
}

/**
 * The Artifacts pane's left edge: drag left to widen, ArrowLeft/Right ±32px, double-click resets. Each change starts
 * from the width the pane is drawn at, since CSS caps it to leave the chat room, so dragging back never feels dead.
 */
export function ArtifactsHandle({ width, onResize }: { width: number; onResize: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const drawn = (el: HTMLElement) => Math.round(el.parentElement?.getBoundingClientRect().width || width);
  const end = () => {
    drag.current = null;
    setDragging(false);
  };
  return (
    <div
      className={`artifacts-handle ${dragging ? "dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize artifacts"
      aria-valuemin={ARTIFACTS_MIN}
      aria-valuemax={ARTIFACTS_MAX}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { x: e.clientX, w: drawn(e.currentTarget) };
        setDragging(true);
      }}
      onPointerMove={(e) => drag.current && onResize(clampArtifacts(drag.current.w - (e.clientX - drag.current.x)))}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onResize(ARTIFACTS_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.key === "ArrowLeft" ? ARTIFACTS_STEP : e.key === "ArrowRight" ? -ARTIFACTS_STEP : 0;
        if (!step) return;
        e.preventDefault();
        onResize(clampArtifacts(drawn(e.currentTarget) + step));
      }}
    />
  );
}

/**
 * Hosts the sandboxed artifact iframe inside a responsive viewport box. In `desktop` mode, renders at 1280px and
 * cleanly CSS-scales down to fit narrower docked panes so wide desktop layouts never collapse on top of themselves.
 */
function ArtifactCanvas({
  frameKey,
  html,
  title,
  viewport,
  onBlocked,
  onError,
}: {
  frameKey: string;
  html: string;
  title: string;
  viewport: ArtifactViewport;
  onBlocked: (url: string) => void;
  onError: (msg: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [hostWidth, setHostWidth] = useState(0);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => setHostWidth(Math.round(el.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const scale = viewport === "desktop" && hostWidth > 0 ? Math.min(1, hostWidth / DESKTOP_W) : 1;
  const scaled = viewport === "desktop" && scale < 0.995;

  return (
    <div ref={hostRef} className={`artifact-canvas viewport-${viewport}`} data-viewport={viewport}>
      {viewport === "fit" ? (
        <ArtifactFrame key={frameKey} html={html} title={title} onBlocked={onBlocked} onError={onError} />
      ) : viewport === "mobile" ? (
        <div className="artifact-device-mobile" style={{ width: `${MOBILE_W}px` }}>
          <ArtifactFrame key={frameKey} html={html} title={title} onBlocked={onBlocked} onError={onError} />
        </div>
      ) : (
        <div
          className="artifact-device-desktop"
          style={scaled ? { width: `${Math.round(DESKTOP_W * scale)}px` } : { width: `min(${DESKTOP_W}px, 100%)` }}
        >
          <div
            className="artifact-desktop-inner"
            style={scaled ? { width: `${DESKTOP_W}px`, height: `${100 / scale}%`, transform: `scale(${scale})` } : undefined}
          >
            <ArtifactFrame key={frameKey} html={html} title={title} onBlocked={onBlocked} onError={onError} />
          </div>
          {scaled && (
            <span className="artifact-scale-badge" aria-label={`Scaled to ${Math.round(scale * 100)}%`}>
              {DESKTOP_W}px · {Math.round(scale * 100)}%
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The chat's artifacts viewer: pick one from the compact header switcher, pick a version, choose Fit / Desktop 1280 /
 * Mobile 390, and toggle between Theater Stage and Docked side pane. `open` is what a card or link asked for; without
 * one the most recently published artifact shows.
 */
export function ArtifactsPane({
  list,
  open,
  layout = "dock",
  onLayout,
  onClose,
}: {
  list: ArtifactSummary[] | null;
  open: ArtifactRef | null;
  layout?: ArtifactsLayout;
  onLayout?: (next: ArtifactsLayout) => void;
  onClose?: () => void;
}) {
  const { call } = useApp();
  const [chosen, setChosen] = useState<ArtifactRef | null>(open);
  useEffect(() => setChosen(open), [open]);
  const selected: ArtifactRef | null = chosen ?? (list?.[0] ? { id: list[0].id } : null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<ArtifactViewport>("fit");
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement>(null);

  // Close the switcher popover on outside click or Escape.
  useEffect(() => {
    if (!switcherOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!switcherRef.current?.contains(e.target as Node)) setSwitcherOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setSwitcherOpen(false); }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [switcherOpen]);

  // The newest version moves when one is published; asking again then shows it.
  const newest = list?.find((a) => a.id === selected?.id)?.versions.at(-1)?.version;
  useEffect(() => {
    if (!selected) return;
    let live = true;
    setError(null);
    setBlocked(null);
    setPageError(null);
    call("artifact/get", { id: selected.id, ...(selected.version ? { version: selected.version } : {}) }).then(
      (r) => { if (live) setLoaded(r); },
      (e: unknown) => { if (live) { setLoaded(null); setError(errorText(e)); } },
    );
    return () => { live = false; };
  }, [call, selected?.id, selected?.version, newest]);

  // An artifact opened from another chat's card (an agent's) is listed too.
  const shown = useMemo(() => {
    const all = list ?? [];
    if (!loaded || all.some((a) => a.id === loaded.artifact.id)) return all;
    return [{ id: loaded.artifact.id, threadId: loaded.artifact.threadId, title: loaded.versions.at(-1)!.title, versions: loaded.versions }, ...all];
  }, [list, loaded]);
  const current = loaded && selected && loaded.artifact.id === selected.id ? loaded : null;
  const fileName = current ? current.artifact.path.split(/[\\/]/).pop() : "";

  return (
    <section className={`artifacts layout-${layout}`} aria-label="Artifacts">
      <header className="artifact-bar">
        <div className="artifact-bar-left" ref={switcherRef}>
          {shown.length > 1 ? (
            <button
              type="button"
              className="artifact-switcher"
              aria-expanded={switcherOpen}
              aria-haspopup="listbox"
              title="Switch artifact"
              onClick={() => setSwitcherOpen((v) => !v)}
            >
              <Icon name="file" />
              <strong className="artifact-title">{current?.artifact.title ?? "Artifacts"}</strong>
              <span className="artifact-count">{shown.length}</span>
              <Icon name="chevron-down" />
            </button>
          ) : (
            <div className="artifact-heading">
              <Icon name="file" />
              <strong className="artifact-title">{current?.artifact.title ?? "Artifacts"}</strong>
            </div>
          )}
          {switcherOpen && shown.length > 1 && (
            <ul className="artifact-list" role="listbox" aria-label="This chat's artifacts">
              {shown.map((a) => {
                const last = a.versions.at(-1)!;
                const active = a.id === selected?.id;
                return (
                  <li key={a.id} role="option" aria-selected={active}>
                    <button
                      type="button"
                      aria-current={active ? "true" : undefined}
                      onClick={() => { setChosen({ id: a.id }); setSwitcherOpen(false); }}
                    >
                      <span className="artifact-list-title">{a.title}</span>
                      <small>v{last.version} · {when(last.at)}</small>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="artifact-controls">
          {current && (
            <>
              <label className="artifact-version">
                <span className="sr-only">Version</span>
                <select
                  aria-label="Version"
                  value={current.artifact.version}
                  onChange={(e) => setChosen({ id: current.artifact.id, version: Number(e.target.value) })}
                >
                  {[...current.versions].reverse().map((v) => (
                    <option key={v.version} value={v.version}>v{v.version} · {when(v.at)}</option>
                  ))}
                </select>
              </label>
              <div className="artifact-viewport-seg" role="group" aria-label="Viewport">
                {(["fit", "desktop", "mobile"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={viewport === mode ? "on" : ""}
                    aria-pressed={viewport === mode}
                    title={mode === "fit" ? "Fit viewer width" : mode === "desktop" ? `Desktop (${DESKTOP_W}px, auto-scaled)` : `Mobile (${MOBILE_W}px)`}
                    onClick={() => setViewport(mode)}
                  >
                    {mode === "fit" ? "Fit" : mode === "desktop" ? "1280" : "390"}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`icon-button artifact-info-btn ${infoOpen ? "on" : ""}`}
                aria-label="Artifact details"
                aria-expanded={infoOpen}
                title={`Sandboxed · no network · ${fmtSize(current.artifact.bytes)}`}
                onClick={() => setInfoOpen((v) => !v)}
              >
                <Icon name="info" />
              </button>
            </>
          )}
          {onLayout && (
            <button
              type="button"
              className="icon-button artifact-layout-btn"
              aria-label={layout === "stage" ? "Dock to side" : "Expand to stage"}
              title={layout === "stage" ? "Dock beside chat" : "Expand to wide stage"}
              onClick={() => onLayout(layout === "stage" ? "dock" : "stage")}
            >
              <Icon name={layout === "stage" ? "dock" : "expand"} />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              className="icon-button artifact-close-btn review-close"
              aria-label="Close artifacts"
              title={layout === "stage" ? "Close (Esc)" : "Close artifacts"}
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      </header>

      {list === null && !current && !error && <p className="artifacts-note">Loading…</p>}
      {list !== null && shown.length === 0 && <p className="artifacts-note">No artifacts in this chat yet. An agent publishes one with the artifact tool.</p>}

      {current && (
        <div className="artifact-view">
          {infoOpen && (
            <div className="artifact-meta" role="note">
              <span>Sandboxed · no network</span>
              <span>{fmtSize(current.artifact.bytes)}</span>
              <span title={current.artifact.path}>{fileName}</span>
            </div>
          )}
          {current.artifact.external.length > 0 && (
            <details className="artifact-warning" role="note">
              <summary>This page references {current.artifact.external.length} external URL{current.artifact.external.length === 1 ? "" : "s"}. The viewer has no network, so they do not load.</summary>
              <ul>{current.artifact.external.map((u) => <li key={u}><code>{u}</code></li>)}</ul>
            </details>
          )}
          {blocked && <p className="artifact-warning" role="note">Links do not open from an artifact: <code>{blocked}</code></p>}
          {pageError && <p className="artifact-warning" role="note">Page error: {pageError}</p>}
          <ArtifactCanvas
            frameKey={`${current.artifact.id}:${current.artifact.version}`}
            html={current.html}
            title={current.artifact.title}
            viewport={viewport}
            onBlocked={setBlocked}
            onError={setPageError}
          />
        </div>
      )}
      {error && <p role="alert" className="error">Couldn't open the artifact: {error}</p>}
    </section>
  );
}
