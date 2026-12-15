// Adapted from deepseek-harness dsh-client-ui-trajectory (MIT)
// The Trajectory tab: a turn-aware event ledger under a timing overview, with a record inspector.
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type WheelEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Item, Thread, ThreadId } from "@apollo/protocol";
import { hasOlder, useStore, type ThreadView } from "../client/store";
import { loadAllHistory } from "../client/history";
import { useApp } from "../context";
import { usePersisted } from "./Tabs";
import { Icon, tokenCount } from "./common";
import { fmtSize } from "./attachments";
import { fmtClock, fmtMs, inRange, project, type LedgerRecord, type RecordKind, type TurnGroup } from "./trajectoryRecords";
import "./trajectory-ledger.css";

export type ThreadTab = "chat" | "trajectory" | "subagents" | "redzone" | "source";
export type WorkSubTab = Exclude<ThreadTab, "chat">;

export function isWorkTab(tab: ThreadTab): tab is WorkSubTab {
  return tab !== "chat";
}

/** The open tab of each thread, remembered in localStorage. */
export function useThreadTab(threadId: ThreadId | null): [ThreadTab, (tab: ThreadTab) => void] {
  const [tabs, setTabs] = usePersisted<Record<ThreadId, ThreadTab>>("apollo.threadTab", {});
  const tab = (threadId && tabs[threadId]) || "chat";
  const set = (t: ThreadTab) => {
    if (threadId) setTabs((m) => ({ ...m, [threadId]: t }));
  };
  return [tab, set];
}

/** Last Work sub-tab opened per thread, so clicking Work returns to where you left off. */
export function useWorkSubTab(threadId: ThreadId | null): [WorkSubTab, (tab: WorkSubTab) => void] {
  const [tabs, setTabs] = usePersisted<Record<ThreadId, WorkSubTab>>("apollo.workSubTab", {});
  const raw = threadId ? tabs[threadId] : undefined;
  const tab: WorkSubTab = raw === "trajectory" || raw === "subagents" || raw === "redzone" || raw === "source" ? raw : "subagents";
  const set = (t: WorkSubTab) => {
    if (threadId) setTabs((m) => ({ ...m, [threadId]: t }));
  };
  return [tab, set];
}

const TAB_LABEL: Record<ThreadTab, string> = { chat: "Chat", trajectory: "Trajectory", subagents: "Subagents", redzone: "Redzone", source: "Source" };

/** Compact two-mode header switch: Chat (conversation) vs Work (Subagents, Trajectory, Redzone, Source). */
export function ViewSwitch({ tab, onTab, lastWork = "subagents", redzone = false }: { tab: ThreadTab; onTab: (tab: ThreadTab) => void; lastWork?: WorkSubTab; redzone?: boolean }) {
  const inWork = isWorkTab(tab);
  const workTarget: WorkSubTab = lastWork === "redzone" && !redzone ? "subagents" : lastWork;
  return (
    <div className="view-switch" role="group" aria-label="Thread view">
      <button type="button" aria-pressed={!inWork} className={!inWork ? "on" : ""} onClick={() => onTab("chat")}>
        Chat
      </button>
      <button type="button" aria-pressed={inWork} className={inWork ? "on" : ""} onClick={() => onTab(inWork ? tab : workTarget)}>
        Work
      </button>
    </div>
  );
}

/** Secondary sub-strip shown while the thread is in Work mode. */
export function WorkSubbar({ tab, onTab, redzone = false, source = true, onBack }: { tab: WorkSubTab; onTab: (tab: WorkSubTab) => void; redzone?: boolean; source?: boolean; onBack?: () => void }) {
  const tabs: WorkSubTab[] = ["subagents", "trajectory", ...(redzone ? ["redzone" as const] : []), ...(source ? ["source" as const] : [])];
  return (
    <nav className="work-subbar" aria-label="Work sections">
      {onBack && (
        <button type="button" className="work-subtab work-subtab-back" onClick={onBack}>
          ← Thread
        </button>
      )}
      <div role="tablist" aria-label="Work view" style={{ display: "contents" }}>
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={`work-subtab${tab === t ? " on" : ""}`} onClick={() => onTab(t)}>
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>
    </nav>
  );
}

const KIND_LABEL: Record<RecordKind, string> = {
  user: "User",
  assistant: "Assistant",
  reasoning: "Reasoning",
  request: "Request",
  tool: "Tool",
  subtool: "Subtool",
  compaction: "Compaction",
  error: "Error",
};

type Row = { type: "turn"; key: string; group: TurnGroup } | { type: "record"; key: string; rec: LedgerRecord };

const dur = (r: LedgerRecord) => (r.start !== null && r.end !== null && r.end >= r.start ? r.end - r.start : null);

function rowTime(r: LedgerRecord): string {
  if (r.running) return "running";
  const d = dur(r);
  return d === null || (d === 0 && r.kind !== "request" && r.kind !== "tool" && r.kind !== "subtool") ? "" : fmtMs(d);
}

function rowTokens(r: LedgerRecord): string {
  if (r.inputTokens === null && r.outputTokens === null) return "";
  return `${tokenCount(r.inputTokens ?? 0)} → ${tokenCount(r.outputTokens ?? 0)}`;
}

function turnSummary(g: TurnGroup): string {
  const reqs = g.records.filter((r) => r.kind === "request");
  const parts = [g.index !== null ? `Turn ${g.index}` : "Turn"];
  if (g.status && g.status !== "completed") parts.push(g.status);
  if (g.start !== null && g.end !== null) parts.push(fmtMs(g.end - g.start));
  if (reqs.length) parts.push(`${reqs.length} request${reqs.length > 1 ? "s" : ""}`);
  const tokens = reqs.reduce((n, r) => n + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0);
  if (tokens) parts.push(`${tokenCount(tokens)} tokens`);
  return parts.join(" · ");
}

// ---------- Overview ----------

type Domain = [number, number];
const LANES: { kind: RecordKind[]; label: string }[] = [
  { kind: ["user"], label: "User" },
  { kind: ["request"], label: "Assistant" },
  { kind: ["tool"], label: "Tool" },
  { kind: ["subtool"], label: "Subtool" },
];

function timingTitle(r: LedgerRecord): string {
  const lines = [`${KIND_LABEL[r.kind]}: ${r.title}`];
  if (r.start !== null) lines.push(`start ${fmtClock(r.start)}`);
  if (r.firstToken !== null && r.start !== null) lines.push(`first token ${fmtClock(r.firstToken)} (+${fmtMs(r.firstToken - r.start)})`);
  if (r.end !== null) lines.push(`end ${fmtClock(r.end)}`);
  const d = dur(r);
  if (d !== null) lines.push(`duration ${fmtMs(d)}`);
  if (r.running) lines.push("running");
  return lines.join("\n");
}

function Overview({ records, full, zoom, onZoom, range, onRange, onSelect }: {
  records: LedgerRecord[];
  full: Domain | null;
  zoom: Domain | null;
  onZoom: (d: Domain | null) => void;
  range: Domain | null;
  onRange: (r: Domain | null) => void;
  onSelect: (id: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Domain | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const dom = zoom ?? full;
  if (!full || !dom) {
    return (
      <div className="ledger-overview empty" aria-label="Timing overview">
        <span>No recorded timing for this chat.</span>
      </div>
    );
  }
  const [d0, d1] = dom;
  const span = Math.max(1, d1 - d0);
  const pct = (t: number) => ((t - d0) / span) * 100;
  const timeAt = (clientX: number) => {
    const box = track.current!.getBoundingClientRect();
    const f = box.width > 0 ? Math.min(1, Math.max(0, (clientX - box.left) / box.width)) : 0;
    return d0 + f * span;
  };
  const down = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const a = timeAt(e.clientX);
    const x0 = e.clientX;
    setDrag([a, a]);
    const move = (ev: MouseEvent) => setDrag([a, timeAt(ev.clientX)]);
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setDrag(null);
      if (Math.abs(ev.clientX - x0) < 3) return;
      const b = timeAt(ev.clientX);
      onRange([Math.min(a, b), Math.max(a, b)]);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const wheel = (e: WheelEvent) => {
    if (!e.deltaY) return;
    const at = timeAt(e.clientX);
    const factor = e.deltaY > 0 ? 1.25 : 0.8;
    const minSpan = 10;
    let a = at - (at - d0) * factor;
    let b = at + (d1 - at) * factor;
    if (b - a < minSpan) return;
    a = Math.max(full[0], a);
    b = Math.min(full[1], b);
    onZoom(a <= full[0] && b >= full[1] ? null : [a, b]);
  };
  const shown = drag ? ([Math.min(...drag), Math.max(...drag)] as Domain) : range;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => d0 + f * span);
  return (
    <div className="ledger-overview" aria-label="Timing overview">
      <div className="overview-lanes">
        {LANES.map((l) => <span key={l.label}>{l.label}</span>)}
      </div>
      <div
        ref={track}
        className="overview-track"
        data-testid="overview-track"
        onMouseDown={down}
        onWheel={wheel}
        onDoubleClick={() => onZoom(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          onRange(null);
        }}
      >
        {ticks.map((t, i) => (
          <span key={i} className="overview-tick" style={{ left: `${i * 25}%` }}>{fmtClock(t).slice(0, 8)}</span>
        ))}
        {LANES.map((lane, li) => (
          <div key={lane.label} className="overview-lane" style={{ top: `${li * 25}%` }}>
            {records.filter((r) => lane.kind.includes(r.kind) && r.start !== null && (r.end ?? r.start) >= d0 && r.start <= d1).map((r) => {
              const start = r.start!;
              const end = r.end;
              const tip = timingTitle(r);
              const cls = `overview-bar k-${r.kind}${hover === r.id ? " hot" : ""}${r.item.kind === "model_request" && r.item.error ? " failed" : ""}`;
              // In flight or an instant: a start marker, never an invented span.
              if (end === null || end <= start)
                return <span key={r.id} data-record={r.id} className={`overview-mark k-${r.kind}${r.running ? " running" : ""}`} style={{ left: `${pct(start)}%` }} title={tip} onMouseEnter={() => setHover(r.id)} onMouseLeave={() => setHover(null)} onClick={() => onSelect(r.id)} />;
              const left = pct(start);
              const width = Math.max(0.15, pct(end) - left);
              const ft = r.kind === "request" && r.firstToken !== null ? Math.min(Math.max(r.firstToken, start), end) : null;
              return (
                <span key={r.id} data-record={r.id} className={cls} style={{ left: `${left}%`, width: `${width}%` }} title={tip} onMouseEnter={() => setHover(r.id)} onMouseLeave={() => setHover(null)} onClick={() => onSelect(r.id)}>
                  {ft !== null && <span className="bar-wait" style={{ width: `${((ft - start) / (end - start)) * 100}%` }} />}
                </span>
              );
            })}
          </div>
        ))}
        {shown && <div className="overview-range" style={{ left: `${pct(shown[0])}%`, width: `${Math.max(0.2, pct(shown[1]) - pct(shown[0]))}%` }} />}
      </div>
      <div className="overview-help">
        {range ? (
          <>
            <span>{fmtClock(range[0])} – {fmtClock(range[1])} ({fmtMs(range[1] - range[0])})</span>
            <button type="button" className="text-button" onClick={() => onRange(null)}>Clear range</button>
          </>
        ) : (
          <span>Drag to filter · wheel to zoom · right-click clears</span>
        )}
        {zoom && <button type="button" className="text-button" onClick={() => onZoom(null)}>Reset zoom</button>}
      </div>
    </div>
  );
}

// ---------- Inspector ----------

function json(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="inspector-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function Inspector({ rec, onClose, onOpenThread }: { rec: LedgerRecord; onClose: () => void; onOpenThread?: (id: ThreadId) => void }) {
  const it: Item = rec.item;
  const d = dur(rec);
  let input: string | null = null;
  let output: string | null = null;
  if (it.kind === "user_message") input = it.text;
  else if (it.kind === "tool_call") {
    input = json(it.input);
    output = it.output ?? (it.error ? `Error: ${it.error}` : it.status === "denied" ? "Denied." : null);
  } else if (it.kind === "assistant_message" || it.kind === "reasoning") output = it.text;
  else if (it.kind === "model_request") {
    input = `model: ${it.model}\nthinking: ${it.thinking ?? "default"}`;
    output = `tool calls: ${it.toolCalls}${it.error ? `\nerror: ${it.error}` : ""}`;
  } else if (it.kind === "notice") output = it.text;
  const tokens = rec.inputTokens !== null || rec.outputTokens !== null;
  return (
    <aside className="ledger-inspector" aria-label="Record inspector">
      <header>
        <span className={`ledger-kind k-${rec.kind}`}>{KIND_LABEL[rec.kind]}</span>
        <strong title={rec.title}>{rec.title}</strong>
        <button type="button" className="icon-button" aria-label="Close inspector" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      <div className="inspector-body">
        <dl className="inspector-facts">
          {tokens && (
            <>
              <dt>Input tokens</dt><dd>{rec.inputTokens ?? "—"}</dd>
              <dt>Output tokens</dt><dd>{rec.outputTokens ?? "—"}</dd>
              <dt>Cache read</dt><dd>{rec.cacheReadTokens ?? "—"}</dd>
            </>
          )}
          {rec.cumulative > 0 && <><dt>Cumulative</dt><dd>{rec.cumulative}</dd></>}
          <dt>Duration</dt><dd>{rec.running ? "running" : d !== null ? fmtMs(d) : "not recorded"}</dd>
          {rec.step > 0 && <><dt>Step</dt><dd>{rec.step}</dd></>}
        </dl>
        <Section title="Timing">
          {rec.start === null ? (
            <p className="muted">No recorded timing.</p>
          ) : (
            <dl className="inspector-facts">
              <dt>Started</dt><dd>{fmtClock(rec.start)}</dd>
              {rec.firstToken !== null && (
                <>
                  <dt>First token</dt><dd>{fmtClock(rec.firstToken)}</dd>
                  <dt>Waiting</dt><dd>{fmtMs(rec.firstToken - rec.start)}</dd>
                  {rec.end !== null && <><dt>Streaming</dt><dd>{fmtMs(rec.end - rec.firstToken)}</dd></>}
                </>
              )}
              {rec.end !== null && <><dt>Ended</dt><dd>{fmtClock(rec.end)}</dd></>}
            </dl>
          )}
        </Section>
        {input !== null && <Section title="Input"><pre className="inspector-pre" data-testid="inspector-input">{input}</pre></Section>}
        {output !== null && <Section title="Output"><pre className="inspector-pre" data-testid="inspector-output">{output}</pre></Section>}
        {(it.kind === "user_message" || it.kind === "tool_call") && it.attachments?.length ? (
          <Section title="Attachments">
            <ul className="inspector-attachments">
              {it.attachments.map((a) => <li key={a.id}>{a.name} <span className="muted">{a.mimeType} · {fmtSize(a.size)}</span></li>)}
            </ul>
          </Section>
        ) : null}
        {rec.childThreadId && onOpenThread && (
          <button type="button" className="text-button" onClick={() => onOpenThread(rec.childThreadId!)}>Open subagent chat</button>
        )}
      </div>
    </aside>
  );
}

// ---------- Ledger ----------

export function TrajectoryLedger({ view }: { view: ThreadView }) {
  const { call, store, openThread } = useApp();
  const threads = useStore(store, (s) => s.threads);
  const connState = useStore(store, (s) => s.connState);
  const epoch = useStore(store, () => store.snapshotEpoch);
  const id = view.thread.id;
  const children = useMemo(
    () => Object.values(threads).map((v) => v.thread).filter((t): t is Thread => t.parentThreadId === id && t.lineageKind === "subagent").sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [threads, id],
  );
  const live = view.thread.status === "running" || view.thread.status === "waiting_approval";
  const groups = useMemo(
    () => project({ items: view.items, turns: view.turns, children, childItems: (c) => (threads[c]?.loaded ? threads[c]!.items : null), live }),
    [view.items, view.turns, children, threads, live],
  );
  const records = useMemo(() => groups.flatMap((g) => g.records), [groups]);

  // Load the subagent threads the ledger nests, once each.
  const tried = useRef(new Set<ThreadId>());
  useEffect(() => { tried.current.clear(); }, [connState, epoch]);
  useEffect(() => {
    if (connState !== "open") return;
    for (const r of records) {
      const c = r.childThreadId;
      if (!c || threads[c]?.loaded || tried.current.has(c) || store.isLoading(c)) continue;
      tried.current.add(c);
      const generation = store.beginLoad(c);
      call("thread/get", { threadId: c }).then(
        (snap) => store.applySnapshot(snap, generation),
        () => store.failLoad(c, undefined, generation),
      );
    }
  }, [records, connState, epoch]);

  const full = useMemo<Domain | null>(() => {
    let a = Infinity;
    let b = -Infinity;
    for (const r of records) {
      if (r.start === null) continue;
      a = Math.min(a, r.start);
      b = Math.max(b, r.end ?? r.start);
    }
    return a === Infinity ? null : [a, Math.max(b, a + 1)];
  }, [records, connState, epoch]);
  const [zoom, setZoom] = useState<Domain | null>(null);
  const [range, setRange] = useState<Domain | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const g of groups) {
      const recs = range ? g.records.filter((r) => inRange(r, range[0], range[1])) : g.records;
      if (!recs.length) continue;
      out.push({ type: "turn", key: `turn:${g.turnId}`, group: g });
      for (const r of recs) out.push({ type: "record", key: r.id, rec: r });
    }
    return out;
  }, [groups, range]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (rows[i]?.type === "turn" ? 34 : 30),
    overscan: 12,
    getItemKey: (i) => rows[i]!.key,
  });
  // Follow the tail while streaming until the user scrolls up.
  const last = records.at(-1);
  const tailKey = `${rows.length}:${last?.id}:${last?.end}:${last?.item.kind === "assistant_message" || last?.item.kind === "reasoning" ? last.item.text.length : 0}`;
  useEffect(() => {
    if (stick.current && rows.length) v.scrollToIndex(rows.length - 1, { align: "end" });
  }, [tailKey]);

  const sel = selected ? (records.find((r) => r.id === selected) ?? null) : null;
  const select = (rid: string) => {
    setSelected(rid);
    stick.current = false;
    const i = rows.findIndex((r) => r.key === rid);
    if (i >= 0) v.scrollToIndex(i, { align: "auto" });
  };

  return (
    <div className="ledger" aria-label="Trajectory">
      {hasOlder(view) && (
        <div className={`ledger-partial${view.olderError ? " error" : ""}`} role={view.olderError ? "alert" : "status"}>
          <span>{view.olderError
            ? `Earlier turns did not load: ${view.olderError}`
            : `Showing the latest ${view.turns.length} ${view.turns.length === 1 ? "turn" : "turns"}; ${view.history?.olderTurns ?? 0} earlier not loaded, so Σ counts from the first one shown.`}</span>
          <button type="button" className="text-button" disabled={!!view.loadingOlder} onClick={() => void loadAllHistory(call, store, id)}>
            {view.loadingOlder ? "Loading…" : view.olderError ? "Retry" : "Load whole chat"}
          </button>
        </div>
      )}
      <Overview records={records} full={full} zoom={zoom} onZoom={setZoom} range={range} onRange={setRange} onSelect={select} />
      <div className="ledger-body">
        <div className="ledger-main">
          <div className="ledger-head" aria-hidden="true">
            <span>#</span><span>Kind</span><span>Record</span><span>Time</span><span>Tokens</span><span>Σ</span>
          </div>
          <div
            ref={scrollRef}
            className="ledger-scroll"
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
            }}
          >
            <div className="ledger-rows" role="list" style={{ height: v.getTotalSize() }}>
              {v.getVirtualItems().map((vr) => {
                const row = rows[vr.index]!;
                const style = { transform: `translateY(${vr.start}px)` };
                if (row.type === "turn")
                  return (
                    <div key={vr.key} data-index={vr.index} ref={v.measureElement} className="ledger-turn" role="listitem" style={style}>
                      {turnSummary(row.group)}
                    </div>
                  );
                const r = row.rec;
                const boundary = r.kind === "request";
                return (
                  <button
                    type="button"
                    key={vr.key}
                    data-index={vr.index}
                    data-record={r.id}
                    data-kind={r.kind}
                    ref={v.measureElement}
                    role="listitem"
                    className={`ledger-row${boundary ? " step" : ""}${r.depth ? " nested" : ""}${selected === r.id ? " selected" : ""}`}
                    style={style}
                    onClick={() => setSelected(selected === r.id ? null : r.id)}
                  >
                    <span className="ledger-step">{boundary ? `#${r.step}` : ""}</span>
                    <span className={`ledger-kind k-${r.kind}`}>{KIND_LABEL[r.kind]}</span>
                    <span className="ledger-title">{r.title}</span>
                    <span className="ledger-time">{rowTime(r)}</span>
                    <span className="ledger-tokens">{rowTokens(r)}</span>
                    <span className="ledger-cum">{r.cumulative ? tokenCount(r.cumulative) : ""}</span>
                  </button>
                );
              })}
            </div>
            {!rows.length && <p className="transcript-empty">{range ? "No records in this range." : view.loaded ? "No records yet." : "Loading…"}</p>}
          </div>
        </div>
        {sel && <Inspector rec={sel} onClose={() => setSelected(null)} onOpenThread={openThread} />}
      </div>
    </div>
  );
}
