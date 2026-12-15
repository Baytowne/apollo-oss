import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import type { AttachmentInfo } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { useApp } from "../context";
import { AttachmentVideo, Icon, Modal, errorText } from "./common";
import { frameSource } from "./video-frames";

/** Mirrors the core `attachment/put` ingress cap and the per-prompt attachment limit. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Mirrors the core's chunked video upload cap (`attachment/begin`). */
export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
/** Raw bytes per `attachment/chunk`; the core takes at most 4 MiB. */
export const VIDEO_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;

const BY_EXTENSION: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};
export const ACCEPT = Object.keys(BY_EXTENSION).map((e) => `.${e}`).join(",");
export const isVideo = (mimeType: string) => mimeType.startsWith("video/");

/** Browsers report "" or vendor types for some files (Windows reports CSV as application/vnd.ms-excel), so fall back to the extension. */
function mimeOf(file: File): string | null {
  if (Object.values(BY_EXTENSION).includes(file.type)) return file.type;
  const ext = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  return (ext && BY_EXTENSION[ext]) || null;
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function readBase64(file: Blob & { name?: string }): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const r = new FileReader();
  r.onload = () => {
    const url = String(r.result);
    resolve(url.slice(url.indexOf(",") + 1));
  };
  r.onerror = () => reject(r.error ?? new Error(`Could not read ${file.name ?? "the file"}`));
  r.readAsDataURL(file);
  return promise;
}

/** A picked file; `id` is null while its upload is in flight. `progress` (0–1) is a video's chunked upload. */
export interface Attachment { key: number; name: string; size: number; id: string | null; preview?: string; video?: boolean; progress?: number }

let nextKey = 0;
/** Chips removed while their video still uploads: the upload stops and is aborted on the core. */
const cancelled = new Set<number>();

/**
 * A video through the chunked upload: `attachment/begin`, then the still frames this browser takes itself (each an
 * `attachment/put` JPEG; skipped when it cannot decode the video), 4 MiB `attachment/chunk`s in order, and
 * `attachment/finish` with those frames (without them the core takes its own with ffmpeg where it has it). Any failure
 * or `stop()` aborts it on the core; a stopped upload resolves null.
 */
export async function uploadVideo(call: Call, file: File, mimeType: string, onProgress: (sent: number) => void, stop: () => boolean = () => false): Promise<AttachmentInfo | null> {
  const { uploadId, chunkBytes } = await call("attachment/begin", { name: file.name, mimeType, size: file.size });
  const step = Math.min(chunkBytes || VIDEO_CHUNK_BYTES, VIDEO_CHUNK_BYTES);
  try {
    const shot = await frameSource.extract(file).catch(() => null);
    const frames: { attachmentId: string; atSeconds: number }[] = [];
    for (const [i, f] of (shot?.frames ?? []).entries()) {
      try {
        const frame = await call("attachment/put", { name: `${file.name.slice(0, 200)} frame ${i + 1} at ${f.atSeconds}s.jpg`, mimeType: "image/jpeg", dataBase64: await readBase64(f.blob) });
        frames.push({ attachmentId: frame.id, atSeconds: f.atSeconds });
      } catch {
        // A frame that does not upload drops out; the core fills in with ffmpeg when none arrive.
      }
    }
    for (let offset = 0; offset < file.size; offset += step) {
      if (stop()) {
        await call("attachment/abort", { uploadId }).catch(() => {});
        return null;
      }
      const dataBase64 = await readBase64(file.slice(offset, Math.min(file.size, offset + step)));
      const { received } = await call("attachment/chunk", { uploadId, offset, dataBase64 });
      onProgress(received);
    }
    if (stop()) {
      await call("attachment/abort", { uploadId }).catch(() => {});
      return null;
    }
    const facts = frames.length && shot ? { frames, width: shot.width, height: shot.height, ...(shot.durationSeconds ? { durationSeconds: shot.durationSeconds } : {}) } : {};
    const { video: _video, ...info } = await call("attachment/finish", { uploadId, ...facts });
    return info;
  } catch (e) {
    await call("attachment/abort", { uploadId }).catch(() => {});
    throw e;
  }
}

/** The chips and an update-only setter, so they can live outside the component. */
type Items = [Attachment[], (change: (items: Attachment[]) => Attachment[]) => void];

/** Composer attachment state and the pieces each composer places: chips, the attach button and surface handlers. */
export interface Attachments {
  items: Attachment[];
  /** Uploaded ids, deduplicated: identical content uploads to the same id and core rejects duplicates in one prompt. */
  ids: string[];
  pending: boolean;
  dropping: boolean;
  /** Takes the chips for an in-flight send; `restore` puts them back ahead of any added since. */
  clear: () => void;
  restore: (sent: Attachment[]) => void;
  /** Already-uploaded files (an earlier message being edited) join the chips without another upload. */
  adopt: (infos: AttachmentInfo[]) => void;
  /** Spread onto the composer surface: it is the only drop target, and pasted files attach instead of inserting text. */
  surfaceProps: Pick<HTMLAttributes<HTMLElement>, "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop" | "onPaste">;
  chips: ReactNode;
  attachButton: ReactNode;
  /** The hidden file input alone, for a composer that opens it from its own menu. */
  fileInput: ReactNode;
  pick: () => void;
}

/**
 * Attachment state shared by the first-chat and in-thread composers: picker, paste and drop onto the
 * composer surface, client-side cap/type/count checks, upload via `attachment/put`, and removable chips.
 * Errors go through `onError` so each composer keeps a single alert. `state` holds the chips outside the
 * component (the new chat's draft) so an upload still lands after it unmounts; by default they are local.
 */
export function useAttachments(call: Call, onError: (message: string | null) => void, focusRef: RefObject<HTMLTextAreaElement | null>, state?: Items): Attachments {
  const local = useState<Attachment[]>([]);
  const [items, setItems]: Items = state ?? local;
  const [dropping, setDropping] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const viewed = items.find((a) => a.key === viewing && a.preview);

  const add = (files: File[]) => {
    if (!files.length) return;
    onError(null);
    const errors: string[] = [];
    let room = MAX_ATTACHMENTS - items.length;
    let overflow = 0;
    for (const file of files) {
      const mimeType = mimeOf(file);
      const video = !!mimeType && isVideo(mimeType);
      if (video && file.size > MAX_VIDEO_BYTES) errors.push(`${file.name} is ${fmtSize(file.size)}; videos are limited to 512 MB.`);
      else if (!video && file.size > MAX_ATTACHMENT_BYTES) errors.push(`${file.name} is ${fmtSize(file.size)}; attachments are limited to 10 MB (videos 512 MB).`);
      else if (!mimeType) errors.push(`${file.name}: only text, Markdown, CSV, PNG, JPEG, GIF, WebP, MP4, MOV and WebM files can be attached.`);
      else if (room <= 0) overflow++;
      else if (video) {
        room--;
        const key = nextKey++;
        setItems((list) => [...list, { key, name: file.name, size: file.size, id: null, video: true, progress: 0 }]);
        uploadVideo(call, file, mimeType, (sent) => setItems((list) => list.map((a) => (a.key === key ? { ...a, progress: sent / file.size } : a))), () => cancelled.has(key))
          .then(
            (info) => {
              cancelled.delete(key);
              if (info) setItems((list) => list.map((a) => (a.key === key ? { ...a, id: info.id, progress: 1 } : a)));
            },
            (e: unknown) => {
              cancelled.delete(key);
              setItems((list) => list.filter((a) => a.key !== key));
              onError(`${file.name}: ${errorText(e)}`);
            },
          );
      } else {
        room--;
        const key = nextKey++;
        setItems((list) => [...list, { key, name: file.name, size: file.size, id: null }]);
        readBase64(file)
          .then((dataBase64) => {
            if (mimeType.startsWith("image/")) setItems((list) => list.map((a) => a.key === key ? { ...a, preview: `data:${mimeType};base64,${dataBase64}` } : a));
            return call("attachment/put", { name: file.name, mimeType, dataBase64 });
          })
          .then(
            // A chip removed mid-upload stays removed: the map finds no key.
            (info) => setItems((list) => list.map((a) => (a.key === key ? { ...a, id: info.id } : a))),
            (e: unknown) => {
              setItems((list) => list.filter((a) => a.key !== key));
              onError(`${file.name}: ${errorText(e)}`);
            },
          );
      }
    }
    if (overflow) errors.push(`At most ${MAX_ATTACHMENTS} attachments per message; ${overflow} not added.`);
    if (errors.length) onError(errors.join(" "));
  };
  const remove = (key: number) => {
    if (items.some((a) => a.key === key && a.video && !a.id)) cancelled.add(key);
    setItems((list) => list.filter((a) => a.key !== key));
    focusRef.current?.focus();
  };
  const over = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };

  const fileInput = (
    <input
      ref={inputRef}
      type="file"
      multiple
      hidden
      tabIndex={-1}
      accept={ACCEPT}
      aria-label="Attachment files"
      onChange={(e) => {
        add([...(e.currentTarget.files ?? [])]);
        e.currentTarget.value = "";
        focusRef.current?.focus();
      }}
    />
  );

  return {
    items,
    ids: [...new Set(items.flatMap((a) => (a.id ? [a.id] : [])))],
    pending: items.some((a) => a.id === null),
    dropping,
    clear: () => setItems(() => []),
    restore: (sent: Attachment[]) => setItems((list) => [...sent, ...list.filter((a) => !sent.some((s) => s.key === a.key))]),
    adopt: (infos: AttachmentInfo[]) =>
      setItems((list) => [...list, ...infos.filter((i) => !list.some((a) => a.id === i.id)).map((i) => ({ key: nextKey++, name: i.name, size: i.size, id: i.id }))]),
    surfaceProps: {
      onDragEnter: over,
      onDragOver: over,
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      },
      onDrop: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDropping(false);
        add([...e.dataTransfer.files]);
        focusRef.current?.focus();
      },
      onPaste: (e: ClipboardEvent) => {
        const files = [...e.clipboardData.files];
        // Rich copies (spreadsheets, documents) carry a rendered image beside the text; keep those as text.
        if (!files.length || e.clipboardData.types.includes("text/plain")) return;
        e.preventDefault();
        add(files);
      },
    },
    chips: items.length > 0 && (
      <div className="attachments">
        {items.map((a) => (
          <span key={a.key} className={`attachment-chip ${a.id ? "" : "uploading"}`} aria-busy={!a.id}>
            {a.preview ? (
              <button type="button" className="attachment-view" title={`View ${a.name} full size`} aria-label={`View ${a.name} full size`} onClick={() => setViewing(a.key)}>
                <img className="attachment-thumb" src={a.preview} alt="" />
              </button>
            ) : <Icon name="file" />}
            <span className="attachment-name" title={a.name}>{a.name}</span>
            <span className="muted">{a.id ? fmtSize(a.size) : a.video ? uploadLabel(a.progress ?? 0, a.size) : "Uploading…"}</span>
            {a.video && !a.id && <progress className="attachment-progress" max={1} value={a.progress ?? 0} aria-label={`Uploading ${a.name}`} />}
            <button type="button" className="chip-remove" aria-label={`Remove ${a.name}`} onClick={() => remove(a.key)}>
              <Icon name="close" />
            </button>
          </span>
        ))}
        {viewed && (
          <Modal title={viewed.name} onClose={() => setViewing(null)}>
            <ImageViewer src={viewed.preview!} name={viewed.name} />
          </Modal>
        )}
      </div>
    ),
    pick: () => inputRef.current?.click(),
    fileInput,
    attachButton: (
      <>
        {fileInput}
        <button type="button" className="attach-button" aria-label="Add files" title="Attach files, images or videos (up to 10)" onClick={() => inputRef.current?.click()}>
          <Icon name="plus" />
        </button>
      </>
    ),
  };
}

/** "Uploading 42%", then "Preparing…" while the core takes the video's frames. */
function uploadLabel(progress: number, size: number): string {
  return progress >= 1 ? "Preparing…" : `Uploading ${Math.floor(progress * 100)}% of ${fmtSize(size)}`;
}

/** Images load inline and videos play in place; other attachments open from their file chips. */
export function MessageAttachments({ list }: { list: AttachmentInfo[] }) {
  const { call } = useApp();
  const [shown, setShown] = useState<{ info: AttachmentInfo; data: string } | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = async (a: AttachmentInfo) => {
    if (shown?.info.id === a.id) return setShown(null);
    setLoading(a.id);
    setError(null);
    try {
      setShown({ info: a, data: (await call("attachment/get", { id: a.id })).dataBase64 });
    } catch (e) {
      setError(`${a.name}: ${errorText(e)}`);
    } finally {
      setLoading(null);
    }
  };
  const mime = shown?.info.mimeType ?? "";
  return (
    <div className="msg-attachments" style={{ alignItems: "flex-start" }}>
      {list.map((a) => a.mimeType.startsWith("image/") ? <ToolImage key={a.id} info={a} /> : isVideo(a.mimeType) ? <AttachmentVideo key={a.id} info={a} /> : (
        <button key={a.id} type="button" className="attachment-chip" aria-expanded={shown?.info.id === a.id} aria-busy={loading === a.id} title={`${a.name} · ${fmtSize(a.size)} · open`} onClick={() => void open(a)}>
          <Icon name="file" />
          <span className="attachment-name">{a.name}</span>
        </button>
      ))}
      {shown && (
        <div className="attachment-preview">
          {mime.startsWith("text/") ? (
            <pre className="code">{new TextDecoder().decode(Uint8Array.from(atob(shown.data), (c) => c.charCodeAt(0)))}</pre>
          ) : (
            <a download={shown.info.name} href={`data:${mime};base64,${shown.data}`}>Download {shown.info.name}</a>
          )}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

// ponytail: one object URL per image for the page's life (attachments never change); evict if long sessions hold many large images.
const imageUrls = new Map<string, Promise<string>>();

/** A blob URL rather than a data URL, so "Open" can show it full size in a new tab. Fetched once, so a remounted row does not refetch. */
export function imageUrl(call: Call, a: AttachmentInfo): Promise<string> {
  let url = imageUrls.get(a.id);
  if (!url) {
    url = call("attachment/get", { id: a.id }).then(({ dataBase64 }) =>
      URL.createObjectURL(new Blob([Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0))], { type: a.mimeType })),
    );
    url.catch(() => imageUrls.delete(a.id));
    imageUrls.set(a.id, url);
  }
  return url;
}

/**
 * A local image a reply references by absolute path, read through the owner-only media RPCs in 256 KB chunks. Keyed by
 * path and modification time, so a file rewritten under the same name loads again.
 */
export async function localImageUrl(call: Call, path: string): Promise<string> {
  const info = await call("media/info", { path });
  if (!info.mimeType.startsWith("image/")) throw new Error("Not an image");
  const key = `local:${path}:${info.modifiedAt}`;
  let url = imageUrls.get(key);
  if (!url) {
    url = (async () => {
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      for (let offset = 0; offset < info.size; offset += 256 * 1024) {
        const { dataBase64 } = await call("media/chunk", { path, offset, modifiedAt: info.modifiedAt });
        chunks.push(Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0)));
      }
      const blob = new Blob(chunks, { type: info.mimeType });
      if (blob.size !== info.size) throw new Error("Image changed while loading");
      return URL.createObjectURL(blob);
    })();
    url.catch(() => imageUrls.delete(key));
    imageUrls.set(key, url);
  }
  return url;
}

/** `![alt](/absolute/path.png)` in a reply: the picture itself, with the same full-size view, copy and save as tool images. */
export function LocalImage({ path, alt }: { path: string; alt: string }) {
  const name = path.split(/[\\/]/).pop() ?? path;
  const info = useMemo<AttachmentInfo>(() => ({ id: `local:${path}`, name: alt.trim() || name, mimeType: "image/*", size: 0 }), [path, alt, name]);
  return <ToolImage info={info} load={(call) => localImageUrl(call, path)} title={path} />;
}

function ToolImage({ info, load, title }: { info: AttachmentInfo; load?: (call: Call) => Promise<string>; title?: string }) {
  const { call } = useApp();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const copy = () => {
    setMenu(null);
    setCopyStatus("Copying image…");
    if (!url || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      setCopyStatus("Copy Image is not available in this browser.");
      return;
    }
    // Start the clipboard write during the click. Chromium accepts a promise for the PNG bytes.
    const png = (async () => {
      const source = await fetch(url).then((r) => r.blob());
      if (source.type === "image/png") return source;
      const bitmap = await createImageBitmap(source);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => b ? resolve(b) : reject(new Error("Could not copy image")), "image/png"));
      } finally { bitmap.close(); }
    })();
    try {
      void navigator.clipboard.write([new ClipboardItem({ "image/png": png })]).then(
        () => setCopyStatus("Image copied"),
        (e: unknown) => setCopyStatus(`Could not copy image: ${errorText(e)}`),
      );
    } catch (e) {
      void png.catch(() => {});
      setCopyStatus(`Could not copy image: ${errorText(e)}`);
    }
  };
  useEffect(() => {
    let live = true;
    setError(null);
    setUrl(null);
    (load ? load(call) : imageUrl(call, info)).then(
      (u) => { if (live) setUrl(u); },
      (e: unknown) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [call, info, attempt]);
  return (
    <figure className="tool-image">
      {url ? (
        <button type="button" className="tool-image-button" title="View full size" aria-label={`View ${info.name} full size`} onClick={() => setOpen(true)} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}>
          <img alt={info.name} src={url} onError={() => { imageUrls.delete(info.id); setUrl(null); setError("Could not load image."); }} />
        </button>
      ) : (
        <div className="tool-image-slot" aria-busy={!error} role={error ? "alert" : undefined}>{error ?? "Loading image…"}{error && <> <button type="button" className="link-button" onClick={() => setAttempt((n) => n + 1)}>Retry</button></>}</div>
      )}
      <figcaption>
        <span className="attachment-name" title={title ?? info.name}>{error && title ? title : info.name}</span>
        {info.size > 0 && <span>{fmtSize(info.size)}</span>}
        {url && (
          <>
            <button type="button" className="link-button" onClick={copy}>{copyStatus === "Image copied" ? "Copied" : "Copy Image"}</button>
            <button type="button" className="link-button" onClick={() => setOpen(true)}>Open</button>
            <a href={url} download={info.name}>Download</a>
          </>
        )}
      </figcaption>
      {copyStatus && <span className="tool-image-copy-status" role="status">{copyStatus}</span>}
      {menu && url && <div className="image-context-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseLeave={() => setMenu(null)}>
        <button type="button" role="menuitem" onClick={copy}>Copy Image</button>
        <a role="menuitem" href={url} download={info.name} onClick={() => setMenu(null)}>Save Image As…</a>
        <button type="button" role="menuitem" onClick={() => { setMenu(null); setOpen(true); }}>View Full Size</button>
      </div>}
      {open && url && <Modal title={info.name} onClose={() => setOpen(false)}>
        <ImageViewer src={url} name={info.name} actions={<><button type="button" onClick={copy}>{copyStatus === "Image copied" ? "Copied" : "Copy Image"}</button><a className="button" href={url} download={info.name}>Save Image As…</a>{copyStatus && <span className="tool-image-copy-status" role="status">{copyStatus}</span>}</>} />
      </Modal>}
    </figure>
  );
}

const ZOOMS = [0.25, 0.33, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

/**
 * A picture at full window size with zoom: the stage shows it fitted; scroll wheel, +/- buttons, 1/0 keys or a
 * click zoom it around the pointer, and a zoomed picture pans by dragging or scrolling. `fit` (zoom 1) is "as large
 * as the window shows it"; the pixel zooms are relative to the picture's own size, so 1:1 means real pixels.
 */
export function ImageViewer({ src, name, actions }: { src: string; name: string; actions?: ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  // null: fitted to the stage. A number: the picture's own pixels times this.
  const [zoom, setZoom] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const fitZoom = () => {
    const el = stage.current;
    if (!el || !natural) return 1;
    return Math.min(el.clientWidth / natural.w, el.clientHeight / natural.h, 1);
  };
  /** Zooms to `next`, keeping the picture point under (`px`,`py`) (stage client coordinates) where it is. */
  const zoomTo = (next: number | null, px?: number, py?: number) => {
    const el = stage.current;
    if (!el || !natural) return;
    const from = zoom ?? fitZoom();
    const to = next === null ? fitZoom() : Math.min(8, Math.max(0.1, next));
    if (next !== null && Math.abs(to - fitZoom()) < 0.001) next = null;
    const rect = el.getBoundingClientRect();
    const x = px === undefined ? rect.width / 2 : px - rect.left;
    const y = py === undefined ? rect.height / 2 : py - rect.top;
    // Where that point is in picture space, with the fitted picture centred in the stage.
    const fittedW = natural.w * from, fittedH = natural.h * from;
    const offX = zoom === null ? Math.max(0, (rect.width - fittedW) / 2) : 0;
    const offY = zoom === null ? Math.max(0, (rect.height - fittedH) / 2) : 0;
    const imgX = (el.scrollLeft + x - offX) / from, imgY = (el.scrollTop + y - offY) / from;
    setZoom(next);
    requestAnimationFrame(() => {
      if (next === null) { el.scrollLeft = 0; el.scrollTop = 0; return; }
      el.scrollLeft = imgX * to - x;
      el.scrollTop = imgY * to - y;
    });
  };
  const step = (dir: 1 | -1, px?: number, py?: number) => {
    const cur = zoom ?? fitZoom();
    const next = dir > 0 ? ZOOMS.find((z) => z > cur * 1.01) ?? Math.min(8, cur * 1.5) : [...ZOOMS].reverse().find((z) => z < cur * 0.99) ?? Math.max(0.1, cur / 1.5);
    zoomTo(next, px, py);
  };
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    // A passive listener cannot stop the page from scrolling, so the wheel is bound by hand.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && zoom !== null) return; // a zoomed picture scrolls (pans) with the plain wheel
      e.preventDefault();
      step(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });
  const level = natural ? Math.round((zoom ?? fitZoom()) * 100) : null;
  return (
    <div className="image-viewer" onKeyDown={(e) => {
      if (e.key === "+" || e.key === "=") step(1);
      else if (e.key === "-") step(-1);
      else if (e.key === "1") zoomTo(1);
      else if (e.key === "0") zoomTo(null);
      else return;
      e.preventDefault();
    }}>
      <div
        ref={stage}
        className={`image-stage${zoom !== null ? " zoomed" : ""}${dragging ? " dragging" : ""}`}
        style={natural ? { "--natural-w": `${natural.w}px`, "--zoom": zoom ?? 1 } as CSSProperties : undefined}
        onPointerDown={(e) => {
          if (zoom === null || e.button !== 0) return;
          const el = e.currentTarget;
          drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
          el.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          e.currentTarget.scrollLeft = d.left - (e.clientX - d.x);
          e.currentTarget.scrollTop = d.top - (e.clientY - d.y);
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          setDragging(false);
          // A click without a drag toggles between fitted and 1:1 around the pointer.
          if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) zoomTo(null);
        }}
        onPointerCancel={() => { drag.current = null; setDragging(false); }}
        onClick={(e) => { if (zoom === null) zoomTo(1, e.clientX, e.clientY); }}
      >
        <img src={src} alt={name} draggable={false} onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
      </div>
      <div className="actions">
        <button type="button" className="icon-button" aria-label="Zoom out" title="Zoom out (-)" disabled={!natural} onClick={() => step(-1)}><Icon name="minus" /></button>
        <span className="zoom-level" aria-live="polite">{level === null ? "" : `${level}%`}</span>
        <button type="button" className="icon-button" aria-label="Zoom in" title="Zoom in (+)" disabled={!natural} onClick={() => step(1)}><Icon name="plus" /></button>
        <button type="button" disabled={!natural || zoom === null} onClick={() => zoomTo(null)}>Fit</button>
        <button type="button" disabled={!natural || zoom === 1} onClick={() => zoomTo(1)}>1:1</button>
        {actions}
        <span className="zoom-hint">{natural ? `${natural.w} × ${natural.h} · scroll to zoom, drag to pan` : ""}</span>
      </div>
    </div>
  );
}

/** What a tool call produced: images shown in place, so a folded call still shows them; other files open as chips. */
export function ToolAttachments({ list }: { list: AttachmentInfo[] }) {
  const files = list.filter((a) => !a.mimeType.startsWith("image/"));
  return (
    <div className="tool-attachments">
      {list.filter((a) => a.mimeType.startsWith("image/")).map((a) => <ToolImage key={a.id} info={a} />)}
      {files.length > 0 && <MessageAttachments list={files} />}
    </div>
  );
}
