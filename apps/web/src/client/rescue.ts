/**
 * Where the Apollo rescue page lives for a given core URL. The rescue service (infra/apollo/rescue) is a separate
 * process on the core's Mac that keeps answering while the core is frozen or down; Tailscale Serve publishes it on
 * the core's own host at RESCUE_PORT. The iPhone app uses the same rule (apps/ios/Apollo/Client/CoreOutage.swift, `RescueLink`).
 */
export const RESCUE_PORT = 8444;
/** Its loopback port, for a core reached at ws://127.0.0.1 on the Mac itself. */
export const RESCUE_LOCAL_PORT = 7346;

export function rescueUrlFor(coreUrl: string | null | undefined): string | null {
  if (!coreUrl) return null;
  let u: URL;
  try {
    u = new URL(coreUrl);
  } catch {
    return null;
  }
  if (u.protocol === "wss:" || u.protocol === "https:") return `https://${u.hostname}:${RESCUE_PORT}/`;
  if ((u.protocol === "ws:" || u.protocol === "http:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return `http://127.0.0.1:${RESCUE_LOCAL_PORT}/`;
  return null;
}

/** Shown once the core has not answered for this long. */
export const UNRESPONSIVE_AFTER_MS = 10_000;

/** "42 s", "3 min", "1 h 5 min". */
export function silentFor(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
