import { useEffect, useState } from "react";

/**
 * Minimize, maximize/restore and close for the frameless desktop window; nothing outside the desktop app. Each copy
 * follows the window's own maximized state, so the main title bar and the Settings page can both show one.
 */
export function WindowControls() {
  const controls = window.apollo?.windowControls;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!controls) return;
    void controls.isMaximized().then(setMaximized).catch(() => {});
    return controls.onMaximizeChanged(setMaximized);
  }, [controls]);
  if (!controls) return null;
  return (
    <div className="titlebar-controls">
      <button aria-label="Minimize Apollo" title="Minimize" onClick={() => void controls.minimize()}>
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><path d="M1 10h10" /></svg>
      </button>
      <button aria-label={maximized ? "Restore Apollo" : "Maximize Apollo"} title={maximized ? "Restore" : "Maximize"}
        onClick={() => void controls.toggleMaximize().then(setMaximized)}>
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
          {maximized ? <path d="M3 1h8v8H9M1 3h8v8H1z" /> : <rect x="1" y="1" width="10" height="10" />}
        </svg>
      </button>
      <button className="close" aria-label="Close Apollo" title="Close" onClick={() => void controls.close()}>
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><path d="M1 1l10 10M11 1 1 11" /></svg>
      </button>
    </div>
  );
}
