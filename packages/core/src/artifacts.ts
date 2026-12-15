// Apollo artifacts: self-contained HTML pages an agent publishes for the owner to open inside Apollo (desktop/web
// Artifacts pane, iPhone Artifacts sheet), whatever model runs the chat. The page is read from the chat's execution
// connection, copied into a content-addressed blob under `<home>/blobs/artifacts/`, and announced by a durable
// `artifact/published` event in the owning chat's log (store.ts projects it into `artifacts_v1`). The HTML never enters
// the event log. Clients render it only in a sandbox with no network and an opaque origin.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Runner, ToolDefinition, ToolResult } from "@apollo/plugin-sdk";
import type { ArtifactSummary, ArtifactVersion, Thread, ThreadId, ToolTier } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import { RpcError, type Store } from "./store.js";

/** Largest page Apollo stores, in UTF-8 bytes. */
export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
/** Characters of HTML one `read` returns to the model; the rest pages with `offset`. Below the tool output cap. */
export const ARTIFACT_READ_CHARS = 60_000;
/** Most external URLs recorded per version. */
export const MAX_EXTERNAL = 20;
const MAX_TITLE = 120;
const ID = /^art_[0-9a-f]{16}$/;
const HASH = /^[0-9a-f]{64}$/;
const HTML_EXT = /\.html?$/i;
export const ARTIFACT_LINK_PREFIX = "apollo://artifact/";

/** The link clients open in their Artifacts view (`apollo://artifact/<id>`, optionally `?v=<version>`). */
export const artifactUrl = (id: string, version?: number) => `${ARTIFACT_LINK_PREFIX}${id}${version ? `?v=${version}` : ""}`;

export const ARTIFACT_TOOL: ToolDefinition = {
  name: "artifact",
  description:
    "Publish a self-contained HTML page as an Apollo artifact the owner opens inside Apollo (the Artifacts pane on desktop/web, the Artifacts sheet on iPhone), or list and read this chat's artifacts. " +
    "publish reads an .html or .htm file (UTF-8, at most 2 MB) from this chat's execution connection (relative paths resolve against the project root) and stores a copy in Apollo; a card in the chat opens it. " +
    "Publishing again with the id it returned adds a version (v2, v3…) of the same artifact instead of a new one. " +
    "Inline CSS and JavaScript run, but the viewer is sandboxed with no network and no access to Apollo: external scripts, styles, fonts, images, fetches and links do not load, so inline everything or use data: URLs (the result lists any http(s) URLs the page references). " +
    "list returns this chat's artifacts and their versions; read returns a stored version's HTML (60,000 characters per call; page with offset) so you can revise it. " +
    "The result's url (apollo://artifact/<id>) opens the artifact when written as a link in a reply. Publishing is showing, not saving: nothing is written to the owner's device or Downloads.",
  tier: "write",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["publish", "list", "read"], description: "publish a file, list this chat's artifacts, or read one's stored HTML." },
      path: { type: "string", description: "publish: the .html/.htm file on this chat's execution connection." },
      title: { type: "string", maxLength: MAX_TITLE, description: "publish: the title the owner sees. Default: the page's <title>, else the file name; a new version keeps the previous title unless given." },
      id: { type: "string", description: "publish: an existing artifact's id, to add a version. read: the artifact to read." },
      version: { type: "integer", minimum: 1, description: "read: the version to read. Default: the newest." },
      offset: { type: "integer", minimum: 0, description: "read: character offset to continue from. Default 0." },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/** publish needs the owner's normal approval policy (write); list and read only look (read). */
export function artifactTier(input: unknown): ToolTier {
  return isRecord(input) && (input.action === "list" || input.action === "read") ? "read" : "write";
}

/**
 * The chat whose artifacts these are: the root of an agent tree (subagents and vibe workers are lineage "subagent"), so
 * an agent's page shows in the chat the owner watches and its agents can revise each other's. Forks are their own chat.
 */
export function owningThread(store: Store, thread: Thread): Thread {
  let t = thread;
  const seen = new Set<ThreadId>();
  while (t.lineageKind === "subagent" && t.parentThreadId && !seen.has(t.id)) {
    seen.add(t.id);
    const parent = store.getThread(t.parentThreadId);
    if (!parent) break;
    t = parent;
  }
  return t;
}

/**
 * URLs a page would load from or link to: http(s) anywhere, and protocol-relative `//host` in an attribute or `url(`.
 * XML namespace and doctype URLs (w3.org) are names, not loads, and are left out.
 */
export function externalRefs(html: string): string[] {
  const out = new Set<string>();
  const re = /(?:\bhttps?:\/\/|(?<=["'(=]\s*)\/\/(?=[a-z0-9-]+(?:\.[a-z0-9-]+)+[/:"'?#)]))[^\s"'<>()`\\]+/gi;
  for (const m of html.matchAll(re)) {
    const url = m[0].replace(/[.,;]+$/, "");
    if (/^(?:https?:)?\/\/(?:www\.)?w3\.org\//i.test(url)) continue;
    out.add(url.length > 300 ? url.slice(0, 300) : url);
    if (out.size >= MAX_EXTERNAL) break;
  }
  return [...out];
}

/** The page's own `<title>`, unescaped for the common entities. */
function pageTitle(html: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 64 * 1024));
  const text = m?.[1]?.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  return text ? text : null;
}

const cleanTitle = (s: string) => {
  const t = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return [...t].length > MAX_TITLE ? `${[...t].slice(0, MAX_TITLE - 1).join("")}…` : t;
};

const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const isAbsolutePath = (p: string) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);
function resolveOn(path: string, projectRoot: string | null): string {
  if (isAbsolutePath(path)) return path;
  if (!projectRoot) throw new Error(`${path} is relative and this chat has no project folder; give an absolute path`);
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return `${projectRoot.replace(/[\\/]+$/, "")}${sep}${path.replace(/^\.[\\/]/, "")}`;
}

/** Strict UTF-8 without NUL; null otherwise. A leading BOM is dropped. */
function decodeHtml(bytes: Buffer): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return s.includes("\0") ? null : s;
  } catch {
    return null;
  }
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Blob store and queries. Writes go through `store.appendEvent`, so the projection and the log never disagree. */
export class ArtifactStore {
  readonly dir: string;

  constructor(home: string, private readonly store: Store) {
    this.dir = join(home, "blobs", "artifacts");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Every version of one artifact, oldest first; empty when unknown. */
  versions(id: string): ArtifactVersion[] {
    const rows = this.store.db.prepare("SELECT json FROM artifacts_v1 WHERE id = ? ORDER BY version").all(id) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as ArtifactVersion);
  }

  /** A chat's artifacts, the most recently published first. */
  list(threadId: ThreadId): ArtifactSummary[] {
    const rows = this.store.db.prepare("SELECT json FROM artifacts_v1 WHERE thread_id = ? ORDER BY id, version").all(threadId) as { json: string }[];
    const byId = new Map<string, ArtifactVersion[]>();
    for (const r of rows) {
      const v = JSON.parse(r.json) as ArtifactVersion;
      byId.set(v.id, [...(byId.get(v.id) ?? []), v]);
    }
    return [...byId.values()]
      .map((versions) => ({ id: versions[0]!.id, threadId, title: versions.at(-1)!.title, versions }))
      .sort((a, b) => b.versions.at(-1)!.at.localeCompare(a.versions.at(-1)!.at) || a.id.localeCompare(b.id));
  }

  /** One version (default the newest) with its HTML, integrity-checked. */
  get(id: unknown, version?: unknown): { artifact: ArtifactVersion; versions: ArtifactVersion[]; html: string } {
    if (typeof id !== "string" || !ID.test(id)) throw new RpcError("invalid_params", "id must be an artifact id (art_…)");
    if (version !== undefined && (!Number.isSafeInteger(version) || (version as number) < 1)) throw new RpcError("invalid_params", "version must be a positive integer");
    const versions = this.versions(id);
    if (!versions.length) throw new RpcError("not_found", `no artifact ${id}`);
    const artifact = version === undefined ? versions.at(-1)! : versions.find((v) => v.version === version);
    if (!artifact) throw new RpcError("not_found", `${id} has no version ${String(version)} (newest is v${versions.at(-1)!.version})`);
    return { artifact, versions, html: this.readBlob(artifact.sha256, artifact.bytes) };
  }

  /**
   * Stores `html` as the next version of `id` (or a new artifact) in `owner`'s list and appends the event. Synchronous
   * from the version count to the append, so two publishes of one id cannot take the same number.
   */
  publish(input: { owner: Thread; by: Thread; html: string; path: string; title?: string; id?: string }): ArtifactVersion {
    const bytes = Buffer.from(input.html, "utf8");
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error(`the page is ${bytes.length} bytes; the limit is ${MAX_ARTIFACT_BYTES} (2 MB)`);
    let id = input.id;
    let previous: ArtifactVersion | undefined;
    if (id !== undefined) {
      if (!ID.test(id)) throw new Error(`${id} is not an artifact id (art_…); omit id to publish a new artifact`);
      const versions = this.versions(id);
      previous = versions.at(-1);
      if (!previous || previous.threadId !== input.owner.id) throw new Error(`no artifact ${id} in this chat; call artifact with action "list" to see its ids, or omit id to publish a new one`);
    } else id = `art_${randomBytes(8).toString("hex")}`;
    const title = cleanTitle(input.title ?? "") || previous?.title || cleanTitle(pageTitle(input.html) ?? "") || fileName(input.path);
    const hash = sha256(bytes);
    this.writeBlob(hash, bytes);
    const artifact: ArtifactVersion = {
      id,
      threadId: input.owner.id,
      publishedBy: input.by.id,
      title,
      version: (previous?.version ?? 0) + 1,
      bytes: bytes.length,
      sha256: hash,
      at: new Date().toISOString(),
      path: input.path,
      external: externalRefs(input.html),
    };
    this.store.appendEvent({ type: "artifact/published", ...artifact });
    return artifact;
  }

  private blobPath(hash: string): string {
    if (!HASH.test(hash)) throw new RpcError("internal", "artifact store corrupt: bad hash");
    return join(this.dir, `${hash}.html`);
  }

  private readBlob(hash: string, size: number): string {
    const path = this.blobPath(hash);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) throw new RpcError("internal", `artifact store corrupt: blob ${hash} is missing`);
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fstatSync(fd).size !== size) throw new RpcError("internal", `artifact store corrupt: blob ${hash} has the wrong size`);
      const buf = Buffer.alloc(size);
      for (let off = 0; off < size; ) {
        const n = readSync(fd, buf, off, size - off, off);
        if (n === 0) throw new RpcError("internal", `artifact store corrupt: blob ${hash} truncated`);
        off += n;
      }
      if (sha256(buf) !== hash) throw new RpcError("internal", `artifact store corrupt: integrity check failed for ${hash}`);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  }

  /** Content-addressed: an intact blob is kept, anything else is (re)written through a temp file and rename. */
  private writeBlob(hash: string, bytes: Buffer): void {
    try {
      this.readBlob(hash, bytes.length);
      return;
    } catch {
      // absent or damaged: write it
    }
    const tmp = join(this.dir, `.tmp-${randomBytes(8).toString("hex")}`);
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.blobPath(hash));
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}

const fail = (output: string): ToolResult => ({ output: `Error: ${output}`, isError: true });

/** Core `artifact` tool for `thread` (whose list is its owning chat's), reading files through the turn's `runner`. */
export async function runArtifactTool(artifacts: ArtifactStore, store: Store, thread: Thread, input: unknown, runner: Runner): Promise<ToolResult> {
  if (!isRecord(input)) return fail("input must be an object.");
  const allowed = new Set(["action", "path", "title", "id", "version", "offset"]);
  const extra = Object.keys(input).filter((k) => !allowed.has(k));
  if (extra.length) return fail(`unexpected parameter ${extra.join(", ")}.`);
  const owner = owningThread(store, store.getThread(thread.id) ?? thread);
  const action = input.action;
  if (action === "list") {
    const list = artifacts.list(owner.id).map((a) => ({
      id: a.id, title: a.title, url: artifactUrl(a.id),
      versions: a.versions.map((v) => ({ version: v.version, title: v.title, bytes: v.bytes, at: v.at, path: v.path, ...(v.publishedBy !== owner.id ? { publishedBy: v.publishedBy } : {}), ...(v.external.length ? { external: v.external.length } : {}) })),
    }));
    return { output: JSON.stringify({ artifacts: list }) };
  }
  if (action === "read") {
    if (typeof input.id !== "string") return fail("read needs the artifact's id.");
    if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || (input.offset as number) < 0)) return fail("offset must be a non-negative integer.");
    let got;
    try {
      got = artifacts.get(input.id, input.version);
    } catch (e) {
      return fail((e as Error).message);
    }
    if (got.artifact.threadId !== owner.id) return fail(`no artifact ${input.id} in this chat.`);
    const offset = (input.offset as number | undefined) ?? 0;
    const text = got.html.slice(offset, offset + ARTIFACT_READ_CHARS);
    const end = offset + text.length;
    const head = `${got.artifact.title} · ${got.artifact.id} v${got.artifact.version} of ${got.versions.length} · ${got.html.length} characters · from ${got.artifact.path}`;
    const tail = end < got.html.length ? `\n[characters ${offset}–${end} of ${got.html.length}; continue with offset=${end}]` : "";
    return { output: `${head}\n${text}${tail}` };
  }
  if (action !== "publish") return fail('action must be "publish", "list" or "read".');
  if (typeof input.path !== "string" || !input.path.trim()) return fail("publish needs the path of an .html or .htm file.");
  if (input.title !== undefined && typeof input.title !== "string") return fail("title must be text.");
  if (input.id !== undefined && typeof input.id !== "string") return fail("id must be an artifact id (art_…).");
  if (input.version !== undefined || input.offset !== undefined) return fail("version and offset are for read; publish always adds the next version.");
  // A wrong id is refused before anything is read from the connection.
  if (input.id !== undefined) {
    if (!ID.test(input.id)) return fail(`${input.id} is not an artifact id (art_…); omit id to publish a new artifact.`);
    if (artifacts.versions(input.id).at(-1)?.threadId !== owner.id) return fail(`no artifact ${input.id} in this chat; call artifact with action "list" to see its ids, or omit id to publish a new one.`);
  }
  let path: string;
  try {
    path = resolveOn(input.path.trim(), thread.projectRoot);
  } catch (e) {
    return fail((e as Error).message);
  }
  if (!HTML_EXT.test(path)) return fail(`${path} is not an .html or .htm file; an artifact is one self-contained HTML page.`);
  let html: string;
  try {
    const st = await runner.stat(path);
    if (!st) return fail(`${path} does not exist on this chat's connection.`);
    if (st.kind !== "file") return fail(`${path} is not a file.`);
    if (st.size > MAX_ARTIFACT_BYTES) return fail(`${path} is ${st.size} bytes; the limit is ${MAX_ARTIFACT_BYTES} bytes (2 MB). Inline less, or compress images.`);
    const read = await runner.readFile(path, { encoding: "base64", maxBytes: MAX_ARTIFACT_BYTES });
    if (read.truncated) return fail(`${path} is over the ${MAX_ARTIFACT_BYTES} byte (2 MB) limit.`);
    const decoded = decodeHtml(Buffer.from(read.text, "base64"));
    if (decoded === null) return fail(`${path} is not UTF-8 text.`);
    html = decoded;
  } catch (e) {
    return fail(`could not read ${path}: ${(e as Error).message}`);
  }
  if (!html.trim()) return fail(`${path} is empty.`);
  let artifact: ArtifactVersion;
  try {
    artifact = artifacts.publish({ owner, by: thread, html, path, ...(input.title !== undefined ? { title: input.title } : {}), ...(input.id !== undefined ? { id: input.id } : {}) });
  } catch (e) {
    return fail((e as Error).message);
  }
  const note = artifact.external.length
    ? `The page references ${artifact.external.length} external URL${artifact.external.length === 1 ? "" : "s"}; the viewer has no network, so they will not load (the owner sees a warning). Inline them or use data: URLs, then publish again with this id.`
    : "Inline CSS and JavaScript run in the viewer; it has no network.";
  return {
    output: JSON.stringify({
      id: artifact.id, title: artifact.title, version: artifact.version, url: artifactUrl(artifact.id), bytes: artifact.bytes,
      ...(artifact.external.length ? { external: artifact.external } : {}),
      note: `Published v${artifact.version}. A card in the chat opens it; publish again with id "${artifact.id}" to add a version. ${note}`,
    }),
    locations: [path],
  };
}
