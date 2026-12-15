// Adapted from deepseek-harness dsh-client-ui-trajectory (MIT)
// Pure projection of a thread's items into Trajectory ledger records. Every time here is a recorded time; a record
// without one has null timing and never gets an estimated bar.
import type { AttachmentInfo, Item, ModelRequestItem, Thread, ThreadId, ToolCallItem, Turn } from "@apollo/protocol";

export type RecordKind = "user" | "assistant" | "reasoning" | "request" | "tool" | "subtool" | "compaction" | "error";

export interface LedgerRecord {
  id: string;
  kind: RecordKind;
  turnId: string;
  /** 1-based provider request number within the turn this record belongs to; 0 before the first request. */
  step: number;
  depth: 0 | 1;
  title: string;
  /** Epoch ms, recorded; null when the record has no timing. */
  start: number | null;
  end: number | null;
  /** Requests: first streamed token. */
  firstToken: number | null;
  /** Still in flight: shown with a start marker only. */
  running: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** Input + output tokens of every request up to and including this record. */
  cumulative: number;
  item: Item;
  /** `task` calls: the subagent thread they ran. */
  childThreadId: ThreadId | null;
}

export interface TurnGroup {
  turnId: string;
  /** 1-based turn number; null when the turn is not known (live events before a snapshot). */
  index: number | null;
  status: Turn["status"] | null;
  start: number | null;
  end: number | null;
  records: LedgerRecord[];
}

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

const oneLine = (s: string, max = 120) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const COMPACTION = /^Compacted \d+ earlier items/;
const SUBAGENT = /^Subagent thread (\S+?)\.?\s/;

/** The subagent thread a `task` call ran: from its recorded output, else the oldest unclaimed child started after it. */
function childOf(call: ToolCallItem, children: readonly Thread[], claimed: Set<ThreadId>): ThreadId | null {
  const m = call.output ? SUBAGENT.exec(call.output) : null;
  if (m) return m[1]!;
  const after = ms(call.startedAt) ?? ms(call.createdAt) ?? 0;
  return children.find((c) => !claimed.has(c.id) && (ms(c.createdAt) ?? 0) >= after - 1000)?.id ?? null;
}

function base(item: Item, turnId: string, step: number): Omit<LedgerRecord, "kind" | "title"> {
  return {
    id: item.id, turnId, step, depth: 0, start: null, end: null, firstToken: null, running: false,
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cumulative: 0, item, childThreadId: null,
  };
}

function toolRecord(t: ToolCallItem, turnId: string, step: number, depth: 0 | 1): LedgerRecord {
  const start = ms(t.startedAt);
  const live = t.status === "pending" || t.status === "in_progress";
  return { ...base(t, turnId, step), kind: depth ? "subtool" : "tool", depth, title: t.title || t.name, start, end: live ? null : ms(t.endedAt), running: live };
}

export interface ProjectInput {
  items: readonly Item[];
  turns?: readonly Turn[];
  /** Subagent threads of this thread, oldest first, and their items when loaded. */
  children?: readonly Thread[];
  childItems?: (id: ThreadId) => readonly Item[] | null;
  /** The thread's turn is running: unfinished records are in flight rather than abandoned. */
  live?: boolean;
}

/** Chronological records grouped by turn, with request steps and cumulative tokens. */
export function project({ items, turns = [], children = [], childItems, live = false }: ProjectInput): TurnGroup[] {
  const turnById = new Map(turns.map((t) => [t.id, t]));
  const groups: TurnGroup[] = [];
  const byTurn = new Map<string, TurnGroup>();
  const steps = new Map<string, number>();
  const claimed = new Set<ThreadId>();
  // The latest request of each turn, so assistant and reasoning records take its recorded end.
  const lastRequest = new Map<string, ModelRequestItem>();
  let cumulative = 0;

  const group = (turnId: string): TurnGroup => {
    let g = byTurn.get(turnId);
    if (!g) {
      const t = turnById.get(turnId);
      g = { turnId, index: t ? t.index + 1 : null, status: t?.status ?? null, start: ms(t?.startedAt), end: ms(t?.endedAt), records: [] };
      byTurn.set(turnId, g);
      groups.push(g);
    }
    return g;
  };
  const runningTurn = (turnId: string) => live && (turnById.get(turnId)?.status ?? "running") === "running";

  for (const item of items) {
    const g = group(item.turnId);
    const step = steps.get(item.turnId) ?? 0;
    const push = (r: LedgerRecord) => g.records.push({ ...r, cumulative });
    switch (item.kind) {
      case "user_message":
        // A message is an instant: its recorded send time.
        push({ ...base(item, item.turnId, step), kind: "user", title: oneLine(item.text) || attachmentSummary(item.attachments), start: ms(item.createdAt), end: ms(item.createdAt) });
        break;
      case "model_request": {
        const n = step + 1;
        steps.set(item.turnId, n);
        lastRequest.set(item.turnId, item);
        if (item.inputTokens !== null || item.outputTokens !== null) cumulative += (item.inputTokens ?? 0) + (item.outputTokens ?? 0);
        const end = ms(item.endedAt);
        push({
          ...base(item, item.turnId, n), kind: "request", title: `${item.model}${item.error ? ` · ${item.error}` : ""}`,
          start: ms(item.startedAt), end, firstToken: ms(item.firstTokenAt), running: end === null && runningTurn(item.turnId),
          inputTokens: item.inputTokens, outputTokens: item.outputTokens, cacheReadTokens: item.cacheReadTokens,
        });
        break;
      }
      case "assistant_message":
      case "reasoning": {
        // Its own first delta to the end of the request that streamed it, when that request recorded both.
        const req = lastRequest.get(item.turnId);
        const start = req ? ms(item.createdAt) : null;
        const end = req && start !== null ? ms(req.endedAt) : null;
        push({
          ...base(item, item.turnId, step), kind: item.kind === "assistant_message" ? "assistant" : "reasoning", title: oneLine(item.text) || "(empty)",
          start, end, running: !item.complete && runningTurn(item.turnId),
        });
        break;
      }
      case "tool_call": {
        const r = toolRecord(item, item.turnId, step, 0);
        if (item.name === "task") {
          const child = childOf(item, children, claimed);
          if (child) {
            claimed.add(child);
            r.childThreadId = child;
          }
        }
        push(r);
        const sub = r.childThreadId ? childItems?.(r.childThreadId) : null;
        for (const s of sub ?? []) if (s.kind === "tool_call") push({ ...toolRecord(s, item.turnId, step, 1), id: `${item.id}/${s.id}` });
        break;
      }
      case "notice":
        if (item.level === "info" && COMPACTION.test(item.text)) push({ ...base(item, item.turnId, step), kind: "compaction", title: oneLine(item.text) });
        else if (item.level === "error") push({ ...base(item, item.turnId, step), kind: "error", title: oneLine(item.text) });
        break;
      default:
        break;
    }
  }
  return groups.filter((g) => g.records.length > 0);
}

export function attachmentSummary(list: readonly AttachmentInfo[] | undefined): string {
  if (!list?.length) return "(empty)";
  const images = list.filter((a) => a.mimeType.startsWith("image/")).length;
  const files = list.length - images;
  return [images && `${images} image${images > 1 ? "s" : ""}`, files && `${files} file${files > 1 ? "s" : ""}`].filter(Boolean).join(", ");
}

/** Active at any point of the inclusive range [a, b]. Untimed records are never in a range. */
export function inRange(r: LedgerRecord, a: number, b: number): boolean {
  if (r.start === null) return false;
  return r.start <= b && (r.end ?? r.start) >= a;
}

export function fmtMs(d: number): string {
  if (d < 1000) return `${Math.round(d)} ms`;
  if (d < 60_000) return `${(d / 1000).toFixed(d < 10_000 ? 2 : 1)} s`;
  const s = Math.round(d / 1000);
  return s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

export function fmtClock(t: number): string {
  const d = new Date(t);
  return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}
