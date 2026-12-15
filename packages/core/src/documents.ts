import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { extname, isAbsolute, normalize } from "node:path";
import { RpcError } from "./store.js";

export const MAX_DOCUMENT_BYTES = 512 * 1024;
const TEXT_EXTENSIONS = new Set((
  ".md .markdown .mdx .txt .text .log .json .jsonl .yaml .yml .toml .ini .cfg .conf .csv .tsv " +
  ".xml .html .htm .svg .css .scss .sass .js .jsx .ts .tsx .mjs .cjs .sql .py .sh .bash .zsh " +
  ".ps1 .bat .cmd .rs .go .java .c .cpp .h .hpp .cs .swift .kt .lua .luau .rb .php .r .vue .svelte"
).split(" "));

function fileError(cause: unknown): never {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new RpcError("not_found", "Document not found.");
  if (code === "EACCES" || code === "EPERM") throw new RpcError("invalid_params", "This document cannot be read: permission denied.");
  if (code === "EISDIR" || code === "ENXIO") throw new RpcError("invalid_params", "Document must be a regular file.");
  throw new RpcError("internal", "Could not read this document. Try again.");
}

/** Host-native paths only. Bytes stay out of events/logs and HTML/scripts are returned as inert text. */
export async function readDocument(input: unknown): Promise<{ path: string; text: string }> {
  if (typeof input !== "string" || !isAbsolute(input) || /[\x00-\x1f\x7f]/.test(input))
    throw new RpcError("invalid_params", "Document path must be an absolute path on this computer.");
  const path = normalize(input);
  const extension = extname(path).toLowerCase();
  if (extension && !TEXT_EXTENSIONS.has(extension))
    throw new RpcError("invalid_params", "Unsupported document type. Open a Markdown, text, or source file.");
  const check = (info: { isFile(): boolean; size: number }) => {
    if (!info.isFile()) throw new RpcError("invalid_params", "Document must be a regular file.");
    if (info.size > MAX_DOCUMENT_BYTES) throw new RpcError("invalid_params", "Document is too large. The preview limit is 512 KiB.");
  };
  check(await stat(path).catch(fileError));
  // Nonblocking open prevents a swapped-in FIFO from hanging between stat and open; fstat checks the actual handle.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(fileError);
  try {
    check(await handle.stat());
    // Read one extra byte to detect growth without ever allocating/reading an unbounded file.
    const bytes = Buffer.alloc(MAX_DOCUMENT_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_DOCUMENT_BYTES) throw new RpcError("invalid_params", "Document is too large. The preview limit is 512 KiB.");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)); }
    catch { throw new RpcError("invalid_params", "Unsupported document encoding. The preview requires UTF-8 text."); }
    if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text))
      throw new RpcError("invalid_params", "This file contains binary data. Only text documents can be previewed.");
    return { path, text };
  } catch (cause) {
    if (cause instanceof RpcError) throw cause;
    return fileError(cause);
  } finally {
    await handle.close();
  }
}
