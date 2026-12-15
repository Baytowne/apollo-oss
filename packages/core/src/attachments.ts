import { createHash, randomBytes, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, fsync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AttachmentInfo } from "@apollo/protocol";
import { RpcError } from "./store.js";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Videos arrive through the chunked upload (`begin`/`chunk`/`finish`) and are never read whole into memory. */
export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
/** Largest `chunk` payload and largest `readRange` slice. */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
/** An upload with no chunk for this long is abandoned: its temp file is deleted. */
export const UPLOAD_IDLE_MS = 10 * 60_000;
const MAX_UPLOADS = 8;
const MAX_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
const ID = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BAD_NAME = /[\u0000-\u001f\u007f-\u009f/\\]/;
const TEXT_TYPES: Record<string, true> = { "text/plain": true, "text/markdown": true, "text/csv": true };
const latin = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString("latin1");
/** Binary types are accepted only when the bytes carry the matching signature. */
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => /^GIF8[79]a$/.test(latin(b, 0, 6)),
  "image/webp": (b) => latin(b, 0, 4) === "RIFF" && latin(b, 8, 12) === "WEBP",
  "application/pdf": (b) => latin(b, 0, 5) === "%PDF-",
};
/** ISO-BMFF box type at bytes 4-8; QuickTime files from older cameras may open with a box other than `ftyp`. */
const box = (b: Buffer) => (b.length >= 8 ? latin(b, 4, 8) : "");
const VIDEO_MAGIC: Record<string, (b: Buffer) => boolean> = {
  "video/mp4": (b) => box(b) === "ftyp",
  "video/quicktime": (b) => ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].includes(box(b)),
  "video/webm": (b) => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3,
};
export const VIDEO_TYPES = Object.keys(VIDEO_MAGIC);
export const isVideoType = (mimeType: string) => Object.hasOwn(VIDEO_MAGIC, mimeType);
const maxBytesFor = (mimeType: string) => (isVideoType(mimeType) ? MAX_VIDEO_BYTES : MAX_ATTACHMENT_BYTES);
/** True when the first bytes of a file carry the signature of a stored video type. Exported for tests. */
export function videoMagic(mimeType: string, head: Buffer): boolean {
  return isVideoType(mimeType) && VIDEO_MAGIC[mimeType](head);
}

function invalid(msg: string): never {
  throw new RpcError("invalid_params", msg);
}
function corrupt(msg: string): never {
  throw new RpcError("internal", `attachment store corrupt: ${msg}`);
}
const infoOf = (row: Row): AttachmentInfo => ({ id: row.id, name: row.name, mimeType: row.mime_type, size: row.size });
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
/** Strict UTF-8 decode; null when the bytes are not valid text (bad UTF-8 or NUL). */
function decodeText(bytes: Buffer): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return s.includes("\0") ? null : s;
  } catch {
    return null;
  }
}

interface Row {
  id: string;
  sha256: string;
  name: string;
  mime_type: string;
  size: number;
}

/** What upload analysis learnt about a stored video (`video.ts`); frames are ordinary JPEG attachments. */
export interface VideoInfo {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  codec: string | null;
  frames: { attachmentId: string; atSeconds: number }[];
  /** Why there are no (or fewer) frames: ffmpeg missing, failed or timed out. */
  note?: string;
}

interface Upload {
  name: string;
  mimeType: string;
  size: number;
  received: number;
  hash: Hash;
  /** First bytes, for the signature check. */
  head: Buffer;
  tmp: string;
  fd: number;
  touched: number;
}

function checkName(name: unknown): asserts name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > 255 || name === "." || name === ".." || BAD_NAME.test(name))
    invalid("attachment name must be 1-255 characters without path separators or control characters");
}

/**
 * Content-addressed attachment blobs under `<home>/blobs/<sha256>`; metadata lives in the
 * `attachments` table. Bytes never enter the event log: callers reference attachments by id.
 */
export class AttachmentStore {
  readonly dir: string;
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly uploads = new Map<string, Upload>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(home: string, db?: DatabaseSync) {
    this.dir = join(home, "blobs");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.realDir();
    this.ownsDb = !db;
    this.db = db ?? new DatabaseSync(join(this.dir, "index.sqlite"));
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL)",
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS video_info (attachment_id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    // Uploads live in memory: a temp file left by an earlier core process can never finish.
    for (const n of readdirSync(this.dir)) if (n.startsWith(".upload-")) rmSync(join(this.dir, n), { force: true });
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  /** Closes the metadata database only when this store opened it; unfinished uploads are deleted. */
  close(): void {
    clearInterval(this.sweeper);
    for (const id of [...this.uploads.keys()]) this.drop(id);
    if (this.ownsDb) this.db.close();
  }

  put(name: unknown, mimeType: unknown, dataBase64: unknown): AttachmentInfo {
    checkName(name);
    const mime = typeof mimeType === "string" ? mimeType.toLowerCase() : "";
    if (isVideoType(mime)) invalid("video attachments upload in chunks (attachment/begin, attachment/chunk, attachment/finish)");
    if (!Object.hasOwn(TEXT_TYPES, mime) && !Object.hasOwn(MAGIC, mime)) invalid(`unsupported attachment mimeType: ${String(mimeType).slice(0, 100)}`);
    if (typeof dataBase64 !== "string") invalid("dataBase64 must be a string");
    if (dataBase64.length > MAX_BASE64) invalid(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    if (dataBase64.length % 4 !== 0 || !BASE64.test(dataBase64)) invalid("dataBase64 is not strict base64");
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.toString("base64") !== dataBase64) invalid("dataBase64 is not canonical base64");
    if (bytes.length > MAX_ATTACHMENT_BYTES) invalid(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    if (Object.hasOwn(TEXT_TYPES, mime) ? decodeText(bytes) === null : !MAGIC[mime](bytes)) invalid(`attachment content does not match ${mime}`);

    const hash = sha256(bytes);
    // Blob bytes dedupe by content hash; the id also binds name and type so each upload keeps its own metadata.
    const id = sha256(`${hash}\0${mime}\0${name}`);
    if (!this.intact(hash, bytes.length)) this.writeBlob(hash, bytes);
    this.db
      .prepare("INSERT OR IGNORE INTO attachments (id, sha256, name, mime_type, size) VALUES (?, ?, ?, ?, ?)")
      .run(id, hash, name, mime, bytes.length);
    return { id, name, mimeType: mime, size: bytes.length };
  }

  /** Metadata plus integrity-checked bytes. Videos are refused: they are read by range or by path. */
  read(id: unknown): { info: AttachmentInfo; bytes: Buffer } {
    const row = this.row(id);
    if (isVideoType(row.mime_type)) invalid(`attachment ${row.id} is a video; read it in chunks (attachment/chunk-read)`);
    const bytes = this.readBlob(row.sha256, row.size);
    if (sha256(bytes) !== row.sha256) corrupt(`integrity check failed for ${row.id}`);
    return { info: infoOf(row), bytes };
  }

  /** Metadata of any attachment whose blob is present at its recorded size; bytes are not read or re-hashed. */
  info(id: unknown): AttachmentInfo {
    return this.blobFile(id).info;
  }

  /**
   * The stored blob's path and its SHA-256 (the blob's name), after the same symlink/containment and size checks as
   * `read`, for ffmpeg and copies.
   */
  blobFile(id: unknown): { info: AttachmentInfo; path: string; sha256: string } {
    const row = this.row(id);
    const path = this.blobPath(row.sha256) ?? corrupt(`blob ${row.sha256} is missing`);
    const size = lstatSync(path).size;
    if (size !== row.size) corrupt(`blob ${row.sha256} has size ${size}, expected ${row.size}`);
    return { info: infoOf(row), path, sha256: row.sha256 };
  }

  /** Up to `length` (at most `UPLOAD_CHUNK_BYTES`) bytes of an attachment from `offset`, for players and copies. */
  readRange(id: unknown, offset: unknown, length: unknown): Buffer {
    const row = this.row(id);
    if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) >= Math.max(row.size, 1)) invalid("offset is outside the attachment");
    if (!Number.isSafeInteger(length) || (length as number) < 1 || (length as number) > UPLOAD_CHUNK_BYTES) invalid(`length must be 1-${UPLOAD_CHUNK_BYTES}`);
    const from = offset as number;
    const path = this.blobPath(row.sha256) ?? corrupt(`blob ${row.sha256} is missing`);
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size !== row.size) corrupt(`blob ${row.sha256} has size ${st.size}, expected ${row.size}`);
      const buf = Buffer.alloc(Math.min(length as number, row.size - from));
      for (let off = 0; off < buf.length; ) {
        const n = readSync(fd, buf, off, buf.length - off, from + off);
        if (n === 0) corrupt(`blob ${row.sha256} truncated`);
        off += n;
      }
      return buf;
    } finally {
      closeSync(fd);
    }
  }

  /** Starts a chunked video upload; chunks follow in order, then `finish`. */
  begin(name: unknown, mimeType: unknown, size: unknown): { uploadId: string; chunkBytes: number } {
    checkName(name);
    const mime = typeof mimeType === "string" ? mimeType.toLowerCase() : "";
    if (!isVideoType(mime)) invalid(`chunked upload takes ${VIDEO_TYPES.join(", ")}, not ${String(mimeType).slice(0, 100)}`);
    if (!Number.isSafeInteger(size) || (size as number) < 1) invalid("size must be a positive integer");
    if ((size as number) > MAX_VIDEO_BYTES) invalid(`video exceeds ${MAX_VIDEO_BYTES} bytes (512 MB)`);
    this.sweep();
    if (this.uploads.size >= MAX_UPLOADS) invalid(`at most ${MAX_UPLOADS} uploads at once`);
    this.realDir();
    const uploadId = randomBytes(16).toString("hex");
    const tmp = join(this.dir, `.upload-${uploadId}`);
    const fd = openSync(tmp, "wx", 0o600);
    this.uploads.set(uploadId, { name, mimeType: mime, size: size as number, received: 0, hash: createHash("sha256"), head: Buffer.alloc(0), tmp, fd, touched: Date.now() });
    return { uploadId, chunkBytes: UPLOAD_CHUNK_BYTES };
  }

  /** Appends the next chunk; `offset` must be exactly the bytes received so far. */
  chunk(uploadId: unknown, offset: unknown, dataBase64: unknown): { received: number } {
    const u = this.upload(uploadId);
    if (offset !== u.received) invalid(`chunk out of order: expected offset ${u.received}`);
    if (typeof dataBase64 !== "string" || dataBase64.length === 0) invalid("dataBase64 must be a non-empty string");
    if (dataBase64.length > Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4) invalid(`chunk exceeds ${UPLOAD_CHUNK_BYTES} bytes`);
    if (dataBase64.length % 4 !== 0 || !BASE64.test(dataBase64)) invalid("dataBase64 is not strict base64");
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.length > UPLOAD_CHUNK_BYTES) invalid(`chunk exceeds ${UPLOAD_CHUNK_BYTES} bytes`);
    if (u.received + bytes.length > u.size) {
      this.drop(uploadId as string);
      invalid(`upload exceeds its declared size of ${u.size} bytes; it was aborted`);
    }
    if (u.head.length < 16) u.head = Buffer.concat([u.head, bytes.subarray(0, 16 - u.head.length)]);
    // Refuse a mislabelled file at its first chunk instead of after 512 MB.
    if (u.head.length >= 16 && u.received === 0 && !VIDEO_MAGIC[u.mimeType](u.head)) {
      this.drop(uploadId as string);
      invalid(`attachment content does not match ${u.mimeType}`);
    }
    // At the chunk's own position, so nothing a failed write left behind can shift later bytes; any write error ends
    // the upload, since how much of the chunk reached the file is unknown (the client starts over).
    try {
      for (let off = 0; off < bytes.length; ) off += writeSync(u.fd, bytes, off, bytes.length - off, u.received + off);
    } catch (e) {
      this.drop(uploadId as string);
      throw new RpcError("internal", `could not write the upload (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); it was aborted`);
    }
    u.hash.update(bytes);
    u.received += bytes.length;
    u.touched = Date.now();
    return { received: u.received };
  }

  /**
   * Verifies size (received and on disk) and signature, moves the file into the content-addressed store and records it
   * (same id scheme as `put`). The fsync and the re-upload check of an existing blob run off the event loop.
   */
  async finish(uploadId: unknown): Promise<AttachmentInfo> {
    const u = this.upload(uploadId);
    if (u.received !== u.size) invalid(`upload incomplete: ${u.received} of ${u.size} bytes`);
    if (!VIDEO_MAGIC[u.mimeType](u.head)) {
      this.drop(uploadId as string);
      invalid(`attachment content does not match ${u.mimeType}`);
    }
    this.uploads.delete(uploadId as string);
    let fdOpen = true;
    try {
      const onDisk = fstatSync(u.fd).size;
      if (onDisk !== u.size) throw new RpcError("internal", `upload file has ${onDisk} bytes, expected ${u.size}; it was aborted`);
      await new Promise<void>((resolve, reject) => fsync(u.fd, (e) => (e ? reject(e) : resolve())));
      closeSync(u.fd);
      fdOpen = false;
      const hash = u.hash.digest("hex");
      const id = sha256(`${hash}\0${u.mimeType}\0${u.name}`);
      this.realDir();
      if (await this.intactFile(hash, u.size)) rmSync(u.tmp, { force: true });
      else renameSync(u.tmp, join(this.dir, hash));
      this.db
        .prepare("INSERT OR IGNORE INTO attachments (id, sha256, name, mime_type, size) VALUES (?, ?, ?, ?, ?)")
        .run(id, hash, u.name, u.mimeType, u.size);
      return { id, name: u.name, mimeType: u.mimeType, size: u.size };
    } catch (e) {
      if (fdOpen) closeSync(u.fd);
      rmSync(u.tmp, { force: true });
      throw e;
    }
  }

  /** Deletes an unfinished upload; false when there was none (finished, expired or never started). */
  abort(uploadId: unknown): { aborted: boolean } {
    return { aborted: typeof uploadId === "string" && this.drop(uploadId) };
  }

  /** Deletes uploads idle for `UPLOAD_IDLE_MS`. Runs every minute and on each `begin`; public for tests. */
  sweep(now = Date.now()): void {
    for (const [id, u] of this.uploads) if (now - u.touched >= UPLOAD_IDLE_MS) this.drop(id);
  }

  setVideoInfo(id: string, info: VideoInfo): void {
    this.db.prepare("INSERT OR REPLACE INTO video_info (attachment_id, json) VALUES (?, ?)").run(id, JSON.stringify(info));
  }

  videoInfo(id: string): VideoInfo | null {
    const row = this.db.prepare("SELECT json FROM video_info WHERE attachment_id = ?").get(id) as { json: string } | undefined;
    try {
      return row ? (JSON.parse(row.json) as VideoInfo) : null;
    } catch {
      return null;
    }
  }

  private upload(uploadId: unknown): Upload {
    this.sweep();
    const u = typeof uploadId === "string" ? this.uploads.get(uploadId) : undefined;
    if (!u) throw new RpcError("not_found", "upload not found; it finished, was aborted or expired");
    return u;
  }

  private drop(uploadId: string): boolean {
    const u = this.uploads.get(uploadId);
    if (!u) return false;
    this.uploads.delete(uploadId);
    try {
      closeSync(u.fd);
    } catch {
      // already closed
    }
    rmSync(u.tmp, { force: true });
    return true;
  }

  private row(id: unknown): Row {
    if (typeof id !== "string" || !ID.test(id)) invalid("invalid attachment id");
    const row = this.db.prepare("SELECT id, sha256, name, mime_type, size FROM attachments WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new RpcError("not_found", `attachment not found: ${id}`);
    if (!ID.test(row.sha256) || !Number.isSafeInteger(row.size) || row.size < 0 || row.size > maxBytesFor(row.mime_type)) corrupt(`bad metadata for ${row.id}`);
    return row;
  }

  get(id: unknown): AttachmentInfo & { dataBase64: string } {
    const { info, bytes } = this.read(id);
    return { ...info, dataBase64: bytes.toString("base64") };
  }

  /** UTF-8 content of a text attachment. */
  text(id: unknown): string {
    const { info, bytes } = this.read(id);
    if (!Object.hasOwn(TEXT_TYPES, info.mimeType)) invalid(`attachment ${info.id} is not text (${info.mimeType})`);
    return decodeText(bytes) ?? corrupt(`invalid UTF-8 in ${info.id}`);
  }

  /** Real path of the blob directory; refuses a symlinked or non-directory `blobs`. */
  private realDir(): string {
    const st = lstatSync(this.dir);
    if (st.isSymbolicLink() || !st.isDirectory()) corrupt("blobs is not a plain directory");
    return realpathSync(this.dir);
  }

  /** Blob path after refusing symlinks and anything resolving outside the blob directory; null when absent. */
  private blobPath(hash: string): string | null {
    const real = this.realDir();
    const path = join(this.dir, hash);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isFile()) corrupt(`blob ${hash} is not a regular file`);
    if (realpathSync(path) !== join(real, hash)) corrupt(`blob ${hash} resolves outside the store`);
    return path;
  }

  private readBlob(hash: string, size: number): Buffer {
    const path = this.blobPath(hash) ?? corrupt(`blob ${hash} is missing`);
    // O_NOFOLLOW closes the lstat/open race where the platform supports it.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size !== size) corrupt(`blob ${hash} has size ${st.size}, expected ${size}`);
      const buf = Buffer.alloc(size);
      for (let off = 0; off < size; ) {
        const n = readSync(fd, buf, off, size - off, off);
        if (n === 0) corrupt(`blob ${hash} truncated`);
        off += n;
      }
      return buf;
    } finally {
      closeSync(fd);
    }
  }

  /** `intact` for large blobs: hashed in 1 MiB async reads, never loaded whole and never blocking the event loop. */
  private async intactFile(hash: string, size: number): Promise<boolean> {
    try {
      const path = this.blobPath(hash);
      if (!path) return false;
      const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await fh.stat()).size !== size) return false;
        const h = createHash("sha256");
        const buf = Buffer.alloc(1024 * 1024);
        for (let off = 0; off < size; ) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, off);
          if (bytesRead === 0) return false;
          h.update(buf.subarray(0, bytesRead));
          off += bytesRead;
        }
        return h.digest("hex") === hash;
      } finally {
        await fh.close();
      }
    } catch {
      return false;
    }
  }

  /** True when the blob exists and verifies; any damage means it gets rewritten. */
  private intact(hash: string, size: number): boolean {
    try {
      return sha256(this.readBlob(hash, size)) === hash;
    } catch {
      return false;
    }
  }

  private writeBlob(hash: string, bytes: Buffer): void {
    this.realDir();
    const tmp = join(this.dir, `.tmp-${randomBytes(8).toString("hex")}`);
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(this.dir, hash));
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}
