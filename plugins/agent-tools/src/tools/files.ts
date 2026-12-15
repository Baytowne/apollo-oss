import { checkImage, imageName, isStaleWrite, MAX_IMAGE_BYTES, sha256Hex, type ToolContext, type WriteFileOptions } from "@apollo/plugin-sdk";
import { int, resolvePath, str, tool } from "./util.js";

export { MAX_IMAGE_BYTES };

export const MAX_READ_BYTES = 512 * 1024;
export const DEFAULT_LINES = 2000;

export const readFile = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path"), ctx.projectRoot);
  const offset = int(input, "offset") ?? 1;
  const limit = int(input, "limit") ?? DEFAULT_LINES;
  const { text, truncated } = await ctx.runner.readFile(path, { maxBytes: MAX_READ_BYTES });
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) return { output: `(empty file ${path})`, locations: [path] };
  if (offset > lines.length) throw new Error(`offset ${offset} is past the end of ${path} (${lines.length} lines)`);
  const end = Math.min(lines.length, offset - 1 + limit);
  const out = lines.slice(offset - 1, end).map((line, i) => `${String(offset + i).padStart(6)}\t${line}`);
  if (end < lines.length) out.push(`[${lines.length - end} more lines; continue with offset=${end + 1}]`);
  if (truncated) out.push(`[file truncated at ${MAX_READ_BYTES / 1024} KiB]`);
  return { output: out.join("\n"), locations: [path] };
});

/**
 * Reads an image through the chat's runner (local or remote) so the model sees its pixels. The core stores the bytes as
 * a content-addressed chat attachment (blob hash = the sha256 reported here) and clients show it inline: a preview,
 * not a save. Nothing is written on the connection or the owner's device.
 */
export const viewImage = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path"), ctx.projectRoot);
  const img = checkImage(await ctx.runner.readFile(path, { encoding: "base64", maxBytes: MAX_IMAGE_BYTES }), path);
  return {
    output: `image: ${path}\nmimeType: ${img.mimeType}\nbytes: ${img.bytes.length}\nsha256: ${img.sha256}`,
    images: [{ name: imageName(path), mimeType: img.mimeType, dataBase64: img.dataBase64 }],
    locations: [path],
  };
});

/**
 * Stale-write guard: re-reads `path` immediately before a write and refuses when it no longer holds what this call read,
 * so a concurrent edit by the owner or another process is not silently overwritten. It narrows the race to the gap
 * between this check and the runner's write; no lock is taken, because other editors would not honour one.
 */
const staleError = (path: string) => new Error(`${path} changed since this call read it (another process or the owner edited it); nothing was written. Read it again and redo the change.`);

export async function assertUnchanged(ctx: ToolContext, path: string, seen: { text: string; size: number | null } | null): Promise<void> {
  const stale = () => staleError(path);
  const now = await ctx.runner.stat(path);
  if (!seen) {
    if (now) throw stale();
    return;
  }
  if (!now || (seen.size !== null && now.size !== seen.size)) throw stale();
  if ((await ctx.runner.readFile(path, { maxBytes: MAX_READ_BYTES })).text !== seen.text) throw stale();
}

/**
 * The runner-level precondition for what this call read (`WriteFileOptions.expectSha256`): `null` when the path did not
 * exist, the read bytes' SHA-256 otherwise. A runner that supports it re-checks inside its own write, closing most of the
 * gap `assertUnchanged` leaves; one that ignores the argument (an older runner plugin) still has `assertUnchanged`.
 * No precondition when the bytes are not known exactly: a truncated read, or text with U+FFFD (a lossy UTF-8 decode).
 */
export function readExpectation(seen: { text: string; truncated: boolean } | null): WriteFileOptions {
  if (!seen) return { expectSha256: null };
  if (seen.truncated || seen.text.includes("\uFFFD")) return {};
  return { expectSha256: sha256Hex(seen.text) };
}

/** `runner.writeFile` with the precondition; a runner's stale-write refusal reads like the guard's own. */
async function guardedWrite(ctx: ToolContext, path: string, text: string, opts: WriteFileOptions): Promise<void> {
  try {
    await ctx.runner.writeFile(path, text, opts);
  } catch (e) {
    if (isStaleWrite(e)) throw staleError(path);
    throw e;
  }
}

const COMPACT_DIFF_THRESHOLD = 16 * 1024;
const DIFF_CONTEXT_LINES = 6;
const MAX_DIFF_SIDE_CHARS = 32 * 1024;

/**
 * Bounds stored diff payloads for large files: small files keep exact full text; large files keep only the changed
 * line range plus surrounding context lines so a 1-line edit to a 300 KiB file stores ~2 KiB instead of ~600 KiB
 * duplicated across SQLite items and events.
 */
export function compactDiff(oldText: string, newText: string): { oldText: string; newText: string } {
  if (oldText.length + newText.length <= COMPACT_DIFF_THRESHOLD) return { oldText, newText };
  if (oldText === "") {
    return {
      oldText: "",
      newText: newText.length > MAX_DIFF_SIDE_CHARS ? `${newText.slice(0, MAX_DIFF_SIDE_CHARS)}\n…[${newText.length - MAX_DIFF_SIDE_CHARS} chars omitted]` : newText,
    };
  }
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let tail = 0;
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lo = Math.max(0, start - DIFF_CONTEXT_LINES);
  const hiA = Math.min(a.length, a.length - tail + DIFF_CONTEXT_LINES);
  const hiB = Math.min(b.length, b.length - tail + DIFF_CONTEXT_LINES);
  const clip = (s: string) => (s.length > MAX_DIFF_SIDE_CHARS ? `${s.slice(0, MAX_DIFF_SIDE_CHARS)}\n…[${s.length - MAX_DIFF_SIDE_CHARS} chars omitted]` : s);
  return { oldText: clip(a.slice(lo, hiA).join("\n")), newText: clip(b.slice(lo, hiB).join("\n")) };
}

export const writeFile = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path"), ctx.projectRoot);
  const content = str(input, "content");
  const existing = await ctx.runner.stat(path);
  if (existing?.kind === "dir") throw new Error(`${path} is a directory`);
  const read = existing ? await ctx.runner.readFile(path, { maxBytes: MAX_READ_BYTES }) : null;
  const oldText = read?.text ?? "";
  await assertUnchanged(ctx, path, existing ? { text: oldText, size: existing.size } : null);
  await guardedWrite(ctx, path, content, readExpectation(read && { text: read.text, truncated: read.truncated }));
  return {
    output: `${existing ? "Overwrote" : "Created"} ${path} (${Buffer.byteLength(content)} bytes)`,
    content: [{ type: "diff", path, ...compactDiff(oldText, content) }],
    locations: [path],
  };
});

export const editFile = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path"), ctx.projectRoot);
  const oldString = str(input, "old_string");
  const newString = str(input, "new_string");
  if (oldString === "") throw new Error("old_string must not be empty");
  if (oldString === newString) throw new Error("old_string and new_string are identical");
  const { text, truncated } = await ctx.runner.readFile(path, { maxBytes: MAX_READ_BYTES });
  if (truncated) throw new Error(`${path} exceeds ${MAX_READ_BYTES / 1024} KiB; edit it with write_file or bash`);
  const count = text.split(oldString).length - 1;
  if (count === 0) throw new Error(`old_string not found in ${path}`);
  if (count > 1) throw new Error(`old_string matches ${count} times in ${path}; include more surrounding context so it matches exactly once`);
  const index = text.indexOf(oldString);
  const newText = text.slice(0, index) + newString + text.slice(index + oldString.length);
  await assertUnchanged(ctx, path, { text, size: null });
  await guardedWrite(ctx, path, newText, readExpectation({ text, truncated }));
  const line = text.slice(0, index).split("\n").length;
  return {
    output: `Edited ${path} at line ${line}`,
    content: [{ type: "diff", path, ...compactDiff(text, newText) }],
    locations: [path],
  };
});

export const listDir = tool(async (input, ctx) => {
  const path = resolvePath(str(input, "path", true) ?? ".", ctx.projectRoot);
  const entries = await ctx.runner.listDir(path);
  entries.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
  const out = entries.map((e) =>
    e.kind === "dir" ? `${e.name}/` : e.size === null ? e.name : `${e.name}\t${e.size} bytes`,
  );
  return { output: out.length ? out.join("\n") : `(empty directory ${path})`, locations: [path] };
});
