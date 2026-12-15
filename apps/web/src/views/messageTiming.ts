import type { Item, Turn } from "@apollo/protocol";

/** Only recorded instants, never a fallback to the current time or the turn's start. */
export function messageDate(value: string | null | undefined): Date | null {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
  if (!match) return null;
  const [year, month, day] = match.slice(1, 4).map(Number) as [number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return null;
  const date = new Date(value!);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function responseDuration(milliseconds: number): string {
  if (milliseconds > 0 && milliseconds < 1000) return "<1s";
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  return hours ? `${hours}h ${minutes}m ${rest}s` : minutes ? `${minutes}m ${rest}s` : `${rest}s`;
}

/** Item.complete also closes intermediate narration. The durable turn decides completion. */
export function completedResponseTimes(items: readonly Item[], turns: readonly Turn[] = []): ReadonlyMap<string, number> {
  const tail = new Map<string, Item>();
  for (const item of items) {
    if (item.kind !== "notice" && item.kind !== "model_request") tail.set(item.turnId, item);
  }
  const result = new Map<string, number>();
  for (const turn of turns) {
    const last = tail.get(turn.id);
    if (turn.status !== "completed" || last?.kind !== "assistant_message" || !last.complete || !last.text.trim()) continue;
    const start = messageDate(turn.startedAt);
    const end = messageDate(turn.endedAt);
    if (start && end && end >= start) result.set(last.id, end.getTime() - start.getTime());
  }
  return result;
}
