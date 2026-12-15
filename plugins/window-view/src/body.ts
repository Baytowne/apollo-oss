export async function bounded(res: Response, limit: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("window helper returned no body");
  const chunks: Uint8Array[] = [];
  let size = 0, finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      size += value.byteLength;
      if (size > limit) throw new Error("window helper response too large");
      chunks.push(value);
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}
