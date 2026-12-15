import type { ProviderMessage } from "@apollo/plugin-sdk";
import type { Item, UserMessageItem } from "@apollo/protocol";

/** Stands in for note `n` while items become provider messages; no keyword or markup can appear in it. */
const slot = (n: number) => `\u0000apollo-continuation-note:${n}\u0000`;
const SLOT = /^\u0000apollo-continuation-note:(\d+)\u0000$/;

/**
 * The turn's provider history with each request-only continuation note (todo/budget reminders, late results,
 * empty/cut-off recoveries, stop checks) at the place it was first sent, instead of re-appended after later work.
 *
 * Why: a note re-appended at the end moved on every request, so the history of request N+1 no longer extended the one
 * of request N. Worse, with no item between them, the reply before a note and the reply after it folded into one
 * assistant message. Either way a provider keeping its own thread (Claude Code, Codex) started fresh and was sent every
 * old note again as if new. Placed as a user-message boundary among the items, a note splits those replies, and later
 * requests extend earlier ones: only notes newer than a provider's last request are new input.
 *
 * `anchors[i]` is the id of the item note `i` follows, set the first time the note is placed (the last item then).
 * When the history no longer holds an anchor (compaction) or holds it before an earlier note's, that note and every
 * later one go to the end: notes are never lost or reordered. `anchors` is the turn's own state, extended in place;
 * `notes` only grows during a turn. `convert` is the core's `toProviderMessages` for these items.
 */
export function withContinuationNotes(
  items: Item[],
  notes: readonly string[],
  anchors: string[],
  convert: (items: Item[]) => ProviderMessage[],
): ProviderMessage[] {
  if (!notes.length) return convert(items);
  const index = new Map(items.map((it, i) => [it.id, i]));
  const last = items.length - 1;
  let floor = -1;
  for (let n = 0; n < notes.length; n++) {
    const at = anchors[n] === undefined ? undefined : index.get(anchors[n]);
    if (at === undefined || at < floor) {
      // This note and all later ones follow the current history.
      for (let k = n; k < notes.length; k++) anchors[k] = items[last]?.id ?? "";
      break;
    }
    floor = at;
  }
  anchors.length = notes.length;
  const after = new Map<number, number[]>();
  for (let n = 0; n < notes.length; n++) {
    const at = index.get(anchors[n]) ?? last;
    (after.get(at) ?? after.set(at, []).get(at)!).push(n);
  }
  const slotted: Item[] = [];
  const noteItem = (n: number, near: Item | undefined): UserMessageItem =>
    ({ id: `continuation-note:${n}`, threadId: near?.threadId ?? "", turnId: near?.turnId ?? "", createdAt: near?.createdAt ?? new Date(0).toISOString(), kind: "user_message", text: slot(n) }) as UserMessageItem;
  for (const n of after.get(-1) ?? []) slotted.push(noteItem(n, items[0]));
  for (const [i, it] of items.entries()) {
    slotted.push(it);
    for (const n of after.get(i) ?? []) slotted.push(noteItem(n, it));
  }
  const placed = new Set<number>();
  const out = convert(slotted).map((m) => {
    const hit = m.role === "user" ? SLOT.exec(m.content) : null;
    if (!hit) return m;
    placed.add(Number(hit[1]));
    return { role: "user" as const, content: notes[Number(hit[1])] };
  });
  // Never drop a note: any slot the conversion did not keep as its own message goes last, in order.
  for (let n = 0; n < notes.length; n++) if (!placed.has(n)) out.push({ role: "user", content: notes[n] });
  return out;
}
