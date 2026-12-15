/**
 * `Content-Length` framed JSON messages, as LSP servers write them and tsserver writes its responses and events.
 * Lengths count bytes, so frames are assembled from raw buffers, never from decoded strings.
 */
export class FrameReader {
  // Typed as the general Buffer: chunks from a stream may sit on any ArrayBufferLike.
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly onMessage: (msg: unknown) => void) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buf.subarray(0, headerEnd).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        // Not a frame header (stray log output): skip past it.
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const start = headerEnd + 4;
      const end = start + Number(m[1]);
      if (this.buf.length < end) return;
      const body = this.buf.subarray(start, end).toString("utf8");
      this.buf = this.buf.subarray(end);
      let msg: unknown;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }
}

/** An LSP frame for `msg`. */
export function frame(msg: unknown): string {
  const body = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}
