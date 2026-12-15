import type { Connection, Thread } from "@apollo/protocol";

/** The core's RETENTION_LOCK_DAYS (packages/protocol), restated so this file needs no runtime protocol import. */
export const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

const day = (d: Date) => d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Why this chat cannot be deleted or cleared yet, the same rule as the core (packages/core/src/contained.ts): while
 * contained there is no end date; after containment is turned off the history is kept for RETENTION_DAYS. null: not locked.
 */
export function retentionLockText(thread: Pick<Thread, "contained_v1">, what: "deleted" | "cleared" = "deleted", now: number = Date.now()): string | null {
  const c = thread.contained_v1;
  if (!c || typeof c.since !== "string") return null;
  if (c.on) return `This chat is contained, so it can't be ${what}. Turn containment off first; it can be ${what} ${RETENTION_DAYS} days after that.`;
  const ended = Math.max(Date.parse(c.since) || 0, Date.parse(c.offAt ?? "") || 0);
  const until = ended + RETENTION_DAYS * DAY_MS;
  return now < until ? `This chat was contained, so its history is kept until ${day(new Date(until))}. It can't be ${what} before then.` : null;
}

/**
 * A connection that looks like one of the owner's everyday machines rather than a sandbox: the core's own machine, or
 * a name like "Windows PC" or "Mac mini" with no sandbox word in it. Only a warning; the owner decides.
 */
export function looksLikeOwnMachine(conn: Pick<Connection, "kind" | "name"> | undefined): boolean {
  if (!conn) return false;
  if (/sandbox|\bvm\b|virtual|container|docker|\blab\b|range|kali|ctf|isolated|scratch/i.test(conn.name)) return false;
  return conn.kind === "local" || /\b(pc|mac|macbook|imac|mini|laptop|desktop|workstation|windows|home)\b/i.test(conn.name);
}
