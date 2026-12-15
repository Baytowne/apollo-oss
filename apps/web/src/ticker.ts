import { useState, useSyncExternalStore } from "react";

// One shared 1 Hz clock for every relative time / countdown on screen.
let now = Date.now();
let interval: number | undefined;
const listeners = new Set<() => void>();

function subscribe(l: () => void): () => void {
  listeners.add(l);
  if (listeners.size === 1) {
    now = Date.now();
    interval = window.setInterval(() => {
      now = Date.now();
      for (const fn of listeners) fn();
    }, 1000);
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) window.clearInterval(interval);
  };
}

export function useNow(): number {
  // While the ticker is idle nothing refreshes `now`, so a consumer's first render would read a clock as stale as the
  // last tick (minutes, after a quiet spell): read it fresh once, before the snapshot, and let subscribing start the ticks.
  useState(() => { if (listeners.size === 0) now = Date.now(); });
  return useSyncExternalStore(subscribe, () => now);
}

export function ago(iso: string, at: number): string {
  const s = Math.max(0, Math.round((at - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}
