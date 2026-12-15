import { lazy, Suspense, useState } from "react";
import type { Connection, ConnectionKind, ConnectionTestResult } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Modal, StatusDot, errorText } from "./common";
import { Picker } from "./Picker";

const TerminalPanel = lazy(() => import("./TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const HostStatusPanel = lazy(() => import("./HostStatusPanel").then((m) => ({ default: m.HostStatusPanel })));
const WindowViewPanel = lazy(() => import("./WindowViewPanel").then((m) => ({ default: m.WindowViewPanel })));

interface Draft {
  id: string | null;
  kind: ConnectionKind;
  name: string;
  host: string;
  user: string;
  port: string;
  identityFile: string;
  shell: "sh" | "powershell";
}

const EMPTY: Draft = { id: null, kind: "ssh", name: "", host: "", user: "", port: "", identityFile: "", shell: "sh" };

function toDraft(c: Connection): Draft {
  const s = c.settings;
  const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  return { id: c.id, kind: c.kind, name: c.name, host: str(s.host), user: str(s.user), port: str(s.port), identityFile: str(s.identityFile), shell: s.shell === "powershell" ? "powershell" : "sh" };
}

function settingsOf(d: Draft): Record<string, unknown> {
  if (d.kind !== "ssh") return {};
  return {
    host: d.host.trim(),
    user: d.user.trim(),
    ...(d.port.trim() ? { port: Number(d.port) } : {}),
    ...(d.identityFile.trim() ? { identityFile: d.identityFile.trim() } : {}),
    ...(d.shell === "powershell" ? { shell: "powershell" } : {}),
  };
}

export function ConnectionsPanel({ onClose }: { onClose: () => void }) {
  const { call, store } = useApp();
  const connections = useStore(store, (s) => s.connections);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tests, setTests] = useState<Record<string, ConnectionTestResult | "testing">>({});
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<Connection | null>(null);
  const [status, setStatus] = useState<Connection | null>(null);
  const [windows, setWindows] = useState<Connection | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const save = (d: Draft) =>
    run(async () => {
      if (!d.name.trim()) throw new Error("Name is required");
      if (d.kind === "ssh" && (!d.host.trim() || !d.user.trim())) throw new Error("Host and user are required");
      if (d.port.trim() && !/^\d{1,5}$/.test(d.port.trim())) throw new Error("Port must be a number");
      if (d.id) await call("connections/update", { connectionId: d.id, name: d.name.trim(), settings: settingsOf(d) });
      else await call("connections/create", { kind: d.kind, name: d.name.trim(), settings: settingsOf(d) });
      setDraft(null);
    });

  const test = (id: string) =>
    run(async () => {
      setTests((t) => ({ ...t, [id]: "testing" }));
      try {
        const r = await call("connections/test", { connectionId: id });
        setTests((t) => ({ ...t, [id]: r }));
      } catch (e) {
        setTests((t) => ({ ...t, [id]: { ok: false, latencyMs: null, detail: errorText(e) } }));
      }
    });

  const remove = (c: Connection) =>
    run(async () => {
      if (!confirm(`Delete connection "${c.name}"?`)) return;
      await call("connections/delete", { connectionId: c.id });
    });

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  if (terminal) return <Suspense fallback={<Modal title="Terminal" onClose={() => setTerminal(null)}>Opening…</Modal>}><TerminalPanel connection={terminal} onBack={() => setTerminal(null)} /></Suspense>;
  if (status) return <Suspense fallback={<Modal title="Host status" onClose={() => setStatus(null)}>Opening…</Modal>}><HostStatusPanel connection={status} onBack={() => setStatus(null)} /></Suspense>;
  if (windows) return <Suspense fallback={<Modal title="App windows" onClose={() => setWindows(null)}>Opening…</Modal>}><WindowViewPanel connection={windows} onBack={() => setWindows(null)} /></Suspense>;

  return (
    <Modal title="Computers" onClose={onClose}>
      <ul className="conn-list">
        {connections.map((c) => {
          const t = tests[c.id];
          return (
            <li key={c.id}>
              <StatusDot status={c.health} />
              <span className="conn-name">{c.name}</span>
              <span className="muted mono">
                {c.kind}
                {c.kind === "ssh" ? ` ${String(c.settings.user ?? "")}@${String(c.settings.host ?? "")}` : ""}
              </span>
              <span className="right">
                <button onClick={() => void test(c.id)} disabled={t === "testing"}>
                  Test
                </button>
                <button onClick={() => setStatus(c)}>Status</button>
                <button onClick={() => setTerminal(c)}>Terminal</button>
                <button onClick={() => setWindows(c)}>App windows</button>
                <button onClick={() => setDraft(toDraft(c))}>Edit</button>
                <button className="danger" onClick={() => void remove(c)}>
                  Delete
                </button>
              </span>
              {t && t !== "testing" && (
                <div className={`test ${t.ok ? "ok" : "bad"} mono`}>
                  {t.ok ? "ok" : "failed"}
                  {t.latencyMs !== null ? ` · ${t.latencyMs}ms` : ""} · {t.detail}
                </div>
              )}
              {c.lastError && !t && <div className="test bad mono">{c.lastError}</div>}
            </li>
          );
        })}
        {connections.length === 0 && <li className="muted">No connections.</li>}
      </ul>
      {draft ? (
        <div className="form">
          <h3>{draft.id ? "Edit computer" : "New computer"}</h3>
          <label>
            Kind
            <Picker label="Kind" value={draft.kind} disabled={!!draft.id} options={[{ value: "ssh", label: "SSH" }, { value: "local", label: "This computer" }]} onChange={(kind) => set({ kind: kind as ConnectionKind })} />
          </label>
          <label>
            Name
            <input value={draft.name} onChange={(e) => set({ name: e.target.value })} autoFocus />
          </label>
          {draft.kind === "ssh" && (
            <>
              <label>
                Host
                <input value={draft.host} onChange={(e) => set({ host: e.target.value })} />
              </label>
              <label>
                User
                <input value={draft.user} onChange={(e) => set({ user: e.target.value })} />
              </label>
              <label>
                Remote shell
                <Picker label="Remote shell" value={draft.shell} options={[{ value: "sh", label: "POSIX shell" }, { value: "powershell", label: "Windows PowerShell" }]} onChange={(shell) => set({ shell: shell as Draft["shell"] })} />
              </label>
              <label>
                Port
                <input value={draft.port} placeholder="22" inputMode="numeric" onChange={(e) => set({ port: e.target.value })} />
              </label>
              <label>
                Identity file
                <input value={draft.identityFile} placeholder="optional" onChange={(e) => set({ identityFile: e.target.value })} />
              </label>
            </>
          )}
          <div className="actions">
            <button onClick={() => setDraft(null)}>Cancel</button>
            <button className="primary" onClick={() => void save(draft)}>
              Save
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button className="primary" onClick={() => setDraft(EMPTY)}>
            Add computer
          </button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
    </Modal>
  );
}
