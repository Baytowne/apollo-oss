// Validation for untrusted input reaching the main process: OS argv / open-url and renderer IPC payloads.

const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEEP_LINK = /^apollo:\/\/thread\/([A-Za-z0-9_-]{1,128})\/?$/i;
const MAX_TITLE = 256;
const MAX_BODY = 1024;

export function threadLink(threadId: string): string {
  return `apollo://thread/${threadId}`;
}

/** Canonical `apollo://thread/<id>` for a valid link, else null. */
export function parseDeepLink(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 256) return null;
  const match = DEEP_LINK.exec(raw);
  return match ? threadLink(match[1]!) : null;
}

export function findDeepLink(argv: readonly string[]): string | null {
  for (const arg of argv) {
    const link = parseDeepLink(arg);
    if (link) return link;
  }
  return null;
}

export interface NotifyRequest {
  title: string;
  body: string;
  threadId: string;
}

export function parseNotifyRequest(raw: unknown): NotifyRequest {
  if (raw === null || typeof raw !== "object") throw new TypeError("notify expects {title, body, threadId}");
  const { title, body, threadId } = raw as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string") throw new TypeError("title and body must be strings");
  if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new TypeError("threadId is invalid");
  return { title: title.slice(0, MAX_TITLE), body: body.slice(0, MAX_BODY), threadId };
}
