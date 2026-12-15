import { useEffect, useRef, useState, type MouseEvent, type WheelEvent } from "react";
import type { Connection } from "@apollo/protocol";
import { useApp } from "../context";
import { Modal, errorText } from "./common";

interface WindowInfo { id: string; app: string; title: string; width: number; height: number }
interface Lease { token: string; expiresAt: string }
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid window reply");
  return value as Record<string, unknown>;
};
const windowsOf = (value: unknown): WindowInfo[] => {
  const list = record(value).windows;
  if (!Array.isArray(list) || list.length > 100) throw new Error("Invalid window list");
  return list.map((value) => {
    const w = record(value);
    if (typeof w.id !== "string" || typeof w.app !== "string" || typeof w.title !== "string" ||
        typeof w.width !== "number" || typeof w.height !== "number") throw new Error("Invalid window list");
    return { id: w.id, app: w.app, title: w.title, width: w.width, height: w.height };
  });
};
const keys = ["Escape", "Tab", "Enter", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];

export function WindowViewPanel({ connection, onBack }: { connection: Connection; onBack: () => void }) {
  const { call } = useApp();
  const [windows, setWindows] = useState<WindowInfo[] | null>(null);
  const [selected, setSelected] = useState<WindowInfo | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [control, setControl] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const lease = useRef<Lease | null>(null);
  const sequence = useRef(0);
  const sendTail = useRef<Promise<unknown>>(Promise.resolve());
  const active = useRef(true);
  const currentWindow = useRef<string | null>(null);
  currentWindow.current = selected?.id ?? null;
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  const closeLease = () => {
    const old = lease.current;
    lease.current = null;
    setControl(false);
    setConfirm(false);
    if (old) void call("plugin/window-view/control/close", { connectionId: connection.id, token: old.token }).catch(() => {});
  };
  useEffect(() => () => { const old = lease.current; lease.current = null; if (old) void call("plugin/window-view/control/close", { connectionId: connection.id, token: old.token }).catch(() => {}); }, [call, connection.id]);

  const refresh = async () => {
    setBusy(true);
    setError(null);
    try {
      const found = windowsOf(await call("plugin/window-view/windows", { connectionId: connection.id }));
      setWindows(found);
      if (selected && !found.some((w) => w.id === selected.id)) { closeLease(); setSelected(null); setFrame(null); }
    } catch (cause) { setWindows(null); setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); }, [connection.id]);

  useEffect(() => {
    if (!selected) return;
    let live = true;
    setFrame(null);
    const poll = async () => {
      while (live) {
        try {
          const value = record(await call("plugin/window-view/snapshot", { connectionId: connection.id, windowId: selected.id, maxWidth: 1280 }));
          if (value.mimeType !== "image/jpeg" || typeof value.dataBase64 !== "string" || value.dataBase64.length > 1_400_000)
            throw new Error("Invalid window image");
          if (live) { setFrame(`data:image/jpeg;base64,${value.dataBase64}`); setError(null); }
          if (lease.current && Date.now() >= Date.parse(lease.current.expiresAt)) {
            lease.current = null;
            if (live) setControl(false);
          }
        } catch (cause) {
          if (live) { setError(errorText(cause)); setFrame(null); closeLease(); }
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    void poll();
    return () => { live = false; };
  }, [call, connection.id, selected?.id]);

  const choose = (window: WindowInfo) => {
    closeLease();
    setSelected(window);
    setError(null);
  };
  const enable = async () => {
    if (!selected || !frame) return;
    const id = selected.id;
    setBusy(true);
    setError(null);
    try {
      const result = record(await call("plugin/window-view/control/open", { connectionId: connection.id, windowId: id }));
      if (typeof result.token !== "string" || typeof result.expiresAt !== "string") throw new Error("Invalid control lease");
      const next: Lease = { token: result.token, expiresAt: result.expiresAt };
      if (!active.current || currentWindow.current !== id) {
        void call("plugin/window-view/control/close", { connectionId: connection.id, token: next.token }).catch(() => {});
        return;
      }
      lease.current = next;
      sequence.current = 0;
      setControl(true);
      setConfirm(false);
    } catch (cause) { setError(errorText(cause)); }
    finally { if (active.current) setBusy(false); }
  };
  const send = (event: Record<string, unknown>) => {
    const current = lease.current;
    if (!current || Date.now() >= Date.parse(current.expiresAt)) { closeLease(); return; }
    const seq = ++sequence.current;
    sendTail.current = sendTail.current.then(() => lease.current?.token === current.token
      ? call("plugin/window-view/control/input", { connectionId: connection.id, token: current.token, seq, event }) : undefined)
      .catch((cause: unknown) => {
      if (active.current) { closeLease(); setError(`Control stopped; outcome may be unknown. Inspect the image before trying again. ${errorText(cause)}`); }
    });
  };
  const point = (e: MouseEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) };
  };

  return <Modal title={`${connection.name} · App windows`} onClose={onBack}>
    <div className="window-view">
      <div className="actions"><button onClick={() => void refresh()} disabled={busy}>Refresh windows</button><button onClick={onBack}>Back to connections</button></div>
      {error && <div className="error" role="alert">{error}</div>}
      {!windows && !error && <p role="status">Finding available windows…</p>}
      {windows?.length === 0 && <p className="muted">No app windows available on this connection.</p>}
      {windows && <ul className="window-list">{windows.map((window) => <li key={window.id}>
        <button aria-pressed={selected?.id === window.id} onClick={() => choose(window)}>
          <strong>{window.app}</strong><span>{window.title}</span><small>{window.width} × {window.height}</small>
        </button>
      </li>)}</ul>}
      {selected && <section className="window-selected" aria-label={`Selected app window: ${selected.title}`}>
        {frame ? <img src={frame} alt={`Selected ${selected.app} window: ${selected.title}`} draggable={false}
          onClick={(e) => control && send({ type: "click", ...point(e), button: "left" })}
          onContextMenu={(e) => { if (control) { e.preventDefault(); send({ type: "click", ...point(e), button: "right" }); } }}
          onWheel={(e) => { if (control && e.deltaY !== 0) { e.preventDefault(); send({ type: "scroll", ...point(e), deltaY: e.deltaY > 0 ? 3 : -3 }); } }} />
          : <p role="status" className="muted">Waiting for the selected window…</p>}
        {frame && !control && !confirm && <button onClick={() => setConfirm(true)}>Enable control…</button>}
        {confirm && <div className="window-consent">
          <p>Clicks, keys and text will reach only this selected app window. Control stops after 60 seconds; no other window or display is captured.</p>
          <button className="primary" onClick={() => void enable()} disabled={busy}>Enable for 60 seconds</button>
          <button onClick={() => setConfirm(false)}>Cancel</button>
        </div>}
        {control && <div className="window-controls">
          <div className="actions"><button onClick={closeLease}>Stop control</button><button onClick={() => send({ type: "scroll", x: 0.5, y: 0.5, deltaY: -3 })}>Scroll up</button><button onClick={() => send({ type: "scroll", x: 0.5, y: 0.5, deltaY: 3 })}>Scroll down</button></div>
          <div className="window-text"><input aria-label="Text to send to selected window" value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} /><button disabled={!text || [...text].length > 1000} onClick={() => { send({ type: "text", text }); setText(""); }}>Send text</button></div>
          <details><summary>Keys</summary><div className="window-keys">{keys.map((key) => <button key={key} onClick={() => send({ type: "key", key })}>{key.replace("Arrow", "")}</button>)}</div></details>
        </div>}
      </section>}
    </div>
  </Modal>;
}
