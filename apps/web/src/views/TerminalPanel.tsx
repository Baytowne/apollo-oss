import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { Connection } from "@apollo/protocol";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useApp } from "../context";
import { Icon, Modal, errorText } from "./common";

export const TERMINAL_HEIGHT_KEY = "apollo.terminalHeight";
export const TERMINAL_MIN = 150;
export const TERMINAL_MAX = 560;
export const TERMINAL_DEFAULT = 260;

export function clampTerminal(h: number): number {
  if (!Number.isFinite(h)) return TERMINAL_DEFAULT;
  return Math.max(TERMINAL_MIN, Math.min(TERMINAL_MAX, Math.round(h)));
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid terminal reply");
  return value as Record<string, unknown>;
};

export function TerminalSessionView({
  connection,
  cwd,
  restartKey = 0,
  onStatus,
  onError,
}: {
  connection: Connection;
  cwd?: string | null;
  restartKey?: number;
  onStatus?: (status: string) => void;
  onError?: (error: string | null) => void;
}) {
  const { call } = useApp();
  const host = useRef<HTMLDivElement>(null);
  const statusRef = useRef(onStatus);
  const errorRef = useRef(onError);
  statusRef.current = onStatus;
  errorRef.current = onError;

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    statusRef.current?.("Connecting…");
    errorRef.current?.(null);
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({
      fontFamily: css.getPropertyValue("--mono").trim() || "monospace",
      fontSize: 13,
      scrollback: 5000,
      screenReaderMode: true,
      cursorBlink: true,
      theme: {
        background: css.getPropertyValue("--bg-1").trim() || "#141416",
        foreground: css.getPropertyValue("--fg").trim() || "#f2ede6",
        cursor: css.getPropertyValue("--fg").trim() || "#f2ede6",
        selectionBackground: css.getPropertyValue("--bg-4").trim() || "#36363c",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    term.options.disableStdin = true;
    let active = true;
    let token: string | null = null;
    let cursor = 0;
    let sendTail = Promise.resolve();
    const resize = () => {
      try { fit.fit(); } catch { return; }
      if (token) void call("plugin/terminal-sessions/resize", { token, cols: Math.max(20, term.cols), rows: Math.max(5, term.rows) }).catch(() => {});
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(element);
    resize();
    const keys = term.onData((data) => {
      if (!token) return;
      const sessionToken = token;
      sendTail = sendTail.then(() => call("plugin/terminal-sessions/input", { token: sessionToken, data }).then(() => {}))
        .catch((cause: unknown) => { if (active) errorRef.current?.(errorText(cause)); });
    });
    const poll = async () => {
      try {
        const opened = object(await call("plugin/terminal-sessions/open", {
          connectionId: connection.id,
          cols: Math.max(20, term.cols),
          rows: Math.max(5, term.rows),
          ...(cwd ? { cwd } : {}),
        }));
        if (typeof opened.token !== "string") throw new Error("Terminal did not open");
        token = opened.token;
        if (!active) { void call("plugin/terminal-sessions/close", { token }).catch(() => {}); return; }
        while (active) {
          const frame = object(await call("plugin/terminal-sessions/read", { token, after: cursor }));
          if (!Array.isArray(frame.events) || typeof frame.cursor !== "number") throw new Error("Invalid terminal output");
          if (frame.reset === true) term.reset();
          for (const raw of frame.events) {
            const event = object(raw);
            if (typeof event.data !== "string") throw new Error("Invalid terminal output");
            term.write(event.data);
          }
          if (term.options.disableStdin && frame.events.length > 0) {
            term.options.disableStdin = false;
            statusRef.current?.("Connected");
          }
          cursor = frame.cursor;
          if (frame.exited === true) { statusRef.current?.("Session ended"); break; }
          await new Promise((resolve) => setTimeout(resolve, 240));
        }
      } catch (cause) {
        if (active) { statusRef.current?.("Disconnected"); errorRef.current?.(errorText(cause)); }
      }
    };
    void poll();
    return () => {
      active = false;
      observer?.disconnect();
      keys.dispose();
      term.dispose();
      if (token) void call("plugin/terminal-sessions/close", { token }).catch(() => {});
    };
  }, [call, connection.id, connection.name, cwd, restartKey]);

  return <div ref={host} className="terminal-host" role="application" aria-label={`Terminal on ${connection.name}`} />;
}

export function TerminalPanel({ connection, onBack }: { connection: Connection; onBack: () => void }) {
  const [status, setStatus] = useState("Connecting…");
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={`${connection.name} · Terminal`} onClose={onBack}>
      <div className="terminal-panel">
        <div className="muted" role="status">{status}</div>
        {error && <div className="error" role="alert">{error}</div>}
        <TerminalSessionView connection={connection} onStatus={setStatus} onError={setError} />
        <button onClick={onBack}>Back to connections</button>
      </div>
    </Modal>
  );
}

/** Resizable bottom terminal drawer docked under the chat (Ctrl+J). */
export function TerminalDrawer({
  connection,
  cwd,
  height,
  onResize,
  onClose,
}: {
  connection: Connection;
  cwd?: string | null;
  height: number;
  onResize: (height: number) => void;
  onClose: () => void;
}) {
  const [status, setStatus] = useState("Connecting…");
  const [error, setError] = useState<string | null>(null);
  const [restartKey, setRestartKey] = useState(0);
  const drag = useRef<{ y: number; h: number } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag.current = { y: e.clientY, h: height };
    const onMove = (ev: PointerEvent) => {
      if (!drag.current) return;
      onResize(clampTerminal(drag.current.h + (drag.current.y - ev.clientY)));
    };
    const onUp = () => {
      drag.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowUp") { e.preventDefault(); onResize(clampTerminal(height + 24)); }
    else if (e.key === "ArrowDown") { e.preventDefault(); onResize(clampTerminal(height - 24)); }
  };

  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd : null;
  return (
    <section className="terminal-drawer" aria-label="Terminal drawer" style={{ height: `${clampTerminal(height)}px` }}>
      <div
        className="terminal-drawer-handle"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal drawer"
        aria-valuemin={TERMINAL_MIN}
        aria-valuemax={TERMINAL_MAX}
        aria-valuenow={clampTerminal(height)}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onDoubleClick={() => onResize(TERMINAL_DEFAULT)}
        onKeyDown={onKeyDown}
      />
      <header className="terminal-drawer-head">
        <span className="terminal-drawer-title">
          <Icon name="terminal" />
          <strong>{connection.name}</strong>
          {folder && <span className="terminal-drawer-cwd" title={cwd ?? undefined}>{folder}</span>}
          <span className="terminal-drawer-status" role="status">{status}</span>
        </span>
        <span className="terminal-drawer-actions">
          <button type="button" className="icon-button" title="Restart shell" aria-label="Restart terminal" onClick={() => setRestartKey((n) => n + 1)}>
            <Icon name="retry" />
          </button>
          <button type="button" className="icon-button" title="Hide terminal (Ctrl+J)" aria-label="Close terminal" onClick={onClose}>
            <Icon name="close" />
          </button>
        </span>
      </header>
      {error && <div className="terminal-drawer-error error" role="alert">{error}</div>}
      <div className="terminal-drawer-body">
        <TerminalSessionView connection={connection} cwd={cwd} restartKey={restartKey} onStatus={setStatus} onError={setError} />
      </div>
    </section>
  );
}
