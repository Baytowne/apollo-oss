import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AttachmentStore, MAX_ATTACHMENT_BYTES } from "../attachments.js";
import { Store } from "../store.js";

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR-body")]);

function withHome(fn: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "apollo-att-"));
  try {
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const blobFiles = (home: string) => readdirSync(join(home, "blobs")).filter((n) => /^[0-9a-f]{64}$/.test(n));

test("text round trip with dedupe by content hash", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      const a = s.put("notes.md", "text/markdown", b64("héllo\n"));
      assert.deepEqual(a, { id: a.id, name: "notes.md", mimeType: "text/markdown", size: Buffer.byteLength("héllo\n") });
      assert.deepEqual(s.put("notes.md", "TEXT/Markdown", b64("héllo\n")), a);
      const b = s.put("copy.txt", "text/plain", b64("héllo\n"));
      assert.notEqual(b.id, a.id);
      assert.equal(blobFiles(home).length, 1);
      assert.equal(s.text(a.id), "héllo\n");
      assert.deepEqual(s.get(b.id), { ...b, dataBase64: b64("héllo\n") });
      assert.equal(readdirSync(join(home, "blobs")).some((n) => n.startsWith(".tmp-")), false);
    } finally {
      s.close();
    }
  }));

test("image requires matching signature and is not readable as text", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      const img = s.put("a.png", "image/png", b64(PNG));
      assert.deepEqual(s.read(img.id).bytes, PNG);
      assert.throws(() => s.text(img.id), { code: "invalid_params" });
      assert.throws(() => s.put("b.png", "image/png", b64("not a png")), { code: "invalid_params" });
      assert.throws(() => s.put("c.pdf", "application/pdf", b64("hello")), { code: "invalid_params" });
      assert.equal(s.put("d.pdf", "application/pdf", b64("%PDF-1.7\n")).size, 9);
    } finally {
      s.close();
    }
  }));

test("rejects bad names, types, base64 and text", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      const ok = b64("x");
      for (const name of ["", ".", "..", "a/b", "a\\b", "a\nb", "a\u0000b", "x".repeat(256), 7])
        assert.throws(() => s.put(name, "text/plain", ok), { code: "invalid_params" }, String(name));
      for (const mime of ["application/x-sh", "text/html", "image/svg+xml", "text/plain; charset=utf-8", null])
        assert.throws(() => s.put("a", mime, ok), { code: "invalid_params" }, String(mime));
      for (const data of ["eA", "eA=", "e A==", "eA==\n", "eA-_", "QR==", "=eA=", 5])
        assert.throws(() => s.put("a", "text/plain", data), { code: "invalid_params" }, String(data));
      assert.throws(() => s.put("a", "text/plain", b64(Buffer.from([0xff, 0xfe]))), { code: "invalid_params" });
      assert.throws(() => s.put("a", "text/plain", b64("a\0b")), { code: "invalid_params" });
      assert.equal(blobFiles(home).length, 0);
    } finally {
      s.close();
    }
  }));

test("oversize payloads are refused before storage", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      assert.equal(s.put("max.txt", "text/plain", b64(Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x61))).size, MAX_ATTACHMENT_BYTES);
      assert.throws(() => s.put("big.txt", "text/plain", b64(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61))), { code: "invalid_params" });
      assert.throws(() => s.put("big.txt", "text/plain", "A".repeat(MAX_ATTACHMENT_BYTES * 2)), { code: "invalid_params" });
      assert.equal(blobFiles(home).length, 1);
    } finally {
      s.close();
    }
  }));

test("malicious and unknown ids", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      const a = s.put("a.txt", "text/plain", b64("a"));
      for (const id of ["../index.sqlite", "..\\x", a.id.toUpperCase(), `${a.id}/`, `${a.id.slice(0, 63)}`, "index.sqlite", "", null, 1])
        assert.throws(() => s.get(id), { code: "invalid_params" }, String(id));
      assert.throws(() => s.get("0".repeat(64)), { code: "not_found" });
      // A raw blob hash is not an attachment id.
      assert.throws(() => s.get(sha(Buffer.from("a"))), { code: "not_found" });
    } finally {
      s.close();
    }
  }));

test("corrupt, truncated, missing and symlinked blobs fail integrity and heal on re-put", () =>
  withHome((home) => {
    const s = new AttachmentStore(home);
    try {
      const data = Buffer.from("payload");
      const a = s.put("a.txt", "text/plain", b64(data));
      const blob = join(home, "blobs", sha(data));
      writeFileSync(blob, "PAYLOAD");
      assert.throws(() => s.get(a.id), { code: "internal" });
      writeFileSync(blob, "pay");
      assert.throws(() => s.get(a.id), { code: "internal" });
      rmSync(blob);
      assert.throws(() => s.text(a.id), { code: "internal" });
      assert.deepEqual(s.put("a.txt", "text/plain", b64(data)), a);
      assert.equal(s.text(a.id), "payload");

      const outside = join(home, "outside.txt");
      writeFileSync(outside, "payload");
      rmSync(blob);
      try {
        symlinkSync(outside, blob);
      } catch {
        return; // Symlink creation needs privileges on some Windows hosts.
      }
      assert.throws(() => s.get(a.id), { code: "internal" });
    } finally {
      s.close();
    }
  }));

test("metadata survives restart; shared db gets no event log entries", () =>
  withHome((home) => {
    const first = new AttachmentStore(home);
    const a = first.put("a.txt", "text/plain", b64("persist"));
    first.close();
    const second = new AttachmentStore(home);
    try {
      assert.equal(second.text(a.id), "persist");
    } finally {
      second.close();
    }

    const store = new Store(join(home, "core.db"));
    try {
      const shared = new AttachmentStore(home, store.db);
      const before = store.seq();
      const b = shared.put("b.txt", "text/plain", b64("secret bytes"));
      assert.equal(store.seq(), before);
      const rows = store.db.prepare("SELECT * FROM attachments").all();
      assert.deepEqual(Object.keys(rows[0] ?? {}).sort(), ["id", "mime_type", "name", "sha256", "size"]);
      assert.equal(JSON.stringify(rows).includes("secret"), false);
      shared.close();
      const db = new DatabaseSync(join(home, "core.db"));
      assert.equal(new AttachmentStore(home, db).text(b.id), "secret bytes");
      db.close();
    } finally {
      store.db.close();
    }
  }));
