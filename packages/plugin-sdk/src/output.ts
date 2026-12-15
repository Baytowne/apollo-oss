// Head-and-tail output bounding shared by runners (`ExecOptions.keep: "head_tail"`) and command jobs.
// The end of a build or test log usually holds the failure, so a bound that keeps only the head hides it.

/** Share of a stream's budget given to its head; the rest keeps its tail. */
const HEAD_SHARE = 0.25;

/** One stream's first and last `max` bytes plus its total length. Memory stays near `2 × max` however much arrives. */
export class StreamWindow {
  total = 0;
  private headChunks: Buffer[] = [];
  private headLen = 0;
  private tailChunks: Buffer[] = [];
  private tailLen = 0;
  constructor(readonly max: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.headLen < this.max) {
      const part = chunk.subarray(0, this.max - this.headLen);
      this.headChunks.push(part);
      this.headLen += part.length;
    }
    this.tailChunks.push(chunk);
    this.tailLen += chunk.length;
    while (this.tailChunks.length > 1 && this.tailLen - this.tailChunks[0]!.length >= this.max) this.tailLen -= this.tailChunks.shift()!.length;
  }

  /** First `min(total, max)` bytes. */
  head(): Buffer {
    return Buffer.concat(this.headChunks);
  }

  /** Last `min(total, max)` bytes. */
  tail(): Buffer {
    const all = Buffer.concat(this.tailChunks);
    return all.subarray(Math.max(0, all.length - this.max));
  }
}

/** Splits `max` bytes between two streams: all of both when they fit, else stderr up to a quarter unless stdout leaves more. */
export function allocate(stdoutBytes: number, stderrBytes: number, max: number): [number, number] {
  if (stdoutBytes + stderrBytes <= max) return [stdoutBytes, stderrBytes];
  const err = Math.min(stderrBytes, Math.max(Math.floor(max / 4), max - stdoutBytes));
  return [Math.min(stdoutBytes, max - err), err];
}

/** Moves a cut so it never splits a UTF-8 sequence: `end` back to a lead byte, `start` forward past continuation bytes. */
export function utf8End(buf: Buffer, end: number): number {
  let e = Math.min(end, buf.length);
  while (e > 0 && e < buf.length && (buf[e]! & 0xc0) === 0x80) e--;
  return e;
}
export function utf8Start(buf: Buffer, start: number): number {
  let s = Math.max(0, start);
  while (s < buf.length && (buf[s]! & 0xc0) === 0x80) s++;
  return s;
}

/**
 * Text of one stream within `budget` bytes: whole when it fits, else its head, an omission marker and its tail.
 * `head` must hold the first `min(total, budget)` bytes and `tail` the last ones.
 */
export function excerpt(head: Buffer, tail: Buffer, total: number, budget: number, name: string): { text: string; omitted: number } {
  if (total <= budget) return { text: head.subarray(0, total).toString("utf8"), omitted: 0 };
  const h = utf8End(head, Math.floor(budget * HEAD_SHARE));
  const t = Math.min(tail.length, budget - Math.floor(budget * HEAD_SHARE));
  const start = utf8Start(tail, tail.length - t);
  const kept = h + (tail.length - start);
  const omitted = total - kept;
  return { text: `${head.subarray(0, h).toString("utf8")}\n…[${omitted} bytes of ${name} omitted]…\n${tail.subarray(start).toString("utf8")}`, omitted };
}

export interface BoundedOutput {
  stdout: string;
  stderr: string;
  truncated: boolean;
  totalBytes: { stdout: number; stderr: number };
}

/** Both streams within `max` combined bytes (markers aside), keeping each one's head and tail. */
export function boundOutput(stdout: StreamWindow, stderr: StreamWindow, max: number): BoundedOutput {
  const [ob, eb] = allocate(stdout.total, stderr.total, max);
  const o = excerpt(stdout.head(), stdout.tail(), stdout.total, ob, "stdout");
  const e = excerpt(stderr.head(), stderr.tail(), stderr.total, eb, "stderr");
  return { stdout: o.text, stderr: e.text, truncated: o.omitted + e.omitted > 0, totalBytes: { stdout: stdout.total, stderr: stderr.total } };
}
