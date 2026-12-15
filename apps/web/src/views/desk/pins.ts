import type { Thread, ThreadId } from "@apollo/protocol";

/** A thread as the pin order reads it; `pinOrder_v1` is absent on older threads and null when never ordered. */
type Pinnable = Pick<Thread, "id" | "updatedAt" | "pinOrder_v1">;

/** A pin's saved place, or null when the owner has never ordered it. */
export function pinOrderOf(t: Pinnable): number | null {
  const order = t.pinOrder_v1;
  return typeof order === "number" && Number.isFinite(order) ? order : null;
}

/**
 * Pinned order: pins the owner ordered first, lowest `pinOrder_v1` first; then pins never ordered, newest activity
 * first (the order they had before ordering existed). Ties fall back to newest first, then id, so the order is stable.
 */
export function comparePins(a: Pinnable, b: Pinnable): number {
  const oa = pinOrderOf(a);
  const ob = pinOrderOf(b);
  if (oa !== null && ob !== null && oa !== ob) return oa - ob;
  if (oa !== null && ob === null) return -1;
  if (oa === null && ob !== null) return 1;
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

/** A sorted copy of `threads` in Pinned order. */
export function sortPins<T extends Pinnable>(threads: readonly T[]): T[] {
  return [...threads].sort(comparePins);
}

/** `ids` with `id` moved to sit before `before` (null: at the end). Unknown ids leave the list as it was. */
export function movePin(ids: readonly ThreadId[], id: ThreadId, before: ThreadId | null): ThreadId[] {
  if (!ids.includes(id) || id === before || (before !== null && !ids.includes(before))) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const at = before === null ? rest.length : rest.indexOf(before);
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/**
 * The `thread/update` patches that make `ids` the saved order: every pin numbered 0, 1, 2… by its place, and only the
 * pins whose number changes are written.
 */
export function pinOrderWrites(ids: readonly ThreadId[], byId: (id: ThreadId) => Pinnable | undefined): { threadId: ThreadId; pinOrder_v1: number }[] {
  const out: { threadId: ThreadId; pinOrder_v1: number }[] = [];
  ids.forEach((id, index) => {
    const t = byId(id);
    if (t && pinOrderOf(t) !== index) out.push({ threadId: id, pinOrder_v1: index });
  });
  return out;
}
