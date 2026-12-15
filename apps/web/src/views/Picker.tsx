import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Icon, type IconName } from "./common";

/**
 * `title` is the row's tooltip: a model's raw catalog id behind its readable label. `meta` replaces the plain `detail`
 * line with richer content (local model stats); `detail` still feeds search.
 */
export interface PickerOption { value: string; label: string; detail?: string; title?: string; meta?: ReactNode; extra?: ReactNode; /** Shorter text for the closed trigger. */ short?: string }

/** A heading and its rows in a search across groups (the model sheet's search spans every provider). */
export interface OptionGroup { key: string; label: string; heading: ReactNode; options: PickerOption[] }

const LIMIT = 80;

interface ListProps {
  label: string;
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
  searchable?: boolean;
  disabled?: boolean;
  /** Values listed first, in this order; the rest of `options` stays one "show all" row or a search away. */
  suggested?: string[];
  moreLabel?: string;
  /** Escape inside the list; the owner closes it and restores focus. */
  onEscape?: () => void;
  /** Focus the search field on mount; touch sheets skip it so the keyboard stays down. */
  autoFocus?: boolean;
  /** A typed search lists these groups, each under its heading, instead of filtering `options`. */
  searchAll?: (query: string) => OptionGroup[];
  placeholder?: string;
  /** Tells the owner whether a search is typed (the model sheet hides its provider row meanwhile). */
  onSearching?: (searching: boolean) => void;
}

/** Searchable listbox with suggested-first rows and arrow/enter keys; a Picker's menu, or inline in a sheet. */
export function OptionList({ label, value, options, onChange, searchable = false, disabled = false, suggested, moreLabel = "Show all", onEscape, autoFocus = true, searchAll, placeholder, onSearching }: ListProps) {
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const short = useMemo(
    () => (suggested ? [...new Set(suggested)].flatMap((v) => options.filter((o) => o.value === v)) : options),
    [suggested, options],
  );
  const [active, setActive] = useState(() => Math.max(0, Math.min(LIMIT - 1, short.findIndex((o) => o.value === value))));
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const q = query.trim().toLowerCase();
  const collapsed = !all && !q && short.length < options.length;
  const searchIndex = useMemo(
    () => options.map((o) => `${o.label} ${o.detail ?? ""} ${o.value}`.toLowerCase()),
    [options],
  );
  // Grouped search: groups keep their order and each its best rows first, up to LIMIT rows in all.
  const groups = useMemo(() => (q && searchAll ? clip(searchAll(query)) : null), [q, query, searchAll]);
  const filtered = useMemo(() => {
    if (groups) return groups.flatMap((g) => g.options);
    if (q) {
      const hits: PickerOption[] = [];
      for (let i = 0; i < options.length; i++) {
        if (searchIndex[i]!.includes(q)) {
          hits.push(options[i]!);
          if (hits.length >= LIMIT) break;
        }
      }
      return hits;
    }
    return collapsed ? short : options.slice(0, LIMIT);
  }, [groups, q, options, searchIndex, collapsed, short]);
  // The "show all" row sits after the options and takes the next keyboard index.
  const rows = filtered.length + (collapsed ? 1 : 0);

  // Focus and the active row move inside the menu only: a plain focus() or scrollIntoView() also scrolls every
  // scrollable ancestor, clipped panes included, which once pushed the whole new-session page off screen.
  useEffect(() => { if (searchable && autoFocus) search.current?.focus({ preventScroll: true }); }, [searchable, autoFocus]);
  useEffect(() => {
    const row = list.current?.querySelector(".active");
    if (list.current && row) reveal(list.current, row);
  }, [active, all]);
  const showAll = () => { setAll(true); setActive(0); search.current?.focus({ preventScroll: true }); };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && onEscape) onEscape();
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") setActive((i) => rows ? (i + (e.key === "ArrowDown" ? 1 : -1) + rows) % rows : 0);
    else if (e.key === "Enter" && filtered[active] && !disabled) onChange(filtered[active].value);
    else if (e.key === "Enter" && collapsed && active === filtered.length) showAll();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  function row(option: PickerOption, i: number) {
    return <button key={option.value} type="button" role="option" aria-selected={option.value === value} disabled={disabled} className={i === active ? "active" : ""} title={option.title} onMouseEnter={() => setActive(i)} onClick={() => onChange(option.value)}>
      <span>{option.label}</span>{option.meta ?? (option.detail && <small>{option.detail}</small>)}{option.extra}{option.value === value && <Icon name="check" />}
    </button>;
  }

  return (
    <div className="option-list" onKeyDown={onKeyDown}>
      {searchable && <input ref={search} className="picker-search" aria-label={`Search ${label.toLowerCase()}`} aria-controls={listId} placeholder={placeholder ?? `Search ${label.toLowerCase()}…`} value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); onSearching?.(!!e.target.value.trim()); }} />}
      <div ref={list} id={listId} className={`picker-options${groups ? " picker-grouped" : ""}`} role="listbox" aria-label={label}>
        {groups ? groups.map((g) => {
          const start = filtered.indexOf(g.options[0]!);
          return <div key={g.key} role="group" aria-label={g.label} className="picker-group">
            <div className="picker-group-head" aria-hidden="true">{g.heading}</div>
            {g.options.map((option, n) => row(option, start + n))}
          </div>;
        }) : filtered.map(row)}
        {filtered.length === 0 && <div className="picker-empty">No matches</div>}
        {filtered.length === LIMIT && <div className="picker-empty">Search to narrow the list</div>}
      </div>
      {collapsed && <button type="button" className={`picker-more${active === filtered.length ? " active" : ""}`} onMouseEnter={() => setActive(filtered.length)} onClick={showAll}>
        <span>{moreLabel}</span><small>{options.length}</small><span className="caret" aria-hidden="true" />
      </button>}
    </div>
  );
}

/**
 * Scrolls the list, and nothing around it, just enough to show the row. Boxes are measured on screen, where the
 * menu's opening scale shrinks them, so the distance is scaled back to the list's own pixels.
 */
function reveal(list: HTMLElement, row: Element) {
  const box = list.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const k = list.offsetHeight / box.height || 1;
  if (r.top < box.top) list.scrollTop -= (box.top - r.top) * k;
  else if (r.bottom > box.bottom) {
    const delta = Math.min(r.bottom - box.bottom, r.top - box.top);
    // Start at a whole row rather than leaving a cropped label beneath the search field.
    const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    const first = options.find((option) => option.getBoundingClientRect().top >= box.top + delta - 0.5);
    const clean = first ? first.getBoundingClientRect().top - box.top : delta;
    list.scrollTop += (clean > delta && clean <= r.top - box.top ? clean : delta) * k;
  }
}

const EDGE = 8;
const CLIPS = /auto|scroll|hidden|clip/;

/**
 * Keeps an open popover inside the window and its scrolling panes. It opens on the side its CSS gives it unless only
 * the other side of its anchor (the box it is positioned against) has room, caps its height to that side's room and
 * slides sideways back inside the edges. A popover the CSS does not position absolutely (the phone's fixed bottom
 * sheet) is left alone.
 */
export function useAnchoredPopover(open: boolean, pop: RefObject<HTMLElement | null>, gap = 8) {
  useLayoutEffect(() => {
    const el = pop.current;
    if (!open || !el) return;
    const place = () => {
      const s = el.style;
      s.top = s.bottom = s.maxHeight = s.overflowY = s.translate = "";
      const css = getComputedStyle(el);
      if (css.position !== "absolute") return;
      const block = containingBlock(el);
      const anchor = block.getBoundingClientRect();
      const bounds = visibleBounds(block);
      const r = el.getBoundingClientRect();
      const down = r.top + r.bottom > anchor.top + anchor.bottom;
      const roomDown = bounds.bottom - anchor.bottom - gap - EDGE;
      const roomUp = anchor.top - bounds.top - gap - EDGE;
      const flip = el.offsetHeight > (down ? roomDown : roomUp) && (down ? roomUp : roomDown) > (down ? roomDown : roomUp);
      const below = flip ? !down : down;
      if (flip) {
        s.top = below ? `calc(100% + ${gap}px)` : "auto";
        s.bottom = below ? "auto" : `calc(100% + ${gap}px)`;
      }
      const cap = Math.max(0, Math.min(below ? roomDown : roomUp, parseFloat(css.maxHeight) || Infinity));
      s.maxHeight = `${cap}px`;
      if (!CLIPS.test(css.overflowY) && el.scrollHeight > cap) s.overflowY = "auto";
      const placed = el.getBoundingClientRect();
      let shift = placed.right > bounds.right - EDGE ? bounds.right - EDGE - placed.right : 0;
      if (placed.left + shift < bounds.left + EDGE) shift = bounds.left + EDGE - placed.left;
      if (shift) s.translate = `${shift}px 0`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, pop, gap]);
}

/** The box an absolutely positioned element is placed against (offsetParent, when layout reports one). */
function containingBlock(el: HTMLElement): Element {
  if (el.offsetParent) return el.offsetParent;
  for (let p = el.parentElement; p; p = p.parentElement) if (!/^(static)?$/.test(getComputedStyle(p).position)) return p;
  return document.documentElement;
}

/** The window, narrowed by the containing block and its ancestors where they clip or scroll (those below it do not clip). */
function visibleBounds(block: Element) {
  const b = { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
  for (let p: Element | null = block; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const css = getComputedStyle(p);
    if (!CLIPS.test(`${css.overflowX} ${css.overflowY}`)) continue;
    const r = p.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    b.top = Math.max(b.top, r.top); b.left = Math.max(b.left, r.left);
    b.bottom = Math.min(b.bottom, r.bottom); b.right = Math.min(b.right, r.right);
  }
  return b;
}

/** At most LIMIT rows across the groups, dropping groups left empty. */
function clip(groups: OptionGroup[]): OptionGroup[] {
  let left = LIMIT;
  return groups.flatMap((g) => {
    const options = g.options.slice(0, left);
    left -= options.length;
    return options.length ? [{ ...g, options }] : [];
  });
}

export function Picker({ label, value, options, onChange, searchable = false, disabled = false, className = "", suggested, moreLabel, heading, icon }: Omit<ListProps, "onEscape" | "autoFocus"> & {
  className?: string;
  /** Visible menu title, for terse option labels that need their context. */
  heading?: string;
  icon?: IconName;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const valueId = useId();
  const selected = useMemo(() => options.find((o) => o.value === value), [options, value]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  useAnchoredPopover(open, menu);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  // Arrows open the menu from the trigger; Tab leaves it closed behind.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "Tab" && open) setOpen(false);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) { e.preventDefault(); setOpen(true); }
  };

  return (
    <div ref={root} className={`picker ${className}`} onKeyDown={onKeyDown}>
      <button ref={trigger} type="button" className="picker-trigger" aria-label={label} aria-describedby={valueId} aria-haspopup="listbox" aria-expanded={open} disabled={disabled} title={selected && `${label}: ${selected.label}`} onClick={() => setOpen(!open)}>
        {icon && <Icon name={icon} />}<span id={valueId} className="picker-value">{selected?.short ?? selected?.label ?? value ?? label}</span><span className="caret" aria-hidden="true" />
      </button>
      {open && <div ref={menu} className="picker-menu">
        {heading && <div className="picker-heading" aria-hidden="true">{heading}</div>}
        <OptionList label={label} value={value} options={options} searchable={searchable} suggested={suggested} moreLabel={moreLabel} onEscape={close} onChange={(v) => { onChange(v); close(); }} />
      </div>}
    </div>
  );
}
