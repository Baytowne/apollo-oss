import { useState } from "react";

export interface Command {
  label: string;
  /** Pinned chats lead an empty search, in their saved order. */
  pinOrder?: number;
  run: () => void;
}

export function Palette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const q = query.trim().toLowerCase();
  const shown = commands.filter((c) => c.label.toLowerCase().includes(q))
    .sort((a, b) => q || a.pinOrder === b.pinOrder ? 0 : (a.pinOrder ?? Infinity) - (b.pinOrder ?? Infinity)).slice(0, 50);
  const pick = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  return (
    <div className="overlay top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          autoFocus
          placeholder="Type a command or session…"
          aria-label="Command"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") setSel(Math.min(sel + 1, shown.length - 1));
            else if (e.key === "ArrowUp") setSel(Math.max(sel - 1, 0));
            else if (e.key === "Enter") pick(shown[sel]);
            else return;
            e.preventDefault();
          }}
        />
        <ul role="listbox">
          {shown.map((c, i) => (
            <li key={i} role="option" aria-selected={i === sel}>
              <button className={i === sel ? "sel" : ""} onMouseEnter={() => setSel(i)} onClick={() => pick(c)}>
                {c.label}
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="muted pad">No matches.</li>}
        </ul>
      </div>
    </div>
  );
}
