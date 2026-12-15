import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

/**
 * A small popover menu on a trigger button: opens above or below it, closes on Escape, an outside click or a choice,
 * and walks its items with the arrow keys. Items are `role="menuitem"`, `menuitemradio` or `menuitemcheckbox` buttons.
 */
export function DeskMenu({ label, trigger, triggerClass = "", triggerTitle, triggerLabel, children, placement = "up", align = "end", width, disabled = false, onContextMenu }: {
  /** The menu's accessible name. */
  label: string;
  trigger: ReactNode;
  triggerClass?: string;
  triggerTitle?: string;
  /** The trigger's accessible name when its content is not enough. */
  triggerLabel?: string;
  /** Rendered while open; `close` returns focus to the trigger. */
  children: (close: () => void) => ReactNode;
  placement?: "up" | "down";
  align?: "start" | "end";
  width?: number;
  disabled?: boolean;
  onContextMenu?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const first = root.current?.querySelector<HTMLElement>('[role="menu"] [aria-checked="true"], [role="menu"] [role^="menuitem"]:not(:disabled)');
    first?.focus();
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => { setOpen(false); button.current?.focus(); };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    // Escape closes the menu, never the run behind it.
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return close(); }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]:not(:disabled)') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <div className="dk-menu-root" ref={root} onKeyDown={open ? keys : undefined}>
      <button ref={button} type="button" className={triggerClass} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={triggerLabel} title={triggerTitle} disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        onContextMenu={onContextMenu ? (e) => { e.preventDefault(); onContextMenu(); } : undefined}>
        {trigger}
      </button>
      {open && (
        <div id={id} className={`dk-menu dk-menu-${placement} dk-menu-${align}`} role="menu" aria-label={label} style={width ? { width } : undefined}>
          {children(close)}
        </div>
      )}
    </div>
  );
}

/** One menu row: a check column, the label, an optional right side, and a description line under it. */
export function MenuItem({ role = "menuitem", checked, label, detail, right, icon, onSelect, disabled, title, className = "" }: {
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  label: ReactNode;
  detail?: ReactNode;
  right?: ReactNode;
  icon?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  return (
    <button type="button" role={role} aria-checked={role === "menuitem" ? undefined : !!checked} className={`dk-mi ${className}`} disabled={disabled} title={title} onClick={onSelect}>
      <span className="dk-mi-ck" aria-hidden="true">{icon ?? (checked ? <svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg> : null)}</span>
      <span className="dk-mi-l">{label}</span>
      {right !== undefined ? <span className="dk-mi-r">{right}</span> : <span />}
      {detail && <span className="dk-mi-d">{detail}</span>}
    </button>
  );
}
