import { useEffect, useState } from "react";
import type { Connection } from "@apollo/protocol";
import { useApp } from "../context";
import { Modal, errorText } from "./common";

interface Status {
  os: string;
  uptime: string;
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  services: { name: string; running: boolean }[];
  ollama: { name: string; sizeBytes: number | null; expiresAt: string | null }[];
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid host status");
  return value as Record<string, unknown>;
};
const bytes = (n: number | null) => n === null ? "Unavailable" : new Intl.NumberFormat(undefined, {
  style: "unit", unit: "gigabyte", maximumFractionDigits: 1,
}).format(n / 1_000_000_000);

function parse(value: unknown): Status {
  const v = record(value);
  if (typeof v.os !== "string" || typeof v.uptime !== "string" || !Array.isArray(v.services) || !Array.isArray(v.ollama))
    throw new Error("Invalid host status");
  const number = (field: unknown) => typeof field === "number" && Number.isFinite(field) && field >= 0 ? field : null;
  return {
    os: v.os, uptime: v.uptime,
    memoryTotalBytes: number(v.memoryTotalBytes), memoryAvailableBytes: number(v.memoryAvailableBytes),
    diskTotalBytes: number(v.diskTotalBytes), diskFreeBytes: number(v.diskFreeBytes),
    services: v.services.slice(0, 60).map((entry) => {
      const item = record(entry);
      if (typeof item.name !== "string" || typeof item.running !== "boolean") throw new Error("Invalid host service");
      return { name: item.name, running: item.running };
    }),
    ollama: v.ollama.slice(0, 32).map((entry) => {
      const item = record(entry);
      if (typeof item.name !== "string") throw new Error("Invalid loaded model");
      return { name: item.name, sizeBytes: number(item.sizeBytes), expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null };
    }),
  };
}

export function HostStatusPanel({ connection, onBack }: { connection: Connection; onBack: () => void }) {
  const { call } = useApp();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, retry] = useState(0);
  useEffect(() => {
    let active = true;
    const load = () => void call("plugin/host-status/read", { connectionId: connection.id })
      .then((value) => { if (active) { setStatus(parse(value)); setError(null); } })
      .catch((cause: unknown) => { if (active) { setStatus(null); setError(errorText(cause)); } });
    load();
    const timer = setInterval(load, 30_000);
    return () => { active = false; clearInterval(timer); };
  }, [call, connection.id, revision]);

  return <Modal title={`${connection.name} · Status`} onClose={onBack}>
    <div className="host-status">
      <div className="actions"><button onClick={() => retry((n) => n + 1)}>Refresh</button><button onClick={onBack}>Back to connections</button></div>
      {error && <div className="error" role="alert">{error}</div>}
      {!status && !error && <p role="status">Checking host…</p>}
      {status && <>
        <div className="host-metrics">
          <div><small>System</small><strong>{status.os}</strong></div>
          <div><small>Uptime</small><strong>{status.uptime}</strong></div>
          <div><small>Memory</small><strong>{status.memoryAvailableBytes === null ? "Unavailable" : `${bytes(status.memoryAvailableBytes)} free / ${bytes(status.memoryTotalBytes)}`}</strong></div>
          <div><small>Disk</small><strong>{status.diskFreeBytes === null ? "Unavailable" : `${bytes(status.diskFreeBytes)} free / ${bytes(status.diskTotalBytes)}`}</strong></div>
        </div>
        <details><summary>Loaded models ({status.ollama.length})</summary>
          {status.ollama.length ? <ul>{status.ollama.map((m) => <li key={m.name}>{m.name} · {bytes(m.sizeBytes)}</li>)}</ul> : <p className="muted">No models loaded.</p>}
        </details>
        <details><summary>Services ({status.services.length})</summary>
          <ul>{status.services.map((s) => <li key={s.name}><span className={s.running ? "status-ok" : "status-off"}>●</span> {s.name}</li>)}</ul>
        </details>
      </>}
    </div>
  </Modal>;
}
