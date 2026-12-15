// Stale-write precondition for `Runner.writeFile` (see `WriteFileOptions`).
import { createHash } from "node:crypto";

/** Message prefix of the error a runner throws when `expectSha256` no longer matches. Errors cross IPC as text. */
export const STALE_WRITE_PREFIX = "stale write:";

/** SHA-256 hex of a file's bytes. For text read as UTF-8 from a valid UTF-8 file, `sha256Hex(Buffer.from(text))` matches. */
export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).digest("hex");
}

export function isStaleWrite(e: unknown): boolean {
  return (e instanceof Error ? e.message : String(e)).startsWith(STALE_WRITE_PREFIX);
}

export function staleWriteError(path: string, expected: string | null): Error {
  return new Error(`${STALE_WRITE_PREFIX} ${path} ${expected === null ? "now exists" : "changed"} since it was read; nothing was written`);
}

const SHA_RE = /^[0-9a-f]{64}$/;
/** Validates an `expectSha256` value: undefined (no precondition), null (must not exist) or 64 lowercase hex. */
export function checkExpectation(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return v;
  if (typeof v !== "string" || !SHA_RE.test(v)) throw new Error("expectSha256 must be null or a lowercase SHA-256 hex string");
  return v;
}
